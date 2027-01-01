'use strict';
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const service = require('../services/journal');
const m = require('../services/journal/model');
const payments = require('../services/journal/payments');
const paymentsLocal = require('../services/journal/payments-local');
const sessions = require('../services/journal/sessions');
const dispatch = require('../services/journal/dispatch');
const month = require('../services/journal/month');
const history = require('../services/journal/history');
const clientSummary = require('../services/journal/client-summary');
const visitHistory = require('../services/journal/visit-history');
const clientLoyalty = require('../services/journal/client-loyalty');
const staffSchedule = require('../services/journal/staff-schedule');
const scheduleGrid = require('../services/journal/schedule-grid');
const daySummary = require('../services/journal/day-summary');
const access = require('../services/journal/access');
const certificateVisit = require('../services/certificate-visit');
const { getCertificateAccess } = require('../services/certificate-access');
const { consumeRate } = require('../services/resource-limits');
const { getAbonementAccess } = require('../services/abonement-access');
const { getAppointmentAccess } = require('../services/appointment-access');
const { getJournalAccess } = require('../services/journal-access');
const scope = require('../services/journal/scope');
router.use(auth, requireRole('owner', 'admin', 'admin_cashier', 'specialist'));
router.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    req.journalAccess = await getJournalAccess(req.user);
    const policy = req.journalAccess;
    const grid = /^\/staff-schedule\/?$/i.test(req.path || req.url.split('?')[0]);
    if (grid && !policy.viewSchedule) scope.deny();
    // A standalone grant covers shifts only. Keep journal routes closed and
    // never expose record counts when both journal selections are disabled.
    const standalone = grid && policy.positions?.length === 0 && policy.staffIds?.length === 0;
    req.scheduleOnly = standalone;
    if (standalone) req.journalAccess = { ...policy, positions: null, staffIds: null, showStats: false };
    req.scope = await scope.resolve(req.user.salonId, req.journalAccess);
    const granted = scope.authorize(req);
    req.appointmentAccess = { ...await getAppointmentAccess(req.user) };
    if (!req.journalAccess.showPhones) {
      req.appointmentAccess.viewPhone = false;
      req.appointmentAccess.editClientPhone = false;
    }
    if (!granted && !access.allowed(req.user.role, req.method, req.path || req.url, req.appointmentAccess, req.body)) scope.deny();
  } catch (e) {
    if (e instanceof m.JournalError) return res.status(e.status).json({ error: e.message, code: e.code });
    return res.status(502).json({ error: 'Не удалось проверить права сотрудника.', code: 'unavailable' });
  }
  next();
});
const handle = fn => async (req, res) => {
  try {
    const result = access.present(await fn(req), req.user.role, req.appointmentAccess);
    if (/^\/(?:day|week|month|records\/-?\d+)\/?$/.test(req.path || req.url.split('?')[0])) {
      result.appointmentAccess = req.appointmentAccess;
      result.journalAccess = req.journalAccess;
      result.capabilities.canManageSchedule = req.journalAccess.editSchedule;
    }
    if (/^\/staff-schedule\/?$/i.test(req.path || req.url.split('?')[0]) && req.method === 'GET') {
      result.capabilities = { canManageSchedule: req.journalAccess.editSchedule, canOpenJournal: !req.scheduleOnly };
    }
    res.json(result);
  }
  catch (e) {
    // Never return upstream messages (they can contain client data / credentials).
    if (e instanceof m.JournalError) return res.status(e.status).json(access.present({ error: e.message, code: e.code }, req.user.role, req.appointmentAccess));
    res.status(502).json({ error: 'Не удалось загрузить данные. Обновите журнал.', code: 'unavailable' });
  }
};
router.get('/operations/pending', requireRole('owner'), handle(req => service.pending(req.user.salonId)));
router.post('/operations/review', requireRole('owner'), handle(req => {
  if (req.body?.checkedInYclients !== true || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.body.operationId || '')) m.fail('Подтвердите сверку операции в YClients.');
  return service.review(req.user.salonId, req.user.userId || req.user.id, req.body.operationId);
}));
const withPassAccess = fn => handle(async req => fn(req, await getAbonementAccess(req.user)));
async function checkRecord(req, id) {
  if (req.scope.limited) req.scope.check(await service.detail(req.user.salonId, id));
}
async function sessionRights(req, rights, session) {
  const certificateRights = session.certificates || session.removeCertificates
    ? { ...await getCertificateAccess(req.user), certificateUser: req.user, certificateActor: req.user.userId || req.user.id }
    : {};
  return { ...req.appointmentAccess, ...rights, ...certificateRights, ...(session.edit && ['comment','appendComment','removeComment'].some(k => k in session.edit)
    ? { commentUser: req.user.userId || req.user.id } : {}), ...(req.scope.limited ? { journalScope: req.scope } : {}) };
}
async function paymentSession(req, rights) {
  if (req.body?.abonements?.length && !rights.redeemAbonement) m.fail('Нет права применять абонементы.',403);
  if (req.body?.removeAbonements?.length && !rights.undoAbonement) m.fail('Нет права отменять оплату абонементом.',403);
  const session = sessions.parseSession(req.body);
  if (session.edit?.client && !req.appointmentAccess.viewPhone) scope.deny();
  if (session.move) req.scope.check(session.move);
  if (session.create) req.scope.check(session.create);
  if (session.recordId) await checkRecord(req, session.recordId);
  return session;
}
router.get('/payments/:id', withPassAccess(async (req, rights) => {
  const id = m.nonZeroId(req.params.id);
  await checkRecord(req, id);
  return paymentsLocal.localPaymentOptions(req.user.salonId, id, rights.redeemAbonement, rights.undoAbonement,
    req.scope.limited ? req.scope : undefined, await getCertificateAccess(req.user));
}));
router.post('/payments/:id/certificates', handle(async req => {
  const id = m.positiveId(req.params.id);
  const salonId = req.user.salonId, actor = req.user.userId || req.user.id;
  const rights = await getCertificateAccess(req.user);
  const granted = certificateVisit.accessOf(rights, id);
  if (!granted.lookup || req.body?.code === undefined) scope.deny();
  if (!await consumeRate('certificate_code', `${salonId}:${actor}`, 60, 60)) {
    m.fail('Слишком много попыток. Повторите через минуту.', 429, 'rate_limited');
  }
  const ctx = await paymentsLocal.loadContext(salonId, id);
  if (req.scope.limited) req.scope.check(m.normalizeRecord(ctx.record));
  return certificateVisit.lookup(salonId, actor, rights, ctx, paymentsLocal.localOptions(ctx).due, req.body);
}));
const localSessionsOnly = handle(() => m.fail('Сохраните изменения через форму журнала LoyalPro.', 410, 'local_sessions_only'));
router.post('/payments', localSessionsOnly);
router.post('/payments/review', requireRole('owner'), handle(req => payments.review(req.user.salonId, req.user.userId || req.user.id, req.body)));
// Appointment sessions use local data.
router.post('/sessions/validate', withPassAccess(async (req, rights) => {
  const session = await paymentSession(req, rights);
  const { options, overlay } = await sessions.validate(req.user.salonId, session, await sessionRights(req, rights, session), rights.redeemAbonement);
  if (overlay) delete overlay.commentParts;
  return req.user.role === 'specialist' ? { ok: true } : { ok: true, options, overlay };
}));
// Appointment sessions are excluded from dispatch.
router.post('/sessions', withPassAccess(async (req, rights) => {
  const session = await paymentSession(req, rights);
  return sessions.enqueue(req.user.salonId, req.user.userId || req.user.id, session, await sessionRights(req, rights, session));
}));
router.get('/staff-schedule', handle(req => scheduleGrid.load(req.user.salonId, req.query, req.scope,
  req.journalAccess.showStats, req.journalAccess.editSchedule)));
