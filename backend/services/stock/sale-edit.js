'use strict';

const { randomUUID } = require('crypto');
const { db } = require('../../db');
const { transaction } = require('./documents');
const store = require('./store');
const model = require('./model');
const passes = require('./sale-abonements');
const finance = require('../finance-ops');
const boxes = require('../finance-cashboxes');
const policy = require('../finance-access-policy');
const { FinanceInputError, operationTime, positiveId } = require('../finance-manual');
const { audit } = require('../finance-operation-changes');
const { saleAccount } = require('../finance-payment-defaults');
const { assertUnrefunded } = require('../finance-refunds');

const fail = (message, status = 400) => { throw new FinanceInputError(message, status, 'sale_edit'); };
const unavailable = () => fail('Продажа недоступна для изменения. Обновите список операций.', 409);
const forbidden = () => fail('Недостаточно прав для изменения продажи.', 403);
const canEdit = (user, access) => ['owner','admin','admin_cashier'].includes(user.role) &&
  (access ? policy.can(access,'view') && policy.can(access,'edit-sale') : user.role !== 'admin_cashier');
const moscowMinute = date => new Intl.DateTimeFormat('sv-SE', {
  timeZone:'Europe/Moscow', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
}).format(new Date(date)).replace(' ', 'T');

async function load(q, user, access, id, lock) {
  const s = user.salonId;
  if (!canEdit(user, access)) forbidden();
  let { rows:[doc] } = await q(`SELECT d.* FROM stock_documents d JOIN finance_operations f
    ON f.salon_id=d.salon_id AND f.stock_document_id=d.id
    WHERE d.salon_id=$1 AND f.id=$2 AND f.origin='loyalpro' AND f.status='confirmed'
    AND d.origin='loyalpro' AND d.kind='sale' AND d.status='posted'${lock ? ' FOR UPDATE OF d' : ''}`, [s,id]);
  // Selling a certificate without selecting a warehouse only creates the payment.
  if (!doc) {
    ({rows:[doc]} = await q(`SELECT f.gift_certificate_id,f.updated_at,f.amount AS total_cost,
      c.sold_at AS doc_date,c.staff_yc_id AS master_staff_yc_id,c.buyer_client_id AS client_id
      FROM finance_operations f JOIN gift_certificates c ON c.salon_id=f.salon_id AND c.id=f.gift_certificate_id
      WHERE f.salon_id=$1 AND f.id=$2 AND f.stock_document_id IS NULL AND c.storage_id IS NULL
      AND f.kind='certificate_sale' AND f.origin='loyalpro' AND f.status='confirmed'${lock ? ' FOR UPDATE OF f,c' : ''}`,[s,id]));
    if (!doc) unavailable();
  }
  const { rows:ops } = await q(`SELECT * FROM finance_operations WHERE salon_id=$1
    AND ${doc.id ? 'stock_document_id=$2' : 'id=$2'}
    AND status<>'cancelled' ORDER BY id${lock ? ' FOR UPDATE' : ''}`, [s,doc.id || id]);
  if (!ops.some(op => Number(op.id) === id)) unavailable();
  for (const op of ops) {
    boxes.assertScope(access,op.account_id,op.occurred_at);
    if (op.origin !== 'loyalpro' || op.status !== 'confirmed' || !['cash','card'].includes(op.method) ||
        op.external_operation_id || op.revenue_operation_id || Number(op.amount) <= 0) unavailable();
    await assertUnrefunded(q,s,{operationId:op.id,documentId:doc.id});
  }
  const blocked = doc.id && await q(`SELECT 1 FROM appointment_goods_codes WHERE salon_id=$1 AND document_id=$2
    UNION ALL SELECT 1 FROM appointment_goods_lines WHERE salon_id=$1 AND document_id=$2
    UNION ALL SELECT 1 FROM stock_movements m JOIN yclients_goods_catalog g ON g.salon_id=m.salon_id AND g.id=m.good_row_id
      WHERE m.salon_id=$1 AND m.document_id=$2 AND m.deleted_at IS NULL
      AND (g.loyalty_abonement_type_id IS NOT NULL OR g.loyalty_certificate_type_id IS NOT NULL)
    UNION ALL SELECT 1 FROM finance_fiscal_commands WHERE salon_id=$1 AND document_id=$2 LIMIT 1`, [s,doc.id]);
  if (blocked?.rows.length) unavailable();
  const sold = doc.id ? await passes.read(s,doc.id,q) : [];
  const fixed = sold.map(p => ({title:p.type_snapshot.title, qty:1, costPerUnit:Number(p.cost)}));
  const cert = !!doc.gift_certificate_id;
  const kind = cert ? 'certificate_sale' : sold.length ? 'abonement_sale' : 'goods_sale';
  if (ops.some(op => op.kind !== kind || !!op.gift_certificate_id !== cert) || sold.some(p => !p.pass_id)) unavailable();
  if (sold.length && !(await require('../abonement-access').getAbonementAccess(user,q)).sellAbonement) forbidden();
  if (cert) {
    const rights = await require('../certificate-access').getCertificateAccess(user,{query:q});
    if (!rights.sellCertificate || !rights.viewCertificates) forbidden();
    if (ops.length !== 1 || Number(ops[0].gift_certificate_id) !== Number(doc.gift_certificate_id) || sold.length) unavailable();
    const { rows:[item] } = await q(`SELECT type_snapshot FROM gift_certificates
      WHERE salon_id=$1 AND id=$2 AND NOT refunded${lock ? ' FOR UPDATE' : ''}`, [s,doc.gift_certificate_id]);
    if (!item) unavailable();
    fixed.push({title:item.type_snapshot.title, qty:1, costPerUnit:Number(doc.total_cost), certificateId:doc.gift_certificate_id});
  }
  const movements = doc.id ? (await store.listMovementsByDocument(s,doc.id,q)).filter(m => !m.deleted_at) : [];
  if ((cert && movements.length) || (!fixed.length && !movements.length) ||
      (user.role === 'admin_cashier' && movements.length)) unavailable();
  const lines = movements.map(m => ({goodRowId:Number(m.good_row_id),qty:Number(m.qty),unitType:Number(m.unit_type),
    costPerUnit:Number(m.cost_per_unit),discount:Number(m.discount)}));
  const version = [new Date(doc.updated_at).getTime(), ...ops.map(o => o.id + '.' + o.revision)].join('/');
  return {doc, ops, editor:{id,version,kind,lines,fixed,withoutWarehouse:!doc.id,storageId:doc.storage_id,staffYcId:doc.master_staff_yc_id,
    clientId:doc.client_id,recordId:doc.record_id,docDate:moscowMinute(doc.doc_date),comment:(cert ? ops[0].comment : doc.comment) || '',
    payments:ops.map(o => ({method:o.method,amount:Number(o.amount)}))}};
}

