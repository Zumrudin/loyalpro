'use strict';
// A journal session is a durable local save. Pending legacy payment data
// retains its original state and is never exported.
const crypto = require('crypto');
const { db, withTransaction } = require('../../db');
const config = require('../../config');
const m = require('./model');
const pricing = require('./pricing');
const sources = require('./sources');
const index = require('./index');
const localCatalog = require('../service-catalog');
const passes = require('../abonements/visit');
const reversal = require('../abonements/reversal');
const certificateVisit = require('../certificate-visit');
const paymentsLocal = require('./payments-local');
const finOps = require('../finance-ops');
const audit = require('./audit');
const consumables = require('../stock/consumables');
const stockStore = require('../stock/store');
const { StockError } = require('../stock/model');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PAYMENTS = 10, MAX_REMOVES = 10, MAX_DROPS = 10;
const DUMMY_VERSION = '0'.repeat(64);
const kop = v => Math.round((Number(v) || 0) * 100);
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const present = v => v !== undefined && v !== null;

function amountOf(value) {
  let cents;
  try { cents = pricing.money(value); } catch (e) { m.fail(e.message); }
  if (cents <= 0) m.fail('Сумма оплаты должна быть больше нуля.');
  return cents / 100;
}
function methodOf(p) {
  if (!['account', 'loyalty_card'].includes(p.method)) m.fail('Способ оплаты не поддерживается.');
  return { method: p.method, methodId: m.positiveId(p.methodId), amount: amountOf(p.amount) };
}
function parsePayment(p) {
  if (!isObject(p)) m.fail('Некорректная оплата.');
  const out = methodOf(p);
  if (p.confirmArrival !== undefined) {
    if (p.confirmArrival !== true) m.fail('Некорректное подтверждение прихода.');
    if (p.method !== 'account') m.fail('Подтверждение прихода доступно только при оплате в кассу.');
    out.confirmArrival = true;
  }
  return out;
}
function parseRemove(p) {
  if (!isObject(p)) m.fail('Некорректное удаление оплаты.');
  return { transactionId: m.nonZeroId(p.transactionId), ...methodOf(p) };
}
// A payment saved in the journal but not yet sent: dropped from its package locally.
function parseDrop(p) {
  if (!isObject(p)) m.fail('Некорректное удаление оплаты.');
  if (!UUID.test(p.opId || '')) m.fail('Некорректное удаление оплаты.');
  return { outboxId: m.positiveId(p.outboxId), opId: String(p.opId).toLowerCase() };
}
function listOf(value, max, parse, label) {
  if (!present(value)) return [];
  if (!Array.isArray(value)) m.fail(`Некорректный список: ${label}.`);
  if (value.length > max) m.fail(`Слишком много операций: ${label} (не больше ${max}).`);
  return value.map(parse);
}

function parseSession(body) {
  if (!isObject(body)) m.fail('Некорректные данные.');
  if (!UUID.test(body.sessionId || '')) m.fail('Некорректный ключ формы.');
  const hasRecord = present(body.recordId), hasCreate = present(body.create);
  if (hasRecord === hasCreate) m.fail('Укажите либо запись, либо данные новой записи.');
  const out = { sessionId: body.sessionId };
  if (hasRecord) {
    // Negative ids are new records not yet sent to YClients (-outbox id):
    // their changes are queued after the create package.
    out.recordId = m.nonZeroId(body.recordId);
  } else {
    if (!isObject(body.create)) m.fail('Некорректные данные новой записи.');
    const { operationId, ...draft } = m.parseDraft({ ...body.create, operationId: body.sessionId }, 'create');
    const { customColor, labelIds, resourceInstanceIds } = body.create;
    if (customColor !== undefined || labelIds !== undefined || resourceInstanceIds !== undefined) {
      Object.assign(draft, require('./record-edit').parse({ customColor, labelIds, resourceInstanceIds }));
    }
    out.create = draft;
  }
  if (present(body.edit)) {
    if (!hasRecord) m.fail('Изменение доступно только для сохранённой записи.');
    out.edit = require('./record-edit').parse(body.edit);
    // Status/services and time/staff of the same card go in ONE package
    // (move first, then edit). Payments and confirm/cancel stay separate.
    // Delete takes no edit: [edit, delete] PUT the unsaved card change and then
    // failed on delete, leaving the record changed (review 13.11.2026). A
    // deletion notifies nobody, so «не уведомлять» is not needed with it either.
    if (body.status === 'delete') m.fail('Сначала сохраните или отмените изменения карточки.', 409);
    if (present(body.status) || body.payments?.length || body.removePayments?.length || body.dropPayments?.length) m.fail('Сохраните изменения записи отдельно от оплат.');
  }
  if (present(body.move)) {
    if (!hasRecord) m.fail('Перенос доступен только для сохранённой записи.');
    if (!isObject(body.move)) m.fail('Некорректные данные переноса.');
    const d = m.parseDraft({ date: body.move.date, time: body.move.time, staffId: body.move.staffId,
      recordId: Math.abs(out.recordId), version: DUMMY_VERSION, operationId: body.sessionId }, 'move');
    out.move = { date: d.date, time: d.time, staffId: d.staffId };
  }
  if (present(body.status)) {
    if (!hasRecord) m.fail('Статус меняется только у сохранённой записи.');
    if (!['confirm', 'cancel', 'delete'].includes(body.status)) m.fail('Неизвестный статус записи.');
    out.status = body.status;
  }
  if (out.move && out.status === 'cancel') m.fail('Нельзя одновременно перенести и отменить запись.');
  if (out.move && out.status === 'delete') m.fail('Нельзя одновременно перенести и удалить запись.');
  out.payments = listOf(body.payments, MAX_PAYMENTS, parsePayment, 'оплаты');
  out.removePayments = listOf(body.removePayments, MAX_REMOVES, parseRemove, 'удаления оплат');
  out.dropPayments = listOf(body.dropPayments, MAX_DROPS, parseDrop, 'удаления оплат');
  if (out.dropPayments.length && !hasRecord) m.fail('Некорректное удаление оплаты.');
  if (new Set(out.dropPayments.map(d => d.opId)).size !== out.dropPayments.length) m.fail('Одна оплата указана к удалению дважды.');
  const keys = out.removePayments.map(r => r.method + ':' + r.transactionId);
  if (new Set(keys).size !== keys.length) m.fail('Одна оплата указана к удалению дважды.');
  if (out.status === 'cancel' && (out.payments.length || out.removePayments.length)) m.fail('Отменённый визит нельзя оплатить.');
  if (out.status === 'delete' && (out.payments.length || out.removePayments.length)) m.fail('Удалённую запись нельзя оплатить.');
  const selections = listOf(body.abonements,10,passes.parse,'абонементы');
  if (selections.length) {
    if (out.edit || out.move || out.status || out.removePayments.length || out.dropPayments.length)
      m.fail('Сохраните изменения визита отдельно от применения абонемента.');
    if (new Set(selections.map(x=>x.serviceId)).size!==selections.length) m.fail('Услуга уже выбрана.');
    out.abonements = selections;
  }
  const removals = listOf(body.removeAbonements,10,reversal.parse,'отмена списаний');
  if (removals.length) {
    if (!hasRecord || out.edit || out.move || out.status || selections.length ||
        new Set(removals.map(x=>x.passId)).size!==removals.length) m.fail('Проверьте отмену списаний абонемента.');
    out.removeAbonements = removals;
  }
  const certificates = listOf(body.certificates, MAX_PAYMENTS, certificateVisit.parse, 'сертификаты');
  const removeCertificates = listOf(body.removeCertificates, MAX_REMOVES, certificateVisit.parseUndo, 'отмены погашений сертификатов');
  if (certificates.length || removeCertificates.length) {
    if (!(out.recordId > 0) || out.edit || out.move || out.status ||
        (certificates.length && (removeCertificates.length || out.removePayments.length || out.dropPayments.length || out.removeAbonements)) ||
        new Set(removeCertificates.map(item => item.eventId)).size !== removeCertificates.length) {
      m.fail('Сохраните изменения визита и отмены погашений отдельно от применения сертификата.');
    }
    if (certificates.length) out.certificates = certificates;
    if (removeCertificates.length) out.removeCertificates = removeCertificates;
  }
  if (!out.certificates && !out.removeCertificates && !out.removeAbonements && !out.abonements && !out.edit && !out.create && !out.move && !out.status && !out.payments.length && !out.removePayments.length && !out.dropPayments.length) m.fail('Нет изменений для сохранения.');
  return out;
}

