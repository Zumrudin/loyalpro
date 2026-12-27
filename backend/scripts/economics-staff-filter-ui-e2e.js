'use strict';
// Chromium acceptance against the staff SPA and a synthetic, read-only API.
// node backend/scripts/economics-staff-filter-ui-e2e.js
// Set ECON_ASSET_ROOT for another frontend directory or BASE_URL for deployed static assets.
// Set ECON_SHOTS to save the filtered desktop and mobile views.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { aggregate, summary } = require('../services/economics/calc');

const origin = 'https://economics-synthetic.test';
const frontend = path.resolve(process.env.ECON_ASSET_ROOT || path.join(__dirname, '../../frontend'));
const baseUrl = process.env.BASE_URL ? new URL(process.env.BASE_URL) : null;
const remoteAssets = new Map();
const shots = process.env.ECON_SHOTS;
const csp = "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
const mime = {
  '.css': 'text/css', '.html': 'text/html', '.ico': 'image/x-icon', '.js': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
};
const apiPrefix = '/api/economics/';
const servicesPath = apiPrefix + 'services';
const staffOptions = [
  { id: 3, name: 'Тестовый Альфа <b>текст</b>', is_active: true },
  { id: 16, name: 'Тестовый Бета', is_active: true },
  { id: 27, name: 'Тестовый Архив', is_active: false },
  { id: 81, name: 'Тестовый Без визитов', is_active: true },
];
const settings = { payroll_multiplier: 1.3, allocation_driver: 'minutes' };
const costBasis = { fixedTotal: 12500, equipmentTotal: 3000, capacityMinutes: 600, driver: 'minutes' };
const serviceTitles = { 101: 'Тестовая общая услуга', 102: 'Тестовая архивная услуга', 103: 'Тестовая услуга без сотрудника' };
const rows = [
  { record: 1, service: 101, staff: 3, revenue: 11000 },
  { record: 2, service: 101, staff: 16, revenue: 7000 },
  { record: 3, service: 101, staff: 27, revenue: 2000 },
  { record: 4, service: 102, staff: 27, revenue: 1000 },
  { record: 5, service: 103, staff: null, revenue: 900 },
].map(({ record, service, staff, revenue }) => ({
  record_id: record, service_yc_id: service, service_title: serviceTitles[service],
  staff_yc_id: staff, staff_name: staffOptions.find(option => option.id === staff)?.name || null,
  price: revenue, first_cost: revenue, revenue, contribution: revenue - 300,
  doctor_cost: 200, materials_used: 100, overhead: 2500, equipment_cost: 600,
  operating_profit: revenue - 3400, minutes: 60, has_consumables: true, has_tech_card: true, no_price_goods: [],
}));

function displaySummary(entries, from) {
  const costContext = entries === rows ? costBasis : {
    fixedTotal: entries.reduce((total, row) => total + row.overhead, 0),
    equipmentTotal: entries.reduce((total, row) => total + row.equipment_cost, 0),
    driver: costBasis.driver,
  };
  const result = summary(entries, costContext);
  if (entries !== rows) for (const key of ['rate_minute_fact', 'rate_minute_capacity', 'capacity_minutes', 'idle_cost']) delete result[key];
  result.warnings = entries.some(row => row.staff_yc_id === 16)
    ? [{ type: 'overrun', service_title: 'Тестовое предупреждение Беты', visit_date: from, staff_name: staffOptions[1].name, fact: 600, norm: 100 }]
    : [];
  if (entries === rows) result.warnings.unshift({ type: 'sync_gap', days: [from], visits: 1 });
  return result;
}

