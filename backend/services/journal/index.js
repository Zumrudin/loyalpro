'use strict';
const { db, pool } = require('../../db');
const yc = require('./yclients');
const m = require('./model');
const localCatalog = require('../service-catalog');
const sources = require('./sources');
const overlay = require('./overlay');
const audit = require('./audit');
const mirror = require('./mirror');
const prefs = require('./record-prefs');
async function salonFor(salonId) {
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [salonId]);
  if (!salon) m.fail('Салон не найден.', 404);
  return salon;
}
const shiftDate = (date, days) => new Date(Date.parse(date + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
async function catalog(salon, src = sources.live(salon)) {
  const [staff, services] = await Promise.all([src.staff(), src.services()]);
  return { staff: staff.filter(s => !s.fired && !m.isAdministrator(s)), services };
}
// Position and photo for the record card header (only when YClients has them).
function staffProfile(s) {
  const out = {};
  const position = String((typeof s.position === 'object' ? s.position?.title : s.position) || s.specialization || '').trim();
  if (position) out.specialization = position.slice(0, 120);
  const avatar = String(s.avatar_big || s.avatar || '');
  if (/^https:\/\//.test(avatar) && !/no-master/.test(avatar)) out.avatar = avatar;
  return out;
}
// Schedules of a staff list for one date with bounded concurrency (a burst
// against the shared YClients quota is avoided; cached schedules are local).
async function staffForDate(src, list, date) {
  const lookup = src.kind === 'local' && src.schedules
    ? await src.schedules(list.map(s => s.id), date, date) : null;
  const staff = new Array(list.length);
  const width = src.kind === 'local' ? list.length : 3;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => {
    while (next < list.length) {
      const index = next++, s = list[index];
      const schedule = lookup ? lookup(s.id, date) : await src.schedule(s.id, date);
      staff[index] = { id: Number(s.id), name: String(s.name || 'Сотрудник'), ...staffProfile(s), ...m.staffSchedule(schedule, date) };
    }
  }));
  return staff;
}
const weekStart = date => {
  const dow = new Date(date + 'T12:00:00Z').getUTCDay();
  return shiftDate(date, -((dow + 6) % 7));
};
async function resourceChoices(src) {
  try { return m.normalizeResources(await src.resources?.()); }
  catch (e) {
    if (e.code === 'cache_cold') return [];
    throw e;
  }
}
async function day(salonId, date, src) {
  const salon = await salonFor(salonId);
  if (!src) src = await sources.forSalon(salon);
  const [staffSource, local, records, labels, resources] = await Promise.all([src.staff(),
    src.kind === 'local' ? localCatalog.forJournal(salonId, { includeLocal: true }) : localCatalog.forJournal(salonId),
    src.records(shiftDate(date, -1), shiftDate(date, 1)),
    typeof src.labels === 'function' ? Promise.resolve().then(() => src.labels()).catch(() => []) : [], resourceChoices(src)]);
  const data = { staff: staffSource.filter(s => !s.fired && !m.isAdministrator(s)) };
  const staff = await staffForDate(src, data.staff, date);
  return {
    date, fetchedAt: new Date().toISOString(),
    staff,
    services: local.services, categories: local.categories, serviceSource: 'internal',
    labels: m.normalizeLabels(labels), resources,
    records: m.recordsForDay(records, date),
    freshness: await mirror.freshness(salonId),
    unsent: await require('./dispatch').summary(salonId).catch(() => null),
    source: src.kind,
  };
}
// Week view (spec 2026-11-12 §3.1): one master x 7 days from Monday, built
// with the same pieces as the day (staffSchedule + recordsForDay).
async function week(salonId, date, staffId, src, scope, includeHistory = false) {
  const salon = await salonFor(salonId);
  if (!src) src = await sources.forSalon(salon);
  const from = weekStart(date);
  const dates = Array.from({ length: 7 }, (_, i) => shiftDate(from, i));
  const [staffSource, records, labels, resources] = await Promise.all([src.staff(), src.records(shiftDate(from, -1), shiftDate(from, 7)),
    typeof src.labels === 'function' ? Promise.resolve().then(() => src.labels()).catch(() => []) : [], resourceChoices(src)]);
  const list = staffSource.filter(s => (!scope || scope.staff(s.id)) && !s.fired && !m.isAdministrator(s));
  const archive = require('./calendar-archive');
  const history = includeHistory ? await archive.load(salonId, from, dates[6], scope) : [];
  const past = includeHistory ? dates.flatMap(d => m.recordsForDay(records, d).filter(scope.visible)).concat(history) : [];
  list.push(...archive.missingStaff(list, past));
  const allStaff = list.map(s => ({ id: Number(s.id), name: String(s.name || 'Сотрудник') }));
  let chosen = staffId ? list.find(s => Number(s.id) === Number(staffId)) : null;
  if (staffId && !chosen) m.fail('Сотрудник недоступен.', 404);
  const lookup = src.kind === 'local' && src.schedules
    ? await src.schedules(chosen ? [chosen.id] : list.map(s => s.id), from, dates[6]) : null;
  // Never scan the live API to select the first working employee.
  if (!chosen && src.kind === 'local' && (lookup || src.cachedSchedule)) {
    outer: for (const s of list) for (const d of dates) {
      if (scope && !scope.date(d)) continue;
      const cached = lookup ? lookup(s.id, d) : await src.cachedSchedule(s.id, d);
      if (cached && m.staffSchedule(cached, d).working) { chosen = s; break outer; }
    }
  }
  chosen = chosen || list.find(s => past.some(r => r.staffId === Number(s.id))) || list[0] || null;
  const base = { from, to: dates[6], allStaff, labels: m.normalizeLabels(labels), resources, fetchedAt: new Date().toISOString(),
    freshness: await mirror.freshness(salonId), source: src.kind };
  if (!chosen) return { ...base, staff: null, days: dates.map(d => ({ date: d, working: false, workRanges: [], records: [] })) };
  const id = Number(chosen.id);
  const days = [];
  for (const d of dates) {
    if (scope && !scope.date(d)) {
      days.push({ date: d, working: false, workRanges: [], records: [], restricted: true });
      continue;
    }
    const sched = chosen.archiveOnly ? { working: false, workRanges: [] } : m.staffSchedule(lookup ? lookup(id, d) : await src.schedule(id, d), d);
    days.push({ date: d, ...sched,
      records: m.recordsForDay(records, d).concat(history.filter(r => r.date === d)).filter(r => r.staffId === id && (!scope || scope.visible(r))) });
  }
  return { ...base, staff: { id, ...(chosen.archiveOnly && { archiveOnly: true }), name: String(chosen.name || 'Сотрудник') }, days };
}
async function mirroredRecord(salon, id) {
  const row = await db.oneOrNone(`${sources.RECORD_SELECT} AND r.yclients_record_id=$2`, [salon.id, id]);
  const record = sources.withClientDisplayName(row);
  if (!record) m.fail('Запись не найдена в журнале.', 404);
  return record;
}
async function queuedRecord(salonId, id) {
  // Not yet in YClients: a queued create package of this salon.
  const row = await db.oneOrNone('SELECT * FROM journal_outbox WHERE salon_id=$1 AND id=$2', [salonId, -id]);
  // Already created in YClients: the card opened under the queue id must
  // become the REAL record. The synthetic draft carries internal service
  // ids and its own edit version, so saving an edit from it always failed
  // with «Запись изменилась» (10.11.2026, record 2132846785).
  if (row && row.overlay?.kind === 'create' && Number(row.yclients_record_id) > 0) {
    return { syncedId: Number(row.yclients_record_id) };
  }
  if (!row || row.overlay?.kind !== 'create' || row.status === 'cancelled') m.fail('Запись не найдена.', 404);
  // Changes saved for the unsent new record (status, services, time, payments).
  const children = await db.any("SELECT * FROM journal_outbox WHERE salon_id=$1 AND create_outbox_id=$2 AND status IN ('queued','running','failed') ORDER BY id", [salonId, -id]);
  const r = overlay.applyOverlay([], [row, ...children])[0];
  if (!r) m.fail('Запись не найдена.', 404);
  return { row, children, record: r };
}
async function detail(salonId, id) {
  if (id < 0) {
    const queued = await queuedRecord(salonId, id);
    if (queued.syncedId) return detail(salonId, queued.syncedId);
    const { row, children, record: r } = queued;
    const queuedPay = [row, ...children].some(x => ['queued', 'running'].includes(x.status)
      && (x.steps || []).some(s => s.kind === 'pay' && s.state !== 'done'));
    const createStep = (row.steps || []).find(s => s && s.kind === 'create');
    const notify = r.notify_client ?? createStep?.params?.notifyClient ?? true;
    const out = { ...m.normalizeRecord(r, { withPhone: true }), notifyClient: notify !== false };
    const payment = require('./payments-local').localOptions({ recordId: id, record: r,
      external: await require('./payments-local').externalPayments(salonId, id) });
    return { ...out, paidFull: out.paidFull || (payment.summary.paidConfirmed > 0 && payment.due === 0),
      paymentSummary: payment.summary, paymentDetails: payment.paid, paid: out.paid || queuedPay || payment.summary.paidConfirmed > 0, paymentSync: queuedPay && [row, ...children].some(x => x.released_at != null && (x.steps || []).some(s => s.kind === 'pay' && s.state !== 'done')) };
  }
  const salon = await salonFor(salonId);
  const src = await sources.forSalon(salon);
  let r;
  if (src.kind === 'local') {
    const base = await mirroredRecord(salon, id);
    const [open, ledger, external, certificateUses] = await Promise.all([
      sources.openOutbox(salonId),
      db.any("SELECT * FROM journal_financial_transactions WHERE salon_id=$1 AND yclients_record_id=$2 AND state IN ('confirmed','pending')", [salonId, id]),
      require('./payments-local').externalPayments(salonId, id),
      require('../certificate-visit').active(salonId, id),
    ]);
    const rows = open.filter(x => x.yclients_record_id != null && Number(x.yclients_record_id) === Number(id));
    r = overlay.applyOverlay([base], rows)[0];
    // The mirror learns about a payment only from the YClients webhook, seconds
    // after our own package finished — meanwhile the card showed «не оплачено»
    // and unlocked status/service edits of a paid visit. Our ledger (confirmed
    // or unresolved) and queued pay steps are known earlier and decide too.
    const payRows = rows.filter(x => ['queued', 'running'].includes(x.status)
      && (x.steps || []).some(s => s.kind === 'pay' && s.state !== 'done'));
    const queuedPay = payRows.length > 0;
    const ledgerPaid = require('./record-edit').hasActivePayments(ledger || []);
    const pref = r.notify_client ?? (await notifyPref(salonId, id));
    const out = { ...m.normalizeRecord(r, { withPhone: true }), notifyClient: pref !== false };
    // paymentSync = the payment is on its way (released); an unreleased one waits for dispatch.
    const payment = require('./payments-local').localOptions({ recordId: id, record: r, ledger, external, certificateUses });
    return { ...out, paid: out.paid || ledgerPaid || queuedPay || payment.summary.paidConfirmed > 0,
      paidFull: out.paidFull || (payment.summary.paidConfirmed > 0 && payment.due === 0),
      paymentSummary: payment.summary, paymentDetails: payment.paid,
      paymentSync: payRows.some(x => x.released_at != null) };
  } else {
    r = await yc.getRecord(salon, id);
  }
  return { ...m.normalizeRecord(r, { withPhone: true }), notifyClient: (await notifyPref(salonId, id)) !== false };
}
// «Не уведомлять клиента» (journal_record_prefs); no row or a failed read = notify.
async function notifyPref(salonId, id) {
  return (await prefs.get(salonId, id).catch(() => null))?.notify_client ?? true;
}
// `src` defaults to live YClients: the write path (prepare) must verify against
// the source of truth. Only slots() (a UI read) passes the local source.
async function availability(salon, draft, record, src = sources.live(salon), appointmentAccess) {
  const { staff, services } = await catalog(salon, src);
  if (!staff.some(s => Number(s.id) === draft.staffId)) m.fail('Сотрудник недоступен.', 409);
  const includeLocal = src.kind === 'local';
  const local = !record && draft.serviceSource === 'internal'
    ? await (includeLocal ? localCatalog.resolve(salon, draft.serviceIds, { includeLocal }) : localCatalog.resolve(salon, draft.serviceIds))
    : null;
  if (draft.action === 'create') require('./line-permissions').checkCreate(draft, appointmentAccess, local);
  if (local && local.some(s => !localCatalog.journalService(s).staffIds.includes(draft.staffId))) m.fail('Услуга не назначена сотруднику во внутреннем каталоге.',409);
  const ids = record ? (record.services || []).map(s => Number(s.id)) : local ? local.map(s => Number(s.yclients_id) || -Number(s.id)) : draft.serviceIds;
  if (!ids?.length) m.fail('В записи нет услуг.', 409);
  if (!local && (!record || Number(record.staff_id) !== draft.staffId)) {
    await require('./service-assignments').requireAssigned(salon.id, ids, draft.staffId, { includeLocal });
  }
  const localIds = [...new Set(ids.filter(id => id < 0).map(id => -id))];
  const localOnly = includeLocal && localIds.length
    ? (local || await localCatalog.resolve(salon, localIds, { includeLocal })).filter(s => s.yclients_id == null)
    : [];
  const selected = ids.map(id => id < 0 ? localOnly.find(s => Number(s.id) === -id) : services.find(s => Number(s.id) === id));
  const policy = require('../service-catalog-policy');
  const managed = !local && (!record || Number(record.staff_id) !== draft.staffId) ? await policy.load(salon.id) : new Map();
  const effective = ids.map(id => policy.pair(managed, id, draft.staffId));
  if (selected.some(s => !s || s.deleted || s.is_deleted || s.archive)) m.fail('Услуга недоступна.', 409);
  // Staff journal uses the full management catalog (including services hidden
  // from online booking). Unknown assignments fail closed.
  if (selected.some(s => !Array.isArray(s.staff) || !s.staff.some(x => Number(x.id || x) === draft.staffId))) {
    m.fail('Не подтверждена доступность услуг у сотрудника. Проверьте настройки YClients.', 409);
  }
  const computed = record ? Number(record.seance_length) / 60 : local ? local.reduce((sum,s) => { const info=localCatalog.journalService(s);return sum+(info.staffDetails.find(x=>x.id===draft.staffId)?.duration || info.duration)*(draft.lines?.find(l=>l.serviceId===Number(s.id))?.quantity || draft.quantities?.[s.id] || 1); },0) : selected.reduce((total, s, index) => {
    const specific = (s.staff || []).find(x => Number(x.id) === draft.staffId);
    const seconds = effective[index] ? effective[index].duration * 60 : Number(specific?.seance_length || s.duration);
    if (!(seconds > 0)) m.fail('Для услуги не задана длительность.', 409);
    return total + seconds / 60 * (draft.lines?.find(line => line.serviceId === Number(s.id))?.quantity || draft.quantities?.[s.id] || 1);
  }, 0);
  // An explicit length from the card / resize handle (12.11.2026) wins.
  const override = Number(draft.durationOverride);
  const duration = Number.isInteger(override) && override > 0 ? override : computed;
  // Technical break: the edited value, else the record's own, else none.
  const breakMinutes = m.nonNegSeconds(draft.technicalBreak !== undefined ? draft.technicalBreak
    : record ? record.technical_break_duration : 0) / 60;
  if (!(duration > 0 && duration <= 1440)) m.fail('Некорректная длительность записи.', 409);
  const resourceIds = [...new Set(selected.flatMap(s => (s.resources || []).map(String)))];
  const assignedIds = draft.resourceInstanceIds ?? m.recordResourceIds(record || {});
  const [schedule, rawRecords, resources] = await Promise.all([
    src.schedule(draft.staffId, draft.date),
    src.records(shiftDate(draft.date, -1), shiftDate(draft.date, 1)),
    resourceIds.length || assignedIds.length ? src.resources() : [],
  ]);
  const records = m.withResourceGroups(rawRecords, services);
  const slotInput = { ...draft, duration, breakMinutes, schedule, records, resourceIds, resources,
    resourceInstanceIds: assignedIds, excludeId: record?.id };
  const extension = draft.action === 'create' && override > computed ? { time: draft.time, serviceDuration: computed } : null;
  return { duration, ...m.slotAvailability(slotInput, extension), ...(override > 0 && !record ? { serviceDuration: computed } : {}),
    ...(local ? {servicePayload:local.map((s, index) => {const info=localCatalog.journalService(s);const price=info.staffDetails.find(x=>x.id===draft.staffId)?.priceMin ?? info.priceMin;const line=draft.lines?.find(l=>l.serviceId===Number(s.id));return line?{id:ids[index],amount:line.quantity,cost_per_unit:line.unitPrice,first_cost:line.gross,discount:line.discount,cost:line.total}:{id:ids[index],...(price==null?{}:{cost:price})};})}: effective.some(Boolean) ? { servicePayload: ids.map((id, index) => {
    const line = draft.lines?.find(l => l.serviceId === id);
    if (line) return { id, amount: line.quantity, cost_per_unit: line.unitPrice, first_cost: line.gross, discount: line.discount, cost: line.total };
    const price = effective[index]?.priceMin;
    return { id, ...(price == null ? {} : { cost: price }) };
  }) } : {}) };
}
async function slots(salonId, draft) {
  const salon = await salonFor(salonId);
  const src = await sources.forSalon(salon);
  if (draft.recordId < 0) {
    const queued = await queuedRecord(salonId, draft.recordId);
    if (queued.record) return availability(salon, draft, queued.record, src);
    draft = { ...draft, recordId: queued.syncedId };
  }
  let record = null;
  if (draft.recordId) {
    if (src.kind === 'local') {
      const [base, rows] = await Promise.all([mirroredRecord(salon, draft.recordId), sources.openOutbox(salonId)]);
      record = overlay.applyOverlay([base], rows.filter(row => Number(row.yclients_record_id) === draft.recordId))[0];
    } else record = await yc.getRecord(salon, draft.recordId);
  }
  return availability(salon, draft, record, src);
}
function editable(r) {
  if (r.deleted || Number(r.attendance) === -1) m.fail('Запись уже отменена или удалена.', 409);
  if (Number(r.attendance) === 1 || r.paid_full || Number(r.paid_amount) > 0) m.fail('Сначала удалите оплаты визита; пришедший визит не переносится и не отменяется.', 409);
}
function verifyClient(record, expectedClientId) {
  if (expectedClientId != null && (!record?.client || Number(record.client.id) !== Number(expectedClientId))) {
    m.fail('Запись не найдена.', 404);
  }
}
async function prepare(salon, draft, opts = {}) {
  if (draft.edit?.resourceInstanceIds !== undefined) m.fail('Назначение аппаратов сохраняется локально в журнале.', 409);
  if (draft.action === 'create' && draft.selectedClientId && !opts.outboxId && opts.appointmentAccess &&
      (!opts.appointmentAccess.viewPhone || !opts.appointmentAccess.editComposition)) m.fail('Нет права выбирать клиента.',403);
  if (draft.action === 'delete') {
    let rec;
    try { rec = await yc.getRecord(salon, draft.recordId); }
    catch (e) { if (m.isNotFound(e)) return { alreadyDeleted: true }; throw e; }
    if (rec.deleted) return { alreadyDeleted: true };
    if (m.revision(rec) !== draft.version) m.fail('Запись изменилась. Откройте карточку заново.', 409, 'stale');
    if (rec.paid_full || Number(rec.paid_amount) > 0) m.fail('Сначала удалите оплаты визита.', 409);
    if (Number(rec.attendance) === 1) m.fail('Пришедший визит нельзя удалить: сначала смените статус визита.', 409);
    return {};
  }
  let record;
  if (draft.action !== 'create') {
    record = await yc.getRecord(salon, draft.recordId);
    verifyClient(record, opts.expectedClientId);
    if (m.revision(record) !== draft.version) m.fail('Запись изменилась. Откройте карточку заново.', 409, 'stale');
    if (draft.action !== 'edit') editable(record);
  }
  if (draft.action === 'edit') {
    const patch = await require('./record-edit').patch(salon, record, draft.edit, sources.live(salon), availability, opts.paid === true, opts.appointmentAccess);
    if (Array.isArray(patch.record_labels)) patch.record_labels = m.recordExtras(patch).record_labels;
    if (draft.edit.client) {
      const { name, phone } = draft.edit.client;
      patch.client = await require('./booking-client').forDispatch(salon, {clientName:name, clientPhone:phone}, true);
    }
    return { staff_id: record.staff_id, services: record.services, client: record.client,
      datetime: record.datetime, seance_length: record.seance_length, comment: record.comment || '',
      attendance: record.attendance, ...m.recordExtras(record), ...patch, save_if_busy: false, send_sms: false };
  }
  if (draft.action === 'create' || draft.action === 'move') {
    const available = await availability(salon, draft, record, sources.live(salon), opts.appointmentAccess);
    if (!available.slots.includes(draft.time)) m.fail('Время уже занято или вне графика. Выберите другое.', 409, 'slot_taken');
    return {
      ...(record ? {
        client: record.client, services: record.services, comment: record.comment || '', attendance: record.attendance,
        ...m.recordExtras(record),
        ...(draft.technicalBreak !== undefined ? { technical_break_duration: draft.technicalBreak } : {}),
      } : {
        client: await require('./booking-client').forDispatch(salon, draft, !!opts.outboxId),
        services: available.servicePayload || draft.serviceIds.map(id => ({ id })), comment: draft.comment,
      }),
      staff_id: draft.staffId, datetime: `${draft.date}T${draft.time}:00+03:00`,
      seance_length: available.duration * 60, save_if_busy: false, send_sms: false,
      // Our package id travels with the new record: the create webhook can
      // arrive before we know the record id (notifications, task 5).
      ...(!record && prefs.API_ID.test(String(opts.apiId || '')) ? { api_id: opts.apiId } : {}),
    };
  }
  const body = {
    staff_id: record.staff_id, services: record.services, client: record.client,
    datetime: record.datetime, seance_length: record.seance_length,
    comment: record.comment || '', attendance: draft.action === 'confirm' ? 2 : -1, ...m.recordExtras(record),
    save_if_busy: false, send_sms: false,
  };
  if (draft.action === 'cancel') {
    body.seance_length = 300;
    const all = await yc.list(salon, `/company/${salon.yclients_company_id}/services/`);
    const suppress = all.find(s => String(s.title).toLowerCase().includes('запрет на отправку'));
    if (suppress && !body.services.some(s => Number(s.id) === Number(suppress.id))) body.services = [...body.services, { id: suppress.id }];
  }
  return body;
}
// Session lock serializes this journal's writes across processes. The pending
// marker is AUTOCOMMITTED before the external effect, surviving a process crash.
// Other writers (Mila / YClients UI) are still arbitrated by save_if_busy=false.
async function mutate(salonId, userId, draft, opts = {}) {
  const conn = await pool.connect();
  let locked = false, broken = false;
  const requestHash = m.fingerprint(draft);
  try {
    locked = !!(await conn.query('SELECT pg_try_advisory_lock(17291, $1) AS locked', [salonId])).rows[0]?.locked;
    if (!locked) m.fail('Сохраняется другая запись. Повторите через несколько секунд.', 409, 'busy');
    const prior = (await conn.query('SELECT request_hash, state, result FROM journal_operations WHERE salon_id=$1 AND operation_id=$2', [salonId, draft.operationId])).rows[0];
    if (prior) {
      if (prior.request_hash !== requestHash) m.fail('Ключ операции уже использован для других данных.', 409);
      if (prior.state === 'reviewed') m.fail('Операция сверена вручную. Для нового действия откройте новую форму.', 409, 'reviewed');
      if (prior.state === 'rejected') m.fail('YClients отклонил операцию. Обновите данные и повторите.', 409, 'rejected');
      if (prior.state === 'done') {
        const { _localAudit: _audit, ...publicResult } = prior.result || {};
        return { ...publicResult, duplicate: true };
      }
      m.fail('Результат операции ещё не подтверждён. Проверьте запись в YClients перед новой попыткой.', 409, 'uncertain');
    }
    // Block a different key while an uncertain operation is unresolved. This
    // also protects a fresh page/tab after an upstream timeout or server crash.
    const uncertain = (await conn.query("SELECT operation_id FROM journal_operations WHERE salon_id=$1 AND state='pending' LIMIT 1", [salonId])).rows[0];
    if (uncertain) m.fail('Есть операция с неподтверждённым результатом. Требуется сверка с YClients.', 409, 'blocked_pending');
    const salon = await salonFor(salonId);
    // Uncertain funds belong to a visit, not to every booking in the salon.
    // Creating an unrelated visit has no financial side effect.
    if (draft.recordId) {
      const paymentPending = (await conn.query("SELECT operation_id FROM journal_financial_transactions WHERE salon_id=$1 AND yclients_record_id=$2 AND yclients_company_id=$3 AND state='pending' LIMIT 1", [salonId,draft.recordId,salon.yclients_company_id])).rows[0];
      if (paymentPending) m.fail('У этого визита есть неподтверждённая оплата. Сначала выполните сверку.',409,'payment_pending');
    }
    let ledgerPaid = false;
    if (draft.recordId) {
      const ledger = (await conn.query("SELECT action, method, external_ids, target_transaction_id FROM journal_financial_transactions WHERE salon_id=$1 AND yclients_record_id=$2 AND yclients_company_id=$3 AND state='confirmed'", [salonId,draft.recordId,salon.yclients_company_id])).rows;
      ledgerPaid = require('./record-edit').hasActivePayments(ledger);
      // `patch` must compare the requested duration with the live record before
      // granting the paid-visit exception. Every other action still stops here.
      if (ledgerPaid && !(draft.action === 'edit' && require('./record-edit').isDurationOnlyEdit(draft.edit))) {
        m.fail(draft.action === 'delete' ? 'Сначала удалите оплаты визита.' : 'У визита есть оплаты. Сначала удалите оплаты визита.',409);
      }
    }
    const body = await prepare(salon, draft, { ...opts, paid: ledgerPaid });
    let beforeRecord = null;
    if (draft.recordId && !body?.alreadyDeleted) {
      beforeRecord = await yc.getRecord(salon, draft.recordId);
      verifyClient(beforeRecord, opts.expectedClientId);
    }
    if (beforeRecord && m.revision(beforeRecord) !== draft.version) {
      m.fail('Запись изменилась. Откройте карточку заново.', 409, 'stale');
    }
    let directAudit = null;
    if (!opts.outboxId) {
      // Resolve the actor before the pending marker and before the external
      // effect: a local read failure must never turn a successful YClients
      // write into an artificial uncertain outcome.
      const actorRow = (await conn.query('SELECT name FROM users WHERE salon_id=$1 AND id=$2', [salonId, userId])).rows[0];
      directAudit = { ...audit.direct(draft, body, beforeRecord), actor: {
        userId: Number(userId) || null, name: String(actorRow?.name || 'Неизвестный сотрудник') } };
    }
    await conn.query(`INSERT INTO journal_operations (salon_id, operation_id, user_id, action, record_id, request_hash, state, result)
      VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`, [salonId, draft.operationId, userId, draft.action, draft.recordId || null,
      requestHash, directAudit ? JSON.stringify({ _localAudit: directAudit }) : null]);
    let result;
    try {
      result = draft.action !== 'delete' ? await yc.write(salon, draft.recordId, body)
        : body.alreadyDeleted ? { recordId: draft.recordId, alreadyDeleted: true }
        : await yc.remove(salon, draft.recordId);
      let storedResult = result;
      // Outbox packages already carry overlay.audit captured before any YClients
      // request. Compatibility routes have no outbox, so retain their audit in
      // the existing operation result without changing the API response.
      if (directAudit) storedResult = { ...result, _localAudit: directAudit };
      await conn.query("UPDATE journal_operations SET state='done', result=$3, record_id=$4, updated_at=NOW() WHERE salon_id=$1 AND operation_id=$2",
        [salonId, draft.operationId, JSON.stringify(storedResult), result.recordId]);
    } catch (error) {
      // YClients re-read the record after a 404/409 DELETE and it is alive: nothing was deleted.
      if (error instanceof m.JournalError && error.code === 'delete_refused') {
        await conn.query("UPDATE journal_operations SET state='rejected', updated_at=NOW() WHERE salon_id=$1 AND operation_id=$2", [salonId, draft.operationId]);
        throw error;
      }
      // A definite HTTP validation/auth/rate rejection has no ambiguous write.
      if ([400, 401, 403, 404, 422, 429].includes(error.response?.status)) {
        await conn.query("UPDATE journal_operations SET state='rejected', updated_at=NOW() WHERE salon_id=$1 AND operation_id=$2", [salonId, draft.operationId]);
        m.fail('YClients отклонил операцию. Проверьте доступ, время и данные записи.', 409, 'rejected');
      }
      m.fail('Не удалось подтвердить результат. Проверьте запись в YClients; повторная отправка заблокирована.', 409, 'uncertain');
    }
    return result;
  } catch (e) {
    if (e.code === '42P01') m.fail('Журнал ещё не подготовлен: требуется миграция базы.', 503);
    throw e;
  } finally {
    if (locked) {
      try { await conn.query('SELECT pg_advisory_unlock(17291, $1)', [salonId]); }
      catch (_) { broken = true; }
    }
    conn.release(broken);
  }
}
async function pending(salonId) {
  return db.any("SELECT operation_id, action, record_id, created_at FROM journal_operations WHERE salon_id=$1 AND state='pending' ORDER BY created_at", [salonId]);
}
// Human reconciliation is explicit and owner-only in the router. No booking is
// retried or deleted. The original key remains permanently non-replayable.
async function review(salonId, userId, operationId) {
  const conn = await pool.connect();
  let locked = false, broken = false;
  try {
    locked = !!(await conn.query('SELECT pg_try_advisory_lock(17291, $1) AS locked', [salonId])).rows[0]?.locked;
    if (!locked) m.fail('Операция ещё выполняется. Дождитесь результата.', 409);
    const result = await conn.query("UPDATE journal_operations SET state='reviewed', reviewed_by=$3, updated_at=NOW() WHERE salon_id=$1 AND operation_id=$2 AND state='pending' RETURNING operation_id", [salonId, operationId, userId]);
    if (!result.rows.length) m.fail('Неподтверждённая операция не найдена.', 404);
    return { reviewed: true };
  } finally {
    if (locked) try { await conn.query('SELECT pg_advisory_unlock(17291, $1)', [salonId]); } catch (_) { broken = true; }
    conn.release(broken);
  }
}
module.exports = { day, week, weekStart, detail, slots, mutate, prepare, availability, pending, review, salonFor, staffProfile };
