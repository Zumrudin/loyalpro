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
const daySummary = require('../services/journal/day-summary');
const access = require('../services/journal/access');
const { getAbonementAccess } = require('../services/abonement-access');
const { getAppointmentAccess } = require('../services/appointment-access');
router.use(auth, requireRole('owner', 'admin', 'admin_cashier', 'specialist'));
router.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    req.appointmentAccess = await getAppointmentAccess(req.user);
  } catch {
    return res.status(502).json({ error: 'Не удалось проверить права сотрудника.', code: 'unavailable' });
  }
  if (!access.allowed(req.user.role, req.method, req.path || req.url, req.appointmentAccess, req.body)) {
    return res.status(403).json({ error: 'Доступен только просмотр журнала' });
  }
  next();
});
const handle = fn => async (req, res) => {
  try {
    const result = access.present(await fn(req), req.user.role, req.appointmentAccess);
    if (/^\/(?:day|week|month|records\/-?\d+)\/?$/.test(req.path || req.url.split('?')[0])) {
      result.appointmentAccess = req.appointmentAccess;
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
function paymentSession(req, rights) {
  if (req.body?.abonements?.length && !rights.redeemAbonement) m.fail('Нет права применять абонементы.',403);
  if (req.body?.removeAbonements?.length && !rights.undoAbonement) m.fail('Нет права отменять оплату абонементом.',403);
  return sessions.parseSession(req.body);
}
router.get('/payments/:id', withPassAccess((req, rights) => {
  const id = m.nonZeroId(req.params.id);
  return paymentsLocal.localPaymentOptions(req.user.salonId,id,rights.redeemAbonement,rights.undoAbonement);
}));
const localSessionsOnly = handle(() => m.fail('Сохраните изменения через форму журнала LoyalPro.', 410, 'local_sessions_only'));
router.post('/payments', localSessionsOnly);
router.post('/payments/review', requireRole('owner'), handle(req => payments.review(req.user.salonId, req.user.userId || req.user.id, req.body)));
// Appointment sessions use local data.
router.post('/sessions/validate', withPassAccess(async (req, rights) => {
  const { options, overlay } = await sessions.validate(req.user.salonId, paymentSession(req, rights), { ...req.appointmentAccess, ...rights }, rights.redeemAbonement);
  return req.user.role === 'specialist' ? { ok: true } : { ok: true, options, overlay };
}));
// Appointment sessions are excluded from dispatch.
router.post('/sessions', withPassAccess((req, rights) => sessions.enqueue(req.user.salonId, req.user.userId || req.user.id, paymentSession(req, rights), { ...req.appointmentAccess, ...rights })));
// Saved locally only; explicit dispatch executes the stored full-day snapshot.
router.get('/staff-schedule/changes', requireRole('owner', 'admin'), handle(req => staffSchedule.changes(req.user.salonId)));
for (const action of ['retry', 'dismiss']) router.post('/staff-schedule/:id/' + action, requireRole('owner', 'admin'), handle(req =>
  staffSchedule.recover(req.user.salonId, m.positiveId(req.params.id), action)));
router.post('/staff-schedule', requireRole('owner', 'admin'), handle(req => staffSchedule.enqueue(
  req.user.salonId, req.user.userId || req.user.id, staffSchedule.parse(req.body))));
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
router.get('/day', handle(req => service.day(req.user.salonId, m.dateKey(req.query.date))));
router.get('/day-summary', handle(req => daySummary.load(req.user.salonId, m.dateKey(req.query.date))));
router.get('/week', handle(req => service.week(req.user.salonId, m.dateKey(req.query.date), req.query.staffId ? m.positiveId(req.query.staffId) : null)));
router.get('/month', handle(req => month.month(req.user.salonId, req.query.month)));
router.get('/records/:id', handle(req => service.detail(req.user.salonId, m.nonZeroId(req.params.id))));
router.get('/records/:id/history', handle(req => history.load(req.user.salonId, m.nonZeroId(req.params.id))));
router.post('/clients/phone-match', handle(req => require('../services/journal/booking-client').lookup(req.user.salonId, req.body?.phone)));
router.get('/clients/previous', handle(req => clientSummary.previous(req.user.salonId)));
router.get('/clients/search', handle(req => clientSummary.search(req.user.salonId, req.query.search)));
const passAccess = rights => ({ localPasses: Object.values(rights).some(Boolean) });
router.get('/clients/summary', withPassAccess((req, rights) => clientSummary.summary(req.user.salonId, req.query, passAccess(rights))));
const cardComments = require('../services/journal/card-comments');
router.get('/clients/:id/comments', handle(req => cardComments.list(req.user.salonId, m.positiveId(req.params.id))));
router.post('/clients/:id/comments', handle(req => cardComments.add(req.user.salonId, m.positiveId(req.params.id),
  req.user.userId || req.user.id, req.body)));
router.get('/clients/visits', handle(req => visitHistory.load(req.user.salonId, req.query)));
router.get('/clients/loyalty', withPassAccess((req, rights) => clientLoyalty.load(req.user.salonId, req.query, passAccess(rights))));
router.get('/slots', handle(req => {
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
  return service.slots(req.user.salonId, draft);
}));
for (const action of ['create', 'move', 'cancel', 'confirm']) {
  router.post('/' + action, localSessionsOnly);
}
module.exports = router;
