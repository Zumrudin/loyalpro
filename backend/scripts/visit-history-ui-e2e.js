'use strict';
// Run with node backend/scripts/visit-history-ui-e2e.js. No network or live data.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');

async function main() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.name));
    await page.setRequestInterception(true);
    page.on('request', req => req.abort());
    page.setDefaultTimeout(4000);
    await page.setContent('<div id="cmTitle"></div><div id="cmBody"></div><div id="jrModal"><div id="jrModalBody"></div></div>');
    const file = name => path.resolve(__dirname, '../../frontend', name);
    for (const name of ['visit-history', 'journal', 'base', 'features', 'ivory-brass']) {
      await page.addStyleTag({ path: file('css/' + name + '.css') });
    }
    for (const name of ['core/ui-events', 'core/utils', 'pages/clients', 'pages/journal-visits', 'pages/visit-history']) {
      await page.addScriptTag({ path: file('js/' + name + '.js') });
    }
    await page.evaluate(() => {
      Object.assign(window, {
        ME: { role: 'owner' }, avc: () => '#111', avi: () => 'Т', notify(message) { throw Error(message); }, openModal() {}, cdLoadPurchases() {}, LVL_B: {}, LVL_L: {},
        journal: { modalRequest: 0, slotRequest: 0 }, jrEl: id => document.getElementById(id),
        jrCanOpenClientCard: () => true, jrShowModal() {}, jrSectionBody: () => jrEl('jrModalBody'),
        jrApi: async url => ({ entries: [], clientId: url === 'clients/visits?ycClientId=9' ? 8 : null }),
        api: async (method, url) => {
          if (method !== 'GET') throw Error('mutation');
          if (url === '/api/clients/8') return { client: { id: 8, name: 'Тест' }, history: [] };
          if (url.endsWith('card-transactions')) return { local: [] };
          if (!/^\/api\/clients\/8\/visit-history\?page=[12]$/.test(url)) throw Error('invalid path');
          if (window.deny) throw Object.assign(Error(), { status: 403 });
          const older = url.endsWith('2');
          return { total: 21, hasMore: !older, financeHidden: older, entries: [{
            at: '2021-12-31T22:15:00Z', source: older ? 'YCLIENTS' : 'LoyalPro', status: 'Пришёл',
            comment: '<img src=x onerror=alert()>', staff: 'A'.repeat(100), partial: older,
            services: [{ title: 'Тест', quantity: 1, cost: 49.5, discount: 10 }],
            payments: [{ title: 'Бонусы', amount: -2.25, unit: 'балл.' }],
          }] };
        },
      });
    });
    for (const width of [1280, 360]) {
      await page.setViewport({ width, height: 780 });
      await page.evaluate(() => openCD(8));
      await page.click('#cdVisitHistory .vh-history > summary');
      await page.waitForSelector('.vh-entry');
      await page.click('.vh-entry summary');
      const info = await page.$eval('.vh-entry', e => [e.innerText, !!e.querySelector('img'), e.scrollWidth <= e.clientWidth]);
      assert.match(info[0], /01:15/);
      assert.match(info[0], /-2,25 балл/);
      assert.match(info[0], /<img/);
      assert.deepEqual(info.slice(1), [false, true]);
      await page.click('[data-step="1"]');
      await page.waitForSelector('.vh-warning');
      assert.doesNotMatch(await page.$eval('.vh-entry', e => e.textContent), /₽|балл/);
      await page.click('[data-step="-1"]');
      await page.waitForSelector('[data-step="-1"]:disabled');
    }
    await page.evaluate(() => { ME.role = 'specialist'; return openCD(8); });
    assert.equal(await page.$('.vh-history'), null);
    await page.evaluate(() => { ME.role = 'admin'; return jrOpenVisits({ id: 2, ycClientId: 9 }); });
    await page.click('#jrVisitHistory summary');
    await page.waitForSelector('#jrVisitHistory .vh-entry');
    await page.evaluate(() => { window.deny = true; });
    await page.click('[data-step="1"]');
    await page.waitForSelector('.vh-history [role=alert]');
    assert.equal(await page.$('.vh-entry'), null);
    await page.evaluate(() => jrOpenVisits({ id: 2, ycClientId: 10 }));
    assert.equal(await page.$('.vh-history'), null);
    const grid = await browser.newPage();
    grid.on('pageerror', e => errors.push(e.message));
    await grid.setContent('<input id="jrWorkingOnly" type="checkbox" checked><select id="jrStaffFilter"></select><input id="jrSearch"><div id="jrGrid"></div><dialog id="jrModal"><div id="jrModalTitle"></div><div id="jrModalBody"></div><div id="jrModalError"></div></dialog>');
    for (const name of ['core/utils','pages/journal','pages/journal-grid','pages/journal-staff-menu','pages/visit-history']) {
      await grid.addScriptTag({path:file('js/'+name+'.js')});
    }
    await grid.evaluate(() => {
      Object.assign(window,{ ME:{role:'owner'}, jrStopRecordWatch(){}, jrHideCloseAsk(){},
        api:async (method,url) => {
          if (method !== 'GET' || url !== '/api/clients/8/visit-history?recordId=34') throw Error();
          return {entries:[{recordId:34,source:'YCLIENTS',comment:'Тест',at:'2021-11-03T08:00:00Z'}]};
        } });
      journal.data = {date:'2021-11-03',staff:[],archiveStaff:[{id:7,name:'Тест',archiveOnly:true,workRanges:[]}],
        records:[{id:34,archiveClientId:8,staffId:7,time:'11:00',duration:60,services:[],attendance:1,clientName:'Тест'}]};
      jrRender();
    });
    assert.equal(await grid.$('.jr-resizable,.jr-draggable,[data-staff-action]'),null);
    await grid.click('[data-archive-client]');
    await grid.waitForSelector('dialog[open] .vh-entry[open]',{timeout:2000});
    assert.equal(await grid.$('dialog button'),null);
    assert.deepEqual(errors, []);
    console.log('Visit history UI passed');
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
