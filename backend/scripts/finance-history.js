'use strict';
// Trusted operator CLI. Never accept salon IDs or localization options from HTTP.
const { db, pool } = require('../db');
const { isCalendarDate } = require('../utils/period');
const { fetchRange, moscowDate } = require('../services/finance-pull');
const { normalize } = require('../services/finance-external');
const { reconcileSalon } = require('../services/finance-reconcile');

function options(args) {
  const [id, from, to, mode] = args;
  if (args.length < 3 || args.length > 4 || !/^[1-9]\d{0,8}$/.test(id) ||
      !isCalendarDate(from) || !isCalendarDate(to) || from < '2000-01-01' ||
      from > to || to >= moscowDate(new Date()) || (mode !== undefined && mode !== '--apply'))
    throw Object.assign(new Error(), { code:'invalid_arguments' });
  return { salonId:Number(id), from, to, apply:mode === '--apply' };
}
function* periods(from, to) {
  for (let day = from; day <= to;) {
    const next = new Date(day + 'T00:00:00Z');
    next.setUTCMonth(next.getUTCMonth() + 1, 1);
    const last = new Date(+next - 86400000).toISOString().slice(0,10);
    yield { from:day, to:last < to ? last : to };
    day = next.toISOString().slice(0,10);
  }
}
function totals(rows) {
  let income = 0n, expense = 0n, zero = 0, nonMoney = 0, visits = 0, goods = 0;
  for (const row of rows) {
    const { payload, reason } = normalize(row);
    if (reason === 'non_money_account') { nonMoney++; continue; }
    if (!payload) throw Object.assign(new Error(), { code:'invalid_operation' });
    const cents = BigInt(Math.round(payload.amount * 100));
    if (cents > 0) income += cents;
    else if (cents < 0) expense -= cents;
    else zero++;
    if (payload.record_id) visits++;
    if (payload.sold_item_type === 'goods_transaction') goods++;
  }
  return { count:rows.length, incomeKop:String(income), expenseKop:String(expense), zero, nonMoney, visits, goods };
}
// Compare by stable provider ID, including locally moved and cancelled postings.
// Local edits legitimately diverge. Never "repair" them from a new snapshot.
async function verify(salonId, snapshot, cancelledSnapshot) {
  const expected = new Map();
  for (const batch of [snapshot,cancelledSnapshot]) {
    for (const row of batch.transactions) {
      const { payload } = normalize(row);
      if (payload) expected.set(payload.id, { ...payload, status:batch === snapshot ? 'confirmed' : 'cancelled' });
    }
  }
  const rows = await db.any(`SELECT x.yclients_operation_id,x.localized_at,f.revision,f.origin,f.amount,
    f.occurred_at,f.account_id,f.status FROM finance_external_operations x
    JOIN finance_operations f ON f.salon_id=x.salon_id AND f.external_operation_id=x.id
      AND f.yclients_operation_id=x.yclients_operation_id
    WHERE x.salon_id=$1 AND x.yclients_operation_id=ANY($2::bigint[])`, [salonId,[...expected.keys()]]);
  const counts = { matched:0, localEdits:0, linked:0, discrepancies:0 };
  for (const row of rows) {
    const id = Number(row.yclients_operation_id);
    const item = expected.get(id);
    expected.delete(id);
    if (!item || (!row.localized_at && row.origin !== 'journal')) counts.discrepancies++;
    else if (row.localized_at && row.revision > 0) counts.localEdits++;
    else if (Number(row.amount) !== item.amount || Number(row.account_id) !== item.account.id ||
        row.status !== item.status || +new Date(row.occurred_at) !== Date.parse(item.date)) counts.discrepancies++;
    else if (row.localized_at) counts.matched++;
    else counts.linked++;
  }
  counts.discrepancies += expected.size;
  return counts;
}
async function run({ salonId, from, to, apply }) {
  const salon = await db.oneOrNone(`SELECT * FROM salons WHERE id=$1 AND is_active AND yclients_company_id IS NOT NULL
    AND yclients_partner_token IS NOT NULL AND yclients_user_token IS NOT NULL`, [salonId]);
  if (!salon) throw Object.assign(new Error(), { code:'invalid_salon' });
  for (const period of periods(from,to)) {
    const snapshot = await fetchRange(salon,period);
    const cancelledSnapshot = await fetchRange(salon,{ ...period, deleted:true });
    const params = { ...period, snapshot, cancelledSnapshot };
    const audit = await reconcileSalon(salon,params);
    const summary = { ...period, active:totals(snapshot.transactions), cancelled:totals(cancelledSnapshot.transactions),
      missing:audit.missingCount, moved:audit.movedCount + audit.selectedCancelledCount - audit.sourceCancelledCount,
      goodsMissing:audit.goods.missing };
    console.log(JSON.stringify({ mode:'audit', ...summary }));
    if (!apply) continue;
    const result = await reconcileSalon(salon,{ ...params, apply:true, localize:true });
    const check = await verify(salonId, snapshot, cancelledSnapshot);
    console.log(JSON.stringify({ mode:'apply', ...period, localized:result.localized, check,
      stale:result.stale, skipped:result.skipped }));
    if (check.discrepancies) throw Object.assign(new Error(), {code:'verification_failed'});
  }
}
if (require.main === module) {
  Promise.resolve().then(() => run(options(process.argv.slice(2)))).catch(error => {
    console.error('finance-history:', /^[a-z_]{1,48}$/.test(error.code) ? error.code : 'failed');
    process.exitCode = 1;
  }).finally(() => pool.end());
}
module.exports = { options, periods, totals, verify, run };
