'use strict';
const { observe } = require('./scripts/messenger-health-observer');
const at = Date.parse('2026-11-29T12:00:00Z');
function setup({ state = null, response = { enabled: true, checkedAt: new Date(at - 60000).toISOString() }, enabled = true } = {}) {
  let saved = state;
  const send = jest.fn(async () => {});
  const opts = { now: () => at, deliveryEnabled: enabled, send, readHeartbeat: async () => response,
    readState: async () => saved, writeState: async value => { saved = value; } };
  return { opts, send, state: () => saved };
}
test('fresh scheduled heartbeat and disabled monitor never send', async () => {
  for (const response of [{ enabled: true, checkedAt: new Date(at).toISOString() }, { enabled: false }]) {
    const x = setup({ response }); await observe(x.opts); expect(x.send).not.toHaveBeenCalled();
  }
});
test('unreachable endpoint requires five minutes of continuous failure', async () => {
  const x = setup({ response: null });
  expect((await observe(x.opts)).status).toBe('confirming');
  x.opts.now = () => at + 240000; expect((await observe(x.opts)).status).toBe('confirming');
  x.opts.now = () => at + 300000; expect((await observe(x.opts)).status).toBe('alerted');
  expect(x.send).toHaveBeenCalledTimes(1);
});
test('stale completed cycle alerts once, survives restart and reports recovery', async () => {
  const x = setup({ response: { enabled: true, checkedAt: new Date(at - 600000).toISOString() } });
  expect((await observe(x.opts)).status).toBe('alerted');
  expect((await observe(x.opts)).status).toBe('cooldown');
  x.opts.readHeartbeat = async () => ({ enabled: true, checkedAt: new Date(at).toISOString() });
  expect((await observe(x.opts)).status).toBe('recovered');
  expect((await observe(x.opts)).status).toBe('healthy');
  expect(x.send).toHaveBeenCalledTimes(2);
});
test('observation-only mode persists state without effects', async () => {
  const x = setup({ enabled: false, response: { enabled: true, checkedAt: new Date(at - 600000).toISOString() } });
  expect((await observe(x.opts)).status).toBe('observation_only');
  expect(x.send).not.toHaveBeenCalled();
});
test('crash reservation and ambiguous delivery are not blindly replayed', async () => {
  for (const phase of ['sending', 'unknown']) {
    const x = setup({ state: { phase, since: at - 600000 }, response: null });
    expect((await observe(x.opts)).status).toBe('delivery_unknown'); expect(x.send).not.toHaveBeenCalled();
  }
  const x = setup({ response: { enabled: true, checkedAt: new Date(at - 600000).toISOString() } });
  x.send.mockRejectedValue(new Error('ambiguous'));
  await observe(x.opts); await observe(x.opts); expect(x.send).toHaveBeenCalledTimes(1);
});
test('explicit disable clears stale incident without false recovery', async () => {
  const x = setup({ state: { phase: 'outage', since: at - 600000 }, response: { enabled: false } });
  expect((await observe(x.opts)).status).toBe('disabled'); expect(x.send).not.toHaveBeenCalled();
});
test('ambiguous recovery is not repeated while healthy', async () => {
  const x = setup({ state: { phase: 'outage', since: at - 600000 } });
  x.send.mockRejectedValue(new Error('uncertain recovery'));
  expect((await observe(x.opts)).status).toBe('delivery_unknown');
  expect((await observe(x.opts)).status).toBe('delivery_unknown');
  expect(x.send).toHaveBeenCalledTimes(1);
  x.opts.readHeartbeat = async () => null;
  expect((await observe(x.opts)).status).toBe('confirming');
});
test('recovery respects a definite rate-limit Retry-After', async () => {
  const x = setup({ state: { phase: 'outage', since: at - 600000 } });
  x.send.mockRejectedValueOnce({ definite: true, retryAfterSeconds: 300 });
  expect((await observe(x.opts)).status).toBe('delivery_failed');
  x.opts.now = () => at + 60000;
  expect((await observe(x.opts)).status).toBe('cooldown');
  expect(x.send).toHaveBeenCalledTimes(1);
  x.opts.now = () => at + 300000;
  x.opts.readHeartbeat = async () => ({ enabled: true, checkedAt: new Date(at + 300000).toISOString() });
  expect((await observe(x.opts)).status).toBe('recovered');
});