// Bonuses before cash: the order verified live on 09.11.2026.
const orderedPayments = session => [
  ...session.payments.filter(p => p.method === 'loyalty_card'),
  ...session.payments.filter(p => p.method === 'account'),
];
const step = (kind, params) => ({ kind, opId: crypto.randomUUID(), params, state: 'pending' });
function buildSteps(session) {
  const steps = [];
  if (session.create) steps.push(step('create', { ...session.create }));
  // Move before edit: a status «arrived» set first would make the move refuse.
  // A new length/break saved with the move is applied by the move itself, so
  // the worker never moves with the old length first (time could be taken in
  // between). Absent fields keep the old params byte-for-byte.
  if (session.move) steps.push(step('move', { date: session.move.date, time: session.move.time, staffId: session.move.staffId,
    ...(session.edit?.seanceLength !== undefined ? { seanceLength: session.edit.seanceLength } : {}),
    ...(session.edit?.technicalBreak !== undefined ? { technicalBreak: session.edit.technicalBreak } : {}) }));
  if (session.edit) steps.push(step('edit', session.edit));
  if (session.status) steps.push(step(session.status, {}));
  for (const item of session.removeAbonements || []) steps.push(step('undo_abonement',item));
  for (const use of session.abonements || []) steps.push(step('abonement',use));
  for (const p of orderedPayments(session)) {
    steps.push(step('pay', { method: p.method, methodId: p.methodId, amount: p.amount, ...(p.confirmArrival ? { confirmArrival: true } : {}) }));
  }
  for (const r of session.removePayments) {
    steps.push(step('remove_payment', { transactionId: r.transactionId, method: r.method, methodId: r.methodId, amount: r.amount }));
  }
  return steps;
}

async function salonFor(salonId) {
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [salonId]);
  if (!salon) m.fail('Салон не найден.', 404);
  return salon;
}
async function createServices(salon, draft, available, src) {
  if (draft.serviceSource === 'internal') {
    // Linked services keep the same ID as mirrored visits. The negative ID
    // of a local-only service keeps it distinct from every linked service.
    const rows = await localCatalog.resolve(salon, draft.serviceIds, { includeLocal: src.kind === 'local' });
    return rows.map((s, i) => {
      const line = draft.lines?.find(l => l.serviceId === Number(s.id));
      const p = available.servicePayload?.[i] || {};
      const cost = line ? line.total : Number(p.cost) || 0;
      const catalogServiceId = Number(s.id);
      const yclientsId = Number(s.yclients_id);
      const stockServiceId = yclientsId || -catalogServiceId;
      return { ...p, id: stockServiceId, catalogServiceId, stockServiceId,
        title: String(s.title || ''), amount: line ? line.quantity : Number(p.amount) || 1,
        ...(line ? { cost_per_unit: line.unitPrice, first_cost: line.gross, discount: line.discount } : {}), cost };
    });
  }
  const all = await src.services();
  return draft.serviceIds.map(id => {
    const s = all.find(x => Number(x.id) === id) || {};
    return { id, stockServiceId: id, title: String(s.title || ''), cost: Number(s.price_min) || 0 };
  });
}
const busy = () => m.fail('Время уже занято. Выберите другое.', 409, 'slot_taken');

function compositionOf(services) {
  const counts = new Map();
  for (const service of services || []) {
    const id = Number(service.stockServiceId ?? service.id);
    const quantity = Number(service.amount ?? service.quantity) || 1;
    counts.set(id, (counts.get(id) || 0) + quantity);
  }
  return [...counts].sort(([a], [b]) => a - b);
}

