'use strict';
// Mounted behind the finance router's auth + owner/admin guards.
const router = require('express').Router();
const manual = require('../services/finance-manual');
const directory = require('../services/finance-directory');
const logger = require('../logger').createLogger('FinanceManual');
const handle = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e instanceof manual.FinanceInputError) return res.status(e.status).json({ error: e.message, code: e.code });
    if (['42P01', '42703'].includes(e.code)) return res.status(503).json({ error: 'Финансы обновляются. Повторите позже.', code: 'migration_required' });
    logger.error('manual finance request failed', { code: /^[0-9A-Z]{5}$/.test(e.code || '') ? e.code : 'internal' });
    res.status(500).json({ error: 'Не удалось выполнить операцию. Повторите запрос.', code: 'internal' });
  }
};
router.get('/references', handle(async (req, res) => {
  const [articles, accounts] = await Promise.all([
    directory.articles(req.user.salonId, req.query.includeArchived === '1'),
    require('../services/finance-cashboxes').dashboard(req.user.salonId,req.financeAccess).then(rows => rows.filter(row => row.active)),
  ]);
  res.json({ articles, accounts: req.financeAccess?.accounts ? accounts.filter(a=>req.financeAccess.accounts.includes(a.id)) : accounts });
}));
router.get('/recipients', handle(async (req, res) => res.json({ rows: await manual.recipients(req.user.salonId, req.query.type, req.query.q || '') })));
router.get('/articles', handle(async (req, res) => res.json({ rows: await directory.articles(req.user.salonId, true) })));
router.post('/articles', handle(async (req, res) => res.status(201).json(await directory.saveArticle(req.user.salonId, null, req.body))));
router.patch('/articles/:id', handle(async (req, res) => res.json(await directory.saveArticle(req.user.salonId, req.params.id, req.body))));
router.get('/counterparties', handle(async (req, res) => res.json(await directory.counterparties(req.user.salonId, req.query))));
router.post('/counterparties', handle(async (req, res) => {
  const row = req.body?.type === undefined
    ? await manual.createCounterparty(req.user.salonId, req.body?.name)
    : await directory.saveCounterparty(req.user.salonId, null, req.body);
  res.status(201).json(row);
}));
router.post('/counterparties/import', handle(async (req, res) => res.json(
  await directory.importCounterparties(req.user.salonId, req.body?.text, req.body?.preview)
)));
router.patch('/counterparties/:id', handle(async (req, res) => res.json(
  await directory.saveCounterparty(req.user.salonId, req.params.id, req.body)
)));
router.post('/operations', handle(async (req, res) => {
  const out = await manual.create(req.user.salonId, req.user.userId, req.body,...(req.financeAccess ? [req.financeAccess] : []));
  res.status(out.replayed ? 200 : 201).json(out);
}));
module.exports = router;
