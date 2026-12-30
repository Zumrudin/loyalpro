'use strict';
const crypto = require('crypto');
const { db } = require('../../db');
const store = require('./store');
const ledger = require('./ledger');
const m = require('./model');
const { saleAccount } = require('../finance-payment-defaults');
async function paymentAccount(q,salonId,method) {
  try { return await saleAccount(salonId,method,q); }
  catch (error) {
    if (error.status && error.code) m.fail(error.message,error.status,error.code);
    throw error;
  }
}

const { transaction } = require('./documents');
const finOps = require('../finance-ops');
const appointmentGoods = require('./appointment-goods');
const saleAbonements = require('./sale-abonements');
const { normalizePhoneKey } = require('../agent-gate');
const validId = v => ['number', 'string'].includes(typeof v) && Number.isSafeInteger(Number(v)) && Number(v) > 0;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = v => typeof v === 'string' && UUID_RE.test(v);
const validation = errors => m.fail(errors[0], 400, 'validation', { errors });
function abonementPhoneKey(raw) {
  if (typeof raw !== 'string' || raw.length > 40 || !/^\+?[\d\s().-]+$/.test(raw.trim())) return '';
  const phone = raw.trim().startsWith('+') ? raw.replace(/\D/g, '') : normalizePhoneKey(raw);
  return /^[1-9]\d{6,14}$/.test(phone) ? phone : '';
}

async function resolveClient(salonId, body, q = (sql, args) => db.query(sql, args)) {
  let rows;
  if (body.clientId != null) {
    if (!validId(body.clientId)) validation(['Некорректный id клиента.']);
    rows = (await q('SELECT id, yclients_client_id FROM clients WHERE salon_id=$1 AND id=$2', [salonId, Number(body.clientId)])).rows;
  } else {
    const phone = normalizePhoneKey(body.phone);
    if (!/^7\d{10}$/.test(phone)) validation(['Некорректный телефон.']);
    // Сначала точные формы номера (индекс idx_clients_salon_phone), суффикс — только запасной путь (как client-summary.js).
    const p10 = phone.slice(-10);
    rows = (await q('SELECT id, yclients_client_id FROM clients WHERE salon_id=$1 AND phone = ANY($2::text[]) LIMIT 2',
      [salonId, [`+7${p10}`, `7${p10}`, `8${p10}`, p10]])).rows;
    if (!rows.length) rows = (await q(`SELECT id, yclients_client_id FROM clients WHERE salon_id=$1
      AND RIGHT(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=$2 LIMIT 2`, [salonId, p10])).rows;
    if (rows.length > 1) m.fail('Найдено несколько клиентов. Выберите клиента.', 409, 'ambiguous_client');

  }
  if (!rows[0]) m.fail('Клиент не найден.', 404, 'client_not_found');
  return rows[0];
}

async function resolveAbonementClient(q, salonId, clientId, phone) {
  if (phone === null) {
    const { rows: [client] } = await q(`SELECT id,yclients_client_id,phone FROM clients
      WHERE salon_id=$1 AND id=$2 FOR SHARE`, [salonId, clientId]);
    if (!client) m.fail('Клиент не найден.', 404, 'client_not_found');
    if (!abonementPhoneKey(client.phone)) validation(['У клиента должен быть указан телефон.']);
    return client;
  }
  const aliases = /^7\d{10}$/.test(phone) ? ['8' + phone.slice(1), phone.slice(1)] : [];
  const { rows } = await q(`SELECT id,yclients_client_id,phone FROM clients WHERE salon_id=$1
    AND ($2::int IS NULL OR id=$2)
    AND (regexp_replace(phone,'\\D','','g')=$3 OR
      (ltrim(phone) NOT LIKE '+%' AND regexp_replace(phone,'\\D','','g')=ANY($4::text[])))
    LIMIT 2 FOR SHARE`, [salonId, clientId ?? null, phone, aliases]);
  if (rows.length > 1) m.fail('Найдено несколько клиентов. Выберите клиента.', 409, 'ambiguous_client');
  if (!rows[0]) {
    if (clientId != null) m.fail('Телефон не совпадает с карточкой выбранного клиента.', 409, 'client_phone_mismatch');
    m.fail('Клиент не найден.', 404, 'client_not_found');
  }
  return rows[0];
}

