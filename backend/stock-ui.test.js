'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const files = [
  'stock.js',
  'stock-balances.js',
  'stock-docs.js',
  'stock-receipt.js',
  'stock-sale.js',
  'stock-inventory.js',
  'stock-refs.js',
];
function harness() {
  const nodes = new Map();
  const get = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        value: '',
        checked: false,
        innerHTML: '',
        textContent: '',
        hidden: false,
        disabled: false,
        open: false,
        dataset: {},
        style: {},
        classList: { toggle: jest.fn() },
        addEventListener: jest.fn(),
        querySelector: () => null,
        querySelectorAll: () => [],
        showModal() {
          this.open = true;
        },
        close() {
          this.open = false;
        },
      });
    return nodes.get(id);
  };
  const ctx = vm.createContext({ UIEvents: require('../frontend/js/core/ui-events.js'),
    document: { getElementById: get },
    api: jest.fn(),
    fetch: jest.fn(),
    TOKEN: 'synthetic-token',
    ME: { role: 'owner', abonementAccess: { sellAbonement: true, refundAbonement: true } },
    location: { hash: '#stock' },
    window: { confirm: jest.fn(() => true) },
    URLSearchParams,
    Date,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/core/utils.js'), 'utf8'), ctx);
  for (const file of files)
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages', file), 'utf8'), ctx, {
      filename: file,
    });
  return { ctx, get, run: (s) => vm.runInContext(s, ctx) };
}
test('quantities preserve fractional base units and negative signs', () => {
  const { ctx } = harness();
  expect(ctx.stockFmtQty(941, 500, 'шт', 'мл')).toBe('1 шт + 441 мл');
  expect(ctx.stockFmtQty(-4059, 500, 'шт', 'мл')).toBe('−9 шт + 441 мл');
  expect(ctx.stockFmtQty(7, 1, 'шт', 'шт')).toBe('7 шт');
  expect(ctx.stockFmtQty(-941, 500, 'шт', 'мл')).toBe('−2 шт + 59 мл');
  expect(ctx.stockFmtQty(0.25, 1, 'мл', 'мл')).toBe('0,25 мл');
});
test('balance filters and rendering escape catalog and storage titles', () => {
  const { ctx } = harness();
  const goods = [
    {
      id: 1,
      title: '<script>x</script>',
      unit_equals: 1,
      unit: 'шт',
      balances: [{ storage_id: 3, qty_base: -2, negative: true, critical: true }],
    },
    { id: 2, title: 'Normal', balances: [] },
  ];
  expect(ctx.stockBalanceRows(goods, [], { onlyNegative: true })).toHaveLength(1);
  const html = ctx.stockBalancesHtml(goods, [{ id: 3, title: '<img>' }], {});
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;img&gt;');
  expect(html).toContain('stock-neg');
});
test('stale catalog response cannot overwrite the newest filters', async () => {
  const h = harness();
  let resolve;
  h.ctx.stockApi = jest
    .fn()
    .mockImplementationOnce(() => new Promise((r) => (resolve = r)))
    .mockResolvedValueOnce({ goods: [{ id: 2, title: 'new', balances: [] }] });
  h.ctx.stockRenderGoodsCatalog = jest.fn();
  const first = h.ctx.stockLoadGoods();
  await h.ctx.stockLoadGoods();
  resolve({ goods: [{ id: 1, title: 'old', balances: [] }] });
  await first;
  expect(h.run('_stock.goods[0].title')).toBe('new');
});
test('catalog page slices rows and moving pages clears selection without changing the active filters', () => {
  const h = harness();
  h.run(`
    _stock.goods = Array.from({ length: 27 }, (_, i) => ({ id: i + 1, title: 'Товар ' + (i + 1) }));
    _stock.catalogPageSize = 25;
    _stock.catalogPage = 99;
    _stock.selectedGoods = new Set([1, 2]);
  `);
  expect(h.ctx.stockCatalogPageRows()).toMatchObject({ totalPages: 2, from: 25 });
  expect(h.ctx.stockCatalogPageRows().rows.map((g) => g.id)).toEqual([26, 27]);
  h.ctx.stockRenderGoodsCatalog = jest.fn();
  h.ctx.stockCatalogSetPage(1);
  expect(h.run('_stock.catalogPage')).toBe(1);
  expect(h.run('_stock.selectedGoods.size')).toBe(0);
  expect(h.ctx.stockRenderGoodsCatalog).toHaveBeenCalledTimes(1);
});
test('catalog escapes category, title, article and comment in its tree and rows', () => {
  const h = harness();
  h.run(`
    _stock.dictionaries.categories = [[{ id: 9, title: '<img src=x onerror=1>' }]];
    _stock.goods = [{ id: 1, title: '<script>title</script>', article: '<b>SKU</b>', comment: '<svg>', unit: 'шт', service_unit: 'мл', unit_equals: 10 }];
  `);
  const html = h.ctx.stockGoodsHtml(h.run('_stock.goods'));
  expect(html).toContain('&lt;script&gt;title&lt;/script&gt;');
  expect(html).toContain('&lt;b&gt;SKU&lt;/b&gt;');
  expect(html).toContain('&lt;svg&gt;');
  expect(html).toContain('&lt;img src=x onerror=1&gt;');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<svg>');
});
test('bulk archive stops after a partial or uncertain outcome and reports completed rows', async () => {
  const h = harness();
  h.run(`
    _stock.goods = [11, 12, 13].map((id) => ({ id, title: 'Товар ' + id }));
    _stock.selectedGoods = new Set([11, 12, 13]);
  `);
  h.ctx.stockLoadGoods = jest.fn().mockResolvedValue();
  h.ctx.stockLoadCounters = jest.fn().mockResolvedValue();
  const uncertain = Object.assign(new Error('Результат операции неизвестен.'), { uncertain: true });
  h.ctx.stockApi = jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(uncertain);
  await h.ctx.stockArchiveSelectedGoods();
  expect(h.ctx.stockApi).toHaveBeenCalledTimes(2);
  expect(h.ctx.stockApi).toHaveBeenNthCalledWith(1, '/goods/11', { stockActive: false }, 'PUT');
  expect(h.get('stockStatus').textContent).toContain('Архивировано: 1 из 3');
  expect(h.get('stockStatus').textContent).toContain('неизвестен');
  expect(h.run('_stock.selectedGoods.size')).toBe(0);
  expect(h.ctx.stockLoadGoods).toHaveBeenCalledTimes(1);
});
test('good draft maps empty optional values to null and preserves zero prices', () => {
  const h = harness();
  h.get('stockGoodTitle').value = 'Local';
  h.get('stockGoodUnit').value = '1';
  h.get('stockGoodRatio').value = '1';
  h.get('stockGoodPrice').value = '0';
  h.get('stockGoodActive').checked = true;
  expect(h.ctx.stockGoodFormDraft()).toMatchObject({
    title: 'Local',
    unitId: 1,
    unitEquals: 1,
    salePrice: 0,
    actualCost: null,
    stockActive: true,
  });
});
test('closed good card cannot be reopened by a late response', async () => {
  const h = harness();
  let resolve;
  h.ctx.stockApi = () => new Promise((r) => (resolve = r));
  const pending = h.ctx.stockOpenGood(3);
  h.ctx.stockCloseGood();
  resolve({
    good: { id: 3, title: 'late' },
    balances: [],
    openings: [],
    receipts: [],
    techCards: [],
    movements: { movements: [], total: 0 },
  });
  await pending;
  expect(h.get('stockGoodModal').open).toBe(false);
});
test('stock scripts share global scope with all application scripts and are versioned', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  for (const file of files) expect(html).toMatch(new RegExp('pages/' + file.replace('.', '\\.') + '\\?v='));
  const all = [...html.matchAll(/<script src="(js\/[^"?]+)\?[^\"]*"/g)].map((m) => m[1]);
  const names = new Map();
  for (const file of all) {
    const code = fs.readFileSync(path.join(__dirname, '../frontend', file), 'utf8');
    for (const m of code.matchAll(/^(?:async\s+function|function|const|let|var)\s+((?:stock|STOCK_|_stock)[\w$]*)/gm)) {
      expect({ name: m[1], previous: names.get(m[1]) }).toEqual({ name: m[1], previous: undefined });
      names.set(m[1], file);
    }
  }
  expect(html.match(/data-p="stock"/g) || []).toHaveLength(16);
});
test('document totals round each line to kopeks and badges escape nothing untrusted', () => {
  const { ctx } = harness();
  expect(
    ctx.stockLinesTotal([
      { qty: 3, costPerUnit: 0.1, discount: 0 },
      { qty: 1, costPerUnit: 1, discount: 10 },
    ]),
  ).toBe(120);
  expect(ctx.stockDocBadge({ origin: 'yclients', status: 'cancelled' })).toContain('Отменён');
  expect(
    ctx.stockDocumentHtml({
      id: 1,
      kind: 'receipt',
      origin: 'loyalpro',
      status: 'posted',
      comment: '<script>x</script>',
      lines: [],
    }),
  ).not.toContain('<script>');
});
test('sale rejects mismatch and bonus payments, gift has no payments', () => {
  const { ctx } = harness();
  expect(() => ctx.stockCheckPayments([{ method: 'cash', amount: 9 }], 1000, false)).toThrow();
  expect(() => ctx.stockCheckPayments([{ method: 'bonus', amount: 10 }], 1000, false)).toThrow();
  expect(() => ctx.stockCheckPayments([], 0, true)).not.toThrow();
  expect(() => ctx.stockCheckPayments([{ method: 'cash', amount: 1 }], 0, true)).toThrow();
});
test('inventory difference is signed and turnover CSV neutralizes formulas', () => {
  const { ctx } = harness();
  expect(ctx.stockInvRows([{ good_row_id: 1, expected_base: 5, counted_base: 3 }])[0].diff).toBe(-2);
  expect(ctx.stockInvRows([{ good_row_id: 1, expected_base: 5, counted_base: null }])[0].diff).toBeNull();
  expect(ctx.stockCsvCell('=HYPERLINK("evil")')).toContain("'=HYPERLINK");
  expect(ctx.stockTurnoverRows([{ title: 'Cream' }, { title: 'Soap' }], { search: 'soap' })).toHaveLength(1);
});

