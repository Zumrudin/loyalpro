'use strict';
// Local visual acceptance for the stock catalog. It serves only synthetic data;
// no app server, database, or production endpoint is contacted.
const assert = require('assert/strict');
const express = require('express');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const frontend = path.join(__dirname, '../../frontend');
const html = fs.readFileSync(path.join(frontend, 'index.html'), 'utf8');
const pageStock = html.slice(html.indexOf('<div class="page" id="page-stock">'), html.indexOf('<div class="page" id="page-economics">'));
const dialogs = [...html.matchAll(/<dialog id="stock\w+Modal"[\s\S]*?<\/dialog>/g)].map((m) => m[0]).join('');
const goods = Array.from({ length: 52 }, (_, i) => ({
  id: i + 1,
  title: i === 30 ? 'Крем по артикулу' : i === 31 ? 'Крем по штрихкоду' : `Синтетический товар ${i + 1}`,
  receipt_title: 'Крем ' + (i + 1), net_weight: '100.500', gross_weight: '120.000',
  article: i === 30 ? 'ART-770' : `ART-${i + 1}`,
  barcode: i === 31 ? '4601234567890' : `000${i + 1}`,
  unit: 'шт', service_unit: 'мл', unit_equals: 10, unit_id: 1, service_unit_id: 2, desired_amount: '2.5000',
  local_sale_price: 100 + i, stock_active: true, source: 'loyalpro',
  local_category: i % 2 ? 'Уход' : 'Расходники', comment: i === 1 ? '<не исполняется>' : 'Комментарий', balances: [],
}));