function reportReply(url, staffIds, pathId) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const ids = staffIds ? staffIds.split(',').map(Number) : [];
  const scoped = !staffIds ? rows : rows.filter(row => staffIds.split(',').includes(String(row.staff_yc_id)));
  const makeStaffGroups = entries => aggregate(entries, row => row.staff_yc_id, row => row.staff_name);
  if (pathId) {
    const entries = scoped.filter(row => row.service_yc_id === pathId);
    const [service] = aggregate(entries, row => row.service_yc_id, row => row.service_title);
    if (!service) return { status: 404, data: { error: 'Услуга без визитов в периоде' } };
    return { data: { from, to, staffIds: ids, service, byStaff: makeStaffGroups(entries), visits: entries.map(row => ({ ...row, visit_date: from })), settings } };
  }
  const services = aggregate(scoped, row => row.service_yc_id, row => row.service_title);
  const byServiceStaff = aggregate(scoped, row => `${row.service_yc_id}|${row.staff_yc_id}`, row => `${row.service_title} — ${row.staff_name}`)
    .map(group => ({ ...group, service_yc_id: Number(group.key.split('|')[0]), staff_yc_id: Number(group.key.split('|')[1]) || null }));
  return { data: {
    from, to, services, byServiceStaff,
    staffIds: ids,
    byStaff: makeStaffGroups(scoped).map(group => ({ ...group, staff_yc_id: group.key })),
    staffOptions, settings, summary: displaySummary(scoped, from),
    salonContext: { ...displaySummary(rows, from), warnings: [{ type: 'sync_gap', days: [from], visits: 1 }] },
  } };
}

async function staticReply(url) {
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  const contentType = mime[path.extname(file)];
  const staticPath = /^(?:\/(?:css|fonts|img|js|vendor)\/[\w./-]+|\/(?:index\.html|favicon-[\d]+\.png|apple-touch-icon\.png|manifest\.webmanifest))$/;
  if (!contentType || !staticPath.test(file)) return { status: 404 };
  if (baseUrl) {
    const assetPath = url.pathname === '/' ? '/' : file + url.search;
    if (!remoteAssets.has(assetPath)) remoteAssets.set(assetPath, readRemoteAsset(assetPath, contentType));
    return remoteAssets.get(assetPath);
  }
  const candidate = path.resolve(frontend, '.' + file);
  if (!candidate.startsWith(frontend + path.sep)) return { status: 404 };
  try {
    return { status: 200, contentType, body: await fs.readFile(candidate), headers: { 'content-security-policy': csp } };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 404 };
    throw error;
  }
}

async function readRemoteAsset(assetPath, contentType) {
  const response = await fetch(new URL(assetPath, baseUrl), { redirect: 'error', signal: AbortSignal.timeout(15000) });
  return { status: response.status, contentType: response.headers.get('content-type') || contentType,
    body: Buffer.from(await response.arrayBuffer()), headers: { 'content-security-policy': response.headers.get('content-security-policy') || csp } };
}

async function fixture(browser, role = 'owner', width = 1440) {
  const page = await browser.newPage();
  const calls = [];
  const errors = [];
  const plans = [];
  page.setDefaultTimeout(10000);
  await page.setViewport({ width, height: 900, isMobile: width < 500, hasTouch: width < 500 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on('pageerror', error => errors.push(error.message));
  // Return from the interception callback so Puppeteer can notify waitForRequest
  // while a synthetic response is still held by the race scenario.
  page.on('request', request => { void respondTo(request); });
  async function respondTo(request) {
    const url = new URL(request.url());
    try {
      if (url.origin !== origin) return await request.abort();
      const method = request.method();
      const reply = (data, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (!url.pathname.startsWith('/api/')) return method === 'GET' ? await request.respond(await staticReply(url)) : await request.abort();
      if (url.pathname === '/api/auth/me') return await reply({ id: 1, name: 'Тестовый пользователь', role, salon_id: 1 });
      if (!url.pathname.startsWith(apiPrefix)) return await reply({});
      const staffIds = url.searchParams.get('staff_ids');
      const call = { path: url.pathname, staffIds, from: url.searchParams.get('from'), to: url.searchParams.get('to'), method };
      calls.push(call);
      if (!['owner', 'admin'].includes(role)) return await reply({ error: 'Доступ закрыт' }, 403);
      if (method !== 'GET') return await reply({ error: 'Только синтетические чтения' }, 405);
      if (url.pathname === apiPrefix + 'goods') return await reply({ goods: [] });
      const pathId = Number(url.pathname.match(/^\/api\/economics\/services\/(\d+)$/)?.[1]);
      if (url.pathname !== servicesPath && !pathId) return await reply({ error: 'Неизвестный тестовый запрос' }, 404);
      const planIndex = plans.findIndex(plan => plan.match(call));
      const plan = planIndex === -1 ? null : plans.splice(planIndex, 1)[0];
      if (plan?.hold) await plan.hold;
      const { data, status } = plan?.result || reportReply(url, staffIds, pathId);
      return await reply(data, status);
    } catch (error) {
      errors.push(`${url.pathname}: ${error.message}`);
      if (!request.isInterceptResolutionHandled()) await request.abort().catch(abortError => errors.push(abortError.message));
    }
  }
  return {
    page, calls, errors,
    failNext: (match, message) => plans.push({ match, result: { status: 503, data: { error: message } } }),
    holdNext(match, result) {
      let release;
      const hold = new Promise(resolve => { release = resolve; });
      plans.push({ match, hold, result });
      return release;
    },
  };
}

async function waitText(page, selector, text) {
  try {
    await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.includes(text), {}, selector, text);
  } catch (error) {
    throw new Error(`Missing ${JSON.stringify(text)} in ${selector}`, { cause: error });
  }
}

async function waitRequest(page, trigger, pathname, staffIds) {
  return Promise.all([
    page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === pathname && url.searchParams.get('staff_ids') === staffIds;
    }).catch(error => { throw new Error(`Missing GET ${pathname} (staff_ids=${staffIds})`, { cause: error }); }),
    trigger(),
  ]);
}

