'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../frontend/js/core/nav.js'), 'utf8');
function harness(role = 'admin') {
  const listeners = {}, nodes = new Map(), pending = [];
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, value: id === 'jrDate' ? '2030-04-02' : '',
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, textContent: '',
      setAttribute() {}, removeAttribute() {}, querySelector: () => null, contains: () => false });
    return nodes.get(id);
  };
  const context = vm.createContext({ Promise, ME: { role }, journal: { request: 0, data: null },
    document: { body: { dataset: {} }, getElementById: get, querySelector: () => null,
      querySelectorAll: selector => selector.startsWith('#mainNav .tn[data-p=')
        ? (['owner', 'admin'].includes(context.ME.role) || selector.includes('journal')
          || (context.ME.role === 'admin_cashier' && selector.includes('chat')) ? [{ style: {} }] : []) : [],
      addEventListener: (key, fn) => { listeners[key] = fn; } },
    window: { addEventListener() {} }, location: { hash: '' },
    loadJournal: jest.fn(() => {
      context.journal.request++;
      context.journal.data = null;
      return new Promise(resolve => { pending.push(result => { context.journal.data = result; resolve(); }); });
    }),
    loadClients: jest.fn(), loadChat: jest.fn(), loadBroadcasts: jest.fn(async () => {}), bcSwitchTab: jest.fn(),
    jrEl: get, jrScheduleChangesOpen: jest.fn(),
    jrCanManageSchedule: () => ['owner', 'admin'].includes(context.ME.role)
      && context.journal.data?.capabilities?.canManageSchedule !== false,
  });
  vm.runInContext(source, context);
  const click = key => listeners.click({ target: { closest: () => ({ disabled: false, dataset: { mobileNav: key } }) } });
  return { context, click, pending, get, run: code => vm.runInContext(code, context) };
}
const day = allowed => ({ date: '2030-04-02', capabilities: { canManageSchedule: allowed } });
test('schedule waits for one successful day load before opening', async () => {
  const h = harness(), action = h.click('schedule');
  expect(h.context.loadJournal).toHaveBeenCalledTimes(1);
  expect(h.context.jrScheduleChangesOpen).not.toHaveBeenCalled();
  h.pending[0](day(true));
  await action;
  expect(h.context.jrScheduleChangesOpen).toHaveBeenCalledTimes(1);
});
test.each(['capability', 'failed', 'navigation', 'return-navigation', 'role', 'date', 'request'])
('schedule cancels after %s changes while loading', async reason => {
  const h = harness(), action = h.click('schedule');
  if (reason === 'navigation' || reason === 'return-navigation') h.context.navTo('clients');
  if (reason === 'return-navigation') h.context.navTo('journal');
  if (reason === 'role') h.context.ME.role = 'specialist';
  if (reason === 'date') h.get('jrDate').value = '2030-04-03';
  if (reason === 'request') h.context.journal.request++;
  h.pending[0](reason === 'failed' ? null : day(reason !== 'capability'));
  await action;
  expect(h.context.jrScheduleChangesOpen).not.toHaveBeenCalled();
});
test('same-page payment guard prevents loading and opening schedule', async () => {
  const h = harness();
  h.run("_navPage = 'journal'");
  h.context.finPaymentBeforeNavigate = () => false;
  await h.click('schedule');
  expect(h.context.loadJournal).not.toHaveBeenCalled();
  expect(h.context.jrScheduleChangesOpen).not.toHaveBeenCalled();
});
test.each(['specialist', 'admin_cashier'])('%s cannot invoke schedule management shortcut', async role => {
  const h = harness(role);
  await h.click('schedule');
  expect(h.context.loadJournal).not.toHaveBeenCalled();
  expect(h.context.loadBroadcasts).not.toHaveBeenCalled();
  expect(h.context.jrScheduleChangesOpen).not.toHaveBeenCalled();
  expect(h.context.bcSwitchTab).not.toHaveBeenCalled();
});
test.each(['owner', 'admin', 'admin_cashier'])('%s opens existing chat from Messages', async role => {
  const h = harness(role);
  h.context.location.hash = '#chat/synthetic-dialog';
  await h.click('chat');
  expect(h.context.loadChat).toHaveBeenCalledTimes(1);
  expect(h.run('_navPage')).toBe('chat');
  expect(h.context.location.hash).toBe('chat');
  expect(h.context.loadBroadcasts).not.toHaveBeenCalled();
  expect(h.context.bcSwitchTab).not.toHaveBeenCalled();
});
test('specialist cannot open Messages', async () => {
  const h = harness('specialist');
  expect(h.context._mobileNavAllowed('chat')).toBe(false);
  await h.click('chat');
  expect(h.context.loadChat).not.toHaveBeenCalled();
});
test('payment guard blocks Messages navigation', async () => {
  const h = harness();
  h.run("_navPage = 'journal'");
  h.context.finPaymentBeforeNavigate = jest.fn(() => false);
  await h.click('chat');
  expect(h.context.finPaymentBeforeNavigate).toHaveBeenCalledWith('chat');
  expect(h.context.loadChat).not.toHaveBeenCalled();
  expect(h.run('_navPage')).toBe('journal');
});
test('Messages follows canonical active page and menu permission', () => {
  const h = harness();
  const button = { dataset: { mobileNav: 'chat' }, classList: { toggle: jest.fn() },
    setAttribute: jest.fn(), removeAttribute: jest.fn() };
  const original = h.context.document.querySelectorAll;
  h.context.document.querySelectorAll = selector => selector === '[data-mobile-nav]' ? [button] : original(selector);
  h.run("_navPage = 'chat'");
  h.context._mobileNavSync();
  expect(button.disabled).toBe(false);
  expect(button.classList.toggle).toHaveBeenLastCalledWith('active', true);
  expect(button.setAttribute).toHaveBeenLastCalledWith('aria-current', 'page');
  h.run("_navPage = 'journal'");
  h.context.ME.role = 'specialist';
  h.context._mobileNavSync();
  expect(button.disabled).toBe(true);
  expect(button.classList.toggle).toHaveBeenLastCalledWith('active', false);
  expect(button.removeAttribute).toHaveBeenLastCalledWith('aria-current');
});
test('bottom navigation replaces Notifications with Messages', () => {
  const html = fs.readFileSync(require('node:path').join(__dirname, '../frontend/index.html'), 'utf8');
  expect(html).toContain('data-mobile-nav="chat" aria-label="Сообщения"');
  expect(html).not.toContain('data-mobile-nav="notifications"');
  expect(html).not.toContain('data-mobile-nav="schedule"');
});
test('current-date server denial disables schedule after load, stale denial does not', async () => {
  const h = harness();
  const schedule = { dataset: { mobileNav: 'schedule' }, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {} };
  const original = h.context.document.querySelectorAll;
  h.context.document.querySelectorAll = selector => selector === '[data-mobile-nav]' ? [schedule] : original(selector);
  const action = h.click('schedule');
  h.pending[0](day(false));
  await action;
  expect(schedule.disabled).toBe(true);
  expect(h.context._mobileNavAllowed('schedule')).toBe(false);
  h.get('jrDate').value = '2030-04-03';
  expect(h.context._mobileNavAllowed('schedule')).toBe(true);
  h.context.journal.data = null;
  expect(h.context._mobileNavAllowed('schedule')).toBe(true);
});
test.each(['valid', 'hidden', 'disconnected', 'disabled', 'body'])
('drawer restores a visible valid focus target when trigger is %s', reason => {
  const h = harness();
  const trigger = { isConnected: reason !== 'disconnected', disabled: reason === 'disabled',
    getClientRects: () => reason === 'hidden' ? [] : [{}], focus: jest.fn() };
  const fallback = h.get('mobileNavMore');
  Object.assign(fallback, { isConnected: true, getClientRects: () => [{}], focus: jest.fn() });
  const burger = h.get('tbBurger');
  Object.assign(burger, { isConnected: true, getClientRects: () => [], focus: jest.fn() });
  const drawer = h.get('mnavDrawer');
  drawer.classList.contains = () => true;
  drawer.contains = () => true;
  h.context.document.body.dataset.page = 'journal';
  h.context.document.activeElement = {};
  h.context.trigger = reason === 'body' ? h.context.document.body : trigger;
  h.run('_mobileMenuReturnFocus = trigger');
  h.context.closeMenu();
  expect(trigger.focus).toHaveBeenCalledTimes(reason === 'valid' ? 1 : 0);
  expect(fallback.focus).toHaveBeenCalledTimes(reason === 'valid' ? 0 : 1);
  expect(burger.focus).not.toHaveBeenCalled();
  expect(h.run('_mobileMenuReturnFocus')).toBe(null);
});
