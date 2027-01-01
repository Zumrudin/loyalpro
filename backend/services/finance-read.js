'use strict';

// One row per ledger operation. Related line items are aggregated, never joined
// into the outer result, so filters and totals cannot multiply a payment.
const DOCUMENT_SQL = `CASE WHEN d.id IS NOT NULL THEN 'LP-'||d.id::text
  WHEN f.transfer_id IS NOT NULL THEN 'TR-'||f.transfer_id::text
  WHEN f.yclients_operation_id IS NOT NULL THEN f.yclients_operation_id::text
  WHEN x.yclients_operation_id IS NOT NULL THEN x.yclients_operation_id::text
  WHEN f.stock_document_id IS NOT NULL THEN 'ST-'||f.stock_document_id::text
  ELSE 'OP-'||f.id::text END`;
const VISIT_SERVICES_SQL = `CASE WHEN jsonb_typeof(rec.raw_payload->'services')='array' THEN rec.raw_payload->'services'
  WHEN jsonb_typeof(rec.services)='array' THEN rec.services ELSE '[]'::jsonb END`;
const SOLD_TYPE_SQL = `COALESCE(x.payload->>'sold_item_type',rev.raw_payload->'data'->>'sold_item_type',rev.raw_payload->>'sold_item_type')`;
const SOLD_ID_SQL = `COALESCE(x.payload->>'sold_item_id',rev.raw_payload->'data'->>'sold_item_id',rev.raw_payload->>'sold_item_id')`;
// The visit is context, not the sold item. External payments carry a precise
// sold_item reference; only unitemized journal visit payments use the whole visit.
// If a sold service has since left the visit, use its exact YClients identity in
// the local catalogue (including archived services), never all visit services.
const SERVICES_SQL = `CASE
  WHEN f.kind NOT IN ('visit_payment','bonus_redemption','payment_reversal','other_expense') OR f.stock_document_id IS NOT NULL THEN '[]'::jsonb
  WHEN x.id IS NOT NULL OR rev.id IS NOT NULL THEN CASE WHEN ${SOLD_TYPE_SQL}='service' THEN
    COALESCE((SELECT jsonb_agg(item) FROM jsonb_array_elements(${VISIT_SERVICES_SQL}) item
      WHERE item->>'id'=${SOLD_ID_SQL}),
      (SELECT jsonb_build_array(jsonb_build_object('id',sc.yclients_id::text,'title',sc.title))
       FROM service_catalog sc JOIN salons salon ON salon.id=sc.salon_id
       WHERE sc.salon_id=f.salon_id AND sc.yclients_id::text=${SOLD_ID_SQL}
         AND sc.yclients_company_id::text=salon.yclients_company_id::text
       ORDER BY sc.id DESC LIMIT 1),'[]'::jsonb) ELSE '[]'::jsonb END
  WHEN f.kind='other_expense' THEN '[]'::jsonb
  ELSE ${VISIT_SERVICES_SQL} END`;
const GOODS_SQL = `SELECT gc.id, gc.title FROM stock_movements sm
  JOIN yclients_goods_catalog gc ON gc.id=sm.good_row_id AND gc.salon_id=sm.salon_id
  WHERE f.kind IN ('goods_sale','certificate_sale','abonement_sale','manual_expense')
    AND sm.salon_id=f.salon_id AND sm.document_id=f.stock_document_id AND sm.deleted_at IS NULL
  UNION
  SELECT gc.id, COALESCE(gt.good_title,gc.title) FROM goods_transactions gt
  LEFT JOIN yclients_goods_catalog gc ON gc.salon_id=gt.salon_id AND gc.yclients_good_id=gt.good_id
  WHERE f.kind IN ('goods_sale','certificate_sale','abonement_sale','other_expense')
    AND gt.salon_id=f.salon_id AND gt.deleted_at IS NULL AND gt.yclients_txn_id::text=
    ${SOLD_ID_SQL}
    AND ${SOLD_TYPE_SQL}='goods_transaction'
  UNION
  SELECT NULL::bigint, btrim(x.payload->>'sold_item_title')
  WHERE f.status='cancelled' AND f.kind IN ('goods_sale','certificate_sale','abonement_sale','other_expense')
    AND ${SOLD_TYPE_SQL}='goods_transaction' AND ${SOLD_ID_SQL} ~ '^[1-9][0-9]{0,17}$'
    AND NULLIF(btrim(x.payload->>'sold_item_title'),'') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM goods_transactions historical_gt
      WHERE historical_gt.salon_id=f.salon_id AND historical_gt.deleted_at IS NULL
        AND historical_gt.yclients_txn_id::text=${SOLD_ID_SQL})`;
// Attribute pass refunds to their original tender regardless of the report dates.
// Keep the signed ledger untouched for actual balances and reconciliation.
const PASS_REVERSAL = `f.kind='payment_reversal' AND f.status='confirmed' AND EXISTS (
  SELECT 1 FROM finance_refunds fr JOIN finance_operations src
    ON src.salon_id=fr.salon_id AND src.id=fr.source_id
  WHERE fr.salon_id=f.salon_id AND fr.operation_id=f.id
    AND src.kind='abonement_sale' AND src.status='confirmed')`;
