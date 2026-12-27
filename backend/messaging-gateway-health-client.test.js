'use strict';

jest.mock('axios', () => jest.fn());
jest.mock('./config', () => ({ MESSAGING_GATEWAY: { url: 'http://gateway.invalid/', secret: 'synthetic-secret' } }));

const axios = require('axios');
const gateway = require('./services/messaging/gateway-client');

beforeEach(() => axios.mockReset());

test('health and alert requests use an authenticated salon scope, a ten-second timeout and no redirects', async () => {
  axios.mockResolvedValue({ data: { marker: true } });
  await gateway.health(7, 5);
  await gateway.verifyGroup(7, '-100123', 42, 5);
  await gateway.sendGroup(7, '-100123', 42, 'Synthetic alert', 5);
  await gateway.groupDeliveryStatus(7, 'g21', 5);
  const settings = {
    headers: { 'X-Gateway-Secret': 'synthetic-secret', 'X-Gateway-Salon-Id': '5' },
    timeout: 10000, maxRedirects: 0,
  };
  const base = 'http://gateway.invalid/internal/accounts/7/';
  expect(axios).toHaveBeenNthCalledWith(1, expect.objectContaining({ ...settings, method: 'get', url: base + 'health' }));
  expect(axios).toHaveBeenNthCalledWith(2, expect.objectContaining({ ...settings, method: 'get', url: base + 'alert-destination', params: { chatId: '-100123', topicId: 42 } }));
  expect(axios).toHaveBeenNthCalledWith(3, expect.objectContaining({ ...settings, method: 'post', url: base + 'alert-deliveries', data: { chatId: '-100123', topicId: 42, text: 'Synthetic alert' } }));
  expect(axios).toHaveBeenNthCalledWith(4, expect.objectContaining({ ...settings, method: 'get', url: base + 'alert-deliveries/g21' }));
});

test('diagnostic and alert failures preserve safe codes and strip raw response or transport details', async () => {
  axios.mockRejectedValueOnce({ response: { status: 422, data: { error: 'group_forbidden', detail: 'synthetic private detail' } } });
  await expect(gateway.sendGroup(7, '-100123', null, 'Synthetic alert', 5)).rejects.toMatchObject({
    message: 'group_forbidden', code: 'group_forbidden', status: 422,
  });
  axios.mockRejectedValueOnce({ response: { status: 503, data: { error: 'synthetic private detail' } } });
  await expect(gateway.health(7, 5)).rejects.toMatchObject({ message: 'uncertain', code: 'uncertain', status: 503 });
  axios.mockRejectedValueOnce(new Error('synthetic transport details'));
  await expect(gateway.health(7, 5)).rejects.toMatchObject({ message: 'uncertain', code: 'uncertain', status: 502 });
});
