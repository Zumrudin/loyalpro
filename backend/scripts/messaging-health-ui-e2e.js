'use strict';
// Actual staff HTML and JS under CSP. Every API response and send is synthetic.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');

const frontend = path.resolve(__dirname, '../../frontend');
const origin = 'https://messaging-health.test';
const base = '/api/messaging/health';
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
const at = new Date().toISOString();
const checked = [{ channel: 'tdlib', provider: 'gateway', status: 'healthy', checkedAt: at, lastSuccessAt: at, source: 'runtime', authState: 'ready' },
  { channel: 'whatsapp', provider: 'chatpush', status: 'healthy', checkedAt: at },
  { channel: 'max', provider: 'gateway', status: 'healthy', checkedAt: at, source: 'database', reasonCode: 'runtime_missing' }];

async function fixture(browser, role, observation = false) {
  const page = await browser.newPage();
  const calls = [], errors = [];
  const channels = ['tdlib', 'whatsapp', 'max'];
  const settings = { enabled: false, channels, senderAccountId: null, groupId: null, topicId: null, verifiedAt: null,
    testDeliveredAt: null, backupTestDeliveredAt: null, backupEnabled: false, destinationVersion: '1' };
  const owner = role === 'owner';
  const deliveries = [];
  const system = { enabled: true, deliveryEnabled: !observation, backupAvailable: false, topicSupported: true };
  const senders = [{ id: 17, channel: 'tdlib', provider: 'gateway', displayName: 'IGNORED_IDENTIFIER' }];
  let states = role === 'admin' ? structuredClone(checked) : [];
  let incidents = [];
  let confirmDelivery = false;

  await page.setViewport({ width: owner ? 1440 : 390, height: 900 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('lp_tk', 'synthetic-only'));
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin) return request.abort();
    const reply = (body, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!file.startsWith(frontend + path.sep) || !fs.existsSync(file)) return request.respond({ status: 404 });
      return request.respond({ status: 200, contentType: mime[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file),
        headers: { 'content-security-policy': "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" } });
    }
    if (url.pathname === '/api/auth/me') return reply({ id: 1, name: 'Синтетический сотрудник', role, salon_id: 1 });
    if (url.pathname === '/api/messaging/accounts') return reply({ accounts: [], gatewayConfigured: true });
    if (!url.pathname.startsWith(base)) return reply({});
    const action = url.pathname.slice(base.length);
    const method = request.method();
    const body = request.postData() ? JSON.parse(request.postData()) : undefined;
    calls.push({ action, method, body });
    if (!['owner', 'admin'].includes(role) || (['/settings', '/test'].includes(action) && !owner)) return reply({ error: 'Доступ закрыт' }, 403);
    if (action === '/settings') {
      if (body.groupId === '-321') return reply({ code: 'group_unverified', error: 'IGNORED_ERROR_DETAIL' }, 422);
      if (settings.groupId !== body.groupId || settings.topicId !== body.topicId) {
        settings.destinationVersion = String(Number(settings.destinationVersion) + 1);
        settings.testDeliveredAt = null;
        settings.backupTestDeliveredAt = null;
      }
      Object.assign(settings, body, { verifiedAt: body.groupId ? at : null });
      system.backupAvailable = settings.groupId === '-123' && settings.topicId === 47;
    } else if (action === '/check') {
      states = structuredClone(checked);
      incidents = [{ id: 1, channel: 'max', reasonCode: 'runtime_missing', openedAt: at, closedAt: null, affectedChannels: [] }];
    } else if (action === '/test') {
      if (body.destinationVersion !== settings.destinationVersion) return reply({ code: 'settings_changed' }, 409);
      deliveries.unshift({ id: deliveries.length + 1, kind: 'test', route: body.route, status: 'accepted', updatedAt: at, destinationVersion: settings.destinationVersion });
    } else if (action === '/pause') {
      states.find(state => state.channel === body.channel).pausedUntil = body.minutes ? new Date(Date.now() + body.minutes * 60000).toISOString() : null;
    } else if (confirmDelivery && deliveries[0]?.status === 'accepted') {
      deliveries[0].status = 'confirmed';
      settings[deliveries[0].route === 'mila' ? 'testDeliveredAt' : 'backupTestDeliveredAt'] = at;
      system.lastDeliveredAt = at;
    }
    return reply({ settings, states, senders, incidents, system,
      deliveries: deliveries.map(({ destinationVersion, ...item }) => ({ ...item, currentDestination: destinationVersion === settings.destinationVersion })) });
  });
  return { page, errors, calls, allowDelivery: () => { confirmDelivery = true; }, enableDelivery: () => { system.deliveryEnabled = true; }, changeGroup: () => {
    settings.groupId = '-234';
    settings.destinationVersion = String(Number(settings.destinationVersion) + 1);
  } };
}

