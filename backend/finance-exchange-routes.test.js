'use strict';

jest.mock('./db', () => ({
  db: {
    any: jest.fn(),
    oneOrNone: jest.fn()
  },
  withTransaction: jest.fn()
}));
jest.mock('./config', () => ({
  JWT_SECRET: 'synthetic'
}));
jest.mock('./logger', () => ({
  createLogger: () => ({
    error() {},
    warn() {},
    info() {}
  })
}));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({})
}));
jest.mock('./routes/finance', () => ({
  _test: {
    parseFilters: q => q,
    buildWhere: jest.fn((salon, f) => ({
      where: 'f.salon_id=$1 AND f.account_id=ANY($2::bigint[])',
      params: [salon, f.access?.accounts || []]
    })),
    ROW_SQL: 'SELECT row_data',
    SUMMARY_SQL: 'SELECT summary_data',
    mapRow: r => r
  }
}));
const router = require('./routes/finance-exchange');
const {
  db
} = require('./db');
const query = require('./routes/finance')._test;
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
      headers: {},
      _body: true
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
    }, error => resolve({
      status: error ? 500 : 404
    }));
  });
}
beforeEach(() => {
  jest.clearAllMocks();
  db.any.mockResolvedValue([]);
  db.oneOrNone.mockImplementation(async sql => sql.includes('INSERT INTO') ? {
    id: 1
  } : {
    total: 0
  });
});
test('export permission is distinct from file listing and import permission', async () => {
  const access = {
    granted: true,
    accounts: null,
    historyDays: null,
    actions: ['view']
  };
  expect((await call('/export.xlsx', access)).status).toBe(403);
  expect((await call('/import/template.xlsx', access)).status).toBe(403);
  expect((await call('/files', access)).status).toBe(200);
  expect((await call('/files/1/download', access)).status).toBe(403);
});
test('restricted fresh export propagates exact scope, snapshots remain denied', async () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: 7,
    actions: ['export', 'view']
  };
  expect((await call('/export.xlsx', access)).status).toBe(200);
  expect(query.buildWhere).toHaveBeenCalledWith(7, expect.objectContaining({
    access
  }));
  expect((await call('/files/1/download', access)).status).toBe(403);
  expect((await call('/files', access)).status).toBe(403);
});
test('scoped employee can export only with explicit opt-in grant', async () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: null,
    actions: ['export']
  };
  const user = {
    salonId: 7,
    userId: 2,
    role: 'admin_cashier'
  };
  expect((await call('/export.xlsx', null, user)).status).toBe(403);
  expect((await call('/export.xlsx', access, user)).status).toBe(200);
});
test('export omits broad branch/account running totals under restricted policies', async () => {
  db.oneOrNone.mockImplementation(async sql => sql.includes('INSERT INTO') ? {
    id: 1
  } : {
    total: 1,
    branch_balance: 999999
  });
  db.any.mockResolvedValue([{
    id: 1,
    date: '2026-12-01',
    amount: 100,
    status: 'confirmed',
    items: [],
    balanceComplete: true,
    balance: 999999
  }]);
  const result = await router._test.exportOperations({
    salonId: 7,
    userId: 1,
    query: {
      from: '2026-12-01',
      to: '2026-12-01'
    },
    access: {
      granted: true,
      accounts: [11],
      historyDays: null,
      actions: ['export']
    }
  });
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(result.buffer);
  expect(wb.worksheets[0].getRow(2).getCell('U').value).toBe('Нет данных');
  expect(wb.worksheets[1].getRow(9).getCell(2).value).toBe('Нет данных');
});
