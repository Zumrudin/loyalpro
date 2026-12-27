'use strict';
// TelegramClient без TDLib: фейковый клиент записывает invoke() и даёт
// эмитить апдейты руками. Проверяем автомат авторизации, фильтры входящих,
// связку «отправка → delivery → эхо с delivery_id», резолв получателя.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { TelegramClient, MAX_MESSAGE_AGE_S } = require('../lib/telegram-client');

function fakeClient(responses = {}) {
  const handlers = {};
  const calls = [];
  return {
    calls,
    on(ev, fn) { handlers[ev] = fn; },
    async emit(u) { await handlers.update(u); },
    async invoke(req) {
      calls.push(req);
      const r = responses[req._];
      if (typeof r === 'function') return r(req);
      if (r instanceof Error) throw r;
      return r === undefined ? {} : r;
    },
    async close() { calls.push({ _: 'close' }); },
  };
}

function setup(responses = {}, overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-test-'));
  const client = fakeClient(responses);
  const repoCalls = []; const delCalls = []; const hooks = [];
  const deps = {
    createClient: () => client,
    config: { TG_API_ID: 1, TG_API_HASH: 'h', DATA_DIR: tmp, PUBLIC_FILES_DIR: path.join(tmp, 'pub'), PUBLIC_FILES_URL: '/uploads/gateway', TDLIB_VERBOSITY: 0 },
    repo: {
      setAuth: async (...a) => { repoCalls.push(['setAuth', ...a]); },
      contactUserId: async () => null,
      rememberContact: async (...a) => { repoCalls.push(['rememberContact', ...a]); },
    },
    deliveries: {
      STATUS: { ACCEPTED: [1, 'Принято'], SENT: [2, 'Отправлено'], FAILED: [5, 'Невозможно доставить'] },
      create: async (row) => { delCalls.push(['create', row]); return 12; },
      setStatus: async (...a) => { delCalls.push(['setStatus', ...a]); },
      failStale: async () => 0,
    },
    webhook: { sendSafe: async (body) => { hooks.push(body); } },
    now: () => 1_700_000_000_000,
    ...overrides,
  };
  const tg = new TelegramClient({ id: 42, salon_id: 5, phone: null }, deps);
  return { tg, client, repoCalls, delCalls, hooks, tmp };
}