async function editor(user, access, id) {
  if (!canEdit(user,access)) return null;
  try { return (await load((sql,args) => db.query(sql,args),user,access,id,false)).editor; }
  catch (e) {
    if (e instanceof FinanceInputError) return null;
    throw e;
  }
}

async function save(user, access, id, b) {
  if (!canEdit(user,access)) forbidden();
  const { salonId:s, userId } = user;
  return transaction(s, async q => {
    await boxes.lockTenant(q,s);
    await boxes.actor(q,s,userId,access,'edit-sale');
    const { doc,ops,editor:e } = await load(q,user,access,id,true);
    if (b.version !== e.version) unavailable();
    const cert = !!doc.gift_certificate_id;
    if (typeof b.comment !== 'string' || b.comment.length > 1000 || b.comment.includes('\0')) fail('Проверьте комментарий.');
    if (!Array.isArray(b.lines) || b.lines.some(l => !l || typeof l !== 'object') || b.gift || b.certificates || b.abonements ||
        !Array.isArray(b.payments) || b.payments.length > 2 || (cert && b.payments.length !== 1) ||
        (e.fixed.length && b.unpaid) || ((cert || user.role === 'admin_cashier') && b.lines.length))
      fail('Проверьте состав и оплату продажи.');
    const date = operationTime(b.docDate);
    const sameMinute = moscowMinute(date) === e.docDate;
    if ((cert || user.role === 'admin_cashier') && !sameMinute) unavailable();
    if (Number(b.clientId) !== Number(doc.client_id) && (e.fixed.length || doc.record_id)) unavailable();
    const client = b.clientId == null && cert ? {} : await require('./sales').resolveClient(s,{clientId:positiveId(b.clientId)},q);
    const staff = b.masterStaffYcId == null ? null : positiveId(b.masterStaffYcId);
    if (staff !== Number(doc.master_staff_yc_id) && staff) {
      const choices = await require('../journal/reference-cache').getReference(s,'staff');
      if (!choices?.some(r => Number(r.id) === staff && !r.fired)) fail('Выберите сотрудника салона.');
    }
    if (e.fixed.length && doc.master_staff_yc_id && !staff) fail('Выберите сотрудника.');
    const storages = await store.listStorages(s,q);
    const goods = b.lines.length ? await store.listGoods(s,{},q) : [];
    const result = model.validateDocument({kind:'sale',lines:b.lines,storageId:b.storageId,clientId:client.id,
      phone:cert && !client.id,docDate:sameMinute ? doc.doc_date : date,comment:b.comment}, {
      hasAbonements:!!e.fixed.length,storages:storages.filter(r => r.is_active && r.for_sale),
      goods:new Map(goods.filter(g => !g.loyalty_abonement_type_id && !g.loyalty_certificate_type_id)
        .map(g => [Number(g.id),{stockActive:g.stock_active,unitEquals:g.unit_equals}]))});
    if (!result.ok) fail(result.errors[0]);
    const d = result.normalized;
    if (user.role === 'admin_cashier' && !cert) d.storageId = doc.storage_id;
    if (cert && !!doc.id !== !!d.storageId) fail('Проверьте склад продажи.');
    const total = e.fixed.reduce((n,l) => n + model.kop(l.costPerUnit),model.kop(d.totalCost));
    if (!Number.isSafeInteger(total) || total <= 0) fail('Проверьте итог продажи.');
    d.totalCost = total / 100;
    const check = model.validateSalePayments(b.payments,d.totalCost,{unpaid:b.unpaid});
    if (!check.ok) fail(check.errors[0]);
    if (b.payments.some(p => !Number.isFinite(p.amount) || model.kop(p.amount) <= 0 || model.kop(p.amount)/100 !== p.amount) ||
        new Set(b.payments.map(p => p.method)).size !== b.payments.length) fail('Проверьте суммы и способы оплаты.');
    for (const op of ops) {
      await boxes.assertCanPostAt(q,s,op.account_id,op.occurred_at);
      await audit(q,s,userId,op,'edit',doc);
    }
    if (cert) await q(`UPDATE gift_certificates SET staff_yc_id=$3,storage_id=$4,method=$5
      WHERE salon_id=$1 AND id=$2`,[s,doc.gift_certificate_id,staff,d.storageId,b.payments[0].method]);
    if (doc.id) {
      // Certificate documents use the header comment as their stock item title.
      await store.updateDocumentHeader(q,s,doc.id,cert ? {...d,comment:doc.comment} : d);
      await q(`UPDATE stock_documents SET master_staff_yc_id=$3,client_id=$4,yclients_client_id=$5
        WHERE salon_id=$1 AND id=$2`,[s,doc.id,staff,client.id,client.yclients_client_id]);
      await store.softDeleteDocumentMovements(q,s,doc.id);
      await require('./ledger').postDocument(q,s,{...d,id:doc.id,recordId:doc.record_id,masterStaffYcId:staff},d.lines);
    }
    for (const [i,p] of b.payments.entries()) {
      const prior = ops.find(op => op.method === p.method && op.account_id);
      let account = await saleAccount(s,p.method,q);
      if (!account && prior) {
        account = await boxes.find(s,Number(prior.account_id),q);
        if (account.method !== p.method) fail('Способ оплаты не соответствует кассе.');
      }
      if ((cert || ops.some(op => op.account_id)) && !account) account = await require('../certificate-finance').certificateAccount(q,s,p.method);
      boxes.assertScope(access,account?.id,d.docDate);
      await boxes.assertCanPostAt(q,s,account?.id,d.docDate);
      const payment = {salonId:s,userId,stockDocumentId:doc.id,kind:e.kind,method:p.method,amount:p.amount,
        account,clientId:client.id,ycClientId:client.yclients_client_id,occurredAt:d.docDate,comment:d.comment};
      if (ops[i]) await finance.reviseSalePayment(q,s,ops[i],payment);
      else await finance.recordStockSalePayment(q,{...payment,opId:randomUUID()});
    }
    if (ops.length > b.payments.length) await finance.cancelStaffOperations(q,s,ops.slice(b.payments.length).map(op => op.id));
    if (!doc.id) return {paymentStatus:'paid',paidAmount:d.totalCost,outstandingAmount:0};
    return {id:doc.id,...await store.salePaymentSummary(q,s,doc.id,d.totalCost,'posted')};
  });
}
module.exports = {editor,save};
