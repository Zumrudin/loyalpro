'use strict';
// Complete money snapshots only. No webhook replay, loyalty or hard deletes.
const { db } = require('../db');
const pull = require('./finance-pull');
const external = require('./finance-external');
const { isCalendarDate } = require('../utils/period');
const { safeErrorCode } = require('../utils/safe-error');
class FinanceReconcileError extends Error {
  constructor(code, message, result) { super(message); this.name = 'FinanceReconcileError'; this.code = code; if (result) this.result = result; }
}
const fail = (code, message, result) => { throw new FinanceReconcileError(code, message, result); };
const validId = value => /^[1-9]\d{0,14}$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const stableJson = value => Array.isArray(value) ? '[' + value.map(stableJson).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}' : JSON.stringify(value);
function validatePeriod(from, to) {
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to || from < '2000-01-01' || to > '2100-12-31' ||
      (Date.parse(to) - Date.parse(from)) / 86400000 >= 366) fail('invalid_period', 'Некорректный период финансовой сверки.');
}
function validateSnapshot(snapshot, from, to) {
  if (!snapshot || snapshot.complete !== true || snapshot.from !== from || snapshot.to !== to ||
      !Array.isArray(snapshot.transactions) || !Array.isArray(snapshot.allTransactions) ||
      snapshot.allTransactions.length > pull.PAGE_SIZE * (pull.MAX_PAGES - 1))
    fail('invalid_snapshot', 'Полный снимок финансовых операций не подтверждён.');
  if (typeof snapshot.observedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(snapshot.observedAt) ||
      !isCalendarDate(snapshot.observedAt.slice(0, 10)) || !Number.isFinite(Date.parse(snapshot.observedAt)) || Date.parse(snapshot.observedAt) > Date.now())
    fail('invalid_snapshot', 'Некорректное время получения снимка.');
  const normalize = rows => {
    const map = new Map();
    for (const item of rows) {
      let row;
      try { row = pull.normalizeTransaction(item); }
      catch (_) { fail('invalid_snapshot', 'Снимок содержит некорректную операцию.'); }
      if (map.has(row.id)) fail('invalid_snapshot', 'Снимок содержит повторные идентификаторы.');
      map.set(row.id, row);
    }
    return map;
  };
  const all = normalize(snapshot.allTransactions), selected = normalize(snapshot.transactions);
  const expected = new Map(), outside = new Map();
  for (const [id, row] of all) {
    const day = pull.moscowDate(row.date);
    (day >= from && day <= to ? expected : outside).set(id, row);
  }
  const equalMaps = (a, b) => a.size === b.size && [...a].every(([id, row]) => b.has(id) && stableJson(row) === stableJson(b.get(id)));
  if (!equalMaps(selected, expected)) fail('invalid_snapshot', 'Операции периода не соответствуют полному снимку.');
  if (snapshot.outsideTransactions !== undefined) {
    if (!Array.isArray(snapshot.outsideTransactions) || !equalMaps(normalize(snapshot.outsideTransactions), outside))
      fail('invalid_snapshot', 'Внешняя часть периода не соответствует полному снимку.');
  }
  return { ...snapshot, observedAt: new Date(snapshot.observedAt).toISOString(), transactions: [...selected.values()],
    allTransactions: [...all.values()], outsideTransactions: [...outside.values()] };
}
// Only independently mirrored confirmed money is eligible. Journal/stock/manual
// documents remain owned by their originating workflows. Absence from a date
// window is only a discrepancy: the provider may have moved the operation farther.
const CANDIDATES_SQL = `SELECT DISTINCT f.yclients_operation_id
  FROM finance_operations f
  LEFT JOIN finance_external_operations e ON e.id=f.external_operation_id AND e.salon_id=f.salon_id
  WHERE f.salon_id=$1 AND f.op_date BETWEEN $2::date AND $3::date
    AND f.origin IN ('yclients','backfill') AND f.method IS DISTINCT FROM 'bonus'
    AND f.status='confirmed' AND f.yclients_operation_id IS NOT NULL
    AND f.manual_document_id IS NULL AND f.step_op_id IS NULL AND f.journal_operation_id IS NULL
    AND f.outbox_id IS NULL AND f.stock_document_id IS NULL
    AND f.updated_at <= $4::timestamptz AND (e.id IS NULL OR e.observed_at <= $4::timestamptz)`;
