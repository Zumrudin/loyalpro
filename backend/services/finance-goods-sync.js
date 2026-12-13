'use strict';
// Resolve the exact sold transaction (including certificates/abonements).
// Never replay record/loyalty events or infer a product from the visit services.
const { db } = require('../db');
const { ycGet } = require('./yclients');
const { parseTransaction } = require('./economics/goods-events');
const { parseCatalogGood } = require('./economics/sync');
const store = require('./economics/store');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const validId = value => /^[1-9]\d{0,14}$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value));
const fail = code => { throw Object.assign(new Error('Не удалось подтвердить товарную детализацию финансовых операций.'), { code }); };
async function readDetail(salon, id) {
  for (let attempt = 0; ; attempt++) {
    try { return await ycGet(salon, `/storage_operations/goods_transactions/${salon.yclients_company_id}/${id}`); }
    catch (e) {
      const status = Number(e.status ?? e.response?.status);
      if (attempt >= 3 || !(status === 429 || status >= 500 && status < 600)) fail('goods_detail_unavailable');
      await sleep(1000 * 2 ** attempt);
    }
  }
}
async function hydrate(salon, transactions, { apply = false, goodsSnapshot, catalogSnapshot } = {}) {
  if (!validId(salon?.id) || !Array.isArray(transactions)) fail('invalid_goods_context');
  if (goodsSnapshot !== undefined && !Array.isArray(goodsSnapshot) || catalogSnapshot !== undefined && !Array.isArray(catalogSnapshot)) fail('invalid_goods_snapshot');
  const refs = new Set();
  for (const t of transactions) if (t.sold_item_type === 'goods_transaction') {
    if (!validId(t.sold_item_id)) fail('invalid_goods_reference');
    refs.add(Number(t.sold_item_id));
  }
  const result = { requested: refs.size, resolved: 0, upserted: 0, catalogCreated: 0, missing: 0 };
  if (!refs.size) return result;
  const supplied = new Map();
  for (const raw of goodsSnapshot || []) if (refs.has(Number(raw?.id))) {
    if (supplied.has(Number(raw.id))) fail('duplicate_goods_snapshot');
    supplied.set(Number(raw.id), raw);
  }
  const catalogs = new Map((catalogSnapshot || []).map(g => [Number(g?.good_id ?? g?.id), g]));
  const stored = await db.any(`SELECT yclients_txn_id,good_id,good_title,deleted_at FROM goods_transactions
    WHERE salon_id=$1 AND yclients_txn_id=ANY($2::bigint[])`, [salon.id, [...refs]]);
  const known = new Map(stored.map(r => [Number(r.yclients_txn_id), r]));
  // Resolve and validate all details first, so a failed provider call cannot
  // trigger financial cancellation after only part of the details was loaded.
  const rows = [];
  for (const ref of refs) {
    const cached = known.get(ref);
    if (!supplied.has(ref) && cached && !cached.deleted_at && cached.good_id && cached.good_title) { result.resolved++; continue; }
    const raw = supplied.get(ref) || await readDetail(salon, ref);
    if (!supplied.has(ref)) await sleep(400);
    const row = parseTransaction(raw);
    if (!row || row.yclients_txn_id !== ref || !row.good_id || !row.good_title) fail('invalid_goods_detail');
    rows.push(row); result.resolved++;
  }
  if (!apply) return result;
  for (const row of rows) {
    const catalog = await db.oneOrNone('SELECT id FROM yclients_goods_catalog WHERE salon_id=$1 AND yclients_good_id=$2', [salon.id, row.good_id]);
    const rawGood = catalogs.get(row.good_id);
    if (rawGood || !catalog) {
      const parsed = rawGood ? parseCatalogGood(rawGood) : { good_id: row.good_id, title: row.good_title, stock: [] };
      if (!parsed || parsed.good_id !== row.good_id) fail('invalid_catalog_detail');
      await store.upsertCatalogGood(salon.id, parsed);
      if (!catalog) result.catalogCreated++;
    }
    await store.upsertGoodsTransaction(salon.id, row, { status: 'update', source: 'reconcile' });
    result.upserted++;
  }
  // A newer deletion wins over an older snapshot. Fail closed rather than
  // report successful detail repair when the source data disagree.
  const after = await db.any(`SELECT yclients_txn_id,good_id,good_title,deleted_at FROM goods_transactions
    WHERE salon_id=$1 AND yclients_txn_id=ANY($2::bigint[])`, [salon.id, [...refs]]);
  const good = new Set(after.filter(r => !r.deleted_at && r.good_id && r.good_title).map(r => Number(r.yclients_txn_id)));
  if ([...refs].some(ref => !good.has(ref))) fail('goods_detail_conflict');
  return result;
}
module.exports = { hydrate };
