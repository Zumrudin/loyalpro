'use strict';
// Synthetic staff acceptance: all requests intercepted; no DB, running app or external services.
// Run: node backend/scripts/economics-payroll-ui-e2e.js
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://payroll-synthetic.test';
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
const legacy = { id: 9, title: 'Прежняя схема', assigned: [], lines: [{ percent: 20, fixed_per_visit: 500, base: 'gross', services: [], categories: [] }] };
const dictionaries = { staff: [{ id: 1, name: 'Тестовый сотрудник' }], categories: [{ id: 1, title: 'Услуги тест' }],
  services: [{ id: 1, title: 'Тестовая процедура', category_id: 1 }], goodsCategories: [{ id: 1, title: 'Косметика тест' }],
  goods: [{ id: 1, title: 'Тестовый товар', category_id: 1 }] };
const detail = { item_type: 'service', title: '<img src=x onerror=alert(1)>', date: '2026-11-01', quantity: 2, base: 9000, pay: 1350,
  scheme_id: 9, line_idx: 0, pay_type: 'percent', percent: 15, abonement_applied: 9000, incomplete: true };

async function fixture(browser, role = 'owner') {
  const page = await browser.newPage(), errors = [], calls = [];
  let schemes = [structuredClone(legacy)], payrollReads = 0, syncResult = { complete: false, processed: 10, pending: 3, failed: 0 }, failSync = false;
  let payroll = { payroll_incomplete: true, unassigned_goods: 2, pending_goods_sales: 3, unresolved_goods_refunds: 4, rows: [
    { staff_name: 'Тестовый специалист', visits: 1, services_pay: 1350, goods_pay: 60, our_pay: 1410, yc_salary: 1500, diff: -90, payroll_incomplete: true, details: [detail] },
    { staff_name: 'Только продавец', visits: 0, services_pay: 0, goods_pay: 90, our_pay: 90, yc_salary: null, diff: null,
      details: [{ item_type: 'goods', title: 'Тестовый товар', quantity: null, base: 600, pay: 90, scheme_id: 9, line_idx: 1, pay_type: 'fixed', fixed_per_unit: 30 }] },
  ] };
  await page.setViewport({ width: 1440, height: 1000 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (url.origin !== origin) return request.abort();
    const reply = (data, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return request.respond({ status: 404 });
      return request.respond({ status: 200, contentType: mime[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file),
        headers: { 'content-security-policy': "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" } });
    }
    if (url.pathname === '/api/auth/me') return reply({ id: 1, name: 'Синтетический сотрудник', role, salon_id: 1 });
    if (!url.pathname.startsWith('/api/economics/')) return reply({});
    const method = request.method(), body = request.postData() ? JSON.parse(request.postData()) : undefined;
    calls.push({ path: url.pathname, method, body });
    if (!['owner', 'admin'].includes(role)) return reply({ error: 'Доступ закрыт' }, 403);
    if (url.pathname.endsWith('/dictionaries')) return reply(dictionaries);
    if (url.pathname.endsWith('/settings')) return reply({ settings: { payroll_multiplier: 1.3 } });
    if (url.pathname.endsWith('/services')) return reply({ services: [], summary: {} });
    if (url.pathname.endsWith('/pay-schemes') && method === 'GET') return reply({ schemes, assignments: [] });
    if (/\/pay-schemes(?:\/\d+)?$/.test(url.pathname) && method !== 'GET') {
      const saved = { id: 10, title: body.title, note: body.note, assigned: [], lines: body.lines.map(l => ({
        item_type: l.itemType, pay_type: l.payType, percent: l.percent, fixed_per_unit: l.fixedPerUnit, base: l.base,
        payroll_multiplier: l.payrollMultiplier, services: l.services, categories: l.categories, goods: l.goods, goods_categories: l.goodsCategories,
      })) };
      schemes = [legacy, saved]; return reply({ scheme: saved });
    }
    if (url.pathname.endsWith('/payroll-check')) { payrollReads++; return reply(payroll); }
    if (url.pathname.endsWith('/payroll-sync')) {
      await new Promise(resolve => setTimeout(resolve, 200));
      return failSync ? reply({ error: 'Синтетический сбой синхронизации' }, 503) : reply({ ...syncResult,
        refreshBefore: body.refreshBefore || (body.month === '2026-10' ? '2026-11-29T10:01:00.000Z' : '2026-11-29T10:00:00.000Z') });
    }
    return reply({});
  });
  return { page, errors, calls, reads: () => payrollReads, emptyPayroll: () => { payroll = { payroll_incomplete: true, unassigned_goods: 2, pending_goods_sales: 3, unresolved_goods_refunds: 4, rows: [] }; },
    completeSync: () => { syncResult = { complete: true, processed: 3, pending: 0, failed: 0 }; }, failSync: () => { failSync = true; } };
}
async function clickText(page, selector, text) {
  await page.$$eval(selector, (elements, text) => { const button = elements.find(e => e.textContent.trim() === text); if (!button) throw new Error('Missing control: ' + text); button.click(); }, text);
}
async function fill(page, selector, value) {
  await page.$eval(selector, (input, value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }, value);
}
async function waitText(page, selector, text) { await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), {}, selector, text); }

