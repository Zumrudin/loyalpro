'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() } }));
const { db } = require('./db');
const store = require('./services/stock/store');
const q = jest.fn();
const date = new Date('2026-12-12T10:00:00+03:00');
beforeEach(() => { jest.resetAllMocks(); q.mockResolvedValue({ rows: [{ id: 30 }] }); });

test('insertDocument writes payment fields after existing parameters', async () => {
  expect(await store.insertDocument(q, 1, { kind: 'receipt', status: 'posted', storageId: 10,
    supplierId: 20, docDate: date, totalCost: 125, isPaid: true, paidAt: date })).toEqual({ id: 30 });
  const [sql, params] = q.mock.calls[0];
  expect(sql).toMatch(/request_hash, is_paid, paid_at/);
  expect(params).toEqual([1, 'receipt', 'posted', 10, null, 20, null, null, null, null,
    date, null, 125, null, null, null, null, true, date]);
});
test.each([
  ['receipt', undefined], ['receipt', false], ['sale', true], ['writeoff', true],
])('insertDocument defaults or clears payment for %s / %s', async (kind, isPaid) => {
  await store.insertDocument(q, 1, { kind, status: 'posted', docDate: date, isPaid, paidAt: date });
  expect(q.mock.calls[0][1].slice(-2)).toEqual([false, null]);
});
test('updateDocumentHeader uses transaction and tenant, replaces only editable header', async () => {
  expect(await store.updateDocumentHeader(q, 1, 30, { docDate: date, storageId: 10, supplierId: 20,
    comment: 'Тест', totalCost: 125, isPaid: true, paidAt: date })).toEqual({ id: 30 });
  const [sql, params] = q.mock.calls[0];
  expect(sql).toMatch(/WHERE salon_id = \$1 AND id = \$2/);
  expect(sql).toContain("updated_at = GREATEST(clock_timestamp(), updated_at + INTERVAL '1 millisecond')");
  expect(sql).toMatch(/kind = 'receipt'/);
  expect(sql).not.toMatch(/SET kind|origin =|status =|finance_operations/);
  expect(params).toEqual([1, 30, date, 10, 20, 'Тест', 125, true, date]);
});
test('updateDocumentHeader clears optional fields and stale paidAt when unchecked', async () => {
  q.mockResolvedValue({ rows: [] });
  expect(await store.updateDocumentHeader(q, 2, 30, { docDate: date, storageId: 10,
    totalCost: 0, isPaid: false, paidAt: date })).toBeNull();
  expect(q.mock.calls[0][1]).toEqual([2, 30, date, 10, null, null, 0, false, null]);
});
test('supplierById reads within transaction and scopes by salon', async () => {
  expect(await store.supplierById(2, 20, q)).toEqual({ id: 30 });
  expect(q).toHaveBeenCalledWith(expect.stringMatching(/WHERE salon_id = \$1 AND id = \$2/), [2, 20]);
  expect(db.oneOrNone).not.toHaveBeenCalled();
  q.mockResolvedValue({ rows: [] });
  expect(await store.supplierById(2, 20, q)).toBeNull();
});
test('supplierById supports ordinary reads including archived supplier', async () => {
  db.oneOrNone.mockResolvedValue({ id: 20, is_active: false });
  expect(await store.supplierById(1, 20)).toEqual({ id: 20, is_active: false });
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringMatching(/WHERE salon_id = \$1 AND id = \$2/), [1, 20]);
});
