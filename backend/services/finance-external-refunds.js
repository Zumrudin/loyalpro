'use strict';

const { db, withTransaction } = require('../db');
const { FinanceInputError, amountDecimal, paymentKey, positiveId } = require('./finance-manual');
const cashboxes = require('./finance-cashboxes');

const fail = (message, status = 400, code = 'validation') => { throw new FinanceInputError(message,status,code); };
const text = (value,label) => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.trim().length > 500) fail(`Заполните поле «${label}» (до 500 символов).`);
  return value.trim();
};
async function getSource(q,salonId,id) {
  const { rows:[op] } = await q(`SELECT f.*,
    (f.kind IN ('certificate_sale','abonement_sale') OR EXISTS (
      SELECT 1 FROM appointment_goods_codes c WHERE c.salon_id=f.salon_id AND c.document_id=f.stock_document_id
    )) AS voucher
    FROM finance_operations f WHERE f.salon_id=$1 AND f.id=$2`, [salonId,id]);
  if (!op) fail('Операция не найдена.',404,'not_found');
  const external = op.voucher || op.external_operation_id != null || ['journal','yclients'].includes(op.origin);
  if (!external || op.status !== 'confirmed' || !['cash','card','other'].includes(op.method) || Number(op.amount) <= 0 || !op.account_id)
    fail('Для этой операции внешняя сверка возврата недоступна.',409,'refund_unavailable');
  return op;
}
async function status(salonId,id) {
  const op = await getSource(db.query,salonId,id);
  const rows = await db.any(`SELECT r.id,r.amount,r.reason,r.reversal_id AS "reversalId",r.voucher_before AS "voucherBefore",
    r.voucher_remaining AS "voucherRemaining",r.voucher_unit AS "voucherUnit",r.evidence,
    CASE WHEN r.closed_at IS NOT NULL THEN 'closed' WHEN r.verified_at IS NULL THEN 'pending'
      WHEN f.status='confirmed' AND f.amount=-r.amount THEN 'verified' ELSE 'needs_review' END AS status
    FROM finance_external_refund_requests r LEFT JOIN finance_operations f ON f.salon_id=r.salon_id AND f.id=r.reversal_id
    WHERE r.salon_id=$1 AND r.source_id=$2 ORDER BY r.id DESC LIMIT 50`, [salonId,id]);
  const { rows:[balance] } = await db.query(`SELECT $3::numeric-COALESCE(SUM(amount),0) AS available
    FROM finance_external_refund_requests WHERE salon_id=$1 AND source_id=$2 AND closed_at IS NULL`,[salonId,id,op.amount]);
  return { external:true, voucher:op.voucher, available:balance.available, rows };
}
async function open(salonId,userId,id,body) {
  const key = paymentKey(body?.requestKey), amount = amountDecimal(body?.amount), reason = text(body?.reason,'Причина');
  return withTransaction(async client=>{
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q,salonId);
    await cashboxes.actor(q,salonId,userId);
    const op = await getSource(q,salonId,id);
    const { rows:[prior] } = await q('SELECT * FROM finance_external_refund_requests WHERE salon_id=$1 AND request_key=$2',[salonId,key]);
    if (prior) {
      if (String(prior.source_id) !== String(id) || prior.amount !== amount || prior.reason !== reason)
        fail('Этот ключ уже использован для другого запроса.',409,'idempotency_conflict');
      return {id:prior.id,replayed:true};
    }
    const { rows:[cap] } = await q(`SELECT $3::numeric>=COALESCE(SUM(amount),0)+$4::numeric AS allowed
      FROM finance_external_refund_requests WHERE salon_id=$1 AND source_id=$2 AND closed_at IS NULL`, [salonId,id,op.amount,amount]);
    if (!cap.allowed) fail('Сумма превышает остаток доступного возврата.',409,'refund_amount');
    const { rows:[saved] } = await q(`INSERT INTO finance_external_refund_requests(salon_id,source_id,request_key,amount,reason,opened_by)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[salonId,id,key,amount,reason,userId]);
    return {id:saved.id,replayed:false};
  });
}
function voucherBalance(body) {
  const before = body?.voucherBefore, remaining = body?.voucherRemaining, unit = body?.voucherUnit;
  const valid = value => typeof value === 'string' && /^\d{1,9}(?:\.\d{1,4})?$/.test(value);
  if (!valid(before) || !valid(remaining) || Number(remaining)>Number(before) || !['money','sessions'].includes(unit) ||
      (unit==='sessions' && (!Number.isInteger(Number(before)) || !Number.isInteger(Number(remaining)))))
    fail('Укажите подтверждённый остаток до и после возврата.');
  return [before,remaining,unit];
}
async function verify(salonId,userId,id,requestId,body) {
  const reversalId = positiveId(body?.reversalId), evidence = text(body?.evidence,'Подтверждение');
  return withTransaction(async client=>{
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q,salonId);
    await cashboxes.actor(q,salonId,userId);
    const op = await getSource(q,salonId,id);
    const { rows:[request] } = await q(`SELECT * FROM finance_external_refund_requests
      WHERE salon_id=$1 AND source_id=$2 AND id=$3 FOR UPDATE`,[salonId,id,requestId]);
    if (!request) fail('Запрос не найден.',404,'not_found');
    if (request.closed_at) fail('Запрос закрыт.',409,'request_closed');
    const { rows:[reversal] } = await q(`SELECT f.*,x.payload->'expense'->>'title' AS external_article
      FROM finance_operations f LEFT JOIN finance_external_operations x ON x.salon_id=f.salon_id AND x.id=f.external_operation_id
      WHERE f.salon_id=$1 AND f.id=$2 FOR SHARE OF f`,[salonId,reversalId]);
    const sameVisit = op.yclients_record_id != null && op.yclients_record_id === reversal?.yclients_record_id;
    const sameClient = (op.client_id != null && op.client_id === reversal?.client_id) ||
      (op.yclients_client_id != null && op.yclients_client_id === reversal?.yclients_client_id);
    const localJournalReversal = reversal?.origin === 'journal' && reversal?.kind === 'payment_reversal' && !!reversal?.journal_operation_id;
    const mirroredReversal = reversal?.external_operation_id != null && (reversal?.kind === 'payment_reversal' || /^возврат(?:\s|$)/i.test(reversal?.external_article || ''));
    if (!reversal || reversal.status!=='confirmed' || reversal.method!==op.method || reversal.account_id!==op.account_id ||
        reversal.amount!=='-'+request.amount || reversal.occurred_at<op.occurred_at || (!localJournalReversal && !mirroredReversal) ||
        (op.yclients_record_id != null ? !sameVisit : !sameClient))
      fail('Выберите подтверждённый возврат с теми же данными продажи, кассой и суммой.',409,'reversal_mismatch');
    const balances = op.voucher ? voucherBalance(body) : [null,null,null];
    if (request.verified_at && String(request.reversal_id) === String(reversalId)) return {id:request.id,verified:true};
    if (request.verified_at) {
      const {rows:[current]}=await q('SELECT status,amount FROM finance_operations WHERE salon_id=$1 AND id=$2',[salonId,request.reversal_id]);
      if (current?.status==='confirmed' && current.amount==='-'+request.amount)
        fail('Запрос уже связан с действующим возвратом.',409,'already_verified');
    }
    const { rowCount } = await q(`UPDATE finance_external_refund_requests r SET reversal_id=$4,evidence=$5,verified_by=$6,
      voucher_before=$7,voucher_remaining=$8,voucher_unit=$9,verified_at=NOW(),
      prior_verifications=CASE WHEN r.verified_at IS NULL THEN r.prior_verifications ELSE r.prior_verifications || jsonb_build_array(
        jsonb_build_object('reversalId',r.reversal_id,'evidence',r.evidence,'verifiedBy',r.verified_by,'verifiedAt',r.verified_at,
          'voucherBefore',r.voucher_before,'voucherRemaining',r.voucher_remaining,'voucherUnit',r.voucher_unit)) END
      WHERE r.salon_id=$1 AND r.source_id=$2 AND r.id=$3 AND NOT EXISTS (
        SELECT 1 FROM finance_external_refund_requests other WHERE other.salon_id=$1 AND other.id<>r.id
          AND (other.reversal_id=$4 OR other.prior_verifications @> jsonb_build_array(jsonb_build_object('reversalId',$4::bigint)))
      )`,[salonId,id,requestId,reversalId,evidence,userId,...balances]);
    if (!rowCount) fail('Этот возврат уже связан с другим запросом.',409,'reversal_already_linked');
    return {id:request.id,verified:true};
  });
}
async function close(salonId,userId,id,requestId) {
  return withTransaction(async client=>{
    const q=client.query.bind(client);
    await cashboxes.lockTenant(q,salonId);
    await cashboxes.actor(q,salonId,userId);
    const { rows:[row] }=await q(`UPDATE finance_external_refund_requests SET closed_at=COALESCE(closed_at,NOW()),
      closed_by=COALESCE(closed_by,$4) WHERE salon_id=$1 AND source_id=$2 AND id=$3 AND reversal_id IS NULL RETURNING id`,
    [salonId,id,requestId,userId]);
    if(!row) fail('Закрыть можно только запрос без связанной проводки.',409,'request_not_pending');
    return {id:row.id,closed:true};
  });
}

module.exports={status,open,verify,close};
