'use strict';

jest.mock('./middleware/auth', () => ({
  ...jest.requireActual('./middleware/auth'),
  auth(req, res, next) { req.user = { role: req.get('role'), salonId: 7, userId: 4 }; next(); },
}));
jest.mock('./db', () => ({ db: { any: jest.fn(async () => []) } }));
jest.mock('./services/stock/store');
jest.mock('./services/stock/operations');
jest.mock('./services/economics/store');
jest.mock('./services/appointment-access');
jest.mock('./services/journal-access');
jest.mock('./services/stock/documents', () => ({ transaction: (sid, fn) => fn(jest.fn()) }));

const express = require('express');
const store = require('./services/stock/store');
const operations = require('./services/stock/operations');
const economics = require('./services/economics/store');
const { getAppointmentAccess } = require('./services/appointment-access');
const { getJournalAccess, listJournalStaff } = require('./services/journal-access');
const { apiAuthGuard } = require('./routes/index');
let server, base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiAuthGuard);
  app.use('/api/stock', require('./routes/stock'));
  app.use('/api/economics', require('./routes/economics'));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});
afterAll(() => new Promise(resolve => server.close(resolve)));

async function call(path, method = 'GET', role = 'admin_cashier', revision) {
  const response = await fetch(base + path, { method, headers: { role, 'Content-Type': 'application/json' },
    body: method === 'PUT' ? JSON.stringify({ salonId: 99, services: [{ serviceId: 5, count: 1, revision, lines: [{ goodRowId: 11, qtyBase: 2 }] }] }) : undefined });
  return { status: response.status, data: await response.json() };
}

test('cashier reads salon stock and cards without finance or phone lookup', async () => {
  store.listGoodsWithBalances.mockResolvedValue([{ id: 1, balances: [], local_note: 'private' }]);
  store.listGoods.mockResolvedValue([]);
  store.balances.mockResolvedValue([]);
  store.listStorages.mockResolvedValue([]);
  store.distinctCategoryPaths.mockResolvedValue([]);
  operations.listOperations.mockResolvedValue({ operations: [] });
  economics.listTechCards.mockResolvedValue([]);
  for (const path of ['/stock/catalog-filters', '/stock/balances', '/stock/operations/services',
    '/stock/operations?client_search=test', '/economics/tech-cards?catalog=1']) {
    expect((await call(path)).status).toBe(200);
    expect((await call(path, 'GET', 'specialist')).status).toBe(403);
  }
  expect((await call('/stock/goods?salonId=99')).data.goods).toEqual([{ id: 1, balances: [] }]);
  expect(store.listGoodsWithBalances).toHaveBeenCalledWith(7, expect.anything());
  expect(operations.listOperations).toHaveBeenCalledWith(7, expect.objectContaining({ clientSearch: null }));
  expect(economics.listCardBindingServices).toHaveBeenCalledWith(7);
});

test.each([
  ['GET','/stock/settings'], ['GET','/stock/dictionaries'], ['POST','/stock/goods'],
  ['PUT','/stock/goods/1'], ['POST','/stock/documents'], ['POST','/stock/documents/1/cancel'],
  ['GET','/stock/operations/export'], ['PUT','/stock/records/8/goods'], ['PUT','/stock/records/8/consumables/5'],
  ['POST','/economics/tech-cards/sync'], ['GET','/economics/coverage'], ['GET','/economics/pay-schemes'],
])('cashier denied %s %s', async (method, path) => expect((await call(path, method)).status).toBe(403));

test('visit access follows journal scope on read and inside write transaction', async () => {
  const path = '/stock/records/-8/consumables';
  getJournalAccess.mockResolvedValue({ positions: null, staffIds: [3], historyDays: null });
  listJournalStaff.mockResolvedValue([{ id: 3 }]);
  getAppointmentAccess.mockResolvedValue({ editComposition: true });
  store.consumableRecordIdentity.mockResolvedValue({ recordId: -8, recordIds: [-8] });
  const ctx = { staffId: 3, date: '2030-01-01', services: [{ id: 5 }], defaultStorage: { id: 2 },
    goods: [{ id: 11, unit_equals: 1 }], links: [], cards: [], overrides: [] };
  store.consumablesContext.mockResolvedValue(ctx);
  store.recordConsumableMovements.mockImplementation(async () => []);
  store.insertDocument.mockResolvedValue({ id: 21 });
  store.insertMovement.mockResolvedValue({ id: 22 });
  store.consumableMirrorKeys.mockResolvedValue([]);
  store.latestConsumableReceipts.mockResolvedValue([]);
  expect((await call(path, 'PUT', 'specialist')).status).toBe(403);
  const visit = (await call(path)).data;
  expect(visit.editable).toBe(true);
  expect((await call(path, 'PUT', 'admin_cashier', visit.services[0].revision)).status).toBe(200);
  expect(store.consumablesContext).toHaveBeenCalledWith(7, -8, expect.any(Function), expect.anything());
  expect(store.insertDocument).toHaveBeenCalledWith(expect.any(Function), 7,
    expect.objectContaining({ createdBy: 4, recordId: -8, kind: 'consumable' }));
  expect(store.insertMovement).toHaveBeenCalledWith(expect.any(Function), 7,
    expect.objectContaining({ qtyBase: -2, goodRowId: 11, storageId: 2 }));
  getAppointmentAccess.mockResolvedValue({ editComposition: false });
  expect((await call(path)).data.editable).toBe(false);
  expect((await call(path, 'PUT')).status).toBe(403);
  getAppointmentAccess.mockResolvedValue({ editComposition: true });
  store.consumablesContext.mockResolvedValue({ ...ctx, staffId: 4 });
  expect((await call(path)).status).toBe(403);
  expect((await call(path, 'PUT')).status).toBe(403);
  getJournalAccess.mockResolvedValue({ positions: null, staffIds: null, historyDays: 0 });
  store.consumablesContext.mockResolvedValue({ ...ctx, date: '2000-01-01' });
  expect((await call(path, 'PUT')).status).toBe(403);
  expect(store.insertDocument).toHaveBeenCalledTimes(1);
});
