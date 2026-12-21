'use strict';

jest.mock('./db', () => ({
  db: {
    any: jest.fn(),
    oneOrNone: jest.fn()
  }
}));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({})
}));
const router = require('./routes/finance-reports');
const {
  db
} = require('./db');
function call(url, access, user = {
  salonId: 7,
  userId: 1,
  role: 'admin'
}) {
  return new Promise(resolve => {
    router.handle({
      method: 'GET',
      url,
      query: {
        from: '2026-12-01',
        to: '2026-12-01'
      },
      __user: user,
      financeAccess: access,
      headers: {}
    }, {
      set() {
        return this;
      },
      statusCode: 200,
      status(s) {
        this.statusCode = s;
        return this;
      },
      json(data) {
        resolve({
          status: this.statusCode,
          data
        });
      },
      send(data) {
        resolve({
          status: this.statusCode,
          data
        });
      }
    }, () => resolve({
      status: 404
    }));
  });
}
beforeEach(() => {
  jest.clearAllMocks();
  db.any.mockResolvedValue([]);
  db.oneOrNone.mockResolvedValue({
    total: 0
  });
});
test('roles and report action are required', async () => {
  expect((await call('/reports/period', null, null)).status).toBe(401);
  expect((await call('/reports/period', null, {
    role: 'specialist'
  })).status).toBe(403);
  expect((await call('/reports/period', {
    granted: true,
    accounts: null,
    historyDays: null,
    actions: ['view']
  })).status).toBe(403);
});
test('scoped reports work but export requires separate action', async () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: null,
    actions: ['reports']
  };
  expect((await call('/reports/period', access)).status).toBe(200);
  expect(db.any.mock.calls[0][1]).toContainEqual([11]);
  expect((await call('/reports/period/export.xlsx', access)).status).toBe(403);
});
test('scoped source detail propagates SQL scope', async () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: null,
    actions: ['reports']
  };
  expect((await call('/reports/drilldown', access)).status).toBe(200);
  expect(db.any.mock.calls[0][1]).toContainEqual([11]);
});
test('employee report opt-in is explicit and still scoped', async () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: 7,
    actions: ['reports']
  };
  expect((await call('/reports/period', null, {
    salonId: 7,
    userId: 2,
    role: 'admin_cashier'
  })).status).toBe(403);
  expect((await call('/reports/period', access, {
    salonId: 7,
    userId: 2,
    role: 'admin_cashier'
  })).status).toBe(200);
  expect(db.any.mock.calls[0][1]).toContainEqual([11]);
});
