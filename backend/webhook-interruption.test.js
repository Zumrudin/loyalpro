'use strict';

// T15. Run the real route in a disposable process. The parent sees only
// synchronous markers from fake storage and handlers, never a request body.
const { spawnSync } = require('node:child_process');
const { writeSync } = require('node:fs');
const { randomUUID } = require('node:crypto');

async function simulate(stop) {
  const mark = step => writeSync(1, step + '\n');
  const stub = (path, exports) => {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  };
  const secret = randomUUID();
  stub('./config', {});
  stub('./logger', { createLogger: () => ({ info() {}, warn() {}, error() {} }) });
  stub('./services/webhook-security-status', { record() {} });
  stub('./db', { db: {
    oneOrNone: async () => ({ id: 1, yclients_webhook_secret: secret }),
    one: async (sql, args) => {
      if (!/INSERT INTO webhook_logs/.test(sql) || !/INSERT INTO webhook_work/.test(sql) || args[0] !== 1) throw Error();
      mark('received');
      return { id: 7 };
    },
    query: async (sql, args) => {
      if (/UPDATE webhook_logs/.test(sql)) {
        if (args[2] !== 7 || args[3] !== 1) throw Error();
        mark(/processed=TRUE/.test(sql) ? 'processed' : 'review:' + args[7].join(','));
      } else {
        if (!/UPDATE webhook_work/.test(sql) || args[0] !== 1 || args[1] !== 7) throw Error();
        mark('next:' + args[3][0]);
      }
      return { rowCount: 1 };
    },
  } });
  stub('./services/loyalty', {
    getLoyaltySettings: async () => ({}),
    processRecordEvent: async () => { mark('record'); },
    processFinancesOperation: async () => {
      if (stop === 'between-finance') process.exit(77);
      mark('balance');
    },
  });
  stub('./services/finance-external', { ingestTransaction: async () => { mark('finance'); } });
  stub('./services/notifications', { handleRecordEvent: async () => {
    if (stop === 'between-record') process.exit(77);
    if (stop === 'notification-error') throw Error();
    mark('notifications');
  } });
  stub('./services/care/enroll', { handleRecordEvent: async () => { mark('care'); } });
  stub('./services/reminders/enroll', {
    handleRecordEvent: async () => { mark('reminders'); },
    handleAttribution: async () => { mark('attribution'); },
  });
  stub('./services/client-upsert', {});
  stub('./services/yclients-client-identity', {});
  stub('./services/economics', {});
  stub('./services/agent/followup-queue', {});
  stub('./services/agent-gate', {});
  const router = require('./routes/webhook');
  const layer = router.stack.find(l => l.route?.path === '/webhook.v2/:companyId');
  const req = { params: { companyId: '1' }, query: { key: secret },
    body: { resource: stop.endsWith('finance') ? 'finances_operation' : 'record', status: 'update', data: { id: 9 } } };
  const res = { json(body) {
    if (body.ok !== true) throw Error();
    mark('ack');
    if (stop === 'after-ack') process.exit(77);
  } };
  await layer.route.stack[0].handle(req, res);
}

if (typeof jest === 'undefined' && require.main === module) {
  simulate(process.argv[2]).catch(() => process.exit(2));
} else {
  test.each([
    ['after-ack', 77, ['received', 'ack']],
    ['between-record', 77, ['received', 'ack', 'record', 'next:notifications']],
    ['between-finance', 77, ['received', 'ack', 'finance', 'next:loyalty']],
    ['complete-finance', 0, ['received', 'ack', 'finance', 'next:loyalty', 'balance', 'processed']],
    ['complete', 0, ['received', 'ack', 'record', 'next:notifications', 'notifications', 'next:care', 'care', 'next:reminders', 'reminders', 'next:attribution', 'attribution', 'processed']],
    ['notification-error', 0, ['received', 'ack', 'record', 'next:notifications', 'next:care', 'care', 'next:reminders', 'reminders', 'next:attribution', 'attribution', 'review:notifications']],
  ])('T15 current webhook checkpoints — %s', (stop, status, steps) => {
    const child = spawnSync(process.execPath, [__filename, stop], {
      env: { NODE_ENV: 'test', TZ: 'Europe/Moscow' }, encoding: 'utf8', timeout: 4000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(status);
    expect(child.stdout.trim().split('\n')).toEqual(steps);
  });
}
