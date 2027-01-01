'use strict';
// SQL склада: справочники, настройки, товары. Всё с salon_id. db.one ≡ db.oneOrNone (null при отсутствии).
const { db } = require('../../db');

// ── Склады ──
const STORAGE_COLS = 'id, yclients_storage_id, title, for_service, for_sale, comment, weight, is_active, synced_at';
async function listStorages(salonId, q) {
  const sql = `SELECT ${STORAGE_COLS} FROM stock_storages WHERE salon_id = $1 ORDER BY is_active DESC, weight NULLS LAST, title`;
  return q ? (await q(sql, [salonId])).rows : db.any(sql, [salonId]);
}
const storageById = (salonId, id) => db.oneOrNone(`SELECT ${STORAGE_COLS} FROM stock_storages WHERE salon_id = $1 AND id = $2`, [salonId, id]);
async function upsertStorage(salonId, s) {
  return db.oneOrNone(`
    INSERT INTO stock_storages (salon_id, yclients_storage_id, title, for_service, for_sale, comment, weight, is_active, synced_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW())
    ON CONFLICT (salon_id, yclients_storage_id) WHERE yclients_storage_id IS NOT NULL DO UPDATE SET
      title = EXCLUDED.title, for_service = EXCLUDED.for_service, for_sale = EXCLUDED.for_sale,
      comment = EXCLUDED.comment, weight = EXCLUDED.weight, is_active = TRUE, synced_at = NOW()
    RETURNING ${STORAGE_COLS}`, [salonId, s.ycStorageId, s.title, !!s.forService, !!s.forSale, s.comment ?? null, s.weight ?? null]);
}
const deactivateMissingStorages = (salonId, ycIds) => db.query(
  `UPDATE stock_storages SET is_active = FALSE WHERE salon_id = $1 AND yclients_storage_id IS NOT NULL AND is_active AND NOT (yclients_storage_id = ANY($2::bigint[]))`,
  [salonId, ycIds]);
const insertLocalStorage = (salonId, s) => db.oneOrNone(`
  INSERT INTO stock_storages (salon_id, yclients_storage_id, title, for_service, for_sale, comment, is_active)
  VALUES ($1, NULL, $2, $3, $4, $5, TRUE) RETURNING ${STORAGE_COLS}`, [salonId, s.title, !!s.forService, !!s.forSale, s.comment ?? null]);
const updateStorage = (salonId, id, p) => db.oneOrNone(`
  UPDATE stock_storages SET title = COALESCE($3, title), for_service = COALESCE($4, for_service),
    for_sale = COALESCE($5, for_sale), is_active = COALESCE($6, is_active)
  WHERE salon_id = $1 AND id = $2 RETURNING ${STORAGE_COLS}`, [salonId, id, p.title ?? null, p.forService ?? null, p.forSale ?? null, p.isActive ?? null]);

// ── Единицы ──
const listUnits = (salonId) => db.any('SELECT id, yclients_unit_id, title, short_title FROM stock_units WHERE salon_id = $1 ORDER BY lower(short_title)', [salonId]);
const unitById = (salonId, id) => db.oneOrNone('SELECT id, yclients_unit_id, title, short_title FROM stock_units WHERE salon_id = $1 AND id = $2', [salonId, id]);
const upsertUnit = (salonId, u) => db.oneOrNone(`
  INSERT INTO stock_units (salon_id, yclients_unit_id, title, short_title) VALUES ($1, $2, $3, $4)
  ON CONFLICT (salon_id, yclients_unit_id) WHERE yclients_unit_id IS NOT NULL DO UPDATE SET title = EXCLUDED.title, short_title = EXCLUDED.short_title
  RETURNING id, yclients_unit_id, title, short_title`, [salonId, u.ycUnitId, String(u.title).slice(0, 100), String(u.shortTitle).slice(0, 50)]);
const insertLocalUnit = (salonId, u) => db.oneOrNone(
  'INSERT INTO stock_units (salon_id, yclients_unit_id, title, short_title) VALUES ($1, NULL, $2, $3) RETURNING id, yclients_unit_id, title, short_title',
  [salonId, u.title, u.shortTitle]);
const updateUnit = (salonId, id, u) => db.oneOrNone(`
  UPDATE stock_units SET title = COALESCE($3, title), short_title = COALESCE($4, short_title)
  WHERE salon_id = $1 AND id = $2 AND yclients_unit_id IS NULL RETURNING id, yclients_unit_id, title, short_title`,
[salonId, id, u.title ?? null, u.shortTitle ?? null]);

// ── Поставщики ──
const SUP_COLS = 'id, title, inn, phone, email, contact, comment, is_active';
const listSuppliers = (salonId) => db.any(`SELECT ${SUP_COLS} FROM stock_suppliers WHERE salon_id = $1 AND is_active ORDER BY lower(title)`, [salonId]);
async function supplierById(salonId, id, q) {
  const sql = `SELECT ${SUP_COLS} FROM stock_suppliers WHERE salon_id = $1 AND id = $2`;
  return q ? (await q(sql, [salonId, id])).rows[0] || null : db.oneOrNone(sql, [salonId, id]);
}
const insertSupplier = (salonId, s) => db.oneOrNone(`
  INSERT INTO stock_suppliers (salon_id, title, inn, phone, email, contact, comment) VALUES ($1, $2, $3, $4, $5, $6, $7)
  RETURNING ${SUP_COLS}`, [salonId, s.title, s.inn ?? null, s.phone ?? null, s.email ?? null, s.contact ?? null, s.comment ?? null]);
const updateSupplier = (salonId, id, s) => db.oneOrNone(`
  UPDATE stock_suppliers SET title = COALESCE($3, title), inn = COALESCE($4, inn), phone = COALESCE($5, phone),
    email = COALESCE($6, email), contact = COALESCE($7, contact), comment = COALESCE($8, comment), updated_at = NOW()
  WHERE salon_id = $1 AND id = $2 AND is_active RETURNING ${SUP_COLS}`,
[salonId, id, s.title ?? null, s.inn ?? null, s.phone ?? null, s.email ?? null, s.contact ?? null, s.comment ?? null]);
const softDeleteSupplier = (salonId, id) => db.oneOrNone(
  'UPDATE stock_suppliers SET is_active = FALSE, updated_at = NOW() WHERE salon_id = $1 AND id = $2 AND is_active RETURNING id', [salonId, id]);

// ── Настройки ──
const SET_COLS = 'enabled, default_sale_storage_id, default_service_storage_id, categories_synced_at';
async function getSettings(salonId) {
  await db.query('INSERT INTO stock_settings (salon_id) VALUES ($1) ON CONFLICT DO NOTHING', [salonId]);
  return db.oneOrNone(`SELECT ${SET_COLS} FROM stock_settings WHERE salon_id = $1`, [salonId]);
}
async function saveSettings(salonId, p) {
  await db.query('INSERT INTO stock_settings (salon_id) VALUES ($1) ON CONFLICT DO NOTHING', [salonId]);
  return db.oneOrNone(`
    UPDATE stock_settings SET
      enabled = CASE WHEN $2::boolean IS NULL THEN enabled ELSE $2 END,
      default_sale_storage_id = CASE WHEN $3::boolean THEN $4::bigint ELSE default_sale_storage_id END,
      default_service_storage_id = CASE WHEN $5::boolean THEN $6::bigint ELSE default_service_storage_id END,
      updated_at = NOW()
    WHERE salon_id = $1 RETURNING ${SET_COLS}`,
  [salonId, p.enabled ?? null, 'defaultSaleStorageId' in p, p.defaultSaleStorageId ?? null, 'defaultServiceStorageId' in p, p.defaultServiceStorageId ?? null]);
}
const touchCategoriesSynced = (salonId) => db.query(`
  INSERT INTO stock_settings (salon_id, categories_synced_at) VALUES ($1, NOW())
  ON CONFLICT (salon_id) DO UPDATE SET categories_synced_at = NOW()`, [salonId]);