test('stock API keeps validation lists and flags uncertain write outcomes', async () => {
  const h = harness();
  h.ctx.fetch.mockResolvedValue({ ok: false, status: 400, json: async () => ({ errors: ['first', 'second'] }) });
  await expect(h.ctx.stockApi('/sales', {})).rejects.toMatchObject({
    status: 400,
    message: 'first\nsecond',
    uncertain: false,
  });
  h.ctx.fetch.mockRejectedValue(new Error('synthetic timeout'));
  await expect(h.ctx.stockApi('/sales', {})).rejects.toMatchObject({ uncertain: true });
});
test('uncertain sale locks resubmit until operator reviews operations', async () => {
  const h = harness();
  h.ctx.stockSaleDraft = () => ({ lines: [] });
  h.ctx.stockApi = jest.fn().mockRejectedValue(Object.assign(new Error('unknown result'), { uncertain: true }));
  await h.ctx.stockSaveSale({ preventDefault() {} });
  await h.ctx.stockSaveSale({ preventDefault() {} });
  expect(h.ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(h.get('stockSaleSave').disabled).toBe(true);
});
test('sale draft keeps Moscow date, comment and one request id for an unpaid sale', () => {
  const h = harness();
  h.run(`_stockSale.clientId=7;_stockSale.recordId=90;_stockSale.requestId='00000000-0000-4000-8000-000000000001';`);
  h.ctx.stockReadLines = () => [{ goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 10, discount: 0 }];
  h.get('stockSaleGift').checked = false;
  h.get('stockSaleStorage').value = '2';
  h.get('stockSaleStaff').value = '30';
  h.get('stockSaleDate').value = '2026-11-15';
  h.get('stockSaleHour').value = '9';
  h.get('stockSaleMinute').value = '5';
  h.get('stockSaleComment').value = 'synthetic';
  h.get('stockSaleCash').value = '0';
  h.get('stockSaleCard').value = '0';
  const draft = h.ctx.stockSaleDraft('unpaid');
  expect(draft).toMatchObject({
    clientId: 7, recordId: 90, storageId: 2, masterStaffYcId: 30,
    docDate: '2026-11-15T09:05:00+03:00', comment: 'synthetic', unpaid: true,
    payments: [], requestId: '00000000-0000-4000-8000-000000000001',
  });
  expect(draft).not.toHaveProperty('abonements');
  expect(draft).not.toHaveProperty('phone');
});
test('sale UI renders a calculated row amount and read-only client fields', () => {
  const { ctx } = harness();
  const rows = ctx.stockLinesHtml('stockSale', [{ goodRowId: 3, qty: 2, unitType: 1, costPerUnit: 10, discount: 15 }], [{ id: 3, title: 'Synthetic', unit: 'шт', service_unit: 'мл' }]);
  expect(rows).toContain('17,00');
  expect(rows).toContain('Название или артикул');
  const html = ctx.stockSaleClientFields({ displayName: 'Synthetic', firstName: 'Name', lastName: 'Last', patronymic: 'Middle', phone: '', email: '' });
  expect(html).toContain('readonly');
  expect(html).not.toContain('undefined');
});
test('the abonement picker requires a granted sale permission', () => {
  const { ctx } = harness();
  for (const [role, sellAbonement] of [['owner', true], ['admin', false], ['admin_cashier', true], ['specialist', false]]) {
    ctx.ME = { role, abonementAccess: { sellAbonement } };
    const form = ctx.stockSaleFormHtml({ staff: [], storages: [] }, {});
    expect(form.includes('stockSaleChooseAbonement')).toBe(sellAbonement);
  }
});
test('cashier opens a paid abonement sale with only its scoped data', async () => {
  const h = harness();
  h.ctx.ME = { role: 'admin_cashier', abonementAccess: { sellAbonement: true } };
  h.ctx.stockApi = jest.fn().mockResolvedValue({ staff: [{id: 10, name: 'Synthetic'}], paymentMethods: { cash: true } });
  h.ctx.stockSaleShowGoods = jest.fn();
  h.get('stockSaleModal').setAttribute = jest.fn();
  await h.ctx.stockSaleOpen();
  expect(h.ctx.stockApi).not.toHaveBeenCalled();
  await h.ctx.stockSaleOpen({ kind: 'abonement', fromJournal: true });
  expect(h.ctx.stockApi.mock.calls).toEqual([['/sales/abonement-options']]);
  expect(h.ctx.stockSaleShowGoods).toHaveBeenCalledWith(true);
  expect(h.get('stockSaleSaveUnpaid').hidden).toBe(true);
  expect(h.get('stockSaleSaveUnpaid').disabled).toBe(true);
  const form = h.get('stockSaleBody').innerHTML;
  expect(form).toContain('Продажа абонемента');
  expect(form).toContain('Synthetic');
  for (const control of ['stockSaleStorage', 'stockSalePhone', 'stockSaleEmail', 'stockSaleGift', 'Добавить товар']) expect(form).not.toContain(control);
  h.run('_stockSale.clientId = 7; _stockSale.client = { displayName: "Synthetic" };');
  h.get('stockSaleStaff').value = '10';
  h.get('stockSaleCash').value = '40';
  h.ctx.stockReadLines = () => [{ typeId: 5, qty: 1, costPerUnit: 40, discount: 0 }];
  const draft = h.ctx.stockSaleDraft();
  expect(draft).toMatchObject({ clientId: 7, lines: [], payments: [{method: 'cash', amount: 40}] });
  expect(draft).not.toHaveProperty('phone');
});
test('stock abonement document controls use the separate refund and sale permissions', () => {
  const { ctx } = harness();
  const document = { id: 8, kind: 'sale', origin: 'loyalpro', status: 'posted', outstandingAmount: 10, abonements: [{ title: 'Synthetic pass' }] };
  ctx.ME = { role: 'admin', abonementAccess: { refundAbonement: true } };
  expect(ctx.stockDocumentHtml(document)).toContain('Отменить продажу');
  expect(ctx.stockDocumentHtml(document)).not.toContain('Принять оплату');
  ctx.ME.abonementAccess = { sellAbonement: true };
  expect(ctx.stockDocumentHtml(document)).toContain('Принять оплату');
  expect(ctx.stockDocumentHtml(document)).not.toContain('Отменить продажу');
  const legacy = { ...document, abonements: [], hasAbonements: true };
  expect(ctx.stockDocumentHtml(legacy)).toContain('Принять оплату');
  expect(ctx.stockDocumentHtml(legacy)).not.toContain('Отменить продажу');
  const goods = { ...document, abonements: [] };
  expect(ctx.stockDocumentHtml(goods)).toContain('Принять оплату');
  expect(ctx.stockDocumentHtml(goods)).toContain('Отменить продажу');
});
test('mixed sale uses one payment total and sends only the selected types and quantities', () => {
  const h = harness();
  h.run('_stockSale.clientId = 7; _stockSale.client = { phone: String(70000000000) };');
  const goods = { goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 10, discount: 0 };
  h.ctx.stockReadLines = () => [goods, { typeId: 5, qty: 2, costPerUnit: 40, discount: 0 }];
  h.get('stockSaleStaff').value = '30';
  h.get('stockSaleCash').value = '60';
  h.get('stockSaleCard').value = '30';
  expect(h.ctx.stockSaleDraft()).toMatchObject({
    clientId: 7, masterStaffYcId: 30, phone: h.run('_stockSale.client.phone'),
    lines: [goods], abonements: [{ typeId: 5, qty: 2, expectedPrice: 40 }],
    payments: [{ method: 'cash', amount: 60 }, { method: 'card', amount: 30 }],
  });
  h.get('stockSaleCash').value = '59';
  expect(() => h.ctx.stockSaleDraft()).toThrow('Оплаты наличными и картой');
});
test('a sale with abonements requires a selected employee, client phone and whole quantities', () => {
  const h = harness();
  h.run('_stockSale.clientId = 7;');
  const line = { typeId: 5, qty: 1, costPerUnit: 40, discount: 0 };
  h.ctx.stockReadLines = () => [line];
  h.get('stockSaleStaff').value = '30';
  expect(() => h.ctx.stockSaleDraft('unpaid')).toThrow('телефон');
  h.run('_stockSale.client = { phone: String(70000000000) };');
  h.get('stockSaleStaff').value = '';
  expect(() => h.ctx.stockSaleDraft('unpaid')).toThrow('сотрудника');
  h.get('stockSaleStaff').value = '30';
  line.qty = 1.5;
  expect(() => h.ctx.stockSaleDraft('unpaid')).toThrow('Количество абонементов');
  line.qty = 101;
  expect(() => h.ctx.stockSaleDraft('unpaid')).toThrow('Количество абонементов');
  line.qty = 1;
  expect(h.ctx.stockSaleDraft('unpaid')).toMatchObject({ storageId: null, lines: [], unpaid: true });
});
test('sale confirmation shows every issued code and the stock document shows pending issuance', async () => {
  const h = harness();
  const abonements = [{ title: 'Synthetic <pass>', cost: 40, number: 'AB-123' }, { title: 'Synthetic <pass>', cost: 40, number: 'AB-124' }];
  h.ctx.stockSaleDraft = () => ({ abonements: [{ typeId: 5, qty: 2 }] });
  h.ctx.stockApi = jest.fn().mockResolvedValue({ document: { id: 8, abonements } });
  h.ctx.stockRefreshAfterWrite = jest.fn().mockResolvedValue();
  const sale = h.get('stockSaleModal');
  sale.showModal();
  await h.ctx.stockSaveSale({ preventDefault() {} });
  expect(sale.open).toBe(true);
  expect(h.get('stockSaleBody').innerHTML).toContain('AB-123');
  expect(h.get('stockSaleBody').innerHTML).toContain('AB-124');
  expect(h.get('stockSaleBody').innerHTML).toContain('Synthetic &lt;pass&gt;');
  const document = { id: 8, kind: 'sale', abonements: [{ title: 'Synthetic pass', cost: 40, number: null }] };
  expect(h.ctx.stockDocumentHtml(document)).toContain('Ожидает оплаты');
});
test('late payment form is available only for a local posted sale with debt', () => {
  const { ctx } = harness();
  const html = ctx.stockSaleLatePaymentHtml({ id: 4, kind: 'sale', origin: 'loyalpro', status: 'posted', outstandingAmount: 5 });
  expect(html).not.toMatch(/\sonclick=/);
  const binding = html.match(/data-ui-click="([^"]+)" data-ui-click-args="([^"]+)"/);
  expect(binding).not.toBeNull();
  expect(JSON.parse(binding[2])).toEqual([4]);
  const dispatch = vm.createContext({ stockPaySale: jest.fn() });
  for (const file of ['ui-events.js', 'dynamic-events.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/core', file), 'utf8'), dispatch);
  }
  const attrs = { 'data-ui-click': binding[1], 'data-ui-click-args': binding[2] };
  let click;
  const button = {
    hasAttribute: name => Object.hasOwn(attrs, name),
    getAttribute: name => attrs[name],
    addEventListener: (type, callback) => { if (type === 'click') click = callback; },
  };
  vm.runInContext('UIEvents', dispatch).bind(button);
  click.call(button, {});
  expect(dispatch.stockPaySale).toHaveBeenCalledWith(4);
  expect(ctx.stockSaleLatePaymentHtml({ id: 4, kind: 'sale', origin: 'yclients', status: 'posted', outstandingAmount: 5 })).toBe('');
});
test('late payment retries with the same payment id and snapshot after a refresh failure', async () => {
  const h = harness();
  h.get('stockSalePaymentAmount').value = '3';
  h.get('stockSalePaymentMethod').value = 'card';
  h.ctx.stockPaymentUuid = () => '00000000-0000-4000-8000-000000000002';
  h.ctx.stockApi = jest.fn()
    .mockResolvedValueOnce({ payment: {} })
    .mockResolvedValueOnce({ id: 4, kind: 'sale', origin: 'loyalpro', status: 'posted', total_cost: 10, lines: [], payments: [], outstandingAmount: 7 })
    .mockResolvedValueOnce({ cash:true,card:true });
  h.ctx.stockRefreshAfterWrite = jest.fn().mockRejectedValueOnce(new Error('refresh failed')).mockResolvedValueOnce();
  await h.ctx.stockPaySale(4);
  expect(h.run('_stockDoc.salePayment')).toMatchObject({ documentId: 4, paymentId: '00000000-0000-4000-8000-000000000002', method: 'card', amount: 3 });
  h.ctx.stockApi.mockResolvedValueOnce({ payment: {} }).mockResolvedValueOnce({ id: 4, kind: 'sale', origin: 'loyalpro', status: 'posted', total_cost: 10, lines: [], payments: [], outstandingAmount: 7 })
    .mockResolvedValueOnce({ cash:true,card:true });
  await h.ctx.stockPaySale(4);
  const writes = h.ctx.stockApi.mock.calls.filter(([url]) => url === '/sales/4/payments');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(h.run('_stockDoc.salePayment')).toBeNull();
});
test('invalid inventory count blocks posting rather than using the previous persisted value', async () => {
  const h = harness();
  h.run('_stockInv.doc={id:1,lines:[]};');
  h.ctx.stockInventoryChanged(1, '');
  await expect(h.ctx.stockFlushInventory()).rejects.toThrow('факт');
});

