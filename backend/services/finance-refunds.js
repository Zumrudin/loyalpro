'use strict';

const { createHash } = require('crypto');
const { db, withTransaction } = require('../db');
const { FinanceInputError, positiveId, amountDecimal, paymentKey } = require('./finance-manual');
const cashboxes = require('./finance-cashboxes');
const stock = require('./stock/store');

const fail = (message, status = 400, code = 'validation') => { throw new FinanceInputError(message, status, code); };
const unavailable = message => fail(message, 409, 'refund_unavailable');
const scaled = (value, places) => {
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(places, '0'));
};
function decimal(value, places) {
  const digits = String(value).padStart(places + 1, '0');
  return digits.slice(0, -places) + '.' + digits.slice(-places);
}
const proportion = (value, qty, total) => (2n * value * qty + total) / (2n * total);
const delta = (value, already, qty, total) => proportion(value, already + qty, total) - proportion(value, already, total);

function normalize(body) {
  const { requestKey, reason, amount, lines, tenders } = body || {};
  if (typeof reason !== 'string' || !reason.trim() || reason.includes('\0') || reason.trim().length > 500)
    fail('Укажите причину возврата (до 500 символов).');
  if (lines != null && (!Array.isArray(lines) || !lines.length || lines.length > 200 || amount != null))
    fail('Укажите позиции для возврата.');
  const items = (lines || []).map(row => {
    const id = positiveId(row?.id);
    const qty = ['string', 'number'].includes(typeof row?.qty) ? String(row.qty).replace(',', '.') : '';
    if (!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/.test(qty) || scaled(qty, 4) <= 0n) fail('Укажите положительное количество.');
    return { id, qty: decimal(scaled(qty, 4), 4) };
  }).sort((a, b) => a.id - b.id);
  if (new Set(items.map(item => item.id)).size !== items.length) fail('Позиция указана несколько раз.');
  if (tenders != null && (!items.length || !Array.isArray(tenders) || tenders.length > 20)) fail('Проверьте суммы возврата по оплатам.');
  const payments = (tenders || []).map(row => ({ id: positiveId(row?.id), amount: amountDecimal(row?.amount) })).sort((a,b) => a.id-b.id);
  if (new Set(payments.map(item => item.id)).size !== payments.length) fail('Оплата указана несколько раз.');
  return { requestKey: paymentKey(requestKey), reason: reason.trim(), lines: items, amount: items.length ? null : amountDecimal(amount), payments };
}

