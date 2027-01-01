'use strict';
// Read-only journal day summary. Money comes from finance_operations; booking
// value and unique clients come from the local records mirror with open journal
// packages overlaid. No YClients fallback is used here.
const { db } = require('../../db');
const m = require('./model');
const overlay = require('./overlay');
const {PASS_REVERSAL} = require('../finance-read');

const { daily, aggregate } = require('./day-filters');
const bonusFilter = "status='confirmed' AND method='bonus' AND kind IN ('bonus_redemption','payment_reversal')";
const passDay = `a.salon_id=$1
            AND a.visit_at >= ($2::date::timestamp AT TIME ZONE 'Europe/Moscow')
            AND a.visit_at < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow')`;

const summarySql = (sources = '') => `WITH open_outbox AS (
  SELECT * FROM journal_outbox WHERE salon_id=$1
    AND (status IN ('queued','running','failed')
      OR (status='done' AND updated_at > NOW()-interval '5 minutes'))
), daily AS (
  SELECT f.*, (${PASS_REVERSAL}) AS pass_refund
  FROM (SELECT * FROM finance_operations WHERE salon_id=$1 AND op_date=$2::date) f
  WHERE ${daily}
), finance AS (
  SELECT
    COALESCE(SUM(amount) FILTER (WHERE ${aggregate.total}), 0) AS total,
    COALESCE(SUM(amount) FILTER (WHERE ${aggregate.cash}), 0) AS cash,
    COALESCE(SUM(amount) FILTER (WHERE ${aggregate.cashless}), 0) AS cashless_amount,
    COALESCE(SUM(amount) FILTER (WHERE ${aggregate.otherAmount}), 0) AS other_amount,
    COALESCE(SUM(amount) FILTER (WHERE ${aggregate.goodsAmount}), 0) AS goods_amount,
    COALESCE(-SUM(amount) FILTER (WHERE ${bonusFilter}), 0)
      + COALESCE((SELECT SUM(a.amount) FROM abonement_visit_uses a
          WHERE ${passDay}),0) AS loyalty_amount,
    COALESCE(-SUM(amount) FILTER (WHERE pass_refund),0) AS pass_refunds,
    (SELECT jsonb_object_agg(record_id, redeemed) FROM (
       SELECT yclients_record_id AS record_id, -SUM(amount) AS redeemed FROM daily
       WHERE yclients_record_id IS NOT NULL AND ${bonusFilter} GROUP BY yclients_record_id
     ) by_record) AS redeemed_by_record,
    COUNT(*) FILTER (WHERE status IN ('queued','sending'))::int AS pending_count
  FROM daily
), record_rows AS (
  SELECT COALESCE(jsonb_agg(raw_payload ORDER BY yclients_record_id)
    FILTER (WHERE raw_payload IS NOT NULL), '[]'::jsonb) AS records
  FROM records r WHERE salon_id=$1
    AND (visit_date BETWEEN $2::date - 1 AND $2::date + 1
      OR yclients_record_id IN (SELECT yclients_record_id FROM open_outbox WHERE yclients_record_id IS NOT NULL))
    AND COALESCE(status,'')<>'deleted'
), outbox_rows AS (
  SELECT COALESCE(jsonb_agg(to_jsonb(o) ORDER BY id), '[]'::jsonb) AS outbox
  FROM open_outbox o
)
SELECT finance.*, ${sources} record_rows.records, outbox_rows.outbox
FROM finance CROSS JOIN record_rows CROSS JOIN outbox_rows`;

// Convert at every addition boundary: 0.1 + 0.2 rubles must remain 30 kopecks.
const toCents = value => Math.round((Number(value) || 0) * 100);
const fromCents = value => value / 100;
const deleted = record => record?.deleted === true || record?.deleted === 1
  || record?.deleted === '1' || record?.deleted === 'true';