test.each(['unknown POST result', 'failed detail refresh'])('late payment keeps its key and payload after %s', async (failure) => {
  const h = harness();
  h.get('stockSalePaymentAmount').value = '4';
  h.get('stockSalePaymentMethod').value = 'cash';
  const error = Object.assign(new Error('Synthetic failure'), { uncertain: failure === 'unknown POST result' });
  const api = jest.fn();
  if (failure === 'unknown POST result') api.mockRejectedValueOnce(error);
  else api.mockResolvedValueOnce({ outstandingAmount: 6 }).mockRejectedValueOnce(error);
  api.mockResolvedValueOnce({ outstandingAmount: 6 }).mockResolvedValueOnce({ id: 10, kind: 'sale', origin: 'loyalpro', status: 'posted', outstandingAmount: 6 });
  h.ctx.stockApi = api;
  h.ctx.stockRefreshAfterWrite = jest.fn().mockResolvedValue();
  await h.ctx.stockPaySale(10);
  h.get('stockSalePaymentAmount').value = '6';
  h.get('stockSalePaymentMethod').value = 'card';
  await h.ctx.stockPaySale(10);
  const writes = api.mock.calls.filter(([url]) => url.endsWith('/payments'));
  expect(writes).toHaveLength(2);
  expect(writes[1][1]).toEqual(writes[0][1]);
  expect(writes[1][1]).toMatchObject({ amount: 4, method: 'cash' });
});
test('known rejected late payment allows amount correction', async () => {
  const h = harness();
  h.get('stockSalePaymentAmount').value = '50';
  h.get('stockSalePaymentMethod').value = 'cash';
  h.ctx.stockApi = jest.fn().mockRejectedValueOnce(Object.assign(new Error('overpayment'), { status: 409, uncertain: false }))
    .mockResolvedValueOnce({ outstandingAmount: 0 }).mockResolvedValueOnce({ id: 10, kind: 'sale' });
  h.ctx.stockRefreshAfterWrite = jest.fn().mockResolvedValue();
  await h.ctx.stockPaySale(10);
  h.get('stockSalePaymentAmount').value = '5';
  await h.ctx.stockPaySale(10);
  expect(h.ctx.stockApi.mock.calls[1][1].amount).toBe(5);
});

