const router = require('express').Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db } = require('../db');
const { createLogger } = require('../logger');
const logger = createLogger('Webhook');
const { safeErrorCode } = require('../utils/safe-error');
const securityStatus = require('../services/webhook-security-status');

/**
 * Authenticate a webhook delivery by a shared secret carried in the URL.
 *
 * YClients does NOT sign webhook bodies and exposes no secret/signature field
 * in the marketplace app — the only thing you control is the notification URL.
 * So the secret travels as a query param: register the URL in YClients as
 *   https://<host>/yclients/webhook.v2/<companyId>?key=<secret>
 * and we compare `?key=` against the per-salon secret (timing-safe).
 *
 * An empty per-salon secret is a configuration error: the endpoint returns 503
 * and accepts nothing until the secret and the provider URL are configured.
 */
function verifyWebhookSecret(req, secret) {
  if (typeof secret !== 'string' || !secret.trim()) {
    return { ok: false, status: 503, reason: 'not_configured' };
  }

  const provided = typeof req.query?.key === 'string' ? req.query.key : '';
  if (!provided) return { ok: false, status: 401, reason: 'missing_key' };

  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return { ok: false, status: 401, reason: 'invalid_key' };
  return crypto.timingSafeEqual(a, b)
    ? { ok: true }
    : { ok: false, status: 401, reason: 'invalid_key' };
}

const rateLimitConfig = config.WEBHOOK_RATE_LIMIT || {};
const limiterOptions = {
  windowMs: rateLimitConfig.windowMs || 60_000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    securityStatus.record('yclients', 'rate_limited');
    return res.status(429).json({ error: 'too many requests' });
  },
};
const webhookIpLimiter = rateLimit({ ...limiterOptions, limit: rateLimitConfig.ipLimit || 240 });
const webhookCompanyLimiter = rateLimit({
  ...limiterOptions,
  limit: rateLimitConfig.accountLimit || 120,
  keyGenerator: req => `company:${req.params.companyId}`,
});

router.use('/webhook.v2/:companyId', webhookIpLimiter, webhookCompanyLimiter);

// The order of these closures is also the durable work plan. No external
// service is called while constructing it before the acknowledgement.
router.post('/webhook.v2/:companyId', async (req, res) => {
  try {
    const salon = await db.oneOrNone(
      'SELECT yclients_webhook_secret FROM salons WHERE yclients_company_id=$1 AND is_active=TRUE',
      [req.params.companyId]
    );
    if (!salon) {
      logger.warn('webhook salon not found');
      return res.status(404).json({ error: 'company not found' });
    }

    const sig = verifyWebhookSecret(req, salon.yclients_webhook_secret);
    if (!sig.ok) {
      securityStatus.record('yclients', sig.reason);
      return res.status(sig.status).json({ error: sig.status === 503 ? 'webhook not configured' : 'invalid key' });
    }

    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'invalid payload' });
    }
    // Acknowledge authenticated legacy deliveries without queuing any work.
    securityStatus.record('yclients', 'accepted');
    return res.json({ ok: true });
  } catch (e) {
    logger.error(`ERROR: ${safeErrorCode(e)}`);
    if (!res.headersSent) return res.status(503).json({ error: 'webhook temporarily unavailable' });
  }
});

module.exports = router;
