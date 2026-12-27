'use strict';
// Actual staff UI with synthetic intercepted API. No backend, database or external effects.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://journal-mobile.test';
const date = '2030-04-02';

async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const role of ['owner', 'admin', 'admin_cashier', 'specialist']) {
      const page = await browser.newPage();
      const errors = [], writes = [];
      const specialist = role === 'specialist';
      const capabilities = { canEdit: !specialist, canViewPhones: !specialist, canUseClientTools: !specialist, canManageSchedule: ['owner', 'admin'].includes(role) };
      const staff = [1, 2].map(id => ({ id, name: `Тестовый специалист ${id}`, working: true, workRanges: [{ start: 600, end: 1260 }] }));
      const records = [
        { id: 101, staffId: 1, date, time: '10:00', duration: 20, attendance: 1, isNew: true, clientName: 'Тестовый клиент', services: [{ title: 'Тестовая услуга' }] },
        { id: 102, staffId: 1, date, time: '10:20', duration: 60, attendance: 0, clientName: 'Тестовый клиент', services: [{ title: 'Тестовая услуга с длинным названием для проверки переноса текста' }] },
        { id: 103, staffId: 2, date, time: '10:00', duration: 50, attendance: 2, clientName: 'Тестовый клиент', services: [{ title: 'Тестовая услуга' }] },
        ...[['13:00', 50, 2], ['13:30', 60, 1], ['14:00', 30, 2], ['14:30', 20, 2], ['14:50', 60, 1], ['16:00', 60, 1]].map(([time, duration, staffId], i) => ({ id: 104 + i, staffId, date, time, duration, attendance: i % 3, isNew: i % 2 === 0, clientName: 'Тестовый клиент', services: [{ title: 'Синтетическая процедура' }] })),
      ];
      await page.setViewport({ width: 393, height: 852 });
      await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin !== origin) return request.abort();
        const send = (body, type = 'application/json', status = 200) => request.respond({ status, contentType: type, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
        if (!url.pathname.startsWith('/api/')) {
          const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
          if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return request.respond({ status: 404 });
          return send(fs.readFileSync(file), ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
        }
        if (request.method() !== 'GET') writes.push(url.pathname);
        if (url.pathname === '/api/auth/me') return send({ id: 1, role, name: 'Тестовый сотрудник', salon_id: 1 });
        if (url.pathname === '/api/journal/day') return send({ date: url.searchParams.get('date'), staff, records, services: [], capabilities, fetchedAt: date + 'T06:00:00Z' });
        if (url.pathname === '/api/journal/day-summary') return send({ date: url.searchParams.get('date'), total: 0, clientCount: 0, capabilities });
        if (url.pathname === '/api/journal/month') return send({ days: [] });
        return send({});
      });
      await page.goto(origin + '/#journal', { waitUntil: 'networkidle0' });
      await page.evaluate(async selectedDate => { jrEl('jrDate').value = selectedDate; await loadJournal(); }, date);
      await page.waitForSelector('.jr-visit');
      // Model incoming YClients updates through refreshed day API responses.
      const statusColors = [];
      for (const [attendance, paidFull] of [[0, false], [2, false], [1, false], [1, true], [-1, false]]) {
        records[1].attendance = attendance; records[1].paidFull = paidFull;
        let desktopColor;
        for (const width of [1280, 390, 360]) {
          await page.setViewport({ width, height: 852 });
          await page.evaluate(() => loadJournal({ silent: true }));
          // Resize can replace the grid between a Puppeteer lookup and evaluation.
          // Read the attached node and its computed styles in one browser task.
          const state = await page.evaluate(() => {
            const el = document.querySelector('[data-record="102"]');
            const label = el.querySelector('.jr-visit-body>small');
            return { color: getComputedStyle(el).backgroundColor,
              display: getComputedStyle(label).display, classes: el.className };
          });
          assert(state.classes.includes(`jr-status-${attendance}`));
          assert.equal(state.classes.split(' ').includes('jr-paid-full'), paidFull);
          assert(state.color, 'The rendered visit must have a computed background');
          if (width === 1280) desktopColor = state.color;
          else {
            assert.equal(state.color, desktopColor, `${role}: mobile status ${attendance}, paid=${paidFull} differs from desktop`);
            assert.notEqual(state.display, 'none', `${role}: mobile status label is hidden`);
          }
        }
        statusColors.push(desktopColor);
      }
      assert.equal(new Set(statusColors).size, 5, 'All attendance/payment states must remain distinguishable');
      records[1].attendance = 0; records[1].paidFull = false;
      await page.evaluate(() => loadJournal({ silent: true }));
      for (const width of [393, 390, 360, 1280]) {
        await page.setViewport({ width, height: width === 1280 ? 900 : 852 });
        await page.evaluate(() => jrRender());
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${role} ${width}: document overflow`);
        const geometry = await page.evaluate(() => {
          const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { top:r.top, bottom:r.bottom, height:r.height, left:r.left, right:r.right }; };
          return { short: box('[data-record="101"]'), long: box('[data-record="102"]'), other: box('[data-record="103"]'), columns: [...document.querySelectorAll('.jr-column')].map(e => { const r=e.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top}; }), headings:[...document.querySelectorAll('.jr-staff-heading')].map(e => {const r=e.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};}), hours:[...document.querySelectorAll('.jr-hours:not(.jr-hours-right) .jr-hour')].slice(1,3).map(e => e.getBoundingClientRect().top) };
        });
        if (role === 'owner') await page.screenshot({ path: path.join(require('node:os').tmpdir(), `journal-mobile-${width}.png`) });
        if (width < 700) {
          assert.equal(geometry.columns.length, 2);
          assert.equal(geometry.headings.length, 2);
          assert(Math.abs(geometry.columns[0].left - geometry.headings[0].left) < 1 && Math.abs(geometry.columns[1].left - geometry.headings[1].left) < 1, `${role} ${width}: heading alignment`);
          assert(geometry.columns[0].left >= 40 && geometry.columns[0].left <= 48 && geometry.columns[1].right <= width + 1, `${role} ${width}: viewport columns`);
          assert(Math.abs(geometry.headings[0].top - geometry.headings[1].top) < 1 && Math.abs(geometry.columns[0].top - geometry.columns[1].top) < 1, `${role} ${width}: row alignment`);
          assert(Math.abs(geometry.hours[1] - geometry.hours[0] - 88) < 1, `${role} ${width}: hour scale ${JSON.stringify(geometry.hours)}`);
        }
        assert(geometry.short.height > 0 && geometry.long.height > geometry.short.height, `${role} ${width}: duration geometry`);
        assert(geometry.short.bottom <= geometry.long.top + 1, `${role} ${width}: adjacent cards overlap`);
        assert(geometry.short.right <= geometry.other.left + 1, `${role} ${width}: staff columns overlap`);
      }
      await page.setViewport({ width: 390, height: 852 });
      await page.evaluate(() => { jrRender(); jrToolbarSync(); });
      assert.equal(await page.$eval('.topbar', el => getComputedStyle(el).display), 'none');
      const bars = await page.evaluate(() => { const r = sel => document.querySelector(sel).getBoundingClientRect(); const week = r('#jrMobileWeek'), nav = r('#mobileBottomNav'), grid = r('#jrGrid'); return {week:week.toJSON(),nav:nav.toJSON(),grid:grid.toJSON()}; });
      assert(bars.week.bottom <= bars.nav.top + 1 && bars.grid.bottom <= bars.week.top + 1, `${role}: fixed bars overlap grid ${JSON.stringify(bars)}`);
      await page.evaluate(() => { journal.data.staff.push({id:3,name:'Тестовый специалист 3',working:true,workRanges:[{start:600,end:1260}]}); jrRender(); });
      assert.equal(await page.$$eval('.jr-column', nodes => nodes.length), 3);
      await page.$eval('#jrGrid', el => { el.scrollLeft = el.scrollWidth; });
      assert(await page.$eval('.jr-column[data-staff="3"]', el => el.getBoundingClientRect().right <= innerWidth + 1), `${role}: third staff unreachable`);
      await page.evaluate(() => { journal.data.staff.pop(); jrRender(); });
      await page.click('#jrMonthBtn');
      assert(await page.$eval('#jrMonth', el => { const r=el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }));
      await page.keyboard.press('Escape');
      await page.click('#jrStatusBtn');
      assert(await page.$eval('#jrStatusPopup', el => { const r=el.getBoundingClientRect(); return !el.hidden && r.left >= 0 && r.right <= innerWidth; }));
      await page.click('[data-jr-tool="jrScaleBtn"]');
      assert.equal(await page.$eval('#jrScalePopup', el => el.hidden), false);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'jrStatusBtn');
      await page.click('#jrStatusBtn');
      await page.click('[data-jr-tool="jrMoreBtn"]');
      assert.equal(await page.$eval('#jrMorePopup', el => el.hidden), false);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'jrStatusBtn');
      assert.equal(await page.$$eval('#jrMobileWeek [data-jr-date]', nodes => nodes.length), 7);
      assert.equal(await page.$eval('#jrMobileWeek [aria-current=date]', el => el.dataset.jrDate), date);
      await page.click('#jrMobileWeek [data-jr-date="2030-04-03"]');
      await page.waitForFunction(() => journal.data?.date === '2030-04-03');
      assert.equal(await page.$eval('#jrDate', el => el.value), '2030-04-03');
      await page.select('#jrStaffFilter', '2');
      assert.equal(await page.$$eval('.jr-column', nodes => nodes.length), 1);
      assert.equal(await page.$eval('.jr-column', el => el.dataset.staff), '2');
      await page.select('#jrStaffFilter', '');
      assert.equal(await page.$$eval('.jr-column', nodes => nodes.length), 2);
      assert.equal(await page.$eval('#mobileBottomNav', el => getComputedStyle(el).display !== 'none'), true);
      for (const key of ['journal', 'clients', 'chat', 'more']) {
        assert(await page.$(`[data-mobile-nav="${key}"]`), `${role}: missing ${key}`);
      }
      assert.equal(await page.$('[data-mobile-nav="schedule"]'), null);
      assert.equal(await page.$$eval('#mobileBottomNav [data-mobile-nav]', nodes => nodes.length), 4);
      assert.equal(await page.$('[data-mobile-nav="notifications"]'), null);
      assert.equal(await page.$eval('[data-mobile-nav="chat"]', el => el.textContent.trim()), 'Сообщения');
      assert.equal(await page.$eval('[data-mobile-nav="chat"]', el => el.disabled), specialist);
      await page.click('[data-mobile-nav="more"]');
      assert.equal(await page.$eval('#mobileBottomNav', el => el.hasAttribute('inert')), true);
      // The button can enter the viewport before its drawer finishes sliding;
      // clicking its moving coordinates can land on the underlying overlay.
      await page.waitForFunction(() => {
        const drawer = document.getElementById('mnavDrawer'), button = drawer.querySelector('.mnav-close');
        const d = drawer.getBoundingClientRect(), r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Math.abs(d.left) < 0.5 && hit && (hit === button || button.contains(hit));
      }, { timeout: 3000 }).catch(async () => {
        const state = await page.evaluate(() => {
          const drawer = document.getElementById('mnavDrawer'), button = drawer.querySelector('.mnav-close');
          const d = drawer.getBoundingClientRect(), r = button.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { drawerLeft: d.left, target: hit ? `${hit.tagName}#${hit.id}.${hit.className}` : null };
        });
        throw new Error(`${role}: drawer close target unavailable ${JSON.stringify(state)}`);
      });
      await page.click('.mnav-close');
      assert.equal(await page.$eval('#mobileBottomNav', el => el.hasAttribute('inert')), false);
      await page.waitForFunction(() => document.querySelector('#mnavDrawer').getBoundingClientRect().right <= 0);
      const stockVisible = await page.$eval('#jrMobileStock', el => !el.hidden).catch(() => false);
      assert.equal(stockVisible, ['owner', 'admin'].includes(role), `${role}: stock permission`);
      if (stockVisible) {
        await page.evaluate(() => { window.__stockErrors = 0; notify = () => window.__stockErrors++; stockSaleOpen = async () => {}; });
        // Closing the drawer animates the full-screen overlay independently of
        // the drawer. Wait for the real hit target, not a guessed delay.
        const stockHit = () => {
          const button = document.getElementById('jrMobileStock');
          const rect = button.getBoundingClientRect();
          const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const overlay = document.getElementById('mnavOv');
          return { target: target ? `${target.tagName}#${target.id}.${target.className.baseVal ?? target.className}` : null,
            hitsButton: !!target && (target === button || button.contains(target)),
            overlayVisibility: getComputedStyle(overlay).visibility,
            overlayOpacity: getComputedStyle(overlay).opacity,
            disabled: button.disabled, errors: window.__stockErrors };
        };
        const initialHit = await page.evaluate(stockHit);
        if (!initialHit.hitsButton) console.log(`${role}: waiting for stock hit target ${JSON.stringify(initialHit)}`);
        await page.waitForFunction(() => {
          const button = document.getElementById('jrMobileStock'), r = button.getBoundingClientRect();
          const target = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return target && (target === button || button.contains(target));
        }, { timeout: 3000 }).catch(async () => { throw new Error(`${role}: stock target blocked ${JSON.stringify(await page.evaluate(stockHit))}`); });
        await page.click('#jrMobileStock');
        await page.waitForFunction(() => window.__stockErrors === 1 && !document.getElementById('jrMobileStock').disabled, { timeout: 3000 })
          .catch(async () => { throw new Error(`${role}: stock failure feedback missing ${JSON.stringify(await page.evaluate(stockHit))}`); });
        await page.evaluate(() => { stockSaleOpen = async () => document.getElementById('stockSaleModal').showModal(); });
        await page.click('#jrMobileStock');
        await page.waitForFunction(() => document.getElementById('stockSaleModal').open);
        await page.evaluate(() => document.getElementById('stockSaleModal').close());
      }
      // Exercise canonical chat navigation without SSE tickets or message APIs.
      await page.evaluate(() => { window.__chatLoads = 0; loadChat = () => window.__chatLoads++; });
      if (!specialist) {
        await page.evaluate(() => {
          window.__paymentBeforeNavigate = finPaymentBeforeNavigate;
          finPaymentBeforeNavigate = () => false;
        });
        await page.click('[data-mobile-nav="chat"]');
        assert.equal(await page.evaluate(() => _navPage), 'journal');
        assert.equal(await page.evaluate(() => window.__chatLoads), 0);
        await page.evaluate(() => { finPaymentBeforeNavigate = window.__paymentBeforeNavigate; });
      }
      await page.click('[data-mobile-nav="chat"]');
      assert.equal(await page.evaluate(() => window.__chatLoads), specialist ? 0 : 1);
      assert.equal(await page.evaluate(() => _navPage), specialist ? 'journal' : 'chat');
      assert.equal(await page.$eval('[data-mobile-nav="chat"]', el => el.getAttribute('aria-current')), specialist ? null : 'page');
      if (!specialist) {
        assert.equal(await page.evaluate(() => location.hash), '#chat');
        await page.click('[data-mobile-nav="journal"]');
        await page.waitForFunction(() => document.body.dataset.page === 'journal' && journal.data);
        assert.equal(await page.$eval('[data-mobile-nav="chat"]', el => el.classList.contains('active')), false);
      }
      assert.deepEqual(errors, [], `${role}: browser errors`);
      assert.deepEqual(writes, [], `${role}: unexpected API writes`);
      await page.close();
      console.log(`PASS ${role}: synthetic journal, 393/390/360/1280, card geometry and overflow`);
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