function filtered(query) {
  const search = String(query.search || '').toLowerCase();
  return goods.filter((g) => (!search || [g.title, g.article, g.barcode].some((x) => String(x).toLowerCase().includes(search))) &&
    (query.active !== '0' || !g.stock_active) && (query.active !== '1' || g.stock_active) &&
    (!query.category || String(g.local_category) === String({ 1: 'Уход', 2: 'Расходники' }[query.category] || query.category)));
}
async function main() {
  const app = express();
  app.use(express.json());
  app.use(express.static(frontend));
  app.get('/__stock-catalog-test', (_, res) => res.type('html').send(`<!doctype html><html><head>
    <link rel="stylesheet" href="/css/base.css"><link rel="stylesheet" href="/css/stock.css"><link rel="stylesheet" href="/css/stock-bulk.css"><link rel="stylesheet" href="/css/stock-replenishment.css"><link rel="stylesheet" href="/css/ivory-brass.css">
    <style>#page-stock{display:block}body{padding:20px}*{animation:none!important;transition:none!important}</style>
    </head><body>${pageStock}${dialogs}<div id="stockPrintArea" aria-hidden="true"></div><script>window.ME={role:'owner'};window.TOKEN='synthetic';window.notify=()=>{};</script>
    <script>window.ecoLoadTechCards=()=>{};</script><script src="/js/core/static-events.js"></script><script src="/js/core/ui-events.js"></script><script src="/js/core/dynamic-events.js"></script><script src="/js/pages/stock.js"></script><script src="/js/pages/stock-balances.js"></script><script src="/js/pages/stock-docs.js"></script><script src="/js/pages/stock-sale.js"></script><script src="/js/pages/stock-inventory.js"></script><script src="/js/pages/stock-refs.js"></script>
    <script src="/js/pages/stock-bulk.js"></script><script src="/js/pages/stock-replenishment.js"></script><script src="/js/pages/stock-categories.js"></script><script src="/js/pages/stock-labels.js"></script><script src="/js/pages/stock-quick.js"></script>
    </body></html>`));
  const localCategories = [{ id: 51, path: 'Уход', archived: false }];
  app.get('/api/stock/local-categories', (_, res) => res.json(localCategories));
  app.post('/api/stock/local-categories', (req, res) => {
    const parent = localCategories.find(r => r.id === Number(req.body.parentId));
    const category = { id: 52, path: (parent ? parent.path + ' › ' : '') + req.body.title, archived: false };
    localCategories.push(category);
    res.status(201).json(category);
  });
  app.put('/api/stock/local-categories/52', (req, res) => {
    const category = localCategories[1];
    if (category.path !== req.body.expectedPath) return res.sendStatus(409);
    category.archived = req.body.archived;
    res.json(category);
  });
  app.get('/api/stock/replenishment', (_, res) => res.json({ complete: true, storageId: '5',
    rows: [
      { id: 26, title: 'Крем для рук', article: 'ART-26', balance: 0, critical_amount: 2, desired_amount: 3, needed: 3, unit: 'шт' },
      { id: 27, title: 'Масло для тела', article: 'ART-27', balance: 1.5, critical_amount: 2, desired_amount: 5, needed: 3.5, unit: 'фл.' },
      { id: 28, title: 'Сыворотка', article: 'ART-28', balance: 4, critical_amount: 2, desired_amount: 8, needed: 4, unit: 'шт' },
      { id: 29, title: 'Шампунь', article: 'ART-29', balance: 12, critical_amount: 2, desired_amount: 10, needed: 0, unit: 'шт' },
    ] }));
  app.get('/api/stock/dictionaries', (_, res) => res.json({ localCategories, storages: [{ id: 5, title: 'Основной склад', is_active: true }], units: [{ id: 1, title: 'шт' }, { id: 2, title: 'мл' }], suppliers: [], staff: [], categories: [[{ id: 1, title: 'Уход' }], [{ id: 2, title: 'Расходники' }]] }));
  app.get('/api/stock/goods', (req, res) => res.json({ goods: filtered(req.query) }));
  app.get('/api/stock/documents', (_, res) => res.json({ documents: [], total: 0 }));
  const movement = { document_id: 123, kind: 'receipt', origin: 'loyalpro', storage_title: 'Основной склад',
    occurred_at: '2026-12-10T12:00:00+03:00', qty_base: 30, cost: 300 };
  app.get('/api/stock/documents/123', (_, res) => res.json({
    id: movement.document_id, kind: movement.kind, origin: movement.origin, status: 'posted',
    doc_date: movement.occurred_at, total_cost: movement.cost, lines: [{ ...goods[25], qty_base: movement.qty_base, cost: movement.cost }],
  }));
  app.get('/api/stock/goods/:id', (req, res) => {
    if (Number(req.params.id) === 29) return res.status(503).json({ error: 'Ошибка загрузки товара' });
    const good = goods.find((g) => g.id === Number(req.params.id));
    if (!good) return res.status(404).json({ error: 'Нет товара' });
    const movements = good.id === 26 ? [movement] : [];
    return res.json({ good, balances: [], openings: [], receipts: [], techCards: [], movements: { movements, total: movements.length, page: 1, limit: 50 } });
  });
  app.put('/api/stock/goods/:id', (req, res) => {
    // ID 2 simulates an ambiguous write, proving the UI stops the batch.
    if (Number(req.params.id) === 2) return res.status(503).json({ error: 'Синтетическая недоступность' });
    const good = goods.find((g) => g.id === Number(req.params.id));
    if (good && 'stockActive' in req.body) good.stock_active = req.body.stockActive !== false;
    if (good && 'article' in req.body) good.article = req.body.article;
    return res.json({ good });
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    let discardDraft = false;
    const confirmations = [];
    page.on('dialog', (dialog) => {
      confirmations.push(dialog.type());
      return discardDraft ? dialog.accept() : dialog.dismiss();
    });
    await page.goto(`${base}/__stock-catalog-test#stock`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => loadStock());
    await page.waitForSelector('#stockTab-goods:not([hidden])');
    await page.waitForFunction(() => document.querySelectorAll('[data-stock-select-good]').length === 25);
    assert.equal(await page.$eval('#stockTab-goods', (el) => !el.hidden), true, 'default #stock opens goods');
    assert.match(await page.$eval('#stockTab-goods', (el) => el.textContent), /Найдено: 52/);

    for (const [width, theme] of [[1858, 'light'], [1280, 'dark'], [600, 'dark'], [390, 'light']]) {
      await page.setViewport({ width, height: 1000 });
      await page.evaluate((current) => { document.documentElement.dataset.theme = current; document.documentElement.dataset.skin = current === 'light' ? 'ivory' : ''; }, theme);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `page overflow at ${width}px/${theme}`);
      await page.screenshot({ path: `/tmp/stock-catalog-${theme}-${width}.png`, fullPage: true });
    }

    await page.setViewport({ width: 1280, height: 1000 });
    await page.click('[data-stock-categories]');
    await page.select('#stockParentCategory', '51');
    await page.type('#stockCategoryName', 'Сыворотки');
    await page.click('#stockCategoriesModal [type=submit]');
    await page.waitForFunction(() => document.getElementById('stockCategoryEdit').value === '52');
    assert.ok(await page.$('[data-stock-category="Уход › Сыворотки"]'));
    await page.screenshot({path: '/tmp/stock-stage3-categories.png'});
    await page.click('#stockCategoryArchive');
    await page.waitForFunction(() => document.getElementById('stockCategoryArchive').textContent === 'Восстановить');
    assert.equal(await page.$('[data-stock-category="Уход › Сыворотки"]'), null);
    await page.click('#stockCategoryArchive');
    await page.waitForFunction(() => document.getElementById('stockCategoryArchive').textContent === 'Архивировать');
    await page.click('#stockCategoriesModal [data-close]');
    await page.click('[data-stock-bulk-edit]');
    await page.waitForSelector('#stockBulkModal[open]');
    assert.equal(await page.$$eval('[data-bulk-good]', rows => rows.length), 25);
    await page.screenshot({path: '/tmp/stock-stage3-bulk.png'});
    await page.click('#stockBulkClose');
    await page.waitForFunction(() => !document.getElementById('stockBulkModal') && !_stock.goodsLoading);
    await page.click('[data-stock-purchase]');
    await page.waitForSelector('#stockReplenishmentRows tbody tr');
    assert.equal(await page.$$eval('#stockReplenishmentRows tbody tr', rows => rows.length), 3);
    await page.screenshot({path: '/tmp/stock-stage3-purchase.png'});
    await page.click('#stockReplenishmentClose');
    await page.$eval('#stockSearch', (el) => { el.value = 'ART-770'; });
    await page.$eval('#stockFilters', (form) => form.requestSubmit());
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Крем по артикулу'));
    assert.equal(await page.$eval('#stockCatalogContent', (el) => el.textContent.includes('Крем по штрихкоду')), false, 'article search filters catalog');
    await page.$eval('#stockSearch', (el) => { el.value = '4601234567890'; });
    await page.$eval('#stockFilters', (form) => form.requestSubmit());
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Крем по штрихкоду'));

    await page.$eval('#stockSearch', (el) => { el.value = ''; });
    await page.$eval('#stockFilters', (form) => form.requestSubmit());
    await page.waitForFunction(() => document.querySelectorAll('[data-stock-select-good]').length === 25);
    await page.select('#stockPageSize', '50');
    await page.waitForFunction(() => document.querySelectorAll('[data-stock-select-good]').length === 50);
    await page.click('[data-stock-category="1"]');
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Найдено: 26'));
    await page.click('[data-stock-category=""]');
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Найдено: 52'));
    await page.select('#stockPageSize', '25');
    await page.waitForFunction(() => document.querySelectorAll('[data-stock-select-good]').length === 25);
    await page.click('[data-stock-select-page]');
    assert.equal(await page.$$eval('[data-stock-select-good]', (nodes) => nodes.every((node) => node.checked)), true, 'select-all reflects row checkboxes');
    await page.click('[data-stock-select-page]');
    await page.click('[data-stock-select-good="1"]');
    await page.click('[data-stock-page="2"]');
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Страница 2 из 3'));
    assert.equal(await page.$eval('[data-stock-bulk-archive]', (el) => el.disabled), true, 'selection resets on page change');
    await page.click('[data-stock-open-good="26"]');
    await page.waitForSelector('#stockGoodModal[open]');
    assert.equal(await page.$eval('#stockGoodArticle', el => el.value), 'ART-26');
    assert.equal(await page.$eval('#stockGoodDesired', el => el.valueAsNumber), 2.5);
    await page.setViewport({ width: 1776, height: 1408 });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path: '/tmp/stock-reference-card.png'});
    for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
      await page.setViewport({ width, height });
      assert.ok(await page.$eval('#stockGoodTitle', el => el.offsetHeight <= 35), 'desktop fields stay compact');
      assert.ok(await page.$eval('#stockGoodSave', el => el.getBoundingClientRect().bottom <= innerHeight), 'save visible without scrolling');
    }
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewport({ width, height: 1100 });
      assert.equal(await page.$eval('#stockGoodModal', el => el.scrollWidth <= el.clientWidth), true, 'card fits viewport');
      assert.equal(await page.$eval('#stockGoodScroll', el => el.scrollWidth <= el.clientWidth), true, 'card contents fit viewport');
      if (width === 390 || width === 1280) await page.screenshot({ path: width === 390 ? '/tmp/stock-card-mobile.png' : '/tmp/stock-catalog-card.png' });
    }
    await page.click('[data-good-switch="29"]');
    await page.waitForFunction(() => document.getElementById('stockGoodError').textContent.includes('Ошибка загрузки'));
    assert.equal(await page.$eval('#stockGoodArticle', el => el.value), 'ART-26');
    assert.equal(await page.$eval('#stockGoodForm', el => el.inert), false);
    await page.click('#stockGoodHistory summary');
    await page.click('[data-good-document="123"]');
    await page.waitForSelector('#stockDocModal[open]');
    assert.match(await page.$eval('#stockDocBody h3', el => el.textContent), /№123/);
    assert.ok(await page.$('#stockGoodModal[open]'), 'document overlays the product card');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#stockDocModal:not([open])');
    assert.equal(await page.$eval('#stockGoodError', el => el.textContent), '');
    await page.click('#stockGoodLabel');
    await page.waitForSelector('#stockGoodLabelModal[open]');
    assert.match(await page.$eval('#stockGoodLabelModal', el => el.textContent), /ART-26/);
    await page.screenshot({path: '/tmp/stock-card-label.png'});
    await page.evaluate(() => {
      window.print = () => { window.printCount = document.querySelectorAll('#stockPrintArea .stock-price-label').length; };
      document.getElementById('stockGoodLabelCopies').value = '3';
    });
    await page.click('#stockGoodLabelPrint');
    assert.equal(await page.evaluate(() => window.printCount), 3);
    assert.equal(await page.$$eval('#stockPrintArea article', nodes => nodes.length), 0);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#stockGoodLabelModal[open]', { hidden: true });

    await page.click('[data-good-switch="27"]');
    await page.waitForFunction(() => document.querySelector('#stockGoodArticle').value === 'ART-27');
    await page.click('[data-good-switch="26"]');
    await page.waitForFunction(() => document.querySelector('#stockGoodArticle').value === 'ART-26');
    await page.type('#stockGoodNote', 'Черновик');
    await page.click('[data-good-switch="27"]');
    assert.deepEqual(confirmations, ['confirm'], 'switching away from a draft requires confirmation');
    assert.equal(await page.$eval('#stockGoodArticle', el => el.value), 'ART-26');
    assert.equal(await page.$eval('#stockGoodNote', el => el.value), 'Черновик');

    await page.click('[data-good-quick="27"]');
    await page.waitForSelector('#stockQuickModal[open]');
    assert.equal(await page.$eval('#stockQuickArticle', el => el.value), 'ART-27');
    await page.screenshot({path: '/tmp/stock-card-quick.png'});
    await page.$eval('#stockQuickArticle', el => el.select());
    await page.type('#stockQuickArticle', 'NEW-27');
    const quickSave = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/goods/27'));
    await page.click('#stockQuickSave');
    assert.deepEqual(JSON.parse((await quickSave).postData()), { article: 'NEW-27' });
    await page.waitForSelector('#stockQuickModal[open]', { hidden: true });
    assert.equal(goods[26].article, 'NEW-27');
    await page.waitForFunction(() => document.activeElement?.dataset.goodQuick === '27');
    assert.match(await page.$eval('[data-good-switch="27"] span', el => el.title), /NEW-27/);
    assert.equal(await page.$eval('#stockGoodModal[open] #stockGoodArticle', el => el.value), 'ART-26');
    assert.equal(await page.$eval('#stockGoodNote', el => el.value), 'Черновик', 'quick edit preserves the open draft');

    discardDraft = true;
    await page.click('#stockGoodBack');
    await page.waitForSelector('#stockGoodModal:not([open])');
    assert.match(await page.$eval('#stockCatalogContent', el => el.textContent), /Страница 2 из 3/);
    await page.waitForFunction(() => !_stock.goodsLoading);
    assert.match(await page.$eval('#stockCatalogContent', el => el.textContent), /Страница 2 из 3/);
    await page.click('[data-stock-open-good="26"]');
    await page.waitForSelector('#stockGoodModal[open]');
    assert.equal(await page.$eval('#stockGoodReceiptTitle', el => el.value), 'Крем 26');
    await page.$eval('#stockGoodNetWeight', el => { el.value = '121'; });
    await page.click('#stockGoodSave');
    await page.waitForFunction(() => document.getElementById('stockGoodError').textContent.includes('нетто'));
    await page.$eval('#stockGoodNetWeight', el => { el.value = '0.125'; });
    await page.$eval('#stockGoodDesired', el => { el.value = '-1'; });
    assert.equal(await page.$eval('#stockGoodModal form', el => el.checkValidity()), false);
    await page.$eval('#stockGoodDesired', el => { el.value = '0'; });
    await page.$eval('#stockGoodArticle', el => { el.value = ' NEW-26 '; });
    const saved = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/goods/26'));
    await page.click('#stockGoodSave');
    const body = JSON.parse((await saved).postData());
    assert.equal(body.article, 'NEW-26');
    assert.equal(body.desiredAmount, 0);
    assert.equal(body.netWeight, 0.125);
    assert.equal(body.grossWeight, 120);
    assert.equal(body.receiptTitle, 'Крем 26');
    await page.waitForSelector('#stockGoodModal:not([open])');
    await page.waitForFunction(() => !_stock.busy);
    assert.match(await page.$eval('#stockCatalogContent', el => el.textContent), /Страница 2 из 3/);

    await page.click('[data-stock-open-good="27"]');
    await page.waitForSelector('#stockGoodModal[open]');
    const archive = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/goods/27'));
    await page.click('#stockGoodArchive');
    assert.deepEqual(JSON.parse((await archive).postData()), { stockActive: false });
    await page.waitForFunction(() => !_stock.busy && !document.getElementById('stockGoodModal').open);
    await page.click('[data-stock-show-archive]');
    await page.waitForSelector('[data-stock-open-good="27"]');
    await page.click('[data-stock-open-good="27"]');
    await page.waitForSelector('#stockGoodModal[open]');
    assert.equal(await page.$eval('#stockGoodArchive', button => button.textContent), 'Восстановить');
    await page.click('#stockGoodArchive');
    await page.waitForFunction(() => !_stock.busy && !document.getElementById('stockGoodModal').open);
    await page.click('[data-stock-show-active]');
    await page.waitForFunction(() => !_stock.goodsLoading && _stock.goods.length === 52);
    await page.evaluate(() => { _stock.catalogPage = 1; _stock.selectedGoods = new Set([1, 2, 3]); stockRenderGoodsCatalog(); });
    await page.click('[data-stock-bulk-archive]');
    await page.waitForFunction(() => document.querySelector('#stockStatus').textContent.includes('Архивировано: 1 из 3'));
    assert.match(await page.$eval('#stockStatus', (el) => el.textContent), /Результат операции неизвестен/);
    await page.click('[data-stock-show-archive]');
    await page.waitForFunction(() => document.querySelectorAll('[data-stock-select-good]').length === 1);
    assert.equal(await page.$eval('#stockActive', (el) => el.value), '0');
    await page.click('[data-stock-select-page]');
    await page.click('[data-stock-bulk-archive]');
    await page.waitForFunction(() => document.getElementById('stockStatus').textContent.includes('Восстановлено товаров: 1'));
    await page.click('[data-stock-show-active]');
    await page.waitForFunction(() => document.querySelector('#stockCatalogContent').textContent.includes('Найдено: 52'));
    await page.evaluate(() => { ME.role = 'admin'; return loadStock(); });
    await page.evaluate(() => stockSwitchTab('settings', false));
    assert.equal(await page.$eval('#stockTab-settings', el => el.textContent), 'Настройки доступны владельцу', 'admin settings deep link stays guarded');
    assert.deepEqual(errors, []);
    console.log('PASS synthetic stock catalog: default goods, title/article/barcode search, pagination selection reset, card switching, draft protection, document, label, quick edit, partial archive, 4 viewports/themes, no overflow.');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
main().catch((error) => { console.error('FAIL synthetic stock catalog:', error.stack || error); process.exitCode = 1; });
