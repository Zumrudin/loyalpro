'use strict';
// The only entry point for a fresh external money snapshot. No external calls,
// no journal replay, no cashback/card/bonus effects; all three mirrors commit
// together or remain unchanged. Callers capture observedAt BEFORE API fetch.
const { withTransaction } = require('../db');
const finance = require('./finance-ops');
const revenue = require('./revenue');

const id = v => /^\d{1,15}$/.test(String(v ?? '')) && Number(v) > 0 ? Number(v) : null;
const date = v => {
  if (!(v instanceof Date) && typeof v !== 'string') return null;
  const t = new Date(v); return Number.isFinite(t.getTime()) ? t.toISOString() : null;
};
const text = (v, max) => typeof v === 'string' ? v.slice(0, max) : null;
const entity = (v, titleLength = 128) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = { id: id(v.id) };
  if (typeof v.title === 'string') out.title = text(v.title, titleLength);
  return out;
};
function normalize(t) {
  if (!t || !id(t.id)) return { reason: 'invalid_id' };
  // account-less loyalty entries are never imported into the money ledger.
  if (!id(t.account?.id)) return { reason: 'non_money_account' };
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(String(t.amount ?? ''))) return { reason: 'invalid_amount' };
  const amount = Number(t.amount);
  if (!Number.isFinite(amount) || Math.abs(amount) >= 1e10) return { reason: 'invalid_amount' };
  const occurredAt = date(t.date);
  if (!occurredAt) return { reason: 'invalid_date' };
  const account = entity(t.account);
  if (typeof t.account.is_cash === 'boolean') account.is_cash = t.account.is_cash;
  if (typeof t.account.type_slug === 'string') account.type_slug = text(t.account.type_slug, 32);
  if (['bonus', 'loyalty', 'loyalty_card'].includes(account.type_slug)) return { reason: 'non_money_account' };
  const payload = { id: id(t.id), date: occurredAt, amount, account, expense: entity(t.expense),
    client: id(t.client?.id) ? { id: id(t.client.id) } : null,
    record_id: id(t.record_id) || id(t.record?.id),
    sold_item_type: text(t.sold_item_type, 32), sold_item_id: id(t.sold_item_id),
    sold_item_title: text(t.sold_item_title, 500),
    master: entity(t.master) || (id(t.master_id) ? { id: id(t.master_id) } : null),
    supplier: entity(t.supplier), comment: text(t.comment, 2000), last_change_date: date(t.last_change_date) };
  return { payload };
}