function htmlElementById(html, tag, id) {
  const open = new RegExp(`<${tag}\\b[^>]*\\bid="${id}"[^>]*>`, 'i').exec(html);
  if (!open) return '';
  const tags = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  tags.lastIndex = open.index;
  let depth = 0;
  for (const match of html.matchAll(tags)) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(open.index, match.index + match[0].length);
  }
  return '';
}

const STOCK_SIDEBAR_ITEMS = [
  ['storages', 'Склады'], ['goods', 'Товары'], ['tech-cards', 'Технологические карты'],
  ['docs', 'Складские операции'], ['inventory', 'Инвентаризация'],
  ['labels', 'Печать товарных ценников'], ['reports', 'Отчеты'], ['settings', 'Настройки'],
];

test('stock sidebar has the reference group and ordered children in both menus', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  for (const navId of ['mainNav', 'mnavList']) {
    const nav = htmlElementById(html, 'nav', navId);
    const groupOpen = /<div\b[^>]*class="[^"]*nav-grp[^"]*"[^>]*data-grp="stock"[^>]*>/.exec(nav);
    expect(groupOpen).not.toBeNull();
    // Children carry both the shared page route and their own section route.
    const items = [...nav.matchAll(/<div\b([^>]*data-stock-tab="[^"]+"[^>]*)>([\s\S]*?)<\/div>/g)].map(m => ({
      tab: /data-stock-tab="([^"]+)"/.exec(m[1])[1],
      label: m[2].replace(/<[^>]*>/g, '').trim(),
      attrs: m[1],
    }));
    expect(items.map(x => [x.tab, x.label])).toEqual(STOCK_SIDEBAR_ITEMS);
    for (const item of items) {
      expect(item.attrs).toContain('data-p="stock"');
      expect(item.attrs).toContain('data-roles="' + (item.tab === 'settings' ? 'owner' : ['goods','tech-cards','docs'].includes(item.tab) ? 'owner,admin,admin_cashier' : 'owner,admin') + '"');
    }
    expect(nav.slice(groupOpen.index)).toMatch(/aria-expanded="(?:true|false)"/);
    expect(nav.indexOf('Клиника')).toBeLessThan(groupOpen.index);
  }
});

