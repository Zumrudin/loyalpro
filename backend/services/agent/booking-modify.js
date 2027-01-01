'use strict';

const { pool } = require('../../db');
const { allowsVisit } = require('./journal-schedule');
const config = require('../../config');
const { ycGetRecord, ycUpdateRecord } = require('../yclients-records');
const { ycGetServiceMeta, ycGetServiceCatalog, ycGet } = require('../yclients');
const { ycGetDayRecords } = require('../yclients-booking');
const { withRateLimitRetry } = require('../yclients-retry');
const { wrongServiceHint, shortSlotHint } = require('./slot-evidence');
const { isRecordAlive, isEmptyRecord } = require('./record-liveness');
const { normalizePhoneKey } = require('../agent-gate');

// ── Исполнитель отмены и переноса записи агентом. ──
// Отмена — НЕ удаление: помечаем «клиент не пришёл» (attendance=-1), режем
// длительность до 5 минут (освобождаем место в графике мастера) и добавляем
// услугу «Запрет на отправку» (глушит уведомления YClients по записи). Перенос —
// PUT нового datetime с сохранением услуг/мастера. record_id всегда приходит из
// list_client_bookings; принадлежность клиенту проверяем по rec.client.id.
// Спека: docs/superpowers/specs/2026-07-22-agent-cancel-reschedule-design.md.

const CANCEL_SEANCE_LENGTH = 300;   // 5 минут в секундах

// Автор изменения в YClients = владелец User-токена. Если задан отдельный
// YCLIENTS_INTEGRATION_USER_TOKEN (УЗ приложения LoyalPRO) — пишем под ним, как
// и при создании записи (ycCreateRecord), чтобы автор был «LoyalPRO».
function authSalonFor(salon) {
  return config.YCLIENTS_INTEGRATION_USER_TOKEN
    ? { ...salon, yclients_user_token: config.YCLIENTS_INTEGRATION_USER_TOKEN }
    : salon;
}

async function loadSalon(salonId) {
  const salon = (await pool.query(`SELECT * FROM salons WHERE id=$1`, [salonId])).rows[0];
  return salon && salon.yclients_company_id ? salon : null;
}

// Best-effort лог действия. Не должен ломать ответ агенту.
async function logEvent(salonId, dialogKey, kind, toolName, payload) {
  try {
    await pool.query(
      `INSERT INTO agent_events (salon_id, dialog_key, kind, tool_name, payload)
       VALUES ($1,$2,$3,$4,$5)`,
      [salonId, dialogKey, kind, toolName, JSON.stringify(payload)]);
  } catch (_) { /* лог не должен ломать ответ агенту */ }
}

// Услуги записи → формат для PUT [{id}].
function serviceIds(rec) {
  return (Array.isArray(rec.services) ? rec.services : []).map(s => ({ id: s.id }));
}

// Клиент записи → формат для PUT. YClients в PUT /record требует ОБЯЗАТЕЛЬНЫЙ
// параметр client (id/phone/name из текущей записи) — без него ответ 422
// «Не передан обязательный параметр client», и ни отмена, ни перенос не проходят.
function clientOf(rec) {
  const c = rec && rec.client;
  return c ? { id: c.id, phone: c.phone, name: c.name || '' } : undefined;
}

// Проверка принадлежности записи клиенту. Возвращает строку-ошибку или null.
function ownershipError(rec, expectedYcClientId) {
  if (expectedYcClientId && (!rec.client || Number(rec.client.id) !== Number(expectedYcClientId))) {
    return 'Запись принадлежит другому клиенту.';
  }
  return null;
}

// Владелец записи по ТЕЛЕФОНУ: подтверждение идёт по ответу пациента из мессенджера, а у ответа нет
// YClients-id клиента — только номер. Совпадение номера в записи сейчас с номером, на который ушло
// напоминание, отсекает запись, которую администратор успел переписать на другого клиента. У клиента
// записи нет телефона — проверять нечем, не блокируем; нет самого клиента — владельца не подтвердить.
function phoneOwnershipError(rec, expectedPhone) {
  const expected = normalizePhoneKey(expectedPhone);
  if (!expected) return null;
  if (!rec.client) return 'Не удалось подтвердить владельца записи.';
  const actual = normalizePhoneKey(rec.client.phone);
  return actual && actual !== expected ? 'Запись принадлежит другому клиенту.' : null;
}