function createRequestHash({ userId, body, normalized, lines, client, abonements = [] }) {
  const canonical = {
    userId: Number(userId), clientId: Number(client.id), ycClientId: client.yclients_client_id == null ? null : Number(client.yclients_client_id),
    storageId: normalized.storageId, recordId: body.recordId == null ? null : Number(body.recordId),
    masterStaffYcId: body.masterStaffYcId == null ? null : Number(body.masterStaffYcId),
    docDate: body.docDate == null ? null : normalized.docDate.toISOString(), comment: normalized.comment,
    gift: body.gift === true, unpaid: body.unpaid === true,
    totalCost: normalized.totalCost,
    lines: lines.map(l => ({ goodRowId: l.goodRowId, qty: l.qty, unitType: l.unitType,
      costPerUnit: l.costPerUnit, discount: l.discount, cost: l.cost, qtyBase: l.qtyBase,
      unitUnknown: l.unitUnknown, comment: l.comment })),
    payments: (body.payments || []).map(p => ({ method: p.method, amountKop: m.kop(p.amount) })),
  };
  if (abonements.length) canonical.abonements = abonements;
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function saleResponse(q, salonId, doc, lines, warnings, hasAbonements) {
  const payments = await store.listDocumentPayments(salonId, doc.id, q);
  const summary = await store.salePaymentSummary(q, salonId, doc.id, doc.total_cost ?? doc.totalCost, doc.status);
  const sold = hasAbonements ? saleAbonements.response(await saleAbonements.read(salonId, doc.id, q)) : {};
  return { ...doc, lines, payments, warnings, ...summary, ...sold };
}

function paymentErrors(body, total) {
  const { errors } = m.validateSalePayments(body.payments, total, { gift: body.gift, unpaid: body.unpaid });
  if (body.gift === true && m.kop(total) !== 0) errors.push('Итог подарка должен быть нулевым.');
  return errors;
}

async function create(salonId, userId, body, options = {}) {
  if (body?.certificates === undefined) return createStock(salonId, userId, body, options);
  if (!options.authorizeCertificate) m.fail('Нет права продавать сертификаты.', 403);
  if (!validUuid(body.requestId)) validation(['requestId: UUID.']);
  const cart = require('./sale-certificates').prepare(body);
  const checkout = async (q, post) => {
    const access = await options.authorizeCertificate(q);
    if (!access?.sellCertificate || !access.viewCertificates) m.fail('Нет права продавать сертификаты.', 403);
    const doc = post ? await post(q) : null;
    try {
      return await cart.issue(q, salonId, userId, access, doc);
    } catch (e) {
      if ([400,403,404,409].includes(e.status)) m.fail(e.message, e.status, 'certificate_sale');
      throw e;
    }
  };
  if (!cart.mixed) return transaction(salonId, q => checkout(q));
  return createStock(salonId, userId, cart.stockBody, options, checkout, cart.hash);
}

async function createStock(salonId, userId, body, { authorizeAbonement, paidAbonementsOnly = false }, checkout, checkoutHash) {
  const b = body || {};
  const abonements = saleAbonements.requested(b.abonements);
  const hasAbonements = abonements.length > 0;
  if (paidAbonementsOnly && (!hasAbonements || b.lines?.length || b.gift === true || b.unpaid === true))
    m.fail('Доступна оплата продажи только абонементов.', 403, 'forbidden');
  if (hasAbonements) await authorizeAbonement?.();
  const phone = paidAbonementsOnly ? null : abonementPhoneKey(b.phone);
  const [storages, goods] = paidAbonementsOnly ? [[], []] : await Promise.all([store.listStorages(salonId), store.listGoods(salonId)]);
  const result = m.validateDocument({ ...b, kind: 'sale', docDate: b.docDate ?? new Date(),
    lines: Array.isArray(b.lines) ? b.lines.map(l => l || {}) : b.lines }, {
    hasAbonements,
    storages: storages.filter(s => s.is_active).map(s => ({ id: s.id, forSale: s.for_sale, forService: s.for_service })),
    goods: new Map(goods.map(g => [Number(g.id), { stockActive: g.stock_active, unitEquals: g.unit_equals }])) });
  for (const key of ['storageId', 'clientId', 'masterStaffYcId', 'recordId']) {
    if (((key === 'storageId' && !hasAbonements) || b[key] != null) && !validId(b[key])) result.errors.push(`Некорректный ${key}.`);
  }
  if (paidAbonementsOnly && !validId(b.clientId)) result.errors.push('Выберите клиента.');
  if (hasAbonements && !paidAbonementsOnly && !phone) result.errors.push('Укажите телефон клиента.');
  if (hasAbonements && b.clientId != null && Number(b.clientId) > 2147483647) result.errors.push('Некорректный id клиента.');
  if (hasAbonements && b.lines != null && !Array.isArray(b.lines)) result.errors.push('Ожидается список товаров.');
  if (hasAbonements && !b.masterStaffYcId) result.errors.push('Выберите сотрудника.');
  if (hasAbonements && !b.requestId) result.errors.push('requestId: UUID.');
  if (b.gift != null && typeof b.gift !== 'boolean') result.errors.push('gift: true или false.');
  if (b.unpaid != null && typeof b.unpaid !== 'boolean') result.errors.push('unpaid: true или false.');
  if (b.requestId != null && !validUuid(b.requestId)) result.errors.push('requestId: UUID.');
  if (b.payments != null && !Array.isArray(b.payments)) result.errors.push('Ожидается список оплат.');
  if (!hasAbonements) result.errors.push(...paymentErrors(b, result.normalized.totalCost));
  if (hasAbonements && Array.isArray(b.payments) && b.payments.some(p => !m.PAY_METHODS.includes(p?.method) ||
      !['number', 'string'].includes(typeof p.amount) || !Number.isSafeInteger(m.kop(p.amount)) || m.kop(p.amount) <= 0))
    result.errors.push('Укажите положительную сумму оплаты наличными или картой.');
  if (result.errors.length) validation(result.errors);
  const certificateGoods = new Set(goods.filter(g => g.loyalty_certificate_type_id != null).map(g => Number(g.id)));
  if (result.normalized.lines.some(line => certificateGoods.has(line.goodRowId)))
    validation(['Для продажи сертификата выберите тип и укажите код.']);
  if (!hasAbonements && authorizeAbonement) {
    const passGoods = new Set(goods.filter(good => good.loyalty_abonement_type_id != null).map(good => Number(good.id)));
    if (result.normalized.lines.some(line => passGoods.has(line.goodRowId))) await authorizeAbonement();
  }
  if (b.masterStaffYcId != null) {
    const staff=await require('../journal/reference-cache').getReference(salonId,'staff');
    if (!Array.isArray(staff) || !staff.some(s=>Number(s?.id)===Number(b.masterStaffYcId)&&!s.fired)) validation(['Сотрудник не найден в салоне.']);
  }
  const { lines, ...normalized } = result.normalized;
  const goodsClient = hasAbonements ? null : await resolveClient(salonId, b);
  const requestId = b.requestId ? b.requestId.toLowerCase() : null;
  const post = async q => {
    if (requestId) await q('SELECT pg_advisory_xact_lock($1, hashtext($2))', [salonId, requestId]);
    const client = goodsClient || await resolveAbonementClient(q, salonId, b.clientId, phone);
    let requestHash = requestId ? createRequestHash({ userId, body: b, normalized, lines, client, abonements }) : null;
    if (checkoutHash) requestHash = crypto.createHash('sha256').update(requestHash + checkoutHash).digest('hex');
    if (requestId) {
      const existing = await store.documentByRequestId(salonId, requestId, q);
      if (existing) {
        if (existing.request_hash !== requestHash) m.fail('requestId уже использован с другими данными.', 409, 'idempotency_conflict');
        return saleResponse(q, salonId, existing, lines, result.warnings, hasAbonements);
      }
    }
    let passLines = [];
    let totalCost = normalized.totalCost;
    if (hasAbonements) {
      const priced = await saleAbonements.price(q, salonId, abonements);
      passLines = priced.lines;
      const totalKop = m.kop(totalCost) + priced.totalKop;
      if (!Number.isSafeInteger(totalKop) || totalKop > saleAbonements.MAX_SALE_KOP)
        validation(['Итог продажи превышает допустимую сумму.']);
      totalCost = totalKop / 100;
      if (totalCost <= 0 && b.gift !== true) validation(['Итог продажи равен нулю — отметьте «подарок» или укажите цену.']);
      const errors = paymentErrors(b, totalCost);
      if (errors.length) validation(errors);
    }
    if (b.recordId != null) {
      const r = (await q('SELECT id, client_id, yclients_client_id FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, Number(b.recordId)])).rows[0];
      if (!r) validation(['Запись не найдена.']);
      if ((r.client_id != null && Number(r.client_id)!==Number(client.id)) || (r.yclients_client_id != null && Number(r.yclients_client_id)!==Number(client.yclients_client_id))) validation(['Пациент не совпадает с записью.']);
    }
    const input = { ...normalized, totalCost, origin: 'loyalpro', status: 'posted', createdBy: userId,
      clientId: client.id, ycClientId: client.yclients_client_id ?? null,
      recordId: b.recordId == null ? null : Number(b.recordId), masterStaffYcId: b.masterStaffYcId == null ? null : Number(b.masterStaffYcId),
      requestId, requestHash };
    const doc = await store.insertDocument(q, salonId, input);
    if (lines.length) await ledger.postDocument(q, salonId, { ...input, ...doc }, lines);
    if (hasAbonements) await saleAbonements.insert(q, salonId, doc.id, passLines);
    const kind = hasAbonements ? 'abonement_sale' : undefined;
    const payments = [];
    for (const p of b.payments || []) payments.push(await finOps.recordStockSalePayment(q, {
      salonId, stockDocumentId: doc.id, opId: crypto.randomUUID(), method: p.method, amount: m.kop(p.amount) / 100, account: await paymentAccount(q,salonId,p.method),
      clientId: client.id, ycClientId: client.yclients_client_id ?? null, occurredAt: normalized.docDate, userId, kind }));
    const summary = await store.salePaymentSummary(q, salonId, doc.id, totalCost, doc.status);
    const sold = hasAbonements ? await saleAbonements.read(salonId, doc.id, q) : [];
    if (hasAbonements && m.kop(summary.outstandingAmount) === 0)
      await saleAbonements.issue(q, salonId, userId, doc, sold);
    return { ...doc, lines, payments, warnings: result.warnings, ...summary, ...saleAbonements.response(sold) };
  };
  return transaction(salonId, checkout ? q => checkout(q, post) : post);
}

async function addPayment(salonId, userId, documentId, body, authorizeAbonement) {
  const b = body || {}; const errors = [];
  if (!validId(documentId)) errors.push('Некорректный id продажи.');
  if (!validUuid(b.paymentId)) errors.push('paymentId: UUID.');
  if (!m.PAY_METHODS.includes(b.method)) errors.push('Способ оплаты: наличные или карта.');
  const amountTypeOk = ['number', 'string'].includes(typeof b.amount);
  const amountKop = amountTypeOk ? m.kop(b.amount) : NaN;
  if (!amountTypeOk || !Number.isFinite(Number(b.amount)) || !Number.isSafeInteger(amountKop) || amountKop <= 0)
    errors.push('Сумма оплаты должна быть больше нуля.');
  if (errors.length) validation(errors);
  const paymentId = b.paymentId.toLowerCase();
  return transaction(salonId, async q => {
    // paymentId глобален внутри салона: одинаковый ключ для разных документов тоже сериализуется.
    await q('SELECT pg_advisory_xact_lock($1, hashtext($2))', [salonId, paymentId]);
    // Та же row lock, что в cancel(): оплата и отмена одного документа не проходят одновременно.
    const doc = await store.documentById(salonId, Number(documentId), q);
    if (!doc) m.fail('Продажа не найдена.', 404, 'not_found');
    if (doc.kind !== 'sale' || doc.origin !== 'loyalpro' || doc.status !== 'posted')
      m.fail('Этот документ нельзя оплатить.', 409, 'not_payable');
    const sold = await saleAbonements.read(salonId, doc.id, q);
    if (authorizeAbonement && (sold.length || await saleAbonements.hasLegacyLines(salonId, doc.id, q)))
      await authorizeAbonement(q);
    const previous = await store.paymentByStepId(q, salonId, paymentId);
    if (previous) {
      const same = Number(previous.stock_document_id) === Number(doc.id) && previous.method === b.method &&
        m.kop(previous.amount) === amountKop && previous.status === 'confirmed';
      if (!same) m.fail('paymentId уже использован с другими данными.', 409, 'idempotency_conflict');
      return { payment: previous, ...(await store.salePaymentSummary(q, salonId, doc.id, doc.total_cost, doc.status)),
        ...saleAbonements.response(sold) };
    }
    const before = await store.salePaymentSummary(q, salonId, doc.id, doc.total_cost, doc.status);
    if (amountKop > m.kop(before.outstandingAmount)) m.fail('Сумма оплаты превышает долг.', 409, 'overpayment');
    const now = (await q('SELECT NOW() AS now')).rows[0]?.now;
    const financeKind = sold.length ? 'abonement_sale' : await appointmentGoods.saleKindForDocument(q, salonId, doc.id);
    const payment = await finOps.recordStockSalePayment(q, {
      salonId, stockDocumentId: doc.id, opId: paymentId, method: b.method, amount: amountKop / 100, account: await paymentAccount(q,salonId,b.method),
      clientId: doc.client_id ?? null, ycClientId: doc.yclients_client_id ?? null, occurredAt: now, userId, kind: financeKind,
    });
    const summary = await store.salePaymentSummary(q, salonId, doc.id, doc.total_cost, doc.status);
    if (m.kop(summary.outstandingAmount) === 0) {
      await saleAbonements.issue(q, salonId, userId, doc, sold);
      await appointmentGoods.syncCodesForDocument(q, salonId, doc.id, 'active');
    }
    return { payment, ...summary, ...saleAbonements.response(sold) };
  });
}

async function clientDetail(salonId, clientId) {
  if (!validId(clientId)) validation(['Некорректный id клиента.']);
  const row = await store.saleClientById(salonId, Number(clientId));
  if (!row) m.fail('Клиент не найден.', 404, 'client_not_found');
  return { id: Number(row.id), displayName: row.display_name || '', firstName: row.first_name || '',
    lastName: row.last_name || '', patronymic: row.patronymic || '', phone: row.phone || '', email: row.email || '' };
}

async function abonementClients(salonId, search, viewPhone) {
  if (search == null) return { clients: [] };
  if (typeof search !== 'string' || search.length > 100 || search.includes('\0')) validation(['Проверьте запрос поиска.']);
  const term = search.trim();
  if (term.length < 2) return { clients: [] };
  const columns = viewPhone ? 'id,name,phone' : 'id,name';
  const clauses = ['strpos(lower(name),lower($2))>0'];
  const args = [salonId, term];
  const digits = viewPhone && /^[+\d\s().-]+$/.test(term) ? term.replace(/\D/g, '') : '';
  if (digits.length >= 3) {
    clauses.push(`strpos(regexp_replace(phone,'\\D','','g'),$3)>0`);
    args.push(digits);
  }
  const clients = await db.any(`SELECT ${columns} FROM clients WHERE salon_id=$1 AND NULLIF(btrim(phone),'') IS NOT NULL
    AND (${clauses.join(' OR ')}) ORDER BY name,id LIMIT 6`, args);
  return { clients };
}

module.exports = { create, addPayment, clientDetail, abonementClients, resolveClient, createRequestHash };
