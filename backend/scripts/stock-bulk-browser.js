'use strict';
// Synthetic DOM and in-memory API, no server or database required.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');

async function main() {
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent('<!doctype html><html lang="ru" data-skin="ivory"><body><p id="stockStatus"></p></body></html>');
    const root = path.join(__dirname, '../../frontend');
    for (const sheet of ['base', 'stock', 'stock-bulk', 'ivory-brass']) {
      await page.addStyleTag({ path: path.join(root, 'css', sheet + '.css') });
    }
    for (const script of ['stock', 'stock-bulk']) {
      await page.addScriptTag({ path: path.join(root, 'js/pages', script + '.js') });
    }
    await page.evaluate(() => {
      window.ME = { role: 'specialist' };
      window.calls = [];
      window.stockCatalogPageRows = () => ({ rows: Array.from({ length: 20 }, (_, i) => ({
        id: i + 1, title: 'Товар ' + (i + 1), article: 'A-' + i, barcode: '000' + i,
        net_weight: '100.000', gross_weight: '125.000', actual_cost: '100.0000', local_sale_price: '200.00',
        source: i ? 'loyalpro' : 'yclients', updated_at: 'v1',
      })) });
      window.stockApi = async (url, body, method) => {
        calls.push({ url, body, method });
        if (url === '/goods/3') throw Object.assign(new Error(), { status: 409 });
        return { id: 2, updated_at: 'v2' };
      };
      window.stockLoadGoods = options => { window.refresh = options; };
      stockOpenBulk();
    });
    assert.equal(await page.$('#stockBulkModal'), null);
    await page.evaluate(() => { ME.role = 'admin'; stockOpenBulk(); });
    assert.equal(await page.$$eval('[data-bulk-good]', rows => rows.length), 19);
    for (const width of [1280, 390]) {
      await page.setViewport({ width, height: 850 });
      assert.ok(await page.$eval('.stock-bulk-list', el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight));
      await page.screenshot({ path: '/tmp/stock-bulk-' + width + '.png' });
    }
    const field = '[data-bulk-good="2"] input[name="article"]';
    await page.focus(field);
    await page.keyboard.press('End');
    await page.keyboard.type('X');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => calls.length > 0);
    assert.deepEqual(await page.evaluate(() => calls), [{ url: '/goods/2', body: { article: 'A-1X', expectedUpdatedAt: 'v1' }, method: 'PUT' }]);
    const conflict = '[data-bulk-good="3"] input[name="barcode"]';
    await page.focus(conflict);
    await page.keyboard.press('End');
    await page.keyboard.type('7');
    await page.keyboard.press('Tab');
    await page.waitForFunction(selector => document.querySelector(selector).readOnly, {}, conflict);
    page.once('dialog', d => d.dismiss());
    await page.click('#stockBulkClose');
    assert.equal(await page.$eval(conflict, el => el.value), '00027');
    page.once('dialog', d => d.accept());
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.refresh?.keepPage && !document.querySelector('#stockBulkModal'));
    assert.equal(await page.evaluate(() => calls.length), 2);
    assert.deepEqual(errors, []);
    console.log('PASS stock bulk: permissions, local goods, Enter, blur, conflict, cancel, close, desktop and mobile.');
  } finally {
    await browser.close();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
