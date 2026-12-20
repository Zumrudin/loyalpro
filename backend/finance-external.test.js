'use strict';
jest.mock('./db', () => ({ db: {}, withTransaction: jest.fn() }));
jest.mock('./services/finance-ops', () => ({ reconcileExternalOperation: jest.fn() }));
jest.mock('./services/revenue', () => ({ reconcileExternalRevenue: jest.fn() }));
const { withTransaction } = require('./db');
const finance = require('./services/finance-ops');
const revenue = require('./services/revenue');
const ext = require('./services/finance-external');
const transaction = () => ({ id: 1, date: '2026-11-01T10:00:00+03:00', amount: '125.50',
  account: { id: 10, title: 'Synthetic account', is_cash: true }, expense: { id: 20, title: 'Оказание услуг' },
  client: { id: 30, name: 'Sensitive synthetic', phone: 'DO_NOT_STORE', email: 'DO_NOT_STORE' },
  record_id: 40, sold_item_type: 'service', sold_item_id: 50, comment: 'Synthetic comment',
  last_change_date: '2026-11-01T10:01:00+03:00', unrelated_secret: 'DO_NOT_STORE' });
beforeEach(() => { jest.clearAllMocks(); });

test('normalizes money and retains useful links while dropping client PII/unrecognized fields', () => {
  const { payload } = ext.normalize(transaction());
  expect(payload).toMatchObject({ amount: 125.5, client: { id: 30 }, account: { id: 10 }, sold_item_id: 50, comment: 'Synthetic comment' });
  expect(JSON.stringify(payload)).not.toContain('DO_NOT_STORE');
  expect(payload.date).toBe('2026-11-01T07:00:00.000Z');
});
test.each([
  [{ amount: 'NaN' }, 'invalid_amount'], [{ amount: '1.001' }, 'invalid_amount'],
  [{ amount: '10000000000' }, 'invalid_amount'], [{ date: 'broken' }, 'invalid_date'], [{ id: 'x' }, 'invalid_id'],
])('rejects invalid or non-money input without opening a transaction', async (fields, reason) => {
  expect(await ext.ingestTransaction({ id: 1 }, { ...transaction(), ...fields })).toEqual({ action: 'skipped', reason });
  expect(withTransaction).not.toHaveBeenCalled();
});
test.each([null,{ id: 10, type_slug: 'bonus' }])('never imported non-money input is skipped after checking canonical ownership', async account => {
  const q = jest.fn(async () => ({ rows: [] }));
  withTransaction.mockImplementation(fn => fn({ query: q }));
  expect(await ext.ingestTransaction({ id: 1 }, { ...transaction(), account })).toEqual({ action: 'skipped', reason: 'non_money_account' });
  expect(q).toHaveBeenCalledWith(expect.stringContaining('WHERE salon_id=$1'), [1,1]);
  expect(revenue.reconcileExternalRevenue).not.toHaveBeenCalled();
  expect(finance.reconcileExternalOperation).not.toHaveBeenCalled();
});
test('negative expenses are valid money snapshots', () => {
  expect(ext.normalize({ ...transaction(), amount: '-12.05' }).payload.amount).toBe(-12.05);
});
test('zero account operation is retained as part of the complete external journal', () => {
  expect(ext.normalize({ ...transaction(), amount: 0 }).payload.amount).toBe(0);
});
test('full cancelled snapshot is written directly as cancelled, without active/revenue staging', async () => {
  const q = jest.fn(async sql => ({ rows: sql.startsWith('INSERT INTO finance_external_operations')
    ? [{ id: 9,salon_id: 1,yclients_operation_id: 1,status: 'cancelled' }] : [] }));
  withTransaction.mockImplementation(fn => fn({ query: q }));
  revenue.reconcileExternalRevenue.mockResolvedValue(null);
  finance.reconcileExternalOperation.mockResolvedValue({ action: 'cancelled', operationId: 4, created: true });
  const result = await ext.ingestCancelledTransaction({ id: 1 }, { ...transaction(), sold_item_title: 'T'.repeat(600) });
  expect(result).toMatchObject({ action: 'cancelled', created: true });
  const insert = q.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO finance_external_operations'));
  expect(insert[1][4]).toBe('cancelled');
  expect(JSON.parse(insert[1][5]).sold_item_title).toHaveLength(500);
  expect(revenue.reconcileExternalRevenue.mock.calls[0][3].cancelled).toBe(true);
  expect(finance.reconcileExternalOperation.mock.calls[0][1]).toMatchObject({ fullCancellation: true, external: { status: 'cancelled' } });
});
test('invalid full cancelled snapshot does not create a tombstone with invented data', async () => {
  expect(await ext.ingestCancelledTransaction({ id: 1 }, { ...transaction(), date: 'invalid' })).toEqual({ action: 'skipped', reason: 'invalid_date' });
  expect(withTransaction).not.toHaveBeenCalled();
});
test('freshness rejects old observations and old source versions; in-flight snapshot cannot resurrect tombstone', () => {
  const existing = { observed_at: '2026-11-01T12:00:00Z', source_updated_at: '2026-11-01T11:00:00Z', status: 'cancelled' };
  expect(ext.stale(existing, { observedAt: '2026-11-01T10:00:00Z', status: 'active' })).toBe(true);
  expect(ext.stale(existing, { observedAt: '2026-11-01T13:00:00Z', sourceUpdatedAt: '2026-11-01T09:00:00Z', status: 'active' })).toBe(true);
  expect(ext.stale(existing, { observedAt: existing.observed_at, status: 'active' })).toBe(true);
  expect(ext.stale(existing, { observedAt: '2026-11-01T13:00:00Z', sourceUpdatedAt: '2026-11-01T12:30:00Z', status: 'active' })).toBe(false);
});
test('stale operation stops before any mirror write', async () => {
  const q = jest.fn(async sql => ({ rows: sql.includes('FOR UPDATE') ? [{ id: 9, observed_at: '2026-11-03T00:00:00Z' }] : [] }));
  withTransaction.mockImplementation(fn => fn({ query: q }));
  expect(await ext.ingestTransaction({ id: 1 }, transaction(), { observedAt: '2026-11-02T00:00:00Z' })).toEqual({ action: 'stale', externalId: 9 });
  expect(revenue.reconcileExternalRevenue).not.toHaveBeenCalled();
  expect(finance.reconcileExternalOperation).not.toHaveBeenCalled();
  expect(q.mock.calls.some(([sql]) => /INSERT|UPDATE finance/.test(sql))).toBe(false);
});
test('ambiguous finance match throws inside transaction to roll back all mirrors, then returns a report', async () => {
  let rolledBack = false;
  const q = jest.fn(async sql => ({ rows: sql.startsWith('INSERT INTO finance_external_operations') ? [{ id: 9, salon_id: 1, yclients_operation_id: 1, status: 'active' }] : [] }));
  withTransaction.mockImplementation(async fn => { try { return await fn({ query: q }); } catch (e) { rolledBack = true; throw e; } });
  revenue.reconcileExternalRevenue.mockResolvedValue({ id: 4 });
  finance.reconcileExternalOperation.mockResolvedValue({ action: 'ambiguous', reason: 'journal_overlap' });
  expect(await ext.ingestTransaction({ id: 1 }, transaction())).toEqual({ action: 'ambiguous', reason: 'journal_overlap' });
  expect(rolledBack).toBe(true);
});