// Saved locally only; explicit dispatch executes the stored full-day snapshot.
router.get('/staff-schedule/changes', requireRole('owner', 'admin'), handle(req => staffSchedule.changes(req.user.salonId)));
for (const action of ['retry', 'dismiss']) router.post('/staff-schedule/:id/' + action, requireRole('owner', 'admin'), handle(req =>
  staffSchedule.recover(req.user.salonId, m.positiveId(req.params.id), action)));
router.post('/staff-schedule', handle(req => {
  const change = staffSchedule.parse(req.body);
  req.scope.check(change);
  return staffSchedule.enqueue(req.user.salonId, req.user.userId || req.user.id, change);
}));
router.get('/dispatch/summary', handle(req => dispatch.summary(req.user.salonId)));
router.get('/dispatch/preview', handle(req => dispatch.preview(req.user.salonId, req.query)));
router.post('/dispatch', handle(async req => {
  const out = await dispatch.release(req.user.salonId, req.body);
  if (out.packages) require('../services/journal/outbox-worker').kick();
  return out;
}));
router.get('/dispatch/:id', handle(req => dispatch.progress(req.user.salonId, req.params.id)));
router.post('/sessions/:id/retry', handle(req => sessions.retry(req.user.salonId, m.positiveId(req.params.id))));
router.post('/sessions/:id/dismiss', handle(req => sessions.dismiss(req.user.salonId, m.positiveId(req.params.id))));
function allowedDate(req) {
  const day = m.dateKey(req.query.date);
  if (!req.scope.date(day)) scope.deny();
  return day;
}
const waitlist = require('../services/journal/waitlist');
function waitlistRights(req) {
  const canClose = ['owner', 'admin'].includes(req.user.role);
  return { canClose, canAdd: canClose && req.appointmentAccess.viewPhone && req.appointmentAccess.editComposition };
}
router.get('/waitlist', handle(async req => ({
  ...await waitlist.list(req.user.salonId, allowedDate(req), req.scope), ...waitlistRights(req),
})));
router.post('/waitlist', handle(req => {
  if (!waitlistRights(req).canAdd) scope.deny();
  return waitlist.add(req.user.salonId, req.body, req.scope);
}));
router.post('/waitlist/close', handle(req => waitlist.close(req.user.salonId, req.body, req.scope)));
const archive = require('../services/journal/calendar-archive');
router.get('/day', handle(async req => {
  const date = allowedDate(req);
  const day = scope.calendar(await service.day(req.user.salonId, date), req.scope, req.manageAll);
  if (!archive.eligible(req.user, date)) return day;
  const records = day.records.concat(await archive.load(req.user.salonId, date, date, req.scope));
  return { ...day, records, archiveStaff: archive.missingStaff(day.staff, records) };
}));
router.get('/day-summary', handle(req => req.scope.ids
  ? daySummary.load(req.user.salonId, allowedDate(req), req.scope)
  : daySummary.load(req.user.salonId, allowedDate(req))));
