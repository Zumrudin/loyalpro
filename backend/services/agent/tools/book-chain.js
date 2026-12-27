'use strict';

// ── Оформление выбранного варианта get_sequential_slots ОДНИМ вызовом. ──────
// Раньше модель сама интерпретировала booking_mode/anchored и вызывала
// create_booking + modify_booking_services в правильном порядке — самая
// ошибкоопасная многошаговая write-оркестровка промпта. Теперь это код.
// Переиспользуем хендлеры create-booking/modify-booking-services: все их
// guard'ы (фильтр услуг, проверка id, подстановка телефона, идемпотентность)
// работают и здесь.
// ВАЖНО: offer.chain — разделяемая ссылка с кэшем sequential-offers (take не
// клонирует): цепочку и её элементы НЕ мутируем.

const createBk = require('./create-booking');
const bookingModify = require('../booking-modify');
const offers = require('../sequential-offers');
const confirmation = require('../chain-confirmation');
const phoneRequest = require('../phone-request');
const chainReschedule = require('../chain-reschedule');
const rescheduleBk = require('./reschedule-booking');
const writeGuard = require('../booking-write-guard');

// Доверенный modify для book_chain: record_id получен из НАШЕГО createBooking
// (не от LLM), поэтому ownership-гейт modify_booking_services тут не нужен и
// ВРЕДЕН — для нового клиента локальная таблица ещё не синхронизирована, а при
// записи третьего лица (жена/мама) resolveYclientsClientId вернёт не того →
// каждый single_record падал бы в partial. Зовём booking-modify напрямую БЕЗ
// expectedYcClientId (ownershipError при пустом id пропускает). LLM-facing
// инструмент modify_booking_services СВОЙ гейт сохраняет.
async function trustedModify(salonId, input, ctx = {}) {
  const res = await bookingModify.modifyBookingServices(salonId, {
    dialogKey: ctx.dialogKey || ctx.clientPhone,
    recordId: input.record_id,
    addServiceYcIds: input.add_service_yc_ids,
  });
  if (!res || !res.ok) return { error: (res && res.error) || 'услуги не добавились в запись' };
  return { modified: true, record_id: res.record_id, services_count: res.services_count };
}

const schema = {
  name: 'book_chain',
  description: 'ОФОРМИТЬ выбранный пациентом вариант из get_sequential_slots одним вызовом. ' +
    'Передай option_id выбранного старта — инструмент сам создаст все записи цепочки правильным ' +
    'способом (одной записью или отдельными, уже записанную услугу не тронет). Вызывать ТОЛЬКО ' +
    'после явного согласия пациента на конкретный вариант. НЕ оформляй цепочку вручную через ' +
    'create_booking. Если вернул option_expired — вызови get_sequential_slots заново и предложи ' +
    'свежие варианты.',
  input_schema: {
    type: 'object',
    properties: {
      patient_confirmed: { type: 'boolean', description: 'true только после согласия пациента по смыслу на выбранные услуги, специалиста, дату и время. Отказ, вопрос или изменение условий не являются согласием.' },
      option_id: { type: 'string', description: 'option_id выбранного старта из последнего ответа get_sequential_slots.' },
      comment: { type: 'string', description: 'ОБЯЗАТЕЛЬНО: краткий контекст обращения для администратора (как в create_booking).' },
      client_phone: { type: 'string', description: 'Номер, сообщённый пациентом при сборе контактов, либо номер другого человека. Если номер основного пациента уже известен системе, не передавай.' },
      client_name: { type: 'string', description: 'Имя пациента, если известно.' },
    },
    required: ['option_id', 'patient_confirmed'],
    additionalProperties: false,
  },
};

