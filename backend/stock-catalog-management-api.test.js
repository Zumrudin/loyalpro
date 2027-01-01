'use strict';

jest.mock('./config', () => ({ JWT_SECRET: require('node:crypto').randomBytes(32) }));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() }, withTransaction: jest.fn() }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycPost: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('./config');
const { db, withTransaction } = require('./db');
const { ycGet, ycPost } = require('./services/yclients');
const stock = require('./routes/stock');

const category = { id: 11, path: 'Уход', archived: false };
const query = jest.fn();
let server, base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/stock', stock);
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + server.address().port + '/api/stock';
});
afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  jest.resetAllMocks();
  withTransaction.mockImplementation(run => run({ query }));
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('FOR UPDATE')) return { rows: [category] };
    if (sql.includes('INSERT INTO stock_local_categories')) return { rows: [{ id: 12, path: params[1], archived: false }] };
    return { rows: [], rowCount: 0 };
  });
});
afterEach(() => {
  expect(ycGet).not.toHaveBeenCalled();
  expect(ycPost).not.toHaveBeenCalled();
});

// The current session role must override the original role in the signed claims.
async function request(method, path, role, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) {
    const session = { userId: 7, salonId: 3 };
    const signed = jwt.sign({ ...session, role: 'owner' }, JWT_SECRET);
    headers.Authorization = 'Bearer ' + signed;
    db.oneOrNone.mockImplementation(async (sql, args) =>
      sql.includes('FROM sessions') && args[0] === signed ? { ...session, role } : null);
  }
  const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
}

test.each([
  ['GET', '/local-categories'], ['POST', '/local-categories'], ['PUT', '/local-categories/11'],
  ['GET', '/replenishment?storage=5'],
])('%s %s rejects anonymous, specialist and cashier before any catalog access', async (method, path) => {
  for (const role of [null, 'specialist', 'admin_cashier']) {
    const response = await request(method, path, role);
    expect(response.status).toBe(role ? 403 : 401);
  }
  expect(db.any).not.toHaveBeenCalled();
  expect(withTransaction).not.toHaveBeenCalled();
});

test.each(['owner', 'admin'])('%s reads categories and replenishment only for the session salon', async role => {
  const row = { id: 27, title: 'Товар', balance: '2.5000', needed: '7.5000' };
  db.any.mockResolvedValueOnce([category]).mockResolvedValueOnce([row]);
  const tenant = 'salonId=99&salon_id=99';
  expect(await request('GET', '/local-categories?' + tenant, role)).toMatchObject({ status: 200, body: [category] });
  expect(await request('GET', '/replenishment?storage=5&' + tenant, role)).toMatchObject({
    status: 200, cache: 'no-store', body: { storageId: '5', complete: true, rows: [row] },
  });
  expect(db.any).toHaveBeenNthCalledWith(1, expect.stringMatching(/stock_local_categories WHERE salon_id\s*=\s*\$1/), [3]);
  expect(db.any).toHaveBeenNthCalledWith(2, expect.stringContaining('s.salon_id = $1 AND s.id = $2'), [3, '5']);
  expect(db.any.mock.calls[1][0]).toContain('g.salon_id = s.salon_id');
});

test.each(['owner', 'admin'])('%s creates a child and renames a category within the session salon', async role => {
  const spoofed = { salonId: 99, salon_id: 99 };
  const created = await request('POST', '/local-categories', role, { ...spoofed, title: 'Крем', parentId: 11 });
  expect(created).toMatchObject({ status: 201, body: { path: 'Уход › Крем' } });
  const renamed = await request('PUT', '/local-categories/11', role, { ...spoofed, title: 'Новый', expectedPath: category.path });
  expect(renamed).toMatchObject({ status: 200, body: { path: 'Новый' } });
  for (const [sql, params] of query.mock.calls) {
    expect(params[0]).toBe(3);
    expect(params).not.toContain(99);
    if (/^UPDATE/.test(sql)) expect(sql).toMatch(/salon_id\s*=\s*\$1/);
  }
  expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE yclients_goods_catalog'), [3, 'Уход', 'Новый']);
});

test.each([
  { expectedPath: 'Старая категория', title: 'Новое название' },
  { expectedPath: category.path, parentId: 11, title: 'Внутри себя' },
])('stale or cyclic category changes return 409 without updates', async body => {
  expect(await request('PUT', '/local-categories/11', 'admin', body)).toMatchObject({
    status: 409, body: { code: 'category_conflict' },
  });
  expect(query.mock.calls.some(([sql]) => /^UPDATE/.test(sql))).toBe(false);
});

test('missing category or warehouse is not disclosed, invalid IDs do not reach storage', async () => {
  expect((await request('PUT', '/local-categories/0', 'admin', {})).status).toBe(400);
  expect(withTransaction).not.toHaveBeenCalled();
  for (const suffix of ['', '?storage=-3', '?storage=3&storage=4', '?storage=1.5']) {
    expect((await request('GET', '/replenishment' + suffix, 'admin')).status).toBe(400);
  }
  expect(db.any).not.toHaveBeenCalled();
  expect((await request('PUT', '/local-categories/99', 'admin', { salonId: 99, archived: true })).status).toBe(404);
  db.any.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: null }]);
  expect((await request('GET', '/replenishment?storage=99&salonId=99', 'admin')).status).toBe(404);
  expect(await request('GET', '/replenishment?storage=5', 'admin')).toMatchObject({ status: 200, body: { rows: [] } });
});

test('active goods block archival and a uniqueness race returns 409 without database details', async () => {
  query.mockImplementationOnce(async () => ({ rows: [] }))
    .mockImplementationOnce(async () => ({ rows: [category] }))
    .mockImplementationOnce(async () => ({ rowCount: 1 }));
  expect(await request('PUT', '/local-categories/11', 'owner', { expectedPath: category.path, archived: true }))
    .toMatchObject({ status: 409, body: { code: 'category_conflict' } });
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining('stock_active'), [3, category.path]);
  withTransaction.mockRejectedValueOnce(Object.assign(new Error('internal detail'), { code: '23505' }));
  const response = await request('POST', '/local-categories', 'admin', { title: 'Крем' });
  expect(response.status).toBe(409);
  expect(JSON.stringify(response.body)).not.toContain('internal detail');
});
