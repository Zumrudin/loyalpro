'use strict';
// Local UI and synthetic inventory only. No live API, files or downloads.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');

async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setOfflineMode(true);
    await page.setContent('<html lang="ru"><body><select id="stockStorage"><option value="1">Основной</option></select></body></html>');
    const root = path.resolve(__dirname, '../../frontend');
    for (const file of ['stock', 'stock-replenishment']) await page.addStyleTag({ path: path.join(root, 'css', file + '.css') });
    for (const file of ['stock', 'stock-inventory', 'stock-replenishment'])
      await page.addScriptTag({ path: path.join(root, 'js/pages', file + '.js') });
    await page.evaluate(() => {
      window.ME = { role: 'specialist' };
      _stock.dictionaries.storages = [{ id: 1, title: 'Основной' }, { id: 2, title: 'Витрина' }, { id: 3, title: 'Архив', is_active: false }];
      window.pending = [];
      window.stockApi = url => new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
      HTMLAnchorElement.prototype.click = () => {};
      URL.createObjectURL = blob => { window.exportBlob = blob; return 'blob:synthetic'; };
      stockOpenReplenishment();
    });
    const modal = '#stockReplenishmentModal';
    assert.equal(await page.$(modal), null);
    await page.evaluate(() => { ME.role = 'admin'; stockOpenReplenishment(); });
    assert.equal(await page.$$eval('#stockReplenishmentStorage option', opts => opts.length), 2);
    await page.select('#stockReplenishmentStorage', '2');
    assert.deepEqual(await page.evaluate(() => pending.map(p => p.url)), ['/replenishment?storage=1', '/replenishment?storage=2']);
    await page.evaluate(() => {
      window.fresh = { storageId: '2', complete: true, rows: [
        { title: '<Крем>', article: '=1+2', unit: 'шт.', barcode: '789', balance: '-0.25', desired_amount: '2', needed: '2.25' },
        { title: 'Без цели', article: 'B', unit: 'шт.', balance: 0, desired_amount: null, needed: null },
      ] };
      pending[1].resolve(fresh);
      pending[0].resolve({ storageId: '1', complete: true, rows: [] });
    });
    await page.waitForSelector('#stockReplenishmentRows tbody tr');
    const text = () => page.$eval('#stockReplenishmentRows', e => e.innerText);
    assert.match(await text(), /<Крем>/);
    assert.match(await text(), /2,25/);
    assert.doesNotMatch(await text(), /Без цели/);
    await page.click('#stockReplenishmentOnly');
    assert.match(await text(), /Без цели/);
    for (const width of [1280, 390]) {
      await page.setViewport({ width, height: 840 });
      assert(await page.$eval(modal, e => e.scrollWidth <= e.clientWidth), 'horizontal overflow at ' + width);
      await page.screenshot({ path: '/tmp/stock-replenishment-' + width + '.png' });
    }
    await page.type('#stockReplenishmentSearch', '789');
    assert.doesNotMatch(await text(), /Без цели/);
    await page.click('#stockReplenishmentCsv');
    const csv = await page.evaluate(() => exportBlob.text());
    assert.match(csv, /Витрина/);
    assert.match(csv, /'=1\+2/);
    assert.doesNotMatch(csv, /Без цели/);
    await page.click('#stockReplenishmentRefresh');
    await page.evaluate(() => pending[2].resolve({ ...fresh, complete: false }));
    assert(await page.$eval('#stockReplenishmentCsv', e => e.disabled));
    assert.match(await page.$eval('#stockReplenishmentStatus', e => e.innerText), /неполные/);
    await page.click('#stockReplenishmentRefresh');
    await page.evaluate(() => pending[3].reject(new Error('synthetic')));
    assert.equal(await text(), '');
    assert.match(await page.$eval('#stockReplenishmentStatus', e => e.innerText), /Не удалось/);
    await page.keyboard.press('Escape');
    await page.waitForSelector(modal, { hidden: true });
    assert.deepEqual(errors, []);
    console.log('PASS: role, storages, stale results, responsive layouts, filter, CSV, incomplete report, failure, Escape');
  } finally { await browser.close(); }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