async function source(q, salonId, id, locked = false) {
  const sql = 'SELECT * FROM finance_operations WHERE salon_id=$1 AND id=$2';
  let op = (await q(sql, [salonId, id])).rows[0];
  if (!op) fail('Операция не найдена.', 404, 'not_found');
  let document = null;
  if (op.stock_document_id) {
    document = (await q(`SELECT * FROM stock_documents WHERE salon_id=$1 AND id=$2${locked ? ' FOR UPDATE' : ''}`,
      [salonId, op.stock_document_id])).rows[0];
  }
  if (locked) op = (await q(sql + ' FOR UPDATE', [salonId, id])).rows[0];
  if (!op || op.status !== 'confirmed' || !['cash', 'card'].includes(op.method) || Number(op.amount) <= 0 || !op.account_id)
    unavailable('Для возврата нужна подтверждённая оплата с указанной кассой.');
  if (op.external_operation_id || op.revenue_operation_id || ['journal', 'yclients'].includes(op.origin))
    unavailable('Возврат по визиту или операции YCLIENTS оформляется в системе, которая приняла оплату.');
  if (op.manual_document_id && op.kind === 'manual_income' && op.origin === 'staff') return { document: null, lines: [], legs: [op] };
  if (['certificate_sale', 'abonement_sale'].includes(op.kind))
    unavailable('Для возврата сертификата или абонемента сначала проверьте остаток и погашение у ответственного за программу лояльности.');
  if (op.kind !== 'goods_sale' || op.origin !== 'loyalpro' || document?.kind !== 'sale' ||
      document.origin !== 'loyalpro' || document.status !== 'posted')
    unavailable('Для этой операции возврат через LoyalPro недоступен.');
  const { rows: [info] } = await q(`SELECT
    EXISTS(SELECT 1 FROM appointment_goods_codes WHERE salon_id=$1 AND document_id=$2) AS has_codes
    `, [salonId, document.id]);
  if (info.has_codes) unavailable('Продажа связана с кодом лояльности. Согласуйте возврат и состояние кода с ответственным за программу.');
  const { rows: legs } = await q(`SELECT * FROM finance_operations
    WHERE salon_id=$1 AND stock_document_id=$2 AND status<>'cancelled' ORDER BY id LIMIT 21${locked ? ' FOR UPDATE' : ''}`, [salonId, document.id]);
  if (!legs.length || legs.length > 20 || legs.some(leg => leg.kind !== 'goods_sale' || leg.origin !== 'loyalpro' ||
      leg.status !== 'confirmed' || !['cash','card'].includes(leg.method) || !leg.account_id || Number(leg.amount) <= 0 ||
      leg.external_operation_id != null || leg.revenue_operation_id != null) ||
      legs.reduce((sum,leg) => sum + scaled(leg.amount,2), 0n) !== scaled(document.total_cost,2))
    unavailable('Нужна полностью оплаченная продажа с подтверждёнными локальными проводками и указанными кассами.');
  const { rows: lines } = await q(`SELECT m.id,m.qty,m.qty_base,m.storage_id,m.good_row_id,m.unit_type,m.cost,m.cost_per_unit,m.discount,g.title,g.id AS catalog_id,
      g.loyalty_certificate_type_id,g.loyalty_abonement_type_id,COALESCE(prior.qty,0) AS returned
    FROM stock_movements m LEFT JOIN yclients_goods_catalog g ON g.salon_id=m.salon_id AND g.id=m.good_row_id
    LEFT JOIN LATERAL (
      SELECT SUM(l.qty) AS qty FROM finance_refund_lines l
      JOIN finance_refunds r ON r.salon_id=l.salon_id AND r.id=l.refund_id
      WHERE l.salon_id=m.salon_id AND l.movement_id=m.id AND r.source_document_id=$2
    ) prior ON TRUE
    WHERE m.salon_id=$1 AND m.document_id=$2 AND m.deleted_at IS NULL
    ORDER BY m.id LIMIT 201`, [salonId, document.id]);
  if (!lines.length || lines.length > 200 || lines.some(line => Number(line.qty) <= 0 || Number(line.qty_base) >= 0 ||
      line.catalog_id == null || line.cost == null || Number(line.cost) < 0 || line.loyalty_certificate_type_id != null || line.loyalty_abonement_type_id != null ||
      Number(line.returned) > Number(line.qty) || String(line.storage_id) !== String(document.storage_id)) ||
      lines.reduce((sum, line) => sum + scaled(line.cost, 2), 0n) !== scaled(document.total_cost, 2))
    unavailable('Не удалось однозначно определить товарные остатки или обязательства по продаже.');
  return { document, lines, legs };
}

async function remaining(q, op) {
  const { rows: [{ amount }] } = await q(`SELECT $3::numeric-COALESCE(SUM(amount),0) AS amount
    FROM finance_refunds WHERE salon_id=$1 AND source_id=$2`, [op.salon_id, op.id, op.amount]);
  return scaled(amount, 2);
}

