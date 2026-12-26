'use strict';
// Browser acceptance against the real stock router and isolated PostgreSQL TEMP tables.
const fs = require('fs'),
  path = require('path'),
  assert = require('assert/strict'),
  puppeteer = require('puppeteer');
const { withEnvironment } = require('./stock-e2e');
const { pool } = require('../db');
const root = path.join(__dirname, '../../frontend');
async function checkConsumables(page, request, q) {
  await q(`UPDATE yclients_goods_catalog SET category_path=$1 WHERE salon_id=1 AND id=1`,
    [JSON.stringify([{ id: 8, title: 'Materials' }, { id: 9, title: 'Creams' }])]);
  await q(`INSERT INTO yclients_goods_catalog(salon_id,yclients_good_id,title,source,article,category_path)
    VALUES(1,901,'Synthetic gauze','loyalpro','GAUZE-1',$1)`,
    [JSON.stringify([{ id: 8, title: 'Materials' }, { id: 10, title: 'Dressings' }])]);
  await page.setViewport({ width: 1280, height: 850 });
  await page.evaluate(() => {
    journal.modalRequest = 1;
    const record = { id: 90, staffId: 30, date: '2030-01-15', time: '10:00', duration: 60,
      attendance: 0, services: [{ id: 20, title: 'Synthetic service', quantity: 2, cost: 20 }] };
    const modal = document.getElementById('jrModal');
    modal.className = 'jr-dialog jr-dialog-card';
    document.getElementById('jrModalBody').innerHTML = jrAppointmentCard(record);
    document.getElementById('jrCommentEdit').value = 'synthetic draft';
    jrStockBind(record);
    modal.showModal();
  });
  const path = '/records/90/consumables';
  await request('PUT', path, {}, { noAuth: true, status: 401 });
  await request('PUT', path, {}, { role: 'specialist', status: 403 });
  const button = '[data-save-consumables]';
  const qty = '.jr-consumables input[data-stock-good]';
  const open = async () => {
    await page.click('#jrConsumablesOpen');
    await page.waitForSelector(qty, { visible: true });
  };
  const submit = async () => {
    const saved = page.waitForResponse(r => r.url().endsWith('/records/90/consumables') &&
      r.request().method() === 'PUT');
    await page.click(button);
    assert.equal((await saved).status(), 200);
    await page.waitForFunction(() => document.querySelector('[data-stock-status]')?.textContent.includes('сохранено'));
  };
  await open();
  assert.match(await page.$eval('.jr-consumables', el => el.textContent), /Добавлено:\s*2/);
  assert.match(await page.$eval('.jr-consumables', el => el.textContent), /Synthetic card/);
  assert.equal(await page.$eval('[data-reload-consumables]', el => el.getClientRects().length), 0);
  assert.equal(await page.$eval(qty, el => Number(el.value)), 2);
  await page.screenshot({path: '/tmp/stock-consumables-desktop.png'});
  await submit();
  assert.equal((await request('GET', path)).summary.actual, 8);
  await page.evaluate(() => jrSectionClose(true));
  await open();
  await page.click('[data-remove-stock-good="1"]');
  assert.equal(await page.$(qty), null);
  await page.click('[data-add-stock-good]');
  await page.$eval('[data-stock-search]', el => {
    el.value = [...document.querySelectorAll('#jrConsumableGoods option')].find(o => o.value.includes('cream')).value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await page.$eval(qty, el => Number(el.value)), 1);
  await page.click('[data-remove-stock-good="1"]');
  await page.click('[data-stock-picker]');
  const picker = '.jr-material-picker[open]';
  assert.equal(await page.$$eval(picker + ' details[open]', els => els.length), 0);
  for (const title of ['Materials', 'Creams']) {
    const summary = await page.evaluateHandle((selector, text) => [...document.querySelectorAll(selector)].find(el => el.textContent === text), picker + ' summary', title);
    await summary.asElement().click();
    await summary.dispose();
  }
  await page.click(picker + ' input[value="1"]');
  await page.type(picker + ' input[type=search]', 'GAUZE-1');
  await page.click(picker + ' label:not([hidden]) input[type=checkbox]');
  await page.click(picker + ' [data-picker-add]');
  assert.equal(await page.$$eval(qty, els => els.length), 2);
  await page.click('[data-stock-picker]');
  assert.equal(await page.$$eval(picker + ' details[open]', els => els.length), 0);
  assert.equal(await page.$$eval(picker + ' input:disabled:checked', els => els.length), 2);
  await page.keyboard.press('Escape');
  await page.waitForSelector(picker, {hidden: true});
  await page.click('[data-remove-stock-good]:not([data-remove-stock-good="1"])');
  await page.$eval(qty, el => {
    el.value = '1.5';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await submit();
  assert.equal((await request('GET', '/records/90/consumables')).summary.actual, 6);
  await page.evaluate(() => jrSectionClose(true));
  await open();
  assert.equal(await page.$eval(qty, el => Number(el.value)), 1.5);
  await submit();
  const ledger = await request('GET', '/operations?kind=consumable&service=20');
  assert.deepEqual(ledger.operations.map(row => [Number(row.record_id), Number(row.qty_base)]),
    [[90, 1], [90, -4]]);
  assert.deepEqual(ledger.operations.map(row => Number(row.cost_basis)), [-2, 8]);
  const balances = ledger.operations.map(row => Number(row.balance_after));
  assert.equal(balances[0] - balances[1], 1);
  await page.evaluate(() => jrSectionClose(true));
  await q("UPDATE records SET raw_payload = jsonb_set(raw_payload, '{services,0,amount}', '3'::jsonb) WHERE salon_id=1 AND yclients_record_id=90");
  await open();
  assert.match(await page.$eval('.jr-consumables', el => el.textContent), /Добавлено:\s*3/);
  assert.equal(await page.$eval(qty, el => Number(el.value)), 1.5);
  await submit();
  assert.equal((await request('GET', path)).summary.actual, 9);
  await page.setViewport({ width: 390, height: 844 });
  assert(await page.$eval('.jr-consumables', el => el.scrollWidth <= el.clientWidth + 1));
  await page.click('[data-stock-picker]');
  assert(await page.$eval(picker, el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1));
  await page.click(picker + ' [data-picker-close]');
  await page.evaluate(() => jrSectionClose(true));
  assert.equal(await page.$eval('#jrCommentEdit', el => el.value), 'synthetic draft');
  await page.evaluate(() => document.getElementById('jrModal').close());
}
async function receiptBrowserCheck({ page, request, q }) {
  const preview = '/tmp/stock-receipt-preview';
  fs.mkdirSync(preview, { recursive: true });
  const field = (row, name) => `#stockReceiptLines [data-receipt-line="${row}"] [data-field="${name}"]`;
  const set = (selector, value) => page.$eval(selector, (el, v) => {
    el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  const capture = async stage => {
    for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
      await page.setViewport({ width, height: 1100 });
      await page.evaluate(t => {
        document.documentElement.dataset.theme = t;
        document.documentElement.dataset.skin = t === 'light' ? 'ivory' : '';
        document.getElementById('stockDocModal').scrollTop = 0;
      }, theme);
      assert.equal(await page.$eval('#stockDocBody', el => el.scrollWidth <= el.clientWidth + 1), true, `${stage} body overflow ${theme}/${width}`);
      assert.equal(await page.$eval('#stockReceiptLines', el => el.scrollWidth <= el.clientWidth + 1), true, `${stage} lines overflow ${theme}/${width}`);
      for (const selector of ['[data-stock-receipt-action="add"]', '#stockDocSave']) {
        const contrast = await page.$eval(selector, el => {
          const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number)
            .map(v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; })
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
          const style = getComputedStyle(el), a = luminance(style.color), b = luminance(style.backgroundColor);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        });
        assert.ok(contrast >= 4.5, `${stage} button contrast ${theme}/${width}: ${contrast.toFixed(2)}`);
      }
      await page.screenshot({ path: `${preview}/${stage}-${theme}-${width}.png` });
      if (width === 390) {
        await page.$eval('#stockDocSave', el => el.scrollIntoView({ block: 'end' }));
        await page.screenshot({ path: `${preview}/${stage}-${theme}-${width}-bottom.png` });
      }
    }
    await page.setViewport({ width: 1280, height: 1100 });
  };
  const save = async method => {
    const response = page.waitForResponse(r => r.url().includes('/api/stock/documents') && r.request().method() === method);
    await page.click('#stockDocSave');
    const result = await response;
    assert.equal(result.ok(), true, `receipt ${method} HTTP ${result.status()}`);
    const data = await result.json();
    await page.waitForFunction(() => !document.getElementById('stockDocModal').open);
    return data;
  };
  await page.evaluate(() => stockDocumentOpen('receipt'));
  await page.waitForSelector('#stockReceiptDate');
  await page.select('#stockReceiptStorage', '1');
  assert.equal(await page.$('#stockReceiptStorage option[value="3"]'), null, 'foreign warehouse absent');
  await set('#stockReceiptDate', '2026-12-12');
  await page.select('#stockReceiptHour', '0');
  await page.select('#stockReceiptMinute', '5');
  await page.type('#stockReceiptSupplier', 'Browser supplier');
  await page.click('[data-stock-receipt-action="supplier"]');
  await page.waitForFunction(() => STOCK_RECEIPT.supplierId != null);
  assert.equal((await q("SELECT count(*)::int AS n FROM stock_suppliers WHERE salon_id=1 AND title='Browser supplier'")).rows[0].n, 1);
  await set('#stockReceiptSupplier', 'Synthetic');
  await page.click('[data-stock-receipt-supplier="1"]');
  await page.type(field(0, 'good'), 'Synthetic receipt A');
  await page.waitForSelector('[data-stock-receipt-pick="3"]');
  await page.click('[data-stock-receipt-pick="3"]');
  await set(field(0, 'qty'), 2);
  await set(field(0, 'costPerUnit'), 10);
  await set(field(0, 'discount'), 10);
  await set(field(0, 'amount'), 27);
  assert.equal(await page.$eval('#stockReceiptLines [data-field="costPerUnit"]', el => Number(el.value)), 15);
  await set(field(0, 'costPerUnit'), 10);
  await page.click('[data-stock-receipt-action="list"]');
  await page.waitForSelector('[data-stock-receipt-select="4"]');
  await set('#stockReceiptPickerSearch', 'receipt B');
  await page.waitForFunction(() => document.querySelectorAll('[data-stock-receipt-select]').length === 1);
  await page.click('[data-stock-receipt-select="4"]');
  await page.click('[data-stock-receipt-action="selected"]');
  await set(field(1, 'qty'), 3);
  await set(field(1, 'costPerUnit'), 4);
  assert.equal(await page.$$eval('[data-receipt-empty]', rows => rows.length), 1);
  assert.equal(await page.$eval('[data-receipt-empty] [data-field="qty"]', el => el.disabled), true);
  // Import through the actual multipart API; it must not write a document.
  const countBefore = (await q('SELECT count(*)::int AS n FROM stock_documents')).rows[0].n;
  const csv = path.join(preview, 'synthetic-import.csv');
  fs.writeFileSync(csv, 'Наименование;Цена;Количество;Единица;Скидка\nSynthetic receipt A;5;2;ml;0\nUnknown synthetic item;1;1;pc;0\n');
  await (await page.$('#stockReceiptFile')).uploadFile(csv);
  await page.waitForFunction(() => document.getElementById('stockReceiptImportResult').textContent.includes('Добавлено строк: 1'));
  assert.match(await page.$eval('#stockReceiptImportResult', el => el.textContent), /Unknown synthetic item/);
  assert.equal((await q('SELECT count(*)::int AS n FROM stock_documents')).rows[0].n, countBefore);
  assert.equal(await page.$eval('#stockReceiptLines [data-receipt-line="2"] [data-field="unitType"]', el => el.value), '2');
  await page.click('[data-stock-receipt-remove="2"]');
  await set('#stockReceiptComment', 'Synthetic browser receipt');
  await capture('create');
  const created = await save('POST');
  let detail = await request('GET', '/documents/' + created.id);
  assert.equal(detail.lines.length, 2);
  assert.equal(Number(detail.total_cost), 30);
  assert.equal(new Date(detail.doc_date).toISOString(), '2026-12-11T21:05:00.000Z');
  assert.equal(detail.is_paid, false);
  await page.evaluate(id => stockOpenDocument(id), created.id);
  await page.click(`[data-stock-receipt-edit="${created.id}"]`);
  await page.waitForSelector('#stockReceiptDate');
  assert.equal(await page.$eval('#stockReceiptDate', el => el.value), '2026-12-12');
  assert.equal(await page.$eval('#stockReceiptHour', el => el.value), '0');
  assert.equal(await page.$eval('#stockReceiptMinute', el => el.value), '5');
  assert.equal(await page.$eval('#stockReceiptType', el => el.disabled), true);
  await page.select('#stockReceiptStorage', '2');
  await set(field(0, 'qty'), 3);
  await set(field(0, 'costPerUnit'), 20);
  await page.click('#stockReceiptPaid');
  await capture('edit');
  await save('PUT');
  detail = await request('GET', '/documents/' + created.id);
  assert.equal(Number(detail.storage_id), 2);
  assert.equal(Number(detail.supplier_id), 1);
  assert.equal(detail.is_paid, true);
  assert.ok(detail.paid_at);
  assert.equal(Number(detail.total_cost), 66);
  assert.equal(detail.lines.length, 2);
  assert.equal(Number(detail.lines.find(l => Number(l.good_row_id) === 3).qty), 3);
  assert.equal(Number(detail.lines.find(l => Number(l.good_row_id) === 3).cost_per_unit), 20);
  const movements = (await q('SELECT salon_id,storage_id,deleted_at FROM stock_movements WHERE document_id=$1', [created.id])).rows;
  assert.equal(movements.length, 4);
  assert.equal(movements.filter(m => !m.deleted_at).length, 2);
  assert.ok(movements.every(m => Number(m.salon_id) === 1));
  assert.ok(movements.filter(m => !m.deleted_at).every(m => Number(m.storage_id) === 2));
  const balances = await request('GET', '/balances?storage=2');
  assert.equal(Number(balances.find(b => Number(b.good_row_id) === 3).qty_base), 15);
  assert.equal(Number(balances.find(b => Number(b.good_row_id) === 4).qty_base), 3);
  assert.deepEqual(detail.payments.map(p => [Number(p.amount),p.status]), [[-66,'confirmed']]);
  await page.evaluate(id => stockReceiptOpen(id), created.id);
  await request('PUT', `/documents/${created.id}`, { kind: 'receipt', storageId: 2, supplierId: 1,
    docDate: detail.doc_date, updatedAt: detail.updated_at, isPaid: true, comment: 'Synthetic concurrent edit',
    lines: detail.lines.map(l => ({ goodRowId: l.good_row_id, qty: l.qty, unitType: l.unit_type, costPerUnit: l.cost_per_unit, discount: l.discount })) });
  await set(field(0, 'qty'), 9);
  const staleResponse = page.waitForResponse(r => r.url().endsWith(`/api/stock/documents/${created.id}`) && r.request().method() === 'PUT');
  await page.click('#stockDocSave');
  assert.equal((await staleResponse).status(), 409);
  await page.waitForFunction(() => document.getElementById('stockDocSave').disabled && document.getElementById('stockDocError').textContent.includes('откройте документ заново'));
  assert.equal(await page.$eval('#stockReceiptLines [data-field="qty"]', el => Number(el.value)), 9, 'stale draft preserved');
  assert.equal(Number((await request('GET', '/documents/' + created.id)).lines.find(l => Number(l.good_row_id) === 3).qty), 3, 'stale draft not persisted');
  await page.evaluate(() => stockDocumentClose());
  const history = await request('GET', `/documents/${created.id}/history`);
  assert.ok(history.events.some(e => e.action === 'document_changed'), 'history includes edit');
  await page.evaluate(id => stockOpenOperationHistory(id), created.id);
  assert.match(await page.$eval('#stockDocBody', el => el.textContent), /История изменений/);
  await page.evaluate(() => stockDocumentClose());
  await page.evaluate(id => stockOpenDocument(id), created.id);
  const cancelPayment = page.waitForResponse(r => r.url().endsWith('/payments/' + detail.payments[0].id + '/cancel'));
  await page.click('[data-stock-receipt-cancel]');
  assert.equal((await cancelPayment).status(),200);
  const cancelled = await request('GET','/documents/' + created.id);
  assert.equal(cancelled.is_paid,false);
  assert.equal(cancelled.status,'posted');
  assert.equal(cancelled.lines.length,2);
  assert.equal(cancelled.payments[0].status,'cancelled');
  await request('POST', `/documents/${created.id}/cancel`, { reason: 'Synthetic browser receipt complete' });
  console.log('PASS browser receipt: two lines, supplier create/select, search/list, CSV matched/unmatched, amount recalculation, Moscow date, edit/storage/paid, balances/movements/tenant/history, stale draft protection, 12 screenshots.');
}
async function browserCheck({ app, base, token, request, q }) {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const section = html.slice(
    html.indexOf('    <div class="page" id="page-stock">'),
    html.indexOf('    <div class="page" id="page-economics">'),
  );
  const dialogs = [...html.matchAll(/<dialog id="stock\w+Modal"[\s\S]*?<\/dialog>/g)].map((m) => m[0]).join('');
  const files = [
    'core/utils.js',
    'core/api.js',
    'core/static-events.js',
    'core/ui-events.js',
    'core/dynamic-events.js',
    ...[...html.matchAll(/<script src="js\/(pages\/journal[^"?]*\.js)(?:\?[^"]*)?"><\/script>/g)].map(match => match[1]),
    ...[
      'economics-table',
      'economics',
      'stock',
      'stock-balances',
      'stock-docs',
      'stock-receipt',
      'stock-sale',
      'stock-inventory',
      'stock-refs',
      'clients',
    ].map((f) => 'pages/' + f + '.js'),
  ];
  app.get('/__stock-test', (_, res) =>
    res
      .type('html')
      .send(
        `<!doctype html><html><head><link rel="stylesheet" href="/css/base.css"><link rel="stylesheet" href="/css/stock.css"><link rel="stylesheet" href="/css/journal.css"><link rel="stylesheet" href="/css/ivory-brass.css"><style>#page-stock{display:block}*{transition:none!important;animation:none!important}body{padding:20px}</style></head><body>${section}${dialogs}<div id="ecoTechCards"></div><dialog id="jrModal" class="stock-modal"><div class="jr-dialog-head"><h2 id="jrModalTitle">Запись</h2></div><div id="jrModalBody"></div><div id="jrModalError"></div></dialog><div id="testPurchases"></div><script>window.ME={role:'owner'};window.showLbar=()=>{};window.notify=()=>{};window.addEventListener('hashchange',()=>stockOnHashArg(location.hash.replace(/^#stock\\/?/,'')));</script>${files.map((f) => `<script src="/js/${f}"></script>`).join('')}<script>window.showLbar=()=>{};window.notify=()=>{};</script></body></html>`,
      ),
  );
  // Economics rendering is already separately tested; only its read-only API data is stubbed here.
  // The sale dialog searches clients through the staff API. Keep this fixture
  // read-only and synthetic instead of mounting the production clients router.
  app.get('/api/clients', (req, res) => {
    const q = String(req.query.search || '').toLowerCase();
    const clients = [{ id: 1, name: 'Synthetic Client', phone: '+79990000001', email: 'synthetic@example.test' }];
    res.json({ clients: clients.filter((c) => !q || c.name.toLowerCase().includes(q) || c.phone.includes(q)), total: 1, page: 1 });
  });
  app.get('/api/economics/coverage', (_, res) => res.json({ services: [], summary: {} }));
  app.get('/api/economics/tech-cards', async (_, res) =>
    res.json({ cards: await require('../services/economics/store').listTechCards(1) }),
  );
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage(),
      errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await page.emulateTimezone('America/Los_Angeles');
    await page.evaluateOnNewDocument((t) => localStorage.setItem('lp_tk', t), token());
    await page.goto(base + '/__stock-test#stock', { waitUntil: 'networkidle0' });
    if (process.argv.includes('--consumables')) {
      await checkConsumables(page, request, q);
      assert.deepEqual(errors, []);
      console.log('PASS consumables editor, posting and correction via real stock API');
      return;
    }
    await page.evaluate(() => loadStock());
    for (const width of [1280, 390])
      for (const theme of ['light', 'dark']) {
        await page.setViewport({ width, height: 1000 });
        await page.evaluate((t) => {
          document.documentElement.dataset.theme = t;
          document.documentElement.dataset.skin = t === 'light' ? 'ivory' : '';
        }, theme);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          'page overflow',
        );
        await page.screenshot({ path: `/tmp/stock-${theme}-${width}.png`, fullPage: true });
      }
    await receiptBrowserCheck({ page, request, q });
    // Retain the established sale/inventory fixture after cancelling the new receipt scenario.
    await request('POST', '/documents', { kind: 'receipt', storageId: 1,
      docDate: '2026-12-12T12:00:00+03:00',
      lines: [{ goodRowId: 1, qty: 10, costPerUnit: 2, unitType: 1 }] }, { status: 201 });
    assert.equal(Number((await request('GET', '/balances')).find(b => Number(b.good_row_id) === 1).qty_base), 10);
    await page.evaluate(() => stockSaleOpen({ clientId: 1, recordId: 90, staffYcId: 30 }));
    await page.waitForSelector('#stockSaleModal[open]');
    await page.evaluate(() => stockLineGood('stockSale', 0, '1 — Synthetic <cream>'));
    await page.$eval('#stockSaleCash', (el) => (el.value = '9'));
    await page.click('#stockSaleSave');
    await page.waitForFunction(() => document.getElementById('stockSaleError').textContent.length > 0);
    assert.equal((await request('GET', '/clients/1/purchases')).length, 0);
    await page.$eval('#stockSaleCash', (el) => (el.value = '10'));
    await page.click('#stockSaleSave');
    await page.waitForFunction(() => !document.getElementById('stockSaleModal').open);
    console.log('browser sale passed');
    const purchases = await request('GET', '/clients/1/purchases');
    assert.equal(purchases.length, 1);
    await page.evaluate(
      (rows) => (document.getElementById('testPurchases').innerHTML = cdPurchasesHtml(rows)),
      purchases,
    );
    assert.equal(await page.$eval('#testPurchases', (el) => el.querySelectorAll('cream').length), 0);
    await page.evaluate((id) => stockOpenDocument(id), purchases[0].id);
    await page.type('#stockCancelReason', 'Synthetic cleanup');
    await page.evaluate((id) => stockCancelDocument(id), purchases[0].id);
    console.log('browser cancel passed');
    await page.evaluate(() => stockDocumentClose());
    await page.setViewport({ width: 928, height: 677 });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.skin = ''; });
    await page.evaluate(() => stockSaleOpen());
    await page.type('#stockSaleClientSearch', 'Synthetic');
    await page.waitForSelector('[data-stock-sale-client="0"]');
    await page.click('[data-stock-sale-client="0"]');
    await page.waitForFunction(() => document.getElementById('stockSaleName').value === 'Synthetic client');
    assert.equal(await page.$eval('#stockSaleEmail', el => el.readOnly), true);
    assert.equal(await page.$eval('#stockSaleClientSearchLabel', el => el.hidden), true);
    await page.evaluate(() => stockSaleShowGoods());
    await page.click('[data-stock-sale-good="1"]');
    await page.$eval('#stockSaleLines [data-field="qty"]', el => { el.value = '2'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.$eval('#stockSaleLines [data-field="discount"]', el => { el.value = '10'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.match(await page.$eval('#stockSaleTotal', el => el.textContent), /18,00/);
    for (const width of [928, 390]) for (const theme of ['light', 'dark']) {
      await page.setViewport({ width, height: width === 928 ? 677 : 844 });
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      assert.equal(await page.$eval('#stockSaleBody', el => el.scrollWidth <= el.clientWidth + 1), true, 'sale body horizontal overflow');
      assert.equal(await page.$eval('#stockSaleLines [data-field="discount"]', el => getComputedStyle(el).display !== 'none'), true);
      await page.screenshot({ path: `/tmp/stock-sale-${theme}-${width}.png`, fullPage: true });
    }
    await page.click('#stockSaleSaveUnpaid');
    await page.waitForFunction(() => !document.getElementById('stockSaleModal').open);
    const debtSale = (await request('GET', '/clients/1/purchases')).find(d => d.status === 'posted');
    assert.ok(debtSale);
    assert.equal((await request('GET', '/documents/' + debtSale.id)).outstandingAmount, 18);
    assert.equal((await request('GET', '/documents/' + debtSale.id)).payments.length, 0);
    await page.evaluate(id => stockOpenDocument(id), debtSale.id);
    await page.$eval('#stockSalePaymentAmount', el => { el.value = '4'; });
    await page.evaluate(id => stockPaySale(id), debtSale.id);
    assert.equal((await request('GET', '/documents/' + debtSale.id)).outstandingAmount, 14);
    await page.select('#stockSalePaymentMethod', 'card');
    await page.evaluate(id => stockPaySale(id), debtSale.id);
    const settled = await request('GET', '/documents/' + debtSale.id);
    assert.equal(settled.outstandingAmount, 0);
    assert.equal(settled.payments.length, 2);
    assert.equal(settled.lines.length, 1);
    assert.equal(Number((await request('GET', '/balances'))[0].qty_base), 8);
    await page.type('#stockCancelReason', 'Synthetic debt cleanup');
    await page.evaluate(id => stockCancelDocument(id), debtSale.id);
    await page.evaluate(() => stockDocumentClose());
    assert.equal(Number((await request('GET', '/balances'))[0].qty_base), 10);
    console.log('browser client selection, readonly identity, goods picker, unpaid sale, partial/full debt payment and cancellation passed');

    for (const tab of ['docs', 'suppliers', 'settings', 'turnover', 'inventory', 'tech-cards']) {
      await page.evaluate((t) => stockSwitchTab(t, false), tab);
      assert.equal(await page.$eval('#stockTab-' + tab, (el) => el.hidden), false);
    }
    console.log('browser tabs passed');
    await page.evaluate(() => stockSwitchTab('inventory', false));
    await page.select('#stockInvStorage', '1');
    await page.evaluate(() => stockNewInventory());
    await page.waitForSelector('[id^="stockInvDiff-"]');
    await page.evaluate(() => stockInventoryChanged(1, '10'));
    await page.evaluate(() => stockPostInventory());
    assert.equal(await page.$eval('#stockInvStatus', (el) => el.textContent), 'Проведено');
    await checkConsumables(page, request, q);
    await page.evaluate(() => {
      ME.role = 'admin';
      return loadStock();
    });
    await page.evaluate(() => stockSwitchTab('settings', false));
    assert.equal(await page.$eval('#stockTab-settings', el => el.textContent), 'Настройки доступны владельцу');
    assert.deepEqual(errors, []);
    console.log(
      'PASS browser/real API: all tabs, 2 themes/2 viewports, receipt, sale mismatch/success/cancel, inventory autosave/post, purchases, stacked dialogs, consumable edit, preserved appointment input, admin settings hidden.',
    );
  } finally {
    await browser.close();
  }
}
withEnvironment(browserCheck)
  .catch((e) => {
    console.error('FAIL browser', e.stack);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
