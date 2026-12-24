'use strict';
// Only employee schedule changes may leave the journal.
const crypto = require('crypto');
const { db } = require('../../db');
const m = require('./model');
const finOps = require('../finance-ops');

const MAX_DAYS = 366;

// Schedule keys identify a single staff member and day inside the salon.
const WAITING = `FROM journal_outbox o WHERE o.salon_id=$1 AND o.schedule_key IS NOT NULL
  AND o.status='queued' AND o.released_at IS NULL AND o.overlay->>'kind'='schedule'`;
const PERIOD_SQL = `SELECT o.id, o.schedule_key ${WAITING}
  AND o.overlay->>'date' BETWEEN $2 AND $3 ORDER BY o.id`;
const SUMMARY_SQL = `SELECT count(*)::int AS packages, 0 AS records, count(DISTINCT o.schedule_key)::int AS schedules,
  min(o.overlay->>'date') AS "from", max(o.overlay->>'date') AS "to" ${WAITING}`;
const RELEASE_SQL = `UPDATE journal_outbox SET released_at=NOW(), release_id=$2, next_attempt_at=NOW(), updated_at=NOW()
  WHERE salon_id=$1 AND schedule_key IS NOT NULL AND overlay->>'kind'='schedule'
    AND id = ANY($3::bigint[]) AND status='queued' AND released_at IS NULL RETURNING id`;
const PROGRESS_SQL = `SELECT status, count(*)::int AS n FROM journal_outbox WHERE salon_id=$1 AND release_id=$2 GROUP BY status`;
const FAILED_SQL = `SELECT id, yclients_record_id, create_outbox_id, error_text, overlay
  FROM journal_outbox WHERE salon_id=$1 AND release_id=$2 AND status='failed' ORDER BY id LIMIT 20`;

function period(input) {
  const from = m.dateKey(input?.from), to = m.dateKey(input?.to);
  if (from > to) m.fail('Начало периода позже конца.');
  const days = (Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000 + 1;
  if (days > MAX_DAYS) m.fail(`Период не больше ${MAX_DAYS} дней.`);
  return { from, to };
}

async function waiting(salonId, p) {
  const rows = await db.any(PERIOD_SQL, [salonId, p.from, p.to]);
  return {
    ids: rows.map(r => Number(r.id)),
    records: 0,
    schedules: new Set(rows.filter(r => r.schedule_key != null).map(r => r.schedule_key)).size,
  };
}

async function summary(salonId) {
  const row = await db.oneOrNone(SUMMARY_SQL, [salonId]);
  return { packages: row?.packages || 0, records: row?.records || 0, schedules: row?.schedules || 0, from: row?.from || null, to: row?.to || null };
}

async function preview(salonId, input) {
  const p = period(input);
  const { ids, records, schedules } = await waiting(salonId, p);
  return { ...p, packages: ids.length, records, schedules };
}

async function release(salonId, input) {
  const p = period(input);
  const { ids, records, schedules } = await waiting(salonId, p);
  if (!ids.length) return { ...p, releaseId: null, packages: 0, records: 0, schedules: 0 };
  const releaseId = crypto.randomUUID();
  const done = await db.any(RELEASE_SQL, [salonId, releaseId, ids]);
  await finOps.safely('journal-release', () => finOps.markOutbox(salonId, done.map(r => r.id), 'sending'));
  return { ...p, releaseId, packages: done.length, records, schedules };
}

async function progress(salonId, releaseId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(releaseId || '')) m.fail('Некорректный номер отправки.');
  const rows = await db.any(PROGRESS_SQL, [salonId, releaseId]);
  const out = { releaseId, total: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const r of rows) { if (r.status in out) out[r.status] = r.n; out.total += r.n; }
  out.finished = out.queued === 0 && out.running === 0;
  out.failures = out.failed ? (await db.any(FAILED_SQL, [salonId, releaseId])).map(r => ({
    outboxId: Number(r.id),
    recordId: r.overlay?.kind === 'schedule' ? null : (r.yclients_record_id != null ? Number(r.yclients_record_id) : -Number(r.create_outbox_id || r.id)),
    ...(r.overlay?.kind === 'schedule' ? { kind: 'schedule', staffId: Number(r.overlay.staffId) } : {}),
    date: r.overlay?.date || String(r.overlay?.patch?.datetime || '').slice(0, 10) || null,
    clientName: String(r.overlay?.client?.name || ''),
    errorText: r.error_text || null,
  })) : [];
  return out;
}

module.exports = { period, summary, preview, release, progress, PERIOD_SQL, SUMMARY_SQL, RELEASE_SQL, MAX_DAYS };
