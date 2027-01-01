'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'staff-permissions.js'), 'utf8');
const users = fs.readFileSync(path.join(__dirname, 'users.js'), 'utf8');
const helpers = vm.createContext({});
vm.runInContext(source, helpers);

test('individual edits to a copied policy preserve the original actions and accounts', () => {
  const snapshot = {actions:['view'], accounts:[-2, 4], historyDays:30};
  const draft = helpers.spCopy(snapshot);
  draft.actions.push('export');
  draft.accounts.splice(0, 1);
  draft.historyDays = 1;
  assert.deepEqual(snapshot, {actions:['view'], accounts:[-2, 4], historyDays:30});
});

test('preview distinguishes unlimited from empty accounts and ignores ordering', () => {
  const before = {actions:['export', 'view'], accounts:[5, 6], historyDays:null};
  const reformatted = {actions:['view', 'export'], accounts:[6, 5], historyDays:null};
  const names = items => items === null ? 'Все' : items.join(', ') || 'Ни одной';
  const lines = (a, b) => Array.from(helpers.spDifferences(a, b, key => key, names));
  assert.deepEqual(lines(before, reformatted), []);
  assert.deepEqual(lines({...before, accounts:null}, {accounts:[], actions:['view'], historyDays:7}), [
    'Будут сняты права: export', 'Кассы: Все → Ни одной', 'История операций: без ограничения → 7 дн.',
  ]);
});

test('the entry point requires an enabled salon, an owner, and an eligible staff account', async () => {
  const rows = [
    {id: 1, role:'owner', is_active:true}, {id:2, role:'admin', is_active:true},
    {id:3, role:'specialist', is_active:false},
  ];
  for (const [role, enabled, expected] of [['admin', true, []], ['owner', false, []], ['owner', true, [2]]]) {
    const tbody = {innerHTML:'', addEventListener() {}};
    const calls = [];
    const ctx = vm.createContext({
      ME:{role}, esc:v => String(v ?? ''), document:{getElementById:id => id === 'usersTbody' ? tbody : {}},
      api:async (_method, url) => { calls.push(url); return url.endsWith('/status') ? {enabled} : {users:rows}; },
    });
    vm.runInContext(users, ctx);
    await ctx.loadUsers();
    const available = Array.from(tbody.innerHTML.matchAll(/data-users-permissions="(\d+)"/g), match => Number(match[1]));
    assert.deepEqual(available, expected);
    assert.equal(calls.includes('/api/staff-permissions/status'), role === 'owner');
  }
});

test('editing a prescription grants viewing and revoking viewing also revokes editing', () => {
  const keys = ['viewPhone'];
  helpers.spToggleAction(keys, 'editPrescription', true);
  assert.deepEqual(keys, ['viewPhone', 'viewPrescription', 'editPrescription']);
  helpers.spToggleAction(keys, 'viewPrescription', false);
  assert.deepEqual(keys, ['viewPhone']);
});

test('journal selections are independent of templates, finance and appointment permissions', () => {
  const snapshot = {actions:['viewPhone'], accounts:null, historyDays:30,
    journal:{positions:['Врач', ''], staffIds:[2, 1], historyDays:0, showPhones:false}};
  const draft = helpers.spCopy(snapshot);
  draft.journal.positions.reverse();
  draft.journal.staffIds.reverse();
  const changes = () => Array.from(helpers.spDifferences(snapshot, draft, k => k, null, id => '№' + id));
  assert.deepEqual(changes(), []);
  draft.journal.positions = null;
  draft.journal.staffIds.splice(0, 1);
  draft.journal.historyDays = null;
  draft.journal.showPhones = true;
  assert.deepEqual(changes(), [
    'Должности: Врач, Без должности → Все',
    'Сотрудники: №2, №1 → №2',
    'История журнала: с сегодняшнего дня → без ограничения',
    'Добавятся права журнала: showPhones',
  ]);
  assert.deepEqual(snapshot.journal, {positions:['Врач', ''], staffIds:[2, 1], historyDays:0, showPhones:false});
  assert.equal(draft.historyDays, 30);
  assert.deepEqual(Array.from(draft.actions), ['viewPhone']);
});

test('journal group toggles its seven fields, distinguishing restricted scopes from full access', () => {
  const journal = helpers.spJournalGroup(false);
  assert.equal(Object.keys(journal).length, 7);
  assert.equal(Object.keys(journal).filter(key => helpers.spJournalEnabled(journal, key)).length, 0);
  journal.positions.push('');
  journal.staffIds.push(4);
  journal.historyDays = 1;
  assert.equal(Object.keys(journal).filter(key => helpers.spJournalEnabled(journal, key)).length, 3);
  assert.equal(helpers.spJournalFull(journal), false);
  assert.equal(helpers.spJournalFull(helpers.spJournalGroup(true)), true);
});
