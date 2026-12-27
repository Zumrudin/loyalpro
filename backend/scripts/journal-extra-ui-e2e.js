'use strict';
// Serve the real staff assets and synthetic journal responses in Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');

const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://journal-extra.test';
const date = '2030-04-02';
const capabilities = { canEdit: true, canViewPhones: false, canUseClientTools: false };
const staff = [{ id: 11, name: 'Тестовый специалист', working: true, workRanges: [{ start: 600, end: 1140 }] }];
const services = [{ id: 1001, yclientsId: 1001, title: 'Тестовая услуга', staffIds: [11], duration: 60, priceMin: 1500, cost: 1500 }];
const resources = [
  { id: 31, title: 'Аппарат А' },
  { id: 32, title: 'Аппарат Б' },
  { id: 33, title: 'Аппарат В' },
];
const labels = [{ id: 41, title: 'Тестовая метка', color: '#f4a0a0' }];
const comment = 'Изменённый тестовый комментарий';
const customColor = '#c5e384';

async function main() {
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const errors = [], external = [], unexpectedWrites = [], saves = [];
    let record = {
      id: 101, staffId: 11, clientName: 'Тестовый клиент', date, time: '11:00', duration: 60,
      attendance: 0, comment: 'Исходный тестовый комментарий', resourceInstanceIds: [31], labels: [],
      servicesVersion: 'a'.repeat(64), services: [{ ...services[0], quantity: 1, unitPrice: 1500 }],
      paymentSummary: { due: 1500, paidConfirmed: 0 }, capabilities,
    };
    await page.setViewport({ width: 1440, height: 960 });
    await page.emulateTimezone('Europe/Moscow');
    page.setDefaultTimeout(5000);
    await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
    page.on('pageerror', error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url().startsWith('data:')) return request.continue();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        external.push(url.origin);
        return request.abort();
      }
      const send = (body, contentType = 'application/json') => request.respond({
        status: 200, contentType, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      });
      if (!url.pathname.startsWith('/api/')) {
        const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
        if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return request.respond({ status: 404 });
        const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
        return send(fs.readFileSync(file), types[path.extname(file)] || 'application/octet-stream');
      }
      if (request.method() !== 'GET') {
        if (url.pathname !== '/api/journal/sessions' || request.method() !== 'POST') {
          unexpectedWrites.push(`${request.method()} ${url.pathname}`);
          return request.abort();
        }
        const body = JSON.parse(request.postData());
        saves.push(body);
        if (body.create) {
          if (body.create.duration_minutes > 60 && !body.create.confirm_overlap) {
            return request.respond({ status: 409, contentType: 'application/json',
              body: JSON.stringify({ code: 'RECORD_OVERLAP', error: 'Пересечение со следующей записью' }) });
          }
          return send({ recordId: -101 });
        }
        record = {
          ...record,
          comment: body.edit?.comment,
          resourceInstanceIds: body.edit?.resourceInstanceIds,
          labels: labels.filter(label => body.edit?.labelIds?.includes(label.id)),
          customColor: body.edit?.customColor,
        };
        return send({ recordId: record.id });
      }
      if (url.pathname === '/api/auth/me') return send({ id: 1, role: 'owner', name: 'Тестовый сотрудник', salon_id: 1 });
      if (url.pathname === '/api/journal/day') return send({ date: url.searchParams.get('date'), staff, records: [record], services, serviceSource: 'internal', labels, resources, capabilities });
      if (url.pathname === '/api/journal/slots') return send({ slots: ['14:00'], duration: 60 });
      if (url.pathname === '/api/journal/day-summary') return send({ total: 1500, clientCount: 1, capabilities });
      if (url.pathname === '/api/journal/records/101') return send(record);
      if (url.pathname === '/api/stock/dictionaries') return send({ storages: [] });
      if (url.pathname === '/api/stock/records/101/goods') return send({ lines: [], total: 0, paid: 0 });
      return send({});
    });

    await page.goto(`${origin}/#journal`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.evaluate(async selectedDate => {
      document.getElementById('jrDate').value = selectedDate;
      await loadJournal();
    }, date);
    await page.locator('.jr-visit').click();
    await page.waitForSelector('#jrModal[open] #jrExtraOpen', { visible: true });
    assert.equal(await page.$eval('#jrSaveChanges', el => el.disabled), true);
    assert.equal(await page.$eval('#jrCommentEdit', el => el.value), record.comment);
    const modal = await page.$('#jrModal');

    await page.locator('#jrExtraOpen').click();
    await page.waitForSelector('#jrExtraPanel', { visible: true });
    assert.equal(await modal.evaluate(el => el.open && el.contains(document.getElementById('jrExtraPanel'))), true);
    await page.waitForSelector('#jrExtraMain .jr-state-pill', { hidden: true });
    assert.equal(await page.$eval('#jrExtraOpen', el => el.getAttribute('aria-expanded')), 'true');
    assert.equal(await page.$eval('#jrExtraPanel', el => {
      const panel = el.getBoundingClientRect();
      const left = document.querySelector('.jr-booking-side').getBoundingClientRect();
      const right = document.querySelector('aside.jr-booking-client').getBoundingClientRect();
      return panel.left >= left.right - 1 && panel.right <= right.left + 1;
    }), true, 'Expanded fields must occupy the center column between the side panels');

    await page.$eval('#jrExtraPanel', async panel => {
      const transitions = panel.getAnimations();
      if (getComputedStyle(panel).animationName !== 'jr-extra-enter') throw new Error('Missing opening animation');
      await Promise.allSettled(transitions.map(animation => animation.finished));
    });
    await page.screenshot({ path: '/tmp/jr-extra-default.png' });
    const resource = '#jrExtraResources select[data-jr-resource]';
    assert.equal(await page.$eval(resource, el => el.value), '31');
    for (const { id, title } of resources) {
      assert.equal(await page.$eval(`${resource} option[value="${id}"]`, el => el.textContent.trim()), title);
    }
    await page.select(resource, '32');
    await page.locator('#jrExtraResourceAdd').click();
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, resource);
    const rows = await page.$$(resource);
    await rows[1].select('33');
    await page.locator('#jrExtraLabels summary').click();
    await page.locator('#jrExtraLabels [data-label="41"]').click();
    await page.locator('#jrExtraColor summary').click();
    await page.locator(`#jrExtraColor [data-color="${customColor}"]`).click();
    await page.locator('#jrExtraComment').fill(comment);
    for (const key of ['resourceInstanceIds', 'labelIds', 'customColor']) {
      await page.locator(`[data-jr-extra-pin="${key}"]`).click();
    }
    assert.deepEqual(await page.$$eval('#jrPinnedFields select', els => els.map(el => el.selectedOptions[0].textContent)), ['Аппарат Б', 'Аппарат В']);
    assert.match(await page.$eval('#jrPinnedFields [data-jr-extra-labels] summary', el => el.textContent), /Тестовая метка/);
    assert.match(await page.$eval('#jrPinnedFields [data-jr-extra-color] summary', el => el.textContent), /Зелёный/);

    await page.locator('#jrExtraClose').click();
    await page.waitForSelector('#jrExtraPanel', { hidden: true });
    await page.waitForSelector('#jrExtraMain .jr-state-pill', { visible: true });
    assert.equal(await modal.evaluate(el => el.open), true, 'Closing the panel must keep the appointment open');
    assert.equal(await page.$eval('#jrExtraOpen', el => el.getAttribute('aria-expanded')), 'false');
    assert.equal(await page.$eval('#jrCommentEdit', el => el.value), comment);
    assert.equal(await page.$eval('#jrSaveChanges', el => el.disabled), false);
    assert.equal(saves.length, 0, 'Closing expanded fields must keep the changes in the draft');

    await page.locator('#jrExtraOpen').click();
    await page.waitForSelector('#jrExtraPanel', { visible: true });
    assert.equal(await page.$eval('#jrExtraComment', el => el.value), comment);
    assert.deepEqual(await page.$$eval(resource, els => els.map(el => el.value)), ['32', '33']);
    assert.equal(await page.$eval('#jrExtraLabels [data-label="41"]', el => el.checked), true);
    assert.equal(await page.$eval(`#jrExtraColor [data-color="${customColor}"]`, el => el.classList.contains('is-current')), true);
    await page.$eval('#jrExtraPanel', panel => Promise.allSettled(panel.getAnimations().map(animation => animation.finished)));
    await page.$eval('.jr-booking-side', el => { el.scrollTop = 0; });
    await page.screenshot({ path: '/tmp/jr-extra-preview.png' });

    await page.locator('#jrSaveChanges').click();
    await page.waitForFunction(() => !document.getElementById('jrModal').open);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].recordId, record.id);
    assert.deepEqual(saves[0].edit, {
      resourceInstanceIds: [32, 33], labelIds: [41], customColor, comment,
      servicesVersion: record.servicesVersion,
    });

    await page.setViewport({ width: 390, height: 844 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await page.evaluate(() => jrOpen(101));
    if (await page.$('#jrMobileRecordTools')) await page.locator('#jrMobileRecordTools').click();
    await page.locator('#jrExtraOpen').click();
    await page.waitForSelector('#jrExtraPanel', { visible: true });
    assert.equal(await page.$eval('#jrExtraPanel', el =>
      !el.getAnimations().length && el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().top >= -1), true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#jrExtraPanel', { hidden: true });
    assert.equal(await page.$eval('#jrModal', el => el.open), true);
    await page.evaluate(() => jrClose(true));
    await page.setViewport({ width: 1440, height: 960 });
    await page.locator('#jrMoreBtn').click();
    await page.locator('#jrNew').click();
    await page.waitForSelector('#jrForm #jrExtraOpen:not(:disabled)', { visible: true });
    const columns = await page.$eval('#jrForm', form =>
      ['.jr-booking-side', '.jr-booking-main', '.jr-booking-client'].map(selector => {
        const { left, right, width } = form.querySelector(selector).getBoundingClientRect();
        return { left, right, width };
      }));
    const [schedule, servicesColumn, client] = columns;
    assert.ok(columns.every(column => column.width > 0) &&
      schedule.right <= servicesColumn.left && servicesColumn.right <= client.left,
    'Desktop create form must show the schedule on the left, services in the middle and client on the right');
    await page.select('#jrStaff', '11');
    await page.locator('#jrQuickServices [data-service-id="1001"]').click();
    await page.waitForSelector('#jrTime:not(:disabled)');
    await page.select('#jrTime', '14:00');
    await page.screenshot({ path: '/tmp/jr-create-entry.png' });
    await page.locator('#jrExtraOpen').click();
    await page.waitForSelector('#jrExtraPanel', { visible: true });
    const slots = page.waitForRequest(req => new URL(req.url()).searchParams.get('resourceInstanceIds') === '33');
    await page.select(resource, '33');
    await slots;
    await page.locator('#jrExtraLabels summary').click();
    await page.locator('#jrExtraLabels [data-label="41"]').click();
    await page.locator('#jrExtraLabels summary').click();
    await page.locator('#jrExtraColor summary').click();
    await page.locator(`#jrExtraColor [data-color="${customColor}"]`).click();
    await page.locator('#jrExtraComment').fill(comment);
    await page.locator('#jrExtraClose').click();
    assert.deepEqual(await page.evaluate(() => {
      const { resourceInstanceIds, customColor, comment } = jrFormDraft(null);
      return { resourceInstanceIds, customColor, comment };
    }), { resourceInstanceIds: [33], customColor, comment });
    assert.equal(saves.length, 1, 'Creating a draft must not submit a session');
    await page.locator('#jrName').fill('Тест');
    // Keep the synthetic submission isolated from client lookups and personal data.
    await page.$eval('#jrPhone', input => { input.value = 'test'; });
    await page.waitForSelector('#jrApply:not(:disabled)');
    const setEnd = time => page.$eval('#jrEndTime', (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, time);
    assert.equal(await page.$eval('#jrEndTime', input => input.value), '15:00');
    await setEnd('14:45');
    await page.waitForSelector('#jrTime:not(:disabled)');
    assert.equal(await page.evaluate(() => jrFormDraft(null).duration_minutes), 45);
    await setEnd('15:15');
    await page.locator('#jrApply').click();
    await page.locator('.jr-overlap-dialog button[value=reject]').click();
    assert.equal(saves.length, 2);
    assert.equal(await page.$eval('#jrEndTime', input => input.value), '15:15');
    await setEnd('15:30');
    await page.locator('#jrApply').click();
    await page.locator('.jr-overlap-dialog button[value=confirm]').click();
    await page.waitForFunction(() => !document.getElementById('jrModal').open);
    assert.equal(saves.length, 4);
    const created = saves[3].create;
    assert.equal(created.confirm_overlap, true);
    assert.equal(created.duration_minutes, 90);
    assert.equal(created.time, '14:00');
    assert.deepEqual(created.serviceIds, [1001]);
    assert.deepEqual(created.resourceInstanceIds, [33]);
    assert.deepEqual(created.labelIds, [41]);
    assert.equal(created.customColor, customColor);
    assert.equal(created.comment, comment);
    assert.deepEqual(unexpectedWrites, []);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log('PASS: expanded appointment fields in the center column, pinned fields, draft preservation, synthetic session save and create-form draft.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