router.get('/week', handle(req => {
  const id = req.query.staffId ? m.positiveId(req.query.staffId) : null;
  if (id && !req.scope.staff(id)) scope.deny();
  const args = [req.user.salonId, m.dateKey(req.query.date), id];
  if (archive.eligible(req.user, args[1])) return service.week(...args, undefined, req.scope, true);
  return req.scope.limited ? service.week(...args, undefined, req.scope) : service.week(...args);
}));
router.get('/month', handle(req => archive.eligible(req.user, req.query.month + '-01')
  ? month.month(req.user.salonId, req.query.month, req.scope, req.journalAccess.showStats, true)
  : req.scope.limited || !req.journalAccess.showStats
  ? month.month(req.user.salonId, req.query.month, req.scope, req.journalAccess.showStats)
  : month.month(req.user.salonId, req.query.month)));
router.get('/records/:id', handle(async req => {
  const data = await service.detail(req.user.salonId, m.nonZeroId(req.params.id));
  req.scope.check(data);
  if (data.comment && req.appointmentAccess.deleteOwnRecordComment) {
    data.recordComments = await require('../services/journal/record-comments').view(req.user.salonId, data, req.user.userId || req.user.id);
  }
  return data;
}));
router.get('/records/:id/history', handle(async req => {
  const id = m.nonZeroId(req.params.id);
  await checkRecord(req, id);
  const data = await history.load(req.user.salonId, id);
  if (!req.scope.limited) return data;
  return { ...data, events: data.events.filter(e => req.scope.date(m.moscowParts(e.at)?.date))
    .map(e => ({ ...e, changes: e.changes?.filter(c => !['staff','datetime'].includes(c.field)) })) };
}));
router.post('/clients/phone-match', handle(req => require('../services/journal/booking-client').lookup(req.user.salonId, req.body?.phone)));
router.get('/clients/previous', handle(req => clientSummary.previous(req.user.salonId)));
router.get('/clients/search', handle(req => clientSummary.search(req.user.salonId, req.query.search)));
const passAccess = rights => ({ localPasses: Object.values(rights).some(Boolean) });
router.get('/clients/summary', withPassAccess((req, rights) => clientSummary.summary(req.user.salonId, req.query, { ...passAccess(rights), ...(req.scope.limited ? { scope: req.scope } : {}) })));
const cardComments = require('../services/journal/card-comments');
async function commentClient(req) {
  if (req.params.recordId === undefined) return m.positiveId(req.params.id);
  const record = await service.detail(req.user.salonId, m.nonZeroId(req.params.recordId));
  req.scope.check(record);
  const query = record.ycClientId ? { ycClientId: record.ycClientId } : { phone: record.clientPhone };
  const { client } = await clientSummary.resolveClient(req.user.salonId, query);
  if (!client) m.fail('Карточка клиента не найдена.', 404);
  if (req.method === 'POST' && req.body?.expectedClientId !== client.id) {
    m.fail('Клиент записи изменился. Откройте историю заново.', 409);
  }
  return client.id;
}
for (const path of ['/clients/:id/comments', '/records/:recordId/comments']) {
  router.get(path, handle(async req => {
    const clientId = await commentClient(req);
    const result = await cardComments.list(req.user.salonId, clientId,
      req.appointmentAccess.deleteOwnHistoryComment ? req.user.userId || req.user.id : null);
    return { ...result, clientId };
  }));
  router.post(path, handle(async req => {
    if (!req.appointmentAccess.addHistoryComment) scope.deny();
    return cardComments.add(req.user.salonId, await commentClient(req), req.user.userId || req.user.id, req.body);
  }));
  router.post(path + '/:key/remove', handle(async req => {
    if (!req.appointmentAccess.deleteOwnHistoryComment) scope.deny();
    return cardComments.remove(req.user.salonId, await commentClient(req), req.user.userId || req.user.id, req.params.key);
  }));
}
router.get('/clients/visits', handle(async req => {
  const data = await visitHistory.load(req.user.salonId, req.query);
  if (!['owner', 'admin'].includes(req.user.role)) delete data.clientId;
  return req.scope.limited ? { ...data, entries: data.entries.filter(req.scope.visible) } : data;
}));
router.get('/clients/loyalty', withPassAccess((req, rights) => clientLoyalty.load(req.user.salonId, req.query, passAccess(rights))));
router.get('/slots', handle(async req => {
  const draft = { date: m.dateKey(req.query.date), staffId: m.positiveId(req.query.staffId) };
  if (req.query.recordId) draft.recordId = m.nonZeroId(req.query.recordId);
  else {
    const timing = {};
    for (const key of ['duration_minutes', 'technicalBreak']) {
      if (req.query[key] === undefined) continue;
      if (typeof req.query[key] !== 'string' || !/^\d+$/.test(req.query[key])) m.fail('Некорректная длительность.');
      timing[key] = Number(req.query[key]);
    }
    Object.assign(draft, m.createTiming(timing));
    const values = String(req.query.serviceIds || '').split(',');
    if (values.length > 10) m.fail('Слишком много услуг.');
    draft.serviceIds = [...new Set(values.map(m.positiveId))];
    if (req.query.serviceSource !== undefined) {
      if (req.query.serviceSource !== 'internal') m.fail('Неизвестный источник услуг.');
      draft.serviceSource = 'internal';
      if (req.query.quantities !== undefined) {
        const quantities = String(req.query.quantities).split(',').map(Number);
        if (quantities.length !== draft.serviceIds.length || quantities.some(n => !Number.isInteger(n) || n < 1 || n > 100)) m.fail('Некорректное количество услуг.');
        draft.quantities = Object.fromEntries(draft.serviceIds.map((id,i) => [id,quantities[i]]));
      }
    }
  }
  if (req.query.resourceInstanceIds !== undefined) {
    const raw = req.query.resourceInstanceIds;
    if (typeof raw !== 'string' || (raw && !/^\d+(,\d+)*$/.test(raw))) m.fail('Некорректный список аппаратов.');
    draft.resourceInstanceIds = m.parseResourceInstanceIds(raw ? raw.split(',').map(Number) : []);
  }
  req.scope.check(draft);
  if (draft.recordId) await checkRecord(req, draft.recordId);
  return service.slots(req.user.salonId, draft);
}));
for (const action of ['create', 'move', 'cancel', 'confirm']) {
  router.post('/' + action, localSessionsOnly);
}
module.exports = router;
