'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeDeliveries, STATUS, parseId } = require('../lib/deliveries');

function fakeDb() {
  const calls = [];
  return { calls,
    oneOrNone: async (sql, p) => { calls.push([sql, p]); return sql.includes('INSERT') ? { id: 12 } : (p[0] === 12 ? { id: 12, account_id: 1, status_id: 1, description: 'Принято', error: null } : null); },
    query: async (sql, p) => { calls.push([sql, p]); return { rowCount: 1 }; },
  };
}

test('parseId: g<n> → n, иначе null', () => {
  assert.equal(parseId('g12'), 12);
  assert.equal(parseId('12'), null);
  assert.equal(parseId('gx'), null);
  assert.equal(parseId(null), null);
  assert.equal(parseId('g0'), null);
  assert.equal(parseId('g' + '1'.repeat(20)), null);
});

test('STATUS: 5 — «Невозможно доставить» (его проверяет бэкенд)', () => {
  assert.deepEqual(STATUS.FAILED, [5, 'Невозможно доставить']);
  assert.equal(STATUS.ACCEPTED[0], 1);
});

test('create → id строки; setStatus обновляет статус/ошибку/tdlib id; get скоупится аккаунтом', async () => {
  const db = fakeDb();
  const d = makeDeliveries(db);
  const id = await d.create({ accountId: 1, chatId: 5, phone: '79001112233', kind: 'text', text: 'hi' });
  assert.equal(id, 12);
  assert.match(db.calls[0][0], /INSERT INTO gateway_deliveries/);
  assert.deepEqual(db.calls[0][1], [1, 5, '79001112233', 'text', 'hi', 1, 'Принято']);
  await d.setStatus(12, STATUS.SENT, { tdlibMessageId: 777 });
  assert.match(db.calls[1][0], /UPDATE gateway_deliveries SET status_id=\$2/);
  assert.deepEqual(db.calls[1][1], [12, 2, 'Отправлено', 777, null]);
  await d.setStatus(12, STATUS.FAILED, { error: 'boom' });
  assert.deepEqual(db.calls[2][1], [12, 5, 'Невозможно доставить', null, 'boom']);
  const row = await d.get(1, 12);
  assert.equal(row.id, 12);
  assert.match(db.calls[3][0], /WHERE id=\$1 AND account_id=\$2/);
  assert.equal(await d.get(2, 99), null);
});

test('create бросает, если INSERT не вернул строку', async () => {
  const d = makeDeliveries({ oneOrNone: async () => null, query: async () => ({}) });
  await assert.rejects(d.create({ accountId: 1, chatId: 5, phone: 'p', kind: 'text', text: 't' }), /не вернул id/);
});

test('service delivery insert and status lookup are scoped to the active Telegram tenant', async () => {
  const db = fakeDb();
  const d = makeDeliveries(db);
  assert.equal(await d.create({ accountId: 7, salonId: 5, chatId: -100123, kind: 'health_alert' }), 12);
  assert.match(db.calls[0][0], /WHERE id=\$1 AND salon_id=\$2 AND provider='gateway' AND channel='tdlib' AND status='active'/);
  assert.doesNotMatch(db.calls[0][0], /\btext\b/);
  assert.deepEqual(db.calls[0][1], [7, 5, -100123, 'health_alert', 1, 'Принято']);
  await d.getAlert(7, 5, 12);
  assert.match(db.calls[1][0], /WHERE d.id=\$1 AND d.account_id=\$2 AND a.salon_id=\$3 AND a.provider='gateway' AND d.kind=\$4/);
  assert.deepEqual(db.calls[1][1], [12, 7, 5, 'health_alert']);
});

test('failStale: гасит «Принято» старше N минут у аккаунта, возвращает число строк', async () => {
  const calls = [];
  const db = { oneOrNone: async () => null, query: async (sql, p) => { calls.push([sql, p]); return { rowCount: 3 }; } };
  const d = makeDeliveries(db);
  assert.equal(await d.failStale(7, 10), 3);
  assert.match(calls[0][0], /WHERE account_id=\$1 AND status_id=\$5 AND created_at < NOW\(\)/);
  assert.deepEqual(calls[0][1], [7, 5, 'Невозможно доставить', 'шлюз перезапущен, исход неизвестен', 1, '10']);
});

test('setTempId / findByTempId: связка временного id TDLib с доставкой (только «Принято»)', async () => {
  const calls = [];
  const db = { oneOrNone: async (sql, p) => { calls.push([sql, p]); return p[1] === 99001 ? { id: 12 } : null; }, query: async (sql, p) => { calls.push([sql, p]); return { rowCount: 1 }; } };
  const d = makeDeliveries(db);
  await d.setTempId(12, 99001);
  assert.match(calls[0][0], /SET tdlib_temp_id=\$2/); assert.deepEqual(calls[0][1], [12, 99001]);
  assert.equal(await d.findByTempId(7, 99001), 12);
  assert.match(calls[1][0], /WHERE account_id=\$1 AND tdlib_temp_id=\$2/);
  assert.deepEqual(calls[1][1], [7, 99001, 1, 5, 'шлюз перезапущен, исход неизвестен']);
  assert.equal(await d.findByTempId(7, 5), null);
});

test('setProviderMessageId / findByProviderMessageId: связка по строковому id Baileys', async () => {
  const calls = [];
  const db = { query: async (sql, p) => { calls.push([sql, p]); return { rowCount: 1 }; }, oneOrNone: async (sql, p) => { calls.push([sql, p]); return { id: 7 }; } };
  const d = makeDeliveries(db);
  await d.setProviderMessageId(7, '3EB0ABC');
  assert.match(calls[0][0], /SET provider_message_id=\$2/);
  assert.deepEqual(calls[0][1], [7, '3EB0ABC']);
  assert.equal(await d.findByProviderMessageId(9, '3EB0ABC'), 7);
  assert.match(calls[1][0], /provider_message_id=\$2/);
  assert.equal(calls[1][1][0], 9);
});

test('setStatusIf: UPDATE только из ожидаемого статуса (FAILED не перетирается SENT)', async () => {
  const db = fakeDb();
  const d = makeDeliveries(db);
  assert.equal(await d.setStatusIf(12, STATUS.ACCEPTED[0], STATUS.SENT), true);
  assert.match(db.calls[0][0], /WHERE id=\$1 AND status_id=\$2/);
  assert.deepEqual(db.calls[0][1], [12, 1, 2, 'Отправлено', null]);
  db.query = async (sql, p) => { db.calls.push([sql, p]); return { rowCount: 0 }; };
  assert.equal(await d.setStatusIf(12, STATUS.ACCEPTED[0], STATUS.SENT), false);
});

test('markRetryRequested: пишет причину только пока статус < «Доставлено», возвращает признак обновления', async () => {
  const calls = [];
  let rowCount = 1;
  const db = { oneOrNone: async () => null, query: async (sql, p) => { calls.push([sql, p]); return { rowCount }; } };
  const d = makeDeliveries(db);
  assert.equal(await d.markRetryRequested(12, '2'), true);
  assert.match(calls[0][0], /SET error=\$2.*WHERE id=\$1 AND status_id < 3/);
  assert.deepEqual(calls[0][1], [12, 'получатель не расшифровал: запрос повтора 2']);
  await d.markRetryRequested(12, undefined);
  assert.equal(calls[1][1][1], 'получатель не расшифровал: запрос повтора ?');
  rowCount = 0;
  assert.equal(await d.markRetryRequested(12, '1'), false);
});