function allocate(lines, selected) {
  const lookup = new Map(lines.map(line => [String(line.id), line]));
  return selected.map(item => {
    const line = lookup.get(String(item.id));
    if (!line) fail('Позиция не входит в исходную продажу.');
    const total = scaled(line.qty, 4), qty = scaled(item.qty, 4), prior = scaled(line.returned, 4);
    if (qty + prior > total) fail('Количество превышает доступный остаток возврата.', 409, 'refund_quantity');
    const base = delta(-scaled(line.qty_base, 4), prior, qty, total);
    if (base === 0n) fail('Количество меньше минимальной единицы склада.');
    return { ...line, returnQty: item.qty, base: decimal(base, 4), amount: delta(scaled(line.cost, 2), prior, qty, total) };
  });
}
async function preview(salonId, id) {
  const q = db.query;
  const { document, lines, legs } = await source(q, salonId, id);
  const available = await Promise.all(legs.map(op => remaining(q, op)));
  return { available: decimal(available.reduce((sum,cents)=>sum+cents,0n), 2), stock: !!document,
    tenders: legs.map((op,i)=>({ id:op.id, method:op.method, account:op.account_title, amount:decimal(available[i],2) })),
    lines: lines.map(line => ({
    id: line.id, title: line.title, quantity: decimal(scaled(line.qty, 4) - scaled(line.returned, 4), 4),
    originalQuantity: line.qty, returnedQuantity: line.returned, cost: line.cost,
  })) };
}

function allocation(cents, legs, capacities, payments) {
  if (legs.length === 1 && !payments.length) return [{ op:legs[0], amount:cents }];
  const allocations = payments.map(pay => {
    const index = legs.findIndex(op => String(op.id) === String(pay.id));
    const amount = scaled(pay.amount,2);
    if (index < 0 || amount > capacities[index]) fail('Сумма превышает остаток возврата по одной из оплат.',409,'refund_amount');
    return { op:legs[index], amount };
  });
  if (allocations.reduce((sum,pay)=>sum+pay.amount,0n) !== cents) fail('Суммы по оплатам должны совпадать с суммой возврата товаров.');
  return allocations;
}

function legKey(requestKey, opId, index) {
  if (!index) return requestKey;
  const hex = createHash('sha256').update(requestKey + '/' + opId).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

async function stockReturn(q, salonId, document, lines, amount, reason, at, userId) {
  const returned = await stock.insertDocument(q, salonId, { kind: 'return', origin: 'loyalpro', status: 'posted',
    storageId: document.storage_id, docDate: at, totalCost: amount, comment: reason, createdBy: userId });
  for (const line of lines) {
    await stock.insertMovement(q, salonId, { documentId: returned.id, goodRowId: line.good_row_id, storageId: line.storage_id,
      qty: line.returnQty, qtyBase: line.base, unitType: line.unit_type, costPerUnit: line.cost_per_unit,
      discount: line.discount, cost: decimal(line.amount, 2), source: 'loyalpro', occurredAt: at });
  }
  return returned.id;
}

async function refund(salonId, userId, id, body, access) {
  const input = normalize(body);
  const { payments, ...original } = input;
  const hash = createHash('sha256').update(JSON.stringify([id, payments.length ? input : original])).digest('hex');
  const result = await withTransaction(async client => {
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q, salonId);
    await cashboxes.actor(q, salonId, userId, access, 'refund');
    const { rows: [prior] } = await q('SELECT * FROM finance_refunds WHERE salon_id=$1 AND request_key=$2', [salonId, input.requestKey]);
    if (prior) {
      if (prior.request_hash !== hash) fail('Этот ключ уже использован для другого возврата.', 409, 'idempotency_conflict');
      const { rows: [total] } = prior.return_document_id ? await q(`SELECT SUM(amount) AS amount
        FROM finance_refunds WHERE salon_id=$1 AND return_document_id=$2`, [salonId,prior.return_document_id]) : {rows:[prior]};
      return { id: prior.operation_id, amount: total.amount, replayed: true };
    }
    const { document, lines, legs } = await source(q, salonId, id, true);
    if (!!document !== !!input.lines.length) fail(document ? 'Выберите позиции продажи.' : 'Укажите сумму возврата.');
    const items = allocate(lines, input.lines);
    const cents = document ? items.reduce((sum, line) => sum + line.amount, 0n) : scaled(input.amount, 2);
    const capacities = await Promise.all(legs.map(op=>remaining(q,op)));
    const available = capacities.reduce((sum,cents)=>sum+cents,0n);
    if (cents <= 0n || cents > available)
      fail('Сумма должна быть положительной и не превышать доступный остаток возврата.', 409, 'refund_amount');
    if (document && cents === available) {
      const quantities = new Map(items.map(item => [item.id, scaled(item.returnQty, 4)]));
      if (lines.some(line => (quantities.get(line.id) || 0n) + scaled(line.returned, 4) < scaled(line.qty, 4)))
        fail('Выберите все оставшиеся позиции, чтобы вернуть всю сумму и закрыть складские остатки возврата.', 409, 'refund_quantity');
    }
    const { rows: [{ now }] } = await q('SELECT NOW() AS now');
    const amount = decimal(cents, 2);
    const allocations = allocation(cents,legs,capacities,payments);
    const returnDocument = document ? await stockReturn(q, salonId, document, items, amount, input.reason, now, userId) : null;
    const first = await postReversals(q, {salonId,userId,now,allocations,document,returnDocument,
      reason:input.reason,requestKey:input.requestKey,hash});
    for (const line of items) {
      await q(`INSERT INTO finance_refund_lines(salon_id,refund_id,movement_id,qty) VALUES($1,$2,$3,$4)`,
        [salonId,first.refundId,line.id,line.returnQty]);
    }
    return { id: first.operationId, amount, replayed: false };
  });
  stock.invalidateBalances(salonId);
  return result;
}

