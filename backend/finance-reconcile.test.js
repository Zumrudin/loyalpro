'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn(), query: jest.fn() } }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
jest.mock('./services/finance-pull', () => ({ ...jest.requireActual('./services/finance-pull'), fetchRange: jest.fn() }));
jest.mock('./services/finance-external', () => ({ normalize: jest.fn(), ingestTransaction: jest.fn(), ingestCancelledTransaction: jest.fn(), cancel: jest.fn() }));
jest.mock('./services/finance-goods-sync', () => ({ hydrate: jest.fn() }));
const { db } = require('./db');
const pull = require('./services/finance-pull');
const external = require('./services/finance-external');
const goods = require('./services/finance-goods-sync');
const { reconcileSalon, reconcileRecentAllSalons, CANDIDATES_SQL } = require('./services/finance-reconcile');
const salon = { id: 7, yclients_company_id: 123 };
const from = '2026-11-01', to = '2026-11-26', observedAt = '2026-11-27T06:00:00Z';
const op = (id, date = '2026-11-20T12:00:00+03:00', extra = {}) => ({ id, date, amount: '25.50', account: { id: 3 }, ...extra });
const snapshot = (inside = [op(1)], outside = []) => ({ from, to, observedAt, complete: true,
  transactions: inside, allTransactions: [...inside, ...outside], outsideTransactions: outside });
