const router = require('express').Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db } = require('../db');
const { getLoyaltySettings, processRecordEvent, processFinancesOperation } = require('../services/loyalty');
const { handleRecordEvent } = require('../services/notifications');
const care = require('../services/care/enroll');
const reminders = require('../services/reminders/enroll');
const work = require('../services/webhook-work');
const { refreshClient } = require('../services/webhook-recovery');
const economics = require('../services/economics');
const followupQueue = require('../services/agent/followup-queue');
const { normalizePhoneKey } = require('../services/agent-gate');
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
function plan(salon, payload, observedAt) {
  const resource = payload.resource || payload.resource_type;
  const data = payload.data;
  if (resource === 'record') {
    const steps = [
      ['record', async () => processRecordEvent(payload, salon, await getLoyaltySettings(salon.id))],
      ['notifications', () => handleRecordEvent(salon, payload)],
      ['care', () => care.handleRecordEvent(salon, payload)],
      ['reminders', () => reminders.handleRecordEvent(salon, payload)],
      ['attribution', () => reminders.handleAttribution(salon, payload)],
    ];
    if (payload.status === 'create' && data && data.deleted !== true && Number(data.attendance) !== -1) {
      const phone = normalizePhoneKey(data.client?.phone);
      if (phone) steps.push(['followup', () => followupQueue.closeByPhone(salon.id, phone, 'booked_in_crm', { strict: true })]);
    }
    return steps;
  }
  if (resource === 'client' && data?.id && payload.status !== 'delete') {
    return [['client', job => refreshClient(salon, job, data.id)]];
  }
  if (resource === 'finances_operation') {
    let skipLiveLoyalty = false;
    return [
      ['finance', async () => {
        const external = require('../services/finance-external');
        const result = payload.status === 'delete'
          ? await external.cancel(salon, data?.id, { source: 'webhook', observedAt, sourceUpdatedAt: data?.last_change_date })
          : await external.ingestTransaction(salon, data, { source: 'webhook', observedAt });
        skipLiveLoyalty = result?.action === 'stale' || result?.reason === 'money_became_non_money';
        if (result?.action === 'ambiguous') throw Object.assign(Error(), { code: 'ambiguous_match' });
        if (result?.action === 'skipped' && /^invalid_/.test(result.reason || '')) {
          throw Object.assign(Error(), { code: result.reason });
        }
      }],
      ['loyalty', () => !skipLiveLoyalty && processFinancesOperation(payload, salon, { skipRevenueMirror: true })],
    ];
  }
  if (typeof resource === 'string' && resource.startsWith('goods_operations_')) {
    return [['goods', () => economics.handleGoodsEvent(salon, payload)]];
  }
  if (resource === 'good') return [['catalog', () => require('../services/stock').handleGoodEvent(salon, payload)]];
  return [];
}

async function processLive(job, steps) {
  const failures = [], review = [];
  const remaining = steps.map(([name]) => name);
  for (const [name, run] of steps) {
    try {
      const outcome = await run(job);
      if (name === 'client') return; // client and completion committed together
      if (name === 'record' && outcome?.state === 'stale') {
        throw Object.assign(Error(), { code: 'stale_record' });
      }
      if (outcome?.handled === false || outcome?.reviewRequired) {
        throw Object.assign(Error(), { code: outcome.reviewRequired ? 'review_required' : name + '_unhandled' });
      }
    } catch (error) {
      const code = safeErrorCode(error);
      failures.push(name + ':' + code);
      logger.error(name + ':' + code);
      if (name === 'client' && code !== 'client_superseded') {
        return work.finish(job, 'failed', ['client'], [], code, Date.now() - job.started);
      }
      review.push(name);
      // The record is a prerequisite. Do not send messages on an unverified visit.
      if (name === 'record') {
        review.push(...remaining.slice(1));
        break;
      }
    }
    remaining.shift();
    if (remaining.length) await work.checkpoint(job, remaining, review);
  }
  await work.finish(job, review.length ? 'review' : 'done', [], review, failures.join(';') || null, Date.now() - job.started);
}

router.post('/webhook.v2/:companyId', async (req, res) => {
  const t0 = Date.now();
  const observedAt = new Date(t0).toISOString();
  let acknowledged = false;
  try {
    const salon = await db.oneOrNone(
      'SELECT * FROM salons WHERE yclients_company_id=$1 AND is_active=TRUE',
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
    const steps = plan(salon, payload, observedAt);
    const job = await work.receive(salon, payload, steps.map(([name]) => name));
    job.started = t0;
    securityStatus.record('yclients', 'accepted');
    res.json({ ok: true });
    acknowledged = true;
    await processLive(job, steps);
  } catch (e) {
    // A failed checkpoint leaves the lease and last durable progress intact.
    logger.error(`ERROR: ${safeErrorCode(e)}`);
    if (!acknowledged && !res.headersSent) return res.status(503).json({ error: 'webhook temporarily unavailable' });
  }
});

module.exports = router;