async function validate(salonId, session, appointmentAccess, offerPasses=false, query) {
  if (session.removeAbonements && !appointmentAccess?.undoAbonement) m.fail('Нет права отменять оплату абонементом.',403);
  if (session.abonements && !appointmentAccess?.redeemAbonement) m.fail('Нет права применять абонементы.',403);
  const salon = await salonFor(salonId);
  const src = query ? sources.local(salon, query) : await sources.forSalon(salon);
  let overlay, ctx, attendance, droppedPayments = [];
  let commentParts;
  let compositionChanged = false;
  if (session.create) {
    const d = session.create;
    if (d.comment && appointmentAccess && !appointmentAccess.addRecordComment) m.fail('Нет права добавлять комментарии к записи.', 403);
    if (d.selectedClientId && appointmentAccess && (!appointmentAccess.viewPhone || !appointmentAccess.editComposition)) m.fail('Нет права выбирать клиента.',403);
    const selectedClient = await require('./booking-client').verify(salonId, d, false, query);
    const available = await index.availability(salon, d, null, src, appointmentAccess);
    if (!available.slots.includes(d.time)) {
      if (!available.overlap) busy();
      if (!d.confirmOverlap) m.fail('Увеличенное время визита пересекается со следующей записью специалиста.', 409, 'RECORD_OVERLAP');
    }
    overlay = {
      ...await require('./record-edit').appearance(d, src),
      ...(d.resourceInstanceIds !== undefined ? { resource_instance_ids: d.resourceInstanceIds } : {}),
      ...(d.technicalBreak !== undefined ? { technical_break_duration: d.technicalBreak } : {}),
      kind: 'create', date: d.date, time: d.time, staffId: d.staffId, duration: available.duration,
      services: await createServices(salon, d, available, src),
      ...(d.lines ? { lines: d.lines.map(l => ({ serviceId: l.serviceId, quantity: l.quantity, total: l.total })) } : {}),
      client: { name: d.clientName, phone: d.clientPhone, ...(selectedClient ? {localId: Number(selectedClient.id)} : {}) }, comment: d.comment, attendance: 0,
    };
    ctx = await paymentsLocal.createContext(salonId, overlay);
    ctx.record = {...ctx.record,staff_id:d.staffId,datetime:d.date+'T'+d.time+':00+03:00'};
    attendance = 0;
  } else {
    ctx = await paymentsLocal.loadContext(salonId, session.recordId);
    if (appointmentAccess?.journalScope) {
      appointmentAccess.journalScope.check(m.normalizeRecord(ctx.record));
    }
    if (session.edit?.notifyClient !== undefined && ctx.record.notify_client === undefined) {
      // The mirror does not carry this local preference. A queued overlay,
      // when present, is already authoritative and must not be replaced.
      let notify = true;
      if (session.recordId > 0) {
        const pref = await require('./record-prefs').get(salonId, session.recordId);
        notify = pref?.notify_client !== false;
      } else {
        const parent = await db.oneOrNone('SELECT steps FROM journal_outbox WHERE salon_id=$1 AND id=$2', [salonId, -session.recordId]);
        const create = (Array.isArray(parent?.steps) ? parent.steps : []).find(s => s?.kind === 'create');
        notify = create?.params?.notifyClient !== false;
      }
      ctx = { ...ctx, record: { ...ctx.record, notify_client: notify } };
    }
    if ((session.dropPayments || []).length) {
      // Only an unsent payment of THIS record can be dropped; the rest of the
      // checks see the visit as it will be without it.
      const drops = new Set(session.dropPayments.map(d => d.outboxId + ':' + d.opId));
      const open = (ctx.queued || []).filter(q => q.kind === 'pay' && drops.has(q.outboxId + ':' + q.opId));
      if (open.length !== drops.size || open.some(q => q.pkgStatus !== 'queued' || q.releasedAt)) m.fail('Оплата уже отправляется или изменена. Обновите форму.', 409, 'drop_conflict');
      droppedPayments = open.map(q => ({ ...q }));
      ctx = { ...ctx, queued: ctx.queued.filter(q => !drops.has(q.outboxId + ':' + q.opId)) };
    }
    const record = ctx.record;
    // A cancellation from the external mirror can leave a local use to reverse.
    const certificateUndoOnly = session.removeCertificates && !session.abonements && !session.removeAbonements &&
      !session.payments.length && !session.removePayments.length && !session.dropPayments.length;
    if (!certificateUndoOnly && (record.deleted || (!session.edit && session.status !== 'delete' && Number(record.attendance) === -1))) {
      m.fail('Запись уже отменена или удалена.', 409);
    }
    if (record.services?.some(s=>s.abonementTitle) &&
        (session.move || session.status || session.edit?.lines || session.edit?.client || session.edit?.attendance===-1))
      m.fail('У визита есть списание по абонементу. Изменение недоступно.',409);
    if ((session.abonements || session.removeAbonements) && ctx.certificateUses?.some(item => item.restricted)) {
      m.fail('Сначала отмените оплату сертификатом с ограничением по услугам.', 409, 'certificate_services');
    }
    const patch = {};
    if (session.move || session.status) {
      // A payment still in the queue blocks exactly like a confirmed one
      // (as queuedPay in index.detail): the worker would refuse later anyway.
      const paid = record.paid_full || Number(record.paid_amount) > 0
        || ctx.certificateUses?.length > 0 || paymentsLocal.localOptions(ctx).paid.length > 0 || (ctx.queued || []).some(q => q.kind === 'pay');
      if (session.status === 'delete' && paid) m.fail('Сначала удалите оплаты визита.', 409);
      if (session.status === 'delete' && Number(record.attendance) === 1) m.fail('Пришедший визит нельзя удалить: сначала смените статус визита.', 409);
      if (paid) m.fail('Сначала удалите оплаты визита.', 409);
      if (Number(record.attendance) === 1) m.fail('Пришедший визит нельзя перенести, отменить или подтвердить.', 409);
    }
    if (session.move) {
      // A move saved together with a new length/break is checked with them.
      const draft = { action: 'move', recordId: session.recordId, ...session.move,
        ...(session.edit?.resourceInstanceIds !== undefined ? { resourceInstanceIds: session.edit.resourceInstanceIds } : {}),
        ...(session.edit?.seanceLength !== undefined ? { durationOverride: session.edit.seanceLength } : {}),
        ...(session.edit?.technicalBreak !== undefined ? { technicalBreak: session.edit.technicalBreak } : {}) };
      const available = await index.availability(salon, draft, record, src);
      if (!available.slots.includes(session.move.time)) busy();
      patch.datetime = `${session.move.date}T${session.move.time}:00+03:00`;
      patch.staff_id = session.move.staffId;
      patch.seance_length = Number(record.seance_length);
    }
    if (session.edit) {
      // The edit is checked against the visit as it will be AFTER the move:
      // new services must fit the new time and belong to the new staff.
      const moved = session.move ? { ...record, datetime: patch.datetime, staff_id: patch.staff_id } : record;
      const localPayment = paymentsLocal.localOptions(ctx);
      const paid = ctx.certificateUses?.length > 0 || localPayment.paid.length > 0 || (ctx.queued || []).some(q => q.kind === 'pay');
      Object.assign(patch, await require('./record-edit').patch(salon, moved, session.edit, src, index.availability, paid, appointmentAccess));
      const edit = session.edit;
      if (appointmentAccess && (edit.comment !== undefined || edit.appendComment || edit.removeComment)) {
        const result = await require('./record-comments').change(salonId, session.recordId, record.comment || '', edit, appointmentAccess);
        patch.comment = result.comment;
        commentParts = result.parts;
        session = { ...session, edit: { ...edit, comment: result.comment } };
        delete session.edit.appendComment;
        delete session.edit.removeComment;
      }
      if (patch.services) {
        compositionChanged = JSON.stringify(compositionOf(patch.services)) !== JSON.stringify(compositionOf(record.services));
      }
      if (patch.client) {
        const matches = await require('./booking-client').matches(salonId, patch.client.phone);
        if (matches.length === 1 && matches[0].name === patch.client.name) patch.client.localId = Number(matches[0].id);
      }
      // Display only: the worker builds the YClients body itself; the flag goes
      // to journal_record_prefs (task 5), never into PUT /record.
      if (session.edit.notifyClient !== undefined) patch.notify_client = session.edit.notifyClient;
    }
    if (session.status === 'confirm') patch.attendance = 2;
    if (session.status === 'cancel') patch.cancel = true;
    if (session.status === 'delete') patch.deleted = true;
    overlay = { kind: 'patch', patch };
    attendance = patch.attendance ?? (session.status === 'confirm' ? 2 : Number(record.attendance) || 0);
  }
  if (commentParts) overlay.commentParts = commentParts;
  const beforeRecord = session.create ? null : ctx.record;
  const beforeCertificates = ctx;
  const certificateDue = session.certificates ? paymentsLocal.localOptions(ctx).due : 0;
  let redemption, undone, certificatePlan;
  if (session.removeCertificates) {
    certificatePlan = await certificateVisit.preview(salonId, appointmentAccess?.certificateActor,
      appointmentAccess, ctx, 0, [], session.removeCertificates);
    ctx = { ...ctx, certificateUses: ctx.certificateUses.filter(item =>
      !session.removeCertificates.some(removal => removal.eventId === item.eventId)) };
  }
  if (session.removeAbonements) {
    undone = await reversal.preview(salonId,ctx,session.removeAbonements);
    overlay.patch.services = undone.services;
    ctx = {...ctx,record:{...ctx.record,services:undone.services}};
  }
  if (session.abonements || (offerPasses && session.create)) {
    redemption = await passes.preview(salonId,ctx,session.abonements || [],paymentsLocal.localOptions(ctx).due);
    if (redemption.applied.length) {
      ctx = {...ctx,record:{...ctx.record,services:redemption.services}};
      if (session.create) {
        overlay.services = redemption.services;
        // The create overlay can also carry prices keyed by the original catalog id.
        overlay.lines = redemption.services.map(s=>({serviceId:s.id,quantity:s.amount || 1,total:s.cost}));
      } else overlay.patch.services = redemption.services;
    }
  }
  if (session.certificates) {
    certificatePlan = await certificateVisit.preview(salonId, appointmentAccess?.certificateActor,
      appointmentAccess, beforeCertificates, certificateDue, session.certificates, [], paymentsLocal.localOptions(ctx).due);
    if (redemption?.applied.length && certificatePlan.applied.some(item => item.restricted)) {
      m.fail('Сертификат с ограничением по услугам нельзя применить вместе с абонементом.', 409, 'certificate_services');
    }
    ctx = { ...ctx, certificateUses: [...(ctx.certificateUses || []), ...certificatePlan.applied.map(({ id, amount, title }) => ({ id, amount, title }))] };
  }
  // Payments in step order, each against the form state left by the previous.
  const queued = [...(ctx.queued || [])];
  // The ledger already includes persisted payments, but not these draft steps.
  let card = ctx.card;
  const state = () => ({ ...ctx, card, record: { ...ctx.record, attendance }, queued });
  let arrived = false;
  for (const p of orderedPayments(session)) {
    const options = paymentsLocal.localOptions(state());
    const method = options.methods.find(v => v.method === p.method && v.id === p.methodId);
    const accountPaymentsDisabled = p.method === 'account' && config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED !== true;
    const configurationDisabled = accountPaymentsDisabled
      ? ctx.accounts?.some(a => Number(a?.id) === p.methodId && a.financeDisabled)
      : method?.configurationDisabled;
    if (!method || configurationDisabled) m.fail('Способ оплаты недоступен для этого визита.', 409);
    if (accountPaymentsDisabled) {
      m.fail('Оплата в кассу временно отключена.', 409, 'payment_disabled');
    }
    if (kop(p.amount) > kop(method.limit)) m.fail(`Сумма больше доступной: ${method.title}`, 409);
    if (p.method === 'account' && attendance === 0) {
      if (!p.confirmArrival) m.fail('Для оплаты записи в ожидании подтвердите действие «Оплатить и отметить приход».', 409, 'arrival_confirmation_required');
      attendance = 1; arrived = true;
    }
    if (p.method === 'loyalty_card' && card?.ledger != null) {
      card = { ...card, ledger: (kop(card.ledger) - kop(p.amount)) / 100 };
    }
    queued.push({ kind: 'pay', method: p.method, methodId: p.methodId, amount: p.amount });
  }
  if (session.removePayments.length) {
    const paid = paymentsLocal.localOptions(ctx).paid;
    const taken = new Set((ctx.queued || []).filter(q => q.kind === 'remove_payment').map(q => q.method + ':' + q.transactionId));
    for (const r of session.removePayments) {
      const key = r.method + ':' + r.transactionId;
      // Reversals require an identifiable payment already present in this visit.
      const known = paid.find(p => p.method === r.method && p.id === r.transactionId);
      const mismatch = known && (known.methodId !== r.methodId || kop(known.amount) !== kop(r.amount));
      if (!known || mismatch || taken.has(key)) m.fail('Транзакция уже изменена.', 409);
      taken.add(key);
      queued.push({ kind: 'remove_payment', transactionId: r.transactionId, method: r.method, methodId: r.methodId, amount: r.amount });
    }
  }
  if (arrived) {
    if (overlay.kind === 'create') overlay.attendance = 1;
    else overlay.patch.attendance = 1;
  }
  const steps = buildSteps(session);
  if (certificatePlan) {
    steps.unshift(
      ...certificatePlan.undone.map(({ id, amount, eventId }) => step('undo_certificate', { id, amount, eventId })),
      ...certificatePlan.applied.map(({ id, amount }) => step('certificate', { id, amount })),
    );
  }
  // Restricted line edits are checked again against the live visit at dispatch.
  if (appointmentAccess && (!appointmentAccess.editComposition || !appointmentAccess.editPrice || !appointmentAccess.editDiscount)) {
    const { editComposition, editPrice, editDiscount } = appointmentAccess;
    for (const step of steps) {
      if (step.kind === 'create' || (step.kind === 'edit' && step.params.lines)) {
        step.appointmentAccess = { editComposition, editPrice, editDiscount };
      }
    }
  }
  const postConsumables = attendance === 1 && (session.payments.length > 0 || session.certificates?.length > 0 || session.edit?.attendance === 1 || compositionChanged);
  const reverseConsumables = session.status === 'delete' || (Number(beforeRecord?.attendance) === 1 && attendance === 0);
  const options = paymentsLocal.localOptions(state());
  if (undone) options.savedAbonements = undone.saved;
  if (redemption) {
    options.abonements = redemption.available.filter(item=>kop(item.amount)<=kop(options.due));
    options.appliedAbonements = redemption.applied;
  }
  if (appointmentAccess?.certificateUser) {
    options.certificateAccess = certificateVisit.accessOf(appointmentAccess, session.recordId);
    if (options.certificateAccess.undo) options.savedCertificates = (ctx.certificateUses || []).filter(item => item.eventId);
  }
  return { cashback: { attendance, options, services: ctx.record.services || [] },
    steps, overlay, beforeRecord, postConsumables, reverseConsumables, options, redemption, undone, certificatePlan, drops: session.dropPayments || [],
    audit: audit.build({ session, overlay, beforeRecord, droppedPayments, accounts: ctx.accounts, steps }) };
}

