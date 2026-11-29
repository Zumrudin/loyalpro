'use strict';
jest.mock('./config', () => ({ MESSENGER_HEALTH: {} }));
const express = require('express');
const { createRouter } = require('./routes/messenger-health-heartbeat');
const secret = 'synthetic-monitor-header'.repeat(3);
let server;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
async function request(settings, heartbeat, supplied = secret, query = '') {
  const app = express();
  app.use('/heartbeat', createRouter({ settings, heartbeat, limit: (_req, _res, next) => next() }));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/heartbeat${query}`, {
    headers: { 'X-Monitor-Secret': supplied },
  });
  return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
}
const settings = { enabled: true, heartbeatSecret: secret, heartbeatSalonId: 71 };
test('requires dedicated secret and refuses unconfigured endpoint', async () => {
  const heartbeat = jest.fn();
  const r = await request({}, heartbeat);
  expect(r.status).toBe(503); expect(heartbeat).not.toHaveBeenCalled();
});
test('wrong secret cannot access database', async () => {
  const heartbeat = jest.fn();
  expect((await request(settings, heartbeat, 'wrong')).status).toBe(401);
  expect(heartbeat).not.toHaveBeenCalled();
});
test('server chooses salon and exposes only freshness', async () => {
  const heartbeat = jest.fn(async () => ({ enabled: true, checkedAt: '2026-11-29T12:00:00Z', internal: 'omit' }));
  const r = await request(settings, heartbeat, secret, '?salonId=72');
  expect(r).toEqual({ status: 200, body: { enabled: true, checkedAt: '2026-11-29T12:00:00Z' }, cache: 'no-store' });
  expect(heartbeat).toHaveBeenCalledWith(71);
});
test('database error is sanitized and becomes unavailable', async () => {
  const r = await request(settings, async () => { throw new Error('private database detail'); });
  expect(r).toMatchObject({ status: 503, body: { error: 'heartbeat_unavailable' } });
});
test('global kill switch is reported as disabled', async () => {
  const r = await request({ ...settings, enabled: false }, async () => ({ enabled: true }));
  expect(r.body).toEqual({ enabled: false, checkedAt: null });
});
