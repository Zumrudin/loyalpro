'use strict';
// Dispatches released employee schedules. Appointment changes stay in LoyalPro.
const { db } = require('../../db');
const m = require('./model');
const reference = require('./reference-cache');
const staffSchedule = require('./staff-schedule');
const logger = require('../../logger').createLogger('JournalOutbox');

const TICK_MS = 2000;
const MAX_PER_TICK = 20;
const MAX_ATTEMPTS = 6;
const DELAYS = [5, 30, 120, 600, 600];
// A 'running' row older than this was orphaned by a crash between ticks of a
// still-alive process (e.g. the failure write itself failed). Steps are
// idempotent by opId, so re-queueing is safe; the margin covers a slow payment.
const STALE_RUNNING_MIN = 15;
const UPSTREAM_TEXT = 'YClients не ответил. Повторите позже.';

const LEASE_SQL = `UPDATE journal_outbox SET status='running', attempts=attempts+1, updated_at=NOW()
WHERE id = (
  SELECT o.id FROM journal_outbox o
  WHERE o.schedule_key IS NOT NULL AND o.overlay->>'kind'='schedule'
    AND jsonb_typeof(o.steps)='array' AND o.steps->0->>'kind'='schedule' AND o.steps->1 IS NULL
    AND o.status='queued' AND o.next_attempt_at<=NOW()
    AND o.released_at IS NOT NULL
    AND (o.create_outbox_id IS NULL OR o.yclients_record_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM journal_outbox p WHERE p.salon_id=o.salon_id AND p.schedule_key IS NOT NULL AND p.status='running')
    AND NOT EXISTS (SELECT 1 FROM journal_outbox e WHERE e.salon_id=o.salon_id AND e.id<o.id
                    AND e.status IN ('queued','running') AND e.yclients_record_id IS NOT NULL
                    AND e.yclients_record_id=o.yclients_record_id)
    AND NOT EXISTS (SELECT 1 FROM journal_outbox e WHERE e.salon_id=o.salon_id AND e.id<o.id
                    AND e.status IN ('queued','running') AND e.schedule_key IS NOT NULL
                    AND e.schedule_key=o.schedule_key)
  ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING *`;
const RECOVER_SQL = `UPDATE journal_outbox SET status='queued', updated_at=NOW() WHERE schedule_key IS NOT NULL AND status='running'`;
const RECOVER_STALE_SQL = `UPDATE journal_outbox SET status='queued', updated_at=NOW()
  WHERE schedule_key IS NOT NULL AND status='running' AND updated_at < NOW() - make_interval(mins => ${STALE_RUNNING_MIN})`;
const PERSIST_SQL = `UPDATE journal_outbox SET steps=$2::jsonb, yclients_record_id=COALESCE($3, yclients_record_id), updated_at=NOW() WHERE id=$1`;
const DONE_SQL = `UPDATE journal_outbox SET status='done', steps=$2::jsonb, yclients_record_id=COALESCE($3, yclients_record_id),
  error_code=NULL, error_text=NULL, failed_step=NULL, updated_at=NOW() WHERE id=$1`;
const REQUEUE_SQL = `UPDATE journal_outbox SET status='queued', next_attempt_at=NOW() + make_interval(secs => $4),
  steps=$2::jsonb, yclients_record_id=COALESCE($3, yclients_record_id), updated_at=NOW() WHERE id=$1`;
const FAIL_SQL = `UPDATE journal_outbox SET status='failed', failed_step=$4, error_code=$5, error_text=$6,
  steps=$2::jsonb, yclients_record_id=COALESCE($3, yclients_record_id), updated_at=NOW() WHERE id=$1`;

const isJournal = e => e instanceof m.JournalError;
const safeToken = v => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v : null);
const statusOf = e => {
  const s = e?.response?.status ?? e?.status;
  return Number.isInteger(s) ? s : null;
};

// The core saw this operationId with a different request hash: the key was
// evidently used before, so the outcome is unknown — never retried or re-keyed.
const KEY_REUSED = 'уже использован для других данных';