function clientKey(record) {
  const value = record?.client?.id;
  if (value == null || (typeof value === 'string' && !/^\d+$/.test(value.trim()))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

function attendanceOf(record) {
  const value = record?.attendance;
  if (value === undefined || value === null || value === '') return 0;
  const attendance = Number(value);
  return [-1, 0, 1, 2].includes(attendance) ? attendance : null;
}

function summarizeRecords(records, date, redeemedByRecord = {}, visit) {
  const clients = new Set();
  let bookedCents = 0, completedCents = 0, missingLoyaltyCents = 0;
  for (const record of records || []) {
    const at = m.moscowParts(record?.datetime || record?.date);
    const attendance = attendanceOf(record);
    if (!at || at.date !== date || deleted(record) || attendance == null) continue;
    const key = clientKey(record);
    if (key) clients.add(key);
    let recordCents = 0, loyaltyCents = 0;
    for (const service of Array.isArray(record.services) ? record.services : []) {
      // YClients `cost` is already the total for the service line.
      const payable = toCents(service?.cost_to_pay ?? service?.cost);
      recordCents += payable;
      loyaltyCents += Math.max(0, toCents(service?.cost) - payable);
    }
    bookedCents += recordCents;
    const missing = attendance === 1
      ? Math.max(0, loyaltyCents - Math.max(0, toCents(redeemedByRecord[record.id]))) : 0;
    visit?.(record, at, attendance, recordCents, missing);
    if (attendance === 1) {
      completedCents += recordCents;
      missingLoyaltyCents += missing;
    }
  }
  return {
    missingLoyaltyCents,
    clientCount: clients.size,
    completedAmount: fromCents(completedCents),
    bookedAmount: fromCents(bookedCents),
  };
}

const money = value => fromCents(toCents(value));

// Include individual loyalty sources only for the authorized detail request.
const SUMMARY_SQL = summarySql();
const LOYALTY_SQL = summarySql(`
  (SELECT jsonb_agg(jsonb_build_object('time',to_char(occurred_at AT TIME ZONE 'Europe/Moscow','HH24:MI'),
    'source',kind,'contribution',-amount) ORDER BY occurred_at,id) FROM daily WHERE ${bonusFilter}) AS bonuses,
  (SELECT jsonb_agg(jsonb_build_object('time',to_char(a.visit_at AT TIME ZONE 'Europe/Moscow','HH24:MI'),
    'source','pass','contribution',a.amount) ORDER BY a.visit_at,a.record_id,a.amount)
    FROM abonement_visit_uses a WHERE ${passDay}) AS passes,`);

async function load(salonId, date, scope, detail) {
  const day = m.dateKey(date);
  const row = await db.oneOrNone(detail?.key === 'loyaltyAmount' ? LOYALTY_SQL : SUMMARY_SQL, [salonId, day]) || {};
  const records = overlay.applyOverlay(Array.isArray(row.records) ? row.records : [], Array.isArray(row.outbox) ? row.outbox : []);
  const visible = scope ? records.filter(r => scope.staff(r.staff_id || r.staff?.id)) : records;
  if (detail) {
    const {key, limit, offset} = detail;
    const loyalty = key === 'loyaltyAmount';
    const rows = loyalty ? [...(row.bonuses || []), ...(row.passes || [])] : [];
    summarizeRecords(visible, day, row.redeemed_by_record || {}, (record, at, attendance, cents, missing) => {
      if ((key === 'completedAmount' && attendance !== 1) || (loyalty && !missing)) return;
      rows.push({ time: at.time, source: loyalty ? 'difference' : 'visit', attendance,
        services: (Array.isArray(record.services) ? record.services : []).map(s => String(s?.title || '')).filter(Boolean),
        contribution: fromCents(loyalty ? missing : cents) });
    });
    rows.sort((a,b) => String(a.time).localeCompare(String(b.time)));
    return { date: day, summaryKey: key, total: rows.length, scoped: !!scope,
      contributionTotal: fromCents(rows.reduce((n,r) => n + toCents(r.contribution), 0)),
      rows: rows.slice(offset, offset + limit) };
  }
  if (scope) {
    const {clientCount, completedAmount, bookedAmount} = summarizeRecords(visible, day);
    return { date: day, scoped: true, clientCount, completedAmount, bookedAmount };
  }
  const recordSummary = summarizeRecords(records, day, row.redeemed_by_record || {});
  return {
    date: day,
    clientCount: recordSummary.clientCount,
    total: money(row.total),
    cash: money(row.cash),
    cashless: money(row.cashless_amount),
    otherAmount: money(row.other_amount),
    completedAmount: recordSummary.completedAmount,
    bookedAmount: recordSummary.bookedAmount,
    loyaltyAmount: fromCents(toCents(row.loyalty_amount) + recordSummary.missingLoyaltyCents),
    abonementRefunds: money(row.pass_refunds),
    goodsAmount: money(row.goods_amount),
    pendingCount: Number(row.pending_count) || 0,
  };
}

module.exports = { load, summarizeRecords, toCents, SUMMARY_SQL };