const run = options => reconcileSalon(salon, { from, to, snapshot: snapshot(), ...options });
beforeEach(() => {
  jest.useFakeTimers().setSystemTime(Date.parse('2026-11-27T09:00:00Z'));
  jest.resetAllMocks();
  db.any.mockResolvedValue([]);
  external.normalize.mockImplementation(row => ({ payload: row }));
  external.ingestTransaction.mockResolvedValue({ action: 'inserted' }); external.cancel.mockResolvedValue({ action: 'cancelled' });
  external.ingestCancelledTransaction.mockResolvedValue({ action: 'cancelled' });
  goods.hydrate.mockResolvedValue({ requested: 0, resolved: 0, upserted: 0, catalogCreated: 0, missing: 0 });
});
afterEach(() => jest.useRealTimers());
test('dry report never ingests/cancels, goods hydration is explicitly read-only', async () => {
  db.any.mockResolvedValue([{ yclients_operation_id: 9 }]);
  const gs = [], cs = [];
  const result = await run({ goodsSnapshot: gs, catalogSnapshot: cs });
  expect(result).toMatchObject({ apply: false, sourceCount: 1, selectedCount: 1, missingCount: 1, ingested: 0, cancelled: 0 });
  expect(goods.hydrate).toHaveBeenCalledWith(salon, expect.any(Array), { apply: false, goodsSnapshot: gs, catalogSnapshot: cs });
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(external.cancel).not.toHaveBeenCalled(); expect(db.query).not.toHaveBeenCalled();
});
test('fetches missing snapshot, validates then hydrates before financial ingestion', async () => {
  pull.fetchRange.mockImplementation(async (_s, options) => options.deleted ? snapshot([]) : snapshot());
  const result = await run({ snapshot: null, apply: true });
  expect(pull.fetchRange).toHaveBeenCalledWith(salon, { from, to, onProgress: undefined });
  expect(pull.fetchRange).toHaveBeenCalledWith(salon, { from, to, onProgress: undefined, deleted: true });
  expect(result).toMatchObject({ ingested: 1, inserted: 1 });
  expect(goods.hydrate.mock.invocationCallOrder[0]).toBeLessThan(external.ingestTransaction.mock.invocationCallOrder[0]);
  expect(external.ingestTransaction).toHaveBeenCalledWith(salon, expect.objectContaining({ id: 1 }), { source: 'reconcile', observedAt: '2026-11-27T06:00:00.000Z' });
});
test('moved outside row is updated only if its ID existed in target; all source IDs prevent cancellation', async () => {
  db.any.mockResolvedValue([{ yclients_operation_id: '2' }, { yclients_operation_id: '4' }]);
  const result = await run({ apply: true, snapshot: snapshot([op(1)], [op(2, '2026-11-27T12:00:00Z'), op(3, '2026-10-31T12:00:00Z')]) });
  expect(external.ingestTransaction.mock.calls.map(c => c[1].id)).toEqual([1, 2]);
  expect(external.cancel).not.toHaveBeenCalled();
  expect(result).toMatchObject({ sourceCount: 1, allSourceCount: 3, movedCount: 1, selectedCount: 2, missingCount: 1, unverifiedMissingCount: 1, cancelled: 0 });
});
test('candidate read is tenant/time scoped and excludes other financial workflows', async () => {
  await run();
  expect(db.any).toHaveBeenCalledWith(CANDIDATES_SQL, [7, from, to, '2026-11-27T06:00:00.000Z']);
  for (const fragment of ["f.origin IN ('yclients','backfill')", "f.method IS DISTINCT FROM 'bonus'", "f.status='confirmed'", 'f.manual_document_id IS NULL', 'f.step_op_id IS NULL', 'f.journal_operation_id IS NULL', 'f.outbox_id IS NULL', 'f.stock_document_id IS NULL', 'f.updated_at <= $4', 'e.observed_at <= $4', 'e.salon_id=f.salon_id']) expect(CANDIDATES_SQL).toContain(fragment);
});
test.each([
  false, {}, { ...snapshot(), complete: false }, { ...snapshot(), from: '2026-10-01' },
  { ...snapshot(), allTransactions: null }, { ...snapshot(), transactions: {} },
  { ...snapshot(), observedAt: '2026-11-30T00:00:00Z' }, { ...snapshot(), observedAt: '2026-02-30T00:00:00Z' },
  { ...snapshot(), allTransactions: [op(1), op(1)] },
  { ...snapshot(), allTransactions: [op(1, 'bad')] },
  { ...snapshot(), transactions: [op(1, undefined, { amount: '26.00' })] },
  { ...snapshot(), transactions: [] },
  { ...snapshot(), outsideTransactions: [op(2)] },
])('invalid supplied snapshot fails before all DB reads/writes and hydration %#', async bad => {
  await expect(run({ apply: true, snapshot: bad })).rejects.toMatchObject({ code: 'invalid_snapshot' });
  expect(db.any).not.toHaveBeenCalled(); expect(external.cancel).not.toHaveBeenCalled(); expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(goods.hydrate).not.toHaveBeenCalled(); expect(pull.fetchRange).not.toHaveBeenCalled();
});
test('UTC/Moscow partition validation accepts equivalent normalized date representations', async () => {
  const row = op(1, '2026-11-01T00:30:00+0400'); // October 31 Moscow
  const result = await run({ snapshot: snapshot([], [row]) });
  expect(result).toMatchObject({ sourceCount: 0, outsideCount: 1, selectedCount: 0 });
});
test('known non-money and zero skips are explicit and never cancel a present source ID', async () => {
  db.any.mockResolvedValue([{ yclients_operation_id: 1 }, { yclients_operation_id: 2 }]);
  external.normalize.mockImplementation(row => ({ reason: row.id === 1 ? 'non_money_account' : 'zero_amount' }));
  external.ingestTransaction.mockResolvedValue({ action: 'skipped', reason: 'non_money_account' });
  const result = await run({ apply: true, snapshot: snapshot([op(1), op(2, undefined, { amount: 0 })]) });
  expect(result.skipped).toEqual({ non_money_account: 1, zero_amount: 1 });
  expect(external.ingestTransaction).toHaveBeenCalledTimes(1); expect(external.cancel).not.toHaveBeenCalled();
});
test.each([false,true])('previous money becoming nonmoney fails preflight before writes even in dry mode: apply=%s', async apply => {
  external.normalize.mockReturnValue({ reason: 'non_money_account' });
  external.ingestTransaction.mockResolvedValue({ action: 'ambiguous', reason: 'money_became_non_money' });
  await expect(run({ apply })).rejects.toMatchObject({ code: 'money_type_conflict' });
  expect(goods.hydrate).not.toHaveBeenCalled(); expect(external.cancel).not.toHaveBeenCalled(); expect(db.query).not.toHaveBeenCalled();
});
test('old nonmoney observation is counted as stale without changing a newer monetary fact', async () => {
  external.normalize.mockReturnValue({ reason: 'non_money_account' });
  external.ingestTransaction.mockResolvedValue({ action: 'stale' });
  const result = await run({ apply: false });
  expect(result.stale).toBe(1); expect(result.skipped.non_money_account).toBe(0);
  expect(external.cancel).not.toHaveBeenCalled(); expect(db.query).not.toHaveBeenCalled();
});
test('preflight invalid operation stops before goods writes or cancellation', async () => {
  external.normalize.mockReturnValue({ reason: 'invalid_amount' });
  await expect(run({ apply: true })).rejects.toMatchObject({ code: 'invalid_operation' });
  expect(goods.hydrate).not.toHaveBeenCalled(); expect(external.cancel).not.toHaveBeenCalled();
});
test('goods hydration failure stops all finance ingestion/cancellation', async () => {
  goods.hydrate.mockRejectedValue(new Error('private-provider-details'));
  await expect(run({ apply: true })).rejects.toMatchObject({ code: 'goods_hydration_failed' });
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(external.cancel).not.toHaveBeenCalled();
});
test.each([{ action: 'ambiguous' }, { action: 'skipped', reason: 'invalid_date' }, null])('incomplete ingestion stops before any cancellation %#', async outcome => {
  db.any.mockResolvedValue([{ yclients_operation_id: 9 }]);
  external.ingestTransaction.mockResolvedValueOnce({ action: 'inserted' }).mockResolvedValueOnce(outcome);
  await expect(run({ apply: true, snapshot: snapshot([op(1), op(2)]) })).rejects.toMatchObject({ code: 'ingest_incomplete', result: { ingested: 1, cancelled: 0 } });
  expect(external.cancel).not.toHaveBeenCalled();
});
test('failed ingestion returns only safe counters and never starts cancellations', async () => {
  db.any.mockResolvedValue([{ yclients_operation_id: 9 }]);
  external.ingestTransaction.mockRejectedValue(new Error('PRIVATE_TOKEN'));
  try { await run({ apply: true }); throw new Error('unexpected success'); }
  catch (e) { expect(e.code).toBe('ingest_failed'); expect(String(e)).not.toContain('PRIVATE'); expect(e.result.cancelled).toBe(0); }
  expect(external.cancel).not.toHaveBeenCalled();
});
test('complete empty snapshot reports missing operations without cancellation', async () => {
  db.any.mockResolvedValue([{ yclients_operation_id: 9 }]);
  expect(await run({ apply: true, snapshot: snapshot([]) })).toMatchObject({ cancelled: 0, missingCount: 1, unverifiedMissingCount: 1 });
  expect(external.cancel).not.toHaveBeenCalled();
});
test('repeating a snapshot uses same observedAt and keys, updating rather than duplicating', async () => {
  const first = await run({ apply: true });
  external.ingestTransaction.mockResolvedValue({ action: 'updated' });
  const second = await run({ apply: true });
  expect(first.inserted).toBe(1); expect(second).toMatchObject({ updated: 1, inserted: 0 });
  expect(external.ingestTransaction.mock.calls[0]).toEqual(external.ingestTransaction.mock.calls[1]);
});
test('cron uses seven Moscow calendar days, processes salons sequentially and isolates failures', async () => {
  jest.setSystemTime(Date.parse('2026-11-26T22:00:00Z'));
  const salons = [salon, { id: 8, yclients_company_id: 124 }];
  db.any.mockImplementation(async sql => sql.includes('FROM salons') ? salons : [{ yclients_operation_id: 9 }]);
  const sequence = [];
  pull.fetchRange.mockImplementation(async (s, period) => {
    sequence.push('fetch:' + s.id);
    if (s.id === 8) throw Object.assign(new Error('PRIVATE_ERROR'), { code: 'fetch_failed' });
    return { ...snapshot(), from: period.from, to: period.to, observedAt: '2026-11-26T21:00:00Z', transactions: [], allTransactions: [], outsideTransactions: [] };
  });
  goods.hydrate.mockImplementation(async s => { sequence.push('goods:' + s.id); return {}; });
  const result = await reconcileRecentAllSalons();
  expect(result).toMatchObject({ from: '2026-11-21', to: '2026-11-27', salons: 1, errors: 1, missingCount: 1, unverifiedMissingCount: 1, cancelled: 0, errorCodes: { fetch_failed: 1 } });
  expect(sequence).toEqual(['fetch:7', 'fetch:7', 'goods:7', 'fetch:8']);
  expect(db.any.mock.calls[0][0]).toContain('is_active=TRUE');
});
test('full cancelled snapshot is validated and ingested after active, without hydrating deleted goods', async () => {
  const deleted = snapshot([op(2,undefined,{ sold_item_type: 'goods_transaction',sold_item_id: 99 })]);
  const result = await run({ apply: true,cancelledSnapshot: deleted });
  expect(result).toMatchObject({ sourceCount: 1,sourceCancelledCount: 1,selectedCancelledCount: 1,ingested: 1,cancelled: 1 });
  expect(goods.hydrate.mock.calls[0][1].map(row => row.id)).toEqual([1]);
  expect(external.ingestCancelledTransaction).toHaveBeenCalledTimes(1);
  expect(external.ingestCancelledTransaction.mock.calls[0][1].id).toBe(2);
  expect(external.ingestTransaction.mock.invocationCallOrder[0]).toBeLessThan(external.ingestCancelledTransaction.mock.invocationCallOrder[0]);
  expect(external.cancel).not.toHaveBeenCalled();
});
test('overlapping or malformed cancelled snapshots fail before candidate reads and all writes', async () => {
  await expect(run({ apply: true,cancelledSnapshot: snapshot() })).rejects.toMatchObject({ code: 'conflicting_snapshots' });
  await expect(run({ apply: true,cancelledSnapshot: { ...snapshot([]),complete: false } })).rejects.toMatchObject({ code: 'invalid_snapshot' });
  expect(db.any).not.toHaveBeenCalled(); expect(goods.hydrate).not.toHaveBeenCalled();
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(external.ingestCancelledTransaction).not.toHaveBeenCalled();
});
test('cancelled history dry run counts rows but does not create either active or cancelled operations', async () => {
  const result = await run({ cancelledSnapshot: snapshot([op(2)]) });
  expect(result).toMatchObject({ sourceCancelledCount: 1,cancelled: 0 });
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(external.ingestCancelledTransaction).not.toHaveBeenCalled();
});
test('supplied active snapshot alone retains backward-compatible behavior without fetching deleted history', async () => {
  const result = await run({ apply: true });
  expect(result.sourceCancelledCount).toBe(0);
  expect(pull.fetchRange).not.toHaveBeenCalled(); expect(external.ingestCancelledTransaction).not.toHaveBeenCalled();
});
test('cancelled history failure is explicit after active ingestion, never inferred from missing IDs', async () => {
  external.ingestCancelledTransaction.mockResolvedValue({ action: 'ambiguous' });
  await expect(run({ apply: true,cancelledSnapshot: snapshot([op(2)]) })).rejects.toMatchObject({ code: 'cancelled_ingest_incomplete' });
  expect(external.cancel).not.toHaveBeenCalled();
});

test('history refuses an incomplete range before writing', async () => {
  db.any.mockResolvedValue([{yclients_operation_id:55}]);
  await expect(run({apply:true,localize:true,cancelledSnapshot:snapshot([])})).rejects.toMatchObject({code:'history_discrepancy'});
  expect(external.ingestTransaction).not.toHaveBeenCalled();
  expect(goods.hydrate).not.toHaveBeenCalled();
});