// ── Товары ──
// Вложенный SELECT берёт имена из каталога, а при отсутствии столбца —
// из единственной внешней строки NULL. Это позволяет читать старую схему
// без преобразования всего товара (включая большой stock) в JSON.
const selectGoods = from => `SELECT goods.* FROM
  (SELECT NULL::text AS receipt_title, NULL::numeric AS net_weight, NULL::numeric AS gross_weight,
    NULL::numeric AS desired_amount, NULL::timestamptz AS updated_at) AS defaults
  CROSS JOIN LATERAL (
    SELECT id, yclients_good_id, title, unit, service_unit, unit_equals, stock_active, source, local_sale_price, sale_price,
      category_path, local_category, category_title, unit_id, service_unit_id, critical_amount, desired_amount, barcode, article, comment, local_note,
      actual_cost, unit_actual_cost, loyalty_abonement_type_id, loyalty_certificate_type_id,
      receipt_title, net_weight, gross_weight,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    FROM ${from}
  ) AS goods`;
const returningGood = sql => `WITH changed AS (${sql} RETURNING *) ${selectGoods('changed')}`;
async function listGoods(salonId, { search = '', source = null, active = null } = {}, q) {
  const params = [salonId]; let where = 'salon_id = $1';
  if (search) { params.push(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`); where += ` AND (title ILIKE $${params.length} OR article ILIKE $${params.length} OR barcode ILIKE $${params.length})`; }
  if (source === 'yclients' || source === 'loyalpro') { params.push(source); where += ` AND source = $${params.length}`; }
  if (active === true || active === false) { params.push(active); where += ` AND stock_active = $${params.length}`; }
  const sql = selectGoods(`yclients_goods_catalog WHERE ${where} ORDER BY title${q ? '' : ' LIMIT 2000'}`);
  return q ? (await q(sql, params)).rows : db.any(sql, params);
}
const goodById = (salonId, id) => db.oneOrNone(selectGoods('yclients_goods_catalog WHERE salon_id = $1 AND id = $2'), [salonId, id]);
const setGoodActiveByYcId = (salonId, ycGoodId, active) => db.query(
  'UPDATE yclients_goods_catalog SET stock_active = $3, updated_at = NOW() WHERE salon_id = $1 AND yclients_good_id = $2', [salonId, ycGoodId, !!active]);
const updateCatalogPaths = (salonId, categoryId, path, parentId) => db.query(
  'UPDATE yclients_goods_catalog SET category_path = $3::jsonb, parent_category_id = $4 WHERE salon_id = $1 AND category_id = $2',
  [salonId, categoryId, JSON.stringify(path), parentId ?? null]);
const goodUnitsRows = (salonId) => db.any(
  `SELECT DISTINCT unit_id, unit, service_unit_id, service_unit FROM yclients_goods_catalog
   WHERE salon_id = $1 AND yclients_good_id IS NOT NULL AND (unit_id IS NOT NULL OR service_unit_id IS NOT NULL)`, [salonId]);
const txnUnitRows = (salonId) => db.any(
  `SELECT DISTINCT raw->'unit' AS unit FROM goods_transactions WHERE salon_id = $1 AND jsonb_typeof(raw->'unit') = 'object'`, [salonId]);
const distinctCategoryPaths = (salonId) => db.any(
  `SELECT DISTINCT category_path FROM yclients_goods_catalog WHERE salon_id = $1 AND category_path IS NOT NULL`, [salonId]);

module.exports = { listStorages, storageById, upsertStorage, deactivateMissingStorages, insertLocalStorage, updateStorage,
  listUnits, unitById, upsertUnit, insertLocalUnit, updateUnit,
  listSuppliers, insertSupplier, updateSupplier, softDeleteSupplier,
  getSettings, saveSettings, touchCategoriesSynced,
  listGoods, goodById, returningGood, setGoodActiveByYcId, updateCatalogPaths, goodUnitsRows, txnUnitRows, distinctCategoryPaths };

// ── Остатки: одно правило для загрузчика и живого EXPLAIN ──
// Правило счёта (§6.3 спеки, уточнено ревью задачи 4): локальные движения (loyalpro, inventory) считаются ВСЕГДА —
// их нет в показании YClients по построению; зеркальные (webhook, reconcile) — только впервые увиденные ПОСЛЕ снимка
// (recorded_at > taken_at); backfill и opening при наличии снимка не считаются. Та же логика — model.balanceCountsRow.
// Предикат «движение входит в остаток» — ОДНО на остатки и оборотку (алиасы: mv — движение, op — снимок пары).
const COUNTED_SQL = `(op.taken_at IS NULL OR mv.source IN ('loyalpro','inventory')
         OR (mv.recorded_at > op.taken_at AND mv.source IN ('webhook','reconcile')))`;
const BALANCES_SQL = `WITH op AS (SELECT good_row_id, storage_id, qty_base, taken_at FROM stock_openings WHERE salon_id = $1),
mv AS (
  SELECT mv.good_row_id, mv.storage_id, SUM(mv.qty_base) AS moved
  FROM stock_movements mv
  JOIN stock_documents d ON d.id = mv.document_id AND d.salon_id = mv.salon_id AND d.status = 'posted'
  LEFT JOIN op ON op.good_row_id = mv.good_row_id AND op.storage_id = mv.storage_id
  WHERE mv.salon_id = $1 AND mv.deleted_at IS NULL
    AND ${COUNTED_SQL}
  GROUP BY mv.good_row_id, mv.storage_id)
SELECT g.id AS good_row_id, s.id AS storage_id, COALESCE(op.qty_base,0) + COALESCE(mv.moved,0) AS qty_base, op.taken_at
FROM yclients_goods_catalog g
CROSS JOIN stock_storages s
LEFT JOIN op ON op.good_row_id = g.id AND op.storage_id = s.id
LEFT JOIN mv ON mv.good_row_id = g.id AND mv.storage_id = s.id
WHERE g.salon_id = $1 AND s.salon_id = $1 AND s.is_active AND (op.good_row_id IS NOT NULL OR mv.good_row_id IS NOT NULL)`;

const balanceCache = new Map();
const invalidateBalances = salonId => balanceCache.delete(String(salonId));
async function balances(salonId, { goodRowIds, storageId } = {}, q) {
  const key = String(salonId);
  let cached = q ? { rows: (await q(BALANCES_SQL, [salonId])).rows, expires: Infinity } : balanceCache.get(key);
  if (!cached || cached.expires <= Date.now()) {
    cached = { rows: await db.any(BALANCES_SQL, [salonId]), expires: Date.now() + 30000 };
    balanceCache.set(key, cached);
  }
  const ids = goodRowIds ? new Set(goodRowIds.map(String)) : null;
  return cached.rows.filter(r => (!ids || ids.has(String(r.good_row_id))) && (storageId == null || String(r.storage_id) === String(storageId)));
}
const oneStockRow = async (q, sql, args) => q ? (await q(sql, args)).rows[0] || null : db.oneOrNone(sql, args);
const goodByYcId = (salonId, ycGoodId, q) => oneStockRow(q,
  'SELECT id, unit_equals FROM yclients_goods_catalog WHERE salon_id = $1 AND yclients_good_id = $2', [salonId, ycGoodId]);
const ensureStorage = (salonId, ycStorageId, title, q) => oneStockRow(q,`
  INSERT INTO stock_storages (salon_id, yclients_storage_id, title)
  VALUES ($1, $2, COALESCE($3, $4))
  ON CONFLICT (salon_id, yclients_storage_id) WHERE yclients_storage_id IS NOT NULL
  DO UPDATE SET title = COALESCE($3, stock_storages.title)
  RETURNING id`, [salonId, ycStorageId, title || null, `Склад ${ycStorageId}`]);
const clientIdByYc = async (salonId, ycClientId, q) => {
  const row = await oneStockRow(q,'SELECT id FROM clients WHERE salon_id = $1 AND yclients_client_id = $2', [salonId, ycClientId]);
  return row ? row.id : null;
};
async function addIngestPending(salonId, row, q = db.query) {
  const { client, ...raw } = row.raw || {}; // client.* никогда не сохраняем
  await q(`INSERT INTO stock_ingest_pending (salon_id, yclients_txn_id, good_id, raw, ingest_source)
    VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT DO NOTHING`,
  [salonId, row.yclients_txn_id, row.good_id, JSON.stringify(raw), row.ingestSource || null]);
}
async function markMovementDeleted(salonId, ycTxnId, at, q = db.query) {
  await q('UPDATE stock_movements SET deleted_at = $3 WHERE salon_id = $1 AND yclients_txn_id = $2', [salonId, ycTxnId, at]);
  invalidateBalances(salonId);
}
async function upsertMirrorDocument(salonId, d, q) {
  return oneStockRow(q,`INSERT INTO stock_documents
    (salon_id, kind, origin, status, yclients_document_id, storage_id, doc_date, record_id, master_staff_yc_id, client_id, yclients_client_id, comment, posted_at)
    VALUES ($1, $2, 'yclients', 'posted', $3, $4,
      COALESCE($5::timestamptz, (SELECT doc_date FROM stock_documents WHERE salon_id = $1 AND yclients_document_id = $3)),
      $6, $7, $8, $9, $10, NOW())
    ON CONFLICT (salon_id, yclients_document_id) WHERE yclients_document_id IS NOT NULL DO UPDATE SET
      kind = EXCLUDED.kind, storage_id = EXCLUDED.storage_id,
      doc_date = COALESCE(EXCLUDED.doc_date, stock_documents.doc_date),
      record_id = COALESCE(EXCLUDED.record_id, stock_documents.record_id),
      master_staff_yc_id = COALESCE(EXCLUDED.master_staff_yc_id, stock_documents.master_staff_yc_id),
      client_id = COALESCE(EXCLUDED.client_id, stock_documents.client_id),
      yclients_client_id = COALESCE(EXCLUDED.yclients_client_id, stock_documents.yclients_client_id),
      comment = COALESCE(EXCLUDED.comment, stock_documents.comment), updated_at = NOW()
    RETURNING id`, [salonId, d.kind, d.ycDocumentId ?? null, d.storageId, d.docDate, d.recordId ?? null,
    d.masterStaffYcId ?? null, d.clientId ?? null, d.ycClientId ?? null, d.comment ?? null]);
}

const MOVEMENT_COLS = ['document_id', 'good_row_id', 'storage_id', 'qty', 'unit_type', 'qty_base',
  'cost_per_unit', 'discount', 'cost', 'record_id', 'service_yc_id', 'master_staff_yc_id',
  'yclients_txn_id', 'source', 'occurred_at', 'comment', 'consumable_auto'];
const movementValues = r => [r.documentId, r.goodRowId, r.storageId, r.qty, r.unitType, r.qtyBase,
  r.costPerUnit ?? null, r.discount ?? null, r.cost ?? null, r.recordId ?? null,
  r.serviceYcId ?? null, r.masterStaffYcId ?? null, r.ycTxnId ?? null, r.source, r.occurredAt, r.comment ?? null, r.consumableAuto === true];
const MOVEMENT_INSERT = `INSERT INTO stock_movements (salon_id, ${MOVEMENT_COLS.join(', ')})
  VALUES ($1, ${MOVEMENT_COLS.map((_, i) => `$${i + 2}`).join(', ')})`;
async function upsertMovement(salonId, row, q) {
  const result = await oneStockRow(q,`${MOVEMENT_INSERT}
    ON CONFLICT (salon_id, yclients_txn_id) WHERE yclients_txn_id IS NOT NULL DO UPDATE SET
      qty = EXCLUDED.qty, unit_type = EXCLUDED.unit_type, qty_base = EXCLUDED.qty_base,
      cost_per_unit = EXCLUDED.cost_per_unit, discount = EXCLUDED.discount, cost = EXCLUDED.cost,
      occurred_at = EXCLUDED.occurred_at, document_id = EXCLUDED.document_id,
      good_row_id = EXCLUDED.good_row_id, storage_id = EXCLUDED.storage_id, record_id = EXCLUDED.record_id,
      service_yc_id = EXCLUDED.service_yc_id, master_staff_yc_id = EXCLUDED.master_staff_yc_id,
      deleted_at = NULL
    RETURNING id`, [salonId, ...movementValues(row)]);
  invalidateBalances(salonId);
  return result;
}
async function insertMovement(q, salonId, row) {
  const result = await q(`${MOVEMENT_INSERT} RETURNING id`, [salonId, ...movementValues(row)]);
  invalidateBalances(salonId);
  return result.rows[0];
}
async function insertDocument(q, salonId, d) {
  // Оплата прихода — только отметка; продажи используют отдельные финансовые операции.
  const isPaid = d.kind === 'receipt' && d.isPaid === true;
  const result = await q(`INSERT INTO stock_documents
    (salon_id, kind, origin, status, storage_id, to_storage_id, supplier_id, client_id, yclients_client_id,
     record_id, master_staff_yc_id, doc_date, comment, total_cost, created_by, posted_at, request_id, request_hash, is_paid, paid_at)
    VALUES ($1, $2, 'loyalpro', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
      COALESCE($15::timestamptz, CASE WHEN $3 = 'posted' THEN NOW() END), $16::uuid, $17,
      $18, CASE WHEN $18 THEN COALESCE($19::timestamptz, NOW()) END) RETURNING *`,
  [salonId, d.kind, d.status, d.storageId ?? null, d.toStorageId ?? null, d.supplierId ?? null,
    d.clientId ?? null, d.ycClientId ?? null, d.recordId ?? null, d.masterStaffYcId ?? null,
    d.docDate, d.comment ?? null, d.totalCost ?? null, d.createdBy ?? null,
    d.postedAt ?? null, d.requestId ?? null, d.requestHash ?? null, isPaid, isPaid ? d.paidAt ?? null : null]);
  return result.rows[0];
}
async function updateDocumentHeader(q, salonId, id, h) {
  const isPaid = h.isPaid === true;
  const result = await q(`UPDATE stock_documents SET doc_date = $3, storage_id = $4, supplier_id = $5,
    comment = $6, total_cost = $7, is_paid = (kind = 'receipt' AND $8),
    paid_at = CASE WHEN kind = 'receipt' AND $8 THEN COALESCE($9::timestamptz, paid_at, NOW()) END,
    updated_at = GREATEST(clock_timestamp(), updated_at + INTERVAL '1 millisecond') WHERE salon_id = $1 AND id = $2 RETURNING *`,
  [salonId, id, h.docDate, h.storageId, h.supplierId ?? null, h.comment ?? null,
    h.totalCost ?? null, isPaid, isPaid ? h.paidAt ?? null : null]);
  return result.rows[0] || null;
}
const listOpenings = salonId => db.any('SELECT * FROM stock_openings WHERE salon_id = $1 ORDER BY good_row_id, storage_id', [salonId]);
async function insertOpening(q, salonId, r) {
  const result = await q(`INSERT INTO stock_openings
    (salon_id, good_row_id, storage_id, qty_base, yc_qty_base, taken_at, note, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (salon_id, good_row_id, storage_id) DO UPDATE SET
      qty_base = EXCLUDED.qty_base, yc_qty_base = EXCLUDED.yc_qty_base, taken_at = EXCLUDED.taken_at,
      note = EXCLUDED.note, created_by = EXCLUDED.created_by RETURNING id`,
  [salonId, r.goodRowId, r.storageId, r.qtyBase, r.ycQtyBase ?? null, r.takenAt, r.note ?? null, r.createdBy ?? null]);
  invalidateBalances(salonId);
  return result.rows[0];
}
async function setEnabled(q, salonId, enabled) {
  await q(`INSERT INTO stock_settings (salon_id, enabled, updated_at) VALUES ($1, $2, NOW())
    ON CONFLICT (salon_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`, [salonId, enabled]);
  invalidateBalances(salonId);
}
Object.assign(module.exports, { BALANCES_SQL, balances, invalidateBalances, goodByYcId, ensureStorage,
  clientIdByYc, addIngestPending, markMovementDeleted, upsertMirrorDocument, upsertMovement,
  insertMovement, insertDocument, updateDocumentHeader, supplierById, listOpenings, insertOpening, setEnabled });

// ── Документы и инвентаризации; q позволяет читать под блокировкой в транзакции ──
async function documentById(salonId, id, q) {
  const sql = 'SELECT * FROM stock_documents WHERE salon_id = $1 AND id = $2';
  return q ? (await q(`${sql} FOR UPDATE`, [salonId, id])).rows[0] || null : db.oneOrNone(sql, [salonId, id]);
}
async function documentByRequestId(salonId, requestId, q) {
  const sql = 'SELECT * FROM stock_documents WHERE salon_id = $1 AND request_id = $2';
  return q ? (await q(`${sql} FOR UPDATE`, [salonId, requestId])).rows[0] || null : db.oneOrNone(sql, [salonId, requestId]);
}
async function listMovementsByDocument(salonId, docId, q) {
  const sql = `
  SELECT m.*, g.title, g.article, g.unit, g.service_unit, g.unit_equals, s.title AS storage_title
  FROM stock_movements m
  JOIN yclients_goods_catalog g ON g.id = m.good_row_id AND g.salon_id = m.salon_id
  JOIN stock_storages s ON s.id = m.storage_id AND s.salon_id = m.salon_id
  WHERE m.salon_id = $1 AND m.document_id = $2 ORDER BY m.id`;
  return q ? (await q(sql, [salonId, docId])).rows : db.any(sql, [salonId, docId]);
}
const cancelDocument = (q, salonId, id, reason) => q(`
  UPDATE stock_documents SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $3, updated_at = NOW()
  WHERE salon_id = $1 AND id = $2`, [salonId, id, reason]);
const softDeleteDocumentMovements = (q, salonId, id) => q(`
  UPDATE stock_movements SET deleted_at = NOW() WHERE salon_id = $1 AND document_id = $2 AND deleted_at IS NULL`, [salonId, id]);
async function insertInventoryLines(q, salonId, docId, lines) {
  for (const l of lines) await q(`INSERT INTO stock_inventory_lines
    (salon_id, document_id, good_row_id, storage_id, expected_base) VALUES ($1, $2, $3, $4, $5)`,
  [salonId, docId, l.goodRowId, l.storageId, l.expectedBase]);
}
async function listInventoryLines(salonId, docId, q) {
  const sql = `SELECT l.*, g.title, g.unit, g.service_unit, g.unit_equals, s.title AS storage_title
    FROM stock_inventory_lines l
    JOIN yclients_goods_catalog g ON g.id = l.good_row_id AND g.salon_id = l.salon_id
    JOIN stock_storages s ON s.id = l.storage_id AND s.salon_id = l.salon_id
    WHERE l.salon_id = $1 AND l.document_id = $2 ORDER BY l.id`;
  return q ? (await q(sql, [salonId, docId])).rows : db.any(sql, [salonId, docId]);
}
const updateInventoryLine = (q, salonId, docId, l) => q(`UPDATE stock_inventory_lines
  SET expected_base = $4, counted = $5, counted_unit_type = $6, counted_base = $7, diff_base = $8
  WHERE salon_id = $1 AND document_id = $2 AND good_row_id = $3`,
[salonId, docId, l.goodRowId, l.expectedBase, l.counted, l.countedUnitType, l.countedBase, l.diffBase]);
const setDocumentStatus = (q, salonId, id, status) => q(`UPDATE stock_documents
  SET status = $3, posted_at = CASE WHEN $3 = 'posted' THEN NOW() ELSE posted_at END, updated_at = NOW()
  WHERE salon_id = $1 AND id = $2`, [salonId, id, status]);
const postInventory = (q, salonId, id) => setDocumentStatus(q, salonId, id, 'posted');
const currentOpening = (salonId, goodRowId, storageId) => db.oneOrNone(`SELECT * FROM stock_openings
  WHERE salon_id = $1 AND good_row_id = $2 AND storage_id = $3`, [salonId, goodRowId, storageId]);
Object.assign(module.exports, { documentById, documentByRequestId, listMovementsByDocument, cancelDocument, softDeleteDocumentMovements,
  insertInventoryLines, listInventoryLines, updateInventoryLine, postInventory, setDocumentStatus, currentOpening });

// Покупки обоих источников, включая отменённые документы и подарки без оплат.
const PURCHASES_SQL = `SELECT d.id, d.doc_date, d.origin, d.status, d.total_cost,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('title', g.title, 'qty', m.qty,
    'unit', CASE WHEN m.unit_type=1 THEN g.unit ELSE g.service_unit END, 'cost', m.cost) ORDER BY m.id)
    FROM stock_movements m JOIN yclients_goods_catalog g ON g.id=m.good_row_id AND g.salon_id=m.salon_id
    WHERE m.salon_id=d.salon_id AND m.document_id=d.id), '[]'::jsonb) ||
  COALESCE((SELECT jsonb_agg(jsonb_build_object('title',a.type_snapshot->>'title','qty',1,
    'unit','шт.','cost',a.cost) ORDER BY a.line_no)
    FROM stock_sale_abonements a WHERE a.salon_id=d.salon_id AND a.document_id=d.id), '[]'::jsonb) AS lines,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('method', f.method, 'amount', f.amount, 'status', f.status) ORDER BY f.id)
    FROM finance_operations f WHERE f.salon_id=d.salon_id AND f.stock_document_id=d.id), '[]'::jsonb) AS payments
  FROM stock_documents d WHERE d.salon_id=$1 AND d.kind='sale'
    AND (d.client_id=$2 OR (d.client_id IS NULL AND d.yclients_client_id IN
      (SELECT yclients_client_id FROM clients WHERE salon_id=$1 AND id=$2)))
  ORDER BY d.doc_date DESC, d.id DESC LIMIT 200`;
const listPurchasesByClient = (salonId, clientId) => db.any(PURCHASES_SQL, [salonId, clientId]);
Object.assign(module.exports, { PURCHASES_SQL, listPurchasesByClient });

// ═══ Задача 7: чтение — каталог с остатками, карточка товара, журнал документов, оборотка ═══
const { fromBase } = require('./model');
Object.assign(module.exports, { COUNTED_SQL });

const goodInCategory = (g, category) => category == null || g.local_category === String(category) ||
  g.local_category?.startsWith(String(category) + ' › ') ||
  (Array.isArray(g.category_path) && g.category_path.some(n => n && String(n.id) === String(category)));
const qtyView = (qtyBase, unitEquals) => {
  const f = fromBase(qtyBase, unitEquals);
  return { sale_units: f.saleUnits, remainder_base: f.remainderBase };
};
const isCritical = (g, qtyBase) => Number(g.critical_amount) > 0 && Number(qtyBase) < Number(g.critical_amount) * (Number(g.unit_equals) || 1);

async function listGoodsWithBalances(salonId, f = {}) {
  const [goods, bal, storages] = await Promise.all([
    listGoods(salonId, { search: f.search || '', source: f.source || null, active: f.active ?? null }),
    balances(salonId, { storageId: f.storage ?? null }), listStorages(salonId)]);
  const sTitle = new Map(storages.map(s => [String(s.id), s.title]));
  const byGood = new Map();
  for (const r of bal) {
    const k = String(r.good_row_id);
    if (!byGood.has(k)) byGood.set(k, []);
    byGood.get(k).push(r);
  }
  const out = [];
  for (const g of goods) {
    if (!goodInCategory(g, f.category)) continue;
    const rows = byGood.get(String(g.id)) || [];
    if (f.storage != null && !rows.length) continue;
    const balancesView = rows.map(r => ({ storage_id: r.storage_id, storage_title: sTitle.get(String(r.storage_id)) || null,
      qty_base: r.qty_base, taken_at: r.taken_at, ...qtyView(r.qty_base, g.unit_equals), critical: isCritical(g, r.qty_base), negative: Number(r.qty_base) < 0 }));
    if (f.onlyCritical && !balancesView.some(b => b.critical)) continue;
    if (f.onlyNegative && !balancesView.some(b => b.negative)) continue;
    out.push({ ...g, balances: balancesView });
  }
  return out;
}

const MOVEMENTS_BY_GOOD_SQL = `SELECT m.id, m.document_id, m.storage_id, s.title AS storage_title, m.qty, m.unit_type, m.qty_base,
    m.cost_per_unit, m.discount, m.cost, m.record_id, m.source, m.occurred_at, m.deleted_at, m.comment,
    d.kind, d.origin, d.status, d.doc_date, d.comment AS document_comment, count(*) OVER() AS total
  FROM stock_movements m
  JOIN stock_documents d ON d.id = m.document_id AND d.salon_id = m.salon_id
  JOIN stock_storages s ON s.id = m.storage_id AND s.salon_id = m.salon_id
  WHERE m.salon_id = $1 AND m.good_row_id = $2
  ORDER BY m.occurred_at DESC, m.id DESC LIMIT $3 OFFSET $4`;
async function listMovementsByGood(salonId, goodRowId, { page = 1, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200); const pg = Math.max(Number(page) || 1, 1);
  const rows = await db.any(MOVEMENTS_BY_GOOD_SQL, [salonId, goodRowId, lim, (pg - 1) * lim]);
  return { movements: rows.map(({ total, ...r }) => r), total: rows.length ? Number(rows[0].total) : 0, page: pg, limit: lim };
}

const RECEIPTS_BY_GOOD_SQL = `SELECT m.id, m.document_id, m.storage_id, s.title AS storage_title, m.qty, m.unit_type, m.qty_base,
    m.cost_per_unit, m.cost, m.occurred_at, d.origin, d.status, d.supplier_id
  FROM stock_movements m
  JOIN stock_documents d ON d.id = m.document_id AND d.salon_id = m.salon_id
  JOIN stock_storages s ON s.id = m.storage_id AND s.salon_id = m.salon_id
  WHERE m.salon_id = $1 AND m.good_row_id = $2 AND d.kind = 'receipt' AND m.deleted_at IS NULL AND d.status = 'posted'
  ORDER BY m.occurred_at DESC, m.id DESC LIMIT 100`;
const listReceiptsByGood = (salonId, goodRowId) => db.any(RECEIPTS_BY_GOOD_SQL, [salonId, goodRowId]);

const techCardsUsingGood = (salonId, ycGoodId) => ycGoodId == null ? [] : db.any(
  `SELECT id, title FROM tech_cards WHERE salon_id = $1 AND items @> jsonb_build_array(jsonb_build_object('good_id', $2::bigint)) ORDER BY title LIMIT 100`,
  [salonId, ycGoodId]);

async function goodCard(salonId, id) {
  const good = await goodById(salonId, id);
  if (!good) return null;
  const [bal, storages, openings, mv, receipts, techCards] = await Promise.all([
    balances(salonId, { goodRowIds: [id] }), listStorages(salonId),
    db.any('SELECT storage_id, qty_base, yc_qty_base, taken_at, source FROM stock_openings WHERE salon_id = $1 AND good_row_id = $2', [salonId, id]),
    listMovementsByGood(salonId, id, { page: 1, limit: 50 }), listReceiptsByGood(salonId, id), techCardsUsingGood(salonId, good.yclients_good_id)]);
  const sTitle = new Map(storages.map(s => [String(s.id), s.title]));
  const view = r => ({ storage_id: r.storage_id, storage_title: sTitle.get(String(r.storage_id)) || null });
  return {
    good, unitPrice: await goodUnitPrice(salonId,good),
    balances: bal.map(r => ({ ...view(r), qty_base: r.qty_base, taken_at: r.taken_at, ...qtyView(r.qty_base, good.unit_equals), critical: isCritical(good, r.qty_base), negative: Number(r.qty_base) < 0 })),
    openings: openings.map(o => ({ ...view(o), qty_base: o.qty_base, yc_qty_base: o.yc_qty_base, taken_at: o.taken_at, source: o.source })),
    movements: mv, receipts, techCards };
}

// Журнал документов обоих источников; total — window count до LIMIT. Количество строк — по движениям (у инвентаризации они появляются при проведении).
// $1 салон, $2 вид, $3 статус, $4 источник, $5 с (дата), $6 по (дата), $7 клиент, $8 запись, $9 склад, $10 limit, $11 offset
const DOCS_LIST_SQL = `WITH page AS (
  SELECT d.id, d.kind, d.origin, d.status, d.doc_date, d.storage_id, d.to_storage_id, d.supplier_id, d.client_id, d.record_id,
    d.total_cost, d.comment, d.cancel_reason, count(*) OVER() AS total
  FROM stock_documents d
  WHERE d.salon_id = $1
    AND ($2::text IS NULL OR d.kind = $2) AND ($3::text IS NULL OR d.status = $3) AND ($4::text IS NULL OR d.origin = $4)
    AND ($5::date IS NULL OR d.doc_date >= ($5::date)::timestamp AT TIME ZONE 'Europe/Moscow')
    AND ($6::date IS NULL OR d.doc_date < (($6::date) + 1)::timestamp AT TIME ZONE 'Europe/Moscow')
    AND ($7::int IS NULL OR d.client_id = $7) AND ($8::bigint[] IS NULL OR d.record_id = ANY($8))
    AND ($9::bigint IS NULL OR d.storage_id = $9 OR d.to_storage_id = $9)
  ORDER BY d.doc_date DESC, d.id DESC LIMIT $10 OFFSET $11),
