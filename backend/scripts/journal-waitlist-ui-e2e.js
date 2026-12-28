'use strict';
// Local script assets, synthetic names and an in-memory journal API. No booking or messaging.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');

async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent(`<button id="jrWaitlist">Лист ожидания</button>
      <input id="jrDate" value="2026-12-28"><input id="jrStaffFilter" value="3">
      <dialog id="jrModal"><h2 id="jrModalTitle"></h2><div id="jrModalBody"></div><div id="jrModalError"></div></dialog>`);
    for (const script of ['journal', 'journal-forms', 'journal-card', 'journal-waitlist'])
      await page.addScriptTag({ path: path.resolve(__dirname, '../../frontend/js/pages/' + script + '.js') });
    await page.evaluate(() => {
      window.ME = { role: 'admin' };
      window.confirm = () => true;
      journal.data = {
        date: '2026-12-28', staff: [{ id: 3, name: 'Сотрудник' }],
        journalAccess: { showWaitlist: false, showPhones: true },
        appointmentAccess: { viewPhone: true, editComposition: true },
      };
      window.writes = [];
      window.entries = [];
      window.jrApi = async (url, body) => {
        if (body) {
          window.writes.push({ url, body });
          window.entries = url === 'waitlist' ? [{ id: 8, name: 'Тест <b>', staffId: 3, phone: 'HIDDEN' }] : [];
          return {};
        }
        if (url === 'waitlist?date=2026-12-28') return { entries, canAdd: true, canClose: true };
        if (url === 'clients/search?search=Demo') return { clients: [{ id: 5, name: 'Тест <b>' }] };
        throw new Error('unexpected request');
      };
      jrApplyPermissions();
    });
    assert.equal(await page.$eval('#jrWaitlist', el => el.hidden && el.disabled), true);
    await page.evaluate(() => { journal.data.journalAccess.showWaitlist = true; jrApplyPermissions(); });
    await page.click('#jrWaitlist');
    await page.waitForSelector('#jrWaitSearch');
    assert.match(await page.$eval('#jrModalTitle', el => el.textContent), /28\.12\.2026/);
    await page.type('#jrWaitQuery', 'Demo');
    await page.click('#jrWaitSearch button');
    await page.waitForSelector('[data-wait-add]');
    assert.equal(await page.$('#jrWaitResults b'), null);
    await page.click('[data-wait-add]');
    await page.waitForSelector('[data-wait-close]');
    await page.evaluate(async () => {
      jrClose(true);
      ME.role = 'specialist';
      journal.data.journalAccess.showPhones = false;
      await jrWaitlistOpen();
    });
    assert.equal(await page.$('[data-wait-close],#jrWaitSearch'), null);
    assert.doesNotMatch(await page.$eval('#jrModalBody', el => el.textContent), /HIDDEN/);
    await page.evaluate(() => { journal.data.journalAccess.showWaitlist = false; jrApplyPermissions(); });
    assert.equal(await page.$eval('#jrModalBody', el => el.textContent), '');
    await page.evaluate(async () => {
      jrClose(true);
      ME.role = 'admin';
      journal.data.journalAccess.showWaitlist = true;
      await jrWaitlistOpen();
    });
    await page.click('[data-wait-close]');
    await page.waitForFunction(() => document.getElementById('jrModalBody').textContent.includes('пуст'));
    assert.deepEqual(await page.evaluate(() => writes), [
      { url: 'waitlist', body: { date: '2026-12-28', staffId: 3, clientId: 5 } },
      { url: 'waitlist/close', body: { id: 8 } },
    ]);
    await page.evaluate(async () => {
      jrClose(true);
      let finish;
      window.jrApi = () => new Promise(resolve => { finish = resolve; });
      const pending = jrWaitlistOpen();
      jrClose(true);
      jrShowModal('Другое окно');
      finish({ entries: [{ id: 7, name: 'Late', staffId: 3 }] });
      await pending;
    });
    assert.doesNotMatch(await page.$eval('#jrModalBody', el => el.textContent), /Late/);
    assert.deepEqual(errors, []);
    console.log('PASS: day waitlist, search, add, close, read-only view, permission revocation and stale response');
  } finally { await browser.close(); }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
