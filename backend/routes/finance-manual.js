'use strict';
// Mounted behind the finance router's auth + owner/admin guards.
const router = require('express').Router();
const manual = require('../services/finance-manual');
const logger = require('../logger').createLogger('FinanceManual');
const handle = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e instanceof manual.FinanceInputError) return res.status(e.status).json({ error: e.message, code: e.code });
    if (['42P01', '42703'].includes(e.code)) return res.status(503).json({ error: 'Финансы обновляются. Повторите позже.', code: 'migration_required' });
    logger.error('manual finance request failed', { code: /^[0-9A-Z]{5}$/.test(e.code || '') ? e.code : 'internal' });
    res.status(500).json({ error: 'Не удалось сохранить или загрузить платёж. Повторите запрос.', code: 'internal' });
  }
};
router.get('/references', handle(async (req, res) => res.json({ articles: manual.ARTICLES, accounts: await manual.accounts(req.user.salonId) })));
router.get('/recipients', handle(async (req, res) => res.json({ rows: await manual.recipients(req.user.salonId, req.query.type, req.query.q || '') })));
router.post('/counterparties', handle(async (req, res) => res.status(201).json(await manual.createCounterparty(req.user.salonId, req.body?.name))));
router.post('/operations', handle(async (req, res) => {
  const out = await manual.create(req.user.salonId, req.user.userId, req.body);
  res.status(out.replayed ? 200 : 201).json(out);
}));
module.exports = router;
