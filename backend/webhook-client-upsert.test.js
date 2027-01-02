'use strict';

jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, withTransaction: run => run({ query: (...args) => require('./db').db.query(...args) }), pool: {} }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/loyalty', () => ({
  getLoyaltySettings: jest.fn(), processRecordEvent: jest.fn(), processFinancesOperation: jest.fn(),
}));
jest.mock('./services/notifications', () => ({ handleRecordEvent: jest.fn() }));
jest.mock('./services/care/enroll', () => ({ handleRecordEvent: jest.fn() }));
jest.mock('./services/reminders/enroll', () => ({ handleRecordEvent: jest.fn(), handleAttribution: jest.fn() }));
jest.mock('./services/client-upsert', () => ({ upsertClientFromYc: jest.fn() }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));

const { db } = require('./db');
const { getLoyaltySettings } = require('./services/loyalty');
const { upsertClientFromYc } = require('./services/client-upsert');
const { ycGet } = require('./services/yclients');
const router = require('./routes/webhook');

const WEBHOOK_SECRET = 's'.repeat(32);
const SALON = { id: 1, yclients_company_id: '668791', yclients_webhook_secret: WEBHOOK_SECRET, is_active: true };
const SETTINGS = { levels: [{ key: 'bronze', minSpent: 0, cashback: 5 }] };
const CLIENT = { id: 352092609, name: 'Андрюшова Елена Валерьевна', phone: '+79160000000', spent: 1373824, visits: 55 };

function handler() {
  const layer = router.stack.find(l => l.route && l.route.path === '/webhook.v2/:companyId');
  return layer.route.stack[0].handle;
}

async function post(payload) {
  const req = { params: { companyId: '668791' }, query: { key: WEBHOOK_SECRET }, body: payload };
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  await handler()(req, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.oneOrNone.mockResolvedValue(SALON);
  db.one.mockResolvedValue({ id: 1 });      // webhook_logs
  db.query.mockResolvedValue({ rowCount: 1, rows: [] });
  getLoyaltySettings.mockResolvedValue(SETTINGS);
  upsertClientFromYc.mockResolvedValue({ id: 3777 });
  ycGet.mockResolvedValue(CLIENT);
});

describe.each(['create','update','delete'])('legacy client %s', status => {
  test.each([[CLIENT],[{id:1}],[null]])('never updates, imports or queues %#',async data => {
    const res = await post({resource:'client',status,data});
    expect(res.json).toHaveBeenCalledWith({ok:true});
    for (const fn of [db.query,db.one,getLoyaltySettings,upsertClientFromYc,ycGet]) expect(fn).not.toHaveBeenCalled();
  });
});
