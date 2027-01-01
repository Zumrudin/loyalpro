// Товары и склад. Все обращения используют общий авторизованный API.
const _stock = {
  tab: 'goods',
  goods: [],
  dictionaries: { storages: [], units: [], suppliers: [], staff: [], categories: [] },
  goodsRequest: 0,
  cardRequest: 0,
  categories: new Map(),
  localCategories: new Map(),
  busy: false,
  goodsLoading: false,
  good: null,
  catalogPage: 1,
  catalogPageSize: 25,
  selectedGoods: new Set(),
  bulkBusy: false,
  loadRequest: 0,
};
const STOCK_TABS = {
  storages: 'Склады',
  balances: 'Остатки',
  goods: 'Товары',
  docs: 'Складские операции',
  suppliers: 'Поставщики и единицы измерения',
  'tech-cards': 'Технологические карты',
  inventory: 'Инвентаризация',
  turnover: 'Оборотка',
  reports: 'Отчеты',
  labels: 'Печать товарных ценников',
  settings: 'Настройки',
};
function stockReadOnly() {
  return typeof ME !== 'undefined' && ME?.role === 'admin_cashier';
}
function stockEl(id) {
  return document.getElementById(id);
}
function stockEsc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
async function stockApi(path, body, method) {
  const verb = method || (body ? 'POST' : 'GET');
  try {
    const response = await fetch('/api/stock' + path, {
      method: verb,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data;
    try {
      data = await response.json();
    } catch (_) {
      throw Object.assign(new Error('Не удалось прочитать ответ сервера.'), {
        status: response.status,
        uncertain: verb !== 'GET',
      });
    }
    if (!response.ok)
      throw Object.assign(
        new Error(Array.isArray(data.errors) ? data.errors.join('\n') : data.error || 'Ошибка склада'),
        { status: response.status, uncertain: verb !== 'GET' && response.status >= 500 },
      );
    return data;
  } catch (e) {
    if (verb !== 'GET' && (!e.status || e.uncertain)) {
      e.uncertain = true;
      e.message += ' Результат операции неизвестен. Проверьте журнал операций перед повтором.';
    }
    throw e;
  }
}
function stockMoney(value) {
  return Number(value || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
}
function stockDate(value) {
  return value ? new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) : '—';
}
function stockToday() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
}
async function loadStock() {
  const request = ++_stock.loadRequest;
  const role = ME?.role;
  const current = () => request === _stock.loadRequest && ME?.role === role && /^#stock(?:\/|$)/.test(location.hash);
  if (typeof stockResetOperations === 'function') stockResetOperations();
  if (typeof stockResetLabels === 'function') stockResetLabels();
  stockEl('stockStatus').textContent = 'Загрузка…';
  try {
    // Категории относятся к салону: не переносим их при смене контекста.
    _stock.categories.clear();
    _stock.localCategories.clear();
    _stock.goods = [];
    _stock.selectedGoods.clear();
    _stock.catalogPage = 1;
    stockUnmountCatalogTools();
    ++_stock.goodsRequest;
    for (const key of Object.keys(STOCK_TABS)) {
      const pane = stockEl('stockTab-' + key);
      if (pane) pane.hidden = true;
    }
    stockEl('stockTab-goods').innerHTML = '';
    stockEl('stockCounters').textContent = '';
    const dictionaries = await stockApi(stockReadOnly() ? '/catalog-filters' : '/dictionaries');
    if (!current()) return;
    _stock.dictionaries = dictionaries;
    stockRenderFilters();
    await stockOnHashArg((location.hash || '').replace(/^#stock\/?/, ''));
    await stockLoadCounters();
    if (current()) stockEl('stockStatus').textContent = '';
  } catch (e) {
    if (current()) stockEl('stockStatus').textContent = e.message;
  }
}
async function stockOnHashArg(arg) {
  const [tab, id] = String(arg || '').split('/');
  if (!stockReadOnly() && tab === 'good' && /^\d+$/.test(id || '')) {
    await stockSwitchTab('goods', false);
    await stockOpenGood(Number(id));
    return;
  }
  if (!stockReadOnly() && tab === 'doc' && /^\d+$/.test(id || '')) {
    await stockSwitchTab('docs', false);
    await stockOpenDocument(Number(id));
    return;
  }
  stockCloseGood();
  await stockSwitchTab(STOCK_TABS[tab] ? tab : 'goods', false);
}
async function stockSwitchTab(tab, updateHash = true) {
  if (stockReadOnly() && !['goods', 'docs', 'tech-cards'].includes(tab)) tab = 'goods';
  if (!STOCK_TABS[tab]) return;
  if (tab !== 'labels' && typeof stockResetLabels === 'function') stockResetLabels();
  _stock.tab = tab;
  stockEl('page-stock').classList.toggle('stock-operations-active', tab === 'docs');
  if (tab !== 'goods') stockUnmountCatalogTools();
  const pane = tab === 'reports' ? 'turnover' : tab;
  for (const key of Object.keys(STOCK_TABS)) {
    const node = stockEl('stockTab-' + key);
    if (node) node.hidden = key !== pane;
  }
  if (updateHash && location.hash !== '#stock/' + tab) {
    location.hash = 'stock/' + tab;
    return;
  }
  stockEl('stockFilters').hidden = !['goods', 'balances'].includes(tab);
  const title = stockEl('stockSectionTitle');
  if (title) title.textContent = STOCK_TABS[tab];
  const refsNav = stockEl('stockRefsNav');
  const reportsNav = stockEl('stockReportsNav');
  if (refsNav) refsNav.hidden = !['storages', 'suppliers'].includes(tab);
  if (reportsNav) reportsNav.hidden = !['reports', 'turnover', 'balances'].includes(tab);
  for (const group of [refsNav, reportsNav]) {
    if (!group || typeof group.querySelectorAll !== 'function') continue;
    group.querySelectorAll('a').forEach(link => {
      const active = link.getAttribute('href') === '#stock/' + (tab === 'turnover' ? 'reports' : tab);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }
  if (typeof navStockHighlight === 'function') { navStockHighlight(tab); _navAfterHighlight(); }
  const loaders = {
    docs: stockLoadDocs,
    suppliers: stockLoadRefs,
    storages: () => stockLoadRefs('storages'),
    inventory: stockLoadInventory,
    turnover: stockLoadTurnover,
    reports: stockLoadTurnover,
    labels: () => stockLoadLabels(),
    settings: stockLoadSettings,
    'tech-cards': () => stockReadOnly() ? stockViewTechCards() : ecoLoadTechCards('stockTechCards'),
  };
  if (loaders[tab]) await loaders[tab]();
  else await stockLoadGoods();
  if (!stockReadOnly() && tab === 'docs' && _stock.tab === tab) stockBindCertificateSale();
}
async function stockViewTechCards() {
  const target = stockEl('stockTechCards');
  target.textContent = 'Загрузка…';
  const request = _stock.loadRequest;
  const data = await api('GET', '/api/economics/tech-cards?catalog=1').catch(() => null);
  if (!stockReadOnly() || request !== _stock.loadRequest || _stock.tab !== 'tech-cards') return;
  if (!Array.isArray(data?.cards)) {
    target.textContent = 'Не удалось загрузить технологические карты.';
    return;
  }
  const { cards, bindingServices } = data;
  const services = new Map();
  for (const service of bindingServices || []) {
    const key = Number(service.tech_card_id);
    if (!services.has(key)) services.set(key, []);
    services.get(key).push(service.title);
  }
  const rows = cards.map(card => `<tr>
    <td data-label="Техкарта">${stockEsc(card.title)}</td>
    <td data-label="Состав">${stockEsc(ecoCardItemsText(card.items))}</td>
    <td data-label="Услуги">${stockEsc(services.get(Number(card.id))?.join(', ') || '—')}</td></tr>`).join('');
  target.innerHTML = rows ? `<table class="stock-table"><thead><tr><th>Техкарта</th><th>Состав</th><th>Услуги</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<div class="empty">Техкарты не найдены</div>';
}
function stockBindCertificateSale() {
  const menu = stockEl('stockTab-docs')?.querySelector?.('.stock-operations-menu > div');
  if (!menu || typeof certificatesPage === 'undefined') return;
  menu.querySelector('[data-stock-certificate-sale]')?.remove();
  if (!certificatesPage.canSell()) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.stockCertificateSale = '';
  button.textContent = 'Продажа сертификата';
  button.onclick = () => {
    menu.closest('details').open = false;
    void certificatesPage.sell({
      storageId: stockEl('stockOpsStorage')?.value,
      onSold: () => _stock.tab === 'docs' && stockLoadDocs(1, true)
    });
  };
  menu.append(button);
}
async function stockLoadCounters() {
  if (stockReadOnly()) return;
  try {
    const today = stockToday();
    const [goods, docs] = await Promise.all([
      stockApi('/goods?active=1'),
      stockApi('/documents?from=' + today + '&to=' + today + '&limit=1'),
    ]);
    const rows = goods.goods || [];
    stockEl('stockCounters').textContent =
      `Критических: ${rows.filter((g) => (g.balances || []).some((b) => b.critical)).length} · Отрицательных: ${rows.filter((g) => (g.balances || []).some((b) => b.negative)).length} · Документов сегодня: ${docs.total || 0}`;
  } catch (e) {
    stockEl('stockCounters').textContent = 'Счётчики недоступны';
  }
}
function stockFilters() {
  return {
    search: stockEl('stockSearch').value,
    storage: stockEl('stockStorage').value,
    category: stockEl('stockCategory').value,
    active: stockEl('stockActive').value,
    onlyCritical: stockEl('stockCritical').checked,
    onlyNegative: stockEl('stockNegative').checked,
  };
}
function stockRenderFilters() {
  const selectedStorage = stockEl('stockStorage').value,
    selectedCategory = stockEl('stockCategory').value;
  stockEl('stockStorage').innerHTML =
    '<option value="">Все склады</option>' +
    _stock.dictionaries.storages.map((s) => `<option value="${Number(s.id)}">${stockEsc(s.title)}</option>`).join('');
  stockEl('stockStorage').value = selectedStorage;
  const cats = _stock.categories;
  for (const row of _stock.dictionaries.localCategories || []) {
    if (!row.archived || stockEl('stockActive').value !== '1') {
      _stock.localCategories.set(row.path, row.path);
      cats.set(row.path, row.path);
    } else {
      _stock.localCategories.delete(row.path);
      cats.delete(row.path);
    }
  }
  for (const path of _stock.dictionaries.categories || [])
    for (let i = 0; i < (path || []).length; i++)
      cats.set(
        String(path[i].id),
        path
          .slice(0, i + 1)
          .map((c) => c.title)
          .join(' › '),
      );
  for (const g of _stock.goods)
    if (g.local_category) {
      _stock.localCategories.set(String(g.local_category), String(g.local_category));
      cats.set(g.local_category, g.local_category);
    }
  stockEl('stockCategory').innerHTML =
    '<option value="">Все категории</option>' +
    [...cats]
      .sort((a, b) => a[1].localeCompare(b[1], 'ru'))
      .map(([id, title]) => `<option value="${stockEsc(id)}">${stockEsc(title)}</option>`)
      .join('');
  stockEl('stockCategory').value = selectedCategory;
}
async function stockLoadGoods({ keepPage = false } = {}) {
  const request = ++_stock.goodsRequest,
    f = stockFilters();
  _stock.goodsLoading = true;
  _stock.selectedGoods.clear();
  stockRefreshSelectionControls();
  stockSetGoodsExportDisabled(true);
  const params = new URLSearchParams({
    search: f.search,
    storage: f.storage,
    category: f.category,
    active: f.active,
    only_critical: f.onlyCritical ? '1' : '',
    only_negative: f.onlyNegative ? '1' : '',
  });
  try {
    const data = await stockApi('/goods?' + params);
    if (request !== _stock.goodsRequest) return;
    _stock.goods = data.goods || [];
    if (!keepPage) _stock.catalogPage = 1;
    _stock.selectedGoods.clear();
    _stock.goodsLoading = false;
    stockSetGoodsExportDisabled(false);
    stockRenderFilters();
    stockEl('stockTab-balances').innerHTML = stockBalancesHtml(_stock.goods, _stock.dictionaries.storages, f);
    stockRenderGoodsCatalog();
    stockEl('stockStatus').textContent = '';
  } catch (e) {
    if (request === _stock.goodsRequest) {
      _stock.goods = [];
      _stock.selectedGoods.clear();
      _stock.goodsLoading = false;
      stockSetGoodsExportDisabled(false);
      stockEl('stockTab-balances').innerHTML = '';
      stockRenderGoodsCatalog();
      stockEl('stockStatus').textContent = e.message;
    }
  }
}
function stockSetGoodsExportDisabled(disabled) {
  const tools = stockEl('stockCatalogTools');
  const button = tools && typeof tools.querySelector === 'function' ? tools.querySelector('[data-static-onclick="s274"]') : null;
  if (button) button.disabled = !!disabled;
}

stockEl('stockPurchaseReport')?.addEventListener('click', () => stockOpenReplenishment());
