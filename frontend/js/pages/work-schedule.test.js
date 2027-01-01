'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'work-schedule.js'), 'utf8');

function setup(today, api) {
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      querySelector: element, querySelectorAll: () => [], classList: { toggle() {} },
    });
    return elements.get(selector);
  }
  const root = element('#work-schedule-root');
  const window = {};
  vm.runInNewContext(source, {
    document: { getElementById: () => root }, window, api,
    jrToday: () => today, jrIcon: () => '', jrEscape: value => String(value),
    jrMinutes: value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3)),
  });
  return {
    ...window.WorkSchedule, window,
    click: dataset => root.onclick({ target: { closest: () => ({ dataset, getAttribute() {} }) } }),
    html: () => element('.ws-result').innerHTML,
    pick: day => element('.ws-scroll').onclick({ target: { closest: () => ({ dataset: { day, row: '0' } }) } }),
  };
}

test('month navigation from the 31st includes leap day and weeks start on Monday across years', async () => {
  const urls = [];
  const api = async (method, url) => { urls.push([method, url]); return { staff: [] }; };
  const page = setup('2028-01-31', api);
  await page.open();
  await page.click({ action: 'next' });
  await page.click({ action: 'prev' });
  await page.click({ mode: 'week' });
  assert.deepEqual(urls, [
    ['GET', '/api/journal/staff-schedule?from=2028-01-01&to=2028-01-31'],
    ['GET', '/api/journal/staff-schedule?from=2028-02-01&to=2028-02-29'],
    ['GET', '/api/journal/staff-schedule?from=2028-01-01&to=2028-01-31'],
    ['GET', '/api/journal/staff-schedule?from=2027-12-27&to=2028-01-02'],
  ]);
});

test('split shift totals exclude breaks, locked days have no actions, original version reaches editor', async () => {
  const shift = { date: '2027-01-02', known: true, baseVersion: 'version', records: 5, sync: 'queued',
    slots: [{ from: '09:00', to: '12:00' }, { from: '13:00', to: '17:30' }] };
  const staff = { id: 2, name: 'Специалист', days: [
    { date: '2027-01-01', locked: true, known: false, slots: [] }, shift,
    { date: '2027-01-03', known: false, slots: [] },
  ] };
  const page = setup('2027-01-01', async () => ({ staff: [staff], capabilities: { canManageSchedule: true } }));
  await page.open();
  assert.match(page.html(), /7 ч. 30 м./);
  assert.doesNotMatch(page.html(), /В очереди|data-sync/);
  assert.match(page.html(), /Записей: 5/);
  assert.match(page.html(), /Нет данных о смене/);
  assert.doesNotMatch(page.html(), /data-day="0"/);
  let picked;
  page.window.workScheduleDay = (...args) => { picked = args; };
  page.pick('1');
  assert.deepEqual(picked, [staff, shift, true, true]);
});

test('a late response cannot restore data after a newer forbidden request', async () => {
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  let calls = 0;
  const page = setup('2027-01-01', async () => {
    if (++calls === 1) return first;
    throw Object.assign(new Error(), { status: 403 });
  });
  const pending = page.open();
  await page.refresh();
  resolveFirst({ staff: [] });
  await pending;
  assert.match(page.html(), /Нет доступа к графику/);
});
