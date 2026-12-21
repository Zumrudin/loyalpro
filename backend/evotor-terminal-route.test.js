'use strict';

// Real finance router and role guard; all persistence and Evotor effects are mocked.
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() } }));
jest.mock('./logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({}),
  requireRole: jest.requireActual('./middleware/auth').requireRole,
}));
jest.mock('./services/evotor-connection', () => ({
  check: jest.fn(),
  selectTerminal: jest.fn(),
}));
jest.mock('./services/finance-fiscal', () => ({
  history: jest.fn(), submit: jest.fn(), reconcile: jest.fn(), review: jest.fn(),
}));

const { db } = require('./db');
const evotor = require('./services/evotor-connection');
const fiscal = require('./services/finance-fiscal');
const policy = require('./services/finance-access-policy');
const router = require('./routes/finance');

function call({ user = { userId: 4, salonId: 7, role: 'owner' }, body = { terminalId: 'synthetic-terminal' }, query = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      set() { return this; },
      status(status) { this.statusCode = status; return this; },
      json(data) { resolve({ status: this.statusCode, data }); },
    };
    router.handle({ method: 'PUT', url: '/kkm/evotor/terminal', headers: {}, __user: user, body, query }, res,
      error => error ? reject(error) : resolve({ status: 404 }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  // Even an explicit unrestricted financial grant cannot authorize a non-owner.
  db.oneOrNone.mockResolvedValue({ policy: { actions: policy.ALL_ACTIONS, accounts: null, historyDays: null } });
  evotor.selectTerminal.mockResolvedValue({ connected: true, terminalId: 'synthetic-terminal' });
});

test('unauthenticated requests cannot select an Evotor terminal', async () => {
  expect((await call({ user: null })).status).toBe(401);
  expect(evotor.selectTerminal).not.toHaveBeenCalled();
  expect(db.oneOrNone).not.toHaveBeenCalled();
});

test.each(['admin', 'admin_cashier', 'specialist', 'unknown'])(
  '%s cannot select a terminal even with a financial permission grant', async role => {
    expect((await call({ user: { userId: 4, salonId: 7, role } })).status).toBe(403);
    expect(evotor.selectTerminal).not.toHaveBeenCalled();
    expect(evotor.check).not.toHaveBeenCalled();
  },
);

test.each([7, 12])('owner selection exclusively uses authenticated salon %s', async salonId => {
  const result = await call({
    user: { userId: 4, salonId, role: 'owner' },
    body: { terminalId: 'synthetic-terminal', salonId: 99, salon_id: 99 },
    query: { salonId: '99', salon_id: '99', terminalId: 'wrong-terminal' },
  });
  expect(result).toEqual({ status: 200, data: { connected: true, terminalId: 'synthetic-terminal' } });
  expect(evotor.selectTerminal).toHaveBeenCalledTimes(1);
  expect(evotor.selectTerminal).toHaveBeenCalledWith(salonId, 'synthetic-terminal');
  expect(evotor.check).not.toHaveBeenCalled();
  expect(fiscal.submit).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});

test('terminal id is taken only from the JSON body', async () => {
  await call({ body: {}, query: { terminalId: 'wrong-terminal' } });
  expect(evotor.selectTerminal).toHaveBeenCalledWith(7, undefined);
});

test('unexpected service errors return a generic response without error details', async () => {
  evotor.selectTerminal.mockRejectedValueOnce(new Error('synthetic-private-upstream-detail'));
  const result = await call();
  expect(result.status).toBe(500);
  expect(JSON.stringify(result.data)).not.toContain('synthetic-private-upstream-detail');
});