lc AS (SELECT document_id, count(*) AS lines FROM stock_movements
  WHERE salon_id = $1 AND deleted_at IS NULL AND document_id IN (SELECT id FROM page) GROUP BY document_id),
ac AS (SELECT document_id, count(*) AS lines FROM stock_sale_abonements
  WHERE salon_id = $1 AND document_id IN (SELECT id FROM page WHERE kind='sale' AND status<>'cancelled') GROUP BY document_id)
SELECT page.*, (COALESCE(lc.lines, 0) + COALESCE(ac.lines, 0))::int AS lines_count, s1.title AS storage_title, s2.title AS to_storage_title
FROM page LEFT JOIN lc ON lc.document_id = page.id
LEFT JOIN ac ON ac.document_id = page.id
LEFT JOIN stock_storages s1 ON s1.id = page.storage_id AND s1.salon_id = $1
LEFT JOIN stock_storages s2 ON s2.id = page.to_storage_id AND s2.salon_id = $1
ORDER BY page.doc_date DESC, page.id DESC`;
async function listDocuments(salonId, f = {}) {
  const limit = f.limit || 50; const page = f.page || 1;
  const recordIds = f.record ? (await consumableRecordIdentity(salonId, f.record))?.recordIds ?? [f.record] : null;
  const rows = await db.any(DOCS_LIST_SQL, [salonId, f.kind ?? null, f.status ?? null, f.origin ?? null, f.from ?? null, f.to ?? null,
    f.client ?? null, recordIds, f.storage ?? null, limit, (page - 1) * limit]);
  return { documents: rows.map(({ total, ...r }) => r), total: rows.length ? Number(rows[0].total) : 0, page, limit };
}

// Оборотка по товару × складу. $1 салон, $2 с, $3 по (даты, включительно, Москва), $4 склад|null.
// начало = снимок + Σ засчитанных движений до $2 (правило COUNTED_SQL), приход/расход — по знаку за период, конец = начало + приход + расход.
const TURNOVER_SQL = `WITH bounds AS (
  SELECT ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow' AS t_from, (($3::date) + 1)::timestamp AT TIME ZONE 'Europe/Moscow' AS t_to),
op AS (SELECT good_row_id, storage_id, qty_base, taken_at FROM stock_openings WHERE salon_id = $1 AND ($4::bigint IS NULL OR storage_id = $4)),
mv AS (
  SELECT mv.good_row_id, mv.storage_id,
    COALESCE(SUM(mv.qty_base) FILTER (WHERE mv.occurred_at < b.t_from), 0) AS before_qty,
    COALESCE(SUM(mv.qty_base) FILTER (WHERE mv.occurred_at >= b.t_from AND mv.occurred_at < b.t_to AND mv.qty_base > 0), 0) AS inflow,
    COALESCE(SUM(mv.qty_base) FILTER (WHERE mv.occurred_at >= b.t_from AND mv.occurred_at < b.t_to AND mv.qty_base < 0), 0) AS outflow
  FROM stock_movements mv
  CROSS JOIN bounds b
  JOIN stock_documents d ON d.id = mv.document_id AND d.salon_id = mv.salon_id AND d.status = 'posted'
  LEFT JOIN op ON op.good_row_id = mv.good_row_id AND op.storage_id = mv.storage_id
  WHERE mv.salon_id = $1 AND mv.deleted_at IS NULL AND mv.occurred_at < b.t_to AND ($4::bigint IS NULL OR mv.storage_id = $4)
    AND ${COUNTED_SQL}
  GROUP BY mv.good_row_id, mv.storage_id),
rows AS (
  SELECT COALESCE(op.good_row_id, mv.good_row_id) AS good_row_id, COALESCE(op.storage_id, mv.storage_id) AS storage_id,
    COALESCE(op.qty_base, 0) + COALESCE(mv.before_qty, 0) AS start_qty, COALESCE(mv.inflow, 0) AS inflow, COALESCE(mv.outflow, 0) AS outflow
  FROM op FULL JOIN mv ON mv.good_row_id = op.good_row_id AND mv.storage_id = op.storage_id)
SELECT r.good_row_id, g.yclients_good_id, g.title, g.unit, g.service_unit, g.unit_equals, g.category_path, g.local_category,
  r.storage_id, s.title AS storage_title, r.start_qty, r.inflow, r.outflow, r.start_qty + r.inflow + r.outflow AS end_qty
FROM rows r
JOIN yclients_goods_catalog g ON g.id = r.good_row_id AND g.salon_id = $1
JOIN stock_storages s ON s.id = r.storage_id AND s.salon_id = $1
WHERE r.start_qty <> 0 OR r.inflow <> 0 OR r.outflow <> 0
ORDER BY g.title, s.title`;
async function turnover(salonId, { from, to, storage = null, category = null }) {
  const rows = await db.any(TURNOVER_SQL, [salonId, from, to, storage]);
  return rows.filter(r => goodInCategory(r, category)).map(r => ({ ...r,
    start: qtyView(r.start_qty, r.unit_equals), inflow_view: qtyView(r.inflow, r.unit_equals),
    outflow_view: qtyView(r.outflow, r.unit_equals), end: qtyView(r.end_qty, r.unit_equals) }));
}
Object.assign(module.exports, { listGoodsWithBalances, goodCard, listMovementsByGood, listReceiptsByGood, techCardsUsingGood,
  MOVEMENTS_BY_GOOD_SQL, RECEIPTS_BY_GOOD_SQL, DOCS_LIST_SQL, listDocuments, TURNOVER_SQL, turnover });

const listDocumentPayments = async (salonId, docId, q) => {
  const sql = `SELECT id, step_op_id, account_id, method, amount, status, occurred_at
    FROM finance_operations WHERE salon_id=$1 AND stock_document_id=$2 ORDER BY id`;
  return q ? (await q(sql, [salonId, docId])).rows : db.any(sql, [salonId, docId]);
};
const paymentByStepId = async (q, salonId, stepOpId) => (await q(`SELECT id, stock_document_id, step_op_id,
  method, amount, status, occurred_at FROM finance_operations WHERE salon_id=$1 AND step_op_id=$2 FOR UPDATE`,
[salonId, stepOpId])).rows[0] || null;
async function salePaymentSummary(q, salonId, docId, totalCost, documentStatus = 'posted') {
  const query = q || ((sql, args) => db.query(sql, args));
  const { rows: [r = {}] } = await query(`SELECT
    COALESCE(SUM(amount) FILTER (WHERE status='confirmed'),0) AS paid_amount,
    COUNT(*) FILTER (WHERE status IN ('queued','sending')) AS pending_count,
    COUNT(*) FILTER (WHERE status='failed') AS failed_count,
    COUNT(*) FILTER (WHERE status='cancelled') AS cancelled_count
    FROM finance_operations WHERE salon_id=$1 AND stock_document_id=$2`, [salonId, docId]);
  const totalKop = Math.max(0, Math.round(Number(totalCost || 0) * 100));
  const paidKop = Math.max(0, Math.round(Number(r.paid_amount || 0) * 100));
  let paymentStatus = 'unpaid';
  if (documentStatus === 'cancelled') paymentStatus = 'cancelled';
  else if (totalKop === 0) paymentStatus = 'not_applicable';
  else if (paidKop >= totalKop) paymentStatus = 'paid';
  else if (paidKop > 0) paymentStatus = 'partial';
  else if (Number(r.pending_count) > 0) paymentStatus = 'pending';
  else if (Number(r.failed_count) > 0) paymentStatus = 'failed';
  else if (documentStatus !== 'posted' && Number(r.cancelled_count) > 0) paymentStatus = 'cancelled';
  return { paymentStatus, paidAmount: paidKop / 100,
    outstandingAmount: documentStatus === 'cancelled' ? 0 : Math.max(0, totalKop - paidKop) / 100 };
}
const saleClientById = (salonId, clientId) => db.oneOrNone(`SELECT id,
  COALESCE(name,'') AS display_name,
  COALESCE(NULLIF(btrim(yclients_data->>'name'),''),
    CASE WHEN COALESCE(NULLIF(btrim(yclients_data->>'surname'),''), NULLIF(btrim(yclients_data->>'patronymic'),'')) IS NULL
      THEN COALESCE(name,'') ELSE '' END) AS first_name,
  COALESCE(NULLIF(btrim(yclients_data->>'surname'),''),'') AS last_name,
  COALESCE(NULLIF(btrim(yclients_data->>'patronymic'),''),'') AS patronymic,
  COALESCE(phone,'') AS phone, COALESCE(email,'') AS email
  FROM clients WHERE salon_id=$1 AND id=$2`, [salonId, clientId]);
Object.assign(module.exports, { listDocumentPayments, paymentByStepId, salePaymentSummary, saleClientById });

// Negative visit IDs refer exclusively to a salon-owned journal create row. The
// canonical key stays stable when dispatch later assigns a positive external ID.
async function consumableRecordIdentity(salonId, recordId, q = db.query) {
  const local = recordId < 0;
  const { rows } = await q(`SELECT id, yclients_record_id FROM journal_outbox
    WHERE salon_id=$1 AND overlay->>'kind'='create'
      AND ${local ? 'id=$2' : 'yclients_record_id=$2'}
    ORDER BY id LIMIT 2`, [salonId, Math.abs(recordId)]);
  if (rows.length > 1) require('./model').fail('Неоднозначная связь записи со складом.', 409, 'ambiguous_record');
  const localId = rows[0] ? Number(rows[0].id) : null;
  if (local && !localId) return null;
  const ycRecordId = local ? Number(rows[0].yclients_record_id) || null : recordId;
  const canonical = localId ? -localId : ycRecordId;
  return { recordId: canonical, localId, ycRecordId,
    recordIds: localId && ycRecordId ? [canonical, ycRecordId] : [canonical] };
}
const lockConsumableRecordKey = (q, salonId, recordId) =>
  q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stock-consumables:${salonId}:${recordId}`]);

