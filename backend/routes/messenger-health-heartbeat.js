'use strict';
const crypto = require('crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');

function createRouter({ settings, heartbeat, limit } = {}) {
  const router = express.Router();
  router.use(limit || rateLimit({ windowMs: 60000, limit: 20, standardHeaders: true, legacyHeaders: false,
    message: { error: 'rate_limited' } }));
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const expected = settings.heartbeatSecret;
    const supplied = req.get('X-Monitor-Secret') || '';
    if (typeof expected !== 'string' || expected.length < 32 || supplied.length > 256
      || !Number.isSafeInteger(settings.heartbeatSalonId) || settings.heartbeatSalonId <= 0) {
      return res.status(503).json({ error: 'observer_unconfigured' });
    }
    const a = crypto.createHash('sha256').update(supplied).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
    try {
      const data = await heartbeat(settings.heartbeatSalonId);
      return res.json({ enabled: settings.enabled === true && data.enabled === true,
        checkedAt: data.checkedAt || null });
    } catch (_) { return res.status(503).json({ error: 'heartbeat_unavailable' }); }
  });
  return router;
}
const router = createRouter({ settings: require('../config').MESSENGER_HEALTH,
  heartbeat: salonId => require('../services/messenger-health').getHeartbeat(salonId) });
module.exports = router;
module.exports.createRouter = createRouter;