const ready = { _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateReady' } };
const ME = { _: 'user', id: 1000, phone_number: '79250177778', first_name: 'Клиника', last_name: '' };
const connection = state => ({ _: 'updateConnectionState', state: { _: state } });

test('Telegram health distinguishes authorization from live connection changes', async () => {
  let now = 10;
  const { tg, client } = setup({ getMe: ME }, { now: () => now });
  await tg.start();
  await client.emit(ready);
  assert.equal(tg.status().authState, 'ready');
  assert.deepEqual(tg.connectionHealth(), { connectionState: 'unknown', connectionChangedAt: null });
  await client.emit(connection('connectionStateReady'));
  now = 20;
  await client.emit(connection('connectionStateReady'));
  assert.deepEqual(tg.connectionHealth(), { connectionState: 'connected', connectionChangedAt: 10 });
  await client.emit(connection('connectionStateWaitingForNetwork'));
  assert.deepEqual(tg.connectionHealth(), { connectionState: 'disconnected', connectionChangedAt: 20 });
  assert.equal(tg.status().authState, 'ready');
  await client.emit(connection('connectionStateConnectingToProxy'));
  assert.equal(tg.connectionHealth().connectionState, 'connecting');
  await client.emit(connection('connectionStateUnexpected'));
  assert.equal(tg.connectionHealth().connectionState, 'unknown');
});

test('alert destination verifies the bound member, group and explicit forum topic read-only', async () => {
  const chatId = -100123;
  const topicId = 42;
  const chat = { id: chatId, type: { _: 'chatTypeSupergroup', supergroup_id: 123, is_channel: false }, permissions: { can_send_basic_messages: true } };
  const group = { _: 'supergroup', is_channel: false, is_forum: true, status: { _: 'chatMemberStatusMember', member_until_date: 0 } };
  const topic = { info: { chat_id: chatId, forum_topic_id: topicId, is_closed: false } };
  const { tg, client, delCalls } = setup({ getMe: ME, getChat: chat, getSupergroup: group, getForumTopic: topic });
  await tg.start();
  await client.emit(ready);
  assert.deepEqual(await tg.verifyAlertDestination(chatId, topicId), { verified: false, reasonCode: 'sender_unavailable' });
  await client.emit(connection('connectionStateReady'));
  assert.deepEqual(await tg.verifyAlertDestination(chatId), { verified: false, reasonCode: 'topic_required' });
  assert.deepEqual(await tg.verifyAlertDestination(chatId, topicId), { verified: true });
  topic.info.is_closed = true;
  assert.deepEqual(await tg.verifyAlertDestination(chatId, topicId), { verified: false, reasonCode: 'group_forbidden' });
  group.status = { _: 'chatMemberStatusLeft' };
  assert.deepEqual(await tg.verifyAlertDestination(chatId, topicId), { verified: false, reasonCode: 'group_forbidden' });
  chat.type.is_channel = true;
  assert.deepEqual(await tg.verifyAlertDestination(chatId, topicId), { verified: false, reasonCode: 'group_forbidden' });
  assert.deepEqual(delCalls, []);
  assert.equal(client.calls.some(req => req._ === 'sendMessage'), false);
});

test('service group send confirms its registered delivery and suppresses early and final webhook echoes', async () => {
  const chatId = -100123;
  const pending = { id: 55, chat_id: chatId, is_outgoing: true };
  const sent = { ...pending, id: 56 };
  const s = setup({ getMe: ME, sendMessage: async (req) => {
    assert.deepEqual(req.topic_id, { _: 'messageTopicForum', forum_topic_id: 42 });
    pending.sending_state = { _: 'messageSendingStatePending', sending_id: req.options.sending_id };
    await s.client.emit({ _: 'updateNewMessage', message: pending });
    await s.client.emit({ _: 'updateMessageSendSucceeded', old_message_id: pending.id, message: sent });
    await s.client.emit({ _: 'updateNewMessage', message: sent });
    return pending;
  } });
  await s.tg.start();
  await s.client.emit(ready);
  await s.client.emit(connection('connectionStateReady'));
  assert.equal(await s.tg.sendText({ text: 'Synthetic alert', tdlibUserId: chatId, alert: true, topicId: 42 }), 12);
  assert.deepEqual(s.delCalls, [
    ['create', { accountId: 42, salonId: 5, chatId, kind: 'health_alert' }],
    ['setStatus', 12, [2, 'Отправлено'], { tdlibMessageId: sent.id }],
  ]);
  assert.deepEqual(s.hooks, []);
  assert.equal(s.tg.pendingSends.size, 0);
});

test('service group rejection and indeterminate errors expose only safe reason codes', async () => {
  let code = 403;
  const s = setup({ getMe: ME, sendMessage: () => { throw Object.assign(new Error('synthetic provider details'), { code }); } });
  await s.tg.start();
  await s.client.emit(ready);
  await s.client.emit(connection('connectionStateReady'));
  const req = { text: 'Synthetic alert', tdlibUserId: -100123, alert: true };
  await assert.rejects(s.tg.sendText(req), { code: 'group_forbidden', message: 'group_forbidden' });
  assert.deepEqual(s.delCalls.at(-1)[3], { error: 'alert_send_failed' });
  code = undefined;
  await assert.rejects(s.tg.sendText(req), { code: 'uncertain', message: 'uncertain' });
  assert.deepEqual(s.delCalls.at(-1)[3], { error: 'alert_send_unknown' });
  assert.deepEqual(s.hooks, []);
});

test('start: каталоги созданы, клиент создан с api_id/hash, auth_state=starting', async () => {
  const { tg, repoCalls, tmp } = setup();
  await tg.start();
  assert.ok(fs.existsSync(path.join(tmp, 'acc-42', 'db')));
  assert.deepEqual(repoCalls[0], ['setAuth', 42, 'starting']);
  assert.equal(tg.authState, 'starting');
});

test('автомат авторизации: wait_phone → шаг phone → wait_code; ошибка кода → в auth_error', async () => {
  const { tg, client, repoCalls } = setup({
    setAuthenticationPhoneNumber: async () => { setTimeout(() => client.emit({ _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateWaitCode' } }), 10); return {}; },
    checkAuthenticationCode: new Error('PHONE_CODE_INVALID'),
  });
  await tg.start();
  await client.emit({ _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateWaitPhoneNumber' } });
  assert.equal(tg.authState, 'wait_phone');
  assert.deepEqual(repoCalls.at(-1), ['setAuth', 42, 'wait_phone']);

  const r1 = await tg.authStep({ phone: '79001112233' });
  assert.equal(client.calls.find(c => c._ === 'setAuthenticationPhoneNumber').phone_number, '+79001112233');
  assert.deepEqual(r1, { authState: 'wait_code', error: null });

  const r2 = await tg.authStep({ code: '12345' });
  assert.equal(r2.authState, 'wait_code');
  assert.match(r2.error, /PHONE_CODE_INVALID/);
  assert.deepEqual(repoCalls.at(-1), ['setAuth', 42, 'wait_code', { error: 'PHONE_CODE_INVALID' }]);
  assert.equal(tg.status().error, 'PHONE_CODE_INVALID');

  assert.deepEqual(await tg.authStep({}), { authState: 'wait_code', error: 'пустой шаг' });
});

test('ready: getMe → свой номер и имя в БД, зависшие доставки закрыты', async () => {
  let stale = 0;
  const { tg, client, repoCalls } = setup({ getMe: ME }, {
    deliveries: { STATUS: {}, failStale: async (id) => { stale = id; return 2; } },
  });
  await tg.start();
  await client.emit(ready);
  assert.equal(tg.authState, 'ready');
  assert.equal(tg.ownPhone, '79250177778');
  assert.deepEqual(repoCalls.at(-1), ['setAuth', 42, 'ready', { error: null, phone: '79250177778', displayName: 'Клиника' }]);
  assert.equal(stale, 42);
  assert.deepEqual(tg.status(), { authState: 'ready', phone: '79250177778', displayName: 'Клиника', error: null });
});

test('входящее: до ready — игнор; sending_state — игнор; старше 6 ч — игнор; обычное → вебхук', async () => {
  const { tg, client, hooks } = setup({
    getMe: ME,
    getChat: { id: 5245186003, type: { _: 'chatTypePrivate', user_id: 5245186003 } },
    getUser: { id: 5245186003, phone_number: '', first_name: 'Дарья' },
  });
  await tg.start();
  const msg = (extra) => ({ _: 'updateNewMessage', message: { id: 7, chat_id: 5245186003, is_outgoing: false, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'hi' } }, ...extra } });
  await client.emit(msg());
  assert.equal(hooks.length, 0, 'до ready не шлём');
  await client.emit(ready);
  await client.emit(msg({ sending_state: { _: 'messageSendingStatePending' } }));
  assert.equal(hooks.length, 0, 'своя отправка в пути — эхо позже');
  await client.emit(msg({ date: 1_700_000_000 - MAX_MESSAGE_AGE_S - 1 }));
  assert.equal(hooks.length, 0, 'старое сообщение не форвардим');
  await client.emit(msg());
  assert.equal(hooks.length, 1);
  const p = hooks[0].payload;
  assert.equal(p.direction, 'incoming'); assert.equal(p.customer_id, 42);
  assert.equal(p.sender_phone_number, null); assert.equal(p.recipient_phone_number, '79250177778');
  assert.equal(p.message.id, '5245186003:7'); assert.equal(p.delivery_id, null);
});

test('sendText по tdlib_user_id: createPrivateChat, delivery, reply только в том же чате; эхо из SendSucceeded с g12', async () => {
  const { tg, client, delCalls, hooks } = setup({
    getMe: ME,
    createPrivateChat: { id: 777 },
    sendMessage: { id: 99001, chat_id: 777 },
    getChat: { id: 777, type: { _: 'chatTypePrivate', user_id: 777 } },
    getUser: { id: 777, phone_number: '79001112233', first_name: 'Иван' },
  });
  await tg.start();
  await assert.rejects(tg.sendText({ text: 'x', tdlibUserId: '777' }), /не авторизован/);
  await client.emit(ready);

  const id = await tg.sendText({ text: 'Здравствуйте', tdlibUserId: '777', replyToMessageId: '777:5' });
  assert.equal(id, 12);
  const send = client.calls.find(c => c._ === 'sendMessage');
  assert.equal(send.chat_id, 777);
  assert.deepEqual(send.reply_to, { _: 'inputMessageReplyToMessage', message_id: 5 });
  assert.equal(send.input_message_content.text.text, 'Здравствуйте');
  assert.deepEqual(delCalls[0], ['create', { accountId: 42, chatId: 777, phone: null, kind: 'text', text: 'Здравствуйте' }]);
  assert.deepEqual(tg.pendingSends.get(99001), { id: 12, kind: 'text' });

  // reply из другого чата / Chatpush-эпохи — без reply_to
  await tg.sendText({ text: 'ещё', tdlibUserId: '777', replyToMessageId: '398818547' });
  assert.equal(client.calls.filter(c => c._ === 'sendMessage')[1].reply_to, undefined);

  await client.emit({ _: 'updateMessageSendSucceeded', old_message_id: 99001, message: { id: 1048576, chat_id: 777, is_outgoing: true, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'Здравствуйте' } } } });
  assert.deepEqual(delCalls.find(c => c[0] === 'setStatus'), ['setStatus', 12, [2, 'Отправлено'], { tdlibMessageId: 1048576 }]);
  assert.equal(tg.pendingSends.has(99001), false);
  const echo = hooks.at(-1).payload;
  assert.equal(echo.direction, 'outgoing'); assert.equal(echo.delivery_id, 'g12');
  assert.equal(echo.recipient_phone_number, '79001112233'); assert.equal(echo.message.id, '777:1048576');
});

test('sendText: ошибка TDLib → delivery FAILED и 422; SendFailed → FAILED с текстом ошибки', async () => {
  const { tg, client, delCalls } = setup({
    getMe: ME, createPrivateChat: { id: 777 },
    sendMessage: (() => { let n = 0; return async () => { n++; if (n === 1) throw new Error('CHAT_WRITE_FORBIDDEN'); return { id: 5, chat_id: 777 }; }; })(),
  });
  await tg.start(); await client.emit(ready);
  await assert.rejects(tg.sendText({ text: 'x', tdlibUserId: '777' }), (e) => e.status === 422 && /CHAT_WRITE_FORBIDDEN/.test(e.message));
  assert.deepEqual(delCalls.at(-1), ['setStatus', 12, [5, 'Невозможно доставить'], { error: 'CHAT_WRITE_FORBIDDEN' }]);
  await tg.sendText({ text: 'y', tdlibUserId: '777' });
  await client.emit({ _: 'updateMessageSendFailed', old_message_id: 5, error: { code: 400, message: 'USER_IS_BLOCKED' } });
  assert.deepEqual(delCalls.at(-1), ['setStatus', 12, [5, 'Невозможно доставить'], { error: '400 USER_IS_BLOCKED' }]);
});

test('resolveChatId по номеру: кэш → поиск → importContacts → 422; группа по отрицательному id', async () => {
  const { tg, client, repoCalls } = setup({
    getMe: ME,
    searchUserByPhoneNumber: new Error('USER_NOT_FOUND'),
    importContacts: (req) => ({ user_ids: [req.contacts[0].phone_number === '+79001112233' ? 555 : 0] }),
    createPrivateChat: (req) => ({ id: req.user_id }),
  }, { repo: { setAuth: async () => {}, contactUserId: async (acc, p) => (p === '79990001122' ? 333 : null), rememberContact: async (...a) => { repoCallsPush(a); } } });
  function repoCallsPush(a) { repoCalls.push(['rememberContact', ...a]); }
  await tg.start(); await client.emit(ready);

  assert.equal(await tg.resolveChatId({ phone: '+7 999 000-11-22' }), 333);   // из кэша, без поиска
  assert.equal(client.calls.some(c => c._ === 'searchUserByPhoneNumber'), false);

  assert.equal(await tg.resolveChatId({ phone: '89001112233' }), 555);        // поиск упал → importContacts
  const imp = client.calls.find(c => c._ === 'importContacts');
  assert.deepEqual(imp.contacts, [{ _: 'importedContact', phone_number: '+79001112233', first_name: 'Клиент', last_name: '' }]);
  assert.deepEqual(repoCalls.at(-1), ['rememberContact', 42, '79001112233', 555]);

  await assert.rejects(tg.resolveChatId({ phone: '79000000000' }), (e) => e.status === 422 && /не найден в Telegram/.test(e.message));
  await assert.rejects(tg.resolveChatId({}), /нет получателя/);
  assert.equal(await tg.resolveChatId({ tdlibUserId: '-100555' }), -100555);
});

test('sendFile: фото → inputMessagePhoto, документ → inputMessageDocument, delivery kind=file', async () => {
  const { tg, client, delCalls } = setup({ getMe: ME, createPrivateChat: { id: 777 }, sendMessage: { id: 1, chat_id: 777 } });
  await tg.start(); await client.emit(ready);
  await tg.sendFile({ filePath: '/tmp/a.jpg', fileName: 'a.jpg', caption: 'прайс', type: 'image', tdlibUserId: '777' });
  await tg.sendFile({ filePath: '/tmp/b.pdf', fileName: 'b.pdf', caption: '', type: 'document', tdlibUserId: '777' });
  const sends = client.calls.filter(c => c._ === 'sendMessage');
  assert.equal(sends[0].input_message_content._, 'inputMessagePhoto');
  assert.deepEqual(sends[0].input_message_content.photo, { _: 'inputPhoto', photo: { _: 'inputFileLocal', path: '/tmp/a.jpg' } });
  assert.equal(sends[0].input_message_content.caption.text, 'прайс');
  assert.equal(sends[1].input_message_content._, 'inputMessageDocument');
  assert.deepEqual(sends[1].input_message_content.document, { _: 'inputDocument', document: { _: 'inputFileLocal', path: '/tmp/b.pdf' } });
  assert.equal(delCalls[0][1].kind, 'file'); assert.equal(delCalls[1][1].text, 'b.pdf');
});

test('logout: logOut + close, каталог данных удалён, auth_state=logged_out', async () => {
  const { tg, client, repoCalls, tmp } = setup();
  await tg.start();
  assert.ok(fs.existsSync(path.join(tmp, 'acc-42')));
  await tg.logout();
  assert.ok(client.calls.some(c => c._ === 'logOut'));
  assert.ok(client.calls.some(c => c._ === 'close'));
  assert.equal(fs.existsSync(path.join(tmp, 'acc-42')), false);
  assert.deepEqual(repoCalls.at(-1), ['setAuth', 42, 'logged_out']);
  assert.equal(tg.closed, true);
});

// ── Правки по ревью качества (2026-10-09) ────────────────────────────────

test('safeExt: расширение только из белого списка по MIME, неизвестное → .bin', () => {
  const { safeExt } = require('../lib/telegram-client');
  assert.equal(safeExt('image/jpeg'), '.jpg');
  assert.equal(safeExt('application/pdf; charset=binary'), '.pdf');
  assert.equal(safeExt('text/html'), '.bin');
  assert.equal(safeExt('image/svg+xml'), '.bin');
  assert.equal(safeExt(undefined), '.bin');
});

test('медиа: скачано, скопировано под случайным именем с .jpg (имя файла x.html игнорируется), кэш TDLib очищен; слишком большое — без file_data', async () => {
  const { tmp, tg, client, hooks } = (() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-media-'));
    const src = path.join(base, 'src.bin'); fs.writeFileSync(src, 'IMG');
    const s = setup({
      getMe: ME,
      getChat: { id: 5, type: { _: 'chatTypePrivate', user_id: 5 } },
      getUser: { id: 5, phone_number: '79001112233', first_name: 'Иван' },
      downloadFile: { local: { path: src } },
      deleteFile: {},
    });
    return { ...s, tmp: base };
  })();
  await tg.start(); await client.emit(ready);
  const photoMsg = (extra) => ({ _: 'updateNewMessage', message: { id: 8, chat_id: 5, is_outgoing: false, date: 1_700_000_000,
    content: { _: 'messageDocument', caption: { text: '' }, document: { file_name: 'x.html', mime_type: 'image/jpeg', document: { id: 77, size: extra.size } } } } });
  await client.emit(photoMsg({ size: 1000 }));
  const fd = hooks.at(-1).payload.message.file_data;
  assert.ok(fd, 'file_data есть');
  assert.match(fd.download_url, /^\/uploads\/gateway\/42\/\d+_[0-9a-f]{16}\.jpg$/);
  const pub = path.join(tg.d.config.PUBLIC_FILES_DIR, '42');
  assert.equal(fs.readdirSync(pub).length, 1);
  assert.ok(client.calls.some(c => c._ === 'deleteFile' && c.file_id === 77), 'кэш TDLib очищен');

  await client.emit(photoMsg({ size: 999_999_999 }));
  assert.equal(hooks.at(-1).payload.message.file_data, undefined, 'большой файл — без file_data');
  assert.equal(client.calls.filter(c => c._ === 'downloadFile').length, 1, 'большой файл не качали');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('группа: входящее с номером участника, медиа в группе не качаем; канал пропускаем', async () => {
  const { tg, client, hooks } = setup({
    getMe: ME,
    getChat: (req) => (req.chat_id === -100555
      ? { id: -100555, type: { _: 'chatTypeSupergroup', supergroup_id: 555, is_channel: false } }
      : { id: -100777, type: { _: 'chatTypeSupergroup', supergroup_id: 777, is_channel: true } }),
    getUser: { id: 9, phone_number: '79001112233', first_name: 'Участник' },
  });
  await tg.start(); await client.emit(ready);
  await client.emit({ _: 'updateNewMessage', message: { id: 1, chat_id: -100555, is_outgoing: false, date: 1_700_000_000, sender_id: { _: 'messageSenderUser', user_id: 9 },
    content: { _: 'messagePhoto', caption: { text: 'фото' }, photo: { sizes: [{ width: 10, photo: { id: 3, size: 10 } }] } } } });
  const p = hooks.at(-1).payload;
  assert.equal(p.chat_type, 'group'); assert.equal(p.sender_phone_number, '79001112233');
  assert.equal(p.message.file_data, undefined); assert.equal(client.calls.some(c => c._ === 'downloadFile'), false);
  await client.emit({ _: 'updateNewMessage', message: { id: 2, chat_id: -100777, is_outgoing: false, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'пост' } } } });
  assert.equal(hooks.length, 1, 'канал не форвардим');
});

test('администратор написал с телефона: outgoing без sending_state → эхо БЕЗ delivery_id (пауза бота на бэкенде)', async () => {
  const { tg, client, hooks } = setup({ getMe: ME, getChat: { id: 777, type: { _: 'chatTypePrivate', user_id: 777 } }, getUser: { id: 777, phone_number: '79001112233', first_name: 'Иван' } });
  await tg.start(); await client.emit(ready);
  await client.emit({ _: 'updateNewMessage', message: { id: 3, chat_id: 777, is_outgoing: true, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'Добрый день, это администратор' } } } });
  const p = hooks.at(-1).payload;
  assert.equal(p.direction, 'outgoing'); assert.equal(p.delivery_id, null); assert.equal(p.recipient_phone_number, '79001112233');
});