function waitText(page, id, expected) {
  return page.waitForFunction((id, expected) => document.getElementById(id).textContent.includes(expected), {}, id, expected);
}

async function fill(page, id, value) {
  await page.$eval('#' + id, (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

async function runOwner({ page, calls, allowDelivery, changeGroup }) {
  assert.equal(await page.$eval('#msg-health-enabled', input => input.disabled), true);
  assert.equal(await page.$eval('#msg-health-test', input => input.disabled), true);
  assert.equal(await page.$eval('#msg-health-backup-options', input => input.hidden), true);
  await page.click('#msg-health-check');
  await waitText(page, 'msg-health-feedback', 'Проверка связи завершена');
  await waitText(page, 'msg-health-states', 'живая сессия');
  await waitText(page, 'msg-health-states', 'Chatpush');
  await waitText(page, 'msg-health-incidents', 'Живая сессия не найдена');
  assert.equal((await page.$eval('#msg-health-states', element => element.textContent)).match(/Связь установлена/g).length, 1);
  assert.deepEqual(calls.map(call => call.action), ['', '/check']);

  await page.select('#msg-health-sender', '17');
  await fill(page, 'msg-health-group', '1001234567890');
  await waitText(page, 'msg-health-binding', 'начинаться с минуса');
  assert.equal(await page.$eval('#msg-health-group', input => input.getAttribute('aria-invalid')), 'true');
  assert.equal(await page.$eval('#msg-health-save', button => button.disabled), true);
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), true);
  assert.equal(calls.filter(call => call.action === '/test').length, 0);
  await fill(page, 'msg-health-group', '-321');
  assert.equal(await page.$eval('#msg-health-group', input => input.getAttribute('aria-invalid')), 'false');
  assert.equal(await page.$eval('#msg-health-save', button => button.disabled), false);
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-feedback', 'Не подтверждён доступ аккаунта Милы');
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), true);
  await fill(page, 'msg-health-group', '-123');
  await fill(page, 'msg-health-topic', '47');
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-feedback', 'Настройки сохранены');
  assert.deepEqual(calls.at(-1).body, { enabled: false, channels: ['tdlib', 'whatsapp', 'max'], senderAccountId: '17', groupId: '-123', topicId: 47, backupEnabled: false });
  assert.equal(await page.$eval('#msg-health-enabled', input => input.disabled), true);
  assert.equal(calls.filter(call => call.action === '/test').length, 0);

  await fill(page, 'msg-health-group', '-999');
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), true);
  await page.click('#msg-health-refresh');
  await page.waitForFunction(() => !document.getElementById('msg-health-refresh').disabled);
  assert.equal(await page.$eval('#msg-health-group', input => input.value), '-999');
  await fill(page, 'msg-health-group', '-123');
  let prompt;
  page.once('dialog', async dialog => { prompt = dialog.message(); await dialog.dismiss(); });
  await page.click('#msg-health-test');
  assert.match(prompt, /Милы №17 в группу -123, тема №47/);
  assert.equal(calls.filter(call => call.action === '/test').length, 0);

  page.once('dialog', async dialog => { changeGroup(); await dialog.accept(); });
  await page.click('#msg-health-test');
  await waitText(page, 'msg-health-feedback', 'Настройки изменились');
  assert.deepEqual(calls.at(-1).body, { route: 'mila', destinationVersion: '2' });
  assert.equal(await page.$eval('#msg-health-deliveries', element => element.textContent), 'Уведомлений пока нет');
  await page.click('#msg-health-refresh');
  await page.waitForFunction(() => document.getElementById('msg-health-group').value === '-234');
  await fill(page, 'msg-health-group', '-123');
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-feedback', 'Настройки сохранены');

  page.once('dialog', dialog => dialog.accept());
  await page.click('#msg-health-test');
  await waitText(page, 'msg-health-deliveries', 'Ожидает подтверждения Telegram');
  assert.deepEqual(calls.at(-1).body, { route: 'mila', destinationVersion: '4' });
  assert.equal(await page.$eval('#msg-health-enabled', input => input.disabled), true);
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), true);

  allowDelivery();
  await page.click('#msg-health-refresh');
  await waitText(page, 'msg-health-delivered', 'Последнее подтверждение отправки от Telegram');
  assert.equal(await page.$eval('#msg-health-enabled', input => input.disabled), false);
  page.once('dialog', dialog => dialog.accept());
  await page.click('#msg-health-test-backup');
  await waitText(page, 'msg-health-deliveries', 'Ожидает подтверждения Telegram · служебный бот');
  assert.deepEqual(calls.at(-1).body, { route: 'backup', destinationVersion: '4' });
  await page.click('#msg-health-refresh');
  await waitText(page, 'msg-health-binding', 'Отправка теста резервного бота подтверждена');
  await page.click('#msg-health-backup');
  await page.click('#msg-health-enabled');
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-mode', 'Мониторинг включён');
  assert.equal(calls.at(-1).body.enabled, true);
  assert.equal(calls.at(-1).body.backupEnabled, true);

  page.once('dialog', dialog => dialog.accept());
  await page.click('#msg-health-test');
  await waitText(page, 'msg-health-deliveries', 'Ожидает подтверждения Telegram · Мила');
  await fill(page, 'msg-health-group', '-345');
  await page.click('#msg-health-backup');
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), true);
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-delivery-mode', 'Уведомления ожидают подтверждения отправки теста');
  assert.equal(calls.at(-1).body.enabled, true);
  assert.equal(await page.$eval('#msg-health-test', button => button.disabled), false);
  await waitText(page, 'msg-health-deliveries', 'Ожидает подтверждения Telegram · Мила · предыдущее назначение');
  await waitText(page, 'msg-health-incidents', 'Живая сессия не найдена');
  assert.doesNotMatch(await page.$eval('#msg-health', element => element.textContent), /IGNORED_/);
}

