'use strict';
const fs = require('fs');
const vm = require('vm');
function harness() {
  const nodes = new Map();
  const get = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', hidden: false, addEventListener: jest.fn() }); return nodes.get(id); };
  const ctx = vm.createContext({ document: { getElementById: get, body: { classList: { add: jest.fn(), remove: jest.fn() } } }, stockEl: get,
    stockEsc: v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
    stockMoney: v => Number(v).toFixed(2) + ' ₽', ME: { role: 'owner' }, _stock: { tab: 'labels' },
    location: { hash: '#stock/labels' }, window: { addEventListener: jest.fn(), print: jest.fn() }, stockApi: jest.fn() });
  vm.runInContext(fs.readFileSync(require('path').join(__dirname, '../frontend/js/pages/stock-labels.js'), 'utf8'), ctx);
  return { ctx, get, run: s => vm.runInContext(s, ctx) };
}
test('labels escape catalog strings and preserve zero price with null fallback', () => {
  const h = harness();
  h.run(`_stockLabels.goods = [{id:1,title:'<img>',article:'<script>',local_sale_price:0,sale_price:99}]; _stockLabels.selected.add('1')`);
  expect(h.ctx.stockLabelsMarkup()).toContain('&lt;img&gt;');
  expect(h.ctx.stockLabelsMarkup()).toContain('&lt;script&gt;');
  expect(h.ctx.stockLabelsMarkup()).toContain('0.00 ₽');
  expect(h.ctx.stockLabelsPrice({local_sale_price:null,sale_price:12})).toBe('12.00 ₽');
  expect(h.ctx.stockLabelsPrice({})).toBe('Цена не указана');
});
test('filtered selection is separate and print refuses more than 500 labels', () => {
  const h = harness();
  h.run(`_stockLabels.goods = Array.from({length:6}, (_,i)=>({id:i,title:'Synthetic'})); _stockLabels.search = 'synthetic'`);
  h.ctx.stockLabelsHandle({type:'click',target:{dataset:{labelAction:'all'}}});
  h.ctx.stockLabelsSetCopies(999);
  expect(h.ctx.stockLabelsCount()).toBe(600);
  h.ctx.stockLabelsPreview(true);
  expect(h.ctx.window.print).not.toHaveBeenCalled();
  h.ctx.stockLabelsSetCopies(-2);
  expect(h.ctx.stockLabelsCount()).toBe(6);
  h.ctx.stockLabelsPreview(true);
  expect(h.ctx.window.print).toHaveBeenCalledTimes(1);
  h.ctx.ME.role = 'specialist';
  h.ctx.stockLabelsPreview(true);
  expect(h.ctx.window.print).toHaveBeenCalledTimes(1);
});
test('stale success and failure cannot replace a fresh load', async () => {
  const h = harness(); let resolve, reject;
  h.ctx.stockApi.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValueOnce({goods:[{id:2,title:'Fresh'}]});
  const first = h.ctx.stockLoadLabels(); await h.ctx.stockLoadLabels(); resolve({goods:[{id:1,title:'Old'}]}); await first;
  expect(h.run('_stockLabels.goods[0].title')).toBe('Fresh');
  h.ctx.stockApi.mockImplementationOnce(() => new Promise((r,j) => { reject=j; })).mockResolvedValueOnce({goods:[{id:3,title:'Newest'}]});
  const older = h.ctx.stockLoadLabels(); await h.ctx.stockLoadLabels(); reject(new Error('synthetic')); await older;
  expect(h.run('_stockLabels.error')).toBe('');
  expect(h.run('_stockLabels.goods[0].title')).toBe('Newest');
});
test('leaving labels invalidates requests; load error offers a safe retry', async () => {
  const h = harness(); let resolve;
  h.ctx.stockApi.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const load = h.ctx.stockLoadLabels(); h.ctx.stockResetLabels(); resolve({goods:[{id:1}]}); await load;
  expect(h.run('_stockLabels.goods.length')).toBe(0);
  h.ctx.stockApi.mockRejectedValue(new Error('<secret>'));
  await h.ctx.stockLoadLabels();
  expect(h.get('stockTab-labels').innerHTML).toContain('Повторить');
  expect(h.get('stockTab-labels').innerHTML).not.toContain('secret');
  h.ctx.ME.role='specialist'; await h.ctx.stockLoadLabels();
  expect(h.ctx.stockApi).toHaveBeenCalledTimes(2);
});

