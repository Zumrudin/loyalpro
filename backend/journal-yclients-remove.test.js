'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret', YC: 'https://api.yclients.test/api/v1' }));
jest.mock('axios', () => jest.fn());
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycHeaders: () => ({ Authorization: 'synthetic' }) }));
const axios = require('axios');
const yc = require('./services/journal/yclients');
const salon = { id: 3, yclients_company_id: 77 };
beforeEach(() => axios.mockReset());
test('journal deletion never contacts YClients', async () => {
  await expect(yc.remove(salon, 500)).rejects.toMatchObject({code:'local_sessions_only'});
  expect(axios).not.toHaveBeenCalled();
  expect(require('./services/yclients').ycGet).not.toHaveBeenCalled();
});