const ANALYTICS_JOIN = `CROSS JOIN LATERAL (
  SELECT CASE
    WHEN f.kind='abonement_sale' AND f.status='confirmed' THEN f.amount - COALESCE((
      SELECT SUM(fr.amount) FROM finance_refunds fr JOIN finance_operations payout
        ON payout.salon_id=fr.salon_id AND payout.id=fr.operation_id
      WHERE fr.salon_id=f.salon_id AND fr.source_id=f.id
        AND payout.kind='payment_reversal' AND payout.status='confirmed'
    ),0)
    WHEN ${PASS_REVERSAL} THEN 0
    ELSE f.amount END AS amount OFFSET 0
) analytic`;
const FROM_SQL = `FROM finance_operations f
  ${ANALYTICS_JOIN}
  LEFT JOIN clients c ON c.id=f.client_id AND c.salon_id=f.salon_id
  LEFT JOIN users u ON u.id=f.user_id AND u.salon_id=f.salon_id
  LEFT JOIN finance_manual_documents d ON d.id=f.manual_document_id AND d.salon_id=f.salon_id
  LEFT JOIN finance_external_operations x ON x.id=f.external_operation_id AND x.salon_id=f.salon_id
  LEFT JOIN revenue_operations rev ON rev.id=f.revenue_operation_id AND rev.salon_id=f.salon_id
  LEFT JOIN stock_documents sd ON sd.id=f.stock_document_id AND sd.salon_id=f.salon_id
  LEFT JOIN LATERAL (SELECT r.* FROM records r WHERE r.yclients_record_id=f.yclients_record_id AND r.salon_id=f.salon_id
    ORDER BY r.id DESC LIMIT 1) rec ON TRUE
  LEFT JOIN staff_members st ON st.salon_id=f.salon_id AND
    CASE WHEN d.staff_member_id IS NOT NULL THEN st.id=d.staff_member_id
    ELSE st.yclients_staff_id::text=COALESCE(x.payload->'master'->>'id',sd.master_staff_yc_id::text,rev.sold_by_yc_staff_id::text,
      rec.raw_payload->>'staff_id',rec.raw_payload->'staff'->>'id',rec.staff->>'id') END`;
// A finance payment can refer to one YClients line of a multi-item sale.
function saleLinesSql(scope) {
  return `WITH sale AS (
    SELECT f.salon_id, sd.id AS local_id, gt.document_id AS external_id, gt.yclients_txn_id AS line_id
    FROM finance_operations f
    LEFT JOIN stock_documents sd ON sd.salon_id=f.salon_id AND sd.id=f.stock_document_id AND sd.kind='sale'
    LEFT JOIN finance_external_operations x ON x.salon_id=f.salon_id AND x.id=f.external_operation_id
    LEFT JOIN revenue_operations rev ON rev.salon_id=f.salon_id AND rev.id=f.revenue_operation_id
    LEFT JOIN goods_transactions gt ON gt.salon_id=f.salon_id AND f.stock_document_id IS NULL
      AND ${SOLD_TYPE_SQL}='goods_transaction' AND gt.yclients_txn_id=CASE
        WHEN ${SOLD_ID_SQL} ~ '^[1-9][0-9]{0,17}$' THEN (${SOLD_ID_SQL})::bigint END
    WHERE f.salon_id=$1 AND f.id=$2 AND ${scope} AND f.kind IN ('goods_sale','certificate_sale','abonement_sale')
  )
  SELECT m.id, g.title, abs(m.qty) AS quantity, abs(m.cost) AS amount FROM sale
    JOIN stock_movements m ON m.salon_id=sale.salon_id AND m.document_id=sale.local_id AND m.deleted_at IS NULL
    LEFT JOIN yclients_goods_catalog g ON g.salon_id=m.salon_id AND g.id=m.good_row_id
  UNION ALL
  SELECT -a.line_no, a.type_snapshot->>'title', 1, a.cost FROM sale
    JOIN stock_sale_abonements a ON a.salon_id=sale.salon_id AND a.document_id=sale.local_id
  UNION ALL
  SELECT t.yclients_txn_id, t.good_title, abs(t.amount), abs(t.cost) FROM sale
    JOIN goods_transactions t ON t.salon_id=sale.salon_id AND t.deleted_at IS NULL
      AND ((sale.external_id>0 AND t.document_id=sale.external_id) OR t.yclients_txn_id=sale.line_id)
  ORDER BY 1`;
}
const ARTICLE_SOURCE_SQL = `CASE WHEN d.id IS NOT NULL THEN f.title
  ELSE COALESCE(NULLIF(x.payload->'expense'->>'title',''),NULLIF(rev.expense_title,'')) END`;