async function stockCreateServices(salonId, parent, q) {
  const localIds = parent.internal_service_ids || [];
  const services = (parent.services || []).map((s, index) => {
    const sourceId = Number(s.catalogServiceId ?? localIds[index] ?? s.id);
    const line = parent.lines?.find(line => Number(line.serviceId) === sourceId);
    return { ...s, amount: s.amount ?? s.quantity ?? line?.quantity ?? 1 };
  });
  const ids = [...new Set(services.map((s, i) => Number(s.catalogServiceId || localIds[i])).filter(id => id > 0))];
  if (!ids.length) return services;
  const { rows } = await q(`SELECT c.id, CASE WHEN c.yclients_company_id::text=s.yclients_company_id::text THEN c.yclients_id END AS yc_id
    FROM service_catalog c JOIN salons s ON s.id=c.salon_id WHERE c.salon_id=$1 AND c.id=ANY($2::bigint[])`, [salonId, ids]);
  const catalog = new Map(rows.map(s => [Number(s.id), Number(s.yc_id)]));
  return services.map((s, i) => {
    const id = Number(s.id), catalogId = Number(s.catalogServiceId || localIds[i]);
    if (!catalogId || !catalog.has(catalogId)) return s;
    const external = catalog.get(catalogId);
    // Persisted markers identify the original namespace even after catalog relinking.
    // Older create steps store ordered local IDs while the overlay uses either
    // external IDs or local IDs (old packages). Never reinterpret an external
    // line by merely matching its number to a local catalog primary key.
    const marker = Number(s.stockServiceId);
    const key = marker === -catalogId || (marker === id && marker > 0) ? marker
      : id === catalogId || id === external ? external || -catalogId : id;
    return { ...s, stockServiceId: key };
  });
}
async function consumablesContext(salonId, recordId, q = db.query, resolved = null) {
  const identity = resolved || await consumableRecordIdentity(salonId, recordId, q);
  if (!identity) return null;
  const { ycRecordId, localId } = identity;
  const rows = async (sql, params = [salonId]) => (await q(sql, params)).rows;
  const mirrored = ycRecordId && (await rows(`SELECT raw_payload->'services' AS raw_services, services,
      COALESCE(raw_payload->>'staff_id',raw_payload->'staff'->>'id',staff->>'id') AS staff_id,
      visit_date, raw_payload->>'last_change_date' AS last_change_date, COALESCE(status='deleted',false) OR COALESCE(raw_payload->>'deleted','false') IN ('true','1') AS deleted
    FROM records WHERE salon_id=$1 AND yclients_record_id=$2${q === db.query ? '' : ' FOR SHARE'}`, [salonId,ycRecordId]))[0];
  const parent = localId && (await rows(`SELECT id, status, overlay->'services' AS services, overlay->'lines' AS lines,
      overlay->>'staffId' AS staff_id, overlay->>'date' AS date, overlay->'localVisit' AS local_visit,
      (SELECT step->'params'->'serviceIds' FROM jsonb_array_elements(steps) step
        WHERE step->>'kind'='create' AND step#>>'{params,serviceSource}'='internal' LIMIT 1) AS internal_service_ids
    FROM journal_outbox WHERE salon_id=$1 AND id=$2 AND overlay->>'kind'='create'`, [salonId,localId]))[0];
  if (!mirrored && !parent) return null;
  const baseId = ycRecordId || -localId;
  const createdServices = parent ? await stockCreateServices(salonId, parent, q) : [];
  const base = mirrored
    ? { ...mirrored, id: baseId, services: Array.isArray(mirrored.raw_services) ? mirrored.raw_services : mirrored.services }
    : { id: baseId, staff_id: parent.staff_id, visit_date: parent.date, deleted: parent.status === 'cancelled',
      services: createdServices };
  const patches = await rows(`SELECT id, status, created_at, updated_at,
      jsonb_build_object('kind','patch', 'localVisit',overlay->'localVisit', 'patch',
        jsonb_strip_nulls(jsonb_build_object('services',overlay#>'{patch,services}',
          'staff_id',overlay#>'{patch,staff_id}', 'deleted',overlay#>'{patch,deleted}',
          'datetime',overlay#>'{patch,datetime}'))) AS overlay
    FROM journal_outbox WHERE salon_id=$1 AND (yclients_record_id=$2 OR create_outbox_id=$3) AND overlay->>'kind'='patch'
      AND overlay->'patch' ?| ARRAY['services','staff_id','deleted','datetime']
      AND (status IN ('queued','running','failed') OR (status='done' AND ($4 OR updated_at>now()-interval '5 minutes'
        OR (overlay->'localVisit'='true'::jsonb AND overlay->'patch' ? 'services'))))
    ORDER BY id`, [salonId, ycRecordId, localId, !mirrored]);
  if (mirrored) {
    // External snapshots only describe externally catalogued services. Retain
    // local-only lines from the latest locally saved composition, including a
    // saved empty composition when the last local service has been removed.
    const lastEdit = patches.filter(p => p.overlay.localVisit && Array.isArray(p.overlay.patch.services)).at(-1);
    const local = lastEdit?.overlay.patch.services ?? (parent?.local_visit ? createdServices : []);
    const stockKey = s => Number(s.stockServiceId ?? s.id);
    base.services = [...(base.services || []).filter(s => stockKey(s) >= 0),
      ...local.filter(s => stockKey(s) < 0)];
  }
  // Once a child has an external alias, either addressing mode refers to this base.
  // Until a mirror exists, the local commit remains the latest authoritative value.
  const sourceKeys = new Map();
  for (const service of base.services || []) {
    const id = Number(service.id), key = Number(service.stockServiceId ?? service.yclients_id ?? id);
    sourceKeys.set(id, !sourceKeys.has(id) || sourceKeys.get(id) === key ? key : null);
  }
  const { applyOverlay } = require('../journal/overlay');
  const [record] = applyOverlay([base], patches.map(row => ({ ...row, yclients_record_id: baseId,
    status: !mirrored && row.status === 'done' ? 'queued' : row.status })));
  let ambiguous = false;
  const services = (record.services || []).map(s => {
    const id = Number(s.id);
    // Older unmarked patch lines may inherit a proven key from the create.
    // Two old namespaces could share a numeric ID. Never attribute a patch
    // to either one automatically in that case.
    const inherited = record.services === base.services ? undefined : sourceKeys.get(id);
    if (s.stockServiceId == null && inherited === null) ambiguous = true;
    const key = Number(s.stockServiceId ?? inherited ?? s.yclients_id ?? id);
    return { ...s, id: key, stockServiceId: key };
  });
  const staffId = record.staff_id, date = record.datetime || base.visit_date, deleted = record.deleted;
  const pending = ambiguous || (!mirrored && !parent.local_visit) ||
    patches.some(row => row.status !== 'done' && !row.overlay.localVisit);
  const goods = await rows(`SELECT id, yclients_good_id, title, article, category_path, category_title, local_category, service_unit, unit_equals, stock_active, unit_actual_cost
    FROM yclients_goods_catalog WHERE salon_id=$1 ORDER BY title,id`);
  const directLinks = await rows('SELECT service_yc_id, staff_yc_id, tech_card_id, source FROM service_tech_cards WHERE salon_id=$1');
  const links = [...directLinks];
  // The explicitly selected accounting service supplies a fallback technical
  // card when the service has no applicable direct (staff-specific or general) link.
  const accounting = await rows(`SELECT c.economics_yc_id,
      CASE WHEN c.yclients_company_id::text=s.yclients_company_id::text AND c.yclients_id>0 THEN c.yclients_id ELSE -c.id END AS service_key
    FROM service_catalog c JOIN salons s ON s.id=c.salon_id
    WHERE c.salon_id=$1 AND c.economics_yc_id IS NOT NULL
      AND (c.yclients_company_id IS NULL OR c.yclients_company_id::text=s.yclients_company_id::text)
      AND (c.yclients_id=ANY($2::bigint[]) OR -c.id=ANY($2::bigint[]))`, [salonId,services.map(s => s.id)]);
  for (const row of accounting) {
    const key = Number(row.service_key);
    if (Number(row.economics_yc_id) === key || directLinks.some(l => Number(l.service_yc_id) === key &&
        (l.staff_yc_id == null || Number(l.staff_yc_id) === Number(staffId)))) continue;
    links.push(...directLinks.filter(l => Number(l.service_yc_id) === Number(row.economics_yc_id))
      .map(l => ({ ...l, service_yc_id: key })));
  }
  const cards = await rows('SELECT id, title, items FROM tech_cards WHERE salon_id=$1');
  const overrides = await rows('SELECT good_id, unit_price FROM goods_price_overrides WHERE salon_id=$1');
  const states = await rows(`SELECT service_yc_id, applied_count, movement_revision FROM stock_consumable_service_state
    WHERE salon_id=$1 AND record_id=ANY($2::bigint[]) ORDER BY (record_id=$3) DESC`, [salonId, identity.recordIds, identity.recordId]);
  const storage = await rows(`SELECT s.id,s.title FROM stock_settings o JOIN stock_storages s
    ON s.salon_id=o.salon_id AND s.id=o.default_service_storage_id AND s.is_active WHERE o.salon_id=$1`);
  return { ...identity, services, staffId, date, deleted, pending, goods, links, cards, overrides, states,
    defaultStorage: storage[0] ? { id: Number(storage[0].id), title: storage[0].title } : null };
}
async function recordConsumableMovements(salonId, recordId, q = db.query) {
  return (await q(`SELECT m.id, m.good_row_id, m.service_yc_id, m.storage_id, m.qty_base, m.cost, m.cost_per_unit,
      m.consumable_auto, m.consumable_compensation, m.master_staff_yc_id, d.origin, s.title AS storage_title
    FROM stock_movements m JOIN stock_documents d ON d.id=m.document_id AND d.salon_id=m.salon_id
    JOIN yclients_goods_catalog g ON g.id=m.good_row_id AND g.salon_id=m.salon_id
    JOIN stock_storages s ON s.id=m.storage_id AND s.salon_id=m.salon_id
    WHERE m.salon_id=$1 AND m.record_id=ANY($2::bigint[]) AND d.kind='consumable' AND d.status='posted' AND m.deleted_at IS NULL
    ORDER BY m.id`, [salonId,Array.isArray(recordId) ? recordId : [recordId]])).rows;
}
async function latestConsumableReceipts(salonId, date, q = db.query) {
  const { mskDay } = require('../economics/price');
  return (await q(`SELECT DISTINCT ON (m.good_row_id) m.good_row_id, m.occurred_at AS create_date,
      m.qty_base AS amount, m.cost, 2 AS operation_unit_type
    FROM stock_movements m JOIN stock_documents d ON d.id=m.document_id AND d.salon_id=m.salon_id
    WHERE m.salon_id=$1 AND d.kind='receipt' AND d.status='posted' AND m.deleted_at IS NULL
      AND m.qty_base>0 AND ROUND(m.cost/NULLIF(m.qty_base,0),4)>0
      AND ($2::date IS NULL OR m.occurred_at < (($2::date+1)::timestamp AT TIME ZONE 'Europe/Moscow'))
    ORDER BY m.good_row_id, m.occurred_at DESC, m.id DESC`, [salonId,mskDay(date)])).rows;
}
async function saveConsumableState(q, salonId, recordId, serviceId, count, revision) {
  await q(`INSERT INTO stock_consumable_service_state(salon_id, record_id, service_yc_id, applied_count, movement_revision)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (salon_id,record_id,service_yc_id) DO UPDATE SET
    applied_count=EXCLUDED.applied_count, movement_revision=EXCLUDED.movement_revision`,
  [salonId,recordId,serviceId,count,revision]);
}
async function clearConsumableStates(q, salonId, recordIds, serviceIds) {
  await q(`DELETE FROM stock_consumable_service_state WHERE salon_id=$1 AND record_id=ANY($2::bigint[])
    AND service_yc_id=ANY($3::bigint[])`, [salonId, recordIds, serviceIds]);
}
const stockPriceReceipts = (salonId, good) => listReceipts(salonId, good.id);
Object.assign(module.exports, { consumableRecordIdentity, lockConsumableRecordKey, consumablesContext, recordConsumableMovements,
  stockPriceReceipts, latestConsumableReceipts, saveConsumableState, clearConsumableStates });