/**
 * Подтверждение визита пациентом (ответ «Подтверждаю» на напоминание, services/notifications/replies.js):
 * статус «Подтвердил» (attendance=2). PUT /record только с {attendance} YClients отвергает (422, как и везде
 * в этом модуле нужен ПОЛНЫЙ набор: мастер, услуги, client, время), поэтому тело собирается из текущей
 * записи — как у отмены. Ничего не бросает: отказ — { ok:false, error }, и вызывающий отдаёт ход Миле.
 *  • записи нет / не своя (expectedYcClientId, expectedPhone) → ok:false;
 *  • уже «Подтвердил» → { ok:true, already:true } без PUT (повтор безвреден);
 *  • отменена/удалена/без услуг или уже «Пришёл» → ok:false: ни воскрешать, ни откатывать статус нельзя.
 * @param {number} salonId
 * @param {number} recordId id записи YClients
 * @param {{expectedYcClientId?: number, expectedPhone?: string}} [opts] проверка владельца (необязательна)
 */
async function confirmBookingRecord(salonId, recordId, { expectedYcClientId, expectedPhone } = {}) {
  const salon = await loadSalon(salonId);
  if (!salon) return { ok: false, error: 'YClients не подключён для салона.' };

  let rec;
  try { rec = await ycGetRecord(salon, recordId); }
  catch (e) { return { ok: false, error: e.message }; }
  if (!rec || !rec.id) return { ok: false, error: 'Запись не найдена.' };
  const foreign = ownershipError(rec, expectedYcClientId) || phoneOwnershipError(rec, expectedPhone);
  if (foreign) return { ok: false, foreign: true, error: foreign };

  if (!isRecordAlive(rec)) return { ok: false, inactive: true, error: 'Запись отменена или удалена — подтверждать нечего.' };
  if (isEmptyRecord(rec)) return { ok: false, inactive: true, error: 'В записи нет услуг — подтверждать нечего.' };
  if (Number(rec.attendance) === 2) return { ok: true, already: true, record_id: rec.id };
  if (Number(rec.attendance) === 1) {
    return { ok: false, arrived: true, error: 'Пациент уже отмечен как пришедший — статус не меняем.' };
  }

  try {
    await withRateLimitRetry(() => ycUpdateRecord(authSalonFor(salon), recordId, {
      staff_id: rec.staff_id,
      services: serviceIds(rec),
      client: clientOf(rec),
      datetime: rec.datetime,
      seance_length: rec.seance_length,
      attendance: 2,
      comment: rec.comment || '',
    }));
  } catch (e) { return { ok: false, error: e.message }; }

  return { ok: true, record_id: recordId };
}

async function cancelBookingRecord(salonId, { dialogKey, recordId, expectedYcClientId, noNotifyServiceId }) {
  const salon = await loadSalon(salonId);
  if (!salon) return { ok: false, error: 'YClients не подключён для салона.' };

  let rec;
  try { rec = await ycGetRecord(salon, recordId); }
  catch (e) { return { ok: false, error: e.message }; }
  if (!rec || !rec.id) return { ok: false, error: 'Запись не найдена.' };
  if (ownershipError(rec, expectedYcClientId)) return { ok: false, foreign: true, error: ownershipError(rec, expectedYcClientId) };

  // Идемпотентность: уже отменена — второй дубль-вебхук не должен падать.
  if (Number(rec.attendance) === -1) return { ok: true, already: true, record_id: rec.id };

  const services = serviceIds(rec);
  let noNotifyApplied = false;
  if (noNotifyServiceId && !services.some(s => Number(s.id) === Number(noNotifyServiceId))) {
    services.push({ id: noNotifyServiceId });
    noNotifyApplied = true;
  }

  try {
    await withRateLimitRetry(() => ycUpdateRecord(authSalonFor(salon), recordId, {
      staff_id: rec.staff_id,
      services,
      client: clientOf(rec),
      datetime: rec.datetime,
      seance_length: CANCEL_SEANCE_LENGTH,
      attendance: -1,
      comment: rec.comment || '',
    }));
  } catch (e) { return { ok: false, error: e.message }; }

  await logEvent(salonId, dialogKey, 'booking_cancelled', 'cancel_booking',
    { record_id: recordId, no_notify_applied: noNotifyApplied });
  return { ok: true, record_id: recordId, no_notify_applied: noNotifyApplied };
}