test('SendSucceeded с неизвестным old_message_id (рестарт) → доставка находится по tdlib_temp_id в БД', async () => {
  const delCalls = [];
  const { tg, client, hooks } = setup({ getMe: ME, getChat: { id: 777, type: { _: 'chatTypePrivate', user_id: 777 } }, getUser: { id: 777, phone_number: '', first_name: 'Иван' } }, {
    deliveries: { STATUS: { SENT: [2, 'Отправлено'], FAILED: [5, 'x'] }, failStale: async () => 0,
      findByTempId: async (acc, tmp) => { delCalls.push(['find', acc, tmp]); return tmp === 555 ? { id: 31, kind: 'text' } : null; },
      setStatus: async (...a) => { delCalls.push(['setStatus', ...a]); } },
  });
  await tg.start(); await client.emit(ready);
  await client.emit({ _: 'updateMessageSendSucceeded', old_message_id: 555, message: { id: 9, chat_id: 777, is_outgoing: true, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'x' } } } });
  assert.deepEqual(delCalls[0], ['find', 42, 555]);
  assert.deepEqual(delCalls[1], ['setStatus', 31, [2, 'Отправлено'], { tdlibMessageId: 9 }]);
  assert.equal(hooks.at(-1).payload.delivery_id, 'g31');
  await client.emit({ _: 'updateMessageSendSucceeded', old_message_id: 556, message: { id: 10, chat_id: 777, is_outgoing: true, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'y' } } } });
  assert.equal(hooks.at(-1).payload.delivery_id, null, 'нет связки — эхо без delivery_id');
});

