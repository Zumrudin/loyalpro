'use strict';
const crypto = require('crypto');
const { accounts } = require('../finance-manual');
const { scoped } = require('../finance-access-policy');
const { pool } = require('../../db');
const store = require('./store');
const ledger = require('./ledger');
const finOps = require('../finance-ops');
const appointmentGoods = require('./appointment-goods');
const saleAbonements = require('./sale-abonements');
const m = require('./model');
const { ycGet } = require('../yclients');
const { parseCatalogGood } = require('../economics/sync');

const validId = v => (typeof v === 'number' || typeof v === 'string') && Number.isSafeInteger(Number(v)) && Number(v) > 0;
const validation = errors => m.fail(errors[0], 400, 'validation', { errors });
const checkId = v => { if (!validId(v)) validation(['Некорректный id.']); return Number(v); };
const categoryMatches = (g, category) => g && (g.local_category === String(category) ||
  (Array.isArray(g.category_path) && g.category_path.some(n => String(n.id) === String(category))));
async function transaction(salonId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client.query.bind(client));
    await client.query('COMMIT');
    client.release();
    store.invalidateBalances(salonId);
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (rollbackErr) { client.release(rollbackErr); throw e; }
    client.release();
    throw e;
  }
}
async function document(salonId, id, q, inventory = false) {
  const d = await store.documentById(salonId, checkId(id), q);
  if (!d || (inventory && d.kind !== 'inventory')) m.fail('Документ не найден.', 404, 'not_found');
  return d;
}
async function detail(salonId, id, inventory = false, q) {
  const d = await document(salonId, id, q, inventory);
  let sale = {};
  if (d.kind === 'sale') {
    const passLines = await saleAbonements.read(salonId, id, q);
    const hasAbonements = passLines.length > 0 || (d.origin === 'loyalpro' && await saleAbonements.hasLegacyLines(salonId, id, q));
    sale = { payments: await store.listDocumentPayments(salonId, id, q),
      ...(await store.salePaymentSummary(q, salonId, id, d.total_cost, d.status)),
      ...saleAbonements.response(passLines), ...(hasAbonements ? { hasAbonements: true } : {}) };
  }
  if (d.kind === 'receipt') sale.payments = await store.listDocumentPayments(salonId, id, q);
  const supplier = d.supplier_id == null ? null : await store.supplierById(salonId, d.supplier_id, q);
  const lines = await (inventory ? store.listInventoryLines(salonId, id) : store.listMovementsByDocument(salonId, id, q));
  if (d.gift_certificate_id != null) lines.push({ title: d.comment, qty: 1, qty_base: 1,
    service_unit: 'шт.', cost: d.total_cost, cost_per_unit: d.total_cost });
  return { ...d, ...sale, supplier_title: supplier?.title || null,
    lines: d.kind === 'receipt' || (d.kind === 'sale' && d.origin === 'loyalpro') ? lines.filter(l => !l.deleted_at || (d.status === 'cancelled' && d.cancelled_at && new Date(l.deleted_at).getTime() === new Date(d.cancelled_at).getTime())) : lines };
}
async function activeStorage(salonId, id) {
  const s = await store.storageById(salonId, checkId(id));
  if (!s || !s.is_active) validation(['Склад не найден или неактивен.']);
  return s;
}
async function validatedInput(salonId, userId, b, q) {
  const storages = await store.listStorages(salonId, q);
  const goods = await store.listGoods(salonId, {}, q);
  const result = m.validateDocument({ ...b, lines: Array.isArray(b.lines) ? b.lines.map(l => l || {}) : b.lines }, {
    storages: storages.filter(s => s.is_active).map(s => ({ id: s.id, forService: s.for_service, forSale: s.for_sale })),
    goods: new Map(goods.map(g => [Number(g.id), { stockActive: g.stock_active, unitEquals: g.unit_equals }])) });
  if (!['receipt', 'writeoff', 'move'].includes(b.kind)) result.errors.push('Вид документа: приход, списание или перемещение.');
  if (!validId(b.storageId) || (b.kind === 'move' && !validId(b.toStorageId))) result.errors.push('Некорректный id склада.');
  if (b.isPaid !== undefined && typeof b.isPaid !== 'boolean') result.errors.push('isPaid: true или false.');
  if (b.isPaid === true && b.kind !== 'receipt') result.errors.push('Отметка оплаты доступна только для прихода.');
  if (b.supplierId != null) {
    const supplier = validId(b.supplierId) ? await store.supplierById(salonId, Number(b.supplierId), q) : null;
    if (!supplier || !supplier.is_active) result.errors.push('Поставщик не найден.');
  }
  if (b.isPaid && !(result.normalized.totalCost > 0)) result.errors.push('Сумма оплаты должна быть положительной.');
  if (result.errors.length) validation(result.errors);
  const { lines, ...normalized } = result.normalized;
  return { lines, warnings: result.warnings, input: { ...normalized,
    supplierId: b.supplierId == null ? null : Number(b.supplierId), isPaid: b.isPaid === true,
    origin: 'loyalpro', status: 'posted', createdBy: userId } };
}
async function purchaseAccount(q, salonId, accountId) {
  if (accountId == null) return { id: null, title: 'Касса филиала', method: 'other' };
  const account = (await accounts(salonId, q)).find(a => a.id === Number(accountId));
  if (!account) validation(['Касса недоступна в этом филиале.']);
  return account;
}
async function create(salonId, userId, body) {
  return transaction(salonId, async q => {
    const { input, lines, warnings } = await validatedInput(salonId, userId, body || {}, q);
    if (input.isPaid && body.requestId != null) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.requestId)) validation(['Некорректный ключ сохранения.']);
      input.requestId = body.requestId.toLowerCase();
      input.requestHash = crypto.createHash('sha256').update(JSON.stringify([input, lines, body.accountId ?? null])).digest('hex');
      await q('SELECT pg_advisory_xact_lock($1, hashtext($2))', [salonId, input.requestId]);
      const prior = await store.documentByRequestId(salonId, input.requestId, q);
      if (prior) {
        if (prior.request_hash !== input.requestHash) m.fail('Ключ сохранения уже использован.', 409, 'idempotency_conflict');
        return { ...prior, lines, warnings };
      }
    }
    const d = await store.insertDocument(q, salonId, input);
    await ledger.postDocument(q, salonId, { ...input, ...d }, lines);
    if (input.isPaid) await finOps.recordStockPurchase(q, salonId, d, await purchaseAccount(q,salonId,body.accountId), userId);
    return { ...d, lines, warnings };
  });
}
async function update(salonId, userId, id, body) {
  const b = body || {};
  return transaction(salonId, async q => {
    const d = await document(salonId, id, q);
    if (d.origin !== 'loyalpro') m.fail('Зеркальный документ нельзя изменить.', 409, 'mirror');
    if (d.status !== 'posted') m.fail('Документ не проведён или отменён.', 409, 'not_posted');
    if (d.kind !== 'receipt' || (b.kind !== undefined && b.kind !== 'receipt')) m.fail('Можно изменить только приход.', 409, 'kind');
    if (typeof b.updatedAt !== 'string' || !Number.isFinite(Date.parse(b.updatedAt))) validation(['Укажите updatedAt документа.']);
    if (new Date(d.updated_at).getTime() !== Date.parse(b.updatedAt)) m.fail('Документ уже изменён. Обновите форму.', 409, 'stale');
    const { input, lines, warnings } = await validatedInput(salonId, userId, { ...b, kind: 'receipt' }, q);
    const payments = await store.listDocumentPayments(salonId, id, q);
    const active = payments.find(p => p.status === 'confirmed');
    if (!input.isPaid && active) await finOps.cancelByStockDocument(q, salonId, id);
    if (input.isPaid && active && (Number(input.totalCost) !== -Number(active.amount) ||
        (b.accountId != null && Number(b.accountId) !== Number(active.account_id)))) {
      validation(['Сначала снимите отметку оплаты и сохраните документ. Затем измените сумму или кассу.']);
    }
    if (input.isPaid && !active) {
      await finOps.recordStockPurchase(q, salonId, { id, doc_date: new Date(), total_cost: input.totalCost, comment: input.comment },
        await purchaseAccount(q,salonId,b.accountId), userId);
    }
    const oldLines = await q('SELECT good_row_id, storage_id FROM stock_movements WHERE salon_id = $1 AND document_id = $2 AND deleted_at IS NULL', [salonId, Number(id)]);
    await store.softDeleteDocumentMovements(q, salonId, Number(id));
    await store.updateDocumentHeader(q, salonId, Number(id), input);
    await ledger.postDocument(q, salonId, { ...input, id: Number(id) }, lines);
    const affected = new Set([...oldLines.rows.map(l => `${l.good_row_id}:${l.storage_id}`), ...lines.map(l => `${l.goodRowId}:${input.storageId}`)]);
    const balances = await store.balances(salonId, {}, q);
    if (balances.some(r => affected.has(`${r.good_row_id}:${r.storage_id}`) && Number(r.qty_base) < 0)) warnings.push('После правки остаток товара отрицательный.');
    return { ...(await detail(salonId, id, false, q)), warnings };
  });
}
async function cancelReceiptPayment(salonId, id, paymentId) {
  return transaction(salonId, async q => {
    const d = await document(salonId, id, q);
    if (d.origin !== 'loyalpro' || d.kind !== 'receipt' || d.status !== 'posted')
      m.fail('Отмена оплаты недоступна.', 409, 'kind');
    const payments = await store.listDocumentPayments(salonId, id, q);
    const payment = payments.find(p => Number(p.id) === checkId(paymentId));
    if (!payment) m.fail('Оплата не найдена.', 404, 'not_found');
    if (payment.status === 'cancelled') return { ok: true };
    await finOps.cancelByStockDocument(q, salonId, d.id);
    await q(`UPDATE stock_documents SET is_paid=false,paid_at=NULL,
      updated_at=GREATEST(clock_timestamp(),updated_at+INTERVAL '1 millisecond')
      WHERE salon_id=$1 AND id=$2`, [salonId, d.id]);
    return { ok: true };
  });
}
async function cancel(salonId, userId, id, reason, authorizeAbonement) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) validation(['Причина: от 1 до 500 символов.']);
  await transaction(salonId, async q => {
    const d = await document(salonId, id, q);
    if (d.origin === 'yclients') m.fail('Зеркальный документ нельзя отменить.', 409, 'mirror');
    if (d.gift_certificate_id != null) m.fail('Оформите возврат в реестре сертификатов.', 409, 'certificate_sale');
    if (d.status === 'cancelled') m.fail('Документ уже отменён.', 409, 'already_cancelled');
    // Opening меняет снимок: обычной отмены движений недостаточно.
    if (!['receipt', 'writeoff', 'move', 'inventory', 'sale'].includes(d.kind)) m.fail('Для этого вида нужна отдельная отмена.', 409, 'kind');
    if (d.kind === 'sale') {
      try {
        if (authorizeAbonement && ((await saleAbonements.read(salonId, d.id, q)).length ||
            await saleAbonements.hasLegacyLines(salonId, d.id, q))) {
          const access = await authorizeAbonement(q);
          if (scoped(access)) {
            const { assertScope } = require('../finance-cashboxes');
            for (const payment of await store.listDocumentPayments(salonId, d.id, q)) {
              if (payment.status !== 'cancelled') assertScope(access, payment.account_id, payment.occurred_at);
            }
          }
        }
        await require('../finance-refunds').assertUnrefunded(q, salonId, { documentId: id });
      } catch (error) {
        if (['forbidden','refund_unavailable'].includes(error.code)) m.fail(error.message, error.status, error.code);
        throw error;
      }
      await saleAbonements.cancel(q, salonId, userId, d.id, reason.trim());
    }
    await store.cancelDocument(q, salonId, Number(id), reason.trim());
    await store.softDeleteDocumentMovements(q, salonId, Number(id));
    if (['sale','receipt'].includes(d.kind)) await finOps.cancelByStockDocument(q, salonId, Number(id));
    if (d.kind === 'sale') {
      await appointmentGoods.syncCodesForDocument(q, salonId, Number(id), 'cancelled');
    }
  });
  return detail(salonId, id);
}
async function inventoryCreate(salonId, userId, body) {
  const b = body || {}; const storage = await activeStorage(salonId, b.storageId);
  if (b.categoryPathPrefix != null) checkId(b.categoryPathPrefix);
  if (b.localCategory != null && (typeof b.localCategory !== 'string' || !b.localCategory.trim())) validation(['Некорректная категория.']);
  const goods = await store.listGoods(salonId);
  const byId = new Map(goods.map(g => [String(g.id), g]));
  const id = await transaction(salonId, async q => {
    const rows = await store.balances(salonId, { storageId: storage.id }, q);
    const { rows: [{ now }] } = await q('SELECT NOW() AS now');
    const d = await store.insertDocument(q, salonId, { kind: 'inventory', origin: 'loyalpro', status: 'draft', storageId: storage.id, docDate: now, createdBy: userId });
    const lines = rows.filter(r => {
      const g = byId.get(String(r.good_row_id));
      return (b.categoryPathPrefix == null || (g && Array.isArray(g.category_path) && g.category_path.some(n => String(n.id) === String(b.categoryPathPrefix)))) &&
        (b.localCategory == null || (g && g.local_category === b.localCategory));
    }).map(r => ({ goodRowId: Number(r.good_row_id), storageId: storage.id, expectedBase: Number(r.qty_base) }));
    await store.insertInventoryLines(q, salonId, d.id, lines);
    return d.id;
  });
  return detail(salonId, id, true);
}
const draft = d => { if (d.status !== 'draft') m.fail('Инвентаризация уже проведена или отменена.', 409, 'not_draft'); };
async function inventorySetLines(salonId, id, lines) {
  await transaction(salonId, async q => {
    const d = await document(salonId, id, q, true); draft(d);
    if (!Array.isArray(lines)) validation(['Ожидается список строк.']);
    const existing = new Map((await store.listInventoryLines(salonId, id, q)).map(l => [Number(l.good_row_id), l]));
    const seen = new Set();
    const updates = lines.map(l => {
      if (!l || !validId(l.goodRowId) || !existing.has(Number(l.goodRowId)) || seen.has(Number(l.goodRowId))) validation(['Строка не найдена в документе или повторяется.']);
      seen.add(Number(l.goodRowId));
      if (l.counted === null || l.counted === '' || !['number', 'string'].includes(typeof l.counted) || !Number.isFinite(Number(l.counted)) || Number(l.counted) < 0 || ![1, 2].includes(Number(l.countedUnitType))) validation(['Некорректное количество или единица.']);
      const old = existing.get(Number(l.goodRowId));
      return { goodRowId: Number(l.goodRowId), counted: Number(l.counted), countedUnitType: Number(l.countedUnitType), expectedBase: Number(old.expected_base),
        ...m.inventoryDiff({ expectedBase: old.expected_base, counted: l.counted, countedUnitType: l.countedUnitType, unitEquals: old.unit_equals }) };
    });
    for (const l of updates) await store.updateInventoryLine(q, salonId, Number(id), l);
  });
  return detail(salonId, id, true);
}
async function inventoryPost(salonId, userId, id) {
  await transaction(salonId, async q => {
    const d = await document(salonId, id, q, true); draft(d);
    const rows = await store.balances(salonId, { storageId: d.storage_id }, q);
    const expected = new Map(rows.map(r => [String(r.good_row_id), Number(r.qty_base)]));
    const lines = await store.listInventoryLines(salonId, id, q);
    const { rows: [{ now }] } = await q('SELECT NOW() AS now');
    for (const l of lines) {
      if (l.counted_base == null) continue;
      const expectedBase = expected.get(String(l.good_row_id)) || 0;
      const diffBase = Math.round((Number(l.counted_base) - expectedBase) * 10000) / 10000;
      await store.updateInventoryLine(q, salonId, Number(id), { goodRowId: l.good_row_id, expectedBase, counted: l.counted, countedUnitType: l.counted_unit_type, countedBase: l.counted_base, diffBase });
      if (diffBase !== 0) await store.insertMovement(q, salonId, { documentId: d.id, goodRowId: l.good_row_id, storageId: d.storage_id,
        qty: Math.abs(diffBase), unitType: 2, qtyBase: diffBase, source: 'inventory', occurredAt: now });
    }
    await store.postInventory(q, salonId, Number(id));
  });
  return detail(salonId, id, true);
}
async function openingReset(salon, userId, body) {
  const b = body || {}; const goodRowId = checkId(b.goodRowId); const storageId = checkId(b.storageId);
  if (typeof b.note !== 'string' || !b.note.trim() || b.note.length > 1000) validation(['Укажите причину пересчёта (до 1000 символов).']);
  const good = await store.goodById(salon.id, goodRowId);
  if (!good) m.fail('Товар не найден.', 404, 'not_found');
  if (good.yclients_good_id == null) m.fail('У локального товара нет показания YClients.', 409, 'local_good');
  const storage = await activeStorage(salon.id, storageId);
  if (storage.yclients_storage_id == null) m.fail('У склада нет показания YClients.', 409, 'local_storage');
  const settings = await store.getSettings(salon.id);
  if (!settings || !settings.enabled) m.fail('Входящий остаток ещё не снят (scripts/stock-opening.js).', 409, 'not_enabled');
  let parsed;
  try { parsed = parseCatalogGood(await ycGet(salon, `/goods/${salon.yclients_company_id}/${good.yclients_good_id}`)); }
  catch (_) { m.fail('unavailable', 502, 'unavailable'); }
  const stock = parsed && parsed.stock.find(s => Number(s.storage_id) === Number(storage.yclients_storage_id));
  if (!parsed || Number(parsed.good_id) !== Number(good.yclients_good_id) || !(parsed.unit_equals > 0) || !stock || stock.amount == null) m.fail('unavailable', 502, 'unavailable');
  const qtyBase = Math.round(stock.amount * parsed.unit_equals * 10000) / 10000;
  return transaction(salon.id, async q => {
    const { rows: [{ now }] } = await q('SELECT NOW() AS now');
    await store.insertOpening(q, salon.id, { goodRowId, storageId, qtyBase, ycQtyBase: qtyBase, takenAt: now, note: b.note.trim(), createdBy: userId });
    const d = await store.insertDocument(q, salon.id, { kind: 'opening', origin: 'loyalpro', status: 'posted', storageId, docDate: now, postedAt: now, comment: b.note.trim(), createdBy: userId });
    const line = { documentId: d.id, goodRowId, storageId, qty: qtyBase, unitType: 2, qtyBase, source: 'opening', occurredAt: now, comment: b.note.trim() };
    await store.insertMovement(q, salon.id, line);
    return { ...d, lines: [line] };
  });
}
module.exports = { transaction, create, update, cancelReceiptPayment, cancel, inventoryCreate, inventorySetLines, inventoryPost, openingReset, detail, categoryMatches };
