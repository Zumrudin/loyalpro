'use strict';

// Payroll uses the sold line once, not each cash instalment or its stock mirror.
const { db } = require('../../db');
const { resolvePay, doctorPay } = require('./pay-rules');

const SALES_SQL = `
  SELECT 'yc:'||t.yclients_txn_id AS source_key, t.good_id AS external_good_id,
    c.id AS good_id, c.category_id, COALESCE(t.good_title,c.title,'Товар') AS title,
    t.master_id AS staff_yc_id,
    to_char(t.create_date AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS sale_date,
    t.amount AS quantity, t.operation_unit_type AS unit_type,
    CASE WHEN t.raw->'good'->>'unit_equals' ~ '^[0-9]+([.][0-9]+)?$'
      THEN (t.raw->'good'->>'unit_equals')::numeric END AS unit_equals,
    CASE WHEN t.raw->>'sale_amount' ~ '^[0-9]+([.][0-9]+)?$'
      THEN (t.raw->>'sale_amount')::numeric END AS sale_quantity,
    t.cost AS revenue,
    EXISTS (SELECT 1 FROM finance_external_operations f WHERE f.salon_id=t.salon_id
      AND f.status='active' AND CASE WHEN f.payload->>'amount' ~ '^-?[0-9]+([.][0-9]+)?$'
        THEN (f.payload->>'amount')::numeric<0 ELSE false END
      AND f.payload->>'sold_item_type'='goods_transaction'
      AND f.payload->>'sold_item_id'=t.yclients_txn_id::text) AS has_refund,
    false AS pending_sale
  FROM goods_transactions t
  LEFT JOIN yclients_goods_catalog c ON c.salon_id=t.salon_id AND c.yclients_good_id=t.good_id
  WHERE t.salon_id=$1 AND t.type_id=1 AND t.deleted_at IS NULL
    AND t.create_date >= ($2::date::timestamp AT TIME ZONE 'Europe/Moscow')
    AND t.create_date < (($3::date+1)::timestamp AT TIME ZONE 'Europe/Moscow')
    AND COALESCE(c.loyalty_abonement_type_id,0)=0 AND COALESCE(c.loyalty_certificate_type_id,0)=0
    AND NOT EXISTS (SELECT 1 FROM revenue_operations r WHERE r.salon_id=t.salon_id
      AND r.category IN ('abonement','certificate')
      AND COALESCE(r.raw_payload->'data'->>'sold_item_id',r.raw_payload->>'sold_item_id')=t.yclients_txn_id::text
      AND COALESCE(r.raw_payload->'data'->>'sold_item_type',r.raw_payload->>'sold_item_type')='goods_transaction')
  UNION ALL
  SELECT 'lp:'||m.id AS source_key, c.yclients_good_id AS external_good_id,
    c.id AS good_id,c.category_id,c.title,
    COALESCE(m.master_staff_yc_id,d.master_staff_yc_id) AS staff_yc_id,
    to_char(d.doc_date AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS sale_date,
    m.qty AS quantity,m.unit_type,NULL::numeric AS unit_equals,NULL::numeric AS sale_quantity,
    m.cost AS revenue,false AS has_refund,
    (d.total_cost IS NULL OR (d.total_cost>0 AND COALESCE((SELECT SUM(f.amount) FROM finance_operations f
      WHERE f.salon_id=d.salon_id AND f.stock_document_id=d.id AND f.status='confirmed'),0)<d.total_cost)) AS pending_sale
  FROM stock_movements m
  JOIN stock_documents d ON d.salon_id=m.salon_id AND d.id=m.document_id
  JOIN yclients_goods_catalog c ON c.salon_id=m.salon_id AND c.id=m.good_row_id
  WHERE m.salon_id=$1 AND d.origin='loyalpro' AND d.kind='sale' AND d.status='posted'
    AND m.deleted_at IS NULL AND m.yclients_txn_id IS NULL AND d.yclients_document_id IS NULL
    AND COALESCE(c.loyalty_abonement_type_id,0)=0 AND COALESCE(c.loyalty_certificate_type_id,0)=0
    AND d.doc_date >= ($2::date::timestamp AT TIME ZONE 'Europe/Moscow')
    AND d.doc_date < (($3::date+1)::timestamp AT TIME ZONE 'Europe/Moscow')
  ORDER BY sale_date,source_key`;

