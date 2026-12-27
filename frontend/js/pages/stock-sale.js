const _stockSale = { busy: false, request: 0, goods: [], abonementTypes: null, lines: [], recordId: null, clientId: null, client: null, clientResults: [], requestId: null };
const STOCK_SALE_ABONEMENT_LIMIT = 100;
function stockCheckPayments(payments, total, gift) {
  if (gift) {
    if (payments.length) throw new Error('У подарка не бывает оплат.');
    return;
  }
  if (payments.some((p) => !['cash', 'card'].includes(p.method) || !(p.amount > 0)) || payments.reduce((s, p) => s + Math.round(p.amount * 100), 0) !== total)
    throw new Error('Оплаты наличными и картой должны совпадать с итогом.');
}
function stockSaleUuid() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4000-8000-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
}
function stockSaleClose() {
  if (!_stockSale.busy) {
    ++_stockSale.request;
    ++_stockSale.clientSearchRequest;
    clearTimeout(_stockSale.clientSearchTimer);
    stockEl('stockSaleModal').close();
  }
}
function stockSaleClientFields(client) {
  const c = client || {};
  const fullName = c.displayName || [c.lastName, c.firstName, c.patronymic].filter(Boolean).join(' ') || _stockSale.clientQuery || '';
  const locked = _stockSale.recordId && _stockSale.clientId ? 'readonly' : '';
  const searchHandler = _stockSale.recordId && _stockSale.clientId ? '' : `${UIEvents.attrs("input","stock-sale-1",[])}`;
  return `<div class="stock-sale-client-grid"><label id="stockSaleClientSearchLabel">Клиент<input id="stockSaleClientSearch" type="search" value="${stockEsc(fullName)}" placeholder="Поиск по имени или телефону" autocomplete="off" ${locked} ${searchHandler}></label><div id="stockSaleClientResults" class="stock-sale-client-results" aria-live="polite" hidden></div><label>Фамилия<input id="stockSaleSurname" value="${stockEsc(c.lastName)}" readonly></label><label>Имя<input id="stockSaleName" value="${stockEsc(c.firstName)}" readonly></label><label>Отчество<input id="stockSalePatronymic" value="${stockEsc(c.patronymic)}" readonly></label><label>Телефон<input id="stockSalePhone" value="${stockEsc(c.phone)}" readonly></label><label>Email<input id="stockSaleEmail" type="email" value="${stockEsc(c.email)}" readonly></label></div>`;
}
function stockSaleFormHtml(dict, settings) {
  const [date, time] = stockLocalTime().split('T');
  const [hour, minute] = time.split(':');
  const canSellAbonements = typeof ME !== 'undefined' && ['owner', 'admin'].includes(ME?.role);
  return `<header class="stock-sale-head"><h3>Продажа товара</h3><button id="stockSaleChangeClient" type="button" ${UIEvents.attrs("click","stock-sale-2",[])} hidden>Сменить клиента</button></header><div class="stock-sale-grid"><label>Дата<input id="stockSaleDate" type="date" value="${date}" required></label><label>Часы<input id="stockSaleHour" type="number" min="0" max="23" value="${hour}" required></label><label>Минуты<input id="stockSaleMinute" type="number" min="0" max="59" value="${minute}" required></label></div>${stockSaleClientFields(_stockSale.client)}<div class="stock-sale-meta">${stockSelect('stockSaleStaff','Сотрудник',dict.staff,_stockSale.staffYcId)}${stockSelect('stockSaleStorage','Склад',dict.storages.filter(s=>s.is_active!==false&&s.for_sale!==false),settings.default_sale_storage_id||dict.storages.find(s=>s.for_sale)?.id)}</div><section class="stock-sale-lines"><div id="stockSaleLines" ${UIEvents.attrs("input","stock-sale-3",[])}></div><div class="stock-sale-add"><button type="button" ${UIEvents.attrs("click","stock-sale-4",[])}>＋ Добавить товар</button><span aria-hidden="true">/</span><button type="button" ${UIEvents.attrs("click","stock-sale-5",[])}>Выбрать из списка</button>${canSellAbonements ? `<button id="stockSaleChooseAbonement" type="button" aria-controls="stockSaleAbonementPicker" aria-expanded="false">＋ Добавить абонемент</button>` : ''}<p id="stockSaleTotal" class="stock-sale-total"></p></div><details id="stockSaleGoodsPicker" class="stock-sale-goods-picker"><summary>Список товаров</summary><label>Поиск товара<input id="stockSaleGoodsSearch" type="search" placeholder="Название или артикул" ${UIEvents.attrs("input","stock-sale-6",[])}></label><div id="stockSaleGoodsList"></div></details>
    ${canSellAbonements ? `<div id="stockSaleAbonementPicker" class="stock-sale-abonement-picker" hidden>
      <label>Тип абонемента<select id="stockSaleAbonementType" disabled></select></label>
      <button id="stockSaleAddAbonement" type="button" class="btn btn-sec" disabled>Добавить</button>
      <p id="stockSaleAbonementStatus" role="status"></p>
    </div>` : ''}</section><details id="stockSalePaymentOptions" class="stock-sale-payment"><summary>Оплата и подарок</summary><label class="stock-check"><input id="stockSaleGift" type="checkbox" ${UIEvents.attrs("change","stock-sale-7",[])}>Подарок</label><div id="stockSalePayments" class="stock-form-row">${stockInput('stockSaleCash','Наличные, ₽',0,'number','min="0" step="0.01"')}${stockInput('stockSaleCard','Карта, ₽',0,'number','min="0" step="0.01"')}</div></details><details class="stock-sale-comment"><summary>Добавить комментарий</summary><label>Комментарий<textarea id="stockSaleComment" maxlength="1000"></textarea></label></details>`;
}
async function stockSaleShowAbonements() {
  const picker = stockEl('stockSaleAbonementPicker');
  const toggle = stockEl('stockSaleChooseAbonement');
  const search = stockEl('stockSaleAbonementType');
  const add = stockEl('stockSaleAddAbonement');
  const status = stockEl('stockSaleAbonementStatus');
  picker.hidden = !picker.hidden;
  toggle.setAttribute('aria-expanded', String(!picker.hidden));
  if (picker.hidden) return;
  const request = _stockSale.request;
  try {
    if (!_stockSale.abonementTypes) {
      status.textContent = 'Загрузка абонементов…';
      const { types } = await api('GET', '/api/abonements/catalog');
      if (request !== _stockSale.request || _stockSale.readOnly) return;
      _stockSale.abonementTypes = types.filter((type) => !type.archived);
    }
    const types = _stockSale.abonementTypes;
    search.innerHTML = stockOptions(types.map((type) => ({ id: type.id, title: `${type.title} · ${stockMoney(type.price)}` })));
    search.disabled = add.disabled = !types.length;
    status.textContent = types.length ? '' : 'Нет активных типов абонементов.';
    if (!picker.hidden && !search.disabled) search.focus();
  } catch (_) {
    if (request === _stockSale.request && !_stockSale.readOnly) status.textContent = 'Не удалось загрузить список абонементов.';
  }
}
function stockSalePickAbonement(typeId) {
  const type = _stockSale.abonementTypes?.find((type) => Number(type.id) === typeId);
  if (!type) {
    stockEl('stockSaleAbonementStatus').textContent = 'Выберите тип абонемента.';
    return;
  }
  const lines = stockReadLines('stockSale');
  const existing = lines.find((line) => line.typeId === typeId);
  if (existing) existing.qty += 1;
  else {
    const blankIndex = lines.findIndex((line) => line.goodRowId === 0);
    const line = { typeId, title: type.title, qty: 1, costPerUnit: Number(type.price), discount: 0 };
    if (blankIndex < 0) lines.push(line);
    else lines[blankIndex] = line;
  }
  _stockSale.lines = lines;
  stockRenderLines('stockSale');
  stockEl('stockSaleAbonementPicker').hidden = true;
  const toggle = stockEl('stockSaleChooseAbonement');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.focus();
}
function stockSaleAbonementLineHtml(line, index, amount) {
  return `<div class="stock-sale-line stock-sale-abonement-line" data-stock-line="${index}" data-abonement-type="${line.typeId}">
    <span>${index + 1}</span>
    <div class="stock-sale-abonement-title"><strong>${stockEsc(line.title)}</strong><small>Абонемент</small></div>
    <label><input data-field="costPerUnit" aria-label="Цена абонемента, ₽" type="number" value="${line.costPerUnit}" readonly></label>
    <label><input data-field="qty" aria-label="Количество абонементов" type="number" min="1" max="${STOCK_SALE_ABONEMENT_LIMIT}" step="1" value="${line.qty}" required></label>
    <span class="stock-sale-abonement-discount" aria-hidden="true">—</span>
    <span data-stock-line-total>${stockMoney(amount)}</span>
    <button type="button" aria-label="Удалить абонемент" ${UIEvents.attrs("click","stock-docs-20",["stockSale",UIEvents.value(index)])}>Удалить</button>
  </div>`;
}
async function stockSaleViewOperation(id) {
  if (_stockSale.busy) return;
  const request = ++_stockSale.request;
  const modal = stockEl('stockSaleModal');
  const body = stockEl('stockSaleBody');
  _stockSale.readOnly = true;
  stockEl('stockSaleActions').style.display = 'none';
  stockEl('stockSaleError').textContent = '';
  body.textContent = 'Загрузка продажи…';
  modal.showModal();
  try {
    const { lines } = await api('GET', '/api/finance/operations/' + encodeURIComponent(id) + '?sale=1');
    if (!modal.open || request !== _stockSale.request) return;
    if (!lines?.length) {
      stockSaleClose();
      return finOperationOpen(id);
    }
    body.innerHTML = `<header class="stock-sale-head"><h3>Продажа товара</h3></header>
      <table class="stock-table"><thead><tr><th>Товар</th><th>Количество</th><th>Сумма</th></tr></thead>
      <tbody>${lines.map(line => `<tr><td>${stockEsc(line.title || 'Название недоступно')}</td><td>${stockEsc(line.quantity ?? '—')}</td>
        <td>${line.amount == null ? '—' : stockMoney(line.amount)}</td></tr>`).join('')}</tbody></table>`;
  } catch (e) {
    if (modal.open && request === _stockSale.request) {
      body.textContent = '';
      stockEl('stockSaleError').textContent = e.message;
    }
  }
}
async function stockSaleOpen(opts = {}) {
  if (_stockSale.busy) return;
  const request = ++_stockSale.request;
  try {
    const [dict, data, settings, payMethods] = await Promise.all([
      stockEnsureDictionaries(),stockApi('/goods?active=1'),stockApi('/settings'),stockApi('/sales/payment-methods'),
    ]);
    if (request !== _stockSale.request) return;
    Object.assign(_stockSale, { payMethods, uncertain: false, goods: data.goods, abonementTypes: null, lines: [], clientId: opts.clientId || null, client: null, clientQuery: opts.phone || '', recordId: opts.recordId || null, staffYcId: opts.staffYcId || null, requestId: stockSaleUuid(), clientResults: [], clientSearchRequest: (_stockSale.clientSearchRequest || 0) + 1 });
    _stockSale.readOnly = false;
    stockEl('stockSaleActions').style.display = '';
    stockEl('stockSaleBody').innerHTML = stockSaleFormHtml(dict, settings);
    stockEl('stockSaleChooseAbonement')?.addEventListener('click', stockSaleShowAbonements);
    stockEl('stockSaleAddAbonement')?.addEventListener('click', () => stockSalePickAbonement(Number(stockEl('stockSaleAbonementType').value)));
    stockEl('stockSaleError').textContent = '';
    stockGiftChanged();
    stockEl('stockSaleSave').disabled = false;
    stockEl('stockSaleSaveUnpaid').disabled = false;
    stockEl('stockSaleModal').showModal();
    stockAddLine('stockSale');
    if (_stockSale.clientId) await stockSaleLoadClient(_stockSale.clientId, request);
    else if (_stockSale.clientQuery) stockSaleSearchClients(_stockSale.clientQuery);
  } catch (e) {
    stockEl('stockStatus').textContent = e.message;
  }
}
async function stockSaleLoadClient(clientId, request = _stockSale.request) {
  try {
    const client = await stockApi('/clients/' + Number(clientId));
    if (request !== _stockSale.request || Number(clientId) !== Number(_stockSale.clientId)) return;
    _stockSale.client = client;
    stockSaleUpdateClientFields();
  } catch (e) {
    if (request === _stockSale.request) stockEl('stockSaleError').textContent = e.message;
  }
}
function stockSaleUpdateClientFields() {
  const c = _stockSale.client || {};
  stockEl('stockSaleClientSearchLabel').hidden = !!_stockSale.clientId;
  stockEl('stockSaleChangeClient').hidden = !_stockSale.clientId || !!_stockSale.recordId;
  const values = { stockSaleSurname: c.lastName, stockSaleName: c.firstName, stockSalePatronymic: c.patronymic, stockSalePhone: c.phone, stockSaleEmail: c.email };
  for (const [id, value] of Object.entries(values)) if (stockEl(id)) stockEl(id).value = value || '';
  if (stockEl('stockSaleClientSearch')) stockEl('stockSaleClientSearch').value = c.displayName || [c.lastName, c.firstName, c.patronymic].filter(Boolean).join(' ');
  if (stockEl('stockSaleClientResults')) { stockEl('stockSaleClientResults').innerHTML = ''; stockEl('stockSaleClientResults').hidden = true; }
}
function stockSaleChangeClient() {
  if (_stockSale.recordId) return;
  _stockSale.clientId = null;
  _stockSale.client = null;
  stockSaleUpdateClientFields();
  stockEl('stockSaleClientSearch').focus();
}
async function stockSaleSearchClients(query) {
  if (_stockSale.recordId && _stockSale.clientId) return;
  clearTimeout(_stockSale.clientSearchTimer);
  const request = (_stockSale.clientSearchRequest || 0) + 1;
  const modalRequest = _stockSale.request;
  _stockSale.clientSearchRequest = request;
  if (_stockSale.clientId) {
    _stockSale.clientId = null;
    _stockSale.client = null;
    for (const id of ['stockSaleSurname', 'stockSaleName', 'stockSalePatronymic', 'stockSalePhone', 'stockSaleEmail']) if (stockEl(id)) stockEl(id).value = '';
  }
  if (!String(query || '').trim()) { _stockSale.clientResults = []; if (stockEl('stockSaleClientResults')) { stockEl('stockSaleClientResults').innerHTML = ''; stockEl('stockSaleClientResults').hidden = true; } return; }
  _stockSale.clientSearchTimer = setTimeout(async () => {
    try {
      const response = await fetch('/api/clients?' + new URLSearchParams({ search: query, limit: '6' }), { headers: { Authorization: 'Bearer ' + TOKEN }, cache: 'no-store' });
      if (!response.ok) throw new Error('Клиенты недоступны');
      const data = await response.json();
      if (modalRequest !== _stockSale.request || request !== _stockSale.clientSearchRequest) return;
      _stockSale.clientResults = data.clients || [];
      const el = stockEl('stockSaleClientResults');
      if (!el) return;
      el.hidden = false;
      el.innerHTML = _stockSale.clientResults.length ? _stockSale.clientResults.map((c, i) => `<button type="button" data-stock-sale-client="${i}"><strong>${stockEsc(c.name || 'Без имени')}</strong><small>${stockEsc(c.phone || '')}</small></button>`).join('') : '<p>Клиенты не найдены</p>';
      el.querySelectorAll('[data-stock-sale-client]').forEach((button) => { button.onclick = () => stockSaleSelectClient(Number(button.dataset.stockSaleClient)); });
    } catch (_) {
      if (modalRequest === _stockSale.request && request === _stockSale.clientSearchRequest && stockEl('stockSaleClientResults')) { stockEl('stockSaleClientResults').hidden = false; stockEl('stockSaleClientResults').textContent = 'Не удалось найти клиентов.'; }
    }
  }, 250);
}
function stockSaleShowGoods() {
  const picker = stockEl('stockSaleGoodsPicker');
  if (picker) picker.open = true;
  stockSaleRenderGoodsList('');
  const search = stockEl('stockSaleGoodsSearch');
  if (search && typeof search.focus === 'function') search.focus();
}
function stockSaleRenderGoodsList(query) {
  const el = stockEl('stockSaleGoodsList');
  if (!el) return;
  const q = String(query || '').trim().toLowerCase();
  const goods = _stockSale.goods.filter((g) => !q || [g.title, g.article, g.barcode].some((v) => String(v || '').toLowerCase().includes(q))).slice(0, 30);
  el.innerHTML = goods.length ? goods.map((g) => `<button type="button" data-stock-sale-good="${Number(g.id)}">${stockEsc(g.title)}${g.article ? ` · ${stockEsc(g.article)}` : ''}</button>`).join('') : '<p>Товары не найдены</p>';
  el.querySelectorAll('[data-stock-sale-good]').forEach((button) => { button.onclick = () => stockSalePickGood(Number(button.dataset.stockSaleGood)); });
}
function stockSalePickGood(goodId) {
  let lines = stockReadLines('stockSale');
  let index = lines.findIndex((line) => !line.typeId && !(Number(line.goodRowId) > 0));
  if (index < 0) {
    stockAddLine('stockSale');
    lines = stockReadLines('stockSale');
    index = lines.length - 1;
  }
  const good = _stockSale.goods.find((g) => Number(g.id) === Number(goodId));
  if (!good) return;
  stockLineGood('stockSale', index, `${Number(good.id)} — ${good.title}`);
  if (stockEl('stockSaleGoodsPicker')) stockEl('stockSaleGoodsPicker').open = false;
}
function stockSaleOpenPayment() {
  const section = stockEl('stockSalePaymentOptions');
  if (section) section.open = true;
  const cash = stockEl('stockSaleCash');
  if (cash && typeof cash.focus === 'function') cash.focus();
}
async function stockSaleSelectClient(index) {
  const client = _stockSale.clientResults[index];
  if (!client) return;
  clearTimeout(_stockSale.clientSearchTimer);
  ++_stockSale.clientSearchRequest;
  _stockSale.clientId = Number(client.id);
  _stockSale.client = { id: client.id, displayName: client.name || '', phone: client.phone || '', email: client.email || '' };
  stockSaleUpdateClientFields();
  await stockSaleLoadClient(_stockSale.clientId);
}
function stockGiftChanged() {
  const gift = stockEl('stockSaleGift').checked;
  for (const [method,id] of [['cash','stockSaleCash'],['card','stockSaleCard']]) {
    const field = stockEl(id);
    const unavailable = _stockSale.payMethods?.[method] === false;
    field.disabled = gift || unavailable;
    field.title = unavailable ? 'Способ оплаты отключён' : '';
    if (field.disabled) field.value = 0;
  }
  if (gift) {
    _stockSale.lines = stockReadLines('stockSale').map((l) => l.typeId ? l : { ...l, discount: 100 });
    stockRenderLines('stockSale');
  }
}
function stockSaleDraft(mode = 'paid') {
  const lines = stockReadLines('stockSale');
  const gift = stockEl('stockSaleGift').checked;
  if (!(Number(_stockSale.clientId) > 0)) throw new Error('Выберите клиента.');
  const masterStaffYcId = Number(stockEl('stockSaleStaff').value) || null;
  const abonements = lines.filter((line) => line.typeId).map(({ typeId, qty, costPerUnit }) => ({ typeId, qty, expectedPrice: costPerUnit }));
  const phone = String(_stockSale.client?.phone || '').trim();
  if (abonements.length) {
    if (!phone) throw new Error('Выберите клиента, у которого указан телефон.');
    if (!masterStaffYcId) throw new Error('Выберите сотрудника.');
    if (abonements.some(({ qty }) => !Number.isInteger(qty) || qty < 1)
      || abonements.reduce((sum, { qty }) => sum + qty, 0) > STOCK_SALE_ABONEMENT_LIMIT) {
      throw new Error(`Количество абонементов должно быть целым числом. До ${STOCK_SALE_ABONEMENT_LIMIT} на одну продажу.`);
    }
  }
  const total = stockLinesTotal(lines);
  const payments = [['cash', 'stockSaleCash'], ['card', 'stockSaleCard']].map(([method, id]) => ({ method, amount: Number(stockEl(id).value) })).filter((p) => p.amount !== 0);
  if (mode === 'paid') stockCheckPayments(payments, total, gift);
  if (mode === 'unpaid' && gift) throw new Error('Подарок нельзя сохранить с долгом.');
  if (gift && total !== 0) throw new Error(abonements.length ? 'Подарок возможен только при нулевой сумме продажи.' : 'Для подарка укажите скидку 100% во всех строках.');
  const hour = String(Number(stockEl('stockSaleHour').value)).padStart(2, '0');
  const minute = String(Number(stockEl('stockSaleMinute').value)).padStart(2, '0');
  const storageId = Number(stockEl('stockSaleStorage').value);
  return {
    storageId: abonements.length ? storageId || null : storageId,
    clientId: _stockSale.clientId,
    recordId: _stockSale.recordId,
    masterStaffYcId,
    docDate: `${stockEl('stockSaleDate').value}T${hour}:${minute}:00+03:00`,
    comment: stockEl('stockSaleComment').value,
    lines: lines.filter((line) => !line.typeId),
    payments: mode === 'unpaid' ? [] : payments,
    gift,
    unpaid: mode === 'unpaid',
    requestId: _stockSale.requestId,
    ...(abonements.length ? { abonements, phone } : {}),
  };
}
function stockSaleSetButtonsDisabled(disabled) {
  for (const id of ['stockSaleSave', 'stockSaleSaveUnpaid']) if (stockEl(id)) stockEl(id).disabled = disabled;
}
async function stockSaveSale(e, explicitMode) {
  e.preventDefault();
  if (_stockSale.readOnly || _stockSale.busy || _stockSale.uncertain) return;
  const mode = explicitMode || e.submitter?.dataset?.saleMode || 'paid';
  if (e.submitter && mode === 'paid' && !stockEl('stockSaleGift').checked && !Number(stockEl('stockSaleCash').value) && !Number(stockEl('stockSaleCard').value) && !stockEl('stockSalePaymentOptions').open) {
    stockSaleOpenPayment();
    return;
  }
  _stockSale.busy = true;
  stockSaleSetButtonsDisabled(true);
  try {
    const { document: sale } = await stockApi('/sales', stockSaleDraft(mode));
    const message = `Продажа №${sale.id} сохранена.` + (sale.outstandingAmount > 0 ? ` Долг: ${stockMoney(sale.outstandingAmount)}.` : '');
    if (sale.abonements?.length) {
      _stockSale.readOnly = true;
      stockEl('stockSaleActions').style.display = 'none';
      stockEl('stockSaleError').textContent = '';
      const body = stockEl('stockSaleBody');
      body.innerHTML = `<header class="stock-sale-head"><h3 tabindex="-1">${stockEsc(message)}</h3></header>${stockSaleAbonementNumbersHtml(sale.abonements, sale.status)}`;
      body.querySelector('h3')?.focus();
    } else {
      stockEl('stockSaleModal').close();
    }
    await stockRefreshAfterWrite();
    stockEl('stockStatus').textContent = message;
    if (typeof jrStockRefresh === 'function') await jrStockRefresh();
  } catch (e) {
    stockEl('stockSaleError').textContent = e.message;
    if (mode === 'paid') stockSaleOpenPayment();
    _stockSale.uncertain = !!e.uncertain;
  } finally {
    _stockSale.busy = false;
    stockSaleSetButtonsDisabled(!!_stockSale.uncertain);
  }
}
stockEl('stockSaleModal').addEventListener('cancel', (e) => { e.preventDefault(); stockSaleClose(); });