async function runAdmin({ page, calls }) {
  assert.equal(await page.$eval('#msg-health-settings', element => getComputedStyle(element).display), 'none');
  await page.click('#msg-health-check');
  await waitText(page, 'msg-health-feedback', 'Проверка связи завершена');
  await page.select('#msg-health-pause-minutes', '60');
  await page.click('[aria-label="Пауза уведомлений · Telegram"]');
  await waitText(page, 'msg-health-states', 'на паузе до');
  assert.deepEqual(calls.at(-1).body, { channel: 'tdlib', minutes: 60 });
  await page.click('[aria-label="Возобновить уведомления · Telegram"]');
  await waitText(page, 'msg-health-feedback', 'Уведомления возобновлены');
  assert.deepEqual(calls.at(-1).body, { channel: 'tdlib', minutes: 0 });
  assert.deepEqual(calls.map(call => call.action), ['', '/check', '/pause', '/pause']);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile viewport must not overflow');
}

async function runObservation(browser) {
  const { page, calls, errors, enableDelivery } = await fixture(browser, 'owner', true);
  await page.goto(origin + '/#settings', { waitUntil: 'networkidle0' });
  await page.click('.stg-item[data-sec="messengers"]');
  await waitText(page, 'msg-health-delivery-mode', 'Служебные отправки выключены');
  await page.click('#msg-health-enabled');
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-mode', 'Мониторинг включён');
  assert.equal(calls.at(-1).body.groupId, null);

  enableDelivery();
  await page.click('#msg-health-refresh');
  await waitText(page, 'msg-health-delivery-mode', 'Уведомления ожидают подтверждения отправки теста');
  assert.equal(await page.$eval('#msg-health-enabled', input => input.disabled), false);
  await page.click('#msg-health-enabled');
  await page.click('#msg-health-save');
  await waitText(page, 'msg-health-mode', 'Мониторинг выключен');
  assert(!calls.some(call => call.action === '/test'));
  assert.deepEqual(errors, []);
  await page.close();
  console.log('PASS observation mode: enabling server delivery requires an explicit test and still allows disabling monitoring.');
}

async function main() {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const role of ['owner', 'admin', 'specialist', 'admin_cashier']) {
      const context = await fixture(browser, role);
      const { page, calls, errors } = context;
      await page.goto(origin + '/#settings', { waitUntil: 'networkidle0' });
      if (['owner', 'admin'].includes(role)) {
        await page.click('.stg-item[data-sec="messengers"]');
        await waitText(page, 'msg-health-mode', 'Мониторинг выключен');
        if (role === 'owner') await runOwner(context);
        else await runAdmin(context);
      } else {
        await page.evaluate(() => loadMessagingHealth());
        assert.equal(await page.$eval('#msg-health', element => element.hidden), true);
        assert.deepEqual(calls, []);
      }
      assert.deepEqual(errors, [], 'No uncaught browser errors');
      await page.close();
      console.log(`PASS ${role}: staff health controls under CSP with synthetic API.`);
    }
    await runObservation(browser);
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