async function rescheduleBookingRecord(salonId, {
  dialogKey, recordId, expectedYcClientId, datetime, staffYcId, seanceLength, slotEvidence, expectedServiceYcIds,
}) {
  const salon = await loadSalon(salonId);
  if (!salon) return { ok: false, error: 'YClients не подключён для салона.' };

  let rec;
  try { rec = await ycGetRecord(salon, recordId); }
  catch (e) { return { ok: false, error: e.message }; }
  if (!rec || !rec.id) return { ok: false, error: 'Запись не найдена.' };
  if (ownershipError(rec, expectedYcClientId)) return { ok: false, foreign: true, error: ownershipError(rec, expectedYcClientId) };

  // A chain is bound to exact source services. Re-read before PUT so a change
  // or cancellation between offer/confirmation cannot move an unrelated visit.
  if (!isRecordAlive(rec)) {
    return { ok: false, inactive: true, error: 'Исходная запись отменена или удалена. Перенос не выполнен.' };
  }
  if (expectedServiceYcIds) {
    const actual = serviceIds(rec).map(s => Number(s.id)).sort((a, b) => a - b);
    const expected = expectedServiceYcIds.map(Number).sort((a, b) => a - b);
    if (!expectedYcClientId || !rec.client || Number(rec.client.id) !== Number(expectedYcClientId)) {
      return { ok: false, foreign: true, error: 'Не удалось подтвердить владельца записи.' };
    }
    if (!expected.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
      return { ok: false, wrongService: true, error: 'Состав или состояние исходной записи изменились. Перенос не выполнен.' };
    }
  }

  // Слот, из которого взят datetime, обязан быть найден по РЕАЛЬНОЙ услуге
  // этой записи — не по той, что модель (пере)спросила у пациента своими
  // словами (инцидент 2026-09-19, 79096664042: service_yc_id разошёлся с
  // записью, совпало лишь длительностью). fail-open без slotEvidence или без
  // услуг записи (пустая запись сюда обычным путём не доходит).
  if (slotEvidence) {
    const recordServiceIds = serviceIds(rec).map(s => Number(s.id)).filter(Boolean);
    if (recordServiceIds.length
        && !slotEvidence.has(datetime, { staffYcId: staffYcId || rec.staff_id, serviceYcIds: recordServiceIds })) {
      return { ok: false, wrongService: true, error: wrongServiceHint(datetime, recordServiceIds) };
    }
    // Слот обязан быть посчитан под ВСЮ длительность записи, а не под одну её
    // услугу (инцидент 2026-11-11, 79166123348: запись на 75 мин из трёх услуг,
    // слот 12:00 найден под Profhilo на 30 мин, в 13:00 у мастера чужая запись —
    // YClients отказал уже после «да» пациентки). Строки без длительности
    // (стыковка, старый журнал) не мешают — fail-open, как и весь гейт.
    const recLenSec = Number(rec.seance_length);
    if (recordServiceIds.length && recLenSec > 0
        && !slotEvidence.has(datetime, { staffYcId: staffYcId || rec.staff_id, serviceYcIds: recordServiceIds, minLengthSec: recLenSec })) {
      return { ok: false, shortSlot: true, error: shortSlotHint(datetime, rec.id, recLenSec) };
    }
  }

  // Перенос к ДРУГОМУ мастеру сохраняет услуги записи, поэтому новый мастер
  // обязан выполнять ВСЕ из них (инцидент 2026-11-11, разбор). Каталог не
  // ответил → unknown → не блокируем (fail-open, как staff-service-guard везде).
  const newStaff = staffYcId && String(staffYcId) !== String(rec.staff_id) ? staffYcId : null;
  if (newStaff) {
    const policy = require('../service-catalog-policy');
    try {
      const managed = await policy.load(salonId);
      await policy.verifyExternal(salon, newStaff, serviceIds(rec).map(s => s.id), managed);
    } catch (_) { return { ok: false, staffMismatch: true, error: 'Не подтверждено назначение услуг новому специалисту. Обновите каталог.' }; }
    const staffGuard = require('./staff-service-guard');
    for (const s of serviceIds(rec)) {
      let chk = null;
      try { chk = await staffGuard.checkStaffPerformsService(salonId, s.id, newStaff); } catch (_) { chk = null; }
      if (chk && !chk.unknown && !chk.ok) {
        return { ok: false, staffMismatch: true,
          error: 'Новый специалист выполняет НЕ ВСЕ услуги переносимой записи — перенос к нему не выполнен. ' +
            'Предложи пациенту время у мастера самой записи или у того, кто делает все её услуги ' +
            '(get_available_slots с record_id покажет только подходящих). Пациенту про эту проверку не пиши.' };
      }
    }
  }

  // Перенос НЕ меняет длительность записи: seance_length слота посчитан под
  // одну услугу и короче визита из нескольких услуг — подставленный в PUT, он
  // молча обрезал бы запись (а с ней и время, отведённое врачу). Аргумент
  // модели берётся, только если у записи своей длительности нет.
  const keepLength = Number(rec.seance_length) > 0 ? rec.seance_length : seanceLength;

  if (Date.parse(rec.datetime) === Date.parse(datetime)
      && Number(rec.staff_id) === Number(staffYcId || rec.staff_id)) {
    return { ok: true, already: true, record_id: rec.id, datetime };
  }

  let allowed;
  try {
    allowed = await allowsVisit(pool, salonId, { staffYcId: staffYcId || rec.staff_id, datetime, seanceLength: keepLength });
  } catch (_) {
    return { ok: false, error: 'Не удалось проверить график мастера. Перенос не выполнен.' };
  }

  // Лимит запросов YClients (429) повторяем: инцидент 2026-09-19 — два переноса
  // подряд упали на «Превышен лимит… через 0 секунд» без единого повтора.
  try {
    if (!allowed) throw new Error('Выбранное время недоступно');
    await withRateLimitRetry(() => ycUpdateRecord(authSalonFor(salon), recordId, {
      staff_id: staffYcId || rec.staff_id,
      services: serviceIds(rec),
      client: clientOf(rec),
      datetime,
      seance_length: keepLength,
      comment: rec.comment || '',
    }));
  } catch (e) {
    // Данные записи нужны инструменту, чтобы на отказ «время недоступно»
    // перезапросить свободное время ПОД ЭТУ запись (её мастер, услуги, длина).
    return { ok: false, error: e.message, record: {
      id: rec.id, staff_id: staffYcId || rec.staff_id,
      service_ids: serviceIds(rec).map(x => Number(x.id)).filter(Boolean),
      seance_length: Number(rec.seance_length) || null,
    } };
  }

  await logEvent(salonId, dialogKey, 'booking_rescheduled', 'reschedule_booking',
    { record_id: recordId, datetime });
  return { ok: true, record_id: recordId, datetime };
}

