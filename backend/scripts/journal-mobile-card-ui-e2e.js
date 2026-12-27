'use strict';
// Full actual staff index/assets, intercepted synthetic API, no DB or integrations.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://journal-mobile-card.test';
const date = '2030-04-02';
const baseline = process.argv.includes('--desktop-baseline');
const baselineDir = '/tmp/loyalpro-mobile-card-baseline';
async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const role of (baseline ? ['owner'] : ['owner', 'admin', 'admin_cashier', 'specialist'])) {
      const page = await browser.newPage();
      const errors = [], requests = [], external = []; let paid = false, paymentSync = false;
      const specialist = role === 'specialist';
      const capabilities = { canEdit: !specialist, canViewPhones: !specialist, canUseClientTools: !specialist, canManageSchedule: ['owner', 'admin'].includes(role) };
      const staff = [{ id: 1, name: 'Синтетический специалист', working: true, workRanges: [{ start: 600, end: 1320 }] }];
      const record = { id: 101, staffId: 1, staffName: staff[0].name, date, time: '11:00', duration: 60, attendance: 0, paymentSummary: { due: 100, paidConfirmed: 0 },
        clientName: 'Синтетический пациент', ...(specialist ? {} : { clientPhone: '70000000000' }),
        comment: specialist ? 'Контакт скрыт' : 'Синтетический комментарий', services: [{ id: 1, title: 'Синтетическая услуга', cost: 100, duration: 60 }], capabilities };
      await page.setViewport({ width: 1440, height: 1000 });
      await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', request => {
        if (request.url().startsWith('data:')) return request.continue();
        const url = new URL(request.url());
        if (url.origin !== origin) { external.push(url.origin); return request.abort(); }
        const send = (body, type = 'application/json', status = 200) => request.respond({ status, contentType: type, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
        if (!url.pathname.startsWith('/api/')) {
          const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
          if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return request.respond({ status: 404 });
          const baselineFile = path.join(baselineDir, path.basename(file));
          const asset = baseline && ['journal-card.js', 'journal.css', 'journal-payment.js'].includes(path.basename(file)) && fs.existsSync(baselineFile) ? baselineFile : file;
          return send(fs.readFileSync(asset), ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream');
        }
        requests.push({ path: url.pathname, method: request.method() });
        if (url.pathname === '/api/auth/me') return send({ id: 1, role, name: 'Синтетический сотрудник', salon_id: 1 });
        if (url.pathname === '/api/journal/day') return send({ date: url.searchParams.get('date'), staff, records: [record], services: [{ id: 1, title: 'Синтетическая услуга', duration: 60, cost: 100, staffIds: [1] }], capabilities, fetchedAt: date + 'T06:00:00Z' });
        if (url.pathname === '/api/journal/day-summary') return send({ date: url.searchParams.get('date'), total: 100, clientCount: 1, capabilities });
        if (url.pathname === '/api/journal/records/101') return send({ ...record, paid, paidFull: paid, paymentSync, paymentSummary: { due: paid ? 0 : 100, paidConfirmed: paid ? 100 : 0 } });
        if (url.pathname === '/api/journal/payments/101') return send({ recordId: 101, due: paid ? 0 : 100, total: 100, paid: [], methods: [{ method: 'account', cash: true, title: 'Синтетическая касса', available: true, limit: 100 }, { method: 'account', cash: false, title: 'Синтетический счёт', available: true, limit: 100 }, { method: 'loyalty_card', title: 'Синтетические бонусы', available: true, balance: 100, limit: 100 }], items: [], payments: [], summary: { total: 100, paid: paid ? 100 : 0, due: paid ? 0 : 100 } });
        if (url.pathname.startsWith('/api/chat/')) return send({ messages: [], dialog: {} });
        if (url.pathname === '/api/stock/goods') return send({ rows: [], total: 0 });
        if (url.pathname === '/api/journal/records/101/history') return send({ capabilities, events: [{ at: date + 'T06:00:00Z', author: 'Сотрудник', title: 'Изменение записи', changes: [{ label: 'Комментарий', from: '', to: 'Без контактных данных' }] }] });
        if (url.pathname === '/api/journal/week') return send({ staff: staff[0], allStaff: staff, capabilities, days: Array.from({ length: 7 }, (_, index) => ({ date: `2030-04-0${index + 1}`, working: true, workRanges: staff[0].workRanges, records: index === 1 ? [record] : [] })) });
        if (url.pathname === '/api/journal/month') return send({ capabilities, days: [] });
        if (url.pathname === '/api/journal/clients/summary') return send({ clientId: 7, visits: { success: 1, fail: 0 }, lastVisits: [], abonements: [] });
        if (url.pathname === '/api/stock/dictionaries') return send({ storages: [] });
        if (url.pathname === '/api/stock/records/101/goods') return send({ lines: [], total: 0, paid: 0 });
        if (specialist && url.pathname.startsWith('/api/journal/')) return send({ error: 'Недоступно' }, 'application/json', 403);
        return send({});
      });
      await page.goto(origin + '/#journal', { waitUntil: 'networkidle0' });
      await page.waitForSelector('.jr-visit');
      await page.evaluate(async selectedDate => { document.getElementById('jrDate').value = selectedDate; await loadJournal(); }, date);
      for (const width of (baseline ? [1280] : role === 'owner' ? [360, 390, 393, 700, 701, 1280] : [360, 390, 393, 1280])) {
        await page.setViewport({ width, height: width === 1280 ? 900 : 852 });
        await page.evaluate(() => jrOpen(101));
        await page.waitForSelector('#jrModal[open] #jrHistoryOpen');
        const checkGeometry = async label => {
          const layout = await page.evaluate(() => {
            const modal = document.getElementById('jrModal'), r = modal.getBoundingClientRect();
            return { left: r.left, right: r.right, width: innerWidth, document: document.documentElement.scrollWidth, scroll: modal.scrollWidth, client: modal.clientWidth };
          });
          assert(layout.left >= -1 && layout.right <= layout.width + 1 && layout.document <= layout.width + 1 && layout.scroll <= layout.client + 1, `${role} ${width} ${label}: overflow ${JSON.stringify(layout)}`);
        };
        await checkGeometry('card');
        if (baseline) { await page.screenshot({ path: '/tmp/journal-mobile-card-baseline-1280.png' }); await page.evaluate(() => jrClose(true)); continue; }
        if (width === 390) {
          const original = await page.$('#jrHistoryOpen');
          for (const resized of [1280, 390]) {
            await page.setViewport({ width: resized, height: 852 });
            await checkGeometry('resize');
            assert(await page.evaluate(el => el.isConnected, original), 'Resize must preserve appointment DOM');
          }
        }
        if (specialist) {
          for (const selector of ['#jrCopyPhone', '#jrTabChat', '#jrPaymentOpen', '#jrSaveChanges', '#jrMobilePay', '#jrMobileMove']) assert.equal(await page.$(selector), null, `${role}: forbidden ${selector}`);
          assert(!(await page.content()).includes('70000000000'));
        } else {
          if (width <= 700) {
            await page.click('#jrTabChat');
            await page.waitForFunction(() => !document.getElementById('jrChatPane').hidden);
            await checkGeometry('chat');
            await page.waitForSelector('#jrChatInput');
            await page.$eval('.jr-chat-composer', el => el.scrollIntoView({block:'center'}));
            assert(await page.evaluate(() => {
              const footer = document.querySelector('.jr-booking-footer').getBoundingClientRect();
              return ['jrChatInput','jrChatSend'].every(id => {
                const el = document.getElementById(id), r = el.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return r.top >= 0 && r.bottom <= footer.top + 1 && hit && (hit === el || el.contains(hit));
              });
            }), 'Chat textarea and send must be reachable above pinned footer');
            if (role === 'owner' && width === 390) await page.screenshot({path:'/tmp/journal-mobile-card-owner-chat.png'});
            await page.click('#jrTabClient');
            await page.click('#jrMobileEditDetails');
            assert(await page.$eval('#jrExtraBox', el => !el.hidden));
            await page.click('#jrMobileEditDetails');
            await page.$eval('#jrMobileAddService', el => el.scrollIntoView({block:'center'}));
            await page.click('#jrMobileAddService');
            if (!(await page.$('#jrServicesPane'))) { await page.screenshot({path:'/tmp/journal-mobile-card-failure.png'}); throw new Error('Service click replaced card: ' + await page.$eval('#jrModalBody', el => el.textContent.slice(0,350))); }
            assert(await page.$eval('#jrServicesPane', el => !el.hidden));
            if (role !== 'admin_cashier') {
              await page.$eval('#jrMobileAddGoods', el => el.scrollIntoView({block:'center'}));
              await page.click('#jrMobileAddGoods');
              await page.waitForFunction(() => !document.getElementById('jrGoodsPane').hidden);
              await checkGeometry('goods');
              await page.$eval('#jrMobileAddService', el => el.scrollIntoView({block:'center'}));
            await page.click('#jrMobileAddService');
            } else assert.equal(await page.$('#jrMobileAddGoods'), null);
            if (role === 'owner' && width === 390) { await page.$eval('#jrMobileAddService', el => el.scrollIntoView({block:'center'})); await page.screenshot({path:'/tmp/journal-mobile-card-owner-services.png'}); }
            await page.click('#jrMobilePay');
            await page.waitForFunction(() => document.getElementById('jrMobilePaySheet').open);
            assert.equal(await page.$$eval('[data-mobile-pay]', nodes => nodes.length), 4);
            await checkGeometry('payment sheet');
            await page.screenshot({ path: `/tmp/journal-mobile-card-${role}-${width}-payment.png` });
            await page.keyboard.press('Escape');
            assert(await page.$eval('#jrModal', el => el.open), 'Payment sheet Escape must keep card open');
            assert(await page.$eval('#jrMobilePaySheet', el => !el.open));
            await page.click('#jrMobilePay');
            await page.mouse.click(2, 2);
            assert(await page.$eval('#jrMobilePaySheet', el => !el.open));
            assert(await page.$eval('#jrModal', el => el.open), 'Payment sheet backdrop must keep card open');
            for (const method of ['cash', 'card', 'loyalty', 'all']) {
              await page.click('#jrMobilePay');
              await page.click(`[data-mobile-pay="${method}"]`);
              await page.waitForSelector('#jrPayBack');
              await checkGeometry('payment form');
              if (method === 'cash' || method === 'card') {
                assert.equal(await page.evaluate(() => journal.payment.preferred), method);
                assert.match(await page.$eval('.jr-pay-method.is-preferred', el => el.textContent), method === 'cash' ? /Наличные/ : /Банковская карта/);
              }
              if (method === 'loyalty') { assert.equal(await page.evaluate(() => journal.payment.preferred), 'loyalty'); assert(await page.$('.jr-pay-method.is-preferred[data-method-index="2"]')); }
              await page.click('#jrPayBack');
              await page.waitForSelector('#jrMobilePay');
            }
          } else {
            assert.equal(await page.$eval('#jrMobileClose', el => el.getBoundingClientRect().width), 0);
            assert(await page.$('#jrPaymentOpen'));
          }
        }
        if (width === 360 && !specialist) {
          await page.evaluate(() => document.getElementById('jrEditServices').click());
          await page.$eval('[data-edit-line="0"][data-field="unitPrice"]', el => { el.value = '250'; el.dispatchEvent(new Event('change', { bubbles: true })); });
          assert(await page.evaluate(() => journal.session.edit.lines[0].unitPrice === '250'));
          assert.match(await page.$eval('#jrMobilePay', el => el.textContent), /250/);
          assert(await page.$eval('#jrSaveChanges', el => { const r = el.getBoundingClientRect(); return !el.disabled && r.width > 0 && r.bottom <= innerHeight + 1; }));
          await page.screenshot({ path: `/tmp/journal-mobile-card-${role}-dirty.png` });
          await page.evaluate(() => jrClose(true));
          await page.evaluate(() => jrOpen(101));
          await page.waitForSelector('#jrMobilePay');
        }
        await page.screenshot({ path: `/tmp/journal-mobile-card-${role}-${width}.png` });
        if (width <= 700 && !specialist) await page.click('#jrMobileClose');
        else await page.evaluate(() => jrClose(true));
        assert.equal(await page.$eval('#jrModal', el => el.open), false);
      }
      if (!specialist && !baseline) {
        paid = true;
        await page.setViewport({ width: 390, height: 852 });
        await page.evaluate(() => jrOpen(101));
        await page.waitForSelector('#jrPaymentOpen');
        assert.match(await page.$eval('.jr-payment-complete-card', el => el.textContent), /Оплачено/);
        const checkPaid = async () => assert(await page.$eval('.jr-payment-complete-card', el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1; }), 'Paid panel must remain visible in viewport');
        await checkPaid();
        await page.$eval('#jrModalBody', el => { el.scrollTop = el.scrollHeight; });
        await checkPaid();
        await page.$eval('#jrModalBody', el => { el.scrollTop = 0; });
        await page.screenshot({ path: `/tmp/journal-mobile-card-${role}-paid.png` });
        await page.evaluate(() => jrClose(true));
        paymentSync = true;
        await page.evaluate(() => jrOpen(101));
        await page.waitForSelector('#jrMobilePay');
        assert.equal(await page.$eval('#jrMobilePay', el => el.textContent.trim()), 'Детали оплаты');
        assert(await page.$eval('#jrMobilePaySheet', el => !el.open));
        await page.click('#jrMobilePay');
        await page.waitForSelector('#jrPayBack');
        assert.equal(await page.$('#jrMobilePaySheet[open]'), null, 'Pending full payment must open details directly');
        await page.evaluate(() => jrClose(true));
      }
      assert(requests.every(request => request.method === 'GET'), 'Browser acceptance must not send API mutations');
      if (specialist) assert(!requests.some(request => /^\/api\/(?:clients|stock|chat)/.test(request.path)));
      if (role === 'admin_cashier') assert(!requests.some(request => /^\/api\/(?:clients|stock)/.test(request.path)));
      assert.deepEqual(errors, [], 'No uncaught browser errors');
      assert.deepEqual(external, [], 'No external browser requests');
      await page.close();
      if (baseline) console.log('PASS baseline: 1280px desktop screenshot, overflow and synthetic GET-only API guard.');
      else if (specialist) console.log('PASS specialist: read-only card at 360/390/393/1280px, resize, phone/action restrictions, close and overflow; synthetic GET-only API.');
      else console.log(`PASS ${role}: actual-index card at ${role === 'owner' ? '360/390/393/700/701/1280' : '360/390/393/1280'}px, role restrictions, tabs, details, service/goods, due/paid/pending-full-payment/payment sheet, close and overflow; synthetic API only.`);
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