async function consumableMirrorKeys(q, salonId, recordIds) {
  return (await q(`SELECT NULLIF(service_yc_id,0) AS service_yc_id, good_row_id FROM stock_consumable_mirror_keys
      WHERE salon_id=$1 AND record_id=ANY($2::bigint[])
    UNION SELECT NULLIF(m.service_yc_id,0), m.good_row_id FROM stock_movements m JOIN stock_documents d
      ON d.id=m.document_id AND d.salon_id=m.salon_id
      WHERE m.salon_id=$1 AND m.record_id=ANY($2::bigint[]) AND d.origin='yclients' AND d.kind='consumable'`, [salonId, recordIds])).rows;
}
async function lockConsumableMirror(q, salonId, recordId) {
  await lockConsumableRecordKey(q, salonId, recordId);
  const { rows } = await q(`SELECT -id AS id FROM journal_outbox WHERE salon_id=$1 AND yclients_record_id=$2
    AND overlay->>'kind'='create' ORDER BY id`, [salonId,recordId]);
  for (const alias of rows) await lockConsumableRecordKey(q, salonId, alias.id);
  return [recordId,...rows.map(r=>r.id)];
}
async function acceptConsumableCompensation(q, salonId, recordIds, serviceId, goodRowId) {
  // A new explicit target supersedes any suspended manual credit. Keep all signed
  // movements and their reconciliation documents as the starting point for the edit.
  await q(`UPDATE stock_movements SET consumable_compensation=false
    WHERE salon_id=$1 AND record_id=ANY($2::bigint[]) AND service_yc_id=$3 AND good_row_id=$4
      AND consumable_compensation AND deleted_at IS NULL`, [salonId,recordIds,serviceId,goodRowId]);
}
Object.assign(module.exports, { consumableMirrorKeys, lockConsumableMirror, acceptConsumableCompensation });

