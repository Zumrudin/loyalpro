'use strict';
// Synthetic browser acceptance: actual app assets, isolated loopback HTTP, no DB/external calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
async function main() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname.startsWith('/api/')) { res.writeHead(500); return res.end('Unstubbed API'); }
    const file = path.resolve(frontend, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(frontend + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (error, body) => {
      if (error) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  const errors = [], reads = [], writes = [], exports = [];
  const downloadDir = fs.mkdtempSync('/tmp/finance-download-');
  let rejectPayment = false, paymentDelay = 0, rejectList = false, role = 'owner', employeeAccess = null;
  const dayTotals = {total:1050, cash:700, cashless:300, otherAmount:50, goodsAmount:100,
    loyaltyAmount:250, abonementRefunds:200, completedAmount:500, bookedAmount:750};
  const articles = [{ id: 'materials', title: 'Закупка материалов', direction: 'expense' }];
  const accounts = [{ id:1,title:'Тестовая касса',method:'cash' },{ id:-2,title:'Синтетический счёт',method:'card' }];
  try {
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    const cdp = await page.createCDPSession();
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    await page.setViewport({ width: 1637, height: 1000 });
    await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-local-only'));
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const url = new URL(request.url());
      if (url.origin !== origin) return request.abort();
      if (!url.pathname.startsWith('/api/')) return request.continue();
      const send = (data, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (request.method() !== 'GET') writes.push({ path: url.pathname, body: JSON.parse(request.postData() || '{}') });
      if (url.pathname === '/api/auth/me') return send({ id: 1, name: 'Тестовый сотрудник', role, salon_id:1 });
      if (url.pathname === '/api/journal/day') return send({date:url.searchParams.get('date'), staff:[], records:[], unsent:0});
      if (url.pathname === '/api/journal/day-summary') return send({date:url.searchParams.get('date'),...dayTotals});
      if (url.pathname === '/api/finance/reports/journal-details') {
        reads.push(url.search);
        const key = url.searchParams.get('summaryKey');
        const contribution = dayTotals[key];
        return send({total:1, contributionTotal:contribution, rows:[{time:'10:00',
          source:key === 'loyaltyAmount' ? 'pass' : 'visit',attendance:1,contribution}]});
      }
      if (url.pathname === '/api/finance/access') return send(employeeAccess || { granted:false,actions:[] });
      if (url.pathname === '/api/finance/references') return send({ articles, accounts });
      if (url.pathname === '/api/finance/accounts') return send({ accounts });
      if (url.pathname === '/api/finance/cashboxes') return send({ accounts: [
        { ...accounts[0], active:true, balance:'210.40' },
        { id:-2,title:'Синтетический счёт',method:'card',active:true,balance:null },
      ] });
      if (url.pathname === '/api/finance/cashboxes/1/activity') return send({ recent:[],days:[],articles:[] });
      if (url.pathname === '/api/finance/transfers') return send({ id:1 });
      if (['/api/finance/operations/71','/api/finance/operations/72'].includes(url.pathname)) {
        const id = Number(url.pathname.split('/').pop());
        return send({ id, documentNumber:'OP-'+id, occurredAt:'2021-11-03T08:23:00Z',
          articleId:'materials',accountId:1,recipientType:'counterparty',recipientId:1,recipientName:'Тестовый получатель',
          amount:-45.20,method:'cash',status:'confirmed',origin:'yclients',revision:2,editable:id===71,cancellable:id===71 });
      }
      if (url.pathname === '/api/finance/operations/1') return send({
        id:1,documentNumber:'LP-1',date:'2026-11-27',occurredAt:'2026-11-27T08:00:00Z',
        articleId:'materials',accountId:1,recipientType:'counterparty',recipientId:1,recipientName:'Тестовый получатель',
        comment:'Синтетическое примечание',accountTitle:accounts[0].title,amount:-10,
        method:'cash',status:'confirmed',origin:'staff',revision:0,editable:true,cancellable:true,
      });
      if (url.pathname === '/api/finance/operations/1/cancel') return send({ id:1,revision:1 });
      if (url.pathname === '/api/finance/payment-defaults') return send({ settings:{} });
      if (url.pathname === '/api/finance/operations/2') return send({
        id:2,documentNumber:'TR-1',date:'2026-11-27',occurredAt:'2026-11-27T08:00:00Z',
        accountId:1,accountTitle:accounts[0].title,amount:-10,method:'cash',status:'confirmed',origin:'staff',
        revision:0,transferId:1,editable:true,cancellable:true,
        legs:[{ id:2,accountId:1,accountTitle:accounts[0].title,amount:-10 },{ id:3,accountId:-2,accountTitle:'Синтетический счёт',amount:10 }],
      });


      if (url.pathname === '/api/finance/bonus-discrepancies') return send({ enabled: true, rows: [] });
      if (url.pathname === '/api/finance/filter-options') {
        const searching = !!url.searchParams.get('q');
        return send({ staff: [{ id: searching ? 501 : 1, name: searching ? 'Тестовый сотрудник 501' : 'Тестовый сотрудник 1' }],
          goods: [], services: [], counterparties: [{ id: 1, name: 'Тестовый контрагент' }], truncated: { staff: !searching }, limit: 500 });
      }
      if (url.pathname === '/api/finance/recipients') return send({ rows: [{ id: 1, name: 'Тестовый получатель' }] });
      if (url.pathname === '/api/finance/operations/export.csv') {
        exports.push(url.search);
        return request.respond({ status: 200, contentType: 'text/csv; charset=utf-8', body: '\ufeffДата;Документ;Сумма\r\n2026-11-27;LP-1;10\r\n' });
      }
      if (url.pathname === '/api/finance/operations' && request.method() === 'POST') {
        if (paymentDelay) await new Promise(resolve => setTimeout(resolve, paymentDelay));
        return rejectPayment ? send({ error: 'Синтетическая ошибка сохранения' }, 503) : send({ id: 1, operationId: 1, documentNumber: 'LP-1' });
      }
      if (url.pathname === '/api/finance/operations') {
        reads.push(url.search);
        if (url.searchParams.has('summaryKey')) {
          const key = url.searchParams.get('summaryKey');
          const contribution = dayTotals[key];
          if (url.searchParams.get('from') === '2026-12-31') await new Promise(resolve=>setTimeout(resolve,300));
          return send({total:1, contributionTotal:contribution,
            rows:[{id:1,date:url.searchParams.get('from'),kind:'visit_payment',method:'cash',amount:contribution,contribution,status:'confirmed'}]});
        }
        if (rejectList) return send({ error: 'Синтетическая ошибка загрузки' }, 503);
        const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 25);
        return send({ total: 26, summary: { income: 260, expense: 0 }, rows: Array.from({ length: Math.min(limit, 26 - offset) }, (_, i) => ({
          id: offset + i + 1, documentNumber: 'LP-' + (offset + i + 1), date: '2026-11-27', occurredAt: '2026-11-27T08:00:00Z',
          kind: 'visit_payment', method: 'cash', amount: 10, status: 'confirmed', origin: 'staff', recipientName: 'Тестовый получатель',
          articleTitle: 'Оказание услуг', accountTitle: 'Тестовая касса', comment: 'Синтетический комментарий', userName: 'Тестовый автор',
          items: [{ type: 'service', id: 1, title: 'Тестовая услуга' }], balance: null, balanceComplete: false,
          ...(i===20 ? {kind:'abonement_sale',originalAmount:54000,passRefund:37500,amount:16500} : {}),
          ...(i===21 ? {kind:'abonement_sale',originalAmount:100,passRefund:100,amount:0} : {}),
          ...(i===22 ? {kind:'payment_reversal',originalAmount:-37500,passRefund:37500,amount:0} : {}),
        })) });
      }
      return send({});
    });
    if (process.argv.includes('--day-summary')) {
      const date = '2027-01-01';
      for (const width of [1440,390]) {
        await page.setViewport({width,height:900});
        await page.goto(origin + '/#journal', {waitUntil:'networkidle0'});
        await page.evaluate(async date => { jrEl('jrDate').value = date; await loadJournal(); }, date);
        for (const key of ['cash','total','cashless','otherAmount','goodsAmount','abonementRefunds','bookedAmount','completedAmount','loyaltyAmount','footer']) {
          const metric = key === 'footer' ? 'total' : key;
          const link = (key === 'footer' ? '.jr-summary-total' : '#jrSummaryPopup') + ' a[href="#finance/operations/day/'+date+'/'+metric+'"]';
          await page.waitForSelector(link);
          if (width === 390) { await page.click('#jrStatusBtn'); await page.click('[data-jr-tool=jrSummaryBtn]'); }
          else await page.click('#jrSummaryBtn');
          await page.waitForSelector(link,{visible:true});
          const count = reads.length;
          if (key === 'cash') { await page.focus(link); await page.keyboard.press('Enter'); }
          else if (key === 'total') await page.click('.jr-summary-link b');
          else await page.click(link);
          const report = ['bookedAmount','completedAmount','loyaltyAmount'].includes(key);
          await page.waitForSelector(report ? '.fin-day-rows' : '#finBody .fin-row',{visible:true,timeout:4000});
          const text = await page.$eval(report ? '#finWorkspacePanel [role=status]' : '#finFound',el=>el.textContent.replace(/\s/g,''));
          assert.ok(text.endsWith(dayTotals[metric]+'₽'),metric);
          assert.equal(reads.length,count+1);
          const q = new URLSearchParams(reads.at(-1));
          assert.equal(q.get('summaryKey'),metric);
          assert.equal(q.get(report ? 'date' : 'from'),date);
          if (!report) assert.equal(q.get('to'),date);
          await page.goBack();
          await page.waitForSelector(width === 390 ? '#jrStatusBtn' : '#jrSummaryBtn',{visible:true});
          assert.equal(await page.$eval('#jrDate',el=>el.value),date);
        }
      }
      await page.goto(origin + '/#finance/operations/day/2027-01-01/cash');
      await page.reload({waitUntil:'networkidle0'});
      await page.waitForSelector('#finDayFilter a',{visible:true});
      await page.click('#finDayFilter a');
      await page.waitForSelector('#finApply',{visible:true});
      await page.waitForFunction(()=>finState.total===26);
      assert.equal(new URLSearchParams(reads.at(-1)).has('summaryKey'),false);
      await page.evaluate(()=>location.hash='finance/operations/day/2026-12-31/cash');
      await page.waitForFunction(()=>finState.from==='2026-12-31');
      await page.evaluate(()=>location.hash='finance/operations/day/2027-01-01/cashless');
      await page.waitForFunction(()=>document.querySelector('#finFound').textContent.includes('300'));
      await new Promise(resolve=>setTimeout(resolve,400));
      assert.ok(await page.$eval('#finFound',el=>el.textContent.includes('300')));
      const count = reads.length;
      await page.evaluate(()=>location.hash='finance/operations/day/2027-02-31/cash');
      await page.waitForFunction(()=>document.querySelector('#finWorkspacePanel').textContent.includes('Некорректная'));
      assert.equal(reads.length,count);
      role = 'admin_cashier';
      employeeAccess = {granted:true,actions:['view']};
      await page.reload({waitUntil:'networkidle0'});
      await page.evaluate(()=>location.hash='finance/operations/day/2027-01-01/bookedAmount');
      await page.waitForFunction(()=>document.querySelector('#finWorkspacePanel').textContent.includes('Нет доступа'));
      assert.equal(reads.length,count);
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log('PASS day summary links, keyboard, history, reload, reset and invalid dates, 390/1440');
      return;
    }
    await page.goto(origin + '/#finance', { waitUntil: 'networkidle0' });
    await page.waitForSelector('#finBody .fin-row');
    assert.equal(await page.$$eval('#finBody tr', rows => rows.length), 25);
    const sums=await page.$$eval('#finBody .fin-amt[data-label="Сумма"]',els=>els.map(el=>el.textContent.replace(/\s/g,'')));
    assert.match(sums[20],/16500₽ЧастичныйвозвратОплачено54000₽Возвращено37500₽/);
    assert.match(sums[21],/^0₽Полныйвозврат/);
    assert.match(sums[22],/^Возврат37500₽Справочно/);
    assert.equal(await page.$$eval('.fin-table thead th', rows => rows.length), 11);
    assert.equal(await page.$eval('#finStatus', el => el.value), 'active');
    const lastMonth = await page.evaluate(() => finPresetRange('recent-month'));
    assert.equal(await page.$eval('#finFrom',el=>el.value),lastMonth.from);
    await page.$eval('#finFrom',el=>{el.value='';});
    await page.$eval('#finTo',el=>{el.value='';});
    await page.click('#finApply');
    await page.waitForFunction(value=>document.getElementById('finFrom').value === value,{},lastMonth.from);
    await page.type('#finQ','Тест');
    await page.waitForSelector('#finClientChoices button',{ visible:true });
    await page.click('#finClientChoices button');
    await page.click('#finApply');
    await page.waitForFunction(()=>finState.clientId==='1');
    assert.equal(new URLSearchParams(reads.at(-1)).get('clientId'),'1');
    assert.equal(new URLSearchParams(reads.at(-1)).get('clientSearch'),null);
    await page.waitForSelector('[data-fin-clear-client]', {visible:true});
    await page.click('[data-fin-clear-client]');

    await page.waitForNetworkIdle({idleTime:150});
    const beforeApply = reads.length;
    await page.type('#finDocument', 'LP-1');
    assert.equal(reads.length, beforeApply, 'Editing filters must not fetch operations');
    await page.click('#finApply');
    await page.waitForFunction(() => finState.documentNumber === 'LP-1');
    assert(new URLSearchParams(reads.at(-1)).get('documentNumber') === 'LP-1');
    await page.waitForNetworkIdle({idleTime:150});
    await page.click('[data-fin-off="25"]');
    await page.waitForFunction(() => document.querySelector('#finBody').textContent.includes('LP-26'));
    await page.select('#finPageSize', '50'); await page.click('#finApply');
    await page.waitForFunction(() => document.querySelectorAll('#finBody tr').length === 26);
    assert.equal(new URLSearchParams(reads.at(-1)).get('offset'), '0');
    await page.type('#finDocument', '-draft');
    await page.click('#finExport');
    for (let i = 0; i < 50 && !fs.readdirSync(downloadDir).some(name => name.endsWith('.csv')); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(exports.length, 1);
    assert.equal(new URLSearchParams(exports[0]).get('documentNumber'), 'LP-1', 'CSV must use applied filters, not draft');
    assert.equal(new URLSearchParams(exports[0]).get('cancellation'), 'active');
    const downloaded = fs.readdirSync(downloadDir).find(name => name.endsWith('.csv'));
    assert(downloaded, 'CSV download must finish');
    assert(fs.readFileSync(path.join(downloadDir, downloaded), 'utf8').includes('LP-1'));
    await page.$eval('#finDocument', el => { el.value = 'LP-1'; });
    await page.click('.fin-more summary');
    await page.type('#finReferenceSearch', '501');
    await page.waitForSelector('#finEmployee option[value="501"]');
    await page.select('#finEmployee', '501');
    await page.$eval('#finReferenceSearch', el => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => document.querySelector('#finReferenceNote').textContent.includes('500'));
    assert.equal(await page.$eval('#finEmployee', el => el.value), '501', 'Search refresh preserves selected option beyond initial page');
    for (const width of [1637, 390]) {
      await page.setViewport({ width, height: 1000 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => {
          if (theme === 'dark') { document.documentElement.removeAttribute('data-skin'); document.documentElement.setAttribute('data-theme', 'dark'); }
          else { document.documentElement.setAttribute('data-skin', 'ivory'); document.documentElement.removeAttribute('data-theme'); }
          window.scrollTo(0, 0); document.querySelector('.content').scrollTop = 0;
        }, theme);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}/${theme} list horizontal overflow`);
        await page.screenshot({ path: `/tmp/finance-list-${width}-${theme}.png`, fullPage: false });
      }
    }
    await page.setViewport({ width: 1637, height: 1000 });
    await page.click('#finNewPayment');
    await page.waitForFunction(() => !document.querySelector('#finPaymentFields').disabled);
    assert.equal(await page.$eval('#finBody', el => !!el.closest('.card').hidden), true);
    await page.select('#finPaymentArticle', 'materials'); await page.select('#finPaymentAccount', '1');
    await page.type('#finPaymentRecipient', 'Тест');
    await page.waitForSelector('#finPaymentResults button'); await page.click('#finPaymentResults button');
    assert.equal(await page.$eval('#finPaymentNewCounterparty', el => getComputedStyle(el).display), 'none', 'Hidden counterparty creation must not remain visible through .btn styles');
    assert(await page.$eval('input[name="finPaymentRecipientType"]', el => el.getBoundingClientRect().width < 30), 'Radio input must not inherit full width');
    await page.type('#finPaymentAmount', '125,50');
    await page.type('#finPaymentComment', 'Синтетический платёж');
    for (const width of [1637, 390]) {
      await page.setViewport({ width, height: 1000 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => {
          if (theme === 'dark') { document.documentElement.removeAttribute('data-skin'); document.documentElement.setAttribute('data-theme', 'dark'); }
          else { document.documentElement.setAttribute('data-skin', 'ivory'); document.documentElement.removeAttribute('data-theme'); }
          window.scrollTo(0, 0); document.querySelector('.content').scrollTop = 0;
        }, theme);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}/${theme} form horizontal overflow`);
        if (width === 390) {
          assert(await page.$eval('#finPaymentDate', el => el.getBoundingClientRect().width > 250), 'Mobile date must have room for the full year');
          assert(await page.evaluate(() => document.querySelector('#finPaymentHour').getBoundingClientRect().top >= document.querySelector('#finPaymentDate').getBoundingClientRect().bottom), 'Hours and minutes follow the date on mobile');
        }
        await page.screenshot({ path: `/tmp/finance-payment-${width}-${theme}.png`, fullPage: true });
      }
    }
    rejectPayment = true; paymentDelay = 150;
    await page.evaluate(() => { document.querySelector('#finPaymentForm').requestSubmit(); document.querySelector('#finPaymentForm').requestSubmit(); });
    await page.waitForFunction(() => document.querySelector('#finPaymentError').textContent.includes('не подтверждён'));
    assert.equal(writes.filter(w => w.path === '/api/finance/operations').length, 1, 'Double submit must produce one request');
    assert.equal(await page.$eval('#finPaymentAmount', el => el.value), '125,50', 'Failed save preserves draft');
    assert.equal(await page.$eval('#finPaymentFields', el => el.disabled), true, 'Unknown result freezes original document for retry');
    rejectPayment = false;
    await page.click('#finPaymentSave');
    await page.waitForFunction(() => !document.querySelector('#finPaymentView'));
    const payments = writes.filter(w => w.path === '/api/finance/operations');
    assert.equal(payments.length, 2); assert.deepEqual(payments[0].body, payments[1].body, 'Retry must send exact document/key');
    assert.equal(payments[0].body.amount, '125.50');
    assert.equal(await page.$eval('#finBody', el => !!el.closest('.card').hidden), false);
    await page.click('#finNewPayment'); await page.waitForSelector('#finPaymentCancel'); await page.click('#finPaymentCancel');
    await page.waitForFunction(() => !document.querySelector('#finPaymentView'));
    rejectList = true; await page.click('#finApply');
    await page.waitForFunction(() => document.querySelector('#finBody').textContent.includes('Синтетическая ошибка загрузки'));
    rejectList = false; await page.click('#finApply'); await page.waitForSelector('#finBody .fin-row');
    await page.evaluate(() => finOperationOpen(72));
    await page.waitForSelector('dialog[open] dl');
    assert.equal(await page.$('dialog[open] [data-op="edit"]'), null);
    await page.evaluate(() => document.querySelector('dialog[open]').close());
    await page.evaluate(() => finOperationOpen(71));
    await page.click('dialog[open] [data-op="edit"]');
    await page.waitForFunction(() => document.getElementById('finPaymentAmount')?.value === '45.20');
    assert.equal(await page.$eval('#finPaymentDate', el => el.value), '2021-11-03');
    await page.$eval('#finPaymentAmount', el => { el.value = '46.15'; });
    await page.click('#finPaymentSave');
    await page.waitForFunction(() => !document.querySelector('#finPaymentView'));
    const correction = writes.find(w => w.path === '/api/finance/operations/71');
    assert.equal(correction.body.revision,2);
    assert.equal(correction.body.amount,'46.15');
    await page.waitForNetworkIdle({idleTime:150});
    await page.click('[data-fin-op="1"]');
    await page.waitForSelector('dialog [data-op="edit"]');
    await page.click('dialog [data-op="edit"]');
    await page.waitForFunction(() => document.getElementById('finPaymentAmount')?.value === '10.00');
    await page.click('#finPaymentSave');
    await page.waitForFunction(() => !document.querySelector('#finPaymentView'));
    assert.equal(writes.find(w => w.path === '/api/finance/operations/1').body.revision,0);
    await page.waitForNetworkIdle({idleTime:150});
    await page.$eval('[data-fin-op="1"]',el=>el.click());
    await page.waitForSelector('dialog [data-op="cancel"]');
    await page.click('dialog [data-op="cancel"]');
    await page.waitForFunction(() => !document.querySelector('dialog.fin-cashboxes-dialog[open]'));
    assert.equal(writes.find(w => w.path === '/api/finance/operations/1/cancel').body.revision,0);
    await page.setViewport({ width: 1637, height: 1000 });
    await page.evaluate(() => document.documentElement.setAttribute('data-skin','ivory'));
    assert.equal(await page.$$eval('#mainNav [data-finance-tab]', items => items.length), 10);
    await page.click('#mainNav [data-finance-tab="cashboxes"]');
    await page.waitForSelector('[data-box-action="activity"][data-box-id="1"]');
    assert.match(await page.$eval('#finWorkspacePanel',el=>el.textContent),/210,4/);
    await page.click('[data-box-action="activity"][data-box-id="1"]');
    await page.waitForSelector('.fin-cashboxes-chart');
    await page.click('.fin-cashboxes-dialog header button');
    await page.click('[data-box-action="transfer"]');
    await page.waitForSelector('.fin-cashboxes-form');
    await page.select('dialog [name="from"]','1');
    await page.select('dialog [name="to"]','-2');
    await page.type('dialog [name="amount"]','10.00');
    await page.click('dialog.fin-cashboxes-dialog[open] button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('dialog.fin-cashboxes-dialog[open]'));
    const transfer = writes.find(w => w.path === '/api/finance/transfers');
    assert.equal(transfer.body.to,'-2');
    assert.equal(transfer.body.amount,'10.00');
    await page.waitForSelector('[data-box-action="defaults"]');
    await page.click('[data-box-action="defaults"]');
    await page.waitForSelector('dialog.fin-cashboxes-dialog[open] [name="sale_card_enabled"]');
    await page.click('dialog.fin-cashboxes-dialog[open] [name="sale_card_enabled"]');
    await page.click('dialog.fin-cashboxes-dialog[open] button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('dialog.fin-cashboxes-dialog[open]'));
    assert.equal(writes.find(w=>w.path==='/api/finance/payment-defaults').body.sale.card.enabled,false);
    await page.click('#mainNav [data-finance-tab="operations"]');
    await page.waitForSelector('[data-fin-op="2"]',{ visible:true });
    await page.click('[data-fin-op="2"]');
    await page.waitForSelector('dialog.fin-cashboxes-dialog[open] [data-op="edit"]');
    await page.click('dialog.fin-cashboxes-dialog[open] [data-op="edit"]');
    await page.waitForSelector('dialog.fin-cashboxes-dialog[open] [name="from"]');
    assert.equal(await page.$eval('dialog.fin-cashboxes-dialog[open] [name="from"]',el=>el.value),'1');
    await page.select('dialog.fin-cashboxes-dialog[open] [name="from"]','-2');
    await page.select('dialog.fin-cashboxes-dialog[open] [name="to"]','1');
    await page.click('dialog.fin-cashboxes-dialog[open] button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('dialog.fin-cashboxes-dialog[open]'));
    assert.equal(writes.find(w=>w.path==='/api/finance/operations/2').body.from,'-2');

    role = 'admin_cashier';
    employeeAccess = { granted:true,actions:['view','accounts'],restricted:true,accountRestricted:true,cashboxesWrite:true };
    await page.reload({ waitUntil:'networkidle0' });
    await page.waitForSelector('#finBody .fin-row');
    assert.equal(await page.$eval('#finNewPayment',el=>getComputedStyle(el).display),'none');
    assert.equal(await page.$eval('#finExport',el=>getComputedStyle(el).display),'none');
    await page.click('#mainNav [data-finance-tab="cashboxes"]');
    await page.waitForSelector('[data-box-action="activity"]');
    assert.equal(await page.$('[data-box-action="new"]'),null);
    employeeAccess = { granted:false,actions:[] };
    await page.reload({ waitUntil:'networkidle0' });
    assert.equal(await page.$eval('#mainNav .tn[data-p="finance"]',el=>el.style.display),'none');
    assert.notEqual(await page.evaluate(()=>location.hash),'#finance');
    assert.deepEqual(errors, []);
    console.log('PASS finance synthetic browser: filters, CSV download/applied filters, reference search >500, paging, desktop/mobile light/dark, payment, double submit, retry, cancel, list error recovery, operation edit/cancel, cashbox activity, transfer creation/editing, payment defaults and employee grants. Screenshots: /tmp/finance-{list,payment}-{1637,390}-{light,dark}.png');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