async function completeResponse(page, release, pathname, staffIds) {
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === pathname && url.searchParams.get('staff_ids') === staffIds;
    }),
    release(),
  ]);
  await response.buffer();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openFilter(page) {
  const button = '#ecoStaffFilterButton';
  if (await page.$eval(button, element => element.getAttribute('aria-expanded')) !== 'true') await page.click(button);
  await page.waitForSelector('#ecoStaffSearch', { visible: true });
}

async function setSearch(page, value) {
  await page.$eval('#ecoStaffSearch', (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

// Some transitions immediately follow the detail panel's smooth scrolling.
function activate(page, selector) { return page.$eval(selector, element => element.click()); }

function staffOption(id) { return `#ecoStaffOptions input[type="checkbox"][value="${id}"]`; }

async function chooseStaff(page, ids, expected) {
  await openFilter(page);
  await setSearch(page, '');
  for (const id of ids) await activate(page, staffOption(id));
  const checked = await page.$$eval('#ecoStaffOptions input:checked', inputs => inputs.map(input => Number(input.value)).sort((a, b) => a - b).join(','));
  assert.equal(checked, expected);
  await waitRequest(page, () => activate(page, '#ecoStaffApply'), servicesPath, expected);
}

const firstService = '#ecoServices tr.eco-row';
const firstServiceCell = `${firstService} td:first-child`;
const detailPath = `${servicesPath}/101`;
const isList = call => call.path === servicesPath;
const isDetail = call => call.path.startsWith(servicesPath + '/');

async function gotoEconomics(page) {
  await page.goto(origin + '/#economics', { waitUntil: 'networkidle0' });
}

async function screenshot(page, name) {
  if (shots) await page.screenshot({ path: path.join(shots, `economics-staff-${name}.png`) });
}

async function ownerChecks({ page, calls, failNext, holdNext }) {
  await gotoEconomics(page);
  await waitText(page, '#ecoSummary', '21 900 ₽');
  assert.deepEqual(calls.filter(isList).map(call => call.staffIds), [null]);
  assert.equal(await page.$$eval(firstService, elements => elements.length), 3);
  await waitText(page, '#ecoWarnings', 'Тестовое предупреждение Беты');
  assert.equal(await page.$eval('#ecoSalonContext', element => element.hidden), true);
  await waitText(page, '#ecoStaffFilterButton', 'Все сотрудники');

  await openFilter(page);
  await setSearch(page, 'АРХИВ');
  assert.equal(await page.$$eval('#ecoStaffOptions input', inputs => inputs.length), 1);
  await page.click(staffOption(27));
  await setSearch(page, 'нет такого имени');
  assert.equal(await page.$$eval('#ecoStaffOptions input', inputs => inputs.length), 0);
  await setSearch(page, 'альфа');
  assert.equal(await page.$('#ecoStaffOptions b'), null);
  await waitText(page, '#ecoStaffOptions', '<b>текст</b>');
  await page.click(staffOption(3));
  await setSearch(page, 'архив');
  assert.equal(await page.$eval(staffOption(27), input => input.checked), true);
  assert.deepEqual(calls.filter(isList).map(call => call.staffIds), [null]);
  await waitRequest(page, () => page.click('#ecoStaffApply'), servicesPath, '3,27');
  await waitText(page, '#ecoSummary', '14 000 ₽');
  await waitText(page, '#ecoStaffFilterButton', 'Выбрано: 2');
  assert.equal(await page.$$eval(firstService, elements => elements.length), 2);
  assert.doesNotMatch(await page.$eval('#ecoWarnings', element => element.textContent), /предупреждение Беты/);
  assert.equal(await page.$eval('#ecoStaffBreakdown', element => element.open), true);
  assert.match(await page.$eval('#ecoByStaff', element => element.textContent), /Тестовый Архив/);
  assert.doesNotMatch(await page.$eval('#ecoByStaff', element => element.textContent), /Тестовый Бета/);
  await page.waitForSelector('#ecoSalonContext', { visible: true });
  await waitText(page, '#ecoSalonContext', 'По всему салону');
  await waitText(page, '#ecoSalonContext', '6 250 ₽');
  await waitText(page, '#ecoSalonContext [data-eco-salon-warnings]', 'Списания не загружены за 1 день');
  assert.doesNotMatch(await page.$eval('#ecoSummary', element => element.textContent), /Ставка минуты/);
  await screenshot(page, 'desktop');
  console.log('PASS default all staff, escaped searchable options, persisted draft and sorted multi-selection, scoped totals and salon expenses');

  await waitRequest(page, () => page.click(firstServiceCell), detailPath, '3,27');
  await waitText(page, '#ecoDetail', 'Тестовая общая услуга');
  const detailTables = await page.$$eval('#ecoDetail table', tables => tables.map(table => table.textContent));
  const byStaff = await page.$eval('#ecoDetail [data-eco-detail-staff]', table => table.textContent);
  const visits = detailTables.find(table => table.startsWith('Дата'));
  for (const table of [byStaff, visits]) {
    assert.match(table, /Тестовый Альфа <b>текст<\/b>/);
    assert.match(table, /Тестовый Архив/);
    assert.doesNotMatch(table, /Тестовый Бета/);
  }
  assert.equal(await page.$('#ecoDetail b'), null);
  const filteredCall = calls.filter(isList).at(-1);
  assert.deepEqual(calls.filter(isDetail).at(-1), { ...filteredCall, path: detailPath });

  const previousMonth = '#ecoPeriod [data-preset="prev-month"]';
  const [periodRequest] = await waitRequest(page, () => activate(page, previousMonth), servicesPath, '3,27');
  const previousMonthFrom = new URL(periodRequest.url()).searchParams.get('from');
  assert.notEqual(previousMonthFrom, filteredCall.from);
  await waitText(page, '#ecoSummary', '14 000 ₽');
  assert.equal(await page.$eval('#ecoDetail', element => element.textContent), '');
  console.log('PASS filtered service detail and matching query; period change preserves selection and closes detail');

  await chooseStaff(page, [3, 27, 81], '81');
  await waitText(page, '#ecoServices', 'У выбранных сотрудников нет состоявшихся визитов');
  assert.equal(await page.$$eval(firstService, elements => elements.length), 0);
  await openFilter(page);
  assert.equal(await page.$eval(staffOption(27), input => input.checked), false);
  failNext(isList, 'Тестовый сбой отчёта <b>текст</b>');
  await waitRequest(page, () => page.click('#ecoStaffReset'), servicesPath, null);
  await waitText(page, '#ecoServices', 'Тестовый сбой отчёта <b>текст</b>');
  assert.equal(await page.$('#ecoServices b'), null);
  assert.equal(await page.$eval('#ecoSummary', element => element.textContent), '');
  assert.equal(await page.$eval('#ecoSalonContext', element => element.hidden), true);
  await waitRequest(page, () => page.click('[data-eco-retry-services]'), servicesPath, null);
  await waitText(page, '#ecoSummary', '21 900 ₽');
  await waitText(page, '#ecoStaffFilterButton', 'Все сотрудники');
  assert.equal(calls.filter(isList).at(-1).from, previousMonthFrom);
  console.log('PASS empty selection result, reset omits staff_ids, recoverable report error and retry');

  const releaseOlderList = holdNext(call => isList(call) && call.staffIds === '3');
  await chooseStaff(page, [3], '3');
  await chooseStaff(page, [3, 27], '27');
  await waitText(page, '#ecoSummary', '3 000 ₽');
  await completeResponse(page, releaseOlderList, servicesPath, '3');
  assert.match(await page.$eval('#ecoSummary', element => element.textContent), /3 000 ₽/);
  assert.doesNotMatch(await page.$eval('#ecoSummary', element => element.textContent), /11 000 ₽/);

  const releaseOlderError = holdNext(call => isList(call) && call.staffIds === '3,27', {
    status: 503, data: { error: 'Устаревший синтетический сбой' },
  });
  await chooseStaff(page, [3], '3,27');
  await chooseStaff(page, [3], '27');
  await chooseStaff(page, [3], '3,27');
  await waitText(page, '#ecoSummary', '14 000 ₽');
  await completeResponse(page, releaseOlderError, servicesPath, '3,27');
  assert.match(await page.$eval('#ecoSummary', element => element.textContent), /14 000 ₽/);
  await chooseStaff(page, [3], '27');
  await waitText(page, '#ecoSummary', '3 000 ₽');

  const releaseOldDetail = holdNext(call => call.path === detailPath && call.staffIds === '27');
  await waitRequest(page, () => activate(page, firstServiceCell), detailPath, '27');
  await waitRequest(page, () => activate(page, `${firstService}:nth-child(2) td:first-child`), `${servicesPath}/102`, '27');
  await waitText(page, '#ecoDetail', 'Тестовая архивная услуга');
  await completeResponse(page, releaseOldDetail, detailPath, '27');
  assert.match(await page.$eval('#ecoDetail', element => element.textContent), /Тестовая архивная услуга/);
  assert.doesNotMatch(await page.$eval('#ecoDetail', element => element.textContent), /Тестовая общая услуга/);

  const releaseOldFilterDetail = holdNext(call => call.path === detailPath && call.staffIds === '27');
  await waitRequest(page, () => activate(page, firstServiceCell), detailPath, '27');
  await openFilter(page);
  await waitRequest(page, () => page.click('#ecoStaffReset'), servicesPath, null);
  await waitText(page, '#ecoSummary', '21 900 ₽');
  await completeResponse(page, releaseOldFilterDetail, detailPath, '27');
  assert.equal(await page.$eval('#ecoDetail', element => element.textContent), '');
  assert.ok(calls.every(call => call.method === 'GET'));
  console.log('PASS stale list and detail responses across report selections and rapid service changes');
}

async function mobileChecks({ page }) {
  await gotoEconomics(page);
  await waitText(page, '#ecoSummary', '21 900 ₽');
  await openFilter(page);
  const withinViewport = await page.$eval('#ecoStaffFilterPanel', panel => {
    const rect = panel.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1;
  });
  assert.equal(withinViewport, true);
  await page.tap(staffOption(27));
  await waitRequest(page, () => page.tap('#ecoStaffApply'), servicesPath, '27');
  await waitText(page, '#ecoSummary', '3 000 ₽');
  await screenshot(page, 'mobile');
  console.log('PASS administrator can use the filter at 390px');
}

async function main() {
  assert.ok(!baseUrl || (['http:', 'https:'].includes(baseUrl.protocol) && !baseUrl.username && !baseUrl.password), 'BASE_URL must be an HTTP(S) URL without credentials');
  assert.ok(!baseUrl || !process.env.ECON_ASSET_ROOT, 'Choose BASE_URL or ECON_ASSET_ROOT');
  if (shots) await fs.mkdir(shots, { recursive: true });
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const owner = await fixture(browser);
    await ownerChecks(owner);
    assert.deepEqual(owner.errors, []);
    await owner.page.close();
    const admin = await fixture(browser, 'admin', 390);
    await mobileChecks(admin);
    assert.deepEqual(admin.errors, []);
    await admin.page.close();
    for (const role of ['specialist', 'admin_cashier']) {
      const restricted = await fixture(browser, role);
      await gotoEconomics(restricted.page);
      assert.equal(await restricted.page.$eval('#page-economics', element => element.classList.contains('active')), false);
      assert.deepEqual(restricted.calls, [], `${role} must not request economics`);
      assert.deepEqual(restricted.errors, []);
      await restricted.page.close();
    }
    console.log('PASS specialist and cashier deep links do not load economics');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
