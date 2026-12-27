'use strict';

const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { auth, requireRole } = require('../middleware/auth');
const { FinanceInputError } = require('../services/finance-manual');
const pilot = require('../services/evotor-pilot');

const handle = fn => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await fn(req));
  } catch (e) {
    if (e instanceof FinanceInputError) return res.status(e.status).json({ error: e.message });
    res.status(503).json({ error: 'Тестовый сервис Эвотора недоступен.' });
  }
};
router.post('/prepare', auth, requireRole('owner'), handle(req => pilot.prepare(req.user.salonId, req.body)));
router.post('/receive', rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false }),
  handle(req => pilot.receive(req.body?.session, req.get('X-Evotor-Device-UUID'), req.body?.markProtocol)));
module.exports = router;