// A cash refund can arrive after the sale month without a signed stock reversal.
// It cannot be assigned an original commission by guessing today's rule. Keep
// the refund period visibly incomplete until the source link is reconciled.
const ISSUES_SQL = `SELECT COUNT(*)::int AS unresolved_goods_refunds
  FROM finance_operations f JOIN finance_external_operations x
    ON x.salon_id=f.salon_id AND x.id=f.external_operation_id
  JOIN goods_transactions t ON t.salon_id=f.salon_id AND t.yclients_txn_id::text=x.payload->>'sold_item_id'
    AND t.type_id=1
  WHERE f.salon_id=$1 AND f.status='confirmed' AND f.amount<0 AND x.status='active'
    AND f.op_date BETWEEN $2::date AND $3::date
    AND x.payload->>'sold_item_type'='goods_transaction'`;

const DICTIONARY_SQL = `SELECT id,title,category_id,category_title FROM yclients_goods_catalog
  WHERE salon_id=$1 AND COALESCE(loyalty_abonement_type_id,0)=0 AND COALESCE(loyalty_certificate_type_id,0)=0
  ORDER BY title,id`;

async function dictionaries(salonId) {
  const goods = (await db.any(DICTIONARY_SQL, [salonId])).map(g => ({
    id: Number(g.id), title: g.title, category_id: g.category_id == null ? null : Number(g.category_id),
    category_title: g.category_title,
  }));
  const cats = new Map();
  for (const g of goods) if (g.category_id > 0 && !cats.has(g.category_id)) {
    cats.set(g.category_id, { id: g.category_id, title: g.category_title || `Категория ${g.category_id}` });
  }
  return { goods, goodsCategories: [...cats.values()].sort((a,b) => a.title.localeCompare(b.title,'ru')) };
}

function buildGoodsRows(sales, pay, settings) {
  const seen = new Set();
  return sales.filter(s => {
    if (seen.has(s.source_key)) return false;
    seen.add(s.source_key); return true;
  }).map(s => {
    const staffId = Number(s.staff_yc_id) || null;
    const rawQty = Math.abs(Number(s.quantity));
    const quantity = Number(s.sale_quantity) > 0 ? Number(s.sale_quantity) : Number(s.unit_type) === 1 ? rawQty
      : Number(s.unit_type) === 2 && Number(s.unit_equals) > 0 ? rawQty / Number(s.unit_equals) : null;
    const revenue = s.revenue == null ? NaN : Number(s.revenue);
    const hit = Number(s.good_id) > 0 ? resolvePay(pay, { staffId, itemType: 'goods',
      goodId: Number(s.good_id), goodsCategoryId: s.category_id, date: s.sale_date }) : null;
    // Positive stock amount also occurs in YClients' detail API for a sale.
    // Only a signed monetary reversal can be treated as a return here. A linked
    // cash refund with an unchanged sold line is ambiguous: disclose incompleteness.
    const incomplete = !staffId || !Number(s.good_id) || !Number.isFinite(revenue)
      || !(quantity > 0) || !!s.has_refund || !!s.pending_sale || revenue < 0;
    const dp = doctorPay({ price: Math.abs(revenue) || 0, revenue: Math.abs(revenue) || 0,
      qty: quantity || 0, materials_used: 0 }, hit?.line || null, settings);
    const sign = revenue < 0 ? -1 : 1;
    return { source_key: s.source_key, item_type: 'goods', staff_yc_id: staffId,
      good_id: Number(s.good_id) || null, title: s.title, sale_date: s.sale_date,
      qty: quantity, revenue: Number.isFinite(revenue) ? revenue : 0,
      pay_base: sign * dp.base, doctor_pay: sign * dp.pay, doctor_cost: sign * dp.cost,
      no_pay_rule: dp.noRule, payroll_incomplete: incomplete,
      pending_sale: !!s.pending_sale,
      pay_scheme_id: hit?.schemeId ?? null, pay_line_idx: hit?.lineIdx ?? null,
      pay_type: hit?.line.pay_type ?? null, pay_percent: hit?.line.percent ?? 0,
      pay_fixed_per_unit: hit?.line.fixed_per_unit ?? 0 };
  });
}

async function loadSales(salonId, from, to) { return db.any(SALES_SQL, [salonId, from, to]); }
async function loadIssues(salonId, from, to) {
  const rows = await db.any(ISSUES_SQL, [salonId, from, to]);
  return { unresolved_goods_refunds: Number(rows[0]?.unresolved_goods_refunds) || 0 };
}
module.exports = { loadSales, loadIssues, dictionaries, buildGoodsRows, SALES_SQL, DICTIONARY_SQL, ISSUES_SQL };