const progress = async (callback, r) => {
  if (callback) await callback({ source: r.sourceCount, selected: r.selectedCount, existing: r.existingCount,
    missing: r.missingCount, unverifiedMissing: r.unverifiedMissingCount, ingested: r.ingested, cancelled: r.cancelled, stale: r.stale,
    skipped: r.skipped.non_money_account + r.skipped.zero_amount });
};
async function reconcileSalon(salon, { from, to, apply = false, localize = false, snapshot = null, cancelledSnapshot, onProgress, goodsSnapshot, catalogSnapshot } = {}) {
  validatePeriod(from, to);
  if (!validId(salon?.id)) fail('invalid_salon', 'Некорректный салон финансовой сверки.');
  if (typeof apply !== 'boolean' || onProgress != null && typeof onProgress !== 'function') fail('invalid_options', 'Некорректные параметры финансовой сверки.');
  const snap = validateSnapshot(snapshot === null ? await pull.fetchRange(salon, { from, to, onProgress }) : snapshot, from, to);
  const cancelledRaw = cancelledSnapshot ?? (snapshot === null ? await pull.fetchRange(salon, { from, to, onProgress, deleted: true }) : null);
  const cancelledSnap = cancelledRaw === null ? null : validateSnapshot(cancelledRaw, from, to);
  const activeSourceIds = new Set(snap.allTransactions.map(row => row.id));
  if (cancelledSnap?.allTransactions.some(row => activeSourceIds.has(row.id)))
    fail('conflicting_snapshots', 'Операция присутствует и в активном, и в отменённом снимке. Повторите выгрузку.');
  const existing = await db.any(CANDIDATES_SQL, [Number(salon.id), from, to, snap.observedAt]);
  if (!Array.isArray(existing) || existing.some(row => !validId(row.yclients_operation_id))) fail('invalid_candidates', 'Некорректные локальные операции сверки.');
  const existingIds = new Set(existing.map(row => Number(row.yclients_operation_id)));
  const sourceIds = new Set([...activeSourceIds, ...(cancelledSnap?.allTransactions || []).map(row => row.id)]);
  const moved = snap.outsideTransactions.filter(row => existingIds.has(row.id));
  const selected = [...snap.transactions, ...moved];
  const cancelledSelected = cancelledSnap ? [...cancelledSnap.transactions,
    ...cancelledSnap.outsideTransactions.filter(row => existingIds.has(row.id))] : [];
  const missing = [...existingIds].filter(id => !sourceIds.has(id));
  if (localize && (!cancelledSnap || moved.length || cancelledSelected.length !== cancelledSnap.transactions.length || missing.length))
    fail('history_discrepancy', 'Проверьте отсутствующие и перенесённые операции перед миграцией.');
  const result = { ...(localize ? { localized: 0, linked: 0 } : {}), from, to, observedAt: snap.observedAt, complete: true, apply,
    sourceCount: snap.transactions.length, allSourceCount: snap.allTransactions.length, outsideCount: snap.outsideTransactions.length,
    selectedCount: selected.length, movedCount: moved.length, existingCount: existingIds.size, missingCount: missing.length, unverifiedMissingCount: missing.length,
    sourceCancelledCount: cancelledSnap?.transactions.length || 0, selectedCancelledCount: cancelledSelected.length,
    ingested: 0, inserted: 0, updated: 0, cancelled: 0, stale: 0,
    skipped: { non_money_account: 0, zero_amount: 0 }, goods: null };
  // Validate every candidate before even hydrating goods. Invalid input must
  // not be reported as a successfully applied financial snapshot.
  const actionable = [], cancelledActionable = [];
  for (const [inputRows, destination, snapshotAt] of [[selected,actionable,snap.observedAt],
    [cancelledSelected,cancelledActionable,cancelledSnap?.observedAt]]) for (const row of inputRows) {
    const normalized = external.normalize(row);
    if (normalized?.payload) destination.push(row);
    else if (normalized?.reason === 'non_money_account') {
      // This input was classified as non-money above. Its ingest branch is a
      // locked read-only ownership/freshness check, including in dry-run: a
      // previous monetary ID must not silently disappear behind a skip.
      let outcome;
      try { outcome = await external.ingestTransaction(salon, row, { source: 'reconcile', observedAt: snapshotAt }); }
      catch (_) { fail('non_money_check_failed', 'Не удалось проверить прежнюю денежную операцию.', result); }
      if (outcome?.action === 'skipped' && outcome.reason === 'non_money_account') result.skipped.non_money_account++;
      else if (outcome?.action === 'stale') result.stale++;
      else fail('money_type_conflict', 'Прежняя денежная операция изменила тип. Требуется проверка.', result);
    } else if (normalized?.reason === 'zero_amount') result.skipped.zero_amount++;
    else fail('invalid_operation', 'Снимок содержит неподдерживаемую финансовую операцию.', result);
  }
  try {
    result.goods = await require('./finance-goods-sync').hydrate(salon, selected, { apply, goodsSnapshot, catalogSnapshot });
  } catch (e) { fail('goods_hydration_failed', 'Не удалось подтвердить товарные операции для сверки.', result); }
  if (!apply) { await progress(onProgress, result); return result; }
  for (const row of actionable) {
    let outcome;
    try { outcome = await external.ingestTransaction(salon, row, { source: 'reconcile', observedAt: snap.observedAt, ...(localize ? { localize: true } : {}) }); }
    catch (e) { fail('ingest_failed', 'Не удалось применить финансовый снимок.', result); }
    if (localize && outcome?.localized != null) result[outcome.localized ? 'localized' : 'linked']++;
    if (outcome?.action === 'inserted' || outcome?.action === 'updated') {
      result.ingested++; result[outcome.action]++;
    } else if (outcome?.action === 'stale') result.stale++;
    else if (outcome?.action === 'skipped' && ['non_money_account', 'zero_amount'].includes(outcome.reason)) result.skipped[outcome.reason]++;
    else fail('ingest_incomplete', 'Финансовый снимок применён не полностью.', result);
    await progress(onProgress, result);
  }
  for (const row of cancelledActionable) {
    let outcome;
    try { outcome = await external.ingestCancelledTransaction(salon, row, { source: 'reconcile', observedAt: cancelledSnap.observedAt, ...(localize ? { localize: true } : {}) }); }
    catch (_) { fail('cancelled_ingest_failed', 'Не удалось импортировать историю отменённых операций.', result); }
    if (localize && outcome?.localized != null) result[outcome.localized ? 'localized' : 'linked']++;
    if (outcome?.action === 'cancelled') result.cancelled++;
    else if (outcome?.action === 'stale') result.stale++;
    else if (outcome?.action === 'skipped' && outcome.reason === 'non_money_account') result.skipped.non_money_account++;
    else fail('cancelled_ingest_incomplete', 'История отменённых финансовых операций применена не полностью.', result);
    await progress(onProgress, result);
  }
  // An explicit deleted snapshot or DELETE webhook proves cancellation. A complete
  // date-window snapshot cannot rule out a move to a distant date.
  // Keep missing operations intact and surface the discrepancy in counters.
  return result;
}
async function reconcileRecentAllSalons(days = 7) {
  if (!Number.isInteger(days) || days < 1 || days > 366) fail('invalid_period', 'Некорректная длительность сверки.');
  const to = pull.moscowDate(new Date());
  const start = new Date(`${to}T00:00:00Z`); start.setUTCDate(start.getUTCDate() - (days - 1));
  const from = start.toISOString().slice(0, 10);
  const salons = await db.any(`SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL
    AND yclients_partner_token IS NOT NULL AND yclients_user_token IS NOT NULL ORDER BY id`);
  const totals = { from, to, salons: 0, errors: 0, sourceCount: 0, sourceCancelledCount: 0, selectedCount: 0, selectedCancelledCount: 0, missingCount: 0, unverifiedMissingCount: 0, ingested: 0, cancelled: 0, stale: 0, skipped: 0, errorCodes: {} };
  for (const salon of salons) {
    try {
      const r = await reconcileSalon(salon, { from, to, apply: true });
      totals.salons++;
      for (const key of ['sourceCount', 'sourceCancelledCount', 'selectedCount', 'selectedCancelledCount', 'missingCount', 'unverifiedMissingCount', 'ingested', 'cancelled', 'stale']) totals[key] += r[key];
      totals.skipped += r.skipped.non_money_account + r.skipped.zero_amount;
    } catch (e) {
      totals.errors++;
      const code = safeErrorCode(e); totals.errorCodes[code] = (Object.hasOwn(totals.errorCodes, code) ? totals.errorCodes[code] : 0) + 1;
    }
  }
  return totals;
}
module.exports = { reconcileSalon, reconcileRecentAllSalons, validateSnapshot, FinanceReconcileError, CANDIDATES_SQL };
