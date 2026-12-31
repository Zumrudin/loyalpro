'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../frontend/js/pages/finance.js'), 'utf8');
function setup() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', style: {} });
    return elements.get(id);
  };
  const context = vm.createContext({ document: { getElementById: element }, window: {}, ME:{role:'owner'}, Date, Intl, URLSearchParams,
    api: jest.fn(async () => ({ rows: [], total: 0, summary: {} })), notify: jest.fn(), setTimeout, clearTimeout });
  vm.runInContext(source, context);
  return { context, element, state: vm.runInContext('finState', context) };
}
test('finance period uses Moscow date at month boundary', () => {
  const { context } = setup();
  expect(context.finPresetRange('month', new Date('2026-11-30T21:30:00Z'))).toEqual({ from: '2026-12-01', to: '2026-12-01' });
  expect(context.finPresetRange('week', new Date('2026-11-30T21:30:00Z'))).toEqual({ from: '2026-11-25', to: '2026-12-01' });
  expect(context.finPresetRange('last-month', new Date('2026-11-30T21:30:00Z'))).toEqual({ from:'2026-11-01',to:'2026-11-30' });
  expect(context.finPresetRange('recent-month', new Date('2026-03-31T12:00:00Z'))).toEqual({ from:'2026-02-28',to:'2026-03-31' });
});
test('draft controls do not affect export/query until Show is applied; apply resets page', () => {
  const { context, element, state } = setup();
  state.from = '2026-11-01'; state.to = '2026-11-27'; state.offset = 50;
  element('finFrom').value = '2026-11-02'; element('finTo').value = '2026-11-26';
  element('finDocument').value = 'LP-42'; element('finStatus').value = 'active'; element('finPageSize').value = '100';
  expect(context.finQuery().get('documentNumber')).toBeNull();
  context.finReadFilters(true);
  expect(state.offset).toBe(0); expect(state.limit).toBe(100);
  expect(context.finQuery().get('documentNumber')).toBe('LP-42');
  expect(context.finQuery().get('cancellation')).toBe('active');
  expect(context.api.mock.calls[0][1]).toContain('limit=100');
});
test('invalid date range preserves applied state and sends no request', () => {
  const { context, element, state } = setup();
  state.from = '2026-11-01';
  element('finFrom').value = '2026-11-27'; element('finTo').value = '2026-11-01';
  context.finReadFilters(true);
  expect(state.from).toBe('2026-11-01'); expect(context.api).not.toHaveBeenCalled(); expect(context.notify).toHaveBeenCalled();
});
test('rows escape user text, expose source/status, and do not invent incomplete cash balances', () => {
  const { context, element } = setup();
  context.finRenderRows([{ id: 1, date: '2026-11-27', occurredAt: '2026-11-27T08:00:00Z', kind: 'visit_payment', method: 'cash',
    amount: 10, status: 'confirmed', origin: 'staff', documentNumber: 'LP-1', recipientName: '<script>x</script>',
    comment: '<img src=x>', items: [{ title: '<b>item</b>' }], balance: 999, balanceComplete: false }]);
  const html = element('finBody').innerHTML;
  expect(html).not.toContain('<script>'); expect(html).not.toContain('<img'); expect(html).toContain('&lt;b&gt;item');
  expect(html).toContain('Проведено'); expect(html).toContain('Вручную'); expect(html).not.toContain('999');
  expect((html.match(/<td /g) || []).length).toBe(11);
});
test('a goods sale with missing detail is explicitly unknown', () => {
  const { context, element } = setup();
  context.finRenderRows([{ id: 1, date: '2026-11-27', kind: 'goods_sale', method: 'cash', amount: 10,
    status: 'confirmed', origin: 'yclients', items: [] }]);
  expect(element('finBody').innerHTML).toContain('Название товара недоступно');
});
test('late operation response cannot replace latest filter result', async () => {
  const { context, element, state } = setup();
  state.from = '2026-11-01'; state.to = '2026-11-27';
  let finishOld;
  context.api.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce({ rows: [], total: 2, summary: {} });
  const old = context.finFetch(); await context.finFetch();
  finishOld({ rows: [], total: 100, summary: {} }); await old;
  expect(state.total).toBe(2); expect(element('finFound').textContent).toBe('Найдено: 2');
});

test('external expense uses a readable label and keeps its monetary sign', () => {
  const { context, element } = setup();
  context.finRenderRows([{ id: 2, date: '2026-11-27', kind: 'other_expense', method: 'cash', amount: -50, status: 'confirmed', origin: 'yclients', recipientName: 'Synthetic supplier' }]);
  expect(element('finBody').innerHTML).toContain('Прочий расход');
  expect(element('finBody').innerHTML).toContain('−50');
});

describe('права в редакторе финансов', () => {
  const ctx = vm.createContext({ document: { addEventListener() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages/settings.js'), 'utf8'), ctx);
  const actions = ['view','accounts','manual'];
  function roundTrip(role, policy) {
    const values = ctx.finAccessFormValues({ role, policy }, actions);
    return ctx.finAccessFormPayload({
      cashboxView: { checked: values.cashboxView }, days: { value: values.days },
      accounts: { value: values.accounts }, allAccounts: { checked: values.allAccounts },
    }, values.actions, 8);
  }

  test('открытие и сохранение действующей формы не даёт администратору управление кассами', () => {
    expect(roundTrip('admin', null)).toEqual({ actions: ['view','manual'], cashboxView: true,
      accounts: null, historyDays: null, version: 8 });
  });
  test.each([[[], []], [null, null], [[-1,4], ['-1','4']]])('область касс %j сохраняется', (stored, submitted) => {
    expect(roundTrip('specialist', { actions: [], accounts: stored, historyDays: 8, cashboxView: true }))
      .toEqual({ actions: [], accounts: submitted, historyDays: 8, cashboxView: true, version: 8 });
  });
});

test.each(['goods_sale','certificate_sale','abonement_sale'])('%s opens the sale from date and number, retaining the operation card', kind => {
  const { context,element } = setup();
  context.finRenderRows([{id:23,date:'2026-12-30',kind,method:'cash',amount:10,status:'confirmed',origin:'loyalpro',documentNumber:'ST-5'}]);
  const html = element('finBody').innerHTML;
  expect(html.match(/data-fin-sale="23"/g)).toHaveLength(2);
  expect(html).toContain('data-fin-op="23"');
});