test('sendText пишет tdlib_temp_id в доставку (связка переживает рестарт)', async () => {
  const delCalls = [];
  const { tg, client } = setup({ getMe: ME, createPrivateChat: { id: 777 }, sendMessage: { id: 99001, chat_id: 777 } }, {
    deliveries: { STATUS: { FAILED: [5, 'x'] }, failStale: async () => 0, create: async () => 12, setTempId: async (...a) => { delCalls.push(['setTempId', ...a]); } },
  });
  await tg.start(); await client.emit(ready);
  await tg.sendText({ text: 'x', tdlibUserId: '777' });
  assert.deepEqual(delCalls, [['setTempId', 12, 99001]]);
});

test('authStep: новое состояние приходит РАНЬШЕ ответа invoke — шаг не ждёт таймаута', async () => {
  const { tg, client } = setup({
    setAuthenticationPhoneNumber: async () => { await client.emit({ _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateWaitCode' } }); return {}; },
  });
  await tg.start();
  await client.emit({ _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateWaitPhoneNumber' } });
  const t0 = Date.now();
  const r = await tg.authStep({ phone: '+7 900 111-22-33' });
  assert.ok(Date.now() - t0 < 2000, `ждали ${Date.now() - t0} мс`);
  assert.equal(r.authState, 'wait_code');
  assert.equal(client.calls.find(c => c._ === 'setAuthenticationPhoneNumber').phone_number, '+79001112233');
});

test('неподдерживаемое состояние авторизации → error + текст в auth_error; getUser в личке упал → сообщение всё равно уходит', async () => {
  const { tg, client, repoCalls, hooks } = setup({ getMe: ME, getChat: { id: 5, type: { _: 'chatTypePrivate', user_id: 5 } }, getUser: new Error('USER_ID_INVALID') });
  await tg.start();
  await client.emit({ _: 'updateAuthorizationState', authorization_state: { _: 'authorizationStateWaitEmailAddress' } });
  assert.equal(tg.authState, 'error');
  assert.deepEqual(repoCalls.at(-1), ['setAuth', 42, 'error', { error: 'неподдерживаемое состояние authorizationStateWaitEmailAddress' }]);
  await client.emit(ready);
  await client.emit({ _: 'updateNewMessage', message: { id: 1, chat_id: 5, is_outgoing: false, date: 1_700_000_000, content: { _: 'messageText', text: { text: 'hi' } } } });
  assert.equal(hooks.length, 1); assert.equal(hooks[0].payload.sender_phone_number, null);
});

test('resolveChatId: FLOOD_WAIT на поиске → 429 без importContacts', async () => {
  const { tg, client } = setup({ getMe: ME, searchUserByPhoneNumber: new Error('Too Many Requests: retry after 30 (FLOOD_WAIT_30)') });
  await tg.start(); await client.emit(ready);
  await assert.rejects(tg.resolveChatId({ phone: '79001112233' }), (e) => e.status === 429);
  assert.equal(client.calls.some(c => c._ === 'importContacts'), false);
});

// TDLib cleanup finishes asynchronously, including removal of the upload directory.
async function waitForUploadCleanup(file) {
  const dir = path.dirname(file);
  const deadline = performance.now() + 2000;
  while (fs.existsSync(dir) && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(dir), false);
}

test('sendFile: временный файл удаляется после updateMessageSendSucceeded, при ошибке TDLib — сразу', async () => {
  const { tg, client } = setup({
    getMe: ME, createPrivateChat: { id: 777 },
    sendMessage: (() => { let n = 0; return async () => { n++; if (n === 2) throw new Error('FILE_PART_INVALID'); return { id: 99100, chat_id: 777 }; }; })(),
  });
  await tg.start(); await client.emit(ready);
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-up-'));
  const f1 = path.join(dir1, 'a.jpg'); fs.writeFileSync(f1, 'JPEG');
  await tg.sendFile({ filePath: f1, fileName: 'a.jpg', caption: '', type: 'image', tdlibUserId: '777' });
  assert.ok(fs.existsSync(f1), 'до подтверждения файл нужен TDLib');
  await client.emit({ _: 'updateMessageSendSucceeded', old_message_id: 99100, message: { id: 1048577, chat_id: 777, is_outgoing: true, date: 1_700_000_000, content: { _: 'messageText', text: { text: '' } } } });
  await waitForUploadCleanup(f1);
  assert.equal(tg.pendingFiles.size, 0);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-up-'));
  const f2 = path.join(dir2, 'b.pdf'); fs.writeFileSync(f2, 'PDF');
  await assert.rejects(tg.sendFile({ filePath: f2, fileName: 'b.pdf', caption: '', type: 'document', tdlibUserId: '777' }), /FILE_PART_INVALID/);
  await waitForUploadCleanup(f2);
  assert.equal(tg.pendingFiles.size, 0);
});

test('dirsFor: статический путь каталога аккаунта совпадает с dirs()', () => {
  const { tg, tmp } = setup();
  assert.deepEqual(TelegramClient.dirsFor({ DATA_DIR: tmp }, 42), tg.dirs());
});

test('ready → loadChats (best-effort, ошибка 404 «всё загружено» глотается)', async () => {
  const { tg, client } = setup({ getMe: ME, loadChats: new Error('404 Not Found') });
  await tg.start(); await client.emit(ready);
  await new Promise(r => setTimeout(r, 5));
  const lc = client.calls.find(c => c._ === 'loadChats');
  assert.deepEqual(lc, { _: 'loadChats', chat_list: { _: 'chatListMain' }, limit: 200 });
  assert.equal(tg.authState, 'ready');
});

test('importContacts: суточный кап → 429 без вызова TDLib', async () => {
  const { IMPORT_CONTACTS_PER_DAY } = require('../lib/telegram-client');
  let imports = 0;
  const { tg, client } = setup({ getMe: ME, searchUserByPhoneNumber: new Error('USER_NOT_FOUND'), importContacts: () => { imports++; return { user_ids: [1000 + imports] }; }, createPrivateChat: (r) => ({ id: r.user_id }) });
  await tg.start(); await client.emit(ready);
  for (let i = 0; i < IMPORT_CONTACTS_PER_DAY; i++) await tg.resolveChatId({ phone: `7900000${String(i).padStart(4, '0')}` });
  assert.equal(imports, IMPORT_CONTACTS_PER_DAY);
  await assert.rejects(tg.resolveChatId({ phone: '79009999999' }), (e) => e.status === 429 && /лимит импорта/.test(e.message));
  assert.equal(imports, IMPORT_CONTACTS_PER_DAY, 'сверх капа TDLib не зовём');
});
