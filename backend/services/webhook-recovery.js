'use strict';

const { db, withTransaction } = require('../db');
const { createLogger } = require('../logger');
const { getLoyaltySettings } = require('./loyalty');
const { currentClient } = require('./yclients-client-identity');
const { upsertClientFromYc } = require('./client-upsert');
const work = require('./webhook-work');
const log = createLogger('WebhookRecovery');

// Both the live and recovery path guard the final write after the network
// call. A newer delivery, expired lease or company reassignment fences it out.
async function refreshClient(salon, job, id) {
  const settings = await getLoyaltySettings(salon.id);
  const card = await currentClient(salon, id);
  await withTransaction(async conn => {
    // A newer refresh cannot finish between this version check and the upsert.
    // Wait before taking the statement snapshot, including for a new client.
    await conn.query("SELECT pg_advisory_xact_lock($1, hashtext('webhook:client:' || $2::text))", [salon.id, id]);
    const guard = await conn.query(
      `SELECT w.log_id FROM webhook_work w JOIN salons s ON s.id=w.salon_id
        WHERE w.salon_id=$1 AND w.log_id=$2 AND w.lease_owner=$3 AND w.lease_until>clock_timestamp()
          AND w.state='running' AND s.is_active AND s.yclients_company_id::text=w.company_id
          AND w.company_id=$4
          AND NOT EXISTS (SELECT 1 FROM webhook_logs l WHERE l.salon_id=$1 AND l.id>$2
                           AND l.event_type='client' AND l.resource_id::text=$5)
        FOR UPDATE OF w`, [salon.id, job.id, job.owner, String(salon.yclients_company_id), String(id)]);
    if (!guard.rowCount) throw Object.assign(Error(), { code: 'client_superseded' });
    await upsertClientFromYc(salon.id, card, settings, conn);
    await work.finish(job, 'done', [], [], null, Date.now() - job.started, conn);
  });
}

async function recoverSalon(salon) {
  for (let i = 0; i < 5; i++) {
    const job = await work.claim(salon.id);
    if (!job) break;
    job.started = Date.now();
    const eligible = !job.recovery_attempted && job.company_id === String(salon.yclients_company_id)
      && job.event_type === 'client' && job.remaining.length === 1 && job.remaining[0] === 'client'
      && !job.review.length && job.resource_id;
    if (eligible) {
      try {
        await refreshClient(salon, job, job.resource_id);
        continue;
      } catch (_) { /* no further automatic attempts */ }
    }
    const review = [...new Set([...job.review, ...job.remaining])];
    await work.finish(job, review.length ? 'review' : 'done', [], review,
      review.length ? 'recovery:review_required' : null, Date.now() - job.started);
  }
  const metrics = await work.metrics(salon.id);
  if (metrics.running || metrics.failed || metrics.review) {
    log.info(`salon=${salon.id} running=${metrics.running} failed=${metrics.failed} review=${metrics.review} oldest_seconds=${metrics.oldest_seconds}`);
  }
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const salons = await db.any('SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL ORDER BY id');
    for (const salon of salons) {
      try { await recoverSalon(salon); }
      catch (_) { log.error('webhook_recovery_salon_failed'); }
    }
  } catch (_) { log.error('webhook_recovery_tick_failed'); }
  finally { busy = false; }
}

module.exports = { refreshClient, recoverSalon, tick };
