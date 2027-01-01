'use strict';
// Full actual staff index/assets, intercepted synthetic API, no DB or integrations.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://journal-role.test';
const date = '2030-04-02';
const journalOnly = process.argv.includes('--journal-only');
async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const scenario of ['owner', 'admin', 'admin_cashier', 'specialist', 'specialist-grants']) {
      const granted = scenario === 'specialist-grants';
      const role = granted ? 'specialist' : scenario;
      const page = await browser.newPage();
      const errors = [], requests = [];
      let revoked = false;
      const specialist = role === 'specialist';
      const limited = role === 'admin';
      const appointmentAccess = limited ? { viewPhone: false, viewPrescription: true, editPrescription: false,
        editComposition: false, editPrice: true, editDiscount: false } : specialist ? {
          editComposition: granted, editPrice: false, editDiscount: false, viewPrescription: true, editPrescription: granted, viewPhone: granted
        } : undefined;
      const capabilities = { canEdit: !specialist, canViewPhones: granted || !specialist, canUseClientTools: !specialist, canManageSchedule: ['owner', 'admin'].includes(role) };
      const journalAccess = { positions: null, staffIds: specialist ? [1] : null, historyDays: specialist ? 0 : null,
        editSchedule: capabilities.canManageSchedule, moveRecord: granted || !specialist && !limited,
        showStats: !specialist, showPhones: !limited && capabilities.canViewPhones, showWaitlist: !specialist };
      const staff = [{ id: 1, name: 'Синтетический специалист', working: true, workRanges: [{ start: 600, end: 1320 }] }];
      const record = { id: 101, servicesVersion: 'a'.repeat(64), staffId: 1, staffName: staff[0].name, date, time: '11:00', duration: 60, attendance: 0,
        clientName: 'Синтетический пациент', ...(specialist && !granted || limited ? {} : { clientPhone: '70000000000' }),
        comment: specialist ? 'Контакт скрыт' : 'Синтетический комментарий', services: [{ id: 1, title: 'Синтетическая услуга', cost: 100, duration: 60 }], capabilities, appointmentAccess, journalAccess };
      await page.setViewport({ width: 1440, height: 1000 });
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
        requests.push({ path: url.pathname, method: request.method() });
        if (granted && url.pathname === '/api/journal/sessions') {
          const body = JSON.parse(request.postData());
          assert.deepEqual(Object.keys(body).sort(), ['edit', 'recordId', 'sessionId']);
          assert.deepEqual(Object.keys(body.edit).sort(), ['lines', 'servicesVersion']);
          assert.equal(body.edit.servicesVersion, record.servicesVersion);
          assert.equal(body.recordId, 101);
          assert.equal(Number(body.edit.lines[0].unitPrice), 100);
          assert.equal(Number(body.edit.lines[0].quantity), 2);
          assert.equal(Number(body.edit.lines[0].discount), 0);
          const line = body.edit.lines[0];
          Object.assign(record.services[0], {quantity: Number(line.quantity), unitPrice: Number(line.unitPrice),
            cost: Number(line.quantity) * Number(line.unitPrice)});
          record.servicesVersion = 'b'.repeat(64);
          return send({recordId: 101});
        }
        if (url.pathname === '/api/auth/me') return send({ id: 1, role, abonementAccess: specialist ? {} : {sellAbonement:true,redeemAbonement:true,undoAbonement:true,refundAbonement:true,adjustAbonement:true}, name: 'Синтетический сотрудник', salon_id: 1 });
        if (revoked && url.pathname === '/api/journal/day') return send({ error: 'Доступ отозван' }, 'application/json', 403);
        if (url.pathname === '/api/journal/day') return send({ date: url.searchParams.get('date'), staff, records: [record], services: [{ id: 1, title: 'Синтетическая услуга', duration: 60, cost: 100, staffIds: [1] }], capabilities, appointmentAccess, journalAccess, fetchedAt: date + 'T06:00:00Z' });
        if (url.pathname === '/api/journal/slots' && granted && url.searchParams.get('recordId') === '101') return send({slots: [], duration: 60});
        if (url.pathname === '/api/journal/day-summary') return send({ date: url.searchParams.get('date'), total: 100, clientCount: 1, capabilities });
        if (url.pathname === '/api/journal/records/101') return send(record);
        if (url.pathname === '/api/journal/records/101/history') return send({ capabilities, events: [{ at: date + 'T06:00:00Z', author: 'Сотрудник', title: 'Изменение записи', changes: [{ label: 'Комментарий', from: '', to: 'Без контактных данных' }] }] });
        if (url.pathname === '/api/journal/week') return send({ staff: staff[0], allStaff: staff, capabilities, days: Array.from({ length: 7 }, (_, index) => ({ date: `2030-04-0${index + 1}`, working: true, workRanges: staff[0].workRanges, records: index === 1 ? [record] : [] })) });
        if (url.pathname === '/api/journal/month') return send({ capabilities, days: [] });
        if (url.pathname === '/api/journal/clients/search') return send({clients: url.searchParams.get('search') === 'test' ? [{name: 'Test', phone: '70000000000'}] : []});
        if (url.pathname === '/api/journal/clients/summary') return send({ clientId: 7, visits: { success: 1, fail: 0 }, lastVisits: [], abonements: [] });
        if (url.pathname === '/api/home-care/journal-context') return send({ client_name: 'Тест', client_id: 7, record_id: 101 });
        if (url.pathname === '/api/home-care') return send({ total: 1, rows: [{ id: 1, record_id: 101, created_at: date }] });
        if (['/api/stock/dictionaries','/api/stock/sales/abonement-options'].includes(url.pathname)) return send({ storages: [{id:1,title:'Косметика',for_sale:true}], staff: [{id:3,title:'Сотрудник'}] });
        if (url.pathname === '/api/stock/sales/abonement-clients') return send({clients:[{id:7,name:'Тест'}]});
        if (url.pathname === '/api/stock/sales/abonement-clients/7') return send({id:7,displayName:'Тест',firstName:'Тест'});
        if (url.pathname === '/api/stock/clients/7') return send({id:7,displayName:'Тест',phone:String(7*10**10)});
        if (url.pathname === '/api/clients') return send({clients:[{id:7,name:'Тест'}]});
        if (url.pathname === '/api/stock/goods') return send({goods:[{id:1,title:'Крем',category_path:[{title:'Косметика'}],sale_price:100}]});
        if (url.pathname === '/api/abonements/codes/suggest') {
          const {count,exclude} = JSON.parse(request.postData());
          assert.equal(count,1);
          return send({codes:[exclude.includes('474940') ? '474941' : '474940']});
        }
        if (url.pathname === '/api/abonements/catalog') return send({groups:[{id:2,title:'Курс'}],types:[{id:1,title:'RSL',groupId:2,price:200},{id:2,title:'Архив',archived:true}]});
        if (url.pathname === '/api/stock/records/101/goods') return send({ lines: [], total: 0, paid: 0 });
        if (specialist && url.pathname.startsWith('/api/journal/')) return send({ error: 'Недоступно' }, 'application/json', 403);
        return send({});
      });
      await page.goto(origin + '/#journal', { waitUntil: 'networkidle0' });
      // A completed tender now submits automatically. Capture the synthetic
      // draft at that boundary, without permitting a sale or receipt.
      await page.evaluate(() => {
        window.testTenders = [];
        window.stockSubmitSale = mode => window.testTenders.push({mode, payments:stockSaleDraft().payments});
      });
      await page.waitForSelector('.jr-visit');
      await page.evaluate(async selectedDate => { document.getElementById('jrDate').value = selectedDate; await loadJournal(); }, date);
      assert.equal(await page.evaluate(() => document.body.dataset.page), 'journal');
      assert.equal(await page.$eval('#jrNew', element => element.hidden), specialist || limited);
      assert.equal(await page.$eval('#jrSummaryPlus', element => element.disabled), specialist);
      if (!journalOnly && (role === 'owner' || role === 'admin')) {
        await page.click('#jrSummaryPlus');
        await page.waitForSelector('#jrSalePopup:not([hidden])');
        await page.click('[data-jr-sale="abonement"]');
        await page.waitForSelector('[data-stock-sale-pass="1"]', {visible:true});
        assert.equal(await page.$('[data-stock-sale-pass="2"]'), null);
        assert(await page.$eval('#stockSalePicker', el => {
          const box = el.getBoundingClientRect();
          return Math.abs(box.left + box.width / 2 - innerWidth / 2) < 2 && el.scrollWidth <= el.clientWidth + 1;
        }));
        await page.click('[data-stock-sale-pass="1"]');
        await page.click('#stockSalePicker footer button');
        await page.click('[data-ui-click="stock-sale-5"]');
        await page.waitForSelector('#stockSalePicker[open]');
        await page.type('#stockSalePicker input[type=search]', 'крем');
        await page.click('[data-stock-sale-good="1"]');
        await page.type('#stockSalePicker input[type=search]', 'xx');
        await page.click('#stockSalePicker footer button');
        assert.match(await page.$eval('#stockSaleTotal', el => el.textContent), /300,00/);
        if (role === 'owner') {
          await page.type('#stockSaleClientSearch','Тест');
          await page.locator('[data-stock-sale-client="0"]').click();
          await page.waitForFunction(()=>document.getElementById('stockSalePhone').value);
          await page.select('#stockSaleStaff','3');
          await page.click('[data-generate-code]');
          await page.waitForFunction(()=>document.querySelector('[data-pass-code]').value==='474940');
          await page.click('[data-generate-code]');
          await page.waitForFunction(()=>document.querySelector('[data-pass-code]').value==='474941');
          const code = await page.$eval('[data-pass-code]',el=>el.value);
          await page.click('#stockSaleSave');
          await page.click('#stockSaleCheckout [data-back]');
          assert.equal(await page.$eval('[data-pass-code]',el=>el.value),code);
          await page.click('#stockSaleSave');
          await page.click('#stockSaleCheckout [data-method="card"]');
          assert.deepEqual(await page.evaluate(()=>window.testTenders),[{mode:'paid',payments:[{method:'card',amount:300}]}]);
          await page.click('#stockSaleParts [data-remove]');
          await page.click('#stockSaleCheckout [data-tab="split"]');
          await page.click('#stockSaleSplit [data-sum="100"]');
          await page.click('#stockSaleCheckout [data-method="cash"]');
          assert(await page.$eval('#stockSaleSave',el=>el.disabled));
          await page.click('#stockSaleSplit [data-sum="0"]');
          await page.click('#stockSaleCheckout [data-method="card"]');
          assert.deepEqual(await page.evaluate(()=>stockSaleDraft().payments),[{method:'cash',amount:100},{method:'card',amount:200}]);
          assert.equal(await page.evaluate(()=>window.testTenders.length),2);
          assert(!requests.some(r=>r.path==='/api/stock/sales' && r.method==='POST'));
        }
        await page.keyboard.press('Escape');
        await page.waitForSelector('#stockSaleModal:not([open])');
        await page.click('#jrSummaryPlus');
        await page.click('[data-jr-sale="goods"]');
        await page.waitForSelector('#stockSaleModal[open] [data-field="good"]');
        assert.equal(await page.$('[data-abonement-type]'), null);
        await page.keyboard.press('Escape');
        await page.waitForSelector('#stockSaleModal:not([open])');
      }
      assert.equal(await page.$eval('#jrScheduleAdd', element => element.hidden), !capabilities.canManageSchedule);
      assert.equal(await page.$('#jrDispatch'), null);
      assert.equal(await page.evaluate(() => typeof window.jrDispatchOpen), 'undefined');
      assert.equal(await page.$eval('#jrSummaryBtn', element => element.hidden), !journalAccess.showStats);
      assert.equal(await page.$eval('.jr-visit', el => el.classList.contains('jr-draggable')), journalAccess.moveRecord);
      if (specialist) {
        assert.equal(await page.$$('.jr-cell-free[data-time]').then(elements => elements.length), 0);
        assert.equal(await page.$$('.jr-resize, [data-staff-action]').then(elements => elements.length), 0);
      }
      if (!journalOnly && role === 'admin_cashier') {
        await page.click('#jrSummaryPlus');
        await page.waitForSelector('#jrSalePopup:not([hidden])');
        assert.equal(await page.$eval('[data-jr-sale="goods"]',el=>getComputedStyle(el).display),'none');
        await page.click('[data-jr-sale="abonement"]');
        await page.waitForSelector('[data-stock-sale-pass="1"]', {visible:true,timeout:5000});
        assert.equal(await page.$('[data-stock-sale-good]'),null);
        await page.click('[data-stock-sale-pass="1"]');
        await page.click('#stockSalePicker footer button');
        assert.equal(await page.$('#stockSaleGift'),null);
        assert(await page.$eval('#stockSaleSaveUnpaid',el=>el.hidden));
        await page.type('#stockSaleClientSearch','Тест');
        await page.locator('[data-stock-sale-client="0"]').click();
        await page.waitForFunction(()=>document.getElementById('stockSaleName').value);
        assert.equal(await page.$('#stockSalePhone'),null);
        await page.select('#stockSaleStaff','3');
        await page.click('#stockSaleSave');
        await page.locator('#stockSaleCheckout [data-method="card"]').click();
        const draft=await page.evaluate(()=>stockSaleDraft());
        assert.deepEqual(draft.lines,[]);
        assert.equal(draft.abonements[0].typeId,1);
        assert.deepEqual(draft.payments,[{method:'card',amount:200}]);
        await page.keyboard.press('Escape');
        await page.waitForSelector('#stockSaleModal:not([open])');
      }
      if (role === 'admin_cashier') {
        await page.locator('.jr-cell-free[data-time]').click();
        await page.waitForSelector('#jrClientSearch', { visible: true });
        await page.type('#jrClientSearch', 'test');
        await page.locator('[data-client-index]').click();
        assert.equal(await page.$eval('#jrName', el => el.value), 'Test');
        await page.evaluate(() => jrClose(true));
      }
      await page.locator('.jr-visit').click();
      await page.waitForSelector('#jrHistoryOpen');
      if (granted) {
        assert(await page.$('#jrCopyPhone'));
        assert(await page.$('#jrMove'));
        assert.equal(await page.$('#jrPaymentOpen'), null);
        assert.equal(await page.$('#jrTabChat'), null);
        await page.click('#jrPrescriptionsOpen');
        await page.waitForSelector('#jrPrescriptionNew');
        await page.evaluate(() => jrSectionClose(true));
        await page.click('[data-service-line]');
        assert.equal(await page.$eval('[data-field="discount"]', el => el.disabled), true);
        assert.equal(await page.$eval('[data-field="unitPrice"]', el => el.disabled), true);
        assert.equal(await page.$eval('[data-field="quantity"]', el => el.disabled), false);
        await page.$eval('[data-field="quantity"]', el => { el.value = '2'; el.dispatchEvent(new Event('change')); });
        await page.click('#jrSaveChanges');
        await page.waitForFunction(() => !document.getElementById('jrModal').open);
        await page.locator('.jr-visit').click();
        await page.waitForSelector('#jrHistoryOpen');
        assert.equal(await page.$eval('.jr-service-quantity', el => el.textContent), '×2');
      } else if (specialist) {
        await page.click('#jrPrescriptionsOpen');
        await page.waitForSelector('.jr-prescription-table');
        assert.equal(await page.$('#jrPrescriptionNew'), null);
        await page.evaluate(() => jrSectionClose(true));
        assert((await page.$eval('#jrModalBody', element => element.textContent)).includes('Только просмотр'));
        assert.equal(await page.$('#jrCopyPhone'), null);
        assert.equal(await page.$('#jrTabChat'), null);
        assert.equal(await page.$('#jrPaymentOpen'), null);
        assert.equal(await page.$('#jrMove'), null);
        assert.equal(await page.$('#jrSaveChanges'), null);
        assert(!(await page.content()).includes('70000000000'));
      } else if (limited) {
        assert.equal(await page.$('#jrMove'), null);
        assert.equal(await page.$eval('#jrMobileMove', el => el.disabled && el.hidden), true);
        assert((await page.$eval('.jr-client-phone', el => el.textContent)).includes('***********'));
        assert.equal(await page.$('#jrCopyPhone'), null);
        assert.equal(await page.$('#jrCardServiceSearch'), null);
        assert.equal(await page.$eval('#jrTabChat', el => el.disabled), true);
        await page.click('[data-service-line]');
        assert.equal(await page.$eval('[data-field="quantity"]', el => el.disabled), true);
        assert.equal(await page.$eval('[data-field="unitPrice"]', el => el.disabled), false);
        assert.equal(await page.$eval('[data-field="discount"]', el => el.disabled), true);
        assert.equal(await page.$eval('[data-field="total"]', el => el.disabled), true);
        assert(await page.$('#jrPrescriptionsOpen'));
        await page.click('#jrPrescriptionsOpen');
        await page.waitForSelector('.jr-prescription-table');
        assert.equal(await page.$('#jrPrescriptionNew'), null);
        assert.equal(await page.$('.hc-send-btn'), null);
        await page.evaluate(() => jrSectionClose(true));
      } else {
        assert(await page.$('#jrCopyPhone'));
        assert(await page.$('#jrTabChat'));
        assert(await page.$('#jrPaymentOpen'));
        if (role === 'admin_cashier') {
          assert(await page.$('#jrPrescriptionsOpen'));
          assert.equal(await page.$('#jrClientLink'), null);
          assert.equal(await page.$eval('#jrTabGoods', element => element.hidden), true);
        }
      }
      await page.click('#jrHistoryOpen');
      await page.waitForFunction(() => document.getElementById('jrHistory').textContent.includes('Изменение записи'));
      await (await page.$('#jrModal')).screenshot({ path: `/tmp/journal-role-${role}-detail.png` });
      await page.evaluate(() => jrClose(true));
      await page.evaluate(() => jrSetView('week'));
      await page.waitForSelector('.jr-week');
      await page.evaluate(() => jrMonthPicker('2030-04'));
      await page.waitForSelector('.jr-month-day');
      await page.evaluate(() => { jrEl('jrMonth').hidden = true; jrSetView('day'); });
      await page.setViewport({ width: 390, height: 844 });
      // Finish a fresh day load; its request supersedes the pending view load
      // so that it cannot replace the visit node during the mobile click.
      await page.evaluate(async () => { await loadJournal(); });
      // jrSetView starts an asynchronous day reload; wait for its actual grid.
      await page.waitForFunction(() => journal.view === 'day' && journal.data && !!document.querySelector('.jr-calendar:not(.jr-week) .jr-visit'));
      await page.locator('.jr-calendar:not(.jr-week) .jr-visit').click();
      await page.waitForSelector('#jrHistoryOpen');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile viewport must not overflow');
      await (await page.$('#jrModal')).screenshot({ path: `/tmp/journal-role-${role}-mobile.png` });
      if (specialist) {
        if (granted) {
          await page.locator('#jrMove').click();
          await page.waitForSelector('#jrFormDate');
          await page.waitForFunction(() => !document.getElementById('jrSlotInfo').textContent.includes('Проверяем'));
          assert.equal(await page.$('#jrPaymentOpen'), null);
          assert.equal(await page.$('#jrClientSearch'), null);
          assert.equal(await page.$('#jrCancel'), null);
        }
        const before = requests.length;
        await page.evaluate(async () => { await jrSave({}); jrForm(); jrScheduleAddOpen(); });
        assert.equal(requests.length, before, 'Specialist mutation entry points must not issue requests');
        const journalRequests = requests.filter(request => request.path.startsWith('/api/journal/'));
        assert(!journalRequests.some(request => request.path === '/api/journal/day-summary'));
        assert(journalRequests.every(request => granted && request.method === 'GET' && request.path === '/api/journal/slots' || granted && request.method === 'POST' && request.path === '/api/journal/sessions' || request.method === 'GET' && /^\/api\/journal\/(?:day|day-summary|week|month|records\/101(?:\/history)?)$/.test(request.path)));
        assert(!requests.some(request => /^\/api\/(?:clients|stock|chat)/.test(request.path)));
      }
      if (role === 'admin_cashier') assert(!requests.some(request => /^\/api\/(?:clients|stock)/.test(request.path) && !['/api/stock/sales/abonement-options','/api/stock/sales/abonement-clients','/api/stock/sales/abonement-clients/7'].includes(request.path)));
      assert(requests.every(request => request.method === 'GET' || (request.method === 'POST' && (
        (['owner','admin_cashier'].includes(role) && request.path === '/api/abonements/codes/suggest') ||
        (granted && request.path === '/api/journal/sessions')
      ))), 'Only code previews and the synthetic service edit may be submitted');
      revoked = true;
      await page.evaluate(() => loadJournal({silent:true}));
      assert.equal(await page.$('.jr-visit'), null);
      assert.equal(await page.$eval('#jrModal', el => el.open), false);
      assert.equal(await page.$eval('#jrSummaryBtn', el => el.hidden), true);
      assert.equal(await page.$eval('#jrState', el => el.textContent), 'Доступ отозван');
      assert.deepEqual(errors, [], 'No uncaught browser errors');
      await page.close();
      console.log(`PASS ${scenario}: actual-index navigation, day/week/month, detail/history, phone and edit controls, mobile; all API responses synthetic.`);
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
