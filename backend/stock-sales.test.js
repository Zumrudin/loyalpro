'use strict';
jest.mock('./db', () => ({ pool: { connect: jest.fn() }, db: { query: jest.fn(), any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/stock/store');
jest.mock('./services/resource-limits', () => ({ consumeRate: jest.fn() }));
jest.mock('./services/stock/ledger', () => ({ postDocument: jest.fn() }));
jest.mock('./services/yclients', () => ({ ycSearchClientIdByPhone: jest.fn() }));
jest.mock('./services/finance-ops', () => ({ recordStockSalePayment: jest.fn(), cancelByStockDocument: jest.fn() }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn() }));
jest.mock('./services/abonement-access', () => ({ getAbonementAccess: jest.fn() }));
const { pool, db } = require('./db');
const store = require('./services/stock/store');
const ledger = require('./services/stock/ledger');
const fin = require('./services/finance-ops');
const yc = require('./services/yclients');
const sales = require('./services/stock/sales');
const documents = require('./services/stock/documents');
const appointmentGoods = require('./services/stock/appointment-goods');
const { getReference } = require('./services/journal/reference-cache');
const { getAbonementAccess } = require('./services/abonement-access');
const client = { id: 7, yclients_client_id: 70 };
const REQUEST_ID = '10000000-0000-4000-8000-000000000001';
const PAYMENT_ID = '20000000-0000-4000-8000-000000000002';
const body = (extra = {}) => ({ clientId: 7, storageId: 2, docDate: '2026-11-13T22:00:00Z',
  lines: [{ goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 1 }], payments: [{ method: 'card', amount: 1 }], ...extra });
let q, release;
beforeEach(() => {
  jest.resetAllMocks();
  q = jest.fn(async sql => ({ rows: /FROM (finance_refunds|stock_sale_abonements)/.test(sql) ? [] : [client] })); release = jest.fn();
  pool.connect.mockResolvedValue({ query: q, release });
  // Клиент резолвится ДО транзакции через db.query (поиск в YClients не должен держать соединение пула).
  db.query.mockImplementation(async sql => ({ rows: /FROM stock_sale_abonements/.test(sql) ? [] : [client] }));
  db.oneOrNone.mockImplementation(async (sql, args) => {
    if (/FROM sessions/.test(String(sql))) {
      const claims = require('jsonwebtoken').verify(args[0], require('./config').JWT_SECRET);
      return { userId: claims.userId, salonId: claims.salonId, role: claims.role };
    }
    return null;
  });
  store.listStorages.mockResolvedValue([{ id: 2, is_active: true, for_sale: true }]);
  store.listGoods.mockResolvedValue([{ id: 3, stock_active: true, unit_equals: 1 }]);
  store.insertDocument.mockImplementation(async (_, sid, d) => ({ id: 10, salon_id: sid, kind: d.kind, status: d.status,
    origin: 'loyalpro', total_cost: d.totalCost, request_id: d.requestId, request_hash: d.requestHash,
    client_id: d.clientId, master_staff_yc_id: d.masterStaffYcId }));
  fin.recordStockSalePayment.mockImplementation(async (_, p) => ({ method: p.method, amount: p.amount, status: 'confirmed' }));
  store.documentById.mockResolvedValue({ id: 10, kind: 'sale', origin: 'loyalpro', status: 'posted', total_cost: 1, client_id: 7, yclients_client_id: 70 });
  store.documentByRequestId.mockResolvedValue(null);
  store.paymentByStepId.mockResolvedValue(null);
  store.listDocumentPayments.mockResolvedValue([]);
  store.salePaymentSummary.mockImplementation(async (_q, _sid, _did, total, status) => {
    if (status === 'cancelled') return { paymentStatus: 'cancelled', paidAmount: 0, outstandingAmount: 0 };
    const paid = fin.recordStockSalePayment.mock.calls.reduce((sum, call) => sum + Number(call[1].amount || 0), 0);
    const outstanding = Math.max(0, Math.round((Number(total || 0) - paid) * 100) / 100);
    return { paymentStatus: Number(total) === 0 ? 'not_applicable' : paid >= Number(total) ? 'paid' : paid > 0 ? 'partial' : 'unpaid', paidAmount: paid, outstandingAmount: outstanding };
  });
  store.saleClientById.mockResolvedValue({ id: 7, display_name: 'Test Client', first_name: 'Test', last_name: 'Client', patronymic: '', phone: '', email: '' });
  store.listMovementsByDocument.mockResolvedValue([]);
});
test('sale: document, ledger and split payments share transaction, no YClients', async () => {
  const d = await sales.create(1, 4, body({ payments: [{ method: 'cash', amount: .3 }, { method: 'card', amount: .7 }] }));
  expect(d).toMatchObject({ id: 10, status: 'posted', lines: [{ qtyBase: -1 }], payments: [{ amount: .3 }, { amount: .7 }] });
  const tx = store.insertDocument.mock.calls[0][0];
  expect(store.insertDocument).toHaveBeenCalledWith(tx, 1, expect.objectContaining({ kind: 'sale', clientId: 7, ycClientId: 70, totalCost: 1, status: 'posted' }));
  expect(ledger.postDocument.mock.calls[0][0]).toBe(tx);
  for (const [fn, p] of fin.recordStockSalePayment.mock.calls) {
    expect(fn).toBe(tx); expect(p).toMatchObject({ salonId: 1, stockDocumentId: 10, clientId: 7, ycClientId: 70, userId: 4 });
    expect(p.opId).toMatch(/^[a-f0-9-]{36}$/);
  }
  expect(q.mock.calls[0][0]).toBe('BEGIN'); expect(q.mock.calls.at(-1)[0]).toBe('COMMIT');
  expect(yc.ycSearchClientIdByPhone).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledTimes(1);
});
describe('sales of local abonements', () => {
  const phone = ['+7', '000', '000', '00', '00'].join('');
  const type = { title: 'Test pass', price: 250, mode: 'shared', limit: 3,
    services: [{ id: 8, title: 'Test service' }], duration: 30, unit: 'day', activation: 'sale', freezeDays: 0 };
  const sale = (extra = {}) => body({ phone, masterStaffYcId: 14, requestId: REQUEST_ID,
    abonements: [{ typeId: 9, qty: 1 }], payments: [{ method: 'cash', amount: 251 }], ...extra });
  let items, passes;
  beforeEach(() => {
    items = [];
    passes = [];
    getReference.mockResolvedValue([{ id: 14 }]);
    q.mockImplementation(async (sql, args) => {
      if (sql.includes('FROM clients')) return { rows: args[2] === phone.slice(1) ? [{ ...client, phone }] : [] };
      if (sql.includes('FROM abonement_types')) return { rows: args[1] === 9 ? [{ definition: type, group_id: null }] : [] };
      if (sql.includes('FROM service_catalog')) return { rows: [{ id: 8, title: 'Test service' }] };
      if (sql.includes('INSERT INTO stock_sale_abonements')) items.push({
        line_no: args[2], type_id: args[3], type_snapshot: args[4], cost: args[5], pass_id: null,
      });
      if (sql.includes('INSERT INTO abonement_passes')) {
        const row = { id: 30 + passes.length, number: args[3], state: args[4] };
        passes.push(row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT reserved_number AS number FROM stock_sale_abonements')) return { rows: [] };
      if (sql.includes('UPDATE stock_sale_abonements SET pass_id')) items.find(i => i.line_no === args[2]).pass_id = args[3];
      if (sql.includes('FROM stock_sale_abonements') && sql.includes('FOR UPDATE OF p')) {
        return { rows: passes.map(p => ({ ...p, used: p.used === true })) };
      }
      if (sql.includes('FROM abonement_events')) return { rows: passes.filter(p => p.used === true) };
      if (sql.includes('FROM stock_sale_abonements')) return { rows: items.map(i => ({
        ...i, number: passes.find(p => p.id === i.pass_id)?.number,
      })) };
      if (sql.includes('SELECT NOW()')) return { rows: [{ now: new Date() }] };
      return { rows: [] };
    });
  });
  test('paid mixed sale uses the selected employee, issues a local number and charges the catalog price plus goods', async () => {
    const result = await sales.create(1, 4, sale());
    expect(store.insertDocument).toHaveBeenCalledWith(expect.any(Function), 1, expect.objectContaining({ totalCost: 251, masterStaffYcId: 14, clientId: 7 }));
    expect(result).toMatchObject({ paymentStatus: 'paid', abonements: [
      { typeId: 9, title: 'Test pass', cost: 250, passId: 30, number: expect.stringMatching(/^[1-9]\d{5}$/) },
    ] });
    expect(ledger.postDocument.mock.calls[0][3]).toHaveLength(1);
    expect(fin.recordStockSalePayment).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ amount: 251, kind: 'abonement_sale' }));
  });
  test('abonement-only unpaid sale uses the stored snapshot and issues distinct numbers once when fully paid', async () => {
    const payload = sale({ storageId: null, lines: [], unpaid: true, payments: [], abonements: [{ typeId: 9, qty: 2 }] });
    const initial = await sales.create(1, 4, payload);
    expect(initial).toMatchObject({ outstandingAmount: 500, abonements: [
      { passId: null, number: null }, { passId: null, number: null },
    ] });
    expect(passes).toHaveLength(0);
    store.documentById.mockResolvedValue({ ...initial, client_id: 7, yclients_client_id: 70 });
    await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: 200 })).resolves.toMatchObject({ outstandingAmount: 300 });
    expect(passes).toHaveLength(0);
    const end = { paymentId: '30000000-0000-4000-8000-000000000003', method: 'card', amount: 300 };
    await expect(sales.addPayment(1, 4, 10, end)).resolves.toMatchObject({ outstandingAmount: 0, abonements: [
      { passId: 30 }, { passId: 31 },
    ] });
    store.paymentByStepId.mockResolvedValue({ stock_document_id: 10, method: 'card', amount: 300, status: 'confirmed' });
    await expect(sales.addPayment(1, 4, 10, end)).resolves.toMatchObject({ abonements: [{ passId: 30 }, { passId: 31 }] });
    expect(new Set(passes.map(p => p.number)).size).toBe(2);
    expect(ledger.postDocument).not.toHaveBeenCalled();
  });
  test.each([
    [{ phone: '' }, 'validation'],
    [{ phone: ['+7', '000', '000', '00', '01'].join('') }, 'client_phone_mismatch'],
    [{ masterStaffYcId: null }, 'validation'],
    [{ masterStaffYcId: 15 }, 'validation'],
    [{ abonements: [{ typeId: 90, qty: 1 }] }, 'abonement_type_unavailable'],
    [{ abonements: [{ typeId: 9, qty: 101 }] }, 'validation'],
    [{ abonements: [{ typeId: 9, qty: 1, expectedPrice: 200 }], unpaid: true, payments: [] }, 'abonement_price_changed'],
    [{ payments: [{ method: 'cash', amount: 1 }] }, 'validation'],
  ])('rejects invalid sale input (%#) before creating any sale effects', async (input, code) => {
    await expect(sales.create(1, 4, sale(input))).rejects.toMatchObject({ code });
    expect(store.insertDocument).not.toHaveBeenCalled();
    expect(passes).toHaveLength(0);
  });
  test('a consumed pass prevents cancellation before stock or money changes', async () => {
    await sales.create(1, 4, sale());
    passes[0].used = true;
    await expect(documents.cancel(1, 4, 10, 'Test cancellation')).rejects.toMatchObject({ code: 'abonement_already_used' });
    expect(store.cancelDocument).not.toHaveBeenCalled();
    expect(fin.cancelByStockDocument).not.toHaveBeenCalled();
  });
});
test.each(['bonus', 'other'])('rejects %s before transaction', async method => {
  await expect(sales.create(1, 4, body({ payments: [{ method, amount: 1 }] }))).rejects.toMatchObject({ status: 400 });
  expect(pool.connect).not.toHaveBeenCalled();
});
test('gift with zero total has no payments', async () => {
  const d = await sales.create(1, 4, body({ gift: true, payments: [], lines: [{ goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 0 }] }));
  expect(d.payments).toEqual([]); expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
});
test('unpaid sale is posted once, reduces stock and creates no finance row', async () => {
  const d = await sales.create(1, 4, body({ unpaid: true, payments: [], requestId: REQUEST_ID }));
  expect(d).toMatchObject({ id: 10, status: 'posted', paymentStatus: 'unpaid', paidAmount: 0, outstandingAmount: 1 });
  expect(store.insertDocument).toHaveBeenCalledWith(expect.any(Function), 1, expect.objectContaining({
    requestId: REQUEST_ID, requestHash: expect.stringMatching(/^[a-f0-9]{64}$/), status: 'posted', totalCost: 1,
  }));
  expect(ledger.postDocument).toHaveBeenCalledTimes(1);
  expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
});
test('create requestId replay returns the same document without another movement', async () => {
  const payload = body({ unpaid: true, payments: [], requestId: REQUEST_ID });
  const first = await sales.create(1, 4, payload);
  store.documentByRequestId.mockResolvedValue({ ...first, total_cost: 1, request_hash: store.insertDocument.mock.calls[0][2].requestHash });
  const replay = await sales.create(1, 4, payload);
  expect(replay.id).toBe(first.id);
  expect(store.insertDocument).toHaveBeenCalledTimes(1);
  expect(ledger.postDocument).toHaveBeenCalledTimes(1);
  expect(q.mock.calls.filter(([sql]) => /pg_advisory_xact_lock/.test(sql))).toHaveLength(2);
});
test('requestId with changed normalized sale is a conflict', async () => {
  const payload = body({ unpaid: true, payments: [], requestId: REQUEST_ID });
  await sales.create(1, 4, payload);
  store.documentByRequestId.mockResolvedValue({ id: 10, request_hash: store.insertDocument.mock.calls[0][2].requestHash });
  await expect(sales.create(1, 4, { ...payload, comment: 'changed' })).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  expect(store.insertDocument).toHaveBeenCalledTimes(1);
});
test('request hash retains fractional unit price and normalized total', () => {
  const base = { userId: 4, body: { docDate: null, payments: [] }, client,
    normalized: { storageId: 2, docDate: new Date(0), comment: '', totalCost: 10 },
    lines: [{ goodRowId: 3, qty: 10000, unitType: 1, costPerUnit: .001, discount: 0, cost: 10, qtyBase: -10000, unitUnknown: false, comment: null }] };
  expect(sales.createRequestHash(base)).not.toBe(sales.createRequestHash({ ...base,
    lines: [{ ...base.lines[0], costPerUnit: .002, cost: 20 }], normalized: { ...base.normalized, totalCost: 20 } }));
});
test('payment failure rolls document and movements back', async () => {
  fin.recordStockSalePayment.mockRejectedValue(new Error('test failure'));
  await expect(sales.create(1, 4, body())).rejects.toThrow('test failure');
  expect(q.mock.calls.at(-1)[0]).toBe('ROLLBACK'); expect(release).toHaveBeenCalledTimes(1);
});
test('phone: exact forms by index first, tenant-scoped last ten digits as fallback', async () => {
  const exactMiss = jest.fn(async (sql) => ({ rows: /phone = ANY/.test(sql) ? [] : [client] }));
  await expect(sales.resolveClient(1, { phone: '8 (999) 000-00-01' }, exactMiss)).resolves.toEqual(client);
  expect(exactMiss.mock.calls[0]).toEqual([expect.stringMatching(/phone = ANY\(\$2::text\[\]\)/), [1, ['+79990000001', '79990000001', '89990000001', '9990000001']]]);
  expect(exactMiss).toHaveBeenCalledWith(expect.stringMatching(/RIGHT\(regexp_replace/), [1, '9990000001']);
  await expect(sales.resolveClient(1, { phone: '79990000001' }, q)).resolves.toEqual(client);
  expect(q).toHaveBeenCalledTimes(1); // точная форма нашлась — суффиксный запрос не нужен
  expect(yc.ycSearchClientIdByPhone).not.toHaveBeenCalled();
});
test('client lookup happens before the transaction (no pool connection held during YClients search)', async () => {
  await sales.create(1, 4, body());
  expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/salon_id=\$1 AND id=\$2/), [1, 7]);
  expect(q.mock.calls[0][0]).toBe('BEGIN');
  expect(q.mock.calls.some(([sql]) => /FROM clients/.test(String(sql)))).toBe(false);
});
test('missing id never searches another salon or YClients', async () => {
  q.mockResolvedValue({ rows: [] });
  await expect(sales.resolveClient(1, { clientId: 99 }, q)).rejects.toMatchObject({ status: 404, code: 'client_not_found' });
  expect(q).toHaveBeenCalledWith(expect.stringMatching(/salon_id=\$1 AND id=\$2/), [1, 99]);
  expect(yc.ycSearchClientIdByPhone).not.toHaveBeenCalled();
});
test('cancel sale cancels finance in same transaction; opening stays forbidden', async () => {
  await documents.cancel(1, 4, 10, 'test');
  expect(fin.cancelByStockDocument).toHaveBeenCalledWith(store.cancelDocument.mock.calls[0][0], 1, 10);
  store.documentById.mockResolvedValue({ kind: 'opening', origin: 'loyalpro', status: 'posted' });
  await expect(documents.cancel(1, 4, 11, 'test')).rejects.toMatchObject({ status: 409 });
});
test('finance writer persists stock link and Moscow day, conflict never overwrites amount/kind', async () => {
  const real = jest.requireActual('./services/finance-ops');
  const sqlQ = jest.fn(async () => ({ rows: [{ id: 4, inserted: true }] }));
  await real.recordStockSalePayment(sqlQ, { salonId: 1, stockDocumentId: 10, opId: '00000000-0000-4000-8000-000000000001', method: 'card', amount: 1, clientId: 7, ycClientId: 70, occurredAt: '2026-11-13T22:00:00Z', userId: 4 });
  const [sql, args] = sqlQ.mock.calls[0];
  expect(sql).toMatch(/ON CONFLICT \(salon_id,\s*step_op_id\)/);
  expect(sql.split('DO UPDATE SET')[1]).not.toMatch(/(?:amount|kind|method)\s*=/);
  const cols = sql.match(/finance_operations\s*\(([^)]+)\)/)[1].split(',').map(x => x.trim());
  expect(Object.fromEntries(cols.map((c, i) => [c, args[i]]))).toMatchObject({ stock_document_id: 10, kind: 'goods_sale', method: 'card', amount: 1, status: 'confirmed', origin: 'loyalpro', op_date: '2026-11-14', title: 'Продажа товаров #10' });
  await real.cancelByStockDocument(sqlQ, 1, 10);
  expect(sqlQ.mock.calls.at(-1)).toEqual([expect.stringMatching(/status\s*=\s*'cancelled'.*WHERE salon_id\s*=\s*\$1 AND stock_document_id\s*=\s*\$2/s), [1, 10]]);
  expect(db.query).not.toHaveBeenCalled();
});
test('ambiguous phone and invalid inputs do not create documents', async () => {
  db.query.mockResolvedValue({ rows: [client, { id: 8 }] });
  await expect(sales.create(1, 4, body({ clientId: undefined, phone: '79990000001' }))).rejects.toMatchObject({ status: 409, code: 'ambiguous_client' });
  expect(store.insertDocument).not.toHaveBeenCalled();
  await expect(sales.create(1, 4, body({ payments: [{ method: 'cash', amount: .99 }] }))).rejects.toMatchObject({ status: 400 });
  await expect(sales.create(1, 4, body({ gift: true }))).rejects.toMatchObject({ status: 400 });
});
test('cancellation finance failure rolls back', async () => {
  fin.cancelByStockDocument.mockRejectedValue(new Error('test cancel failure'));
  await expect(documents.cancel(1, 4, 10, 'test')).rejects.toThrow('test cancel failure');
  expect(q.mock.calls.at(-1)[0]).toBe('ROLLBACK');
});
test('late partial payment uses DB now, never posts stock again, and is atomic', async () => {
  store.salePaymentSummary
    .mockResolvedValueOnce({ paymentStatus: 'unpaid', paidAmount: 0, outstandingAmount: 1 })
    .mockResolvedValueOnce({ paymentStatus: 'partial', paidAmount: .4, outstandingAmount: .6 });
  q.mockImplementation(async sql => ({
    rows: /SELECT NOW/.test(sql) ? [{ now: new Date('2026-11-15T12:00:00Z') }]
      : /FROM stock_sale_abonements/.test(sql) ? [] : [client],
  }));
  const out = await sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID.toUpperCase(), method: 'cash', amount: .4 });
  expect(out).toMatchObject({ paymentStatus: 'partial', paidAmount: .4, outstandingAmount: .6 });
  expect(fin.recordStockSalePayment).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
    salonId: 1, stockDocumentId: 10, opId: PAYMENT_ID, method: 'cash', amount: .4,
    occurredAt: new Date('2026-11-15T12:00:00Z'), userId: 4,
  }));
  expect(ledger.postDocument).not.toHaveBeenCalled();
  expect(q.mock.calls[0][0]).toBe('BEGIN');
  expect(q.mock.calls.at(-1)[0]).toBe('COMMIT');
});
test('late payment replay is idempotent; changed key use and overpayment fail', async () => {
  store.paymentByStepId.mockResolvedValue({ stock_document_id: 10, step_op_id: PAYMENT_ID, method: 'card', amount: .4, status: 'confirmed' });
  store.salePaymentSummary.mockResolvedValue({ paymentStatus: 'partial', paidAmount: .4, outstandingAmount: .6 });
  await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'card', amount: .4 }))
    .resolves.toMatchObject({ paymentStatus: 'partial' });
  expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
  await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: .4 }))
    .rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
  store.paymentByStepId.mockResolvedValue(null);
  await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'card', amount: .61 }))
    .rejects.toMatchObject({ status: 409, code: 'overpayment' });
  expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
});
test('payment lock precedes document lock and duplicate lookup; invalid scalar inputs never start transaction', async () => {
  store.salePaymentSummary.mockResolvedValue({ paymentStatus: 'unpaid', paidAmount: 0, outstandingAmount: 1 });
  await sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: 1 });
  const advisoryOrder = q.mock.invocationCallOrder.find((_, i) => /pg_advisory_xact_lock/.test(q.mock.calls[i][0]));
  expect(advisoryOrder).toBeLessThan(store.documentById.mock.invocationCallOrder[0]);
  expect(store.documentById.mock.invocationCallOrder[0]).toBeLessThan(store.paymentByStepId.mock.invocationCallOrder[0]);
  for (const amount of [true, [], {}, .001]) {
    jest.clearAllMocks();
    await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount })).rejects.toMatchObject({ status: 400 });
    expect(pool.connect).not.toHaveBeenCalled();
  }
});
test('payment cannot cross tenant or race a cancelled/non-sale document', async () => {
  store.documentById.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 10, kind: 'sale', origin: 'loyalpro', status: 'cancelled' });
  await expect(sales.addPayment(2, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: 1 })).rejects.toMatchObject({ status: 404 });
  await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: 1 })).rejects.toMatchObject({ status: 409, code: 'not_payable' });
  expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
});
test('late payment writer failure rolls back without a stock movement', async () => {
  store.salePaymentSummary.mockResolvedValue({ paymentStatus: 'unpaid', paidAmount: 0, outstandingAmount: 1 });
  fin.recordStockSalePayment.mockRejectedValue(new Error('payment write failed'));
  await expect(sales.addPayment(1, 4, 10, { paymentId: PAYMENT_ID, method: 'cash', amount: 1 })).rejects.toThrow('payment write failed');
  expect(q.mock.calls.at(-1)[0]).toBe('ROLLBACK');
  expect(ledger.postDocument).not.toHaveBeenCalled();
});
test('payment summary clears debt for cancelled document and client detail is tenant scoped', async () => {
  const realStore = jest.requireActual('./services/stock/store');
  const sqlQ = jest.fn(async () => ({ rows: [{ paid_amount: 0, pending_count: 0, failed_count: 0, cancelled_count: 1 }] }));
  await expect(realStore.salePaymentSummary(sqlQ, 1, 10, 100, 'cancelled')).resolves.toEqual({
    paymentStatus: 'cancelled', paidAmount: 0, outstandingAmount: 0,
  });
  db.oneOrNone.mockResolvedValue({ id: 7, display_name: 'Name', first_name: 'First', last_name: '', patronymic: '', phone: '', email: '' });
  await realStore.saleClientById(2, 7);
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringMatching(/FROM clients WHERE salon_id=\$1 AND id=\$2/), [2, 7]);
});
test('stock migration adds tenant-scoped create idempotency columns and index', () => {
  const ddl = require('fs').readFileSync(require('path').join(__dirname, 'migrations.js'), 'utf8');
  expect(ddl).toContain('ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS request_id UUID');
  expect(ddl).toContain('ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS request_hash TEXT');
  expect(ddl).toMatch(/UNIQUE INDEX IF NOT EXISTS stock_documents_request_uq ON stock_documents \(salon_id, request_id\).*request_id IS NOT NULL/);
});
test('purchases query scopes joins and includes cancelled lines, both origins, limit 200', async () => {
  const real = jest.requireActual('./services/stock/store');
  db.any.mockResolvedValue([]);
  await real.listPurchasesByClient(2, 7);
  expect(db.any).toHaveBeenCalledWith(real.PURCHASES_SQL, [2, 7]);
  expect(real.PURCHASES_SQL).toMatch(/d.salon_id=\$1 AND d.kind='sale'/);
  expect(real.PURCHASES_SQL).toMatch(/f.salon_id=d.salon_id AND f.stock_document_id=d.id/);
  expect(real.PURCHASES_SQL).toMatch(/g.salon_id=m.salon_id/);
  expect(real.PURCHASES_SQL).not.toMatch(/deleted_at IS NULL|d.origin=/);
  expect(real.PURCHASES_SQL).toMatch(/ORDER BY d.doc_date DESC, d.id DESC LIMIT 200/);
});
test('finance writer rejects bonuses and sub-kopeck amounts without SQL', async () => {
  const real = jest.requireActual('./services/finance-ops');
  for (const p of [{ method: 'bonus', amount: 1 }, { method: 'card', amount: .001 }]) {
    await expect(real.recordStockSalePayment(q, p)).rejects.toMatchObject({ status: 400 });
  }
  expect(q).not.toHaveBeenCalled();
  expect(real.upsertSql('step_op_id', true)).toMatch(/finance_operations.status='cancelled' THEN 'cancelled'/);
});
describe('sale API', () => {
  let server, base;
  beforeAll(async () => {
    const express = require('express');
    const app = express(); app.use(express.json()); app.use('/api/stock', require('./routes/stock'));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api/stock`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));
  async function request(path, role, payload, method) {
    const headers = { 'Content-Type': 'application/json' };
    if (role) headers.Authorization = 'Bearer ' + require('jsonwebtoken').sign({ salonId: 1, userId: 4, role }, require('./config').JWT_SECRET);
    const verb = method || (payload ? 'POST' : 'GET');
    const r = await fetch(base + path, { headers, method: verb, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: r.status, data: await r.json() };
  }
  test('auth, roles, envelope and server-side tenant scope', async () => {
    expect((await request('/sales', null, body())).status).toBe(401);
    expect((await request('/sales', 'specialist', body())).status).toBe(403);
    expect((await request('/sales', 'admin', body({ salonId: 99 }))).data).toMatchObject({ document: { id: 10, salon_id: 1, status: 'posted' } });
    expect((await request('/sales', 'owner', body())).status).toBe(201);
    expect((await request('/sales', 'admin', body({ payments: [{ method: 'bonus', amount: 1 }] }))).status).toBe(400);
  });
  test.each(['specialist', 'admin_cashier'])('authorization refuses %s at every abonement sale endpoint', async role => {
    expect((await request('/sales', role, body({ abonements: [{ typeId: 9, qty: 1 }] }))).status).toBe(403);
    expect((await request('/sales/10/payments', role, { paymentId: PAYMENT_ID, method: 'cash', amount: 1 })).status).toBe(403);
    expect((await request('/documents/10', role)).status).toBe(403);
    expect((await request('/documents/10/cancel', role, { reason: 'Test cancellation' })).status).toBe(403);
    expect(store.insertDocument).not.toHaveBeenCalled();
    expect(store.documentById).not.toHaveBeenCalled();
  });
  test('cart certificate grants come from the salon, and linked goods cannot skip issuance', async () => {
    const { consumeRate } = require('./services/resource-limits');
    const cart = body({lines:[],requestId:REQUEST_ID,certificates:[{typeId:1,code:'TEST01',expectedPrice:1}],
      salonId:9,sellCertificate:true,allowReveal:true});
    consumeRate.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect((await request('/sales','admin',cart)).status).toBe(429);
    expect((await request('/sales','admin_cashier',cart)).status).toBe(403);
    expect(q).toHaveBeenCalledWith(expect.stringContaining('staff_permission_assignments'),[1,4]);
    expect(consumeRate).toHaveBeenCalledWith('certificate_code','1:4',60,60);
    store.listGoods.mockResolvedValue([{id:3,stock_active:true,unit_equals:1,loyalty_certificate_type_id:12}]);
    expect((await request('/sales','owner',body())).status).toBe(400);
    expect(store.insertDocument).not.toHaveBeenCalled();
    expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
  });
  test('cashier can open narrow sale options without gaining warehouse access', async () => {
    getAbonementAccess.mockResolvedValue({ sellAbonement: true });
    getReference.mockResolvedValue([{ id: 14, name: 'Test staff', email: 'private' }, { id: 15, fired: true }]);
    const options = await request('/sales/abonement-options', 'admin_cashier');
    expect(options).toEqual({ status: 200, data: { staff: [{ id: 14, name: 'Test staff' }], paymentMethods: { cash: true, card: true }, canViewPhone: true } });
    expect(await request('/dictionaries', 'admin_cashier')).toMatchObject({ status: 403 });
    expect(await request('/clients/7', 'admin_cashier')).toMatchObject({ status: 403 });
    expect(getAbonementAccess).toHaveBeenCalledWith(expect.objectContaining({ salonId: 1, userId: 4, role: 'admin_cashier' }), undefined);
  });
  test('cashier with phone access revoked sees client names and cannot search by phone', async () => {
    getAbonementAccess.mockResolvedValue({ sellAbonement: true });
    const lookup = db.oneOrNone.getMockImplementation();
    db.oneOrNone.mockImplementation((sql, args) => sql.includes('staff_permission_assignments')
      ? Promise.resolve({ appointment_actions: [] }) : lookup(sql, args));
    db.any.mockResolvedValue([{ id: 7, name: 'Test Client' }]);
    expect(await request('/sales/abonement-options', 'admin_cashier')).toMatchObject({ data: { canViewPhone: false } });
    expect(await request('/sales/abonement-clients?q=Test&salonId=99', 'admin_cashier')).toEqual({
      status: 200, data: { clients: [{ id: 7, name: 'Test Client' }] },
    });
    const [sql, params] = db.any.mock.lastCall;
    expect(sql).toMatch(/SELECT id,name FROM clients WHERE salon_id=\$1/);
    expect(sql).not.toContain('regexp_replace');
    expect(params).toEqual([1, 'Test']);
    expect((await request('/sales/abonement-clients/7?viewPhone=true', 'admin_cashier')).data).toEqual({
      id: 7, displayName: 'Test Client', firstName: 'Test', lastName: 'Client', patronymic: '',
    });
  });
  test('pass sale authorization ignores client-supplied permissions and restricts cashier to fully paid pass-only sales', async () => {
    const payload = body({ abonements: [{ typeId: 9, qty: 1 }], sellAbonement: true, role: 'owner' });
    getAbonementAccess.mockResolvedValue({ sellAbonement: false });
    expect(await request('/sales?sellAbonement=true', 'admin', payload)).toMatchObject({ status: 403 });
    getAbonementAccess.mockResolvedValue({ sellAbonement: true });
    expect(await request('/sales', 'admin_cashier', payload)).toMatchObject({ status: 403 });
    for (const flags of [{ gift: true }, { unpaid: true }]) {
      expect(await request('/sales', 'admin_cashier', { ...payload, ...flags, lines: [] })).toMatchObject({ status: 403 });
    }
    expect(store.insertDocument).not.toHaveBeenCalled();
  });
  test('cashier completes a pass sale using the tenant client and catalog price', async () => {
    getAbonementAccess.mockResolvedValue({ sellAbonement: true });
    getReference.mockResolvedValue([{ id: 14, name: 'Test staff' }]);
    const phone = ['+7', '000', '000', '00', '00'].join('');
    const type = { title: 'Test pass', price: 250, mode: 'shared', limit: 3,
      services: [{ id: 8, title: 'Test service' }], duration: 30, unit: 'day', activation: 'sale', freezeDays: 0 };
    q.mockImplementation(async (sql, args) => {
      if (sql.includes('FROM clients')) return { rows: args[0] === 1 && args[1] === 7 ? [{ ...client, phone }] : [] };
      if (sql.includes('FROM abonement_types')) return { rows: [{ definition: type, group_id: null }] };
      if (sql.includes('FROM service_catalog')) return { rows: [{ id: 8, title: 'Test service' }] };
      if (sql.includes('INSERT INTO abonement_passes')) return { rows: [{ id: 30, number: '123456' }] };
      if (sql.includes('FROM stock_sale_abonements a')) return { rows: [{ line_no: 1, type_id: 9, type_snapshot: type, cost: 250 }] };
      return { rows: [] };
    });
    const draft = { salonId: 99, userId: 55, clientId: 7, masterStaffYcId: 14, requestId: REQUEST_ID,
      abonements: [{ typeId: 9, qty: 1, cost: 1, discount: 100 }], payments: [{ method: 'cash', amount: 250 }] };
    expect(await request('/sales', 'admin_cashier', { ...draft, clientId: 99 })).toMatchObject({ status: 404 });
    expect(await request('/sales', 'admin_cashier', { ...draft, payments: [{ method: 'cash', amount: 1 }] })).toMatchObject({ status: 400 });
    expect(store.insertDocument).not.toHaveBeenCalled();
    expect(await request('/sales', 'admin_cashier', draft)).toMatchObject({ status: 201,
      data: { document: { total_cost: 250, salon_id: 1, client_id: 7, abonements: [{ passId: 30 }] } },
    });
    expect(fin.recordStockSalePayment).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ salonId: 1, userId: 4, amount: 250, kind: 'abonement_sale' }));
    expect(ledger.postDocument).not.toHaveBeenCalled();
    expect(store.listGoods).not.toHaveBeenCalled();
  });
  test('late payment and document cancellation enforce separate permissions using stored sale rows', async () => {
    q.mockImplementation(async sql => ({ rows: /FROM stock_sale_abonements/.test(sql) ? [{ line_no: 1, pass_id: null }] : [] }));
    const payment = { paymentId: PAYMENT_ID, method: 'cash', amount: 1, sellAbonement: true };
    getAbonementAccess.mockResolvedValue({ refundAbonement: true, sellAbonement: false });
    expect(await request('/sales/10/payments', 'admin', payment)).toMatchObject({ status: 403 });
    getAbonementAccess.mockResolvedValue({ refundAbonement: false, sellAbonement: true });
    expect(await request('/documents/10/cancel', 'admin', { reason: 'Test cancellation', refundAbonement: true })).toMatchObject({ status: 403 });
    expect(fin.recordStockSalePayment).not.toHaveBeenCalled();
    expect(store.cancelDocument).not.toHaveBeenCalled();
  });
  test.each([
    [{ accounts: [5] }, new Date()],
    [{ accounts: [9], historyDays: 2 }, new Date('2020-01-01T00:00:00Z')],
  ])('document cancellation preserves pass refund scope %j', async (policy, occurredAt) => {
    getAbonementAccess.mockResolvedValue({ refundAbonement: true });
    q.mockImplementation(async sql => ({ rows: /FROM stock_sale_abonements/.test(sql) ? [{ line_no: 1 }] :
      /FROM finance_user_permissions/.test(sql) ? [{ policy }] : [] }));
    store.listDocumentPayments.mockResolvedValue([{ account_id: 9, occurred_at: occurredAt, status: 'confirmed' }]);
    expect(await request('/documents/10/cancel', 'admin', { reason: 'Test cancellation', accounts: [9], historyDays: null })).toMatchObject({ status: 403 });
    expect(q).toHaveBeenCalledWith(expect.stringContaining('FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2'), [1, 4]);
    expect(store.listDocumentPayments).toHaveBeenCalledWith(1, 10, expect.any(Function));
    expect(store.cancelDocument).not.toHaveBeenCalled();
    expect(fin.cancelByStockDocument).not.toHaveBeenCalled();
  });
  test('legacy abonement goods and code reservations cannot bypass the sale permission', async () => {
    getAbonementAccess.mockResolvedValue({ sellAbonement: false });
    const good = { id: 3, stock_active: true, unit_equals: 1, loyalty_abonement_type_id: 9 };
    store.listGoods.mockResolvedValue([good]);
    expect(await request('/sales', 'admin', body())).toMatchObject({ status: 403 });
    q.mockImplementation(async sql => ({ rows: /FROM yclients_goods_catalog/.test(sql) ? [good] : [] }));
    expect(await request('/goods/3/code-reservations', 'admin', { requestId: REQUEST_ID })).toMatchObject({ status: 403 });
    expect(q.mock.calls.some(([sql]) => sql.includes('INSERT INTO appointment_goods_codes'))).toBe(false);
    expect(store.insertDocument).not.toHaveBeenCalled();
  });
  test('unpaid create, late payment and client detail use authenticated salon and roles', async () => {
    expect((await request('/sales', 'admin', body({ unpaid: true, payments: [], requestId: REQUEST_ID, salonId: 99 }))).data.document)
      .toMatchObject({ salon_id: 1, status: 'posted', paymentStatus: 'unpaid', outstandingAmount: 1 });
    store.salePaymentSummary
      .mockResolvedValueOnce({ paymentStatus: 'unpaid', paidAmount: 0, outstandingAmount: 1 })
      .mockResolvedValueOnce({ paymentStatus: 'partial', paidAmount: .4, outstandingAmount: .6 });
    const paid = await request('/sales/10/payments', 'admin', { paymentId: PAYMENT_ID, method: 'card', amount: .4, salonId: 99 });
    expect(paid.status).toBe(201);
    expect(paid.data).toMatchObject({ paymentStatus: 'partial', outstandingAmount: .6 });
    expect(fin.recordStockSalePayment).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ salonId: 1, stockDocumentId: 10 }));
    expect((await request('/sales/10/payments', 'specialist', { paymentId: PAYMENT_ID, method: 'card', amount: .4 })).status).toBe(403);

    const detail = await request('/clients/7', 'owner');
    expect(detail.data).toEqual({ id: 7, displayName: 'Test Client', firstName: 'Test', lastName: 'Client', patronymic: '', phone: '', email: '' });
    expect(store.saleClientById).toHaveBeenCalledWith(1, 7);
    expect((await request('/clients/7', 'specialist')).status).toBe(403);
  });
  test('new sale endpoints expose stable validation errors', async () => {
    expect((await request('/sales/0/payments', 'admin', { paymentId: PAYMENT_ID, method: 'cash', amount: 1 })).status).toBe(400);
    expect((await request('/sales/10/payments', 'admin', { paymentId: 'bad', method: 'cash', amount: 1 })).data).toMatchObject({ code: 'validation' });
    store.saleClientById.mockResolvedValue(null);
    expect((await request('/clients/999', 'admin')).data).toMatchObject({ code: 'client_not_found' });
  });
  test('purchase list validates id and uses authenticated salon', async () => {
    store.listPurchasesByClient.mockResolvedValue([{ id: 10 }]);
    expect((await request('/clients/7/purchases', 'admin')).data).toEqual([{ id: 10 }]);
    expect(store.listPurchasesByClient).toHaveBeenCalledWith(1, 7);
    expect((await request('/clients/0/purchases', 'admin')).status).toBe(400);
    expect((await request('/clients/7/purchases', 'specialist')).status).toBe(403);
  });
  test('inline appointment goods routes enforce roles and server tenant claims', async () => {
    const view = { recordId: 90, version: 0, documents: [], lines: [], total: 0, paid: 0, outstanding: 0 };
    const getSpy = jest.spyOn(appointmentGoods, 'get').mockResolvedValue(view);
    const saveSpy = jest.spyOn(appointmentGoods, 'save').mockResolvedValue({ ...view, version: 1 });
    const reserveSpy = jest.spyOn(appointmentGoods, 'reserveCode').mockResolvedValue({ id: REQUEST_ID, value: 'ABCD', kind: 'certificate', goodRowId: 3, status: 'reserved' });
    expect((await request('/records/90/goods?clientId=7', 'specialist')).status).toBe(403);
    expect((await request('/records/90/goods?clientId=7', 'admin')).status).toBe(200);
    expect(getSpy).toHaveBeenCalledWith(1, 90, 7);
    expect((await request('/records/90/goods', 'owner', { version: 0, clientId: 7, requestId: REQUEST_ID, lines: [], salonId: 99 }, 'PUT')).status).toBe(200);
    expect(saveSpy).toHaveBeenCalledWith(1, 4, 90, expect.objectContaining({ salonId: 99 }), expect.any(Object));
    expect((await request('/goods/3/code-reservations', 'admin', { requestId: REQUEST_ID, salonId: 99 })).status).toBe(201);
    expect(reserveSpy).toHaveBeenCalledWith(1, 4, 3, REQUEST_ID, expect.any(Function));
    getSpy.mockRestore(); saveSpy.mockRestore(); reserveSpy.mockRestore();
  });
});
describe('missing local client fallback', () => {
  const salon = { id: 1, yclients_company_id: 123 };
  beforeEach(() => {
    q.mockImplementation(async sql => ({ rows: /FROM salons/.test(sql) ? [salon] : /INSERT INTO clients/.test(sql) ? [client] : [] }));
  });
  test('unknown phone never leaves the salon database', async () => {
    await expect(sales.resolveClient(1, { phone: '79990000001' }, q)).rejects.toMatchObject({status:404, code:'client_not_found'});
    expect(yc.ycSearchClientIdByPhone).not.toHaveBeenCalled();
    expect(q.mock.calls.some(([sql]) => /INSERT/.test(sql))).toBe(false);
  });
  test('missing salon does not call YClients', async () => {
    q.mockResolvedValue({ rows: [] });
    await expect(sales.resolveClient(1, { phone: '79990000001' }, q)).rejects.toMatchObject({ status: 404 });
    expect(yc.ycSearchClientIdByPhone).not.toHaveBeenCalled();
  });
});

test('sale codes must match quantities and be unique within the sale', () => {
  const {requested}=require('./services/stock/sale-abonements');
  for (const codes of [['X'],['X','X'],['','Y'],['X','<invalid>']])
    expect(()=>requested([{typeId:1,qty:2,codes}])).toThrow();
  expect(()=>requested([{typeId:1,qty:1,codes:['A']},{typeId:2,qty:1,codes:['A']}])).toThrow();
});
