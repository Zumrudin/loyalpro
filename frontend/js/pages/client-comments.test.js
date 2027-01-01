'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, 'client-comments.js'), 'utf8');
const utils = readFileSync(path.join(__dirname, '../core/utils.js'), 'utf8');
const endpoint = '/api/journal/clients/42/comments';
const rights = { addHistoryComment: true, deleteOwnHistoryComment: true };
const entries = [
  { author: '<b>Тест</b>', createdAt: '2027-01-01T08:30:00Z', body: 'Первая строка\n<i>Вторая строка</i>', removeKey: '9223372036854775807' },
  { author: 'Другой автор', createdAt: null, body: 'Ещё запись', removeKey: null },
];

function harness(respond = async () => ({ clientId: 42, entries })) {
  const field = { value: '' };
  const submit = {};
  const controls = {
    '.cd-comments-list': { innerHTML: '', setAttribute() {} },
    '.cd-comments-status': {},
    '.cd-comments-retry': {},
    'form': { querySelector: selector => selector === 'textarea' ? field : submit },
  };
  const panel = {
    isConnected: true,
    querySelector(selector) {
      if (selector === 'form' && !host.innerHTML.includes('<form')) return null;
      return controls[selector];
    },
  };
  const host = { firstElementChild: panel };
  const calls = [];
  let uuid = 0;
  const context = vm.createContext({
    document: { createElement: () => ({ get innerHTML() {
      return String(this.textContent).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    } }) },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++uuid).padStart(12, '0') },
    async api(method, url, body) {
      const request = { method, url, body: body && { ...body } };
      calls.push(request);
      return respond(request);
    },
    confirm: () => true,
  });
  vm.runInContext(utils, context);
  const mount = vm.runInContext(source + '\nmountClientComments;', context);
  return {
    mount: (permissions = rights) => mount(host, 42, permissions),
    host, panel, calls, field, submit,
    list: controls['.cd-comments-list'], form: controls.form,
    retry: controls['.cd-comments-retry'], status: controls['.cd-comments-status'],
  };
}

const submitEvent = { preventDefault() {} };
function removeEvent(key) {
  return { target: { closest: () => ({ dataset: { commentRemove: key } }) } };
}

test('renders escaped comments and Moscow timestamps and shows actions only for own comments', async () => {
  const ui = harness();
  await ui.mount();
  assert.deepEqual(ui.calls, [{ method: 'GET', url: endpoint, body: undefined }]);
  assert.match(ui.list.innerHTML, /&lt;b&gt;Тест&lt;\/b&gt;/);
  assert.match(ui.list.innerHTML, /11:30/);
  assert.match(ui.list.innerHTML, /Первая строка\n&lt;i&gt;Вторая строка&lt;\/i&gt;/);
  assert.equal((ui.list.innerHTML.match(/data-comment-remove=/g) || []).length, 1);
  assert.match(ui.host.innerHTML, /maxlength="10000"/);
});

test('read-only history hides add and delete actions even if an entry has a remove key', async () => {
  const ui = harness();
  await ui.mount({ addHistoryComment: false, deleteOwnHistoryComment: false });
  assert.doesNotMatch(ui.host.innerHTML, /<form/);
  assert.doesNotMatch(ui.list.innerHTML, /data-comment-remove=/);
  await ui.list.onclick?.(removeEvent(entries[0].removeKey));
  assert.equal(ui.calls.length, 1);
});

test('prevents duplicate submissions and retries the same draft with the same request ID', async () => {
  let reject;
  const ui = harness(({ method }) => {
    if (method === 'GET') return { clientId: 42, entries: [] };
    if (!reject) return new Promise((resolve, fail) => { reject = fail; });
    return { id: 8 };
  });
  await ui.mount();
  ui.field.value = '  Тестовый комментарий  ';
  const pending = ui.form.onsubmit(submitEvent);
  await ui.form.onsubmit(submitEvent);
  assert.equal(ui.calls.length, 2);
  reject(new Error('test response'));
  await pending;
  assert.match(ui.status.textContent, /Не удалось добавить/);
  assert.match(ui.field.value, /Тестовый комментарий/);

  await ui.form.onsubmit(submitEvent);
  assert.deepEqual(ui.calls[1], ui.calls[2]);
  assert.equal(ui.calls[2].body.body, 'Тестовый комментарий');
  assert.match(ui.calls[2].body.requestId, /^[\da-f-]{36}$/i);
  assert.equal(ui.calls[3].method, 'GET');
  assert.equal(ui.field.value, '');
  assert.match(ui.status.textContent, /Комментарий добавлен/);
});

test('removes by the unrounded server key and reports a saved change even if history refresh fails', async () => {
  let first = true;
  const ui = harness(({ method }) => {
    if (method === 'POST') return { ok: true };
    if (first) {
      first = false;
      return { clientId: 42, entries };
    }
    throw new Error('test response');
  });
  await ui.mount({ deleteOwnHistoryComment: true });
  await ui.list.onclick(removeEvent(entries[0].removeKey));
  assert.equal(ui.calls[1].url, endpoint + '/' + entries[0].removeKey + '/remove');
  assert.equal(ui.calls[1].method, 'POST');
  assert.match(ui.status.textContent, /Комментарий удалён.*Не удалось обновить/s);
  assert.equal(ui.retry.hidden, false);
});

test('handles permission denial and leaves a replaced card alone', async () => {
  const denied = harness(() => { throw Object.assign(new Error('test response'), { status: 403 }); });
  await denied.mount();
  assert.match(denied.status.textContent, /Нет доступа/);
  assert.equal(denied.form.hidden, true);
  assert.equal(denied.retry.hidden, true);

  let finish;
  const waiting = harness(() => new Promise(resolve => { finish = resolve; }));
  const mount = waiting.mount();
  waiting.host.firstElementChild = {};
  finish({ clientId: 42, entries });
  await mount;
  assert.doesNotMatch(waiting.list.innerHTML, /data-comment-remove=/);
});