test('stock keeps compatible panes and replaces the horizontal primary tabs with a section heading', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  const page = htmlElementById(html, 'div', 'page-stock');
  expect(page).toMatch(/<h1\b[^>]*id="stockSectionTitle"/);
  expect(page).toContain('id="stockSectionTitle"');
  expect(page).not.toMatch(/id="stockTabBtn-/);
  for (const tab of ['goods', 'docs', 'balances', 'suppliers', 'turnover', 'tech-cards', 'inventory', 'settings', 'storages', 'labels']) {
    expect(page).toContain('id="stockTab-' + tab + '"');
  }
});

test('stock page title uses the warehouse label', () => {
  const source = fs.readFileSync(path.join(__dirname, '../frontend/js/core/nav.js'), 'utf8');
  const declaration = /const\s+NAV_PAGE_TITLES\s*=\s*(\{[\s\S]*?\})\s*;/.exec(source);
  expect(declaration).not.toBeNull();
  const titles = vm.runInNewContext(`(${declaration[1]})`);
  expect(titles.stock).toBe('Склад');
});

test.each(['navigation', 'role'])('late stock dictionaries cannot restore stock after %s changes', async (change) => {
  const h = harness();
  let resolve;
  h.ctx.stockApi = jest.fn(() => new Promise(r => { resolve = r; }));
  h.ctx.stockRenderFilters = jest.fn();
  h.ctx.stockOnHashArg = jest.fn();
  h.ctx.stockLoadCounters = jest.fn();
  const loading = h.ctx.loadStock();
  if (change === 'navigation') h.ctx.location.hash = '#other';
  else h.ctx.ME = { role: 'specialist' };
  resolve({ storages: [], units: [], suppliers: [], staff: [], categories: [] });
  await loading;
  expect(h.ctx.stockRenderFilters).not.toHaveBeenCalled();
  expect(h.ctx.stockOnHashArg).not.toHaveBeenCalled();
  expect(h.ctx.stockLoadCounters).not.toHaveBeenCalled();
});

test('new stock load owns the dictionaries when an older response arrives last', async () => {
  const h = harness();
  const pending = [];
  h.ctx.stockApi = jest.fn(() => new Promise(resolve => pending.push(resolve)));
  h.ctx.stockRenderFilters = jest.fn();
  h.ctx.stockOnHashArg = jest.fn();
  h.ctx.stockLoadCounters = jest.fn();
  const older = h.ctx.loadStock();
  const newer = h.ctx.loadStock();
  pending[1]({ storages: [{ id: 2 }], units: [], suppliers: [], staff: [], categories: [] });
  await newer;
  pending[0]({ storages: [{ id: 1 }], units: [], suppliers: [], staff: [], categories: [] });
  await older;
  expect(h.run('_stock.dictionaries.storages[0].id')).toBe(2);
  expect(h.ctx.stockRenderFilters).toHaveBeenCalledTimes(1);
  expect(h.ctx.stockOnHashArg).toHaveBeenCalledTimes(1);
  expect(h.ctx.stockLoadCounters).toHaveBeenCalledTimes(1);
});