const OUTBOX_BY_SESSION = 'SELECT id, user_id, request_hash, status FROM journal_outbox WHERE salon_id=$1 AND session_id=$2';
function replay(row, session, hash) {
  if (row.request_hash !== hash) m.fail('Ключ формы уже использован.', 409, 'session_used');
  return { outboxId: Number(row.id), recordId: session.recordId ?? -Number(row.id), status: row.status, duplicate: true };
}
// A negative record id is a new record still queued (-outbox id). Once its
// create reached YClients the change goes to the real record instead.
async function parentOf(salonId, session) {
  if (!present(session.recordId) || Number(session.recordId) > 0) return null;
  const row = await db.oneOrNone("SELECT id, status, released_at, yclients_record_id, overlay FROM journal_outbox WHERE salon_id=$1 AND id=$2", [salonId, -Number(session.recordId)]);
  if (!row || row.overlay?.kind !== 'create' || row.status === 'cancelled') m.fail('Запись не найдена.', 404);
  if (row.status === 'failed' && row.yclients_record_id == null) m.fail('Запись требует проверки администратором.', 409);
  return row;
}
// Delete of a new record that was never sent (its create is queued and not
// released): cancel the create and its child packages here, with no YClients
// call — otherwise YClients would get create + DELETE and the patient a
// «Вы записаны» for a record that no longer exists. One statement: the create
// is cancelled only while still unreleased (dispatch races lose cleanly), and
// this session gets a cancelled row so a replay answers the same.
const LOCAL_DELETE_SQL = `WITH parent AS (UPDATE journal_outbox SET status='cancelled', updated_at=NOW()
    WHERE salon_id=$1 AND id=$2 AND status='queued' AND released_at IS NULL AND yclients_record_id IS NULL RETURNING id),
  children AS (UPDATE journal_outbox SET status='cancelled', updated_at=NOW()
    WHERE salon_id=$1 AND create_outbox_id IN (SELECT id FROM parent) AND yclients_record_id IS NULL AND status IN ('queued','failed') RETURNING id)
  INSERT INTO journal_outbox(salon_id,session_id,user_id,request_hash,yclients_record_id,create_outbox_id,status,steps,overlay)
  SELECT $1,$3,$4,$5,NULL,id,'cancelled',$6,$7 FROM parent
  ON CONFLICT (salon_id,session_id) DO NOTHING RETURNING id, status`;
