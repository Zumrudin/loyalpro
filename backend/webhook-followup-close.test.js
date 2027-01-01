'use strict';
// record create → ожидание ответа Милы гасится по номеру клиента
// (followup-queue.closeByPhone). Отмена/удаление/неявка ожидание не трогают.

jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, pool: {} }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/loyalty', () => ({
  getLoyaltySettings: jest.fn(), processRecordEvent: jest.fn(), processFinancesOperation: jest.fn(),
}));
jest.mock('./services/notifications', () => ({ handleRecordEvent: jest.fn(async () => {}) }));
jest.mock('./services/care/enroll', () => ({ handleRecordEvent: jest.fn(async () => {}) }));
jest.mock('./services/reminders/enroll', () => ({
  handleRecordEvent: jest.fn(async () => {}), handleAttribution: jest.fn(async () => {}),
}));
jest.mock('./services/client-upsert', () => ({ upsertClientFromYc: jest.fn() }));
jest.mock('./services/agent/followup-queue', () => ({ closeByPhone: jest.fn(async () => 1) }));

const { db } = require('./db');
const followupQueue = require('./services/agent/followup-queue');
const router = require('./routes/webhook');

const WEBHOOK_SECRET = 's'.repeat(32);
const SALON = { id: 1, yclients_company_id: '668791', yclients_webhook_secret: WEBHOOK_SECRET, is_active: true };

async function post(payload) {
  const layer = router.stack.find(l => l.route && l.route.path === '/webhook.v2/:companyId');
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
});

test.each(['create','update','delete'])('external %s cannot close a local follow-up', async status => {
  await post({resource:'record',status,data:{id:5}});
  expect(followupQueue.closeByPhone).not.toHaveBeenCalled();
  expect(db.one).not.toHaveBeenCalled();
});
