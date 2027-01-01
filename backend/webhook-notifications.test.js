'use strict';
jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, pool: {} }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/loyalty', () => ({
  getLoyaltySettings: jest.fn(), processRecordEvent: jest.fn(async () => {}), processFinancesOperation: jest.fn(),
}));
jest.mock('./services/notifications', () => ({ handleRecordEvent: jest.fn(async () => {}) }));
jest.mock('./services/care/enroll', () => ({ handleRecordEvent: jest.fn(async () => {}) }));
jest.mock('./services/reminders/enroll', () => ({
  handleRecordEvent: jest.fn(async () => {}), handleAttribution: jest.fn(async () => {}),
}));
jest.mock('./services/client-upsert', () => ({ upsertClientFromYc: jest.fn() }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(async () => ({ id: 9, name: 'Synthetic' })) }));
jest.mock('./services/agent/followup-queue', () => ({ closeByPhone: jest.fn(async () => 0) }));

const { db } = require('./db');
const loyalty = require('./services/loyalty');
const notifications = require('./services/notifications');
const care = require('./services/care/enroll');
const reminders = require('./services/reminders/enroll');
const router = require('./routes/webhook');

const WEBHOOK_SECRET = 's'.repeat(32);
const SALON = { id: 1, yclients_company_id: '668791', yclients_webhook_secret: WEBHOOK_SECRET, is_active: true };

async function post(payload) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/webhook.v2/:companyId');
  const req = { params: { companyId: '668791' }, query: { key: WEBHOOK_SECRET }, body: payload };
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  await layer.route.stack[0].handle(req, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.oneOrNone.mockResolvedValue(SALON);
  db.one.mockResolvedValue({ id: 1 });
  db.query.mockResolvedValue({ rowCount: 1, rows: [] });
  loyalty.getLoyaltySettings.mockResolvedValue({});
});

test.each(['create','update','delete'])('legacy %s never triggers local visit effects', async status => {
  for (const key of ['resource','resource_type']) {
    const res = await post({ [key]: 'record', status, data: { id: 5 } });
    expect(res.json).toHaveBeenCalledWith({ok:true});
  }
  expect(db.one).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
  expect(loyalty.processRecordEvent).not.toHaveBeenCalled();
  expect(notifications.handleRecordEvent).not.toHaveBeenCalled();
  expect(care.handleRecordEvent).not.toHaveBeenCalled();
  expect(reminders.handleRecordEvent).not.toHaveBeenCalled();
  expect(reminders.handleAttribution).not.toHaveBeenCalled();
});

test('не-record ресурсы уведомлений не порождают', async () => {
  await post({ resource: 'client', status: 'update', data: { id: 9 } });
  await post({ resource: 'finances_operation', status: 'create', data: { id: 3 } });
  expect(notifications.handleRecordEvent).not.toHaveBeenCalled();
});