test('print mode cleans up after a print failure and errors block printing', () => {
  const h = harness();
  h.run("_stockLabels.goods = [{id:1,title:'Synthetic'}]; _stockLabels.selected.add('1')");
  h.ctx.window.print.mockImplementation(() => { throw new Error('synthetic print failure'); });
  expect(() => h.ctx.stockLabelsPreview(true)).toThrow('synthetic print failure');
  expect(h.ctx.document.body.classList.add).toHaveBeenCalledWith('stock-printing');
  expect(h.ctx.document.body.classList.remove).toHaveBeenCalledWith('stock-printing');
  expect(h.get('stockPrintArea').innerHTML).toBe('');
  h.run("_stockLabels.error = 'load'");
  h.ctx.stockLabelsPreview(true);
  expect(h.ctx.window.print).toHaveBeenCalledTimes(1);
  h.ctx.stockResetLabels();
  expect(h.get('stockTab-labels').innerHTML).toBe('');
  expect(h.run('_stockLabels.error')).toBe('');
});

test('reload clears print markup and capped catalog explains search limit', async () => {
  const h = harness();
  h.get('stockPrintArea').innerHTML = 'stale';
  h.ctx.stockApi.mockResolvedValue({goods:Array.from({length:2000}, (_,id)=>({id,title:'Synthetic'}))});
  await h.ctx.stockLoadLabels();
  expect(h.get('stockPrintArea').innerHTML).toBe('');
  expect(h.get('stockTab-labels').innerHTML).toContain('Показаны первые 2000 товаров');
});

test('card label is a separate preview, rechecks role and prints only the requested copies', () => {
  const h = harness();
  h.ctx._stock.tab = 'goods';
  h.ctx.location.hash = '#stock/goods';
  h.run("_stockLabels.goods = [{id:1,title:'Other'}]; _stockLabels.selected.add('1'); _stockLabels.copies = 4");
  const modal = h.get('stockGoodLabelModal');
  modal.showModal = jest.fn(() => { modal.open = true; });
  modal.close = jest.fn(() => { modal.open = false; });
  const form = {};
  modal.querySelector = () => form;
  h.get('stockGoodModal').open = true;
  const good = { title: '<Sample>', article: 'A&B', local_sale_price: 0 };
  h.ctx.ME.role = 'specialist';
  h.ctx.stockGoodLabelOpen(good);
  expect(modal.showModal).not.toHaveBeenCalled();
  h.ctx.ME.role = 'admin';
  h.ctx.stockGoodLabelOpen(good);
  expect(modal.innerHTML).toContain('&lt;Sample&gt;');
  expect(modal.innerHTML).toContain('A&amp;B');
  expect(modal.innerHTML).toContain('0.00 ₽');
  expect(h.ctx.window.print).not.toHaveBeenCalled();
  const submit = () => form.onsubmit({ preventDefault() {} });
  const copies = h.get('stockGoodLabelCopies');
  for (const value of ['', '0', '101', '1.5']) {
    copies.value = value;
    submit();
  }
  expect(h.ctx.window.print).not.toHaveBeenCalled();
  copies.value = '3';
  h.ctx.window.print.mockImplementation(() => {
    const html = h.get('stockPrintArea').innerHTML;
    expect(html.match(/&lt;Sample&gt;/g)).toHaveLength(3);
    expect(html).not.toContain('Other');
  });
  submit();
  expect(h.ctx.window.print).toHaveBeenCalledTimes(1);
  expect(h.get('stockPrintArea').innerHTML).toBe('');
  expect(h.ctx.stockLabelsCount()).toBe(4);
  expect(h.ctx.stockLabelsMarkup()).toContain('Other');
  expect(h.ctx.stockApi).not.toHaveBeenCalled();
  h.ctx.ME.role = 'specialist';
  submit();
  expect(h.ctx.window.print).toHaveBeenCalledTimes(1);
  h.ctx.stockResetLabels();
  expect(modal.open).toBe(false);
});
