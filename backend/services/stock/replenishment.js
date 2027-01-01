'use strict';

const { db } = require('../../db');
const { BALANCES_SQL } = require('./store');
const { StockError } = require('./model');

// Start with every active item. The catalog endpoint caps results and, when filtered
// by warehouse, omits items with no opening or movements at that warehouse.
const SQL = `WITH balances AS (${BALANCES_SQL}), items AS (
  SELECT g.id, g.title, g.article, g.barcode, g.unit, g.critical_amount, g.desired_amount,
         COALESCE(b.qty_base, 0) / CASE WHEN g.unit_equals > 0 THEN g.unit_equals ELSE 1 END AS available
  FROM stock_storages s
  LEFT JOIN yclients_goods_catalog g ON g.salon_id = s.salon_id AND g.stock_active
  LEFT JOIN balances b ON b.good_row_id = g.id AND b.storage_id = s.id
  WHERE s.salon_id = $1 AND s.id = $2 AND s.is_active
)
SELECT id, title, article, barcode, unit, critical_amount, desired_amount, round(available, 4) AS balance,
       CASE WHEN desired_amount IS NOT NULL THEN round(greatest(0, desired_amount - available), 4) END AS needed
FROM items ORDER BY title, id`;

module.exports = async function replenishment(req, res) {
  const storageId = req.query.storage;
  if (typeof storageId !== 'string' || !/^[1-9]\d*$/.test(storageId) || !Number.isSafeInteger(Number(storageId)))
    throw new StockError('Выберите склад.');
  const rows = await db.any(SQL, [req.user.salonId, storageId]);
  if (!rows.length) throw new StockError('Склад не найден.', 404, 'not_found');
  res.set('Cache-Control', 'no-store');
  res.json({ storageId, complete: true, rows: rows[0].id == null ? [] : rows });
};