async function ownerChecks(context) {
  const { page, calls } = context;
  await page.goto(origin + '/#economics', { waitUntil: 'networkidle0' });
  await page.click('#ecoTabBtn-pay'); await page.waitForSelector('#ecoPcMonth');
  assert.equal(await page.$eval('#ecoPcMonth', element => element.value), new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date()).slice(0, 7));
  await clickText(page, '#ecoPay button', '+ Схема');
  assert.ok(await page.$('[data-eco-percent="0"]'));
  assert.equal(await page.$('[data-eco-fixed="0"]'), null);
  await fill(page, '#ecoSchTitle', 'Синтетическая схема');
  await fill(page, '[data-eco-percent="0"]', '15');
  await clickText(page, '#ecoSchemeForm button', '+ Линия');
  await page.select('[data-eco-item-type="1"]', 'goods');
  assert.ok(await page.$('#ecoPk-1-goods'));
  assert.equal(await page.$('#ecoPk-1-services'), null);
  assert.match(await page.$eval('#ecoPk-1-goods', e => e.textContent), /Косметика тест/);
  await page.select('[data-eco-pay-type="1"]', 'fixed');
  assert.equal(await page.$('[data-eco-percent="1"]'), null);
  await fill(page, '[data-eco-fixed="1"]', '30');
  await page.click('#ecoSchSave');
  await waitText(page, '#ecoPay', 'Синтетическая схема');
  const created = calls.find(x => x.method === 'POST' && x.path.endsWith('/pay-schemes')).body;
  assert.equal(created.lines[0].itemType, 'service');
  assert.equal(created.lines[0].payType, 'percent');
  assert.equal(created.lines[0].fixedPerUnit, 0);
  assert.equal(created.lines[1].itemType, 'goods');
  assert.equal(created.lines[1].payType, 'fixed');
  assert.equal(created.lines[1].percent, 0);
  assert.equal(created.lines[1].fixedPerUnit, 30);
  console.log('PASS explicit modes, per-unit fixed, isolated fallback namespaces and CSP event bindings');

  await page.$$eval('#ecoPay .eco-scheme', elements => elements.find(e => e.textContent.includes('Прежняя схема')).querySelector('button').click());
  await waitText(page, '#ecoSchemeForm', 'прежняя сумма автоматически не переносится');
  const beforeLegacySave = calls.filter(x => x.method === 'PUT').length;
  await page.click('#ecoSchSave'); await waitText(page, '#notif', 'выберите процент или фикс');
  assert.equal(calls.filter(x => x.method === 'PUT').length, beforeLegacySave);
  await page.select('[data-eco-pay-type="0"]', 'fixed');
  assert.equal(await page.$eval('[data-eco-fixed="0"]', e => e.value), '');
  await fill(page, '[data-eco-fixed="0"]', '250');
  await page.click('#ecoSchSave'); await waitText(page, '#ecoPay', 'фикс 250 ₽ за единицу');
  assert.equal(calls.find(x => x.method === 'PUT').body.lines[0].fixedPerUnit, 250);
  console.log('PASS legacy mixed line rejected until deliberate migration to per-unit rate');

  await clickText(page, '#ecoPay button', '+ Схема'); await fill(page, '#ecoSchTitle', 'Конфликт');
  await page.select('[data-eco-item-type="0"]', 'goods');
  await page.click('#ecoPk-0-goods input');
  await clickText(page, '#ecoSchemeForm button', '+ Линия'); await page.select('[data-eco-item-type="1"]', 'goods');
  await page.click('#ecoPk-1-goods input');
  const beforeConflictSave = calls.filter(x => x.method === 'POST').length;
  await page.click('#ecoSchSave'); await waitText(page, '#notif', 'Товар «Тестовый товар» стоит в линиях 1 и 2');
  assert.equal(calls.filter(x => x.method === 'POST').length, beforeConflictSave);
  await clickText(page, '#ecoSchemeForm button', 'Отмена');
  console.log('PASS duplicate goods rule is rejected before request');

  await fill(page, '#ecoPcMonth', '2026-11');
  await clickText(page, '#ecoPay button', 'Сверить');
  await waitText(page, '#ecoPcBody', 'Только продавец');
  const text = await page.$eval('#ecoPcBody', e => e.textContent);
  for (const expected of ['Услуги', 'Косметика', 'Общая зарплата', '1 410 ₽', 'Расчёт неполный', 'Итог предварительный', 'Продажи без указанного продавца: 2', 'Продажи товаров, требующие проверки: 3', 'Возвраты товаров, требующие проверки: 4']) assert.ok(text.includes(expected), expected);
  await page.click('#ecoPcBody details summary');
  await waitText(page, '#ecoPcBody', 'абонемент: 9 000 ₽');
  assert.equal(await page.$('#ecoPcBody img'), null);
  assert.doesNotMatch(await page.$eval('#ecoPcBody', e => e.textContent), /неподтверждённая база в зарплату не включена/);
  assert.equal(await page.$eval('#ecoPcBody details:nth-of-type(1)', e => e.querySelector('tbody tr td:nth-child(4)').textContent.includes('9 000 ₽')), true);
  assert.equal(await page.$$eval('#ecoPcBody details', elements => elements[1].querySelector('tbody tr td:nth-child(4)').textContent), '—');
  assert.equal(await page.$$eval('#ecoPcBody details', elements => elements[1].querySelector('tbody tr td:nth-child(3)').textContent), '—');
  assert.ok(await page.$eval('#ecoPcBody details', e => e.open));
  assert.match(await page.$eval('#ecoPcBody', e => e.textContent), /Схема #9, линия 1/);
  console.log('PASS service/goods/total payroll, sales-only staff, escaped expandable details, abonement base and warnings');

  const readsBeforeSync = context.reads();
  await page.$eval('#ecoPcSync', e => { e.click(); e.click(); });
  assert.equal(await page.$eval('#ecoPcSync', e => e.disabled), true);
  await waitText(page, '#ecoPcSyncStatus', 'повторите обновление');
  assert.equal(calls.filter(x => x.path.endsWith('/payroll-sync')).length, 1);
  assert.deepEqual(calls.find(x => x.path.endsWith('/payroll-sync')).body, { month: '2026-11' });
  await page.waitForFunction(() => !document.getElementById('ecoPcSync').disabled);
  assert.equal(context.reads(), readsBeforeSync + 1);
  await fill(page, '#ecoPcMonth', '2026-10'); await page.click('#ecoPcSync');
  await waitText(page, '#ecoPcSyncStatus', 'За 2026-10:');
  await page.waitForFunction(() => !document.getElementById('ecoPcSync').disabled);
  assert.deepEqual(calls.filter(x => x.path.endsWith('/payroll-sync'))[1].body, { month: '2026-10' });
  await fill(page, '#ecoPcMonth', '2026-11');
  context.completeSync(); await page.click('#ecoPcSync'); await waitText(page, '#ecoPcSyncStatus', 'Обновление завершено.');
  await page.waitForFunction(() => !document.getElementById('ecoPcSync').disabled);
  assert.deepEqual(calls.filter(x => x.path.endsWith('/payroll-sync'))[2].body, { month: '2026-11', refreshBefore: '2026-11-29T10:00:00.000Z' });
  await fill(page, '#ecoPcMonth', '2026-10'); await page.click('#ecoPcSync');
  await waitText(page, '#ecoPcSyncStatus', 'За 2026-10:');
  await page.waitForFunction(() => !document.getElementById('ecoPcSync').disabled);
  assert.deepEqual(calls.filter(x => x.path.endsWith('/payroll-sync'))[3].body, { month: '2026-10', refreshBefore: '2026-11-29T10:01:00.000Z' });
  await fill(page, '#ecoPcMonth', '2026-11');
  context.failSync(); await page.click('#ecoPcSync'); await waitText(page, '#ecoPcSyncStatus', 'Ошибка обновления');
  assert.equal(await page.$eval('#ecoPcSync', e => e.disabled), false);
  assert.deepEqual(calls.filter(x => x.path.endsWith('/payroll-sync'))[4].body, { month: '2026-11' });
  console.log('PASS bounded one-click sync, duplicate-click prevention, per-month continuation tokens, token clearing after completion, refreshed payroll and retry after error');

  context.emptyPayroll(); await clickText(page, '#ecoPay button', 'Сверить'); await waitText(page, '#ecoPcBody', 'За месяц нет визитов и продаж');
  assert.match(await page.$eval('#ecoPcBody', e => e.textContent), /Итог предварительный/);
  assert.match(await page.$eval('#ecoPcBody', e => e.textContent), /Продажи без указанного продавца: 2/);
  assert.match(await page.$eval('#ecoPcBody', e => e.textContent), /Продажи товаров, требующие проверки: 3/);
  assert.match(await page.$eval('#ecoPcBody', e => e.textContent), /Возвраты товаров, требующие проверки: 4/);
  await page.setViewport({ width: 390, height: 844 });
  await clickText(page, '#ecoPay button', '+ Схема');
  await page.select('[data-eco-item-type="0"]', 'goods');
  await page.select('[data-eco-pay-type="0"]', 'fixed');
  const outside = await page.$$eval('#ecoSchemeForm input, #ecoSchemeForm select', elements => elements.filter(e => {
    const r = e.getBoundingClientRect(), box = e.closest('.card').getBoundingClientRect(); return r.right > box.right + 1 || r.left < box.left - 1;
  }).length);
  assert.equal(outside, 0, 'Editor controls fit the mobile card');
  console.log('PASS global incomplete empty report and 390px editor layout');
}
async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const context = await fixture(browser); await ownerChecks(context); assert.deepEqual(context.errors, []); await context.page.close();
    const cashier = await fixture(browser, 'admin_cashier');
    await cashier.page.goto(origin + '/#economics', { waitUntil: 'networkidle0' });
    assert.equal(cashier.calls.length, 0, 'Cashier must not request economics');
    assert.deepEqual(cashier.errors, []); await cashier.page.close();
    console.log('PASS cashier does not load economics API');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
