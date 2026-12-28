'use strict';

const {createHash} = require('node:crypto');
const {FinanceInputError, paymentKey} = require('../finance-manual');
const cashboxes = require('../finance-cashboxes');
const financePolicy = require('../finance-access-policy');
const {postReversals} = require('../finance-refunds');
const stock = require('../stock/store');
const passes = require('./store');
const rules = require('./rules');
const {todayMsk} = require('../../utils/period');

const fail = message => { throw new FinanceInputError(message,409,'refund_unavailable'); };
const cents = value => Math.round(Number(value)*100);
const fingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const forbidden = () => { throw new FinanceInputError('Недостаточно прав для операции.',403,'forbidden'); };

function calculate(cost, uses) {
  let left = cents(cost);
  const lines = uses.map(row => {
    const quantity = Number(row.quantity), unit = cents(row.price_min);
    if (!Number.isSafeInteger(quantity) || quantity<=0 || !Number.isSafeInteger(unit*quantity) ||
        unit<=0 || (row.price_max!=null && cents(row.price_max)!==unit))
      fail('Для списанной услуги нет однозначной полной цены. Проверьте прайс.');
    left -= unit*quantity;
    return {serviceId:row.id,title:row.title,quantity,price:unit/100,total:unit*quantity/100};
  });
  if (left<=0) fail('Суммы к возврату нет. Стоимость процедур по прайсу покрывает стоимость абонемента.');
  return {cost:Number(cost),lines,amount:left/100};
}

