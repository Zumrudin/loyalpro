'use strict';

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('./logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }),
}));
const axios = require('axios');
const yc = require('./services/yclients');

test('client passes have no YClients REST adapter', () => {
  expect(yc.ycGetClientAbonements).toBeUndefined();
});

test('legacy loyalty requests stop before HTTP', async () => {
  await expect(yc.ycGet({}, '/loyalty/certificates/')).rejects.toMatchObject({status:410});
  expect(axios.get).not.toHaveBeenCalled();
});
