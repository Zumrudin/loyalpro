'use strict';
const m = require('./model');
const store = require('./store');

/** Ingest the canonical economics row under lock. A slow retry cannot resurrect an
 * older quantity, warehouse or tombstone after a newer webhook has committed. */
async function ingestMirrored(salonId, incoming, opts) {
  const { transaction } = require('./documents');
  try {
    return await transaction(salonId, async (q) => {
      const { rows: [row] } = await q(`SELECT yclients_txn_id, type_id, good_id, record_id, service_id, document_id,
        storage_id, operation_unit_type, amount, cost_per_unit, cost, discount, master_id, create_date,
        deleted_at, source, (SELECT p.ingest_source FROM stock_ingest_pending p
          WHERE p.salon_id=g.salon_id AND p.yclients_txn_id=g.yclients_txn_id) AS pending_source,
        raw->'storage'->>'title' AS storage_title, raw->'client'->>'id' AS client_yc_id
        FROM goods_transactions g WHERE salon_id=$1 AND yclients_txn_id=$2 FOR UPDATE`, [salonId,incoming.yclients_txn_id]);
      if (!row) return { skipped: 'missing' };
      const result = await writeMirror(q, salonId, row, opts);
      if (!result.pending) await store.removeIngestPending(salonId, row.yclients_txn_id, q);
      return result;
    });
  } catch (error) {
    // The source is already durable. A retry only needs its tenant and transaction id.
    await store.addIngestPending(salonId, { yclients_txn_id: incoming.yclients_txn_id, good_id: incoming.good_id, ingestSource: opts.source });
    throw error;
  }
}
async function writeMirror(q, salonId, row, opts) {
  const kind = m.kindByYcType(row.type_id);
  const previous = (await q(`SELECT m.record_id,m.service_yc_id,m.good_row_id FROM stock_movements m
    JOIN stock_documents d ON d.id=m.document_id AND d.salon_id=m.salon_id
    WHERE m.salon_id=$1 AND m.yclients_txn_id=$2 AND d.kind='consumable' AND d.origin='yclients'`,
    [salonId,row.yclients_txn_id])).rows[0];
  const needsGood = !row.deleted_at || (kind === 'consumable' && row.good_id && row.record_id);
  const good = needsGood && kind ? await store.goodByYcId(salonId, row.good_id, q) : null;
  const keys = [previous];
  if (kind === 'consumable' && good)
    keys.push({ record_id:row.record_id, service_yc_id:row.service_id, good_row_id:good.id });
  const matches = keys.filter(key => Number(key?.record_id) > 0 && Number(key?.good_row_id) > 0);
  const records = [...new Set(matches.map(key => Number(key.record_id)))].sort((a,b) => a-b);
  const aliases = [];
  for (const id of records) aliases.push(await store.lockConsumableMirror(q,salonId,id));
  for (const key of matches) {
    await q(`INSERT INTO stock_consumable_mirror_keys(salon_id,record_id,service_yc_id,good_row_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [salonId,key.record_id,key.service_yc_id || 0,key.good_row_id]);
  }
  const reconcile = async () => {
    for (const ids of aliases) await q('SELECT stock_reconcile_visit_materials($1,$2::bigint[])', [salonId,ids]);
  };
  if (row.deleted_at) {
    await store.markMovementDeleted(salonId, row.yclients_txn_id, row.deleted_at, q);
    await reconcile();
    if (!needsGood || good) return { deleted: true };
  }
  if (!kind) {
    if (previous) {
      await store.markMovementDeleted(salonId, row.yclients_txn_id, new Date(), q);
      await reconcile();
    }
    return { skipped: 'type' };
  }
  if (!good) {
    await store.addIngestPending(salonId, { yclients_txn_id: row.yclients_txn_id, good_id: row.good_id, ingestSource: opts.source }, q);
    return { pending: true };
  }
  const storage = await store.ensureStorage(salonId, row.storage_id, row.storage_title, q);
  const ycClientId = Number(row.client_yc_id) > 0 ? Number(row.client_yc_id) : null;
  const clientId = ycClientId ? await store.clientIdByYc(salonId, ycClientId, q) : null;
  const { qtyBase, unitUnknown } = m.toBaseInfo({ kind, qty: row.amount, unitType: row.operation_unit_type, unitEquals: good.unit_equals, costPerUnit: row.cost_per_unit, cost: row.cost });
  const doc = await store.upsertMirrorDocument(salonId, { kind, ycDocumentId: row.document_id, storageId: storage.id, docDate: row.create_date, recordId: row.record_id, masterStaffYcId: row.master_id, clientId, ycClientId, comment: null }, q);
  await store.upsertMovement(salonId, { documentId: doc.id, goodRowId: good.id, storageId: storage.id, qty: row.amount, unitType: row.operation_unit_type, qtyBase, costPerUnit: row.cost_per_unit, discount: row.discount, cost: row.cost, recordId: row.record_id, serviceYcId: row.service_id, masterStaffYcId: row.master_id, ycTxnId: row.yclients_txn_id, source: row.pending_source || (opts.source === 'backfill' ? 'backfill' : row.source || opts.source), occurredAt: row.create_date, comment: unitUnknown ? 'unit_unknown' : null }, q);
  await reconcile();
  return { ingested: true };
}

/** Наш документ → движения (внутри транзакции вызывающего: q — client.query). */
async function postDocument(q, salonId, doc, lines) {
  for (const l of lines) {
    const rows = doc.kind === 'move'
      ? [{ storageId: doc.storageId, qtyBase: -Math.abs(l.qtyBase) }, { storageId: doc.toStorageId, qtyBase: Math.abs(l.qtyBase) }]
      : [{ storageId: doc.storageId, qtyBase: l.qtyBase }];
    for (const r of rows) {
      await store.insertMovement(q, salonId, { documentId: doc.id, goodRowId: l.goodRowId, storageId: r.storageId, qty: l.qty, unitType: l.unitType, qtyBase: r.qtyBase, costPerUnit: l.costPerUnit, discount: l.discount, cost: l.cost, recordId: doc.recordId || null, serviceYcId: l.serviceYcId || null, masterStaffYcId: l.masterStaffYcId ?? doc.masterStaffYcId ?? null, source: doc.source || 'loyalpro', occurredAt: doc.docDate, comment: l.comment || null });
    }
  }
}

function openingFromCatalog(goodRow) {
  const eq = Number(goodRow.unit_equals);
  return (Array.isArray(goodRow.stock) ? goodRow.stock : []).filter(s => s && s.storage_id).map(s => {
    const amount = Number(s.amount) || 0; const known = eq > 0;
    return { storageYcId: Number(s.storage_id), qtyBase: known ? amount * eq : amount, ycQtyBase: known ? amount * eq : amount, unitUnknown: !known };
  });
}
module.exports = { ingestMirrored, postDocument, openingFromCatalog };

async function drainIngestPending(salonId) {
  const rows = await store.pendingMirrorRows(salonId); let drained=0, failed=0;
  for (const row of rows) {
    try {
      const result=await ingestMirrored(salonId,row,{status:row.deleted_at?'delete':'update',source:row.source||'backfill',deletedAt:row.deleted_at});
      if (!result.pending) drained++;
    } catch (_) { failed++; }
  }
  return {drained,failed,pending:await store.pendingCount(salonId)};
}
module.exports.drainIngestPending=drainIngestPending;