function classify(e) {
  if (isJournal(e)) {
    if (e.code === 'uncertain' || String(e.message || '').includes(KEY_REUSED)) return 'uncertain';
    if (e.code === 'busy' || e.code === 'stale' || e.code === 'blocked_pending' || e.code === 'payment_pending') return 'retry';
    if (e.status === 502 || e.status === 503) return 'retry';
    if (e.status === 409 && String(e.message || '').includes('не готов')) return 'retry';
    return 'fail';
  }
  const status = statusOf(e);
  if (!e?.response && status === null) return 'retry';
  if (status === 429 || status >= 500) return 'retry';
  return 'fail';
}

function describe(e) {
  if (isJournal(e)) return `journal code=${safeToken(e.code) || 'invalid'} status=${e.status}`;
  const cls = safeToken(e?.constructor?.name) || 'Error';
  return `${cls} code=${safeToken(e?.code) || '-'} status=${statusOf(e) ?? '-'}`;
}

// A draft is stored in its step BEFORE the external call: the cores fingerprint
// the whole draft (including the live version), and a replay after a crash must
// send byte-identical data to hit the idempotent "already done" path. A stored
// draft is valid only for the step's current opId (sessions.retry re-keys).
// It is kept as a JSON STRING: `steps` is JSONB, which reorders object keys, and
// the fingerprint is key-order sensitive. An old object `draft` is still read.
function storedDraft(step) {
  let draft = null;
  if (typeof step.draftJson === 'string') {
    try { draft = JSON.parse(step.draftJson); } catch (_) { draft = null; }
  } else if (step.draft && typeof step.draft === 'object') {
    draft = step.draft;
  }
  return draft && draft.operationId === step.opId ? draft : null;
}
async function storeDraft(ctx, step, draft) {
  step.draftJson = JSON.stringify(draft);
  delete step.draft;
  await ctx.persist();
}
const clearDraft = step => { delete step.draft; delete step.draftJson; };

async function runStep(ctx, step) {
  const { salonId, userId } = ctx;
  const p = step.params || {};
  let draft = storedDraft(step);
  if (!draft) {
    draft = { operationId: step.opId, staffId: p.staffId, date: p.date, slots: p.slots, baseVersion: p.baseVersion };
    await storeDraft(ctx, step, draft);
  }
  const result = await staffSchedule.mutate(salonId, userId, draft);
  return { schedule: result.schedule, ...(result.duplicate ? { duplicate: true } : {}) };
}
async function refreshMirror(ctx, step) {
  try { await reference.storeSchedule(ctx.salonId, step.result.schedule); }
  catch (e) { logger.warn(`outbox ${ctx.outboxId} salon ${ctx.salonId} schedule cache not refreshed ${describe(e)}`); }
}

async function processPackage(row) {
  if (!row.schedule_key || row.overlay?.kind !== 'schedule' || row.steps?.length !== 1 || row.steps[0]?.kind !== 'schedule') return;
  const steps = (Array.isArray(row.steps) ? row.steps : []).map(s => ({ ...s }));
  const ctx = {
    salonId: Number(row.salon_id),
    userId: row.user_id ?? null,
    recordId: row.yclients_record_id != null ? Number(row.yclients_record_id) : null,
    salon: null,
    outboxId: Number(row.id),
    steps,
  };
  const json = () => JSON.stringify(steps);
  ctx.persist = () => db.query(PERSIST_SQL, [row.id, json(), ctx.recordId]);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.state === 'done') {
      await refreshMirror(ctx, step);
      continue;
    }
    try {
      if (!ctx.salon) {
        ctx.salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [ctx.salonId]);
        if (!ctx.salon?.yclients_company_id) m.fail('YClients не подключён для салона.', 409, 'no_yclients');
      }
      step.result = await runStep(ctx, step);
      step.state = 'done';
      clearDraft(step);
      await ctx.persist();
      await refreshMirror(ctx, step);
    } catch (e) {
      return fail(row, steps, ctx, i, e);
    }
  }
  await db.query(DONE_SQL, [row.id, json(), ctx.recordId]);
  logger.info(`outbox ${row.id} salon ${ctx.salonId}: done (${steps.length} steps)`);
  return 'done';
}

