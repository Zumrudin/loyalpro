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
  const inputs = editor.children.filter(field => field.tagName === 'label').map(field => field.children[1]);
  assert.equal(inputs[0].value, 'Тестовый пациент');
  assert.equal(inputs[3].type, 'tel');
  assert.equal(inputs[3].readOnly, true);

  inputs[0].value = 'Обновлённое имя';
  inputs[3].value = 'Попытка правки без права';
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
    yclients_data: {
      comment: 'Тестовая строка\nВторая строка', custom_fields: { 'nomer-dogovra': 'ТЕСТ-ДОГОВОР' },
      categories: [{ title: 'Тестовая категория' }, { title: 'Другая категория' }],
      discount: 0, sex_id: 2, importance_id: 0, surname: 'Тестовая фамилия',
    },
    yclients_card_number: 'ТЕСТ-КАРТА',
  }, {}, () => {}, { expanded: true });

  assert.ok(editor.children.every(label => label.tagName === 'div' || label.children[1].readOnly));
  const fields = Object.fromEntries(editor.children.map(label => [label.children[0].textContent, label.children[1]]));
  assert.deepEqual(Object.keys(fields), [
    'Имя', 'Отчество', 'Фамилия', 'Сотовый', 'Дополнительный телефон', 'E-mail', 'Категория',
    'Пол', 'Важность', 'Скидка', 'Номер карты', 'Дата рождения', 'Номер договора', 'Примечание',
  ]);
  assert.equal(fields['Имя'].value, 'Тестовый пациент');
  assert.equal(fields['Отчество'].value, '');
  assert.equal(fields['Фамилия'].value, 'Тестовая фамилия');
  assert.equal(fields['Дополнительный телефон'].value, '');
  assert.equal(fields['E-mail'].value, 'test@example.invalid');
  assert.deepEqual(fields['Категория'].children.map(part => part.textContent), ['Тестовая категория', 'Другая категория']);
  assert.equal(fields['Пол'].value, 'Женский');
  assert.equal(fields['Важность'].value, 'Без класса важности');
  assert.equal(fields['Скидка'].value, '0 %');
  assert.deepEqual(fields['Дата рождения'].children.map(part => part.textContent), ['29', 'февраля', '2000']);
  assert.equal(fields['Номер договора'].value, 'ТЕСТ-ДОГОВОР');
  assert.equal(fields['Примечание'].tagName, 'textarea');
  assert.equal(fields['Примечание'].value, 'Тестовая строка\nВторая строка');
  assert.equal(fields['Номер карты'].value, 'ТЕСТ-КАРТА');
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

test('card actions use profile permissions and keep unavailable journal tools disabled', async () => {
  for (const viewPrescription of [true, false]) {
    const fixture = setup();
    const opened = fixture.context.openCD(8);
    respond(fixture, 8, 'Тест', { viewPrescription });
    await opened;
    const html = fixture.body.innerHTML;
    assert.equal(html.includes('data-cd-section="sheets"'), viewPrescription);
    assert.match(html, /disabled[^>]*><span>Медкарта/);
    assert.match(html, /disabled[^>]*><span>Счета клиента/);
    assert.match(html, /id="cdCommentsHome"/);
    assert.match(html, /data-cd-panel="comments" hidden/);
  }
});

test('sheets fetch the current client only and ignore a disconnected host', async () => {
  const { context, requests } = setup();
  context.URLSearchParams = URLSearchParams;
  const host = { isConnected: true, dataset: {} };
  const load = context.cdLoadSheets(host, 8);
  requests.get('/api/home-care?client_id=8&page=1&limit=20').resolve({rows:[{ id:12 }],total:21});
  await load;
  assert.match(host.innerHTML, /data-preview="12"/);
  assert.match(host.innerHTML, /data-pdf="12"/);
  assert.match(host.innerHTML, /data-step="1"/);
  const next = context.cdLoadSheets(host, 8, 2);
  host.isConnected = false;
  requests.get('/api/home-care?client_id=8&page=2&limit=20').resolve({rows:[{id:15}],total:21});
  await next;
  assert.doesNotMatch(host.innerHTML, /data-preview="15"/);
});
