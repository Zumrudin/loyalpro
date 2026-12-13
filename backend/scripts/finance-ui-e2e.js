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
  let rejectPayment = false, paymentDelay = 0, rejectList = false;
  const articles = [{ id: 'materials', title: 'Закупка материалов', direction: 'expense' }];
  const accounts = [{ id: 1, title: 'Тестовая касса', method: 'cash' }];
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
      if (url.pathname === '/api/auth/me') return send({ id: 1, name: 'Тестовый администратор', role: 'admin', salon_id: 1 });
      if (url.pathname === '/api/finance/references') return send({ articles, accounts });
      if (url.pathname === '/api/finance/accounts') return send({ accounts });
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
        if (rejectList) return send({ error: 'Синтетическая ошибка загрузки' }, 503);
        const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 25);
        return send({ total: 26, summary: { income: 260, expense: 0 }, rows: Array.from({ length: Math.min(limit, 26 - offset) }, (_, i) => ({
          id: offset + i + 1, documentNumber: 'LP-' + (offset + i + 1), date: '2026-11-27', occurredAt: '2026-11-27T08:00:00Z',
          kind: 'visit_payment', method: 'cash', amount: 10, status: 'confirmed', origin: 'staff', recipientName: 'Тестовый получатель',
          articleTitle: 'Оказание услуг', accountTitle: 'Тестовая касса', comment: 'Синтетический комментарий', userName: 'Тестовый автор',
          items: [{ type: 'service', id: 1, title: 'Тестовая услуга' }], balance: null, balanceComplete: false,
        })) });
      }
      return send({});
    });
    await page.goto(origin + '/#finance', { waitUntil: 'networkidle0' });
    await page.waitForSelector('#finBody .fin-row');
    assert.equal(await page.$$eval('#finBody tr', rows => rows.length), 25);
    assert.equal(await page.$$eval('.fin-table thead th', rows => rows.length), 11);
    assert.equal(await page.$eval('#finStatus', el => el.value), 'active');
    const beforeApply = reads.length;
    await page.type('#finDocument', 'LP-1');
    assert.equal(reads.length, beforeApply, 'Editing filters must not fetch operations');
    await page.click('#finApply');
    await page.waitForFunction(() => finState.documentNumber === 'LP-1');
    assert(new URLSearchParams(reads.at(-1)).get('documentNumber') === 'LP-1');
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
    assert.deepEqual(errors, []);
    console.log('PASS finance synthetic browser: filters, CSV download/applied filters, reference search >500, paging, desktop/mobile light/dark, payment, double submit, retry, cancel, list error recovery. Screenshots: /tmp/finance-{list,payment}-{1637,390}-{light,dark}.png');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