test('receipt amount and reverse price preserve discounted fractional quantities', () => {
  const { ctx } = harness();
  expect(ctx.stockReceiptAmount({ qty: 1.5, costPerUnit: 123.45, discount: 10 })).toBe(166.66);
  const price = ctx.stockReceiptPrice(17.23, 3, 15);
  expect(ctx.stockReceiptAmount({ qty: 3, costPerUnit: price, discount: 15 })).toBe(17.23);
  expect(ctx.stockReceiptPrice(10, 0, 0)).toBeNull();
  expect(ctx.stockReceiptPrice(10, 1, 100)).toBeNull();
});
test('receipt date splits in Moscow across UTC day and year boundary', () => {
  const { ctx } = harness();
  expect(ctx.stockReceiptDate('2026-12-31T22:04:00Z')).toEqual({ date: '2027-01-01', hour: '01', minute: '04' });
  expect(ctx.stockReceiptDate('2026-12-12T21:00:00Z')).toEqual({ date: '2026-12-13', hour: '00', minute: '00' });
});
test('receipt body drops only the empty trailing row and carries immutable edit version', () => {
  const { ctx } = harness();
  const line = { goodRowId: 7, qty: 2, costPerUnit: 0, unitType: 2, discount: 100 };
  const rows = ctx.stockReceiptRows([line, {}]);
  expect(rows).toHaveLength(2);
  expect(rows[1].goodRowId).toBeNull();
  expect(ctx.stockReceiptRows(rows)).toHaveLength(2);
  expect(ctx.stockReceiptBody({ storageId: '4', supplierId: '8', date: '2026-12-12', hour: 9, minute: 5, isPaid: true, updatedAt: '2026-12-12T00:00:00Z' }, rows)).toEqual({ kind: 'receipt', storageId: 4, supplierId: 8, docDate: '2026-12-12T09:05:00+03:00', isPaid: true, comment: '', updatedAt: '2026-12-12T00:00:00Z', lines: [line] });
});
test('receipt edit action is limited to local posted receipts and blank row cannot submit values', () => {
  const { ctx } = harness();
  const doc = { id: 8, kind: 'receipt', origin: 'loyalpro', status: 'posted' };
  expect(ctx.stockReceiptEditHtml(doc)).toContain('data-stock-receipt-edit="8"');
  for (const change of [{ kind: 'sale' }, { origin: 'yclients' }, { status: 'cancelled' }]) expect(ctx.stockReceiptEditHtml({ ...doc, ...change })).toBe('');
  const html = ctx.stockReceiptLineHtml(ctx.stockReceiptRows([])[0], 0);
  expect(html).toContain('data-receipt-empty');
  expect(html).toContain('Введите название или артикул товара');
  expect(html.match(/disabled/g)).toHaveLength(6);
});
test('receipt amount is read-only at 100 percent discount and product titles are escaped', () => {
  const { ctx } = harness();
  const html = ctx.stockReceiptLineHtml({ goodRowId: 7, title: '<script>', qty: 2, costPerUnit: 100, discount: 100, unitType: 1 }, 0);
  expect(html).toContain('readonly');
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('<script>');
});

