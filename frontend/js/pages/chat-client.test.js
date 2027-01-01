'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const first = { key: 'first', phone: '+' + '1'.repeat(11), hasClientPhone: true, client: { name: 'Тестовый клиент' } };
const other = { key: 'other', phone: '+' + '2'.repeat(11), hasClientPhone: true };

function setup({ dialogs = [first, other], role = 'owner', resolve = async () => ({ clientId: 7 }) } = {}) {
  const list = {};
  const header = { classList: { add() {}, remove() {} }, querySelector() {} };
  const els = { 'chat-dialogs': list, 'chat-header': header };
  const calls = [];
  const opened = [];
  const notices = [];
  const context = vm.createContext({
    console, ME: { role }, dialogs,
    location: { hash: '#chat/first' },
    document: {
      body: { dataset: { page: 'chat' }, classList: { toggle() {} } },
      getElementById: id => els[id], querySelector() {},
    },
    async api(method, url, body) {
      if (url.endsWith('/agent')) return { status: 'bot' };
      calls.push({ method, url, body: { ...body } });
      return resolve();
    },
    async openCD(id, opts) { opened.push({ id, opts }); },
    notify(message) { notices.push(message); },
  });
  context.window = context;
  context.matchMedia = () => ({ matches: false });
  for (const file of ['chat-dialog-sort.js', 'chat-wait-status.js', 'chat.js']) {
    vm.runInContext(readFileSync(path.join(__dirname, file), 'utf8'), context, { filename: file });
  }
  vm.runInContext('_chatDialogs = dialogs; _chatActiveKey = "first";', context);
  context.renderChatDialogs();
  return { context, list, header, calls, opened, notices };
}

function phoneClick(dialog) {
  return { target: { closest(selector) {
    if (selector === '[data-chat-client-phone]') return { textContent: dialog.phone };
    if (selector === '.chat-dialog') return { dataset: { key: dialog.key } };
    return null;
  } } };
}

test('phones in the list and active header open the shared card without changing the dialog', async () => {
  const { context, list, header, calls, opened } = setup();
  await context.renderChatHeader('first');
  assert.match(list.innerHTML, /chat-dialog-phone[^>]*><button[^>]*data-chat-client-phone/);
  assert.match(list.innerHTML, /chat-dialog-name[^>]*><button[^>]*data-chat-client-phone/);
  assert.match(header.innerHTML, /chat-header-phone[^>]*><button[^>]*data-chat-client-phone/);

  await list.onclick(phoneClick(other));
  await header.onclick(phoneClick(first));
  assert.deepEqual(calls, [other, first].map(({ phone }) => ({
    method: 'POST', url: '/api/clients/resolve-phone', body: { phone },
  })));
  assert.deepEqual(opened.map(({ id }) => id), [7, 7]);
  assert.equal(context.location.hash, '#chat/first');
  assert.equal(vm.runInContext('_chatActiveKey', context), 'first');

  list.onclick({ target: { closest: selector => selector === '.chat-dialog' ? { dataset: { key: 'other' } } : null } });
  assert.equal(context.location.hash, 'chat/other');
  await header.onclick(phoneClick(first));
  assert.equal(calls.length, 2);
});

test('when the phone is the dialog name, show just one phone control in the header', async () => {
  const { context, header } = setup({ dialogs: [{ ...other, key: 'first' }], role: 'admin' });
  await context.renderChatHeader('first');
  assert.match(header.innerHTML, /chat-header-name[^>]*><button[^>]*data-chat-client-phone/);
  assert.doesNotMatch(header.innerHTML, /chat-header-phone/);
});

test('groups, chat IDs, and cashier views have no phone action', async () => {
  for (const input of [
    { dialogs: [{ ...first, isGroup: true }] },
    { dialogs: [{ ...first, hasClientPhone: false }] },
    { role: 'admin_cashier' },
  ]) {
    const { context, list, header, calls } = setup(input);
    await context.renderChatHeader('first');
    assert.doesNotMatch(list.innerHTML, /data-chat-client-phone/);
    assert.doesNotMatch(header.innerHTML, /data-chat-client-phone/);
    await list.onclick(phoneClick(first));
    assert.deepEqual(calls, []);
  }
});

test('report missing and failed lookups without opening a client card or exposing the response error', async () => {
  for (const resolve of [async () => ({ clientId: null }), async () => { throw new Error('test response'); }]) {
    const { list, opened, notices } = setup({ resolve });
    await list.onclick(phoneClick(first));
    assert.deepEqual(opened, []);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /^Не удалось (однозначно найти|открыть) карточку клиента/);
  }
});

test('ignore an earlier lookup after a second click and invalidate the card load when the dialog changes', async () => {
  const pending = [];
  const { context, list, opened, notices } = setup({ resolve: () => new Promise(resolve => pending.push(resolve)) });
  const firstClick = list.onclick(phoneClick(first));
  const secondClick = list.onclick(phoneClick(other));

  pending[1]({ clientId: 8 });
  await secondClick;
  pending[0]({ clientId: 7 });
  await firstClick;
  assert.deepEqual(opened.map(({ id }) => id), [8]);
  assert.deepEqual(notices, []);
  assert.equal(opened[0].opts.isCurrent(), true);
  context.chatCloseDialog({ fromHash: true });
  assert.equal(opened[0].opts.isCurrent(), false);
});

test('ignore lookups after leaving the page or after the displayed phone changes', async () => {
  for (const update of [
    ctx => { ctx.document.body.dataset.page = 'dashboard'; },
    ctx => { vm.runInContext('_chatDialogs = [{ ...dialogs[0], phone: dialogs[1].phone }];', ctx); },
  ]) {
    let finish;
    const { context, list, opened, notices } = setup({ resolve: () => new Promise(resolve => { finish = resolve; }) });
    const lookup = list.onclick(phoneClick(first));
    update(context);
    finish({ clientId: 7 });
    await lookup;
    assert.deepEqual(opened, []);
    assert.deepEqual(notices, []);
  }
});
