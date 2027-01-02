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
test('wrong secret rejects before persistence and handlers', async () => {
  const { res, done } = call(undefined, 'wrong'); await done;
  expect(res.status).toHaveBeenCalledWith(401); expect(db.one).not.toHaveBeenCalled(); expect(external.ingestTransaction).not.toHaveBeenCalled();
});
describe.each(['finances_operation','goods_operations_receipt','good'])('%s retired', resource => {
  test.each(['create','update','delete'])('%s and repeat do not persist or apply', async status => {
    for (const data of [{id:8},{id:8},null]) {
      const {res,done} = call({resource,status,data});
      await done;
      expect(res.json).toHaveBeenCalledWith({ok:true});
    }
    for (const fn of [db.one,db.query,external.ingestTransaction,external.cancel,
      loyalty.processFinancesOperation,economics.handleGoodsEvent,stock.handleGoodEvent]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});