const SUPPLIER_NAME_SQL = `CASE WHEN f.amount<0 THEN COALESCE(NULLIF(x.payload->'supplier'->>'title',''),NULLIF(x.payload->'supplier'->>'name','')) END`;
const STAFF_RECIPIENT_SQL = `f.client_id IS NULL AND x.payload->'client'->>'id' IS NULL AND x.payload->'master'->>'id' IS NOT NULL`;
const PASS_ITEMS = `COALESCE((SELECT jsonb_agg(jsonb_build_object('type','abonement','id',a.type_id,
    'title',a.type_snapshot->>'title','quantity',1,'amount',a.cost) ORDER BY a.line_no)
    FROM stock_sale_abonements a WHERE a.salon_id=sd.salon_id AND a.document_id=sd.id),'[]'::jsonb)`;
const EXTRA_SELECT = `${DOCUMENT_SQL} AS document_number, d.article_code,
  COALESCE(${ARTICLE_SOURCE_SQL},f.title) AS article_title,
  COALESCE(d.recipient_type,CASE WHEN f.acquiring_counterparty_id IS NOT NULL THEN 'counterparty'
    WHEN c.id IS NOT NULL THEN 'client'
    WHEN ${SUPPLIER_NAME_SQL} IS NOT NULL THEN 'counterparty'
    WHEN ${STAFF_RECIPIENT_SQL} AND st.id IS NOT NULL THEN 'staff' END) AS recipient_type,
  COALESCE(d.counterparty_id,f.acquiring_counterparty_id,d.client_id,d.staff_member_id,c.id,
    CASE WHEN ${SUPPLIER_NAME_SQL} IS NULL AND ${STAFF_RECIPIENT_SQL} THEN st.id END) AS recipient_id,
  COALESCE(d.recipient_name,CASE WHEN f.acquiring_counterparty_id IS NOT NULL THEN f.comment END,
    c.name,${SUPPLIER_NAME_SQL},CASE WHEN ${STAFF_RECIPIENT_SQL} THEN st.name END) AS recipient_name,
  st.id AS staff_id, st.name AS staff_name, rec.visit_datetime AS visit_at,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('type','service','id',s->>'id','title',s->>'title'))
    FROM jsonb_array_elements(${SERVICES_SQL}) s),'[]'::jsonb) ||
  COALESCE((SELECT jsonb_agg(jsonb_build_object('type','goods','id',g.id,'title',g.title))
    FROM (${GOODS_SQL}) g),'[]'::jsonb) || ${PASS_ITEMS} AS items`;

// Opening is the verified branch total immediately before starts_at.
// Receipt cancellations take effect when cancelled, including payments predating the opening.
function branchBalanceSql(salon, until, lastId) {
  const purchase = "m.stock_document_id IS NOT NULL AND m.kind='manual_expense' AND m.origin='loyalpro' AND m.status='cancelled'";
  return `(SELECT o.amount + COALESCE((
    SELECT SUM(m.amount) FROM finance_operations m
    WHERE m.salon_id=o.salon_id AND m.transfer_id IS NULL AND m.method IN ('cash','card','other')
      AND (m.status='confirmed' OR (${purchase}))
      AND m.occurred_at>=o.starts_at AND (m.occurred_at,m.id)<=(${until},${lastId})
  ),0) - COALESCE((
    SELECT SUM(m.amount) FROM finance_operations m
    WHERE m.salon_id=o.salon_id AND ${purchase}
      AND GREATEST(m.updated_at,m.occurred_at)>=o.starts_at
      AND (GREATEST(m.updated_at,m.occurred_at),m.id)<=(${until},${lastId})
  ),0) FROM finance_branch_openings o WHERE o.salon_id=${salon} AND o.starts_at<=${until})`;
}
// Account totals are independent of list filters and use exact account identity.
function accountBalanceSql(salon, account, until, lastId) {
  const purchase = "m.stock_document_id IS NOT NULL AND m.kind='manual_expense' AND m.origin='loyalpro' AND m.status='cancelled'";
  return `(SELECT b.opening_amount + COALESCE((
    SELECT SUM(m.amount) FROM finance_operations m
    WHERE m.salon_id=b.salon_id AND m.account_id=b.account_id AND m.method IN ('cash','card','other')
      AND (m.status='confirmed' OR (${purchase}))
      AND m.occurred_at>=b.starts_at AND (m.occurred_at,m.id)<=(${until},${lastId})
  ),0) - COALESCE((
    SELECT SUM(m.amount) FROM finance_operations m
    WHERE m.salon_id=b.salon_id AND m.account_id=b.account_id AND ${purchase}
      AND GREATEST(m.updated_at,m.occurred_at)>=b.starts_at
      AND (GREATEST(m.updated_at,m.occurred_at),m.id)<=(${until},${lastId})
  ),0) FROM finance_cashboxes b WHERE b.salon_id=${salon} AND b.account_id=${account} AND b.starts_at<=${until})`;
}
module.exports = { PASS_REVERSAL, ANALYTICS_JOIN, PASS_ITEMS, saleLinesSql, branchBalanceSql, accountBalanceSql, DOCUMENT_SQL, SERVICES_SQL, GOODS_SQL, FROM_SQL, EXTRA_SELECT, ARTICLE_SOURCE_SQL };
