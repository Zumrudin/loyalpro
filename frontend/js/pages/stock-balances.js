function stockFmtQty(qty, equals, unit, baseUnit) {
  const n = Number(qty) || 0,
    eq = Number(equals) || 1,
    abs = Math.abs(n);
  const fmt = (x) => Number(x.toFixed(4)).toLocaleString('ru-RU', { maximumFractionDigits: 4 });
  const sign = n < 0 ? '−' : '';
  if (eq <= 1 || unit === baseUnit) return sign + fmt(abs) + ' ' + (baseUnit || unit || 'ед.');
  const packs = Math.floor(n / eq),
    rest = Number((n - packs * eq).toFixed(4));
  return (
    (packs < 0 ? '−' : '') +
    (packs ? fmt(Math.abs(packs)) + ' ' + (unit || 'уп.') + (rest ? ' + ' : '') : '') +
    (rest || !packs ? fmt(rest) + ' ' + (baseUnit || 'ед.') : '')
  );
}
function stockBalanceRows(goods, storages, filters = {}) {
  return goods
    .filter(
      (g) =>
        (!filters.search || [g.title, g.article, g.barcode].some((v) => String(v || '').toLocaleLowerCase('ru').includes(filters.search.toLocaleLowerCase('ru')))) &&
        (!filters.onlyCritical || (g.balances || []).some((b) => b.critical)) &&
        (!filters.onlyNegative || (g.balances || []).some((b) => b.negative)),
    )
    .slice()
    .sort((a, b) => String(a.title).localeCompare(String(b.title), 'ru'));
}
function stockBalancesHtml(goods, storages, filters = {}) {
  const columns = storages.filter((s) => !filters.storage || String(s.id) === String(filters.storage));
  const rows = stockBalanceRows(goods, columns, filters);
  if (!rows.length) return '<div class="empty">Товары не найдены</div>';
  return (
    '<table class="stock-table"><thead><tr><th>Товар</th>' +
    columns.map((s) => '<th>' + stockEsc(s.title) + '</th>').join('') +
    '</tr></thead><tbody>' +
    rows
      .map(
        (g) =>
          `<tr><td data-label="Товар">${stockReadOnly() ? stockEsc(g.title) : `<button class="stock-link" ${UIEvents.attrs("click","stock-balances-1",[UIEvents.value(Number(g.id))])}>${stockEsc(g.title)}</button>`}${g.source==='loyalpro'?'<span class="stock-badge">LoyalPro</span>':''}</td>${columns.map(s=>{const b=(g.balances||[]).find(b=>String(b.storage_id)===String(s.id));return`<td data-label="${stockEsc(s.title)}" class="${b?.negative?'stock-neg':b?.critical?'stock-crit':''}">${b?stockEsc(stockFmtQty(b.qty_base,g.unit_equals,g.unit,g.service_unit)):'—'}</td>`;}).join('')}</tr>`,
      )
      .join('') +
    '</tbody></table>'
  );
}
function stockGoodsCategory(g) {
  return g.local_category || (g.category_path || []).map((c) => c.title).join(' › ') || 'Без категории';
}
function stockCatalogPageRows() {
  const size = _stock.catalogPageSize;
  const totalPages = Math.max(1, Math.ceil(_stock.goods.length / size));
  _stock.catalogPage = Math.min(Math.max(1, _stock.catalogPage), totalPages);
  const from = (_stock.catalogPage - 1) * size;
  return { rows: _stock.goods.slice(from, from + size), totalPages, from };
}
function stockCatalogCategoryTree() {
  const root = { children: new Map(), id: null };
  const add = (parts, id) => {
    let node = root;
    for (const part of parts) {
      const key = String(part.id);
      if (!node.children.has(key)) node.children.set(key, { children: new Map(), id: null, title: part.title });
      node = node.children.get(key);
      if (part.id != null) node.id = String(part.id);
    }
    node.id = String(id);
  };
  for (const path of _stock.dictionaries.categories || []) {
    if (!Array.isArray(path) || !path.length) continue;
    add(path.map((c) => ({ title: String(c.title || 'Без названия'), id: c.id })), path[path.length - 1].id);
  }
  for (const [id, title] of _stock.localCategories) {
    const parts = String(title).split(' › ');
    add(parts.map((part, i) => ({
      title: part + (i ? '' : ' (локальная)'), id: parts.slice(0, i + 1).join(' › '),
    })), id);
  }
  const render = (node) =>
    [...node.children.entries()]
      .sort((a, b) => a[1].title.localeCompare(b[1].title, 'ru'))
      .map(([, child]) => {
        const id = child.id;
        const current = id && String(stockEl('stockCategory').value) === String(id) ? ' aria-current="true"' : '';
        const button = id
          ? `<button type="button" class="stock-link" data-stock-category="${stockEsc(id)}"${current}>${stockEsc(child.title)}</button>`
          : `<span>${stockEsc(child.title)}</span>`;
        return `<li>${button}${child.children.size ? `<ul>${render(child)}</ul>` : ''}</li>`;
      })
      .join('');
  return render(root) || '<li>Категорий нет</li>';
}
function stockGoodsHtml(goods) {
  const { rows, totalPages, from } = stockCatalogPageRows();
  const cap = goods.length >= 2000 ? '<p class="stock-catalog-warning">Показаны первые 2000 товаров; уточните поиск.</p>' : '';
  const pager = `<div class="stock-toolbar stock-catalog-pager"><button type="button" data-stock-page="${_stock.catalogPage - 1}" ${_stock.catalogPage <= 1 ? 'disabled' : ''}>Назад</button><span>Страница ${_stock.catalogPage} из ${totalPages}</span><button type="button" data-stock-page="${_stock.catalogPage + 1}" ${_stock.catalogPage >= totalPages ? 'disabled' : ''}>Далее</button></div>`;
  if (stockReadOnly()) return cap + stockBalancesHtml(rows, _stock.dictionaries.storages, { storage: stockEl('stockStorage').value }) + pager;
  const selected = _stock.selectedGoods;
  const table = rows.length
    ? `<table class="stock-table stock-catalog-table"><thead><tr><th><input type="checkbox" aria-label="Выбрать товары страницы" data-stock-select-page ${rows.length && rows.every((g) => selected.has(Number(g.id))) ? 'checked' : ''}></th><th>Название</th><th>Цена продажи</th><th>Ед. изм.</th><th>Комментарий</th><th></th></tr></thead><tbody>${rows
        .map((g) => {
          const id = Number(g.id);
          const article = g.article ? `<small>${stockEsc(g.article)}</small>` : '';
          const unit = `1 ${g.unit || 'шт.'} = ${Number(g.unit_equals) || 1} ${g.service_unit || g.unit || 'шт.'}`;
          const note = g.local_note ?? g.comment ?? '';
          return `<tr><td data-label="Выбор"><input type="checkbox" data-stock-select-good="${id}" aria-label="Выбрать ${stockEsc(g.title)}" ${selected.has(id) ? 'checked' : ''}></td><td data-label="Название"><button type="button" class="stock-link" data-stock-open-good="${id}">${stockEsc(g.title)}</button>${article}${g.stock_active === false ? ' <span class="stock-badge">Архив</span>' : ''}</td><td data-label="Цена продажи">${stockMoney(g.local_sale_price ?? g.sale_price)}</td><td data-label="Ед. изм.">${stockEsc(unit)}</td><td data-label="Комментарий">${stockEsc(note)}</td><td data-label="Действия"><button type="button" aria-label="Редактировать товар" data-stock-edit-good="${id}">✎</button></td></tr>`;
        })
        .join('')}</tbody></table>`
    : '<div class="empty">Товары не найдены</div>';
  const archiveToggle = stockEl('stockActive').value === '0'
    ? '<button type="button" data-stock-show-active>Показать активные</button>'
    : '<button type="button" data-stock-show-archive>Архив товаров</button>';
  return `<div class="stock-catalog-layout"><aside class="stock-catalog-sidebar"><section><h3>Действия</h3><button type="button" data-stock-quick-manage>Выбрать товары</button><button type="button" data-stock-bulk-edit>Быстрое редактирование</button><button type="button" data-stock-bulk-archive ${selected.size && !_stock.goodsLoading ? '' : 'disabled'}>${stockEl('stockActive').value === '0' ? 'Восстановить выбранные' : 'Архивировать выбранные'}</button>${archiveToggle}<button type="button" data-stock-purchase>К закупке</button></section><section><h3>Категории товаров</h3><button type="button" data-stock-categories>Управление категориями</button><button type="button" class="stock-link" data-stock-category="">Все категории</button><ul class="stock-category-tree">${stockCatalogCategoryTree()}</ul></section></aside><section class="stock-catalog-results"><div class="stock-catalog-count" role="status">Найдено: ${goods.length}</div>${cap}${table}${pager}</section></div>`;
}
function stockMountCatalogTools() {
  const filters = stockEl('stockFilters');
  filters.hidden = false;
  let pageSize = stockEl('stockPageSize');
  if (!pageSize) {
    const label = document.createElement('label');
    label.textContent = 'На странице ';
    pageSize = document.createElement('select');
    pageSize.id = 'stockPageSize';
    for (const size of [25, 50, 100]) {
      const option = document.createElement('option');
      option.value = String(size);
      option.textContent = String(size);
      pageSize.append(option);
    }
    label.append(pageSize);
    const tools = stockEl('stockCatalogTools');
    (tools || filters).append(label);
  }
  if (!pageSize.dataset.catalogBound) {
    pageSize.dataset.catalogBound = '1';
    pageSize.addEventListener('change', stockChangeCatalogPageSize);
  }
  pageSize.value = String(_stock.catalogPageSize);
}
function stockUnmountCatalogTools() {
  const tools = stockEl('stockCatalogTools');
  if (tools) tools.hidden = true;
}
function stockRenderGoodsCatalog() {
  const tab = stockEl('stockTab-goods');
  const tools = stockEl('stockCatalogTools');
  if (tools) tools.hidden = stockReadOnly() || _stock.tab !== 'goods';
  if (_stock.tab === 'goods') stockMountCatalogTools();
  tab.innerHTML = `<div id="stockCatalogContent">${stockGoodsHtml(_stock.goods)}</div>`;
}
function stockChangeCatalogPageSize() {
  _stock.catalogPageSize = Number(stockEl('stockPageSize').value) || 25;
  _stock.catalogPage = 1;
  _stock.selectedGoods.clear();
  stockRenderGoodsCatalog();
}
function stockCatalogSetPage(page) {
  _stock.catalogPage = Number(page) || 1;
  _stock.selectedGoods.clear();
  stockRenderGoodsCatalog();
}
function stockCatalogSelectCategory(value) {
  stockEl('stockCategory').value = value;
  _stock.catalogPage = 1;
  _stock.selectedGoods.clear();
  stockLoadGoods();
}
function stockCatalogSetActive(value) {
  stockEl('stockActive').value = value;
  _stock.catalogPage = 1;
  _stock.selectedGoods.clear();
  stockLoadGoods();
}
function stockQuickManage() {
  const first = stockEl('stockCatalogContent').querySelector('[data-stock-select-good]');
  if (first) first.focus();
  else stockEl('stockStatus').textContent = 'Нет товаров для выбора.';
}
function stockExportGoods() {
  if (_stock.goodsLoading) return;
  const rows = [['Название', 'Артикул', 'Цена продажи', 'Единица продажи', 'Единица списания', 'В упаковке', 'Комментарий']];
  for (const g of _stock.goods) rows.push([g.title, g.article, g.local_sale_price ?? g.sale_price, g.unit, g.service_unit, g.unit_equals, g.local_note ?? g.comment ?? '']);
  const blob = new Blob(['\ufeff' + rows.map((r) => r.map(stockCsvCell).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'goods-export.csv';
  link.click();
  URL.revokeObjectURL(link.href);
  stockEl('stockStatus').textContent = 'Экспорт CSV для Excel готов.';
}
async function stockArchiveSelectedGoods() {
  if (_stock.bulkBusy || _stock.goodsLoading || !_stock.selectedGoods.size) return;
  const { rows } = stockCatalogPageRows();
  const restore = stockEl('stockActive').value === '0';
  const action = restore ? 'Восстановить' : 'Архивировать';
  const result = restore ? 'Восстановлено' : 'Архивировано';
  const ids = rows.filter((g) => (g.stock_active === false) === restore && _stock.selectedGoods.has(Number(g.id))).map((g) => Number(g.id));
  if (!ids.length) return;
  if (!window.confirm(`${action} выбранные товары (${ids.length})?`)) return;
  _stock.bulkBusy = true;
  stockRefreshSelectionControls();
  let done = 0;
  let message = '';
  try {
    for (const id of ids) {
      const good = rows.find(row => Number(row.id) === id);
      const body = { stockActive: restore };
      if (good.updated_at) body.expectedUpdatedAt = good.updated_at;
      await stockApi('/goods/' + id, body, 'PUT');
      done += 1;
    }
    message = `${result} товаров: ${done}.`;
  } catch (e) {
    message = `${result}: ${done} из ${ids.length}. ${e.message}`;
  } finally {
    _stock.selectedGoods.clear();
    await stockLoadGoods();
    await stockLoadCounters();
    _stock.bulkBusy = false;
    stockRefreshSelectionControls();
    stockEl('stockStatus').textContent = message;
  }
}
function stockCatalogBindEvents() {
  const tab = stockEl('stockTab-goods');
  if (!tab || tab.dataset.catalogBound) return;
  tab.dataset.catalogBound = '1';
  tab.addEventListener('click', (event) => {
    const el = event.target.closest('[data-stock-categories],[data-stock-bulk-edit],[data-stock-purchase],[data-stock-open-good],[data-stock-edit-good],[data-stock-page],[data-stock-category],[data-stock-quick-manage],[data-stock-bulk-archive],[data-stock-export],[data-stock-show-archive],[data-stock-show-active]');
    if (!el) return;
    if (el.dataset.stockOpenGood || el.dataset.stockEditGood) stockOpenGood(Number(el.dataset.stockOpenGood || el.dataset.stockEditGood));
    else if (el.dataset.stockPage) stockCatalogSetPage(el.dataset.stockPage);
    else if ('stockCategory' in el.dataset) stockCatalogSelectCategory(el.dataset.stockCategory);
    else if ('stockBulkEdit' in el.dataset) stockOpenBulk();
    else if ('stockCategories' in el.dataset) stockOpenCategories();
    else if ('stockPurchase' in el.dataset) stockOpenReplenishment();
    else if ('stockQuickManage' in el.dataset) stockQuickManage();
    else if ('stockBulkArchive' in el.dataset) stockArchiveSelectedGoods();
    else if ('stockExport' in el.dataset) stockExportGoods();
    else if ('stockShowArchive' in el.dataset) stockCatalogSetActive('0');
    else if ('stockShowActive' in el.dataset) stockCatalogSetActive('1');
  });
  tab.addEventListener('change', (event) => {
    const input = event.target;
    if (input.matches('[data-stock-select-good]')) {
      const id = Number(input.dataset.stockSelectGood);
      if (input.checked) _stock.selectedGoods.add(id); else _stock.selectedGoods.delete(id);
      stockRefreshSelectionControls();
    } else if (input.matches('[data-stock-select-page]')) {
      const { rows } = stockCatalogPageRows();
      for (const g of rows) input.checked ? _stock.selectedGoods.add(Number(g.id)) : _stock.selectedGoods.delete(Number(g.id));
      stockRefreshSelectionControls();
    }
  });
}
function stockRefreshSelectionControls() {
  const content = stockEl('stockCatalogContent');
  if (!content) return;
  const bulk = content.querySelector('[data-stock-bulk-archive]');
  const { rows } = stockCatalogPageRows();
  const selected = rows.filter((g) => _stock.selectedGoods.has(Number(g.id)));
  if (bulk) bulk.disabled = !selected.some(g => (g.stock_active === false) === (stockEl('stockActive').value === '0')) || _stock.goodsLoading || _stock.bulkBusy;
  const selectPage = content.querySelector('[data-stock-select-page]');
  if (selectPage) {
    selectPage.checked = !!rows.length && selected.length === rows.length;
    selectPage.indeterminate = selected.length > 0 && selected.length < rows.length;
  }
  for (const input of content.querySelectorAll('[data-stock-select-good]')) {
    input.checked = _stock.selectedGoods.has(Number(input.dataset.stockSelectGood));
  }
}
stockCatalogBindEvents();
function stockGoodDirty() {
  return stockEl('stockGoodModal').open && _stock.goodInitial !== JSON.stringify(stockGoodFormDraft());
}
function stockCanLeaveGood() {
  return !_stock.busy && (!stockGoodDirty() || window.confirm('Закрыть карточку без сохранения изменений?'));
}
function stockCloseGood() {
  if (!stockCanLeaveGood()) return;
  ++_stock.cardRequest;
  stockEl('stockGoodForm').inert = false;
  stockEl('stockGoodModal').close();
  if (_stock.goodListChanged) {
    _stock.goodListChanged = false;
    stockLoadGoods({ keepPage: true });
  }
}
function stockRenderGoodList() {
  const { rows } = stockCatalogPageRows();
  const aside = stockEl('stockGoodAside');
  aside.hidden = !rows.length || !['goods', 'balances'].includes(_stock.tab);
  const box = '<svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" d="M8 1 15 4v8l-7 3-7-3V4zm0 2L3.5 5 8 7l4.5-2zm1 6v3.5l4-1.8V7.2z"/></svg>';
  stockEl('stockGoodList').innerHTML = aside.hidden ? '' : rows.map(g => {
    const id = Number(g.id);
    const active = Number(_stock.good?.id) === id;
    const price = g.local_sale_price ?? g.sale_price;
    const quick = g.source === 'loyalpro'
      ? `<button type="button" data-good-quick="${id}" title="Быстрая правка" aria-label="Быстрая правка — ${stockEsc(g.title)}">✎</button>` : '';
    return `<div class="stock-good-row"><button type="button" data-good-switch="${id}" ${active ? 'aria-current="true"' : ''}>
      <span title="${stockEsc(g.title)} · ${stockEsc(g.article)} · ${price == null ? 'Цена не указана' : stockMoney(price)}">${box}${stockEsc(g.title)}</span>
    </button>${quick}</div>`;
  }).join('');
}
function stockShowGood(card) {
  const g = card?.good;
  _stock.good = g || null;
  stockEl('stockGoodTitleText').textContent = g ? 'Товары' : 'Новый товар';
  stockEl('stockGoodArchive').hidden = stockEl('stockGoodDeleteHint').hidden = !g;
  stockEl('stockGoodArchive').textContent = g?.stock_active === false ? 'Восстановить' : 'Архивировать';
  stockEl('stockGoodHistory').hidden = !g;
  stockEl('stockGoodHistory').open = false;
  stockEl('stockGoodFields').innerHTML = stockGoodFields(g);
  stockEl('stockGoodDetails').innerHTML = card ? stockGoodDetailsHtml(card) : '';
  stockEl('stockGoodError').textContent = '';
  stockEl('stockGoodNotice').textContent = '';
  stockEl('stockGoodLabel').hidden = !g;
  stockRenderGoodList();
  _stock.goodInitial = JSON.stringify(stockGoodFormDraft());
  const modal = stockEl('stockGoodModal');
  if (!modal.open) modal.showModal();
  stockEl('stockGoodTitleText').focus?.({ preventScroll: true });
  stockEl('stockGoodList').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  stockEl('stockGoodScroll').scrollTop = 0;
}
function stockQuickSaved(id, body, updated) {
  const changes = updated?.updated_at ? { updated_at: updated.updated_at } : {};
  for (const [field, key] of Object.entries({ article: 'article', barcode: 'barcode', salePrice: 'local_sale_price', actualCost: 'actual_cost' })) {
    if (field in body) changes[key] = body[field];
  }
  const row = _stock.goods.find(g => Number(g.id) === Number(id));
  if (row) Object.assign(row, changes);
  if (Number(_stock.good?.id) === Number(id)) {
    Object.assign(_stock.good, changes);
    stockEl('stockGoodFields').innerHTML = stockGoodFields(_stock.good);
    _stock.goodInitial = JSON.stringify(stockGoodFormDraft());
  }
  _stock.goodListChanged = true;
  stockRenderGoodList();
  stockEl('stockGoodError').textContent = '';
  stockEl('stockGoodNotice').textContent = 'Быстрые правки сохранены';
  stockEl('stockQuickModal')?.addEventListener('close', () => {
    stockEl('stockGoodList').querySelector(`[data-good-quick="${Number(id)}"]`)?.focus();
  }, { once: true });
}
stockEl('stockGoodModal').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || _stock.busy || stockEl('stockGoodForm').inert) return;
  const { goodSwitch, goodQuick, goodDocument } = button.dataset;
  if (goodSwitch) {
    if (Number(goodSwitch) !== Number(_stock.good?.id)) stockOpenGood(Number(goodSwitch));
  } else if (goodQuick) {
    const current = Number(goodQuick) === Number(_stock.good?.id);
    if (current && stockGoodDirty()) {
      stockEl('stockGoodError').textContent = 'Сначала сохраните изменения текущего товара.';
      return;
    }
    const row = current ? _stock.good : _stock.goods.find(g => Number(g.id) === Number(goodQuick));
    if (row?.source === 'loyalpro') stockQuickOpen(row);
  } else if (goodDocument) {
    if (stockEl('stockDocModal').open) {
      stockEl('stockGoodError').textContent = 'Сначала закройте открытый документ склада.';
      return;
    }
    stockEl('stockGoodError').textContent = '';
    stockOpenDocument(Number(goodDocument), _stock.cardRequest);
  } else if (button.id === 'stockGoodArchive' && _stock.good) {
    if (stockGoodDirty()) {
      stockEl('stockGoodError').textContent = 'Сначала сохраните изменения товара.';
      return;
    }
    const restore = _stock.good.stock_active === false;
    if (window.confirm((restore ? 'Восстановить' : 'Архивировать') + ' этот товар?'))
      stockSaveGood(event, { stockActive: restore });
  } else if (button.id === 'stockGoodLabel' && _stock.good) {
    const form = stockEl('stockGoodForm');
    if (!form.reportValidity()) return;
    const draft = stockGoodFormDraft();
    stockGoodLabelOpen({ ..._stock.good, title: draft.title ?? _stock.good.title,
      article: 'article' in draft ? draft.article : _stock.good.article, local_sale_price: draft.salePrice });
  }
});
function stockInput(id, label, value, type = 'text', attrs = '') {
  return `<label>${stockEsc(label)}<input id="${id}" type="${type}" value="${stockEsc(value ?? '')}" ${attrs}></label>`;
}
function stockUnitOptions(selected) {
  return (
    '<option value="">Выберите единицу</option>' +
    _stock.dictionaries.units
      .map(
        (u) =>
          `<option value="${Number(u.id)}" ${String(selected) === String(u.id) ? 'selected' : ''}>${stockEsc(u.short_title || u.title)}</option>`,
      )
      .join('')
  );
}
function stockGoodFields(g = {}) {
  const local = g.source !== 'yclients';
  const archived = new Set((_stock.dictionaries.localCategories || []).filter(r => r.archived).map(r => r.path));
  const categories = [..._stock.localCategories.keys()].filter(path => !archived.has(path));
  const hint = text => text
    ? `<span class="good-help" tabindex="0" role="img" aria-label="${stockEsc(text)}" data-hint="${stockEsc(text)}">i</span>` : '';
  const row = (label, content, help = '') =>
    `<div class="good-line"><span>${label}</span><div>${content}</div>${hint(help)}</div>`;
  const input = (key, label, value, attrs = '', suffix = '') => {
    const editable = local || key === 'Price';
    const id = (editable ? 'stockGood' : 'stockSource') + key;
    return `<div class="good-input"><input aria-label="${label}" id="${id}" value="${stockEsc(value)}" ${editable ? attrs : 'readonly'}>${suffix}</div>`;
  };
  const measure = (key, label, selected, title) =>
    `<label>${label}<select id="stockGood${key}" ${local ? (key === 'Unit' ? 'required' : '') : 'disabled'}>
      ${local ? stockUnitOptions(selected) : `<option>${stockEsc(title || '—')}</option>`}</select></label>`;
  const weight = 'type="number" min="0" max="99999999999.999" step="0.001"';
  const money = 'type="number" min="0" step="0.01"';
  const quantity = 'type="number" min="0" step="any"';
  const unit = _stock.dictionaries.units.find(u => String(u.id) === String(g.unit_id));
  const suffix = `<span data-good-unit>${stockEsc(g.unit || unit?.short_title || unit?.title || 'ед.')}</span>`;
  const barcode = `<span class="good-barcode" tabindex="0" role="img" title="${local ? 'Генерация не подключена. Введите штрихкод вручную.' : 'Штрихкод загружается из YCLIENTS.'}" aria-label="Генерация штрихкода недоступна">
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 3v6h-6M20 9a8.6 8.6 0 1 0 .4 5"/></svg></span>`;
  const tax = '<select disabled aria-label="Система налогообложения"><option>Не указана</option></select>' +
    '<label>НДС<select disabled><option>Не указан</option></select></label>';
  return (local ? '' : '<p class="good-source">YCLIENTS · Можно изменить локальную цену, комментарий и статус товара.</p>') +
    row('Название', input('Title', 'Название', g.title, 'required maxlength="500"')) +
    row('Название в чеке', input('ReceiptTitle', 'Название в чеке', g.receipt_title, 'maxlength="128"'),
      'Краткое название товара. Передача в кассу пока не подключена.') +
    row('Артикул', input('Article', 'Артикул', g.article, 'maxlength="200"')) +
    row('Штрихкод', input('Barcode', 'Штрихкод', g.barcode, 'maxlength="64"', barcode)) +
    row('Категория', input('Category', 'Категория', local ? g.local_category : stockGoodsCategory(g),
      'maxlength="200" list="stockCategoryHints"') +
      `<datalist id="stockCategoryHints">${categories.map(path => `<option value="${stockEsc(path)}"></option>`).join('')}</datalist>`) +
    row('Единицы измерения', `<div class="good-units">
      ${measure('Unit', 'Для продажи', g.unit_id, g.unit)}
      <label>Равно<span class="good-input"><span>=</span><input id="stockGoodRatio" type="number" min="1" step="any" value="${stockEsc(g.unit_equals ?? 1)}" ${local ? 'required' : 'readonly'}></span></label>
      ${measure('ServiceUnit', 'Для списания', g.service_unit_id, g.service_unit || g.unit)}
    </div>`, 'Сколько единиц списания содержится в одной единице продажи.') +
    row('Массы', `<div class="good-weights">
      <label>Масса нетто${input('NetWeight', 'Масса нетто', g.net_weight, weight, '<span>г</span>')}</label>
      <label>Масса брутто${input('GrossWeight', 'Масса брутто', g.gross_weight, weight, '<span>г</span>')}</label>
    </div>`) +
    row('Цена продажи', input('Price', 'Цена продажи', g.local_sale_price, money + ` placeholder="${stockEsc(g.sale_price)}"`, '<span>₽</span>')) +
    row('Себестоимость', input('Cost', 'Себестоимость', g.actual_cost, quantity, '<span>₽</span>'), 'Себестоимость одной упаковки в рублях.') +
    row('Система налогообложения', `<div class="good-tax" title="Налоговые настройки кассы не подключены">${tax}</div>`) +
    row('Критический остаток', input('Critical', 'Критический остаток', g.critical_amount, quantity, suffix), 'Порог предупреждения о нехватке товара в единицах продажи.') +
    row('Желаемый остаток', input('Desired', 'Желаемый остаток', g.desired_amount,
      'type="number" min="0" max="9999999999.9999" step="0.0001"', suffix), 'Цель для расчёта количества к закупке по выбранному складу.') +
    row('Комментарий', `<textarea id="stockGoodNote" aria-label="Комментарий" maxlength="1000" placeholder="${stockEsc(g.comment)}">${stockEsc(g.local_note)}</textarea>`) +
    `<label class="good-active" ${g.id ? 'hidden' : ''}><input type="checkbox" id="stockGoodActive" ${g.stock_active === false ? '' : 'checked'}> Активен</label>`;
}
stockEl('stockGoodFields').addEventListener('change', event => {
  if (event.target.id !== 'stockGoodUnit') return;
  for (const suffix of stockEl('stockGoodFields').querySelectorAll('[data-good-unit]'))
    suffix.textContent = event.target.value ? event.target.selectedOptions[0].textContent : 'ед.';
});
function stockGoodFormDraft() {
  const val = (id) => stockEl(id).value,
    num = (id) => (val(id) === '' ? null : Number(val(id)));
  const body = {
    salePrice: num('stockGoodPrice'),
    note: val('stockGoodNote') || null,
    stockActive: stockEl('stockGoodActive').checked,
  };
  if (_stock.good?.source !== 'yclients')
    Object.assign(body, {
      title: val('stockGoodTitle').trim(),
      receiptTitle: val('stockGoodReceiptTitle').trim() || null,
      netWeight: num('stockGoodNetWeight'),
      grossWeight: num('stockGoodGrossWeight'),
      localCategory: val('stockGoodCategory').trim() || null,
      unitId: num('stockGoodUnit'),
      serviceUnitId: num('stockGoodServiceUnit'),
      unitEquals: num('stockGoodRatio'),
      actualCost: num('stockGoodCost'),
      criticalAmount: num('stockGoodCritical'),
      article: val('stockGoodArticle').trim() || null,
      desiredAmount: num('stockGoodDesired'),
      barcode: val('stockGoodBarcode') || null,
    });
  return body;
}
function stockNewGood() {
  if (!stockCanLeaveGood()) return;
  ++_stock.cardRequest;
  stockEl('stockGoodForm').inert = false;
  stockShowGood(null);
  const category = stockEl('stockCategory').value;
  if (_stock.localCategories.has(category) && !(_stock.dictionaries.localCategories || []).some(r => r.path === category && r.archived)) {
    stockEl('stockGoodCategory').value = category;
    _stock.goodInitial = JSON.stringify(stockGoodFormDraft());
  }
}
async function stockOpenGood(id) {
  if (!stockCanLeaveGood()) return;
  const request = ++_stock.cardRequest;
  const form = stockEl('stockGoodForm');
  form.inert = true;
  stockEl('stockGoodError').textContent = '';
  stockEl('stockGoodNotice').textContent = 'Загрузка…';
  try {
    const card = await stockApi('/goods/' + Number(id));
    if (request === _stock.cardRequest) stockShowGood(card);
  } catch (e) {
    if (request === _stock.cardRequest) {
      const error = stockEl(stockEl('stockGoodModal').open ? 'stockGoodError' : 'stockStatus');
      error.textContent = e.message;
      error.scrollIntoView?.({ block: 'nearest' });
    }
  } finally {
    if (request === _stock.cardRequest) {
      form.inert = false;
      stockEl('stockGoodNotice').textContent = '';
    }
  }
}
function stockGoodDetailsHtml(card) {
  const g = card.good,
    qty = (n) => stockEsc(stockFmtQty(n, g.unit_equals, g.unit, g.service_unit));
  return (
    (card.unitPrice ? '<p>Себестоимость единицы списания: ' + stockMoney(card.unitPrice.price) + '</p>' : '') +
    '<h3>Остатки</h3>' +
    (card.balances.map((b) => `<p>${stockEsc(b.storage_title)}: ${qty(b.qty_base)}</p>`).join('') || '<p>Нет данных по складам</p>') +
    (card.openings.length ? '<h3>YClients на снимке</h3>' + card.openings
      .map((b) => `<p>${stockEsc(b.storage_title)}: ${qty(b.yc_qty_base)} · ${stockDate(b.taken_at)}</p>`)
      .join('') : '') +
    (card.receipts.length ? '<h3>Приходы</h3>' + card.receipts
      .map((r) => `<p>${stockDate(r.occurred_at)} · ${stockEsc(r.storage_title)} · ${qty(r.qty_base)} · ${stockMoney(r.cost)} · ${stockEsc(r.origin)}</p>`)
      .join('') : '') +
    (card.techCards.length ? '<h3>Техкарты</h3><p>' + card.techCards.map((c) => stockEsc(c.title)).join(', ') + '</p>' : '') +
    '<h3>Движения</h3><div id="stockGoodMovements">' +
    stockMovementsHtml(card.movements, g) +
    '</div>'
  );
}
function stockMovementsHtml(data, g) {
  if (!data.movements.length && !data.total) return '<p>Движений пока нет</p>';
  const page = Number(data.page) || 1,
    limit = Number(data.limit) || 50;
  return (
    `<table class="stock-table"><thead><tr><th>Дата</th><th>Операция</th><th>Склад</th><th>Количество</th><th>Сумма</th></tr></thead><tbody>${data.movements.map(m=>`<tr><td data-label="Дата">${Number.isSafeInteger(Number(m.document_id)) && Number(m.document_id) > 0
      ? `<button type="button" class="stock-link" data-good-document="${Number(m.document_id)}">${stockDate(m.occurred_at)} · № ${Number(m.document_id)}</button>`
      : stockDate(m.occurred_at)}</td><td data-label="Операция">${stockEsc(STOCK_KINDS[m.kind] || m.kind)} · ${stockEsc(m.origin === 'yclients' ? 'YCLIENTS' : m.origin === 'loyalpro' ? 'LoyalPro' : m.origin)}${m.deleted_at?' · Отменено':''}</td><td data-label="Склад">${stockEsc(m.storage_title || '—')}</td><td data-label="Количество">${stockEsc(stockFmtQty(m.qty_base,g.unit_equals,g.unit,g.service_unit))}</td><td data-label="Сумма">${stockMoney(m.cost)}</td></tr>`).join('')}</tbody></table><div class="stock-toolbar"><button type="button" ${page<=1?'disabled':''} ${UIEvents.attrs("click","stock-balances-2",[UIEvents.value(page-1)])}>Назад</button><span>Страница ${page}</span><button type="button" ${page*limit>=data.total?'disabled':''} ${UIEvents.attrs("click","stock-balances-3",[UIEvents.value(page+1)])}>Далее</button></div>`
  );
}
async function stockGoodMovements(page) {
  const g = _stock.good,
    request = ++_stock.cardRequest;
  if (!g) return;
  try {
    const data = await stockApi('/goods/' + Number(g.id) + '/movements?page=' + page);
    if (request === _stock.cardRequest) stockEl('stockGoodMovements').innerHTML = stockMovementsHtml(data, g);
  } catch (e) {
    if (request === _stock.cardRequest) stockEl('stockGoodError').textContent = e.message;
  }
}
async function stockSaveGood(event, changes) {
  event.preventDefault();
  if (_stock.busy) return;
  _stock.busy = true;
  stockEl('stockGoodSave').disabled = stockEl('stockGoodArchive').disabled = true;
  stockEl('stockGoodError').textContent = '';
  try {
    const id = _stock.good?.id,
      body = changes || stockGoodFormDraft();
    if (id && _stock.good.updated_at) body.expectedUpdatedAt = _stock.good.updated_at;
    if (body.netWeight != null && body.grossWeight != null && body.netWeight > body.grossWeight)
      throw new Error('Масса нетто не может превышать массу брутто.');
    const result = await stockApi('/goods' + (id ? '/' + Number(id) : ''), body, id ? 'PUT' : 'POST');
    stockEl('stockGoodModal').close();
    ++_stock.cardRequest;
    _stock.goodListChanged = false;
    await stockLoadGoods({ keepPage: true });
    await stockLoadCounters();
    stockEl('stockStatus').textContent = (result.warnings || []).join(' ');
  } catch (e) {
    stockEl('stockGoodError').textContent = e.message;
  } finally {
    _stock.busy = false;
    stockEl('stockGoodSave').disabled = stockEl('stockGoodArchive').disabled = false;
  }
}
stockEl('stockGoodModal').addEventListener('cancel', (event) => {
  event.preventDefault();
  stockCloseGood();
});
