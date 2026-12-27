'use strict';
// Unauthenticated HELLO/QR/PING only. Never load account sessions or print QR credentials.
const { randomUUID } = require('crypto');
const { MaxTransport } = require('../lib/max/transport');
const { Op, webUserAgent } = require('../lib/max/protocol');

(async () => {
  const t = new MaxTransport({ pingIntervalMs: 0, requestTimeoutMs: 10000 });
  t.on('error', () => {});
  try {
    await t.connect();
    const hello = await t.request(Op.HELLO, { userAgent: webUserAgent(), deviceId: randomUUID() });
    if (!hello || hello['app-update-type']) throw new Error('hello_rejected_or_update_required');
    const qr = await t.request(Op.QR_START);
    if (!qr || !qr.trackId || !qr.qrLink || !(qr.ttl > 0)) throw new Error('qr_missing');
    const poll = await t.request(Op.QR_POLL, { trackId: qr.trackId });
    if (!poll || poll.error) throw new Error('qr_poll_failed');
    await t.request(Op.PING, { interactive: true });
    console.log(JSON.stringify({ websocket: true, hello: true, qr: true, qrPoll: true, ping: true }));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, code: e.code || 'probe_failed', opcode: e.opcode }));
    process.exitCode = 1;
  } finally { t.close(); }
})();
