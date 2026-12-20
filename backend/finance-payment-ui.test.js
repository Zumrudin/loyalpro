'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../frontend/js/pages/finance-payment.js'), 'utf8');
function harness() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', disabled: false, hidden: false, remove: jest.fn(), replaceChildren: jest.fn() });
    return elements.get(id);
  };
  const listeners = {};
  const context = vm.createContext({ Date, Intl, Number, String, Object, Array, JSON, URLSearchParams,
    setTimeout, clearTimeout, crypto: { randomUUID: () => 'synthetic-uuid' },
    document: { getElementById: element, querySelector: () => ({ value: 'counterparty' }) },
    window: { addEventListener: (event, fn) => { listeners[event] = fn; }, confirm: jest.fn(() => false) },
    history: { replaceState: jest.fn() }, api: jest.fn(), notify: jest.fn(), finFetch: jest.fn() });
  vm.runInContext(source, context);
  const state = vm.runInContext('finPaymentState', context);
  Object.assign(state, { open: true, key: 'synthetic-uuid', recipient: { id: 7 }, references: { articles: [{ id: 'materials' }], accounts: [{ id: 3 }] } });
  for (const [id, value] of Object.entries({ finPaymentArticle: 'materials', finPaymentAccount: '3', finPaymentDate: '2026-11-27', finPaymentHour: '11', finPaymentMinute: '21', finPaymentAmount: '120,50', finPaymentComment: '  Synthetic  ' })) element(id).value = value;
  return { context, state, element, listeners };
}
test('Moscow defaults do not depend on workstation timezone', () => {
  const { context } = harness();
  expect(context.finPaymentMoscow(new Date('2026-11-26T21:01:00Z'))).toEqual({ date: '2026-11-27', hour: '00', minute: '01' });
});
test.each(['0', '-1', '1.001', '1e3', 'NaN', '10000000000', '', '.5'])('rejects invalid amount %s', amount => {
  expect(() => harness().context.finPaymentAmount(amount)).toThrow();
});
test('decimal payload has explicit Moscow offset and no client-supplied salon or author', () => {
  const { context } = harness();
  expect(context.finPaymentPayload()).toEqual({ idempotencyKey: 'synthetic-uuid', articleId: 'materials', accountId: 3, recipientType: 'counterparty', recipientId: 7,
    occurredAt: '2026-11-27T11:21:00+03:00', amount: '120.50', comment: 'Synthetic' });
});
test('rejects impossible date and an unselected recipient', () => {
  const { context, element, state } = harness();
  element('finPaymentDate').value = '2026-02-30';
  expect(() => context.finPaymentPayload()).toThrow('дат');
  state.recipient = null;
  expect(() => context.finPaymentPayload()).toThrow('получателя');
});
test('double submit is blocked, failed request retries exact key and payload', async () => {
  const { context, state, element } = harness();
  let reject;
  context.api.mockImplementationOnce(() => new Promise((resolve, fail) => { reject = fail; }));
  const first = context.finPaymentSubmit();
  await context.finPaymentSubmit();
  expect(context.api).toHaveBeenCalledTimes(1);
  reject(new Error('Network unavailable')); await first;
  const payload = context.api.mock.calls[0][2];
  expect(state.pending).toBe(payload);
  expect(element('finPaymentFields').disabled).toBe(true);
  element('finPaymentAmount').value = '999';
  context.api.mockResolvedValueOnce({ id: 1, documentNumber: 'LP-1', replayed: true });
  await context.finPaymentSubmit();
  expect(context.api.mock.calls[1][2]).toBe(payload);
  expect(context.api.mock.calls[1][2].amount).toBe('120.50');
  expect(state.open).toBe(false);
  expect(context.finFetch).toHaveBeenCalledTimes(1);
});
test('explicit validation rejection unlocks corrections without rotating the key', async () => {
  const { context, state, element } = harness();
  context.api.mockRejectedValue(Object.assign(new Error('Invalid account'), { status: 400 }));
  await context.finPaymentSubmit();
  expect(state.pending).toBeNull();
  expect(state.key).toBe('synthetic-uuid');
  expect(element('finPaymentFields').disabled).toBe(false);
});
test('navigation cancellation keeps draft and restores finance URL; busy save blocks departure', () => {
  const { context, state } = harness(); state.dirty = true;
  expect(context.finPaymentBeforeNavigate('clients')).toBe(false);
  expect(state.open).toBe(true);
  expect(context.history.replaceState).toHaveBeenCalledWith(null, '', '#finance');
  state.busy = true;
  context.window.confirm.mockClear();
  expect(context.finPaymentBeforeNavigate('clients')).toBe(false);
  expect(context.window.confirm).not.toHaveBeenCalled();
});
test('tab reload warns only when an open draft has edits or a pending request', () => {
  const { listeners, state } = harness();
  const event = { preventDefault: jest.fn() };
  listeners.beforeunload(event); expect(event.preventDefault).not.toHaveBeenCalled();
  state.dirty = true; listeners.beforeunload(event); expect(event.preventDefault).toHaveBeenCalledTimes(1);
});

test('cancelled draft departure prevents logout from revoking the session', async () => {
  const { context, state } = harness();
  context.localStorage = { removeItem: jest.fn() };
  context.location = { reload: jest.fn() };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/core/auth.js'), 'utf8'), context);
  state.dirty = true;
  await context.doLogout();
  expect(context.api).not.toHaveBeenCalled();
  expect(context.localStorage.removeItem).not.toHaveBeenCalled();
  expect(context.location.reload).not.toHaveBeenCalled();
  expect(state.open).toBe(true);
});

test('confirmed logout closes the draft before session revocation and reload', async () => {
  const { context, state, listeners } = harness();
  context.localStorage = { removeItem: jest.fn() };
  context.location = { reload: jest.fn() };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/core/auth.js'), 'utf8'), context);
  state.dirty = true;
  context.window.confirm.mockReturnValue(true);
  context.api.mockImplementation(async () => {
    expect(state.open).toBe(false);
    const event = { preventDefault: jest.fn() };
    listeners.beforeunload(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
  await context.doLogout();
  expect(context.api).toHaveBeenCalledWith('POST', '/api/auth/logout');
  expect(context.localStorage.removeItem).toHaveBeenCalledWith('lp_tk');
  expect(context.location.reload).toHaveBeenCalledTimes(1);
});
