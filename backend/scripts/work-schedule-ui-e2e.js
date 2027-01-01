'use strict';
// Load the staff SPA locally. All API traffic is intercepted in memory.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://schedule.test';
const staff = Array.from({ length: 6 }, (_, i) => ({
  id: i + 1, name: 'Специалист ' + (i + 1), position: i % 2 ? 'Косметолог' : 'Врач',
  working: true, workRanges: [{ start: 600, end: 1200 }],
}));
async function main() {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  try {
    for (const [role, width, edit] of [['owner', 1440, true], ['admin_cashier', 390, true], ['specialist', 390, false], ['specialist', 390, true]]) {
      const page = await browser.newPage();
      const errors = [], writes = [], syncAttempts = [], savedDays = new Map();
      const capabilities = { canOpenJournal: role !== 'admin_cashier', canManageSchedule: edit, canEdit: role === 'owner' };
      let reads = 0;
      page.setDefaultTimeout(5000);
      await page.setViewport({ width, height: 900 });
      await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
      page.on('pageerror', e => errors.push(e.message));
      await page.setRequestInterception(true);
      page.on('request', req => {
        const url = new URL(req.url());
        if (/yclients/i.test(url.hostname) || /^\/api\/(?:sync(?:\/|$)|journal\/(?:dispatch|operations|staff-schedule\/changes))/.test(url.pathname)) {
          syncAttempts.push(url.pathname);
          return req.abort();
        }
        if (url.origin !== origin) return req.abort();
        const send = obj => req.respond({ contentType: 'application/json', body: JSON.stringify(obj) });
        if (!url.pathname.startsWith('/api/')) {
          const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
          if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return req.respond({ status: 404 });
          return req.respond({ contentType: ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' })[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
        }
        if (url.pathname === '/api/auth/me') return send({ id: 1, name: 'Тест', role, salon_id: 1, viewSchedule: true });
        if (req.method() === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          writes.push({ path: url.pathname, body });
          if (url.pathname === '/api/journal/staff-schedule') {
            const boundaries = [body.start, ...(body.breaks || []).flatMap(pause => [pause.start, pause.end]), body.end];
            const slots = body.action === 'remove' ? [] : boundaries.filter((_, i) => i % 2 === 0)
              .map((from, i) => ({ from, to: boundaries[2 * i + 1] }));
            savedDays.set(body.staffId + ':' + body.date, slots);
          }
          return send({ status: 'saved' });
        }
        if (url.pathname === '/api/journal/staff-schedule') {
          reads++;
          const from = url.searchParams.get('from'), to = url.searchParams.get('to');
          const dates = Array.from({ length: (Date.parse(to) - Date.parse(from)) / 86400000 + 1 },
            (_, i) => new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10));
          return send({ from, to, capabilities, staff: staff.map(s => ({ ...s, days: dates.map((date, i) => ({
            date, known: true, records: i && (i + s.id) % 4 < 2 ? i % 3 : 0, baseVersion: edit ? 'a'.repeat(64) : undefined,
            slots: savedDays.get(s.id + ':' + date) ||
              (i === 0 && s.id === 2 ? [{ from: '10:00', to: '12:00' }, { from: '13:00', to: '20:00' }] :
                (i + s.id) % 4 < 2 ? [{ from: '10:00', to: '22:00' }] : []),
          })) })) });
        }
        if (url.pathname === '/api/staff-analytics/staff') return send({ staff });
        if (url.pathname === '/api/staff-analytics/metrics') {
          const metrics = { bookedMins: 180, availableMins: 360, workingDays: 1, utilizationRate: 50 };
          return send({ metrics, prevMetrics: metrics, sparklines: [] });
        }
        if (url.pathname === '/api/staff-analytics/salon-avg') return send({ avg: null });
        if (url.pathname === '/api/journal/day') {
          const date = url.searchParams.get('date');
          const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
          const roster = staff.map(person => {
            const slots = savedDays.get(person.id + ':' + date);
            return slots ? { ...person, working: slots.length > 0, workRanges: slots.map(s => ({ start: minutes(s.from), end: minutes(s.to) })) } : person;
          });
          return send({ date, staff: roster, records: [], services: [], capabilities, journalAccess: { editSchedule: edit, showStats: false } });
        }
        return send({});
      });
      await page.goto(origin + '/#work-schedule', { waitUntil: 'networkidle0' });
      for (const menu of ['#mainNav', '#mnavList']) {
        const submenu = menu + ' [data-grp="manage"] details.staff-submenu';
        assert.equal(await page.$eval(submenu, el => el.open), true);
        assert.equal(await page.$eval(submenu + ' summary', el => el.textContent), 'Сотрудники');
        assert.equal(await page.$eval(submenu + ' [data-p="staff-analytics"]', el => el.style.display !== 'none'), role === 'owner');
        assert.equal(await page.$$eval(menu + ' [data-p="work-schedule"]', els => els.length), 1);
      }
      const root = '#work-schedule-root ';
      const cell = root + 'button[data-row="1"][data-day="0"]';
      await page.waitForSelector(cell, { visible: true });
      assert.equal(await page.$$eval(root + 'tbody tr', rows => rows.length), 6);
      assert.equal(await page.$$eval('[data-sync], #jrDispatch, #jrScheduleChanges, #jrReview', els => els.length), 0);
      if (width > 1000) {
        const summary = '#mainNav .staff-submenu summary';
        await page.$eval(summary, el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.click(summary);
        assert.equal(await page.$eval(summary, el => el.parentElement.open), false);
        await page.click(summary);
        await page.waitForSelector('#mainNav .staff-submenu [data-p="work-schedule"]', { visible: true });
      }
      if (process.env.SCHEDULE_PREVIEW) await page.screenshot({ path: process.env.SCHEDULE_PREVIEW + width + '.png' });
      if (width > 1000) {
        if (process.env.SCHEDULE_PREVIEW) await page.pdf({ path: process.env.SCHEDULE_PREVIEW + '.pdf', preferCSSPageSize: true });
        await page.click(root + '[data-action="filter"]');
        await page.select(root + 'select[name="person"]', '2');
        assert.equal(await page.$$eval(root + 'tbody tr', rows => rows.length), 1);
        await page.click(root + '[data-action="reset"]');
      }
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.click(root + '[data-mode="week"]');
      await page.waitForFunction(() => document.querySelectorAll('.ws-scroll thead [data-date]').length === 7);
      const clickCell = async () => {
        await page.waitForSelector(cell);
        await page.$eval('.ws-scroll', el => el.scrollLeft = 0);
        await page.click(cell);
        await page.waitForSelector('#jrModal[open] .jr-actions');
      };
      await clickCell();
      if (edit) {
        await page.click('#jrModal .btn-pri');
        assert.equal(await page.$eval('#jrScheduleStart', el => el.value), '10:00');
        await page.$eval('#jrScheduleStart', el => el.value = '09:00');
        await page.click('#jrScheduleSave');
        await page.waitForSelector('#jrModal[open]', { hidden: true });
        assert.equal(reads, 3);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].path, '/api/journal/staff-schedule');
        const { body } = writes[0];
        assert.equal(body.action, 'edit');
        assert.equal(body.staffId, 2);
        assert.equal(body.start, '09:00');
        assert.equal(body.baseVersion, 'a'.repeat(64));
        assert.deepEqual(body.breaks, [{ start: '12:00', end: '13:00' }]);
        await clickCell();
        assert.match(await page.$eval('#jrModalBody', el => el.textContent), /09:00 – 12:00/);
      } else {
        assert.equal(await page.$$eval('#jrModalBody button', els => els.length), 1);
        assert.equal(writes.length, 0);
      }
      if (role === 'admin_cashier') {
        assert.doesNotMatch(await page.$eval('#jrModalBody', el => el.textContent), /Открыть в журнале/);
        await page.evaluate(() => { ME.viewSchedule = false; applyRoleNav(ME.role); });
        for (const menu of ['#mainNav', '#mnavList']) {
          assert.equal(await page.$eval(menu + ' .staff-submenu', el => el.style.display), 'none');
        }
        assert.equal(await page.evaluate(() => _navAllowed('work-schedule')), false);
        assert.deepEqual(errors, []);
        assert.deepEqual(syncAttempts, []);
        await page.close();
        console.log('PASS cashier edits shifts without journal');
        continue;
      }
      const date = await page.$eval('.ws-scroll thead [data-date]', el => el.dataset.date);
      await page.click('#jrModalBody button');
      await page.waitForFunction(() => document.body.dataset.page === 'journal' && document.getElementById('jrStaffFilter').value === '2');
      assert.equal(await page.$eval('#jrDate', el => el.value), date);
      if (width > 1000) {
        await page.click('#jrMoreBtn');
        await page.click('#jrWorkSchedule');
      } else {
        await page.click('#mobileNavMore');
        const summary = '#mnavList .staff-submenu summary';
        await page.waitForSelector(summary, { visible: true });
        await page.$eval(summary, el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const entry = '#mnavList .staff-submenu [data-p="work-schedule"]';
        await page.waitForSelector(entry, { visible: true });
        await page.waitForFunction(selector => {
          const el = document.querySelector(selector);
          const rect = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }, {}, entry);
        await page.click(entry);
      }
      await page.waitForSelector(cell, { visible: true });
      assert.equal(await page.$eval('.ws-scroll thead [data-date]', el => el.dataset.date), date);
      if (role === 'owner') {
        await page.click(root + '[data-mode="month"]');
        await page.waitForSelector(cell, { visible: true });
        for (let month = 0; month < 3; month++) {
          const before = await page.$eval('.ws-scroll thead [data-date]', el => el.dataset.date);
          await page.click(root + '[data-action="next"]');
          await page.waitForFunction(old => {
            const first = document.querySelector('.ws-scroll thead [data-date]');
            return first && first.dataset.date !== old;
          }, {}, before);
        }
        const target = root + 'button[data-row="0"][data-day="2"]';
        await page.$eval('.ws-scroll', el => el.scrollLeft = 0);
        await page.click(target);
        await page.waitForSelector('#jrModal[open] .jr-actions');
        assert.match(await page.$eval('#jrModalBody', el => el.textContent), /Выходной/);
        await page.click('#jrModalBody .btn-pri');
        await page.$eval('#jrScheduleStart', el => el.value = '08:00');
        await page.click('#jrScheduleSave');
        await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('title').includes('08:00–22:00'), {}, target);
        const add = writes.at(-1).body;
        assert.equal(add.action, 'add');
        assert(Date.parse(add.date) - Date.parse(date) > 60 * 86400000);
        await page.click(target);
        await page.waitForSelector('#jrModal[open] .jr-actions');
        await page.click('#jrModalBody button');
        await page.waitForFunction(date => document.body.dataset.page === 'journal' && document.querySelector('#jrDate').value === date, {}, add.date);
        await page.waitForSelector('#jrGrid [data-staff="1"]');
        assert.match(await page.$eval('#jrGrid', el => el.textContent), /08:00–22:00/);
        await page.click('#mainNav .staff-submenu [data-p="staff-analytics"]');
        await page.waitForSelector('#sa-staff option[value="1"]');
        await page.select('#sa-staff', '1');
        await page.click('#page-staff-analytics [data-static-onclick="s78"]');
        await page.waitForFunction(() => document.getElementById('sa-util-detail')?.textContent === '3 ч из 6 ч · 1 раб. дн.');
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(syncAttempts, []);
      await page.close();
      console.log('PASS', role, width, edit ? 'edit' : 'read');
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
