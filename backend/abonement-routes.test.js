'use strict';

jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.user ? next() : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({}),
}));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() }, withTransaction: jest.fn(fn => fn({})) }));
jest.mock('./services/abonement-access', () => ({ getAbonementAccess: jest.fn() }));
jest.mock('./services/abonements/store', () => ({ ...jest.requireActual('./services/abonements/store'),
  catalog: jest.fn(), group: jest.fn(), saveType: jest.fn(), mutate: jest.fn(), detail: jest.fn(), passes: jest.fn(),
}));
jest.mock('./services/abonements/refund', () => ({ processRefund: jest.fn() }));

const { db, withTransaction } = require('./db');
const { getAbonementAccess } = require('./services/abonement-access');
const store = require('./services/abonements/store');
const { processRefund } = require('./services/abonements/refund');
const register = require('./routes/abonements');
const finance = require('./routes/finance');

function call(router, method, url, role, body = {}) {
  return new Promise(resolve => {
    const user = role ? { role, salonId: 2, userId: 3 } : null;
    const res = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); } };
    router.handle({ method, url, body, query: {}, headers: {}, user }, res, () => resolve({ status: 404 }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  db.oneOrNone.mockResolvedValue(null);
  getAbonementAccess.mockResolvedValue({});
});

test.each([
  ['POST', '/types', {}, 'manageAbonementTypes'],
  ['PATCH', '/types/5', { applyToExisting: true }, 'manageAbonementTypes'],
  ['POST', '/groups', {}, 'manageAbonementGroups'],
  ['PATCH', '/groups/5', { archived: true }, 'manageAbonementGroups'],
  ['POST', '/passes', {}, 'sellAbonement'],
  ['POST', '/passes/5/actions', { kind: 'use' }, 'redeemAbonement'],
  ['POST', '/passes/5/actions', { kind: 'cancel' }, 'refundAbonement'],
  ['POST', '/passes/5/actions', { kind: 'adjust' }, 'adjustAbonement'],
])('%s %s authorizes by the saved pass permissions', async (method, path, body, permission) => {
  expect(await call(register, method, path + '?role=owner', 'admin', { ...body, [permission]: true })).toMatchObject({ status: 403 });
  expect(withTransaction).not.toHaveBeenCalled();
  getAbonementAccess.mockResolvedValue({ viewAbonements:true, [permission]: true });
  expect(await call(register, method, path, 'admin', body)).toMatchObject({ status: 200 });
});

test('cashier has register reads and balance adjustment with assigned rights; manual operations stay admin-only', async () => {
  getAbonementAccess.mockResolvedValue({ viewAbonements:true, adjustAbonement: true, sellAbonement: true, redeemAbonement: true, refundAbonement: true });
  expect(await call(register, 'GET', '/catalog', 'admin_cashier')).toMatchObject({ status: 200 });
  expect(await call(register, 'GET', '/passes', 'admin_cashier')).toMatchObject({ status: 200 });
  expect(await call(register, 'GET', '/passes/5', 'admin_cashier')).toMatchObject({ status: 200 });
  const adjustment = { kind: 'adjust', reason: 'Test reasoning', salonId: 10, actorId: 77 };
  expect(await call(register, 'POST', '/passes/5/actions', 'admin_cashier', adjustment)).toMatchObject({ status: 200 });
  expect(store.mutate).toHaveBeenLastCalledWith(expect.anything(), 2, 3, 5, adjustment);
  for (const kind of ['use', 'cancel', 'freeze', 'unfreeze', 'activate', 'extend']) {
    expect(await call(register, 'POST', '/passes/5/actions', 'admin_cashier', { kind, role: 'owner' })).toMatchObject({ status: 403 });
  }
  expect(await call(register, 'POST', '/passes', 'admin_cashier')).toMatchObject({ status: 403 });
  expect(await call(register, 'GET', '/passes', 'specialist')).toMatchObject({ status: 403 });
});

test('cashier pass refunds require the separate grant and pass only server-derived scope and actor', async () => {
  const path = '/refunds/abonements/5';
  expect(await call(finance, 'GET', path + '?refundAbonement=true', 'admin_cashier')).toMatchObject({ status: 403 });
  expect(processRefund).not.toHaveBeenCalled();
  getAbonementAccess.mockResolvedValue({ refundAbonement: true });
  expect(await call(finance, 'GET', path, 'admin_cashier')).toMatchObject({ status: 403 });
  getAbonementAccess.mockResolvedValue({ viewAbonements:true, refundAbonement: true });
  expect(await call(finance, 'GET', path, 'admin_cashier')).toMatchObject({ status: 200 });
  expect(processRefund).toHaveBeenLastCalledWith(expect.anything(), 2, 3, 5, null, undefined);
  db.oneOrNone.mockResolvedValue({ policy: { actions: [], accounts: [7], historyDays: 2 } });
  const body = { role: 'owner', salonId: 999, userId: 999, accounts: null, historyDays: null };
  expect(await call(finance, 'POST', path, 'admin_cashier', body)).toMatchObject({ status: 200 });
  expect(processRefund).toHaveBeenLastCalledWith(expect.anything(), 2, 3, 5, body,
    expect.objectContaining({ accounts: [7], historyDays: 2 }));
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND user_id=$2'), [2, 3]);
  expect(await call(finance, 'GET', '/refunds/5', 'admin_cashier')).toMatchObject({ status: 403 });
  expect(await call(finance, 'GET', '/operations', 'admin_cashier')).toMatchObject({ status: 403 });
  expect(await call(finance, 'GET', path, 'specialist')).toMatchObject({ status: 403 });
  expect(await call(finance, 'GET', path, null)).toMatchObject({ status: 401 });
});

test.each(['admin','admin_cashier'])('%s registry visibility is independent of operation grants', async role => {
  getAbonementAccess.mockResolvedValue({ sellAbonement:true, adjustAbonement:true, refundAbonement:true });
  for (const path of ['/passes','/passes/5']) {
    expect((await call(register,'GET',path+'?viewAbonements=true',role)).status).toBe(403);
  }
  expect((await call(register,'POST','/passes/5/actions',role,{kind:'adjust',viewAbonements:true})).status).toBe(403);
  expect(withTransaction).not.toHaveBeenCalled();
  expect((await call(register,'GET','/catalog',role)).status).toBe(200);
  getAbonementAccess.mockResolvedValue({ viewAbonements:true });
  for (const path of ['/passes','/passes/5']) expect((await call(register,'GET',path,role)).status).toBe(200);
  expect((await call(register,'POST','/passes/5/actions',role,{kind:'adjust'})).status).toBe(403);
});
