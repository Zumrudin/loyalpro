'use strict';

const { db } = require('../db');
const { ARTICLES } = require('./finance-manual');

const title = ARTICLES.find(article => article.id === 'acquiring').title;
const LOCAL_INCOME = new Set(['manual_income', 'goods_sale', 'certificate_sale', 'abonement_sale']);

// Only locally authored card income can originate a fee. Journal and mirror
// sources may already have an independently posted expense from YClients.
const localSource = row => row && (row.manual_document_id != null || row.stock_document_id != null ||
  (row.kind === 'certificate_sale' && row.gift_certificate_id != null)) &&
  ['staff', 'loyalpro'].includes(row.origin) && row.external_operation_id == null && row.revenue_operation_id == null;

async function cancel(q, row) {
  await q(`UPDATE finance_operations SET status='cancelled',updated_at=NOW()
    WHERE salon_id=$1 AND acquiring_source_id=$2 AND status<>'cancelled'`, [row.salon_id, row.id]);
}

// The source row has already been inserted or locked for update by the caller.
// Snapshot even a zero rate, so enabling acquiring later has no retroactive effect.
async function sync(q, row, { changed = false } = {}) {
  if (!localSource(row)) return;
  if (!row.account_id || row.method !== 'card' || !LOCAL_INCOME.has(row.kind) || Number(row.amount) <= 0 || row.status !== 'confirmed') {
    if (changed) await cancel(q, row);
    return;
  }
  await q(`INSERT INTO finance_acquiring_snapshots(salon_id,source_id,account_id,percent,bank,counterparty_id)
    SELECT $1,$2,$3,COALESCE(b.acquiring_percent,0),COALESCE(c.name,b.acquiring_bank,''),c.id
    FROM (SELECT 1) AS seed LEFT JOIN finance_cashboxes b
      ON b.salon_id=$1 AND b.account_id=$3 AND b.method='card'
    LEFT JOIN LATERAL (
      SELECT id,name FROM finance_counterparties WHERE salon_id=$1 AND id=b.acquiring_counterparty_id AND is_active FOR SHARE
    ) c ON TRUE
    ON CONFLICT(salon_id,source_id,account_id) DO NOTHING`, [row.salon_id, row.id, row.account_id]);
  const { rows: [{ eligible }] } = await q(`WITH expected AS (
    SELECT f.salon_id,f.id,f.occurred_at,f.op_date,f.account_id,f.account_title,f.user_id,r.bank,r.counterparty_id,
      ROUND(f.amount*r.percent/100,2) AS amount
    FROM finance_operations f JOIN finance_acquiring_snapshots r
      ON r.salon_id=f.salon_id AND r.source_id=f.id AND r.account_id=f.account_id
    WHERE f.salon_id=$1 AND f.id=$2
  ), posted AS (
    INSERT INTO finance_operations
      (salon_id,acquiring_source_id,occurred_at,op_date,kind,method,amount,status,origin,account_id,account_title,user_id,title,comment,acquiring_counterparty_id)
    SELECT salon_id,id,occurred_at,op_date,'manual_expense','card',-amount,
      'confirmed','loyalpro',account_id,account_title,user_id,$3,bank,counterparty_id FROM expected WHERE amount>0
    ON CONFLICT(salon_id,acquiring_source_id) WHERE acquiring_source_id IS NOT NULL DO UPDATE SET
      occurred_at=EXCLUDED.occurred_at,op_date=EXCLUDED.op_date,amount=EXCLUDED.amount,
      status=EXCLUDED.status,account_id=EXCLUDED.account_id,account_title=EXCLUDED.account_title,
      user_id=EXCLUDED.user_id,comment=EXCLUDED.comment,acquiring_counterparty_id=EXCLUDED.acquiring_counterparty_id,updated_at=NOW()
    WHERE (finance_operations.occurred_at,finance_operations.amount,finance_operations.status,
      finance_operations.account_id,finance_operations.account_title,finance_operations.user_id,finance_operations.comment,finance_operations.acquiring_counterparty_id)
      IS DISTINCT FROM (EXCLUDED.occurred_at,EXCLUDED.amount,EXCLUDED.status,
      EXCLUDED.account_id,EXCLUDED.account_title,EXCLUDED.user_id,EXCLUDED.comment,EXCLUDED.acquiring_counterparty_id)
  ) SELECT EXISTS (SELECT 1 FROM expected WHERE amount>0) AS eligible`, [row.salon_id, row.id, title]);
  if (!eligible && changed) await cancel(q, row);
}

async function links(salonId, operationId) {
  const links = await db.oneOrNone(`SELECT op.acquiring_source_id AS source_id, fee.id AS fee_id
    FROM finance_operations op LEFT JOIN finance_operations fee
      ON fee.salon_id=op.salon_id AND fee.acquiring_source_id=op.id
    WHERE op.salon_id=$1 AND op.id=$2`, [salonId, operationId]);
  return { acquiringSourceId: links?.source_id ?? null, acquiringFeeId: links?.fee_id ?? null };
}

module.exports = { sync, links };
