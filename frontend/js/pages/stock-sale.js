const _stockSale = { busy: false, request: 0, goods: [], catalog: null, lines: [], recordId: null, clientId: null, client: null, clientResults: [], requestId: null };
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
    if (_stockSale.certificate) {
      _stockSale.certificate.close();
      stockSaleClearCertificate();
    }
    stockEl('stockSaleModal').close();
  }
}
function stockSaleClientFields(client) {
  const c = client || {};
  const fullName = c.displayName || [c.lastName, c.firstName, c.patronymic].filter(Boolean).join(' ') || _stockSale.clientQuery || '';
  const locked = _stockSale.recordId && _stockSale.clientId ? 'readonly' : '';
  const searchHandler = _stockSale.recordId && _stockSale.clientId ? '' : `${UIEvents.attrs("input","stock-sale-1",[])}`;
  const canViewPhone = !_stockSale.passOnly || _stockSale.canViewPhone;
  const phone = canViewPhone ? `<label>Телефон<input id="stockSalePhone" value="${stockEsc(c.phone)}" readonly></label>` : '';
  const email = _stockSale.passOnly ? '' : `<label>Email<input id="stockSaleEmail" type="email" value="${stockEsc(c.email)}" readonly></label>`;
  return `<div class="stock-sale-client-grid"><label id="stockSaleClientSearchLabel">Клиент<input id="stockSaleClientSearch" type="search" value="${stockEsc(fullName)}" placeholder="${canViewPhone ? 'Поиск по имени или телефону' : 'Поиск по имени'}" autocomplete="off" ${locked} ${searchHandler}></label><div id="stockSaleClientResults" class="stock-sale-client-results" aria-live="polite" hidden></div>${_stockSale.certificate ? '' : `<label>Фамилия<input id="stockSaleSurname" value="${stockEsc(c.lastName)}" readonly></label><label>Имя<input id="stockSaleName" value="${stockEsc(c.firstName)}" readonly></label><label>Отчество<input id="stockSalePatronymic" value="${stockEsc(c.patronymic)}" readonly></label>${phone}${email}`}</div>`;
}
function stockSaleDateFields(dateTime, readOnly = false) {
  const [date, time] = dateTime.split('T');
  const [hour, minute] = time.split(':');
  const locked = readOnly ? ' readonly' : '';
  return `<div class="stock-sale-grid"><label>Дата<input id="stockSaleDate" type="date" value="${date}" required${locked}></label><label>Часы<input id="stockSaleHour" type="number" min="0" max="23" value="${hour}" required${locked}></label><label>Минуты<input id="stockSaleMinute" type="number" min="0" max="59" value="${minute}" required${locked}></label></div>`;
}
function stockSaleDateValue() {
  const part = id => String(Number(stockEl(id).value)).padStart(2, '0');
  return stockEl('stockSaleDate').value + 'T' + part('stockSaleHour') + ':' + part('stockSaleMinute');
}
function stockSaleClearCertificate() {
  ++_stockSale.request;
  clearTimeout(_stockSale.clientSearchTimer);
  _stockSale.client = _stockSale.clientId = null;
  _stockSale.clientResults = [];
  _stockSale.certificate = null;
  _stockSale.checkout = null;
  stockEl('stockSaleBody').replaceChildren();
}
function stockSaleTitle() {
  if (_stockSale.certificate) return 'Продажа сертификата';
  return _stockSale.passMode ? 'Продажа абонемента' : 'Продажа товара';
}
function stockSaleEditorHtml(dateFields, fields) {
  return `<fieldset id="stockSaleEditor" class="${_stockSale.certificate ? 'stock-certificate-editor' : ''}">
    <header class="stock-sale-head"><h3>${stockSaleTitle()}</h3>
      <button id="stockSaleChangeClient" type="button" ${UIEvents.attrs("click","stock-sale-2",[])} hidden>Сменить клиента</button>
    </header>${dateFields}${stockSaleClientFields(_stockSale.client)}${fields}
    <input type="hidden" id="stockSaleCash" value="0"><input type="hidden" id="stockSaleCard" value="0">
    </fieldset><section id="stockSaleCheckout" hidden></section>`;
}
function stockSaleShowEditor(html) {
  const modal = stockEl('stockSaleModal');
  stockEl('stockSaleBody').innerHTML = html;
  stockEl('stockSaleActions').style.display = '';
  stockEl('stockSaleSaveUnpaid').hidden = _stockSale.passOnly;
  stockEl('stockSaleSave').textContent = 'Сохранить и оплатить';
  stockSaleSetButtonsDisabled(false);
  stockEl('stockSaleError').textContent = '';
  modal.setAttribute('aria-label', stockSaleTitle());
  modal.showModal();
}
function stockSaleOpenCertificate(editor, adapter) {
  ++_stockSale.request;
  Object.assign(_stockSale, { certificate: adapter, passMode: false, passOnly: true, canViewPhone: false,
    client: adapter.buyer, clientId: adapter.buyer?.id, clientQuery: '', clientResults: [], recordId: null,
    clientSearchRequest: (_stockSale.clientSearchRequest || 0) + 1,
    checkout: null, payMethods: null, readOnly: false, uncertain: false, generating: false });
  stockSaleShowEditor(stockSaleEditorHtml(editor.date, editor.fields));
  stockSaleUpdateClientFields();
  return stockEl('stockSaleEditor');
}
function stockSaleFormHtml(dict, settings) {
  const storage = _stockSale.passOnly ? '' : stockSelect('stockSaleStorage','Склад',dict.storages.filter(s=>s.is_active!==false&&s.for_sale!==false),settings.default_sale_storage_id||dict.storages.find(s=>s.for_sale)?.id);
  const goods = _stockSale.passOnly ? '' : `<button type="button" ${UIEvents.attrs("click","stock-sale-4",[])}>＋ Добавить товар</button><span aria-hidden="true">/</span><button type="button" ${UIEvents.attrs("click","stock-sale-5",[])}>Выбрать из списка товаров</button>`;
  const gift = _stockSale.passOnly ? '' : `<label class="stock-check"><input id="stockSaleGift" type="checkbox" ${UIEvents.attrs("change","stock-sale-7",[])}>Подарок</label>`;
  return stockSaleEditorHtml(stockSaleDateFields(stockLocalTime()), `<div class="stock-sale-meta">${stockSelect('stockSaleStaff','Сотрудник',dict.staff,_stockSale.staffYcId)}${storage}</div><section class="stock-sale-lines"><div id="stockSaleLines" ${UIEvents.attrs("input","stock-sale-3",[])}></div><div class="stock-sale-add">${goods}${abonementAllows('sellAbonement') ? `<button id="stockSaleChooseAbonement" type="button" aria-haspopup="dialog">＋ Добавить абонемент</button>` : ''}<p id="stockSaleTotal" class="stock-sale-total"></p></div></section>${gift}
    <details class="stock-sale-comment"><summary>Добавить комментарий</summary><label>Комментарий<textarea id="stockSaleComment" maxlength="1000"></textarea></label></details>`);
}
function stockSaleCodeFields(qty, codes = []) {
  if (!Number.isInteger(qty) || qty < 1 || qty > STOCK_SALE_ABONEMENT_LIMIT) return '';
  return Array.from({length:qty}, (_, i) => `<label>Генерация кода${qty > 1 ? ' №' + (i+1) : ''}
    <span><input data-pass-code placeholder="Код абонемента" maxlength="64" autocomplete="off" value="${stockEsc(codes[i] || '')}">
    <button type="button" data-generate-code aria-label="Сгенерировать код №${i+1}" title="Сгенерировать код">⟳</button></span></label>`).join('');
}
async function stockSaleFillCodes(fields, target) {
  const request = _stockSale.request;
  const editor = stockEl('stockSaleEditor');
  const exclude = fields.map(field=>field.value.trim()).filter(code=>/^\d{6}$/.test(code));
  _stockSale.generating = true;
  editor.inert = true;
  stockSaleSetButtonsDisabled(true);
  try {
    const {codes} = await api('POST','/api/abonements/codes/suggest',{count:target.length,exclude});
    if (request !== _stockSale.request) return false;
    if (!Array.isArray(codes) || codes.length !== target.length || codes.some(code=>!/^\d{6}$/.test(code)))
      throw new Error('Не удалось получить коды абонементов.');
    target.forEach((field,i)=>{ field.value = codes[i]; });
    return true;
  } catch (error) {
    if (request !== _stockSale.request) return false;
    throw error;
  } finally {
    if (request === _stockSale.request) {
      editor.inert = false;
      _stockSale.generating = false;
      stockSaleSetButtonsDisabled(false);
    }
  }
}
function stockSaleBindCodes() {
  const lines = stockEl('stockSaleLines');
  lines.addEventListener('click', async event => {
    const button = event.target.closest('[data-generate-code]');
    if (!button || _stockSale.busy || _stockSale.generating || _stockSale.uncertain) return;
    const field = button.previousElementSibling;
    stockEl('stockSaleError').textContent = '';
    try {
      if (await stockSaleFillCodes([...lines.querySelectorAll('[data-pass-code]')], [field])) field.select();
    } catch (error) {
      if (button.isConnected) stockEl('stockSaleError').textContent = error.message;
    }
  });
  lines.addEventListener('input', event => {
    const qty = event.target;
    if (qty.dataset.field !== 'qty') return;
    const box = qty.closest('[data-abonement-type]')?.querySelector('.stock-pass-codes');
    if (!box || !qty.value || !qty.validity.valid) return;
    const values = [...box.querySelectorAll('input')].map(input => input.value);
    box.innerHTML = stockSaleCodeFields(Number(qty.value), values);
  });
}
async function stockSalePrepareCodes() {
  const fields = [...stockEl('stockSaleLines').querySelectorAll('[data-pass-code]')];
  const empty = fields.filter(field=>!field.value.trim());
  if (empty.length && !await stockSaleFillCodes(fields, empty)) return false;
  const seen = new Set();
  for (const field of fields) {
    field.value = field.value.trim();
    if (!/^[A-Za-zА-Яа-яЁё0-9_-]{1,64}$/.test(field.value) || seen.has(field.value)) {
      field.focus();
      throw new Error(seen.has(field.value) ? 'Коды абонементов должны различаться.' : 'В коде допустимы буквы, цифры, дефис и подчёркивание.');
    }
    seen.add(field.value);
  }
  return true;
}
function stockSaleAbonementLineHtml(line, index, amount) {
  return `<div class="stock-sale-line stock-sale-abonement-line" data-stock-line="${index}" data-abonement-type="${line.typeId}">
    <span>${index + 1}</span>
    <div class="stock-sale-abonement-title"><strong>${stockEsc(line.title)}</strong><small>Абонемент</small><div class="stock-pass-codes">${stockSaleCodeFields(line.qty,line.codes)}</div></div>
    <label><input data-field="costPerUnit" aria-label="Цена абонемента, ₽" type="number" value="${line.costPerUnit}" readonly></label>
    <label><input data-field="qty" aria-label="Количество абонементов" type="number" min="1" max="${STOCK_SALE_ABONEMENT_LIMIT}" step="1" value="${line.qty}" required></label>
    <span class="stock-sale-abonement-discount" aria-hidden="true">—</span>
    <span data-stock-line-total>${stockMoney(amount)}</span>
    <button type="button" aria-label="Удалить абонемент" ${stockRemoveLineAttrs('stockSale',index)}>Удалить</button>
  </div>`;
}
async function stockSaleViewOperation(id) {
  if (_stockSale.certificate || _stockSale.busy) return;
  const request = ++_stockSale.request;
  const modal = stockEl('stockSaleModal');
  const body = stockEl('stockSaleBody');
  _stockSale.readOnly = true;
  stockEl('stockSaleActions').style.display = 'none';
  stockEl('stockSaleError').textContent = '';
  body.textContent = 'Загрузка продажи…';
  modal.setAttribute('aria-label', 'Продажа товара');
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
  const passMode = opts.kind === 'abonement';
  const passOnly = ME?.role === 'admin_cashier';
  if (_stockSale.certificate || _stockSale.busy || (passMode && !abonementAllows('sellAbonement')) ||
      (passOnly ? !passMode : !['owner', 'admin'].includes(ME?.role))) return;
  const request = ++_stockSale.request;
  try {
    let dict, data, settings, payMethods;
    if (passOnly) {
      dict = await stockApi('/sales/abonement-options');
      payMethods = dict.paymentMethods;
    } else {
      [dict, data, settings, payMethods] = await Promise.all([
        stockEnsureDictionaries(),stockApi('/goods?active=1'),stockApi('/settings'),stockApi('/sales/payment-methods'),
      ]);
    }
    if (request !== _stockSale.request) return;
    const goods = (data?.goods || []).filter(good => good.loyalty_abonement_type_id == null || abonementAllows('sellAbonement'));
    Object.assign(_stockSale, { passMode, passOnly, canViewPhone: dict.canViewPhone === true, payMethods, uncertain: false, goods, catalog: null, lines: [], clientId: opts.clientId || null, client: null, clientQuery: opts.phone || '', recordId: opts.recordId || null, staffYcId: opts.staffYcId || null, requestId: stockSaleUuid(), clientResults: [], clientSearchRequest: (_stockSale.clientSearchRequest || 0) + 1 });
    _stockSale.readOnly = false;
    _stockSale.generating = false;
    _stockSale.checkout = null;
    _stockSale.fromJournal = !!opts.fromJournal;
    stockSaleShowEditor(stockSaleFormHtml(dict, settings));
    stockSaleBindCodes();
    stockEl('stockSaleChooseAbonement')?.addEventListener('click', () => stockSaleShowGoods(true));
    stockGiftChanged();
    if (_stockSale.passMode) {
      stockRenderLines('stockSale');
      void stockSaleShowGoods(true);
    } else stockAddLine('stockSale');
    if (_stockSale.clientId) await stockSaleLoadClient(_stockSale.clientId, request);
    else if (_stockSale.clientQuery) stockSaleSearchClients(_stockSale.clientQuery);
  } catch (e) {
    stockEl('stockStatus').textContent = e.message;
  }
}
async function stockSaleLoadClient(clientId, request = _stockSale.request) {
  try {
    const path = _stockSale.passOnly ? '/sales/abonement-clients/' : '/clients/';
    const client = await stockApi(path + Number(clientId));
    if (request !== _stockSale.request || Number(clientId) !== Number(_stockSale.clientId)) return;
    _stockSale.client = client;
    stockSaleUpdateClientFields();
  } catch (e) {
    if (request === _stockSale.request) stockEl('stockSaleError').textContent = e.message;
  }
}
function stockSaleUpdateClientFields() {
  const c = _stockSale.client || {};
  stockEl('stockSaleClientSearchLabel').hidden = !_stockSale.certificate && !!_stockSale.clientId;
  if (_stockSale.certificate) stockEl('stockSaleClientSearch').readOnly = !!_stockSale.clientId;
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
  _stockSale.clientResults = [];
  if (stockEl('stockSaleClientResults')) stockEl('stockSaleClientResults').hidden = true;
  if (_stockSale.clientId) {
    _stockSale.clientId = null;
    _stockSale.client = null;
    for (const id of ['stockSaleSurname', 'stockSaleName', 'stockSalePatronymic', 'stockSalePhone', 'stockSaleEmail']) if (stockEl(id)) stockEl(id).value = '';
  }
  if (!String(query || '').trim()) return;
  _stockSale.clientSearchTimer = setTimeout(async () => {
    try {
      let data;
      if (_stockSale.certificate) data = await _stockSale.certificate.search(query);
      else if (_stockSale.passOnly) data = await stockApi('/sales/abonement-clients?' + new URLSearchParams({ q: query }));
      else {
        const response = await fetch('/api/clients?' + new URLSearchParams({ search: query, limit: '6' }), { headers: { Authorization: 'Bearer ' + TOKEN }, cache: 'no-store' });
        if (!response.ok) throw new Error('Клиенты недоступны');
        data = await response.json();
      }
      if (modalRequest !== _stockSale.request || request !== _stockSale.clientSearchRequest) return;
      _stockSale.clientResults = data.clients || [];
      const el = stockEl('stockSaleClientResults');
      if (!el) return;
      el.hidden = false;
      el.innerHTML = _stockSale.clientResults.length ? _stockSale.clientResults.map((c, i) => `<button type="button" data-stock-sale-client="${i}"><strong>${stockEsc(c.name || 'Без имени')}</strong><small>${_stockSale.certificate ? '№ ' + stockEsc(c.id) : stockEsc(c.phone || '')}</small></button>`).join('') : '<p>Клиенты не найдены</p>';
      el.querySelectorAll('[data-stock-sale-client]').forEach((button) => { button.onclick = () => stockSaleSelectClient(Number(button.dataset.stockSaleClient)); });
    } catch (_) {
      if (modalRequest === _stockSale.request && request === _stockSale.clientSearchRequest && stockEl('stockSaleClientResults')) { stockEl('stockSaleClientResults').hidden = false; stockEl('stockSaleClientResults').textContent = 'Не удалось найти клиентов.'; }
    }
  }, 250);
}
function stockSaleItems(goods, catalog) {
  const groups = new Map((catalog.groups || []).map(group => [String(group.id), group.title]));
  const items = goods.map(g => {
    const path = Array.isArray(g.category_path) ? g.category_path.map(c => c.title).filter(Boolean) : [];
    return { key: 'g' + Number(g.id), goodRowId: Number(g.id), title: g.title,
      path: path.length ? path : [g.local_category || 'Без категории'],
      article: g.article, barcode: g.barcode, price: Number(g.local_sale_price ?? g.sale_price) || 0 };
  });
  for (const t of catalog.types || []) {
    if (!t.archived) items.push({ key: 'a' + Number(t.id), typeId: Number(t.id), title: t.title,
      path: ['Абонементы', groups.get(String(t.groupId)) || 'Без группы'], price: Number(t.price) });
  }
  return items;
}
function stockSaleFolders(items, query, selected) {
  const root = { children: new Map(), rows: [] };
  const q = query.trim().toLowerCase();
  for (const item of items) {
    if (q && ![item.title, item.article, item.barcode, ...item.path].some(s => String(s || '').toLowerCase().includes(q))) continue;
    let node = root;
    for (const name of item.path) {
      if (!node.children.has(name)) node.children.set(name, { children: new Map(), rows: [] });
      node = node.children.get(name);
    }
    node.rows.push(item);
  }
  function render(node) {
    const folders = [...node.children].sort(([a],[b]) => a.localeCompare(b, 'ru')).map(([name, child]) =>
      `<details ${q || node.children.size === 1 ? 'open' : ''}><summary>${stockEsc(name)}</summary>${render(child)}</details>`);
    const rows = node.rows.map(item => `<label><input type="checkbox" value="${item.key}" ${selected.has(item.key) ? 'checked' : ''}
      ${item.typeId ? 'data-stock-sale-pass="'+item.typeId+'"' : 'data-stock-sale-good="'+item.goodRowId+'"'}>
      <span>${stockEsc(item.title)}${item.article ? ' · ' + stockEsc(item.article) : ''}</span><b>${stockMoney(item.price)}</b></label>`);
    return folders.concat(rows).join('');
  }
  return render(root) || '<p>Нет подходящих позиций</p>';
}
function stockSaleMerge(lines, items) {
  for (const item of items) {
    const existing = lines.find(l => item.typeId ? l.typeId === item.typeId : l.goodRowId === item.goodRowId);
    if (existing) { existing.qty += 1; continue; }
    const index = lines.findIndex(l => !l.typeId && !l.goodRowId);
    const line = item.typeId ? {typeId:item.typeId, title:item.title} : {goodRowId:item.goodRowId, unitType:1};
    lines[index < 0 ? lines.length : index] = {...line, qty:1, costPerUnit:item.price, discount:0};
  }
  return lines;
}
async function stockSaleShowGoods(passesOnly = false) {
  if (_stockSale.busy || _stockSale.readOnly || stockEl('stockSalePicker')?.open ||
      (passesOnly ? !abonementAllows('sellAbonement') : _stockSale.passOnly)) return;
  const request = _stockSale.request;
  const dialog = document.createElement('dialog');
  dialog.id = 'stockSalePicker';
  dialog.setAttribute('aria-labelledby','stockSalePickerTitle');
  dialog.innerHTML = `<header><h3 id="stockSalePickerTitle">${passesOnly ? 'Выбрать абонементы' : 'Выбрать товары'}</h3>
    <button type="button" aria-label="Закрыть">×</button></header>
    <input autofocus type="search" placeholder="Поиск по названию или артикулу" aria-label="Поиск по каталогу">
    <p role="status"></p><div class="stock-picker-tree"></div>
    <footer><button type="button" disabled>Добавить</button></footer>`;
  document.body.appendChild(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('header button').onclick = () => dialog.close();
  const search = dialog.querySelector('input');
  const tree = dialog.querySelector('.stock-picker-tree');
  const status = dialog.querySelector('p');
  const add = dialog.querySelector('footer button');
  const selected = new Set();
  let items = stockSaleItems(passesOnly ? [] : _stockSale.goods, {});
  const render = () => { tree.innerHTML = stockSaleFolders(items, search.value, selected); };
  search.oninput = render;
  tree.onchange = event => {
    const input = event.target;
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
    add.disabled = !selected.size;
    add.textContent = selected.size ? 'Добавить (' + selected.size + ')' : 'Добавить';
  };
  add.onclick = () => {
    if (request !== _stockSale.request || _stockSale.busy || _stockSale.readOnly) return;
    _stockSale.lines = stockSaleMerge(stockReadLines('stockSale'), items.filter(i => selected.has(i.key)));
    stockRenderLines('stockSale');
    dialog.close();
  };
  dialog.showModal();
  if (abonementAllows('sellAbonement')) {
    status.textContent = 'Загрузка абонементов…';
    if (!passesOnly) render();
    try {
      const catalog = _stockSale.catalog || await api('GET', '/api/abonements/catalog');
      if (!dialog.open || request !== _stockSale.request) return;
      _stockSale.catalog = catalog;
      items = stockSaleItems(passesOnly ? [] : _stockSale.goods, catalog);
      status.textContent = '';
    } catch {
      status.textContent = 'Не удалось загрузить абонементы. Откройте список ещё раз.';
    }
  }
  render();
}
function stockSaleOpenPayment() {
  stockSaleDraft('unpaid');
  const lines = stockReadLines('stockSale');
  if (!lines.length || lines.some(l => (!l.typeId && !l.goodRowId) || !(l.qty > 0) || !(l.costPerUnit >= 0) || l.discount < 0 || l.discount > 100))
    throw new Error('Проверьте состав продажи.');
  if (lines.some(l => l.goodRowId) && !Number(stockEl('stockSaleStorage')?.value)) throw new Error('Выберите склад.');
  const total = stockLinesTotal(lines);
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error('Проверьте итог продажи.');
  const items = lines.map(l => ({
    title:l.title || _stockSale.goods.find(g => Number(g.id) === l.goodRowId)?.title || 'Товар',
    qty:l.qty, codes:l.codes, amount:stockLinesTotal([l]),
  }));
  stockSaleCheckout(items, total);
}
function stockSaleCheckout(items, total, initialMethod) {
  _stockSale.checkout = {items,total,remaining:total,split:false,parts:[]};
  if (initialMethod) _stockSale.checkout.parts.push({method:initialMethod, amount:total});
  const section = stockEl('stockSaleCheckout');
  const client = _stockSale.client || {};
  const name = client.displayName || [client.lastName, client.firstName, client.patronymic].filter(Boolean).join(' ') || 'Без клиента';
  const methods = [['cash','Наличными','▣'],['card','Банковской картой','▤']];
  stockEl('stockSaleEditor').hidden = true;
  stockEl('stockSaleSaveUnpaid').hidden = true;
  section.hidden = false;
  section.innerHTML = `<header class="stock-sale-head"><h3>${stockSaleTitle()}</h3></header>
    <button type="button" class="sale-back" data-back>‹ Вернуться назад</button>
    <div class="sale-client"><small>Клиент</small><span>${stockEsc(name)}　${stockEsc(client.phone)}</span><span>${stockEsc(client.email)}</span></div>
    <div id="stockSaleBill" aria-live="polite"></div>
    <button type="button" data-print>Распечатать детали продажи в PDF</button>
    <div class="sale-pay-tabs"><button type="button" data-tab="quick">Быстрая оплата</button><button type="button" data-tab="split" ${_stockSale.certificate ? 'hidden' : ''}>Раздельная оплата</button></div>
    <h4 id="stockSaleHeading">В кассу</h4>
    <div id="stockSaleSplit" hidden><input type="number" step="0.01" min="0.01" inputmode="decimal" aria-label="Сумма оплаты, ₽" placeholder="Введите сумму для оплаты в кассу, ₽">
      <div>${[50,100,200,500,1000,2000,5000,0].map(n=>`<button type="button" data-sum="${n}">${n ? n.toLocaleString('ru')+' ₽' : 'Вся сумма'}</button>`).join('')}</div></div>
    <div class="sale-tenders">${methods.map(([key,title,icon])=>`<button type="button" data-method="${key}">
      <span aria-hidden="true">${icon}</span><span>${title}<small>${stockEsc(_stockSale.payMethods?.titles?.[key] || (_stockSale.payMethods?.[key] === false ? 'Недоступно' : ''))}</small></span></button>`).join('')}</div>
    <div id="stockSaleParts"></div><small>Платёж будет проведён после нажатия «Оплатить».</small>`;
  section.onclick = event => {
    const button = event.target.closest('button');
    if (!button || _stockSale.busy || _stockSale.uncertain) return;
    const sale = _stockSale.checkout;
    const input = section.querySelector('#stockSaleSplit input');
    const data = button.dataset;
    stockEl('stockSaleError').textContent = '';
    if (_stockSale.certificate && (data.tab === 'split' || _stockSale.certificate.locked())) return;
    if ('back' in data) return stockSaleBack();
    if ('print' in data) return stockSalePrintDetails();
    if ('sum' in data) {
      input.value = Math.min(sale.remaining, Number(data.sum)*100 || sale.remaining)/100;
      input.focus();
      return;
    }
    if (data.tab) sale.split = data.tab === 'split';
    if ('remove' in data) sale.parts.splice(Number(data.remove),1);
    if (data.method) {
      const amount = sale.split ? Math.round(Number(input.value)*100) : sale.remaining;
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > sale.remaining || (sale.split && !input.validity.valid)) {
        stockEl('stockSaleError').textContent = 'Укажите сумму от 0,01 ₽ до остатка по продаже.';
        input.focus();
        return;
      }
      sale.parts.push({method:data.method,amount});
    }
    input.value = '';
    stockSaleRenderPayment();
  };
  stockSaleRenderPayment();
  stockEl('stockSaleBody').scrollTop = 0;
  section.querySelector('[data-back]').focus();
}
function stockSaleBill(items,parts) {
  const rub = cents => stockMoney(cents / 100);
  const names = {cash:'Наличные',card:'Карта'};
  let offset = 0;
  const rows = items.map(item => {
    let start = 0, applied = 0;
    const methods = new Set();
    for (const part of parts) {
      const amount = Math.min(offset + item.amount, start + part.amount) - Math.max(offset,start);
      if (amount > 0) { methods.add(names[part.method]); applied += amount; }
      start += part.amount;
    }
    offset += item.amount;
    return `<tr><td>${stockEsc(item.title)}${item.qty !== 1 ? ' × ' + item.qty : ''}${item.codes?.map(code=>`<small>${stockEsc(code)}</small>`).join('') || ''}</td>
      <td>${[...methods].join(' + ')}</td><td>${rub(item.amount)}</td><td>${rub(applied)}</td><td>${rub(item.amount-applied)}</td></tr>`;
  });
  const paid = parts.reduce((sum,p)=>sum+p.amount,0);
  return `<table><thead><tr><th>Позиция</th><th>Способ оплаты</th><th>Сумма</th><th>Внесено</th><th>Остаток</th></tr></thead>
    <tbody>${rows.join('')}</tbody><tfoot><tr><td colspan="2">Итого</td><td>${rub(offset)}</td><td>${rub(paid)}</td><td>${rub(offset-paid)}</td></tr></tfoot></table>`;
}
function stockSaleRenderPayment() {
  const section = stockEl('stockSaleCheckout');
  const sale = _stockSale.checkout;
  const sum = method => sale.parts.reduce((n,p)=>n+(p.method===method ? p.amount : 0),0);
  const cash = sum('cash'), card = sum('card');
  sale.remaining = sale.total - cash - card;
  stockEl('stockSaleCash').value = cash/100;
  stockEl('stockSaleCard').value = card/100;
  stockEl('stockSaleBill').innerHTML = stockSaleBill(sale.items,sale.parts);
  stockEl('stockSaleSplit').hidden = !sale.split;
  stockEl('stockSaleSplit').querySelector('input').disabled = !sale.split || !sale.remaining;
  stockEl('stockSaleHeading').textContent = sale.split ? 'Детализированная оплата' : 'В кассу';
  section.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',String((b.dataset.tab === 'split') === sale.split)));
  section.querySelectorAll('[data-method]').forEach(b=>b.disabled = !sale.remaining || _stockSale.payMethods?.[b.dataset.method] === false);
  section.querySelectorAll('[data-sum]').forEach(b=>b.disabled = !sale.remaining || Number(b.dataset.sum)*100 > sale.remaining);
  stockEl('stockSaleParts').innerHTML = sale.parts.map((p,i)=>`<div>${p.method==='cash'?'Наличными':'Картой'} · ${stockMoney(p.amount/100)}
    <button type="button" data-remove="${i}">Убрать</button></div>`).join('');
  const save = stockEl('stockSaleSave');
  save.disabled = sale.remaining !== 0;
  save.textContent = sale.remaining ? 'Осталось ' + stockMoney(sale.remaining/100) : 'Оплатить ' + stockMoney(sale.total/100);
}
function stockSaleBack() {
  _stockSale.checkout = null;
  stockEl('stockSaleCheckout').hidden = true;
  stockEl('stockSaleCheckout').replaceChildren();
  stockEl('stockSaleEditor').hidden = false;
  stockEl('stockSaleCash').value = stockEl('stockSaleCard').value = 0;
  stockEl('stockSaleSaveUnpaid').hidden = !!_stockSale.passOnly;
  stockEl('stockSaleSave').textContent = 'Сохранить и оплатить';
  stockEl('stockSaleSave').disabled = false;
  stockEl('stockSaleSave').focus();
}
function stockSalePrintDetails() {
  const area = document.createElement('section');
  area.id = 'stockSalePrint';
  area.innerHTML = '<h2>Детали продажи</h2><p>Предварительный расчёт · не является чеком</p>' + stockEl('stockSaleBill').innerHTML;
  document.body.appendChild(area);
  document.body.classList.add('stock-sale-printing');
  try { window.print(); } finally {
    document.body.classList.remove('stock-sale-printing');
    area.remove();
  }
}
async function stockSaleSelectClient(index) {
  const client = _stockSale.clientResults[index];
  if (!client) return;
  clearTimeout(_stockSale.clientSearchTimer);
  ++_stockSale.clientSearchRequest;
  _stockSale.clientId = Number(client.id);
  _stockSale.client = { id: client.id, displayName: client.name || '', phone: client.phone || '', email: client.email || '' };
  stockSaleUpdateClientFields();
  if (_stockSale.certificate) {
    _stockSale.client.displayName += ' · №' + client.id;
    stockSaleUpdateClientFields();
  } else await stockSaleLoadClient(_stockSale.clientId);
}
function stockGiftChanged() {
  const gift = !!stockEl('stockSaleGift')?.checked;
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
  const gift = !!stockEl('stockSaleGift')?.checked;
  if (!(Number(_stockSale.clientId) > 0)) throw new Error('Выберите клиента.');
  const masterStaffYcId = Number(stockEl('stockSaleStaff').value) || null;
  const abonements = lines.filter((line) => line.typeId).map(({ typeId, qty, costPerUnit, codes }) => ({ typeId, qty, expectedPrice: costPerUnit, ...(codes ? {codes} : {}) }));
  if (_stockSale.passOnly && (!abonements.length || lines.some(line => !line.typeId) || gift)) throw new Error('Добавьте абонемент.');
  const phone = String(_stockSale.client?.phone || '').trim();
  if (abonements.length) {
    if (!phone && !_stockSale.passOnly) throw new Error('Выберите клиента, у которого указан телефон.');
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
  const storageId = Number(stockEl('stockSaleStorage')?.value);
  return {
    storageId: abonements.length ? storageId || null : storageId,
    clientId: _stockSale.clientId,
    recordId: _stockSale.recordId,
    masterStaffYcId,
    docDate: stockSaleDateValue() + ':00+03:00',
    comment: stockEl('stockSaleComment').value,
    lines: lines.filter((line) => !line.typeId),
    payments: mode === 'unpaid' ? [] : payments,
    gift,
    unpaid: mode === 'unpaid',
    requestId: _stockSale.requestId,
    ...(abonements.length ? { abonements, ...(phone ? { phone } : {}) } : {}),
  };
}
function stockSaleSetButtonsDisabled(disabled) {
  if (stockEl('stockSaleSave')) stockEl('stockSaleSave').disabled = disabled;
  if (stockEl('stockSaleSaveUnpaid')) stockEl('stockSaleSaveUnpaid').disabled = disabled || !!_stockSale.passOnly;
}
async function stockSaveSale(e, explicitMode) {
  e.preventDefault();
  if (_stockSale.readOnly || _stockSale.busy || _stockSale.generating || _stockSale.uncertain) return;
  if (_stockSale.certificate) {
    if (e.submitter !== stockEl('stockSaleSave')) return;
    return _stockSale.certificate.submit(e.target, _stockSale.checkout);
  }
  const mode = explicitMode || (_stockSale.checkout ? 'paid' : e.submitter?.dataset?.saleMode || 'paid');
  if (_stockSale.passOnly && mode === 'unpaid') return;
  if (_stockSale.checkout && e.submitter !== stockEl('stockSaleSave')) return;
  try {
    stockEl('stockSaleError').textContent = '';
    if (!_stockSale.checkout) {
      if (!await stockSalePrepareCodes()) return;
      if (mode === 'paid' && !stockEl('stockSaleGift')?.checked && !explicitMode && (e.submitter || e.target)) {
        stockSaleOpenPayment();
        return;
      }
    } else if (mode !== 'paid' || _stockSale.checkout.remaining !== 0) {
      throw new Error('Распределите всю сумму по способам оплаты.');
    }
  } catch (error) {
    stockEl('stockSaleError').textContent = error.message;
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
    if (_stockSale.fromJournal) {
      if (typeof jrSummaryLoad === 'function') void jrSummaryLoad();
      if (!sale.abonements?.length) notify(message, 'ok');
    } else await stockRefreshAfterWrite();
    stockEl('stockStatus').textContent = message;
    if (!_stockSale.passOnly && typeof jrStockRefresh === 'function') await jrStockRefresh();
  } catch (e) {
    stockEl('stockSaleError').textContent = e.message;
    if (e.status === 409 && _stockSale.checkout && !e.uncertain) stockSaleBack();
    _stockSale.uncertain = !!e.uncertain;
  } finally {
    _stockSale.busy = false;
    stockSaleSetButtonsDisabled(!!_stockSale.uncertain || _stockSale.readOnly);
  }
}
stockEl('stockSaleModal').addEventListener('cancel', (e) => { e.preventDefault(); stockSaleClose(); });