// Local creations have no YClients client id yet. Resolve only an unambiguous
// tenant-owned phone match; an unknown client can be reconciled by its webhook.
async function reconcilePaperOutbox(salonId, outboxId) {
  const folders = require('../paper-folders');
  await folders.safely(() => folders.reconcileOutbox(salonId, Number(outboxId)));
}

async function replayWithPaper(salonId, userId, row, session, hash) {
  if (row.user_id == null || Number(row.user_id) !== Number(userId)) {
    m.fail('Ключ формы уже использован.', 409, 'session_used');
  }
  const result = replay(row, session, hash);
  await reconcilePaperOutbox(salonId, row.id);
  return result;
}

async function reconcilePaperClient(salonId, overlay, recordId) {
  const folders = require('../paper-folders');
  await folders.safely(async () => {
    if (Number(recordId) > 0) {
      const record = await db.oneOrNone('SELECT id FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, recordId]);
      if (record?.id) await folders.reconcileRecord(salonId, record.id);
    }
    const client = overlay?.client || overlay?.patch?.client;
    if (client?.id) return folders.reconcileYcClient(salonId, client.id);
    const phone = String(client?.phone || '').replace(/\D/g, '');
    if (phone.length < 10) return;
    const rows = await db.any(
      "SELECT id FROM clients WHERE salon_id=$1 AND right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=$2 LIMIT 2",
      [salonId, phone.slice(-10)]);
    if (rows.length === 1) await folders.reconcile(salonId, rows[0].id);
  });
}

async function deleteUnsent(salonId, uid, session, hash, parent, actor, scope) {
  if (session.status !== 'delete' || !parent || parent.status !== 'queued' || parent.released_at != null || parent.yclients_record_id != null) return null;
  const overlay = { kind: 'patch', patch: { deleted: true } };
  const beforeRecord = audit.recordAfter(null, parent.overlay, { create: {} });
  const stored = audit.attach(overlay, audit.build({ session, overlay, beforeRecord }), actor);
  const recordId = -Number(parent.id);
  const saved = await withTransaction(async client => {
    await lockSalon(client, salonId);
    const q = client.query.bind(client);
    if ((await q(OUTBOX_BY_SESSION, [salonId, session.sessionId])).rows.length) return null;
    const opts = await paymentsLocal.localPaymentOptions(salonId, session.recordId, false, false, scope);
    if (opts.items?.some(item=>item.abonementTitle)) m.fail('У визита есть списание по абонементу.',409);
    if (opts.summary.paidConfirmed > 0) m.fail('Сначала удалите оплаты визита.', 409);
    const notificationBefore = (await paymentsLocal.loadContext(salonId, session.recordId)).record;
    const result = await q(LOCAL_DELETE_SQL, [salonId, Number(parent.id), session.sessionId, uid,
      hash, JSON.stringify([]), JSON.stringify(stored)]);
    const row = result.rows[0];
    if (!row) return null;
    await require('../notifications/local-events').enqueue(salonId, row, {
      createOutboxId: parent.id, overlay, beforeRecord: notificationBefore,
    }, q);
    const { documentIds } = await consumables.reverseAttendance(salonId, uid, recordId, q);
    return { row, stockChanged: documentIds?.length > 0 };
  });
  if (!saved) return null;
  const { row, stockChanged } = saved;
  if (stockChanged) stockStore.invalidateBalances(salonId);
  // Queued bonus/cash operations of the cancelled packages leave the ledger.
  await finOps.safely('journal-delete-unsent', () => finOps.syncCancelledOutbox(salonId));
  await reconcilePaperOutbox(salonId, parent.id);
  await reconcilePaperOutbox(salonId, row.id);
  await reconcilePaperClient(salonId, parent.overlay);
  return { outboxId: Number(row.id), recordId: session.recordId, status: row.status };
}

async function actorFor(salonId, userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) return { userId: null, name: 'Неизвестный сотрудник' };
  const row = await db.oneOrNone('SELECT name FROM users WHERE salon_id=$1 AND id=$2', [salonId, userId]);
  return { userId, name: String(row?.name || 'Неизвестный сотрудник') };
}
// Drops unsent payments from their packages (inside the caller's transaction).
// Only a package still waiting for «send» is touched; a dropped payment that
// marked the arrival keeps the arrival as an `edit` step before the payments
// (the remaining cash payment would otherwise need the arrival itself).
// A package left without steps is cancelled.
const PAYMENT_KINDS = new Set(['pay', 'remove_payment']);
function withoutDrops(steps, opIds) {
  const list = Array.isArray(steps) ? steps : [];
  const dropped = list.filter(s => s && s.kind === 'pay' && s.state === 'pending' && opIds.has(String(s.opId).toLowerCase()));
  let next = list.filter(s => !dropped.includes(s));
  if (dropped.some(s => s.params?.confirmArrival === true)) {
    const at = next.findIndex(s => s && PAYMENT_KINDS.has(s.kind));
    const arrival = step('edit', { attendance: 1 });
    next = at < 0 ? [...next, arrival] : [...next.slice(0, at), arrival, ...next.slice(at)];
    // Nothing else left in the package: an arrival alone is still a change to send.
  }
  return { next, dropped: dropped.length };
}
async function applyDrops(client, salonId, drops) {
  const byPackage = new Map();
  for (const d of drops) byPackage.set(d.outboxId, [...(byPackage.get(d.outboxId) || []), d.opId]);
  for (const [outboxId, ids] of byPackage) {
    const row = (await client.query('SELECT id, status, released_at, steps FROM journal_outbox WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salonId, outboxId])).rows[0];
    if (!row || row.status !== 'queued' || row.released_at != null) m.fail('Оплата уже отправляется или изменена. Обновите форму.', 409, 'drop_conflict');
    const { next, dropped } = withoutDrops(row.steps, new Set(ids));
    if (dropped !== ids.length) m.fail('Оплата уже отправляется или изменена. Обновите форму.', 409, 'drop_conflict');
    await client.query(`UPDATE journal_outbox SET steps=$3, status=CASE WHEN $4 THEN 'cancelled' ELSE status END, updated_at=NOW()
      WHERE salon_id=$1 AND id=$2`, [salonId, outboxId, JSON.stringify(next), next.length === 0]);
  }
}
async function lockSalon(client, salonId) {
  const lock = await client.query('SELECT pg_try_advisory_xact_lock($1::int,$2::int) AS locked', [31841, salonId]);
  if (!lock.rows[0]?.locked) m.fail('Сохраняется другая запись. Повторите через несколько секунд.', 409, 'busy');
}
async function attachLocalClient(salonId, client, query) {
  if (client.localId) return;
  const inserted = await query('INSERT INTO clients(salon_id,name,phone) VALUES($1,$2,$3) RETURNING id',
    [salonId, client.name, client.phone]);
  client.localId = Number(inserted.rows[0].id);
}

async function closeFollowup(salonId, phone) {
  // A local booking replaces the former external creation event. Only close
  // open sales follow-ups after the entire transaction has committed.
  await require('../agent/followup-queue').closeByPhone(salonId, phone, 'booked_in_journal');
}

// Agent commands are parsed by parseSession, never by a public route. Keep the
// authority narrower than an employee's, including for a replay of a chain.
function agentHash(session) {
  const { create, edit, move, status } = session;
  const forbidden = ['payments','removePayments','dropPayments','certificates','removeCertificates','abonements','removeAbonements'];
  if (!UUID.test(session.sessionId) || forbidden.some(key => session[key]?.length) ||
      [create, edit, move, status].filter(Boolean).length !== 1 ||
      (status && !['confirm', 'cancel'].includes(status)) ||
      (edit && (!edit.lines?.length || Object.keys(edit).some(k => !['lines','servicesVersion','seanceLength'].includes(k)))) ||
      (create && (create.serviceSource !== 'internal' || create.lines || create.durationOverride || create.confirmOverlap))) {
    m.fail('Операция недоступна.', 403, 'agent_forbidden');
  }
  // Creating a missing client in this transaction makes it selectable on retry.
  return m.fingerprint(create ? { ...session, create: { ...create, selectedClientId: undefined } } : session);
}

async function enqueueAgent(salonId, items, guard) {
  if (!Array.isArray(items) || !items.length || items.length > 10 || typeof guard !== 'function' ||
      new Set(items.map(s => s.sessionId)).size !== items.length ||
      new Set(items.filter(s => s.recordId).map(s => s.recordId)).size !== items.filter(s => s.recordId).length) {
    m.fail('Некорректная серия записей.', 400);
  }
  const hashes = items.map(agentHash);
  const saved = await withTransaction(async client => {
    await lockSalon(client, salonId);
    const q = client.query.bind(client);
    const prior = (await q(`SELECT id,session_id,request_hash,status,overlay FROM journal_outbox
      WHERE salon_id=$1 AND session_id=ANY($2::uuid[])`, [salonId, items.map(s => s.sessionId)])).rows;
    if (prior.length) return items.map((session, i) => {
      const row = prior.find(r => r.session_id === session.sessionId);
      if (!row?.overlay?.agentVisit || row.status === 'cancelled' ||
          (session.create?.selectedClientId && Number(row.overlay.client?.localId) !== session.create.selectedClientId)) {
        m.fail('Состав записи изменился.', 409, 'session_used');
      }
      return { ...replay(row, session, hashes[i]), replayed: true };
    });

    const results = [], clients = new Map();
    for (const [i, session] of items.entries()) {
      const parent = await parentOf(salonId, session);
      const recordId = parent ? parent.yclients_record_id : session.recordId ?? null;
      const access = { editComposition: true, viewPhone: true, addRecordComment: true };
      // Read pending changes on this connection so later slots see every
      // earlier save, even before COMMIT. A failed check rolls back all parts.
      const { steps, overlay, beforeRecord, audit: draft, postConsumables } =
        await validate(salonId, session.create && clients.has(session.create.clientPhone)
          ? { ...session, create: { ...session.create, selectedClientId: clients.get(session.create.clientPhone) } }
          : session, access, false, q);
      if (postConsumables || beforeRecord?._sync?.reviewRequired || beforeRecord?.deleted || [1,-1].includes(Number(beforeRecord?.attendance))) {
        m.fail('Запись недоступна для изменения.', 409);
      }
      await guard(q, beforeRecord, session, overlay);
      if (session.create) {
        const c = overlay.client;
        await attachLocalClient(salonId, c, q);
        clients.set(c.phone, c.localId);
        overlay.localCashback = {};
        overlay.notify_client = session.create.notifyClient !== false;
      }
      const stored = { ...audit.attach(overlay, draft, { name: 'Мила' }), localVisit: true, agentVisit: true };
      const row = (await q(`INSERT INTO journal_outbox
        (salon_id,session_id,request_hash,yclients_record_id,create_outbox_id,status,steps,overlay)
        VALUES($1,$2,$3,$4,$5,'queued',$6,$7) RETURNING id,status`,
        [salonId, session.sessionId, hashes[i], recordId, parent?.id ?? null,
          JSON.stringify(steps.map(step => ({ ...step, state: 'done' }))), JSON.stringify(stored)])).rows[0];
      await require('../notifications/local-events').enqueue(salonId, row, {
        recordId, createOutboxId: parent?.id, overlay, beforeRecord,
      }, q);
      results.push({ recordId: session.recordId ?? -Number(row.id), outboxId: Number(row.id), replayed: false });
    }
    return results;
  });
  for (const result of saved) await reconcilePaperOutbox(salonId, result.outboxId);
  if (!saved[0].replayed && items[0].create) await closeFollowup(salonId, items[0].create.clientPhone);
  return saved;
}

async function enqueue(salonId, userId, session, appointmentAccess, guard) {
  const hash = m.fingerprint(session);
  try {
    // Idempotency first: a replay of a queued session must get the same answer
    // even though its own overlay now occupies the slot.
    const prior = await db.oneOrNone(OUTBOX_BY_SESSION, [salonId, session.sessionId]);
    if (prior) return replayWithPaper(salonId, userId, prior, session, hash);
    let parent = await parentOf(salonId, session);
    const uid = Number(userId);
    const owner = Number.isSafeInteger(uid) && uid > 0 ? uid : null;
    const actor = await actorFor(salonId, owner);
    const local = await deleteUnsent(salonId, owner, session, hash, parent, actor, appointmentAccess?.journalScope);
    if (local) return local;
    // Lost the race to «Отправить» (or same session concurrently): regular path.
    if (session.status === 'delete' && parent) {
      const again = await db.oneOrNone(OUTBOX_BY_SESSION, [salonId, session.sessionId]);
      if (again) return replayWithPaper(salonId, userId, again, session, hash);
      parent = await parentOf(salonId, session);
    }
    const recordId = parent ? (parent.yclients_record_id != null ? Number(parent.yclients_record_id) : null) : (session.recordId ?? null);
    const saved = await withTransaction(async client => {
      // All appointment and settlement decisions for a salon see the previous committed save.
      await lockSalon(client, salonId);
      if ((await client.query(OUTBOX_BY_SESSION, [salonId, session.sessionId])).rows.length) return {};
      if (guard || session.certificates || session.removeCertificates) {
        // Keep the mirrored visit stable while the save's preconditions are checked.
        await client.query('SELECT yclients_record_id FROM records WHERE salon_id=$1 AND yclients_record_id=$2 FOR UPDATE',
          [salonId, recordId]);
      }
      const { steps, overlay, beforeRecord, drops, postConsumables, reverseConsumables,
        cashback, redemption, undone, certificatePlan, audit: auditDraft } = await validate(salonId, session, appointmentAccess);
      const q = client.query.bind(client);
      if (guard) await guard(q, beforeRecord);
      if (session.create) {
        await attachLocalClient(salonId, overlay.client, q);
        overlay.localCashback = {};
        overlay.notify_client = session.create.notifyClient !== false;
      }
      const storedOverlay = { ...audit.attach(overlay, auditDraft, actor), localVisit: true };
      const onlyDrops = drops.length > 0 && !steps.length;
      for (const step of steps) step.state = 'done';
      await applyDrops(client, salonId, drops);
      const result = await client.query(`INSERT INTO journal_outbox(salon_id,session_id,user_id,request_hash,yclients_record_id,create_outbox_id,status,steps,overlay)
        VALUES($1,$2,$3,$4,$5,$6,$9,$7,$8) ON CONFLICT (salon_id,session_id) DO NOTHING RETURNING id, status`,
        [salonId, session.sessionId, owner, hash, recordId, parent?.id ?? null,
          JSON.stringify(onlyDrops ? drops.map(() => ({ kind: 'drop_payment', state: 'done' })) : steps),
          JSON.stringify(storedOverlay), onlyDrops ? 'cancelled' : 'queued']);
      const row = result.rows[0];
      if (!row) return {};
      if (undone) await reversal.commit(client,salonId,owner,session.recordId,undone);
      if (redemption?.applied.length) {
        await passes.commit(client,salonId,owner,recordId ?? session.recordId ?? -Number(row.id),row.id,redemption);
      }
      if (certificatePlan) {
        await certificateVisit.commit(client, salonId, owner, recordId, row.id, certificatePlan, steps, appointmentAccess.certificateUser);
      }
      if (!onlyDrops) await require('../notifications/local-events').enqueue(salonId, row, {
        recordId, createOutboxId: parent?.id, overlay, beforeRecord,
      }, q);
      if (steps.some(s => PAYMENT_KINDS.has(s.kind))) {
        await finOps.recordJournalPackage({ ...row, salon_id: salonId, user_id: owner,
          yclients_record_id: recordId, create_outbox_id: parent?.id, overlay: storedOverlay
        }, steps, { q });
      }
      if (recordId == null && (session.create || parent?.overlay?.localCashback) &&
          (session.payments.length || session.removePayments.length || session.edit?.attendance != null ||
           session.certificates || session.removeCertificates || session.abonements || session.removeAbonements)) {
        const profile = overlay.client || overlay.patch?.client || beforeRecord?.client;
        await require('./cashback').settle(q, salonId, parent?.id ?? row.id, {...cashback, clientId:profile?.localId});
      }
      let stockChanged = false;
      if (postConsumables || reverseConsumables) {
        const stockRecordId = recordId ?? session.recordId ?? -Number(row.id);
        if (postConsumables) {
          await consumables.applyAttendance(salonId, owner, stockRecordId, q);
          stockChanged = true;
        } else {
          const { documentIds } = await consumables.reverseAttendance(salonId, owner, stockRecordId, q);
          stockChanged = documentIds?.length > 0;
        }
      }
      return {row, storedOverlay, drops, onlyDrops, stockChanged};
    });
    const {row, storedOverlay, drops, onlyDrops, stockChanged} = saved;
    if (!row) {
      const raced = await db.oneOrNone(OUTBOX_BY_SESSION, [salonId, session.sessionId]);
      if (!raced) m.fail('Не удалось сохранить изменения. Повторите.', 409);
      return replayWithPaper(salonId, userId, raced, session, hash);
    }
    if (stockChanged) stockStore.invalidateBalances(salonId);
    if (session.create) await closeFollowup(salonId, session.create.clientPhone);
    if (drops.length) await finOps.safely('journal-drop-payment', async () => {
      for (const d of drops) await finOps.markStep(salonId, d.opId, 'cancelled');
      await finOps.syncCancelledOutbox(salonId);
    });
    await reconcilePaperOutbox(salonId, row.id);
    await reconcilePaperClient(salonId, storedOverlay, recordId);
    if (onlyDrops) return { outboxId: Number(row.id), recordId: session.recordId, status: 'saved' };
    return { outboxId: Number(row.id), recordId: session.recordId ?? -Number(row.id), status: row.status };
  } catch (e) {
    if (e.code === '42P01') m.fail('Журнал ещё не подготовлен: требуется миграция базы.', 503);
    if (e instanceof StockError) m.fail(e.message, e.status, e.code);
    throw e;
  }
}

async function outboxRow(salonId, outboxId) {
  const row = await db.oneOrNone('SELECT id, status, error_code, steps FROM journal_outbox WHERE salon_id=$1 AND id=$2', [salonId, outboxId]);
  if (!row) m.fail('Пакет не найден.', 404);
  return row;
}
// Only a definite failure is retried. An uncertain step (money/record outcome
// unknown) is never re-sent: it needs reconciliation in YClients.
async function retry(salonId, outboxId) {
  const row = await outboxRow(salonId, outboxId);
  const steps = Array.isArray(row.steps) ? row.steps : [];
  if (row.status !== 'failed') m.fail('Повторить можно только пакет с ошибкой.', 409);
  if (row.error_code === 'uncertain' || steps.some(s => s?.state === 'uncertain')) m.fail('Результат операции требует проверки администратором.', 409, 'uncertain');
  // A failed step had no external effect; a fresh opId keeps the core's
  // per-operation idempotency (a rejected key is never replayable) out of the way.
  const next = steps.map(s => s?.state === 'failed' ? { ...s, state: 'pending', opId: crypto.randomUUID() } : s);
  const updated = await db.oneOrNone(`UPDATE journal_outbox SET status='queued', attempts=0, next_attempt_at=NOW(), error_code=NULL,
    error_text=NULL, failed_step=NULL, steps=$3, updated_at=NOW()
    WHERE salon_id=$1 AND id=$2 AND status='failed' AND error_code IS DISTINCT FROM 'uncertain' RETURNING id, status`,
  [salonId, outboxId, JSON.stringify(next)]);
  if (!updated) m.fail('Пакет уже изменён. Обновите журнал.', 409);
  await finOps.safely('journal-retry', async () => {
    for (let i = 0; i < steps.length; i++) {
      if (steps[i]?.state === 'failed' && next[i].opId !== steps[i].opId) await finOps.rekeyStep(salonId, steps[i].opId, next[i].opId);
    }
    await finOps.markOutbox(salonId, [outboxId], 'sending');
  });
  return { outboxId: Number(updated.id), status: updated.status };
}
async function dismiss(salonId, outboxId) {
  const row = await outboxRow(salonId, outboxId);
  if (row.status !== 'failed') m.fail('Отменить можно только пакет с ошибкой.', 409);
  const updated = await db.oneOrNone(`UPDATE journal_outbox SET status='cancelled', updated_at=NOW()
    WHERE salon_id=$1 AND id=$2 AND status='failed' RETURNING id, status, yclients_record_id`, [salonId, outboxId]);
  if (!updated) m.fail('Пакет уже изменён. Обновите журнал.', 409);
  // The new record was never created: its later changes have nothing to apply to.
  if (updated.yclients_record_id == null) {
    await db.query(`UPDATE journal_outbox SET status='cancelled', updated_at=NOW()
      WHERE salon_id=$1 AND create_outbox_id=$2 AND yclients_record_id IS NULL AND status IN ('queued','failed')`, [salonId, outboxId]);
  }
  await finOps.safely('journal-dismiss', () => finOps.syncCancelledOutbox(salonId));
  return { outboxId: Number(updated.id), status: updated.status };
}

module.exports = { enqueueAgent, lockSalon, parseSession, buildSteps, validate, enqueue, retry, dismiss, withoutDrops, actorFor, MAX_PAYMENTS, MAX_REMOVES, MAX_DROPS };