// YYYY-MM-DD из datetime записи (формат YClients — «2026-07-27 15:00:00» или ISO;
// первые 10 символов в обоих случаях = дата по Москве).
function dateOf(datetime) {
  return String(datetime || '').slice(0, 10);
}

// Добавление/удаление услуг в существующем визите с пересчётом ОБЩЕЙ длительности.
// Ключевое требование: суммарная длительность всех услуг не должна налезать на
// следующую запись мастера. Спека: docs/superpowers/specs/2026-07-23-agent-add-remove-services-design.md.
async function modifyBookingServices(salonId, {
  dialogKey, recordId, expectedYcClientId, addServiceYcIds, removeServiceYcIds,
}) {
  const salon = await loadSalon(salonId);
  if (!salon) return { ok: false, error: 'YClients не подключён для салона.' };

  let rec;
  try { rec = await ycGetRecord(salon, recordId); }
  catch (e) { return { ok: false, error: e.message }; }
  if (!rec || !rec.id) return { ok: false, error: 'Запись не найдена.' };
  if (ownershipError(rec, expectedYcClientId)) {
    return { ok: false, foreign: true, error: ownershipError(rec, expectedYcClientId) };
  }

  // Новый набор услуг = текущие − remove + add (по id, с дедупом).
  const removeSet = new Set((removeServiceYcIds || []).map(Number));
  const addIds = (addServiceYcIds || []).map(Number).filter(Boolean);
  let ids = serviceIds(rec).map(s => Number(s.id)).filter(id => !removeSet.has(id));
  for (const id of addIds) if (!ids.includes(id)) ids.push(id);
  ids = [...new Set(ids)];

  // Визит без услуг оставлять нельзя — это отмена (у агента есть cancel_booking).
  if (!ids.length) return { ok: false, removed_all: true };

  const policy = require('../service-catalog-policy');
  let managed;
  try {
    managed = await policy.load(salonId);
    await policy.verifyExternal(salon, rec.staff_id, addIds, managed);
  } catch (_) { return { ok: false, invalid_service: true, error: 'Не подтверждено назначение добавляемой услуги специалисту. Обновите каталог.' }; }

  // Добавляемая услуга должна реально выполняться мастером ЭТОЙ записи.
  // Fail-open: каталог недоступен → не блокируем (как в create_booking).
  if (addIds.length) {
    const cat = await ycGetServiceCatalog(salon, [rec.staff_id]).catch(() => null);
    if (cat && cat.staffIdsByService) {
      for (const id of addIds) {
        const staffSet = cat.staffIdsByService.get(String(id));
        if (!staffSet || !staffSet.has(String(rec.staff_id))) {
          return { ok: false, invalid_service: true,
            error: `Услуга ${id} не выполняется мастером этой записи (или неверный service_yc_id). ` +
              'Возьми услугу из list_services, где нужный мастер есть в поле staff.' };
        }
      }
    }
  }

  // Пересчёт общей длительности из меты услуг (сек). Тот же источник, что фикс
  // create_booking. Если сумма нулевая (мета недоступна) — фолбэк на прежнюю.
  const meta = await ycGetServiceMeta(salon).catch(() => null);
  let total = 0;
  const added = ids.filter(id => !(rec.services || []).some(s => Number(s.id) === id));
  const oldLines = rec.services || [];
  const managedModification = [...ids, ...oldLines.map(s => s.id)].some(id => managed.has(String(id)));
  if (managedModification) {
    const retained = oldLines.filter(s => ids.includes(Number(s.id)));
    // A current catalog duration is not a snapshot of the booked interval.
    // Without a saved line duration, keep that time reserved conservatively.
    // Replacing every old line has no historical interval left to preserve.
    total = retained.length ? Number(rec.seance_length) || 0 : 0;
    if (retained.length && !(total > 0)) return { ok: false, error: 'Не удалось определить прежнюю длительность визита.' };
    for (const line of oldLines) {
      if (!retained.length || ids.includes(Number(line.id))) continue;
      const snapshot = Number(line.seance_length);
      if (snapshot > 0 && snapshot < total) total -= snapshot;
    }
    const externalAdded = added.filter(id => !managed.has(String(id)));
    const source = externalAdded.length
      ? await ycGet(salon, `/company/${salon.yclients_company_id}/services/`, {}).catch(() => null) : [];
    for (const id of added) {
      const local = policy.pair(managed, id, rec.staff_id);
      const external = Array.isArray(source) ? source.find(s => Number(s.id) === id) : null;
      const staff = external?.staff?.find(s => Number(s.id) === Number(rec.staff_id));
      const seconds = local ? local.duration * 60 : Number(staff?.seance_length ?? external?.duration);
      if (!(seconds > 0)) return { ok: false, error: 'Не удалось определить длительность добавляемых услуг.' };
      total += seconds;
    }
    if (!(total > 0)) return { ok: false, error: 'Некорректная длительность визита.' };
  } else {
    for (const id of ids) total += Number(meta?.durationByService?.get(String(id))) || 0;
  }
  const seanceLength = total || Number(rec.seance_length) || 0;

  // Проверка наложения на следующую запись мастера за тот же день.
  const startMs = Date.parse(rec.datetime);
  const day = await ycGetDayRecords(salon, dateOf(rec.datetime)).catch(() => []);
  let nextStart = Infinity;
  for (const r of day) {
    if (Number(r.id) === Number(recordId)) continue;
    if (Number(r.staff_id) !== Number(rec.staff_id)) continue;
    const t = Date.parse(r.datetime);
    if (Number.isFinite(t) && t > startMs && t < nextStart) nextStart = t;
  }
  if (Number.isFinite(startMs) && Number.isFinite(nextStart)
      && startMs + seanceLength * 1000 > nextStart) {
    return { ok: false, overlaps: true,
      error: 'Новая длительность визита налезает на следующую запись мастера.' };
  }

  try {
    await withRateLimitRetry(() => ycUpdateRecord(authSalonFor(salon), recordId, {
      staff_id: rec.staff_id,
      services: ids.map(id => {
        const existing = (rec.services || []).find(s => Number(s.id) === id);
        if (existing) return Object.fromEntries(['id', 'cost', 'amount', 'discount', 'first_cost', 'cost_per_unit'].filter(key => existing[key] !== undefined).map(key => [key, existing[key]]));
        const local = policy.pair(managed, id, rec.staff_id);
        return { id, ...(local?.priceMin == null ? {} : { cost: local.priceMin }) };
      }),
      client: clientOf(rec),
      datetime: rec.datetime,
      seance_length: seanceLength,
      comment: rec.comment || '',
      save_if_busy: false,   // грубая страховка от прочих конфликтов (напр. оборудование)
    }));
  } catch (e) { return { ok: false, error: e.message }; }

  await logEvent(salonId, dialogKey, 'booking_services_modified', 'modify_booking_services',
    { record_id: recordId, services: ids, seance_length: seanceLength });
  return { ok: true, record_id: recordId, seance_length: seanceLength, services_count: ids.length };
}

module.exports = {
  cancelBookingRecord, rescheduleBookingRecord, modifyBookingServices, confirmBookingRecord, CANCEL_SEANCE_LENGTH,
};
