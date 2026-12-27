'use strict';
jest.mock('./config', () => ({ WEBHOOK_RATE_LIMIT: {} }));
jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn() } }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/loyalty', () => ({ getLoyaltySettings: jest.fn(), processRecordEvent: jest.fn(), processFinancesOperation: jest.fn() }));
jest.mock('./services/finance-external', () => ({ ingestTransaction: jest.fn(), cancel: jest.fn() }));
jest.mock('./services/economics', () => ({ handleGoodsEvent: jest.fn() }));
jest.mock('./services/stock', () => ({ handleGoodEvent: jest.fn() }));
jest.mock('./services/notifications', () => ({ handleRecordEvent: jest.fn() }));
jest.mock('./services/care/enroll', () => ({ handleRecordEvent: jest.fn() }));
jest.mock('./services/reminders/enroll', () => ({ handleRecordEvent: jest.fn(), handleAttribution: jest.fn() }));
jest.mock('./services/client-upsert', () => ({ upsertClientFromYc: jest.fn() }));
jest.mock('./services/yclients-client-identity', () => ({ currentClient: jest.fn() }));
jest.mock('./services/agent/followup-queue', () => ({ closeByPhone: jest.fn() }));
jest.mock('./services/agent-gate', () => ({ normalizePhoneKey: jest.fn() }));
jest.mock('./services/webhook-security-status', () => ({ record: jest.fn() }));
const { db } = require('./db');
const loyalty = require('./services/loyalty');
const external = require('./services/finance-external');
const economics = require('./services/economics');
const stock = require('./services/stock');
const router = require('./routes/webhook');
const handler = router.stack.find(l => l.route?.path === '/webhook.v2/:companyId').route.stack[0].handle;
const salon = { id: 7, yclients_company_id: 123, yclients_webhook_secret: 'synthetic-webhook-secret' };
function call(payload = { resource: 'finances_operation', status: 'create', data: { id: 8 } }, key = salon.yclients_webhook_secret) {
  const res = { headersSent: false, json: jest.fn(function () { this.headersSent = true; return this; }), status: jest.fn(function () { return this; }) };
  const done = handler({ params: { companyId: '123' }, query: { key }, body: payload }, res);
  return { res, done };
}
beforeEach(() => {
  jest.resetAllMocks();
  db.oneOrNone.mockResolvedValue(salon); db.one.mockResolvedValue({ id: 11 }); db.query.mockResolvedValue({ rowCount: 1, rows: [] });
  external.ingestTransaction.mockResolvedValue({ action: 'inserted' }); external.cancel.mockResolvedValue({ action: 'cancelled' });
  loyalty.processFinancesOperation.mockResolvedValue(); economics.handleGoodsEvent.mockResolvedValue(); stock.handleGoodEvent.mockResolvedValue();
});
const processedCalls = () => db.query.mock.calls.filter(([sql]) => /SET processed=TRUE/.test(sql));
const errorCalls = () => db.query.mock.calls.filter(([sql]) => /SET error_message/.test(sql));
test('ACK waits for durable log but not downstream handling', async () => {
  let persist, finish;
  db.one.mockImplementation(() => new Promise(resolve => { persist = resolve; }));
  external.ingestTransaction.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { res, done } = call();
  await Promise.resolve(); await Promise.resolve();
  expect(db.one).toHaveBeenCalledTimes(1); expect(res.json).not.toHaveBeenCalled();
  persist({ id: 11 }); await Promise.resolve(); await Promise.resolve();
  expect(res.json).toHaveBeenCalledWith({ ok: true });
  expect(external.ingestTransaction).toHaveBeenCalledTimes(1);
  expect(processedCalls()).toHaveLength(0);
  finish({ action: 'inserted' }); await done;
  expect(processedCalls()).toHaveLength(1);
});
test.each([false, true])('failed persistence returns 503 without business handlers (empty row=%s)', async empty => {
  if (empty) db.one.mockResolvedValue(null); else db.one.mockRejectedValue(new Error('PRIVATE_DATABASE_DETAIL'));
  const { res, done } = call(); await done;
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.json).toHaveBeenCalledWith({ error: 'webhook temporarily unavailable' });
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
});
test('wrong secret rejects before persistence and handlers', async () => {
  const { res, done } = call(undefined, 'wrong'); await done;
  expect(res.status).toHaveBeenCalledWith(401); expect(db.one).not.toHaveBeenCalled(); expect(external.ingestTransaction).not.toHaveBeenCalled();
});
test.each(['create', 'update'])('%s ingests same server-derived salon before live loyalty', async status => {
  const payload = { resource: 'finances_operation', status, salon_id: 999, data: { id: 8, salon_id: 999 } };
  const before = Date.now(); const { done } = call(payload); await done;
  expect(external.ingestTransaction).toHaveBeenCalledWith(salon, payload.data, { source: 'webhook', observedAt: expect.any(String) });
  const observedAt = external.ingestTransaction.mock.calls[0][2].observedAt;
  expect(Date.parse(observedAt)).toBeGreaterThanOrEqual(before);
  expect(loyalty.processFinancesOperation).toHaveBeenCalledWith(payload, salon, { skipRevenueMirror: true });
  expect(external.ingestTransaction.mock.invocationCallOrder[0]).toBeLessThan(loyalty.processFinancesOperation.mock.invocationCallOrder[0]);
  expect(loyalty.getLoyaltySettings).not.toHaveBeenCalled();
});
test('delete passes minimal ID and provider change time to external cancellation', async () => {
  const payload = { resource: 'finances_operation', status: 'delete', data: { id: 8, last_change_date: '2026-11-27T12:00:00+0300' } };
  const { done } = call(payload); await done;
  expect(external.cancel).toHaveBeenCalledWith(salon, 8, { source: 'webhook', observedAt: expect.any(String), sourceUpdatedAt: payload.data.last_change_date });
  expect(external.ingestTransaction).not.toHaveBeenCalled(); expect(processedCalls()).toHaveLength(1);
});
test('external failure is recorded safely while independent live loyalty still runs', async () => {
  external.ingestTransaction.mockRejectedValue(Object.assign(new Error('PRIVATE_PROVIDER_PAYLOAD'), { code: '23505' }));
  const { done } = call(); await done;
  expect(loyalty.processFinancesOperation).toHaveBeenCalledTimes(1); expect(processedCalls()).toHaveLength(0);
  expect(errorCalls()[0][1]).toEqual(['finance:23505', expect.any(Number), 11, 7, expect.any(String), 'review', [], ['finance']]);
  expect(JSON.stringify(db.query.mock.calls)).not.toContain('PRIVATE');
});
test.each([{ action: 'ambiguous' }, { action: 'skipped', reason: 'invalid_date' }])('unapplied invalid/ambiguous event is not marked processed %#', async result => {
  external.ingestTransaction.mockResolvedValue(result);
  const { done } = call(); await done;
  expect(processedCalls()).toHaveLength(0); expect(errorCalls()).toHaveLength(1);
});
test.each(['create', 'delete'])('stale %s never enters the live bonus path', async status => {
  external.ingestTransaction.mockResolvedValue({ action: 'stale' });
  external.cancel.mockResolvedValue({ action: 'stale' });
  const { done } = call({ resource: 'finances_operation', status, data: { id: 8 } }); await done;
  expect(loyalty.processFinancesOperation).not.toHaveBeenCalled(); expect(processedCalls()).toHaveLength(1);
});
test('ambiguous money-to-nonmoney transition remains unprocessed and never enters live bonuses', async () => {
  external.ingestTransaction.mockResolvedValue({ action: 'ambiguous', reason: 'money_became_non_money' });
  const { done } = call(); await done;
  expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
  expect(processedCalls()).toHaveLength(0); expect(errorCalls()).toHaveLength(1);
});
test('both independent finance failures remain visible', async () => {
  external.ingestTransaction.mockRejectedValue(new Error('private'));
  loyalty.processFinancesOperation.mockRejectedValue({ code: 'bonus_failed' });
  const { done } = call(); await done;
  expect(errorCalls()[0][1][0]).toBe('finance:error;loyalty:bonus_failed'); expect(processedCalls()).toHaveLength(0);
});
test.each(['goods_operations_receipt', 'good'])('goods failure remains unprocessed without loyalty settings: %s', async resource => {
  economics.handleGoodsEvent.mockRejectedValue({ code: 'goods_failed' }); stock.handleGoodEvent.mockRejectedValue({ code: 'catalog_failed' });
  loyalty.getLoyaltySettings.mockRejectedValue(new Error('settings unavailable'));
  const { done } = call({ resource, status: 'create', data: { id: 8 } }); await done;
  expect(loyalty.getLoyaltySettings).not.toHaveBeenCalled(); expect(processedCalls()).toHaveLength(0); expect(errorCalls()).toHaveLength(1);
});
test('unhandled malformed goods event remains in durable inbox with an explicit failure', async () => {
  economics.handleGoodsEvent.mockResolvedValue({ handled: false });
  const { done } = call({ resource: 'goods_operations_sale', status: 'update', data: { id: 8 } });
  await done;
  expect(processedCalls()).toHaveLength(0);
  expect(errorCalls()).toHaveLength(1);
  expect(errorCalls()[0][1][0]).toBe('goods:goods_unhandled');
  expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
});

test('unknown loyalty result stays visible even when the finance mirror succeeded', async () => {
  loyalty.processFinancesOperation.mockResolvedValueOnce({ reviewRequired: true, state: 'unknown' });
  await call().done;
  expect(processedCalls()).toHaveLength(0);
  expect(errorCalls()[0][1].slice(5)).toEqual(['review', [], ['loyalty']]);
});
