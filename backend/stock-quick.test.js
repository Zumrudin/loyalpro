'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../frontend/js/pages/stock-quick.js'), 'utf8');
const item = { id: '17', source: 'loyalpro', title: '<Крем>', article: '007', barcode: '01', local_sale_price: '9.00', actual_cost: '0.1250' };

function setup(g = item) {
  const nodes = {}, handlers = {};
  const dialog = {
    setAttribute: jest.fn(), addEventListener: (type, fn) => { handlers[type] = fn; },
    showModal: () => { dialog.open = true; }, close: () => { dialog.open = false; handlers.close(); },
    remove: () => { delete nodes.stockQuickModal; },
    querySelector: selector => nodes[selector.slice(1)],
  };
  nodes.stockQuickForm = { reportValidity: () => true, elements: [] };
  for (const id of ['stockQuickSave', 'stockQuickCancel', 'stockQuickError']) nodes[id] = {};
  const ctx = vm.createContext({
    document: { createElement: () => dialog, body: { appendChild: el => { nodes[el.id] = el; } } },
    stockEl: id => nodes[id], stockEsc: s => s.replace('<', '&lt;'),
    stockInput: (id, label, value) => { nodes[id] = { value: String(value ?? '') }; return ''; },
    window: { confirm: jest.fn(() => true) }, stockApi: jest.fn(), stockQuickSaved: jest.fn(),
  });
  vm.runInContext(source, ctx);
  ctx.stockQuickOpen(g);
  return { ctx, dialog, nodes, submit: () => handlers.submit({ preventDefault() {} }) };
}

test('открывает только локальный товар, экранирует заголовок, отмена без записи', () => {
  expect(setup({ ...item, source: 'yclients' }).dialog.open).toBeFalsy();
  const { ctx, nodes, dialog } = setup();
  expect(dialog.innerHTML).toContain('&lt;Крем');
  nodes.stockQuickArticle.value = '023';
  ctx.window.confirm.mockReturnValueOnce(false);
  nodes.stockQuickCancel.onclick();
  expect(dialog.open).toBe(true);
  nodes.stockQuickCancel.onclick();
  expect(dialog.open).toBe(false);
  expect(ctx.stockApi).not.toHaveBeenCalled();
});
test('без изменений и при невалидных полях PUT отсутствует', async () => {
  const { ctx, nodes, dialog, submit } = setup();
  nodes.stockQuickPrice.value = '9';
  nodes.stockQuickForm.reportValidity = () => false;
  await submit();
  expect(dialog.open).toBe(true);
  nodes.stockQuickForm.reportValidity = () => true;
  await submit();
  expect(dialog.open).toBe(false);
  expect(ctx.stockApi).not.toHaveBeenCalled();
});
test('отправляет только изменения, сохраняет ноль и ведущие нули, блокирует повтор', async () => {
  const { ctx, nodes, dialog, submit } = setup();
  nodes.stockQuickPrice.value = '0';
  nodes.stockQuickBarcode.value = '';
  nodes.stockQuickArticle.value = '0001';
  const first = submit();
  await submit();
  await first;
  const body = { salePrice: 0, barcode: null, article: '0001' };
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(ctx.stockApi).toHaveBeenCalledWith('/goods/17', body, 'PUT');
  expect(ctx.stockQuickSaved).toHaveBeenCalledWith('17', body, undefined);
  expect(dialog.open).toBe(false);
});
test('ошибка валидации оставляет ввод, неизвестный результат блокирует повтор', async () => {
  const { ctx, nodes, dialog, submit } = setup();
  nodes.stockQuickCost.value = '8.1234';
  ctx.stockApi.mockRejectedValueOnce(new Error('Ошибка поля')).mockRejectedValueOnce({ uncertain: true });
  await submit();
  expect(nodes.stockQuickError.textContent).toBe('Ошибка поля');
  expect(nodes.stockQuickCost.value).toBe('8.1234');
  await submit();
  await submit();
  expect(ctx.stockApi).toHaveBeenCalledTimes(2);
  expect(ctx.stockApi).toHaveBeenCalledWith('/goods/17', { actualCost: 8.1234 }, 'PUT');
  expect(ctx.stockQuickSaved).not.toHaveBeenCalled();
  expect(dialog.open).toBe(true);
  expect(nodes.stockQuickSave.disabled).toBe(true);
});
test('ошибка перезагрузки после сохранения не повторяет запись', async () => {
  const { ctx, nodes, submit } = setup();
  nodes.stockQuickPrice.value = '10';
  ctx.stockQuickSaved.mockRejectedValueOnce(new Error('Недоступно'));
  await submit();
  await submit();
  expect(ctx.stockApi).toHaveBeenCalledTimes(1);
  expect(nodes.stockQuickError.textContent).toMatch(/сохранены/i);
});