// Replay the current mirror, never a stale queued payload. Deleted rows must also drain.
const pendingMirrorRows = salonId => db.any(`SELECT g.* FROM stock_ingest_pending p
  JOIN goods_transactions g ON g.salon_id=p.salon_id AND g.yclients_txn_id=p.yclients_txn_id
  WHERE p.salon_id=$1 AND (g.deleted_at IS NOT NULL OR EXISTS
    (SELECT 1 FROM yclients_goods_catalog c WHERE c.salon_id=p.salon_id AND c.yclients_good_id=g.good_id))
  ORDER BY p.created_at, p.yclients_txn_id LIMIT 1000`, [salonId]);
const removeIngestPending = (salonId,id,q = db.query) => q('DELETE FROM stock_ingest_pending WHERE salon_id=$1 AND yclients_txn_id=$2',[salonId,id]);
const pendingCount = async salonId => Number((await db.oneOrNone('SELECT count(*) AS n FROM stock_ingest_pending WHERE salon_id=$1',[salonId]))?.n || 0);
Object.assign(module.exports,{pendingMirrorRows,removeIngestPending,pendingCount});

const STOCK_RECEIPTS_SQL = `SELECT m.occurred_at AS create_date, ABS(m.qty_base) AS amount, m.cost, 2 AS operation_unit_type
  FROM stock_movements m JOIN stock_documents d ON d.id=m.document_id AND d.salon_id=m.salon_id
  WHERE m.salon_id=$1 AND m.good_row_id=$2 AND d.kind='receipt' AND d.status='posted' AND m.deleted_at IS NULL AND m.qty_base>0
  ORDER BY m.occurred_at DESC, m.id DESC`;
const listReceipts = (salonId, goodRowId) => db.any(STOCK_RECEIPTS_SQL,[salonId,goodRowId]);
async function goodUnitPrice(salonId, good, date=new Date()) {
  const override=good.yclients_good_id == null ? null : await db.oneOrNone('SELECT unit_price FROM goods_price_overrides WHERE salon_id=$1 AND good_id=$2',[salonId,good.yclients_good_id]);
  return require('../economics/price').unitPriceAsOf({receipts:await listReceipts(salonId,good.id),override,catalogRow:good,date});
}
Object.assign(module.exports,{listReceipts,STOCK_RECEIPTS_SQL,goodUnitPrice});
