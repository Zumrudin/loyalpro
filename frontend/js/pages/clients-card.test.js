'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./clients.js'), 'utf8');

function node(tagName) {
  const classes = new Set();
  return {
    tagName, isConnected: true, innerHTML: '', textContent: '', children: [],
    classList: { add: value => classes.add(value), contains: value => classes.has(value), remove: value => classes.delete(value) },
    append(...children) { this.children.push(...children); },
    prepend(child) { this.children.unshift(child); },
    setAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function setup() {
  const modal = node('div');
  const title = node('div');
  const body = node('div');
  const profile = node('div');
  const elements = { clientModal: modal, cmTitle: title, cmBody: body, cdProfile: profile };
  const requests = new Map(), writes = [], notices = [];
  const context = vm.createContext({
    document: {
      getElementById: id => elements[id],
      createElement: node,
    },
    openModal() { modal.classList.add('open'); },
    closeModal() { modal.classList.remove('open'); },
    api(method, path, data) {
      if (method === 'PATCH') {
        writes.push({ path, data });
        return Promise.resolve({ name: data.name.value });
      }
      if (path.endsWith('/purchases')) return Promise.resolve([]);
      return new Promise((resolve, reject) => requests.set(path, { resolve, reject }));
    },
    esc: String, avc: () => 'transparent', avi: () => 'ТП',
    UIEvents: { attrs: () => '', value: value => value }, LVL_L: {}, LVL_B: {},
    notify(message) { notices.push(message); },
  });
  vm.runInContext(source, context);
  return { context, modal, title, body, profile, elements, requests, writes, notices };
}

function respond(testCase, id, name, profilePermissions) {
  testCase.requests.get('/api/clients/' + id).resolve({ client: { id, name }, profilePermissions });
}

test('the card opens straight into its profile while the loyalty history is loading', async () => {
  const setupResult = setup();
  const { context, body, title, profile, writes } = setupResult;
  const opened = context.openCD(1);
  assert.equal(setupResult.modal.classList.contains('open'), true);
  respond(setupResult, 1, 'Тестовый пациент', { name: true, phone: false });
  await opened;

  assert.equal(title.textContent, 'Тестовый пациент');
  assert.match(body.innerHTML, /data-cd-panel="profile">/);
  assert.match(body.innerHTML, /data-cd-panel="loyalty" hidden/);
  const editor = profile.children[0];
  assert.equal(editor.tagName, 'div');
  const inputs = editor.children.filter(field => field.tagName === 'label').map(field => field.children[0]);
  assert.equal(inputs[0].value, 'Тестовый пациент');
  assert.equal(inputs[1].type, 'tel');
  assert.equal(inputs[1].readOnly, true);

  inputs[0].value = 'Обновлённое имя';
  inputs[1].value = 'Попытка правки без права';
  await editor.children.find(child => child.tagName === 'button').onclick();
  assert.equal(title.textContent, 'Обновлённое имя');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/api/clients/1/profile');
  assert.equal(JSON.stringify(writes[0].data), JSON.stringify({ name: { previous: 'Тестовый пациент', value: 'Обновлённое имя' } }));
});

test('the journal editor keeps its collapsible layout and receives editable fields only', () => {
  const { context } = setup();
  const editor = context.cBindProfileEditor(node('section'), { id: 1, name: 'Тестовый пациент' }, { name: true, phone: false }, () => {});
  assert.equal(editor.tagName, 'details');
  assert.equal(editor.children[0].tagName, 'summary');
  assert.equal(editor.children.filter(field => field.tagName === 'label').length, 1);
  assert.equal(context.cBindProfileEditor(node('section'), { id: 1 }, {}, () => {}), undefined);
});

test('the card displays profile metadata as read-only when editing is unavailable', () => {
  const { context } = setup();
  const editor = context.cBindProfileEditor(node('section'), {
    id: 1, name: 'Тестовый пациент', email: 'test@example.invalid', birthday: '2000-02-29',
    yclients_data: { comment: 'Тестовая строка\nВторая строка', custom_fields: { 'nomer-dogovra': 'ТЕСТ-ДОГОВОР' } },
    yclients_card_number: 'ТЕСТ-КАРТА',
  }, {}, () => {}, { expanded: true });

  assert.ok(editor.children.every(label => label.tagName === 'label' && label.children[0].readOnly));
  const fields = Object.fromEntries(editor.children.map(label => [label.textContent, label.children[0]]));
  assert.equal(fields['Электронная почта'].value, 'test@example.invalid');
  assert.equal(fields['Дата рождения'].value, '29.02.2000');
  assert.equal(fields['Номер договора'].value, 'ТЕСТ-ДОГОВОР');
  assert.equal(fields['Примечание'].tagName, 'textarea');
  assert.equal(fields['Примечание'].value, 'Тестовая строка\nВторая строка');
  assert.equal(fields['Карта лояльности'].value, 'ТЕСТ-КАРТА');
});

test('a late or failed card request cannot overwrite another card or reopen a closed one', async () => {
  const testCase = setup();
  const { context, title, requests, modal, notices } = testCase;
  const first = context.openCD(1);
  const second = context.openCD(2);
  respond(testCase, 2, 'Второй профиль');
  respond(testCase, 1, 'Первый профиль');
  await Promise.all([first, second]);
  assert.equal(title.textContent, 'Второй профиль');

  const closed = context.openCD(3);
  context.closeModal();
  requests.get('/api/clients/3').reject(new Error('Устаревший ответ'));
  await closed;
  assert.equal(modal.classList.contains('open'), false);
  assert.deepEqual(notices, []);

  let current = true;
  const switched = context.openCD(4, { isCurrent: () => current });
  current = false;
  respond(testCase, 4, 'Устаревший профиль');
  await switched;
  assert.equal(modal.classList.contains('open'), false);
  assert.notEqual(title.textContent, 'Устаревший профиль');
});

test('sync refreshes loyalty only while its originating card remains open', async () => {
  const { context, requests, elements } = setup();
  const refreshed = [];
  context.openCD = (id, options) => refreshed.push([id, options.section]);
  const path = '/api/clients/1/sync-card';
  const syncButton = { id: 'syncCardBtn_1', innerHTML: 'Синхронизировать карту' };
  elements[syncButton.id] = syncButton;

  context.openModal();
  const first = context.doSyncCard(1);
  requests.get(path).resolve({ ok: true, transactionsImported: 0 });
  await first;
  assert.deepEqual(refreshed, [[1, 'loyalty']]);

  const second = context.doSyncCard(1);
  context.closeModal();
  requests.get(path).resolve({ ok: true, transactionsImported: 0 });
  await second;
  assert.deepEqual(refreshed, [[1, 'loyalty']]);

  context.openModal();
  const third = context.doSyncCard(1);
  elements[syncButton.id] = { ...syncButton };
  requests.get(path).resolve({ ok: true, transactionsImported: 0 });
  await third;
  assert.deepEqual(refreshed, [[1, 'loyalty']]);
});
