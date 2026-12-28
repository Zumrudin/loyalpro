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

test('ошибка YClients разворачивается в message (ycError)', async () => {
  axios.get.mockRejectedValue({ response: { status: 400,
    data: { meta: { message: 'Не указан номер телефона' } } } });
  await expect(yc.ycGet({}, '/loyalty/certificates/'))
    .rejects.toThrow('Не указан номер телефона');
});