// Caller locks the source payments and validates the refundable balance.
async function postReversals(q, {salonId,userId,now,allocations,document,returnDocument,reason,requestKey,hash,pass=false}) {
  let first;
  for (const [index, leg] of allocations.entries()) {
    const { op } = leg, legAmount = decimal(leg.amount,2);
    if (now < op.occurred_at) unavailable('Исходная продажа находится в будущем.');
    const account = pass && op.account_id == null ? { method:op.method, title:op.account_title }
      : await cashboxes.find(salonId, Number(op.account_id), q);
    if (account.method !== op.method) unavailable('Способ оплаты исходной кассы изменился.');
    await cashboxes.assertCanPostAt(q, salonId, op.account_id, now);
    const { rows: [saved] } = await q(`INSERT INTO finance_operations
      (salon_id,occurred_at,op_date,kind,method,amount,status,origin,account_id,account_title,stock_document_id,client_id,user_id,title,comment)
      VALUES($1,$2,($2::timestamptz AT TIME ZONE 'Europe/Moscow')::date,'payment_reversal',$3,-$4::numeric,
        'confirmed','loyalpro',$5,$6,$7,$8,$9,'Возврат оплаты',$10) RETURNING id`,
    [salonId,now,op.method,legAmount,op.account_id,account.title,returnDocument,op.client_id,userId,reason]);
    const { rows: [record] } = await q(`INSERT INTO finance_refunds
      (salon_id,source_id,operation_id,source_document_id,return_document_id,request_key,request_hash,amount)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [salonId,op.id,saved.id,document?.id ?? null,returnDocument,legKey(requestKey,op.id,index),hash,legAmount]);
    if (!first) first = { refundId:record.id, operationId:saved.id };
  }
  return first;
}

async function links(salonId, id) {
  const rows = await db.any(`SELECT source_id, operation_id, amount FROM finance_refunds
    WHERE salon_id=$1 AND (source_id=$2 OR operation_id=$2 OR source_document_id=(
      SELECT stock_document_id FROM finance_operations WHERE salon_id=$1 AND id=$2))
    ORDER BY id DESC LIMIT 50`, [salonId, id]);
  const source = rows.find(row => String(row.operation_id) === String(id));
  return { refundSourceId: source?.source_id ?? null,
    refunds: source ? [] : rows.map(row => ({ id: row.operation_id, amount: row.amount })) };
}

async function assertUnrefunded(q, salonId, { operationId = null, documentId = null }) {
  const { rows: [row] } = await q(`SELECT id FROM finance_refunds
    WHERE salon_id=$1 AND (source_id=$2 OR source_document_id=$3) LIMIT 1`, [salonId, operationId, documentId]);
  if (row) unavailable('Продажа уже связана с возвратом. Изменение или отмена недоступны.');
}

module.exports = { preview, refund, links, assertUnrefunded, postReversals };
