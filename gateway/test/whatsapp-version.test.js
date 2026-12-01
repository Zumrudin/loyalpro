'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Exercise the real socket factory without opening a socket or reading a session.
const filename = path.resolve(__dirname, '../lib/whatsapp-client.js');
const source = fs.readFileSync(filename, 'utf8');
const localRequire = createRequire(filename);
const WEB = [2, 3000, 1056653580];
const OLD = [2, 3000, 1043857760];
async function create({ web = { version: WEB, isLatest: true }, fallback = { version: OLD, isLatest: true } } = {}) {
  const calls = [], logs = [];
  let options;
  const result = async (value) => { if (value instanceof Error) throw value; return value; };
  const auth = { creds: { registered: true } };
  const b = {
    useMultiFileAuthState: async () => ({ state: auth, saveCreds: () => {} }),
    fetchLatestWaWebVersion: async o => { calls.push(['web', o.timeout]); return result(web); },
    fetchLatestBaileysVersion: async o => { calls.push(['fallback', o.timeout]); return result(fallback); },
    Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', 'test'] },
    makeWASocket: o => { options = o; return {}; },
  };
  const sandbox = { module: { exports: {} }, process, Buffer, console, setTimeout, clearTimeout,
    require: name => name === '@whiskeysockets/baileys' ? b : localRequire(name) };
  vm.runInNewContext(source + '\nmodule.exports.factory = defaultCreateSocket;', sandbox, { filename });
  await sandbox.module.exports.factory('/synthetic-session', { diagSink: l => logs.push(l) });
  assert.equal(options.auth, auth);
  assert.equal(options.shouldSyncHistoryMessage(), false);
  assert.equal(options.markOnlineOnConnect, false);
  return { options, calls, logs };
}
test('regression: socket uses live WhatsApp revision instead of stale GitHub revision', async () => {
  const { options, calls } = await create();
  assert.deepEqual(options.version, WEB);
  assert.deepEqual(calls, [['web', 5000]]);
});
for (const [label, web] of [
  ['timeout', new Error('sensitive upstream response')],
  ['library silently returned bundled version', { version: OLD, isLatest: false }],
  ['missing response', undefined],
  ['null response', null],
  ['string version', { version: '2.3000.123', isLatest: true }],
  ['short array', { version: [2, 3000], isLatest: true }],
  ['negative revision', { version: [2, 3000, -1], isLatest: true }],
  ['non-integer revision', { version: [2, 3000, 1.5], isLatest: true }],
  ['unsafe revision', { version: [2, 3000, Number.MAX_SAFE_INTEGER + 1], isLatest: true }],
]) {
  test(`fallback: ${label}`, async () => {
    const { options, calls, logs } = await create({ web: web === undefined ? {} : web });
    assert.deepEqual(options.version, OLD);
    assert.deepEqual(calls, [['web', 5000], ['fallback', 5000]]);
    assert.ok(!logs.join('').includes('sensitive upstream response'));
  });
}
for (const fallback of [new Error('private upstream details'), null, { version: ['2', 3000, 123] }]) {
  test('both sources unavailable: keep Baileys default without undefined override', async () => {
    const { options } = await create({ web: null, fallback });
    assert.equal(Object.hasOwn(options, 'version'), false);
  });
}
test('bundled fallback remains usable during network outage', async () => {
  const { options } = await create({ web: null, fallback: { version: OLD, isLatest: false } });
  assert.deepEqual(options.version, OLD);
});