const delayFor = attempts => DELAYS[Math.min(Math.max(attempts, 1), DELAYS.length) - 1];

async function fail(row, steps, ctx, i, e) {
  const step = steps[i];
  const attempts = Number(row.attempts) || 0;
  // The step already executed (only its persist failed): never downgrade it to
  // failed — retry would re-key an operation that took effect. Requeue
  // regardless of attempts; if that write fails too, the throw leaves the row
  // 'running' for stale-running recovery.
  if (step.state === 'done') {
    const delay = delayFor(attempts);
    logger.warn(`outbox ${row.id} salon ${ctx.salonId} step ${i} ${step.kind}: executed, state write failed; requeue in ${delay}s ${describe(e)}`);
    await db.query(REQUEUE_SQL, [row.id, JSON.stringify(steps), ctx.recordId, delay]);
    return 'queued';
  }
  let verdict = classify(e);
  // A stale stored draft would be refused forever: rebuild it on the next try.
  if (isJournal(e) && e.code === 'stale') clearDraft(step);
  if (verdict === 'retry' && attempts < MAX_ATTEMPTS) {
    const delay = delayFor(attempts);
    logger.warn(`outbox ${row.id} salon ${ctx.salonId} step ${i} ${step.kind}: retry in ${delay}s (attempt ${attempts}) ${describe(e)}`);
    await db.query(REQUEUE_SQL, [row.id, JSON.stringify(steps), ctx.recordId, delay]);
    return 'queued';
  }
  if (verdict === 'retry') verdict = 'fail';
  const uncertain = verdict === 'uncertain';
  step.state = uncertain ? 'uncertain' : 'failed';
  const code = uncertain ? 'uncertain' : (safeToken(e?.code) || 'failed');
  const text = isJournal(e) ? e.message : UPSTREAM_TEXT;
  logger.warn(`outbox ${row.id} salon ${ctx.salonId} step ${i} ${step.kind}: ${uncertain ? 'uncertain' : 'failed'} ${describe(e)}`);
  await db.query(FAIL_SQL, [row.id, JSON.stringify(steps), ctx.recordId, i, code, text]);
  return 'failed';
}

let _inFlight = false;
let _timer = null;

async function tick() {
  if (_inFlight) return 0;
  _inFlight = true;
  let n = 0;
  try {
    await db.query(RECOVER_STALE_SQL);
    while (n < MAX_PER_TICK) {
      const row = await db.oneOrNone(LEASE_SQL);
      if (!row) break;
      n++;
      try { await processPackage(row); } catch (e) {
        // Status write failed: the row stays 'running' until stale recovery.
        logger.error(`outbox ${row.id}: processing aborted ${describe(e)}`);
      }
    }
  } catch (e) {
    logger.error(`tick failed ${describe(e)}`);
  } finally {
    _inFlight = false;
  }
  return n;
}

async function recoverRunning() {
  try {
    const r = await db.query(RECOVER_SQL);
    if (r?.rowCount) logger.warn(`recovered running packages: ${r.rowCount}`);
  } catch (e) {
    logger.error(`recover running failed ${describe(e)}`);
  }
}

let _starting = false;
async function start() {
  if (_timer || _starting) return;
  _starting = true;
  try {
    // Recover BEFORE the first tick: a row left 'running' by the previous
    // process would otherwise block its salon until stale recovery.
    await recoverRunning();
    _timer = setInterval(() => { tick(); }, TICK_MS);
    if (_timer.unref) _timer.unref();
    logger.info('Journal outbox worker started');
  } finally {
    _starting = false;
  }
}

// A freshly saved form should not wait for the next 2-second tick. Only when
// the worker runs in this process; an in-flight tick drains the queue anyway.
function kick() {
  if (!_timer) return;
  setImmediate(() => { tick(); });
}

function stop() {
  if (_timer) clearInterval(_timer);
  _timer = null;
}

module.exports = { start, stop, tick, kick, processPackage, classify, recoverRunning, LEASE_SQL, RECOVER_SQL, DELAYS, MAX_ATTEMPTS };