// Preview and confirmation use the same pricing and source payment checks.
async function processRefund(client,salonId,userId,id,body,access) {
  const q = client.query.bind(client);
  const requestKey = body ? paymentKey(body.requestId) : null;
  if (requestKey) await cashboxes.lockTenant(q,salonId);
  const actor = await q(`SELECT id FROM users WHERE salon_id=$1 AND id=$2
    AND is_active=TRUE AND role IN ('owner','admin','admin_cashier') FOR SHARE`,[salonId,userId]);
  if (!actor.rowCount) forbidden();
  if (requestKey) {
    const {rows:[prior]} = await q('SELECT pass_id,actor_id,payload FROM abonement_events WHERE salon_id=$1 AND request_id=$2',[salonId,requestKey]);
    if (prior) {
      if (prior.pass_id!==id || prior.actor_id!==userId || prior.payload.kind!=='refund' || prior.payload.version!==body.version)
        fail('Ключ уже использован для другой операции.');
      if (financePolicy.scoped(access)) {
        const {rows:payments} = await q(`SELECT account_id,occurred_at FROM finance_operations
          WHERE salon_id=$1 AND stock_document_id=$2 AND kind='abonement_sale' AND status='confirmed'`,[salonId,prior.payload.stockDocumentId]);
        if (!payments.length) forbidden();
        for (const payment of payments) cashboxes.assertScope(access,payment.account_id,payment.occurred_at);
      }
      return {id,amount:prior.payload.amount,replayed:true};
    }
  }
  const {rows:[doc]} = await q(`SELECT d.*,a.cost FROM stock_sale_abonements a
    JOIN stock_documents d ON d.salon_id=a.salon_id AND d.id=a.document_id
    WHERE a.salon_id=$1 AND a.pass_id=$2 AND d.kind='sale' AND d.origin='loyalpro' AND d.status='posted'
    FOR UPDATE OF d`,[salonId,id]);
  if (!doc) fail('Для возврата нужна оплаченная продажа абонемента в LoyalPro.');
  const {rows:[pass]} = await q(`SELECT p.*,c.name FROM abonement_passes p
    JOIN clients c ON c.salon_id=p.salon_id AND c.id=p.client_id
    WHERE p.salon_id=$1 AND p.id=$2 AND p.client_id=$3 FOR UPDATE OF p`,[salonId,id,doc.client_id]);
  if (!pass || pass.state.cancelled) fail('Абонемент уже аннулирован или недоступен.');
  const {rows:payments} = await q(`SELECT f.*,now() AS now,
    f.amount-COALESCE((SELECT SUM(r.amount) FROM finance_refunds r WHERE r.salon_id=f.salon_id AND r.source_id=f.id),0) AS available
    FROM finance_operations f WHERE f.salon_id=$1 AND f.stock_document_id=$2 AND f.status<>'cancelled'
    ORDER BY f.id DESC FOR UPDATE OF f`,[salonId,doc.id]);
  for (const payment of payments) cashboxes.assertScope(access,payment.account_id,payment.occurred_at);
  const {rows:uses} = await q(`WITH used AS (
    SELECT (payload->>'serviceId')::int AS service_id, SUM((payload->>'quantity')::bigint) AS quantity
    FROM abonement_events e WHERE e.salon_id=$1 AND e.pass_id=$2 AND e.payload->>'kind'='use'
      AND (NOT (payload ? 'recordId') OR EXISTS (SELECT 1 FROM abonement_visit_uses a
        WHERE a.salon_id=e.salon_id AND a.pass_id=e.pass_id AND a.event_id=e.id)) GROUP BY 1
  ) SELECT u.quantity,s.id,s.title,s.price_min,s.price_max FROM used u
    LEFT JOIN LATERAL (SELECT id,title,price_min,price_max FROM service_catalog
      WHERE salon_id=$1 AND id=u.service_id AND active FOR SHARE) s ON true ORDER BY u.service_id`,[salonId,id]);
  const future = await q(`SELECT 1 FROM abonement_visit_uses
    WHERE salon_id=$1 AND pass_id=$2 AND visit_at>now() LIMIT 1`,[salonId,id]);
  if (future.rowCount) fail('Есть списание за будущий визит. Проверьте его до возврата.');
  if (!payments.length || payments.some(p=>p.kind!=='abonement_sale' || p.origin!=='loyalpro' ||
      p.status!=='confirmed' || !['cash','card'].includes(p.method) || p.client_id!==doc.client_id ||
      p.occurred_at>p.now || cents(p.amount)<=0 || cents(p.available)<0) ||
      payments.reduce((sum,p)=>sum+cents(p.amount),0)!==cents(doc.total_cost))
    fail('Проверьте полную оплату продажи и дату платежей.');
  const quote = calculate(doc.cost,uses);
  let left = cents(quote.amount);
  const allocations = [];
  for (const op of payments) {
    const amount = Math.min(left,cents(op.available));
    if (amount>0) allocations.push({op,amount:BigInt(amount)});
    left -= amount;
  }
  if (left) fail('Сумма превышает доступный остаток оплаты.');
  const tenders = allocations.map(({op,amount})=>({id:op.id,method:op.method,account:op.account_title,amount:Number(amount)/100}));
  const version = fingerprint([salonId,id,doc.id,pass.state,quote,tenders]);
  if (!requestKey) return {...quote,version,tenders,number:pass.number,title:pass.state.type.title,clientName:pass.name};
  if (body.version!==version) fail('Расчёт изменился. Откройте возврат заново.');
  const reason = 'Возврат абонемента № '+pass.number;
  const now = payments[0].now;
  const returned = await stock.insertDocument(q,salonId,{kind:'return',status:'posted',storageId:doc.storage_id,
    clientId:doc.client_id,docDate:now,totalCost:quote.amount,comment:reason,createdBy:userId});
  await postReversals(q,{salonId,userId,now,allocations,document:doc,returnDocument:returned.id,
    reason,requestKey,hash:fingerprint([requestKey,version,userId]),pass:true});
  const state = rules.apply(pass.state,{kind:'cancel'},todayMsk());
  state.remaining = Object.fromEntries(Object.keys(state.remaining).map(key=>[key,0]));
  state.refundDocumentId = returned.id;
  await q('UPDATE abonement_passes SET state=$3 WHERE salon_id=$1 AND id=$2',[salonId,id,state]);
  // The financial history remains intact. Close the sale only after its last line is returned.
  const remaining = await q(`SELECT 1 FROM stock_movements WHERE salon_id=$1 AND document_id=$2 AND deleted_at IS NULL
    UNION ALL SELECT 1 FROM stock_sale_abonements a
      LEFT JOIN abonement_passes p ON p.salon_id=a.salon_id AND p.id=a.pass_id
      WHERE a.salon_id=$1 AND a.document_id=$2 AND p.state->>'refundDocumentId' IS NULL LIMIT 1`,[salonId,doc.id]);
  if (!remaining.rowCount) await stock.cancelDocument(q,salonId,doc.id,reason);
  await passes.recordEvent(client,salonId,id,userId,{kind:'refund',...quote,version,
    stockDocumentId:doc.id,returnDocumentId:returned.id},requestKey);
  return {id,amount:quote.amount};
}

module.exports = {calculate,processRefund};
