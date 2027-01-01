'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret', YC: 'https://example.invalid/api', YCLIENTS_INTEGRATION_USER_TOKEN: 'synthetic-token' }));
jest.mock('axios', () => jest.fn());
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycHeaders: jest.fn(() => ({ Authorization: 'synthetic' })) }));
const axios = require('axios');
const { ycGet, ycHeaders } = require('./services/yclients');
const yc = require('./services/journal/yclients');
const salon = { id: 3, yclients_company_id: 30 };
beforeEach(() => jest.clearAllMocks());
test.each(['records', 'getRecord'])('legacy adapter method %s reads no external visit data', async name => {
  await expect(yc[name](salon, 8, { includeConsumables: true })).rejects.toMatchObject({ status: 410 });
  expect(ycGet).not.toHaveBeenCalled();
});
test.each(['/records/30', '/record/30/8', '/schedule/30/5/2030-04-01/2030-04-01', '/staff/30', '/company/30/staff/schedule'])(
  'generic adapter also blocks legacy journal path %s', async path => {
    await expect(yc.list(salon, path)).rejects.toMatchObject({ status: 410 });
    expect(ycGet).not.toHaveBeenCalled();
  }
);
test.each(['/company/30/services/', '/service_categories/30'])('legacy catalog path %s cannot import into the journal', async path => {
  await expect(yc.list(salon, path)).rejects.toMatchObject({status:410});
  expect(ycGet).not.toHaveBeenCalled();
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