function stale(existing, incoming) {
  if (!existing) return false;
  // A local history document owns this external ID, even after local cancellation.
  if (existing.localized_at) return true;
  if (new Date(incoming.observedAt) < new Date(existing.observed_at)) return true;
  if (existing.source_updated_at && incoming.sourceUpdatedAt && new Date(incoming.sourceUpdatedAt) < new Date(existing.source_updated_at)) return true;
  // A tombstone is not undone by an equally old/in-flight response. A newer
  // source change may prove restoration; a later completed snapshot may too.
  if (existing.status === 'cancelled' && incoming.status === 'active' && new Date(incoming.observedAt) <= new Date(existing.observed_at)) return true;
  return false;
}
async function apply(salon, payload, opts, status, fullCancellation = false) {
  const salonId = id(salon?.id), observedAt = date(opts.observedAt || new Date());
  if (!salonId || !observedAt) throw new Error('invalid_external_context');
  const source = /^[a-z_]{1,32}$/.test(opts.source || 'reconcile') ? (opts.source || 'reconcile') : 'reconcile';
  const sourceUpdatedAt = date(opts.sourceUpdatedAt || payload.last_change_date);
  try {
    return await withTransaction(async client => {
      const q = client.query.bind(client);
      // Serializes external operations within a salon, including competing
      // attempts to claim one journal payment under different external IDs.
      await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`finance-external:${salonId}`]);
      const existing = (await q(`SELECT * FROM finance_external_operations WHERE salon_id=$1 AND yclients_operation_id=$2 FOR UPDATE`, [salonId, payload.id])).rows[0];
      if (stale(existing, { observedAt, sourceUpdatedAt, status })) return { action: 'stale', externalId: Number(existing.id) };
      if (status === 'cancelled' && opts.requireObservedBefore) {
        const before = date(opts.requireObservedBefore);
        if (!before) throw new Error('invalid_snapshot_guard');
        const current = (await q(`SELECT * FROM finance_operations WHERE salon_id=$1 AND yclients_operation_id=$2
          AND status<>'cancelled' ORDER BY id FOR UPDATE`, [salonId,payload.id])).rows;
        if (!current.length) return { action: 'skipped', reason: 'no_active_operation' };
        if (current.some(r => r.status !== 'confirmed' || !['yclients','backfill'].includes(r.origin)
          || r.method === 'bonus' || r.manual_document_id != null || r.step_op_id != null || r.journal_operation_id != null
          || r.outbox_id != null || r.stock_document_id != null || new Date(r.updated_at) > new Date(before))) {
          return { action: 'stale', reason: 'changed_after_snapshot' };
        }
      }
      // Preserve the last full snapshot when cancellation arrives with ID only.
      const storedPayload = status === 'cancelled' && !fullCancellation ? (existing?.payload || payload) : { ...payload };
      if (storedPayload.sold_item_type === 'goods_transaction' && storedPayload.sold_item_id && !storedPayload.sold_item_title) {
        const previous = existing?.payload;
        if (previous?.sold_item_type === 'goods_transaction' && Number(previous.sold_item_id) === Number(storedPayload.sold_item_id))
          storedPayload.sold_item_title = text(previous.sold_item_title,500);
        if (!storedPayload.sold_item_title) {
          const good = (await q(`SELECT good_title FROM goods_transactions WHERE salon_id=$1 AND yclients_txn_id=$2`,
            [salonId,storedPayload.sold_item_id])).rows[0];
          storedPayload.sold_item_title = text(good?.good_title,500);
        }
      }
      if (!opts.localize && storedPayload.date && new Date(storedPayload.date).getUTCFullYear() < 2020) {
        storedPayload.effective_date = existing?.payload?.effective_date || observedAt;
      }
      const external = (await q(`INSERT INTO finance_external_operations
        (salon_id,yclients_operation_id,source_updated_at,observed_at,status,payload,source)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)
        ON CONFLICT(salon_id,yclients_operation_id) DO UPDATE SET
          source_updated_at=COALESCE(EXCLUDED.source_updated_at,finance_external_operations.source_updated_at),
          observed_at=EXCLUDED.observed_at,status=EXCLUDED.status,payload=EXCLUDED.payload,source=EXCLUDED.source RETURNING *`,
      [salonId,payload.id,sourceUpdatedAt,observedAt,status,JSON.stringify(storedPayload),source])).rows[0];
      let clientId = null;
      if (storedPayload.client?.id) clientId = (await q(`SELECT id FROM clients WHERE salon_id=$1 AND yclients_client_id=$2 ORDER BY id LIMIT 1`, [salonId, storedPayload.client.id])).rows[0]?.id || null;
      // Epoch placeholder operations have no trustworthy operation time. Use
      // first observation consistently, never shift them on each resync.
      const occurredAt = storedPayload.effective_date || storedPayload.date || observedAt;
      const rev = await revenue.reconcileExternalRevenue(q, salonId, storedPayload, { source, clientId, occurredAt, cancelled: status === 'cancelled' });
      const result = await finance.reconcileExternalOperation(q, { external, payload: storedPayload, revenue: rev, clientId, occurredAt, fullCancellation });
      if (result.action === 'ambiguous') throw Object.assign(new Error('external_match_ambiguous'), { financeResult: result });
      if (opts.localize && result.operationId) {
        const locked = await q(`UPDATE finance_external_operations x SET localized_at=NOW()
          FROM finance_operations f WHERE x.salon_id=$1 AND x.id=$2
          AND f.salon_id=x.salon_id AND f.external_operation_id=x.id AND f.id=$3
          AND f.origin IN ('yclients','backfill') AND f.step_op_id IS NULL
          AND f.stock_document_id IS NULL AND f.loyalty_txn_id IS NULL
          AND f.outbox_id IS NULL AND f.journal_operation_id IS NULL
          AND f.transfer_id IS NULL AND f.manual_document_id IS NULL`,
        [salonId,external.id,result.operationId]);
        result.localized = locked.rowCount === 1;
      }
      return { ...result, externalId: Number(external.id) };
    });
  } catch (e) {
    if (e.financeResult) return e.financeResult;
    throw e;
  }
}
async function ingestTransaction(salon, transaction, opts = {}) {
  const parsed = normalize(transaction);
  if (!parsed.payload) {
    if (parsed.reason === 'non_money_account') {
      const salonId = id(salon?.id), observedAt = date(opts.observedAt || new Date());
      if (!salonId || !observedAt) throw new Error('invalid_external_context');
      // A previously monetary ID cannot silently disappear behind the normal
      // bonus/non-money skip. Report the transition for review; do not mutate
      // either ledger, journal ownership, revenue, or any bonus balance.
      return withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`finance-external:${salonId}`]);
        const existing = (await client.query(`SELECT * FROM finance_external_operations
          WHERE salon_id=$1 AND yclients_operation_id=$2 FOR UPDATE`, [salonId,id(transaction.id)])).rows[0];
        if (existing?.localized_at || existing?.status === 'active') {
          if (stale(existing, { observedAt, sourceUpdatedAt: date(opts.sourceUpdatedAt || transaction.last_change_date), status: 'active' }))
            return { action: 'stale', externalId: Number(existing.id) };
          return { action: 'ambiguous', reason: 'money_became_non_money', externalId: Number(existing.id) };
        }
        return { action: 'skipped', reason: parsed.reason };
      });
    }
    return { action: 'skipped', reason: parsed.reason };
  }
  return apply(salon, parsed.payload, opts, 'active');
}
async function cancel(salon, operationId, opts = {}) {
  const operation = id(operationId);
  if (!operation) return { action: 'skipped', reason: 'invalid_id' };
  return apply(salon, { id: operation }, opts, 'cancelled');
}
async function ingestCancelledTransaction(salon, transaction, opts = {}) {
  const parsed = normalize(transaction);
  // The non-money branch only inspects canonical ownership; it never writes.
  if (!parsed.payload) return parsed.reason === 'non_money_account'
    ? ingestTransaction(salon, transaction, opts) : { action: 'skipped', reason: parsed.reason };
  return apply(salon, parsed.payload, opts, 'cancelled', true);
}
module.exports = { ingestTransaction, ingestCancelledTransaction, cancel, normalize, stale };