test('receipt import metadata renders units even outside the initial catalog', () => {
  const { ctx } = harness();
  const html = ctx.stockReceiptLineHtml({ goodRowId: 9001, title: 'Imported', unit: 'флакон', service_unit: 'мл', qty: 25, costPerUnit: 3, discount: 0, unitType: 2 }, 0);
  expect(html).toContain('>флакон</option>');
  expect(html).toContain('value="2" selected>мл</option>');
});
test.each([409, 503])('receipt failed save blocks unsafe retry for status %s', async (status) => {
  const h = harness();
  h.run("STOCK_RECEIPT.id = 12; STOCK_RECEIPT.updatedAt = '2026-12-12T00:00:00Z';");
  h.ctx.stockReceiptDraft = jest.fn(() => ({ kind: 'receipt', updatedAt: '2026-12-12T00:00:00Z', lines: [] }));
  h.ctx.stockApi = jest.fn().mockRejectedValue(Object.assign(new Error('Synthetic failure'), { status, uncertain: status === 503 }));
  await h.ctx.stockReceiptSave();
  await h.ctx.stockReceiptSave();
  expect(h.ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(h.ctx.stockApi).toHaveBeenCalledWith('/documents/12', expect.objectContaining({ updatedAt: '2026-12-12T00:00:00Z' }), 'PUT');
  expect(h.get('stockDocSave').disabled).toBe(true);
  expect(h.get('stockDocError').textContent).toContain('Synthetic failure');
});

test('sale picker separates goods and passes with matching ids and merges repeated selections', () => {
  const h = harness();
  const items = h.ctx.stockSaleItems(
    [{id:8,title:'<cream>',category_path:[{title:'Косметика'},{title:'Лицо'}],sale_price:100}],
    {groups:[{id:2,title:'Курс'}],types:[{id:8,title:'RSL',groupId:2,price:200},{id:9,archived:true}]}
  );
  expect(items.map(i=>i.key)).toEqual(['g8','a8']);
  const html = h.ctx.stockSaleFolders(items, '', new Set(['g8']));
  expect(html).toContain('&lt;cream&gt;');
  expect(html).toContain('Косметика');
  expect(html).toContain('Лицо');
  expect(html).toContain('Курс');
  expect(h.ctx.stockSaleFolders(items,'rsl',new Set())).not.toContain('cream');
  const lines = h.ctx.stockSaleMerge([{goodRowId:0}],items);
  expect(lines).toMatchObject([{goodRowId:8,qty:1,costPerUnit:100},{typeId:8,qty:1,costPerUnit:200}]);
  expect(h.ctx.stockSaleMerge(lines,items).map(l=>l.qty)).toEqual([2,2]);
});

test('pass fields keep one escaped code for each unit and the draft preserves them', () => {
  const h = harness();
  const html = h.ctx.stockSaleCodeFields(2,['A-1','<bad>']);
  expect(html.match(/data-pass-code/g)).toHaveLength(2);
  expect(html).toContain('&lt;bad&gt;');
  h.run('_stockSale.clientId=7; _stockSale.client={phone:String(70000000000)};');
  h.get('stockSaleStaff').value = '30';
  h.ctx.stockReadLines = () => [{typeId:2,qty:2,codes:['A-1','A-2'],costPerUnit:20,discount:0}];
  expect(h.ctx.stockSaleDraft('unpaid').abonements[0].codes).toEqual(['A-1','A-2']);
});
test('checkout allocates split payments in kopecks, escaping sale details', () => {
  const {ctx} = harness();
  const html = ctx.stockSaleBill([{title:'<X>',qty:1,amount:900},{title:'Y',qty:1,amount:1100}],
    [{method:'cash',amount:501},{method:'card',amount:500}]);
  expect(html).toContain('&lt;X&gt;');
  expect(html).toContain('Наличные + Карта');
  expect(html).toContain('9,99');
  expect(html).toContain('10,01');
});

test('certificate picker and typed product selection both render one code per certificate', () => {
  const { ctx, get, run } = harness();
  const state = run('_stockSale');
  state.certTypes = [{id:8,title:'Gift',price:90},{id:9,title:'Batch',price:40,preprinted:true}];
  const items = ctx.stockSaleItems([{id:8,title:'Cream',sale_price:5}],{types:[{id:8,title:'Pass',price:25}]},state.certTypes);
  expect(items.map(i=>i.key)).toEqual(['g8','a8','c8','c9']);
  const mixed = ctx.stockSaleMerge([],items);
  expect(mixed).toHaveLength(4);
  const html = ctx.stockLinesHtml('stockSale',mixed,[]);
  expect(html).toContain('c8 — Gift');
  expect(html).toContain('data-certificate-type="8"');
  expect(html.match(/data-certificate-code/g)).toHaveLength(2);
  expect(html.match(/data-generate-code/g)).toHaveLength(2);
  expect(html).toContain('Номер из тиража');
  ctx.stockReadLines = () => [{goodRowId:0}];
  ctx.stockLineGood('stockSale',0,'c8 — Gift');
  expect(get('stockSaleLines').innerHTML).toContain('data-certificate-code');
  expect(state.lines[0]).toMatchObject({certificateId:8,costPerUnit:90});
  expect(ctx.stockSaleCodeFields(2,['TEST01','TEST02'],state.certTypes[0]).match(/data-certificate-code/g)).toHaveLength(2);
});

test.each(['cash','card'])('one %s click submits immediately, only confirmed payment turns green', async method => {
  const { ctx, get, run } = harness();
  const modal = get('stockSaleModal');
  modal.classList.add = jest.fn();
  const section = get('stockSaleCheckout');
  section.querySelector = () => ({focus() {}});
  get('stockSaleSplit').querySelector = () => ({});
  ctx.stockRefreshAfterWrite = jest.fn();
  ctx.stockReadLines = () => [{certificateId:3,qty:1,codes:['TEST01'],costPerUnit:90,discount:0}];
  run('_stockSale.certTypes=[{id:3, price:90}]');
  ctx.stockSaleCheckout([{title:'Synthetic',qty:1,certificateId:3,amount:9000}],9000);
  expect(section.innerHTML).toContain('data-tab="split" hidden');
  expect(get('stockSaleActions').style.display).toBe('none');
  let done;
  ctx.stockApi = jest.fn(()=>new Promise(resolve=>{done=resolve;}));
  const click = () => section.onclick({target:{closest:()=>({dataset:{method}})}});
  const result = click();
  click();
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(ctx.stockApi).toHaveBeenCalledWith('/sales',expect.objectContaining({
    payments:[{method,amount:90}],lines:[],certificates:[{typeId:3,code:'TEST01',expectedPrice:90}],
  }));
  expect(modal.classList.add).not.toHaveBeenCalled();
  done({document:{paymentStatus:'paid',outstandingAmount:0,certificates:[{title:'Synthetic',code:'TEST01'}]}});
  await result;
  expect(modal.classList.add).toHaveBeenCalledWith('sale-paid');
  expect(get('stockSaleBody').innerHTML).toContain('Всё оплачено');
  expect(get('stockSaleBody').innerHTML).toContain('TEST01');
});

test('failed payment preserves the basket, without a paid state', async () => {
  const {ctx,get,run} = harness();
  run('_stockSale.checkout={total:100,remaining:0,parts:[],items:[]}');
  get('stockSaleCheckout').replaceChildren = jest.fn();
  get('stockSaleSave').focus = jest.fn();
  ctx.stockSaleDraft = () => ({});
  ctx.stockApi = jest.fn().mockRejectedValue(Object.assign(new Error('Отказ'),{status:409}));
  await ctx.stockSubmitSale('paid');
  expect(get('stockSaleError').textContent).toBe('Отказ');
  expect(get('stockSaleEditor').hidden).toBe(false);
  expect(get('stockSaleBody').innerHTML).not.toContain('Всё оплачено');
});

test('certificate cancellation checks eligibility and retries the same refund without a stock cancellation', async () => {
  const { ctx, get, run } = harness();
  const doc = {id:8,kind:'sale',origin:'loyalpro',status:'posted',gift_certificate_id:17,total_cost:90,outstandingAmount:90};
  await ctx.stockLoadDocumentPaymentMethods(doc);
  expect(ctx.api).not.toHaveBeenCalled();
  expect(ctx.stockDocumentHtml(doc)).not.toMatch(/Отменить продажу|Принять оплату/);
  ctx.ME.certificateAccess = {viewCertificates:true, refundCertificate:true};
  ctx.api.mockResolvedValueOnce({item:{id:17,refundable:false}});
  await ctx.stockLoadDocumentPaymentMethods(doc);
  expect(ctx.stockDocumentHtml(doc)).not.toContain('Отменить продажу');
  ctx.api.mockResolvedValueOnce({item:{id:17,refundable:true}});
  await ctx.stockLoadDocumentPaymentMethods(doc);
  expect(ctx.stockDocumentHtml(doc)).toContain('Отменить продажу');
  run('_stockDoc').openDocument = doc;
  ctx.confirm = jest.fn(()=>true);
  ctx.stockRefreshAfterWrite = jest.fn();
  ctx.api.mockClear();
  await ctx.stockCancelDocument(8);
  expect(ctx.api).not.toHaveBeenCalled();
  get('stockCancelReason').value = 'Synthetic';
  ctx.api.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
  await ctx.stockCancelDocument(8);
  expect(get('stockCancelReason').readOnly).toBe(true);
  await ctx.stockCancelDocument(8);
  expect(ctx.api.mock.calls[0]).toEqual(['POST','/api/certificates/passes/17/refund',{reason:'Synthetic',requestId:expect.any(String)}]);
  expect(ctx.api.mock.calls[1]).toEqual(ctx.api.mock.calls[0]);
  expect(ctx.stockRefreshAfterWrite).toHaveBeenCalledTimes(1);
});

test('certificate lookup failure keeps the stock document readable without cancellation or late payment', async () => {
  const { ctx, get } = harness();
  ctx.ME.certificateAccess = {viewCertificates:true, refundCertificate:true};
  ctx.stockApi = jest.fn().mockResolvedValue({id:8,kind:'sale',origin:'loyalpro',status:'posted',
    gift_certificate_id:17,total_cost:90,outstandingAmount:90});
  ctx.api.mockRejectedValueOnce(new Error('timeout'));
  await ctx.stockOpenDocument(8);
  expect(get('stockDocModal').open).toBe(true);
  expect(get('stockDocBody').innerHTML).not.toMatch(/Отменить продажу|Принять оплату/);
  expect(get('stockDocError').textContent).toContain('Не удалось проверить');
});
test('local article and target stock preserve zero and can be cleared', () => {
  const h = harness();
  h.get('stockGoodArticle').value = ' SKU-1 ';
  h.get('stockGoodDesired').value = '0';
  expect(h.ctx.stockGoodFormDraft()).toMatchObject({ article: 'SKU-1', desiredAmount: 0 });
  h.get('stockGoodArticle').value = ' ';
  h.get('stockGoodDesired').value = '';
  expect(h.ctx.stockGoodFormDraft()).toMatchObject({ article: null, desiredAmount: null });
});
test('mirrored identifiers are escaped, visible and excluded from edits', () => {
  const h = harness();
  const html = h.ctx.stockGoodFields({ source: 'yclients', article: '<test>', desired_amount: '2.5' });
  expect(html).toContain('&lt;test&gt;');
  expect(html).toContain('2.5');
  expect(html).not.toContain('stockGoodArticle');
  h.run("_stock.good = { source: 'yclients' }");
  expect(Object.keys(h.ctx.stockGoodFormDraft()).sort()).toEqual(['note', 'salePrice', 'stockActive']);
});
test('movement rows show the localized operation and escaped storage', () => {
  const { ctx } = harness();
  const html = ctx.stockMovementsHtml({ movements: [{ kind: 'receipt', origin: 'loyalpro',
    storage_title: '<Main>', occurred_at: '2026-12-01T10:00:00Z', qty_base: 1, cost: 50 }], total: 1 }, { unit: 'шт', unit_equals: 1 });
  expect(html).toContain('Приход');
  expect(html).toContain('&lt;Main&gt;');
  expect(ctx.stockMovementsHtml({ movements: [], total: 0 }, {})).toContain('Движений пока нет');
});
test('card sidebar follows the catalog page, escapes titles and only offers quick edits for local goods', () => {
  const h = harness();
  h.run(`_stock.catalogPageSize = 2; _stock.catalogPage = 2;
    _stock.goods = [{id:1},{id:2},{id:3,title:'<item>',source:'loyalpro'}, {id:4,title:'External',source:'yclients'}];
    _stock.good = _stock.goods[2];`);
  h.ctx.stockRenderGoodList();
  const html = h.get('stockGoodList').innerHTML;
  expect(html).toContain('&lt;item&gt;');
  expect(html).toContain('data-good-quick="3"');
  expect(html).not.toContain('data-good-quick="4"');
  expect(html).toContain('data-good-switch="4"');
  expect(html).not.toContain('data-good-switch="1"');
  expect(html).toContain('aria-current="true"');
});
test('refusing to discard a draft blocks close and switch without loading another good', async () => {
  const h = harness();
  h.ctx.stockApi = jest.fn();
  h.ctx.window.confirm.mockReturnValue(false);
  h.ctx.stockNewGood();
  h.get('stockGoodTitle').value = 'Draft';
  await h.ctx.stockOpenGood(4);
  h.ctx.stockCloseGood();
  expect(h.ctx.stockApi).not.toHaveBeenCalled();
  expect(h.get('stockGoodModal').open).toBe(true);
  expect(h.get('stockGoodTitle').value).toBe('Draft');
});
test('card history links only positive document ids', () => {
  const { ctx } = harness();
  const html = ctx.stockMovementsHtml({ movements: [123, null, 'invalid'].map(document_id =>
    ({ document_id, kind: 'receipt', qty_base: 1 })), total: 3 }, { unit_equals: 1 });
  expect(html.match(/data-good-document=/g)).toHaveLength(1);
  expect(html).toContain('data-good-document="123"');
});
test('a late movement document cannot overlay a different card', async () => {
  const h = harness();
  h.get('stockGoodModal').open = true;
  h.ctx.stockApi = jest.fn().mockResolvedValue({ id: 33, kind: 'receipt' });
  h.ctx.stockRenderDocument = jest.fn();
  const pending = h.ctx.stockOpenDocument(33, 0);
  h.run('++_stock.cardRequest');
  await pending;
  expect(h.ctx.stockRenderDocument).not.toHaveBeenCalled();
  expect(h.get('stockDocModal').open).toBe(false);
});
test('the card keeps YCLIENTS fields read-only and shows the same labeled groups as a local product', () => {
  const h = harness();
  for (const source of ['loyalpro', 'yclients']) {
    const html = h.ctx.stockGoodFields({ source, unit: 'шт.', title: 'Крем', article: 'A-1', actual_cost: 50 });
    for (const label of ['Название в чеке', 'Единицы измерения', 'Массы', 'Система налогообложения', 'НДС', 'Желаемый остаток'])
      expect(html).toContain(label);
    expect(html).toContain('data-good-unit');
    expect(html).toContain('value="A-1"');
    if (source === 'yclients') expect(html).toMatch(/value="A-1"[^>]+readonly/);
  }
});

test('cashier deep links stay in read-only stock views', async () => {
  const { ctx, get, run } = harness();
  ctx.ME = { role: 'admin_cashier' };
  ctx.stockApi = jest.fn(async path => {
    if (path === '/catalog-filters') return { storages: [{ id: 2, title: 'Склад' }] };
    if (path.startsWith('/goods?')) return { goods: [{ id: 3, title: 'Test', balances: [{ storage_id: 2, qty_base: 7 }] }] };
    throw new Error(path);
  });
  ctx.location.hash = '#stock/settings';
  await ctx.loadStock();
  expect(run('_stock.tab')).toBe('goods');
  expect(get('stockTab-goods').innerHTML).toContain('7 ед.');
  expect(get('stockTab-goods').innerHTML).not.toMatch(/data-stock-edit|data-stock-bulk|stock-balances-1/);
  expect(get('stockCatalogTools').hidden).toBe(true);
  await ctx.stockOnHashArg('doc/1');
  expect(ctx.stockApi.mock.calls.map(([url]) => url.split('?')[0])).toEqual(['/catalog-filters', '/goods', '/goods']);
  expect(ctx.stockOpsShell()).not.toMatch(/stock-operations-actions|stockOpsClient/);
  expect(ctx.stockOperationsTable([{ document_id: 3, good_row_id: 5 }])).not.toContain('stock-docs-');
  ctx.api.mockResolvedValue({ cards: [{ id: 2, title: '<Test>' }], bindingServices: [{ tech_card_id: 2, title: 'Service' }] });
  ctx.ecoCardItemsText = () => 'Item';
  await ctx.stockOnHashArg('tech-cards');
  expect(get('stockTechCards').innerHTML).toContain('&lt;Test&gt;');
  expect(get('stockTechCards').innerHTML).toContain('Service');
  expect(get('stockTechCards').innerHTML).not.toMatch(/button|select/);
});
