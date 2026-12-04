// Read-only price labels; catalog selection is deliberately independent.
const _stockLabels = { request: 0, goods: [], selected: new Set(), copies: 1, search: '', loading: false, error: '' };
function stockLabelsAllowed() { return ['owner', 'admin'].includes(ME?.role); }
function stockLabelsActive() { return stockLabelsAllowed() && _stock.tab === 'labels' && /^#stock(?:\/labels)?$/.test(location.hash); }
function stockResetLabels() {
  _stockLabels.request++;
  _stockLabels.goods = [];
  _stockLabels.selected.clear();
  _stockLabels.search = '';
  _stockLabels.copies = 1;
  _stockLabels.loading = false;
  _stockLabels.error = '';
  const host = stockEl('stockTab-labels');
  if (host) host.innerHTML = '';
  document.body.classList.remove('stock-printing');
  const print = stockEl('stockPrintArea');
  if (print) print.innerHTML = '';
}
function stockLabelsPrice(good) {
  const value = good.local_sale_price ?? good.sale_price;
  return value == null || value === '' || !Number.isFinite(Number(value)) ? 'Цена не указана' : stockMoney(value);
}
function stockLabelsFiltered() {
  const query = _stockLabels.search.trim().toLocaleLowerCase('ru');
  return _stockLabels.goods.filter(g => [g.title, g.article, g.barcode].some(v => String(v ?? '').toLocaleLowerCase('ru').includes(query)));
}
function stockLabelsCount() { return _stockLabels.selected.size * _stockLabels.copies; }
function stockLabelsSetCopies(value) {
  _stockLabels.copies = Math.min(100, Math.max(1, Math.floor(Number(value) || 1)));
}
function stockLabelsMarkup() {
  return _stockLabels.goods.filter(g => _stockLabels.selected.has(String(g.id))).map(g =>
    Array.from({ length: _stockLabels.copies }, () => `<article class="stock-price-label"><div class="stock-price-label-title">${stockEsc(g.title)}</div><strong class="stock-price-label-price">${stockEsc(stockLabelsPrice(g))}</strong><div class="stock-price-label-article">${g.article ? 'Артикул: ' + stockEsc(g.article) : ''}</div></article>`).join('')).join('');
}
function stockLabelsPreview(print = false) {
  if (!stockLabelsActive() || _stockLabels.loading || _stockLabels.error || !stockLabelsCount() || stockLabelsCount() > 500) return;
  const area = stockEl('stockPrintArea');
  const preview = stockEl('stockLabelsPreview');
  if (!area || !preview) return;
  area.innerHTML = preview.innerHTML = stockLabelsMarkup();
  preview.hidden = false;
  if (print && stockLabelsActive()) {
    document.body.classList.add('stock-printing');
    try { window.print(); } finally {
      document.body.classList.remove('stock-printing');
      area.innerHTML = '';
    }
  }
}
function stockRenderLabels() {
  const host = stockEl('stockTab-labels');
  if (!host) return;
  if (!stockLabelsAllowed()) { host.innerHTML = '<p>Нет доступа.</p>'; return; }
  if (_stockLabels.loading) { host.innerHTML = '<p role="status">Загрузка товаров…</p>'; return; }
  if (_stockLabels.error) { host.innerHTML = '<p role="alert">Не удалось загрузить товары.</p><button type="button" data-label-action="retry">Повторить</button>'; return; }
  const goods = stockLabelsFiltered();
  const count = stockLabelsCount();
  host.innerHTML = `<p>Ценник 58 × 40 мм. В настройках принтера выберите бумагу 58 × 40 мм, масштаб 100% и отключите колонтитулы.</p>
    ${_stockLabels.goods.length >= 2000 ? '<p role="status">Показаны первые 2000 товаров. Поиск работает только среди загруженных товаров.</p>' : ''}
    <label>Поиск <input id="stockLabelsSearch" data-label-action="search" value="${stockEsc(_stockLabels.search)}" placeholder="Название, артикул или штрихкод"></label>
    <label>Копий каждого ценника <input type="number" min="1" max="100" value="${_stockLabels.copies}" data-label-action="copies"></label>
    <button type="button" data-label-action="all">Выбрать найденные</button><button type="button" data-label-action="clear">Снять выбор</button>
    <p role="status">Выбрано товаров: ${_stockLabels.selected.size}. Ценников: ${count} (не более 500).</p>
    ${count > 500 ? '<p role="alert">Уменьшите число товаров или копий: максимум 500 ценников.</p>' : ''}
    <div class="stock-labels-list">${goods.length ? goods.map(g => `<label class="stock-labels-row"><input type="checkbox" data-label-id="${stockEsc(g.id)}" ${_stockLabels.selected.has(String(g.id)) ? 'checked' : ''}><span>${stockEsc(g.title)} ${g.article ? '· ' + stockEsc(g.article) : ''}</span><strong>${stockEsc(stockLabelsPrice(g))}</strong></label>`).join('') : '<p>Товары не найдены.</p>'}</div>
    <button type="button" data-label-action="preview" ${!count || count > 500 ? 'disabled' : ''}>Предпросмотр</button>
    <button type="button" data-label-action="print" ${!count || count > 500 ? 'disabled' : ''}>Печать</button>
    <div id="stockLabelsPreview" class="stock-labels-preview" hidden></div>`;
}
function stockLabelsHandle(event) {
  if (!stockLabelsActive()) return;
  const target = event.target;
  const action = target.dataset.labelAction;
  if (event.type === 'input' && action === 'search') {
    const position = target.selectionStart;
    _stockLabels.search = target.value;
    stockRenderLabels();
    const input = stockEl('stockLabelsSearch');
    input?.focus(); input?.setSelectionRange(position, position);
    return;
  }
  if (event.type === 'change' && target.dataset.labelId) {
    const id = target.dataset.labelId;
    if (_stockLabels.goods.some(g => String(g.id) === id)) {
      if (target.checked) _stockLabels.selected.add(id); else _stockLabels.selected.delete(id);
    }
  } else if (event.type === 'change' && action === 'copies') stockLabelsSetCopies(target.value);
  else if (event.type === 'click') {
    if (action === 'retry') { stockLoadLabels(); return; }
    if (action === 'all') stockLabelsFiltered().forEach(g => _stockLabels.selected.add(String(g.id)));
    else if (action === 'clear') _stockLabels.selected.clear();
    else if (action === 'preview' || action === 'print') { stockLabelsPreview(action === 'print'); return; }
    else return;
  } else return;
  const area = stockEl('stockPrintArea'); if (area) area.innerHTML = '';
  stockRenderLabels();
}
async function stockLoadLabels() {
  if (!stockLabelsActive()) return;
  const host = stockEl('stockTab-labels');
  if (!host) return;
  if (!host._stockLabelsBound) {
    ['click', 'input', 'change'].forEach(type => host.addEventListener(type, stockLabelsHandle));
    host._stockLabelsBound = true;
  }
  const printArea = stockEl('stockPrintArea');
  if (printArea) printArea.innerHTML = '';
  document.body.classList.remove('stock-printing');
  const request = ++_stockLabels.request;
  _stockLabels.loading = true; _stockLabels.error = ''; _stockLabels.goods = []; _stockLabels.selected.clear();
  stockRenderLabels();
  try {
    const data = await stockApi('/goods?active=1');
    if (request !== _stockLabels.request || !stockLabelsActive()) return;
    _stockLabels.goods = Array.isArray(data.goods) ? data.goods : [];
  } catch (_) {
    if (request !== _stockLabels.request || !stockLabelsActive()) return;
    _stockLabels.error = 'load';
  }
  if (request === _stockLabels.request && stockLabelsActive()) { _stockLabels.loading = false; stockRenderLabels(); }
}
window.addEventListener('hashchange', () => { if (!stockLabelsActive()) stockResetLabels(); });
window.addEventListener('afterprint', () => { document.body.classList.remove('stock-printing'); const area = stockEl('stockPrintArea'); if (area) area.innerHTML = ''; });
