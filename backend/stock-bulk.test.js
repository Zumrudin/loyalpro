'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../frontend/js/pages/stock-bulk.js'), 'utf8');
const item = { id: '27', source: 'loyalpro', updated_at: '2027-01-01T04:30:00.123456Z' };

function setup() {
  const events = {};
  const status = { classList: { toggle: jest.fn() } };
  const ctx = vm.createContext({
    _stock: { selectedGoods: new Set() }, stockApi: jest.fn(),
    stockCatalogPageRows: () => ({ rows: [item, { ...item, id: 8 }, { ...item, id: 9, source: 'yclients' }] }),
  });
  vm.runInContext(source, ctx);
  const fields = vm.runInContext('STOCK_BULK_FIELDS', ctx).map(([name, , label, attrs]) => ({
    name, value: name === 'salePrice' ? '1.00' : '', type: attrs.includes('number') ? 'number' : 'text',
    get valueAsNumber() { return Number(this.value); },
    validity: { valid: true }, matches: selector => selector === 'input',
    blur() { events.focusout({ target: this }); }, getAttribute: () => label,
  }));
  const state = ctx.stockBulkBindRow({
    querySelectorAll: () => fields, querySelector: () => status,
    addEventListener: (name, fn) => { events[name] = fn; },
  }, item);
  return { ctx, fields, status, state, enter: target => events.keydown({ key: 'Enter', target, preventDefault() {} }) };
}

test('только локальные товары страницы, при явном выборе нет подмены пустого результата всеми товарами', () => {
  const { ctx } = setup();
  expect(ctx.stockBulkRows().map(g => g.id)).toEqual(['27', 8]);
  ctx._stock.selectedGoods = new Set([9, 500]);
  expect(ctx.stockBulkRows()).toEqual([]);
  ctx._stock.selectedGoods.add(27);
  expect(ctx.stockBulkRows()).toEqual([item]);
});

test('Enter, затем blur дают один PUT, поля чисел и кодов сохраняют нули и очистку', async () => {
  const { ctx, fields, state, enter } = setup();
  ctx.stockApi.mockResolvedValue({ ...item, updated_at: 'v2' });
  fields[0].value = '0007';
  fields[1].value = '001';
  fields[2].value = '0';
  fields[3].value = '0.1250';
  fields[4].value = '1.234';
  fields[5].value = '2';
  enter(fields[0]);
  fields[0].blur();
  await state.settled();
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(ctx.stockApi).toHaveBeenCalledWith('/goods/27', {
    article: '0007', barcode: '001', salePrice: 0, actualCost: 0.125, netWeight: 1.234, grossWeight: 2,
    expectedUpdatedAt: item.updated_at,
  }, 'PUT');
  fields[1].value = '';
  fields[1].blur();
  await state.settled();
  expect(ctx.stockApi).toHaveBeenLastCalledWith('/goods/27', { barcode: null, expectedUpdatedAt: 'v2' }, 'PUT');
  expect(state.unsaved()).toBe(false);
});

test('быстрые правки в строке используют версию предыдущего ответа и оставляют только новые изменения', async () => {
  const { ctx, fields, state } = setup();
  let resolveFirst;
  ctx.stockApi.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; })).mockResolvedValue({ ...item, updated_at: 'v3' });
  fields[0].value = 'A';
  fields[0].blur();
  fields[2].value = '5';
  fields[2].blur();
  await Promise.resolve();
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  resolveFirst({ ...item, updated_at: 'v2' });
  await state.settled();
  expect(ctx.stockApi).toHaveBeenLastCalledWith('/goods/27', { salePrice: 5, expectedUpdatedAt: 'v2' }, 'PUT');
});

test.each([[{ status: 409 }, /изменён/], [{ uncertain: true }, /неизвестен/]])('ошибка %j сохраняет черновик и останавливает очередь', async (error, message) => {
  const { ctx, fields, state, status } = setup();
  ctx.stockApi.mockRejectedValue(error);
  fields[0].value = 'черновик';
  fields[0].blur();
  fields[1].blur();
  await state.settled();
  fields[0].blur();
  await state.settled();
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(fields[0].value).toBe('черновик');
  expect(fields.every(f => f.readOnly)).toBe(true);
  expect(status.textContent).toMatch(message);
  expect(state.unsaved()).toBe(true);
});

test('эквивалентное число и некорректная масса не отправляются', async () => {
  const { ctx, fields, state } = setup();
  fields[2].value = '1';
  fields[2].blur();
  fields[4].value = '-1';
  fields[4].validity.valid = false;
  fields[4].blur();
  await state.settled();
  expect(ctx.stockApi).not.toHaveBeenCalled();
  expect(state.unsaved()).toBe(true);
});