// deps — для тестов; по умолчанию реальные хендлеры инструментов.
async function run(salonId, input, ctx = {}, deps = {}) {
  const createBooking = deps.createBooking || createBk.run;
  const modifyServices = deps.modifyServices || trustedModify;

  const offer = offers.take(salonId, ctx.dialogKey, input && input.option_id, { nowMs: ctx.nowMs });
  if (!offer) {
    return {
      option_expired: true,
      error: 'Этот вариант устарел (option_id не найден). Вызови get_sequential_slots заново ' +
        'и предложи пациенту свежие варианты — время могло измениться.',
    };
  }

  const common = {
    comment: input.comment,
    client_phone: input.client_phone,
    client_name: input.client_name,
  };
  const rejection = confirmation.validateChoice(
    offers.peek(salonId, ctx.dialogKey, { nowMs: ctx.nowMs }), input.option_id, ctx, input);
  if (rejection) return rejection;
  const consentCtx = { ...ctx, patientConfirmed: input.patient_confirmed, bookingMode: offer.booking_mode };
  const transfer = chainReschedule.plan(offer, input, consentCtx);
  if (transfer) {
    if (transfer.error) return transfer;
    const result = await chainReschedule.execute(salonId, transfer, consentCtx, deps.rescheduleBooking || rescheduleBk.run);
    if (result.booked_all) offers.markBooked(salonId, ctx.dialogKey, input.option_id, { nowMs: ctx.nowMs });
    return result;
  }
  // Якорный режим: первая услуга уже записана — её не создаём и не двигаем.
  const items = (offer.chain || []).filter(l => !l.already_booked);
  if (!items.length) return { error: 'В выбранном варианте нет услуг для оформления.' };

  // patientText НЕ прокидываем: generic-booking-guard в create_booking обязан
  // молчать внутри book_chain. Вариант стыковки пациент подтвердил ЦЕЛИКОМ
  // («давайте первый вариант» после показа названий услуг), а обхода
  // patient_named_service в схеме book_chain нет — сработавший guard дал бы
  // невыполнимый hint и зациклил оформление.
  // slotEvidence тоже вырезается: старты цепочки живут в кэше вариантов
  // (option_id), а журнал при AGENT_TOOL_MEMORY=false не читается — гейт
  // create_booking иначе отверг бы законный вариант ходом позже.
  const { patientText, slotEvidence, ...linkCtx } = ctx;
  const bookOne = (l) => createBooking(salonId, {
    staff_yc_id: l.staff_yc_id,
    service_yc_id: l.service_yc_id,
    datetime: l.datetime,
    seance_length: l.seance_length,
    ...(input.patient_confirmed === true ? { patient_confirmed: true } : {}),
    ...common,
  }, Object.prototype.hasOwnProperty.call(ctx, 'liveBookings') ? writeGuard.withNewChainLink(linkCtx, l) : linkCtx);

  // Идемпотентный ретрай (take() не потребляет offer, повтор book_chain с тем же
  // option_id — штатный сценарий): createBookingRecord на дубль отдаёт
  // { created:false, duplicate:true, record_id } — запись УЖЕ есть, это успех
  // звена, а не провал. Так же трактует дубли и одиночный create_booking.
  const bookedOk = (r) => !!(r && (r.created || r.duplicate) && r.record_id);

  const records = [];
  // The pending link may already exist in CRM. Never offer replacement slots.
  const review = result => ({
    booked_all: false, partial: records.length > 0, records,
    review_required: true, error: result.error,
  });
  const fail = (failedLink, error) => ({
    booked_all: false,
    partial: records.length > 0,
    records,
    failed_at: failedLink.service_title,
    error,
    hint: records.length
      ? 'Часть записей уже создана (records) — ЧЕСТНО скажи пациенту, что оформлено, а что нет; ' +
        'несостоявшиеся услуги предложи отдельным визитом (get_available_slots) или переведи на администратора.'
      : 'Ничего не оформлено. Вызови get_sequential_slots заново и предложи свежие варианты, ' +
        'либо предложи услуги отдельными визитами.',
  });
  // Канал без номера: первое же звено упало на «нет client_phone» ДО обращения в
  // YClients (проверка номера в create_booking стоит первой), ничего не создано.
  // Флаг пробрасывается наверх — оркестратор на нём сам спрашивает номер, а не
  // считает цепочку проваленной (см. phone-request.js). records тут пуст всегда.
  const needsPhone = (r) => ({
    needs_phone: r.needs_phone === true, needs_name: r.needs_name === true,
    contact_facts: confirmation.formatOffer(offer),
    invalid_args: true, booked_all: false, partial: false, records: [], error: r.error,
  });

  if (offer.booking_mode === 'single_record') {
    // Один мастер, без перерыва: одна запись, услуги добавляются в неё.
    const [first, ...rest] = items;
    let r1;
    try { r1 = await bookOne(first); }
    catch (e) { return fail(first, e.message); }
    if (r1?.review_required) return review(r1);
    if (phoneRequest.isNeedsContact(r1)) return needsPhone(r1);
    if (!bookedOk(r1)) return fail(first, (r1 && r1.error) || 'запись не создана');
    records.push(confirmation.recordFact(first, r1.record_id));
    if (rest.length) {
      let r2;
      try {
        r2 = await modifyServices(salonId, {
          record_id: r1.record_id,
          add_service_yc_ids: rest.map(l => l.service_yc_id),
        }, ctx);
      } catch (e) { return fail(rest[0], e.message); }
      if (!r2 || !r2.modified) return fail(rest[0], (r2 && r2.error) || 'услуги не добавились в запись');
      records[0].services_count = r2.services_count;
      records[0].services = items.map(l => l.service_title);
      records[0].service_yc_ids = items.map(l => l.service_yc_id);
    }
    // Вариант оформлен — снимаем его с витрины активных вариантов в промпте
    // (кэш живёт до 30 минут, слот теперь занят нашей же записью). take его
    // по-прежнему отдаёт: повторный book_chain тем же option_id идемпотентен.
    offers.markBooked(salonId, ctx.dialogKey, input.option_id, { nowMs: ctx.nowMs });
    return { booked_all: true, records };
  }

  // separate_records: отдельная запись на каждый шаг (разные мастера или перерыв —
  // схлопывать нельзя, зазор потерялся бы; см. buildVariant в get-sequential-slots).
  for (const l of items) {
    let r;
    try { r = await bookOne(l); }
    catch (e) { return fail(l, e.message); }
    if (r?.review_required) return review(r);
    if (phoneRequest.isNeedsContact(r) && !records.length) return needsPhone(r);
    if (!bookedOk(r)) return fail(l, (r && r.error) || 'запись не создана');
    records.push(confirmation.recordFact(l, r.record_id));
  }
  offers.markBooked(salonId, ctx.dialogKey, input.option_id, { nowMs: ctx.nowMs });
  return { booked_all: true, records };
}

module.exports = { schema, run };
