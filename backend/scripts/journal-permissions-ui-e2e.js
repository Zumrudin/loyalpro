'use strict';
// Local UI with synthetic staff and in-memory saves only.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { labels: appointmentLabels } = require('../services/appointment-access');
const { labels, defaults } = require('../services/journal-access');

async function main() {
  const browser = await puppeteer.launch({
    headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    for (const [role, width] of [['admin', 1200], ['admin_cashier', 390], ['specialist', 360]]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(4000);
      await page.setViewport({ width, height: 800 });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      const asset = file => path.resolve(__dirname, '../../frontend', file);
      for (const file of ['base', 'staff-permissions'])
        await page.addStyleTag({ path: asset('css/' + file + '.css') });
      for (const file of ['core/utils', 'pages/staff-permissions'])
        await page.addScriptTag({ path: asset('js/' + file + '.js') });
      await page.evaluate(({ role, labels, journal, appointmentLabels }) => {
        window.ME = { role: 'owner' };
        window.ROLE_LABEL = {};
        window.notify = () => {};
        const user = { role, id: 2, name: 'Сотрудник' };
        const policy = { actions: ['viewPhone'], accounts: null, historyDays: 30, journal };
        const actions = Object.entries(labels).map(([key, title]) => ({ key, title }));
        const journalStaff = [{ id: 4, name: 'А', position: 'Врач "А" <b>' }, { id: 5, name: 'Б', position: '' }];
        window.api = async (method, url, payload) => {
          if (method === 'PUT') { window.saved = payload; return {}; }
          if (url.endsWith('/catalog')) return {
            users: [user], templates: [], accounts: [], journalStaff,
            categories: [{ key: 'journal', title: 'Журнал записей', actions: actions.filter(a => !a.key.endsWith('Schedule')) },
              { key: 'schedule', title: 'График работы', actions: actions.filter(a => a.key.endsWith('Schedule')) },
              { key: 'appointment', title: 'Окно записи', actions: Object.entries(appointmentLabels).map(([key, title]) => ({ key, title })) }],
          };
          return { user, version: 1, policy, baseline: policy };
        };
        openStaffPermissions(2);
      }, { role, labels, appointmentLabels, journal: defaults(role) });
      const group = '[data-group="journal"]';
      await page.waitForSelector(group);
      assert.equal(await page.$eval(group, el => el.checked), role === 'admin');
      assert.equal((await page.$$('[data-journal]')).length, 9);
      const schedule = '[data-group="schedule"]';
      assert.equal(await page.$eval(schedule, el => el.checked), role !== 'specialist');
      if (role !== 'specialist') await page.click('[data-journal="viewSchedule"]');
      assert.equal(await page.$eval('[data-journal="editSchedule"]', el => el.checked), false);
      await page.click('[data-journal="editSchedule"]');
      assert.equal(await page.$eval(schedule, el => el.checked), true);
      assert.equal(await page.$eval(group, el => el.checked), role === 'admin');
      if (role !== 'admin') await page.click(group);
      await page.select('[data-journal="positions"]', 'limited');
      await page.click('[data-journal-positions]');
      await page.select('[data-journal="staffIds"]', 'limited');
      await page.click('[data-journal-staffids="4"]');
      await page.select('[data-journal="historyDays"]', '7');
      await page.click('[data-journal="showStats"]');
      await page.click('[data-journal-reset="historyDays"]');
      assert.equal(await page.$eval('[data-journal="historyDays"]', el => el.value), role === 'admin' ? 'all' : '0');
      await page.select('[data-journal="historyDays"]', '14');
      assert.equal(await page.$eval(group, el => el.indeterminate), true);
      assert.equal(await page.$eval('.sp-body', el => el.scrollWidth <= el.clientWidth), true);
      for (const key of ['addRecordComment', 'deleteOwnRecordComment', 'addHistoryComment', 'deleteOwnHistoryComment']) {
        assert.equal(await page.$eval(`[data-action="${key}"]`, el => el.checked), false);
      }
      await page.click('[data-action="addRecordComment"]');
      await page.click('[data-action="deleteOwnHistoryComment"]');
      await page.click('[data-sp="save"]');
      await page.waitForFunction(() => window.saved);
      assert.deepEqual(await page.evaluate(() => saved.policy), {
        actions: ['viewPhone', 'addRecordComment', 'deleteOwnHistoryComment'], accounts: null, historyDays: 30,
        journal: { ...defaults('admin'), positions: ['Врач "А" <b>'], staffIds: [4], historyDays: 14, showStats: false },
      });
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('PASS: journal defaults, group, scopes, baseline reset and save across three roles');
  } finally { await browser.close(); }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
