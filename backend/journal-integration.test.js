'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret', YC: 'https://example.invalid/api', YCLIENTS_INTEGRATION_USER_TOKEN: 'synthetic-token' }));
jest.mock('axios', () => jest.fn());
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycHeaders: jest.fn(() => ({ Authorization: 'synthetic' })) }));
const axios = require('axios');
const { ycGet, ycHeaders } = require('./services/yclients');
const yc = require('./services/journal/yclients');
const salon = { id: 3, yclients_company_id: 30 };
beforeEach(() => jest.clearAllMocks());
test('reads every page, including days with more than 200 appointments', async () => {
  ycGet.mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => ({ id: i + 1 }))).mockResolvedValueOnce([{ id: 201 }]);
  expect(await yc.records(salon, '2030-04-01')).toHaveLength(201);
  expect(ycGet.mock.calls[1][2]).toMatchObject({ page: 2, start_date: '2030-04-01', end_date: '2030-04-01' });
});
test('ignoring pagination and foreign-company records fail closed', async () => {
  ycGet.mockResolvedValue(Array.from({ length: 200 }, (_, i) => ({ id: i + 1 })));
  await expect(yc.records(salon, '2030-04-01')).rejects.toThrow();
  ycGet.mockResolvedValue([{ id: 1, company_id: 999 }]);
  await expect(yc.records(salon, '2030-04-01')).rejects.toThrow();
});
test('record IDs are verified inside authenticated company', async () => {
  ycGet.mockResolvedValue({ id: 8, company_id: 999 });
  await expect(yc.getRecord(salon, 8)).rejects.toThrow();
  expect(ycGet.mock.calls[0][1]).toBe('/record/30/8');
  expect(ycGet).toHaveBeenCalledWith(salon, '/record/30/8');
});
test('only payment reads request consumables; ordinary booking reads retain the original service shape', async () => {
  const record = { id: 8, company_id: 30, services: [{ id: 7 }] };
  ycGet.mockImplementation(async (_salon, _path, params) => params?.include_consumables === 1
    ? { ...record, services: [{ id: 7, staff_service_link: { id: 4 } }], goods_transactions: [] }
    : record);
  expect((await yc.getRecord(salon, 8)).services).toEqual([{ id: 7 }]);
  expect(ycGet).toHaveBeenNthCalledWith(1, salon, '/record/30/8');
  expect((await yc.getRecord(salon, 8, { includeConsumables: true })).goods_transactions).toEqual([]);
  expect(ycGet).toHaveBeenNthCalledWith(2, salon, '/record/30/8', { include_consumables: 1 });
});
test.each(['write','remove','pay','removePayment','markArrived'])('%s is refused before any network call', async name => {
  await expect(yc[name](salon, 8, {})).rejects.toMatchObject({status:410});
  expect(axios).not.toHaveBeenCalled();
  expect(ycGet).not.toHaveBeenCalled();
});
test('additive migration declares tenant primary key and no patient payload', () => {
  const { JOURNAL_DDL } = require('./migrations');
  expect(JOURNAL_DDL).toContain('CREATE TABLE IF NOT EXISTS');
  expect(JOURNAL_DDL).toContain('PRIMARY KEY (salon_id, operation_id)');
  expect(JOURNAL_DDL).not.toMatch(/phone|client_name|DROP|DELETE FROM/i);
});

test('incomplete sale state is rejected before exposing payment options', async () => {
 ycGet.mockResolvedValue({state:{items:[]},payment_methods:[]});await expect(yc.getSale(salon,80)).rejects.toThrow();
});
