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
function stockSaleResetCertificates() {
  if (!_stockSale.certTypes?.length && !_stockSale.certMode) return;
  stockEl('stockSalePicker')?.close();
  stockSaleClose(true);
}
function stockSaleClose(force = false) {
  if (!_stockSale.busy || force === true) {
    ++_stockSale.request;
    ++_stockSale.clientSearchRequest;
    clearTimeout(_stockSale.clientSearchTimer);
    _stockSale.edit = null;
    _stockSale.onSold = null;
    _stockSale.certTypes = [];
    _stockSale.certMode = false;
    _stockSale.client = _stockSale.clientId = null;
    _stockSale.clientResults = [];
    _stockSale.checkout = null;
    _stockSale.lines = [];
    stockEl('stockSaleBody').replaceChildren();
    stockEl('stockSaleModal').classList.remove('sale-paid');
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
  return `<div class="stock-sale-client-grid"><label id="stockSaleClientSearchLabel">Клиент<input id="stockSaleClientSearch" type="search" value="${stockEsc(fullName)}" placeholder="${canViewPhone ? 'Поиск по имени или телефону' : 'Поиск по имени'}" autocomplete="off" ${locked} ${searchHandler}></label><div id="stockSaleClientResults" class="stock-sale-client-results" aria-live="polite" hidden></div>${_stockSale.certOnly ? '' : `<label>Фамилия<input id="stockSaleSurname" value="${stockEsc(c.lastName)}" readonly></label><label>Имя<input id="stockSaleName" value="${stockEsc(c.firstName)}" readonly></label><label>Отчество<input id="stockSalePatronymic" value="${stockEsc(c.patronymic)}" readonly></label>${phone}${email}`}</div>`;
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
function stockSaleCanSellCertificates() {
  return ME?.certificateAccess?.viewCertificates === true && ME.certificateAccess.sellCertificate === true;
}
function stockSaleTitle() {
  if (_stockSale.certMode) return 'Продажа сертификата';
  return _stockSale.passMode ? 'Продажа абонемента' : 'Продажа товара';
}
function stockSaleEditorHtml(dateFields, fields) {
  return `<fieldset id="stockSaleEditor">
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
function stockSaleFormHtml(dict, settings) {
  const storage = _stockSale.edit?.withoutWarehouse || (_stockSale.passOnly && !_stockSale.certOnly) ? '' : stockSelect('stockSaleStorage','Склад',dict.storages.filter(s=>s.is_active!==false&&s.for_sale!==false),_stockSale.storageId || settings?.default_sale_storage_id || dict.storages.find(s=>s.for_sale!==false)?.id);
  const goods = _stockSale.passOnly || _stockSale.edit?.kind === 'certificate_sale' ? '' : `<button type="button" ${UIEvents.attrs("click","stock-sale-4",[])}>＋ Добавить товар</button><span aria-hidden="true">/</span><button type="button" ${UIEvents.attrs("click","stock-sale-5",[])}>Выбрать из списка товаров</button>`;
  const gift = _stockSale.passOnly || _stockSale.edit ? '' : `<label class="stock-check"><input id="stockSaleGift" type="checkbox" ${UIEvents.attrs("change","stock-sale-7",[])}>Подарок</label>`;
  return stockSaleEditorHtml(stockSaleDateFields(_stockSale.edit?.docDate || stockLocalTime(), _stockSale.edit ? _stockSale.passOnly || _stockSale.certMode : _stockSale.passOnly && _stockSale.certMode), `<div class="stock-sale-meta">${stockSelect('stockSaleStaff','Сотрудник',dict.staff,_stockSale.staffYcId)}${storage}</div><section class="stock-sale-lines"><div id="stockSaleLines" ${UIEvents.attrs("input","stock-sale-3",[])}></div><div class="stock-sale-add">${goods}${!_stockSale.edit && abonementAllows('sellAbonement') ? `<button id="stockSaleChooseAbonement" type="button" aria-haspopup="dialog">＋ Добавить абонемент</button>` : ''}${!_stockSale.edit && stockSaleCanSellCertificates() ? '<button id="stockSaleChooseCertificate" type="button" aria-haspopup="dialog">＋ Добавить сертификат</button>' : ''}<p id="stockSaleTotal" class="stock-sale-total"></p></div></section>${gift}
    <details class="stock-sale-comment"><summary>Добавить комментарий</summary><label>Комментарий<textarea id="stockSaleComment" maxlength="1000"></textarea></label></details>`);
}
function stockSaleCodeFields(qty, codes = [], certificate) {
  if (!Number.isInteger(qty) || qty < 1 || qty > (certificate ? 50 : STOCK_SALE_ABONEMENT_LIMIT)) return '';
  const limited = certificate?.preprinted;
  const attrs = certificate ? 'data-certificate-code maxlength="32" pattern="[A-Za-z0-9]{6,32}"' : 'data-pass-code maxlength="64"';
  return Array.from({length:qty}, (_, i) => `<label>${limited ? 'Номер из тиража' : 'Генерация кода'}${qty > 1 ? ' №' + (i+1) : ''}
    <span><input ${attrs} placeholder="Код ${certificate ? 'сертификата' : 'абонемента'}" ${limited ? 'required' : ''} autocomplete="off" value="${stockEsc(codes[i] || '')}">
    ${limited ? '' : `<button type="button" data-generate-code aria-label="Сгенерировать код №${i+1}" title="Сгенерировать код">⟳</button>`}</span></label>`).join('');
}
function stockSaleCertificate(id) {
  return _stockSale.certTypes?.find(t => Number(t.id) === Number(id));
}
async function stockSaleFillCodes(fields, target) {
  const request = _stockSale.request;
  const editor = stockEl('stockSaleEditor');
  const exclude = fields.map(field=>field.value.trim()).filter(code=>/^\d{6}$/.test(code));
  _stockSale.generating = true;
  editor.inert = true;
  stockSaleSetButtonsDisabled(true);
  try {
    if (target[0].hasAttribute('data-certificate-code')) {
      for (const field of target) {
        const {code} = await api('POST','/api/certificates/suggest');
        if (request !== _stockSale.request) return false;
        if (typeof code !== 'string' || !/^[A-Z0-9]{6,32}$/.test(code)) throw new Error('Не удалось получить код сертификата.');
        field.value = code;
      }
      return true;
    }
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
  lines.addEventListener('toggle', event => {
    const details = event.target;
    if (!details.open || !details.matches('[data-certificate-preview]')) return;
    const row = details.closest('[data-certificate-type]');
    const type = stockSaleCertificate(row.dataset.certificateType);
    const value = type.minNominal != null ? Number(row.querySelector('[data-field=costPerUnit]').value) : type.nominal;
    details.querySelector('div').innerHTML = certificatesPage.preview(type, value, row.querySelector('[data-certificate-code]').value);
  }, true);
  lines.addEventListener('click', async event => {
    const button = event.target.closest('[data-generate-code]');
    if (!button || _stockSale.busy || _stockSale.generating || _stockSale.uncertain) return;
    const field = button.previousElementSibling;
    const preview = button.closest('[data-certificate-type]')?.querySelector('[data-certificate-preview]');
    if (preview) preview.open = false;
    stockEl('stockSaleError').textContent = '';
    try {
      if (await stockSaleFillCodes([...lines.querySelectorAll('[data-pass-code]')], [field])) field.select();
    } catch (error) {
      if (button.isConnected) stockEl('stockSaleError').textContent = error.message;
    }
  });
  lines.addEventListener('input', event => {
    const qty = event.target;
    const preview = qty.closest('[data-certificate-type]')?.querySelector('[data-certificate-preview]');
    if (preview) preview.open = false;
    if (qty.dataset.field !== 'qty') return;
    const row = qty.closest('[data-abonement-type],[data-certificate-type]');
    const box = row?.querySelector('.stock-pass-codes');
    if (!box || !qty.value || !qty.validity.valid) return;
    const values = [...box.querySelectorAll('input')].map(input => input.value);
    box.innerHTML = stockSaleCodeFields(Number(qty.value), values, stockSaleCertificate(row.dataset.certificateType));
  });
}
async function stockSalePrepareCodes() {
  const certs = [...stockEl('stockSaleLines').querySelectorAll('[data-certificate-code]')];
  if (certs.length > 50) throw new Error('За раз можно продать до 50 сертификатов.');
  const generate = certs.filter(field => !field.required && !field.value.trim());
  if (generate.length && !await stockSaleFillCodes(certs, generate)) return false;
  const used = new Set();
  for (const field of certs) {
    field.value = field.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6,32}$/.test(field.value) || used.has(field.value)) {
      field.focus();
      throw new Error(used.has(field.value) ? 'Коды сертификатов должны различаться.' : 'Укажите код из 6–32 латинских букв и цифр.');
    }
    used.add(field.value);
  }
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
function stockSaleCodeLineHtml(line, index, amount) {
  const cert = stockSaleCertificate(line.certificateId);
  const preview = cert && typeof certificatesPage !== 'undefined'
    ? '<details class="stock-sale-comment" data-certificate-preview><summary>Предпросмотр</summary><div></div></details>' : '';
  const title = cert ? 'Сертификат' : 'Абонемент';
  const price = cert?.minNominal != null ? `min="${Number(cert.minNominal)}" max="${Number(cert.maxNominal)}" step="1" required` : 'readonly';
  return `<div class="stock-sale-line stock-sale-abonement-line" data-stock-line="${index}" ${cert ? 'data-certificate-type="'+Number(cert.id)+'"' : 'data-abonement-type="'+Number(line.typeId)+'"'}>
    <span>${index + 1}</span>
    <div class="stock-sale-abonement-title"><strong>${stockEsc(line.title)}</strong><small>${title}</small>
      <div class="stock-pass-codes">${stockSaleCodeFields(line.qty,line.codes,cert)}</div>${preview}</div>
    <label><input data-field="costPerUnit" aria-label="Цена, ₽" type="number" value="${Number(line.costPerUnit)}" ${price}></label>
    <label><input data-field="qty" aria-label="Количество" type="number" min="1" max="${cert ? 50 : STOCK_SALE_ABONEMENT_LIMIT}" step="1" value="${line.qty}" required></label>
    <span class="stock-sale-abonement-discount" aria-hidden="true">—</span>
    <span data-stock-line-total>${stockMoney(amount)}</span>
    <button type="button" aria-label="Удалить ${title.toLowerCase()}" ${stockRemoveLineAttrs('stockSale',index)}>Удалить</button>
  </div>`;
}
async function stockSaleViewOperation(id) {
  if (_stockSale.busy || stockEl('stockSaleModal').open) return;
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
    const { lines, editor } = await api('GET', '/api/finance/operations/' + encodeURIComponent(id) + '?sale=1&editor=1');
    if (!modal.open || request !== _stockSale.request) return;
    if (editor) {
      stockSaleClose();
      const kind = editor.kind === 'certificate_sale' ? 'certificate' : editor.kind === 'abonement_sale' ? 'abonement' : 'goods';
      return stockSaleOpen({...editor,kind,edit:editor,onSold:finFetch});
    }
    if (!lines?.length) {
      stockSaleClose();
      return finOperationOpen(id);
    }
    body.innerHTML = `<header class="stock-sale-head"><h3>Продажа товара</h3></header>
      <p>Продажа доступна только для просмотра.</p>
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
  const certMode = opts.kind === 'certificate';
  const passMode = opts.kind === 'abonement';
  const passOnly = ME?.role === 'admin_cashier';
  if (_stockSale.busy || stockEl('stockSaleModal').open || (passMode && !abonementAllows('sellAbonement')) ||
      (certMode && !stockSaleCanSellCertificates()) || (passOnly ? !passMode && !certMode : !['owner', 'admin'].includes(ME?.role))) return;
  const request = ++_stockSale.request;
  try {
    let dict, data, settings, payMethods;
    const certOnly = passOnly && certMode && (!!opts.edit || !abonementAllows('sellAbonement'));
    if (certOnly) {
      dict = await api('GET','/api/certificates/sale-options');
    } else if (passOnly) {
      dict = await stockApi('/sales/abonement-options');
      payMethods = dict.paymentMethods;
    } else {
      [dict, data, settings, payMethods] = await Promise.all([
        stockEnsureDictionaries(),stockApi('/goods?active=1'),stockApi('/settings'),stockApi('/sales/payment-methods'),
      ]);
    }
    if (request !== _stockSale.request) return;
    const goods = (data?.goods || []).filter(g => g.loyalty_abonement_type_id == null && g.loyalty_certificate_type_id == null);
    const [passes, certificates] = await Promise.allSettled([
      !opts.edit && abonementAllows('sellAbonement') ? api('GET','/api/abonements/catalog') : {},
      !opts.edit && stockSaleCanSellCertificates() ? api('GET','/api/certificates/types') : {},
    ]);
    if (request !== _stockSale.request) return;
    const catalog = passes.value || {};
    const certTypes = (certificates.value?.types || []).filter(t => !t.archived);
    const catalogError = [passes.status === 'rejected' && 'абонементы', certificates.status === 'rejected' && 'сертификаты'].filter(Boolean).join(', ');
    Object.assign(_stockSale, { edit:opts.edit, passMode, passOnly, canViewPhone: dict.canViewPhone === true, payMethods, uncertain: false, goods, catalog, certTypes, certOnly, certMode, catalogError, storageId: opts.storageId, onSold: opts.onSold, lines: [], clientId: opts.clientId || null, client: null, clientQuery: opts.phone || '', recordId: opts.recordId || null, staffYcId: opts.staffYcId || null, requestId: stockSaleUuid(), clientResults: [], clientSearchRequest: (_stockSale.clientSearchRequest || 0) + 1 });
    _stockSale.readOnly = false;
    _stockSale.generating = false;
    _stockSale.checkout = null;
    _stockSale.fromJournal = !!opts.fromJournal;
    if (opts.edit?.staffYcId && !dict.staff.some(r => Number(r.id) === Number(opts.edit.staffYcId))) {
      dict = {...dict,staff:[...dict.staff,{id:opts.edit.staffYcId,title:'Прежний сотрудник №' + opts.edit.staffYcId}]};
    }
    stockSaleShowEditor(stockSaleFormHtml(dict, settings));
    stockSaleBindCodes();
    if (catalogError) stockEl('stockSaleError').textContent = 'Не удалось загрузить: ' + catalogError + '. Откройте продажу ещё раз.';
    stockEl('stockSaleChooseCertificate')?.addEventListener('click', () => stockSaleShowGoods(false, true));
    stockEl('stockSaleChooseAbonement')?.addEventListener('click', () => stockSaleShowGoods(true));
    stockGiftChanged();
    if (opts.edit) {
      const edit = opts.edit;
      _stockSale.lines = edit.lines;
      stockRenderLines('stockSale');
      stockEl('stockSaleComment').value = edit.comment;
      stockEl('stockSaleComment').closest('details').open = !!edit.comment;
      if (stockEl('stockSaleStorage')) stockEl('stockSaleStorage').value = edit.storageId || '';
      const previous = edit.payments.map(p => (p.method === 'cash' ? 'Наличные' : 'Карта') + ' · ' + stockMoney(p.amount)).join(' + ');
      const fixed = edit.fixed.map(l => '<p><strong>' + stockEsc(l.title) + '</strong> × 1 · ' + stockMoney(l.costPerUnit) + ' · Выдано</p>').join('');
      stockEl('stockSaleLines').insertAdjacentHTML('beforebegin',
        '<p>Было оплачено: ' + previous + '. При сохранении прежняя оплата будет заменена.</p>' + fixed);
      if (edit.fixed.length) {
        stockEl('stockSaleClientSearch').readOnly = true;
        stockEl('stockSaleSaveUnpaid').disabled = true;
      }
    } else if (certMode) {
      stockRenderLines('stockSale');
      void stockSaleShowGoods(false, true);
    } else if (_stockSale.passMode) {
      stockRenderLines('stockSale');
      void stockSaleShowGoods(true);
    } else stockAddLine('stockSale');
    if (certOnly && opts.edit) {
      stockEl('stockSaleClientSearch').value = opts.clientId ? 'Клиент №' + opts.clientId : 'Без клиента';
    } else if (certOnly && opts.client) {
      _stockSale.client = {displayName: opts.client.name || 'Клиент №' + opts.client.id};
      stockSaleUpdateClientFields();
    } else if (_stockSale.clientId) await stockSaleLoadClient(_stockSale.clientId, request);
    else if (_stockSale.clientQuery) stockSaleSearchClients(_stockSale.clientQuery);
  } catch (e) {
    if (opts.edit) notify(e.message,'error');
    else stockEl('stockStatus').textContent = e.message;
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
  stockEl('stockSaleClientSearchLabel').hidden = !_stockSale.certOnly && !!_stockSale.clientId;
  if (_stockSale.certOnly) stockEl('stockSaleClientSearch').readOnly = !!_stockSale.clientId;
  stockEl('stockSaleChangeClient').hidden = !_stockSale.clientId || !!_stockSale.recordId || !!_stockSale.edit?.fixed.length;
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
      if (_stockSale.certOnly) data = await api('POST','/api/certificates/clients',{query});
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
      el.innerHTML = _stockSale.clientResults.length ? _stockSale.clientResults.map((c, i) => `<button type="button" data-stock-sale-client="${i}"><strong>${stockEsc(c.name || 'Без имени')}</strong><small>${_stockSale.certOnly ? '№ ' + stockEsc(c.id) : stockEsc(c.phone || '')}</small></button>`).join('') : '<p>Клиенты не найдены</p>';
      el.querySelectorAll('[data-stock-sale-client]').forEach((button) => { button.onclick = () => stockSaleSelectClient(Number(button.dataset.stockSaleClient)); });
    } catch (_) {
      if (modalRequest === _stockSale.request && request === _stockSale.clientSearchRequest && stockEl('stockSaleClientResults')) { stockEl('stockSaleClientResults').hidden = false; stockEl('stockSaleClientResults').textContent = 'Не удалось найти клиентов.'; }
    }
  }, 250);
}
function stockSaleItems(goods, catalog, certTypes = []) {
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
  for (const t of certTypes) {
    if (!t.archived) items.push({key:'c'+Number(t.id), certificateId:Number(t.id), title:t.title,
      path:['Сертификаты', t.category || 'Подарочные'], price:Number(t.minNominal ?? t.price)});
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
    const existing = lines.find(l => item.certificateId ? l.certificateId === item.certificateId : item.typeId ? l.typeId === item.typeId : l.goodRowId === item.goodRowId);
    if (existing) { existing.qty += 1; continue; }
    const index = lines.findIndex(l => !l.typeId && !l.certificateId && !l.goodRowId);
    const line = item.certificateId ? {certificateId:item.certificateId,title:item.title} : item.typeId ? {typeId:item.typeId, title:item.title} : {goodRowId:item.goodRowId, unitType:1};
    lines[index < 0 ? lines.length : index] = {...line, qty:1, costPerUnit:item.price, discount:0};
  }
  return lines;
}
async function stockSaleShowGoods(passesOnly = false, certificatesOnly = false) {
  if (_stockSale.busy || _stockSale.readOnly || stockEl('stockSalePicker')?.open ||
      (certificatesOnly ? !stockSaleCanSellCertificates() : passesOnly ? !abonementAllows('sellAbonement') : _stockSale.passOnly)) return;
  const request = _stockSale.request;
  const dialog = document.createElement('dialog');
  dialog.id = 'stockSalePicker';
  dialog.setAttribute('aria-labelledby','stockSalePickerTitle');
  dialog.innerHTML = `<header><h3 id="stockSalePickerTitle">${certificatesOnly ? 'Выбрать сертификаты' : passesOnly ? 'Выбрать абонементы' : 'Выбрать товары'}</h3>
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
  const items = stockSaleItems(passesOnly || certificatesOnly ? [] : _stockSale.goods,
    certificatesOnly ? {} : _stockSale.catalog, passesOnly ? [] : _stockSale.certTypes);
  if (_stockSale.catalogError) status.textContent = 'Не удалось загрузить: ' + _stockSale.catalogError;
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
  render();
}
function stockSaleOpenPayment() {
  stockSaleDraft('preview');
  const lines = stockReadLines('stockSale');
  if ((!lines.length && !_stockSale.edit?.fixed.length) || lines.some(l => (!l.typeId && !l.certificateId && !l.goodRowId) || !(l.qty > 0) || !(l.costPerUnit >= 0) || l.discount < 0 || l.discount > 100))
    throw new Error('Проверьте состав продажи.');
  if (lines.some(l => l.goodRowId) && !Number(stockEl('stockSaleStorage')?.value)) throw new Error('Выберите склад.');
  const total = stockLinesTotal(lines) + stockLinesTotal(_stockSale.edit?.fixed || []);
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error('Проверьте итог продажи.');
  const items = lines.map(l => ({
    title:l.title || _stockSale.goods.find(g => Number(g.id) === l.goodRowId)?.title || 'Товар',
    qty:l.qty, certificateId:l.certificateId, codes:l.certificateId ? undefined : l.codes, amount:stockLinesTotal([l]),
  }));
  for (const l of _stockSale.edit?.fixed || []) items.push({...l,amount:stockLinesTotal([l])});
  stockSaleCheckout(items, total);
}
function stockSaleCheckout(items, total) {
  _stockSale.checkout = {items,total,remaining:total,split:false,parts:[]};
  const singleMethod = items.some(item => item.certificateId);
  stockEl('stockSaleCheckout').inert = false;
  stockEl('stockSaleActions').style.display = 'none';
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
    <div class="sale-pay-tabs"><button type="button" data-tab="quick">Быстрая оплата</button><button type="button" data-tab="split" ${singleMethod ? 'hidden' : ''}>Раздельная оплата</button></div>
    <h4 id="stockSaleHeading">В кассу</h4>
    <div id="stockSaleSplit" hidden><input type="number" step="0.01" min="0.01" inputmode="decimal" aria-label="Сумма оплаты, ₽" placeholder="Введите сумму для оплаты в кассу, ₽">
      <div>${[50,100,200,500,1000,2000,5000,0].map(n=>`<button type="button" data-sum="${n}">${n ? n.toLocaleString('ru')+' ₽' : 'Вся сумма'}</button>`).join('')}</div></div>
    <div class="sale-tenders">${methods.map(([key,title,icon])=>`<button type="button" data-method="${key}">
      <span aria-hidden="true">${icon}</span><span>${title}<small>${stockEsc(_stockSale.payMethods?.titles?.[key] || (_stockSale.payMethods?.[key] === false ? 'Недоступно' : ''))}</small></span></button>`).join('')}</div>
    <div id="stockSaleParts"></div><small>Выбор способа оплаты на всю оставшуюся сумму сразу завершит продажу.</small>`;
  section.onclick = event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || _stockSale.busy || _stockSale.uncertain || _stockSale.readOnly) return;
    const sale = _stockSale.checkout;
    if (!sale || section.isConnected === false) return;
    const input = section.querySelector('#stockSaleSplit input');
    const data = button.dataset;
    stockEl('stockSaleError').textContent = '';
    if (singleMethod && data.tab === 'split') return;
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
    if (data.method && sale.remaining === 0) return stockSubmitSale('paid');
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
  stockEl('stockSaleSave').disabled = true;
  if (!sale.remaining) stockEl('stockSaleHeading').textContent = 'Сохраняем оплату…';
}
function stockSaleBack() {
  _stockSale.checkout = null;
  stockEl('stockSaleCheckout').inert = false;
  stockEl('stockSaleCheckout').hidden = true;
  stockEl('stockSaleCheckout').replaceChildren();
  stockEl('stockSaleEditor').hidden = false;
  stockEl('stockSaleCash').value = stockEl('stockSaleCard').value = 0;
  stockEl('stockSaleActions').style.display = '';
  stockEl('stockSaleSaveUnpaid').hidden = !!_stockSale.passOnly || !!_stockSale.edit?.fixed.length || !!stockEl('stockSaleLines').querySelector('[data-certificate-type]');
  stockEl('stockSaleSave').textContent = 'Сохранить и оплатить';
  stockEl('stockSaleSave').disabled = false;
  stockEl('stockSaleSave').focus();
}
function stockSalePrintDetails() {
  const area = document.createElement('section');
  area.id = 'stockSalePrint';
  const status = _stockSale.readOnly ? 'Всё оплачено' : 'Предварительный расчёт';
  area.innerHTML = '<h2>Детали продажи</h2><p>' + status + ' · не является чеком</p>' + stockEl('stockSaleBill').innerHTML;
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
  if (_stockSale.certOnly) {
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
    _stockSale.lines = stockReadLines('stockSale').map((l) => l.typeId || l.certificateId ? l : { ...l, discount: 100 });
    stockRenderLines('stockSale');
  }
}
function stockSaleDraft(mode = 'paid') {
  const lines = stockReadLines('stockSale');
  const gift = !!stockEl('stockSaleGift')?.checked;
  const certLines = lines.filter(l => l.certificateId);
  const certificates = certLines.flatMap(l => {
    const type = stockSaleCertificate(l.certificateId);
    if (!type || l.qty !== l.codes.length || !l.qty || l.codes.some(code=>!/^[A-Z0-9]{6,32}$/.test(code)))
      throw new Error('Проверьте количество и коды сертификатов.');
    return l.codes.map(code => ({typeId:l.certificateId, code, expectedPrice:l.costPerUnit,
      ...(type.minNominal != null ? {nominal:l.costPerUnit} : {})}));
  });
  if (certificates.length && (gift || mode === 'unpaid')) throw new Error('Сертификаты выпускаются только после оплаты.');
  if (_stockSale.edit?.kind !== 'certificate_sale' && !(Number(_stockSale.clientId) > 0) && (!certificates.length || certLines.length !== lines.length || stockEl('stockSaleClientSearch')?.value?.trim()))
    throw new Error('Выберите клиента.');
  const masterStaffYcId = Number(stockEl('stockSaleStaff').value) || null;
  const abonements = lines.filter((line) => line.typeId).map(({ typeId, qty, costPerUnit, codes }) => ({ typeId, qty, expectedPrice: costPerUnit, ...(codes ? {codes} : {}) }));
  if (_stockSale.passOnly && !_stockSale.edit && ((!abonements.length && !certificates.length) || lines.some(line => !line.typeId && !line.certificateId) || gift))
    throw new Error('Проверьте состав продажи.');
  const phone = String(_stockSale.client?.phone || '').trim();
  if (abonements.length) {
    if (!phone && !_stockSale.passOnly) throw new Error('Выберите клиента, у которого указан телефон.');
    if (!masterStaffYcId) throw new Error('Выберите сотрудника.');
    if (abonements.some(({ qty }) => !Number.isInteger(qty) || qty < 1)
      || abonements.reduce((sum, { qty }) => sum + qty, 0) > STOCK_SALE_ABONEMENT_LIMIT) {
      throw new Error(`Количество абонементов должно быть целым числом. До ${STOCK_SALE_ABONEMENT_LIMIT} на одну продажу.`);
    }
  }
  const total = stockLinesTotal(lines) + stockLinesTotal(_stockSale.edit?.fixed || []);
  const payments = [['cash', 'stockSaleCash'], ['card', 'stockSaleCard']].map(([method, id]) => ({ method, amount: Number(stockEl(id).value) })).filter((p) => p.amount !== 0);
  if (mode === 'paid') stockCheckPayments(payments, total, gift);
  if (mode === 'unpaid' && gift) throw new Error('Подарок нельзя сохранить с долгом.');
  if (gift && total !== 0) throw new Error(abonements.length ? 'Подарок возможен только при нулевой сумме продажи.' : 'Для подарка укажите скидку 100% во всех строках.');
  const storageId = Number(stockEl('stockSaleStorage')?.value);
  return {
    storageId: _stockSale.edit || abonements.length || certificates.length ? storageId || null : storageId,
    clientId: _stockSale.clientId,
    recordId: _stockSale.recordId,
    masterStaffYcId,
    docDate: stockSaleDateValue() + ':00+03:00',
    comment: stockEl('stockSaleComment').value,
    lines: lines.filter(line => !line.typeId && !line.certificateId),
    ...(certificates.length ? { certificates } : {}),
    payments: mode === 'unpaid' ? [] : payments,
    gift,
    unpaid: mode === 'unpaid',
    requestId: _stockSale.requestId,
    ...(_stockSale.edit ? {version:_stockSale.edit.version} : {}),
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
  if (_stockSale.checkout) return;
  const mode = explicitMode || e.submitter?.dataset?.saleMode || 'paid';
  if (_stockSale.passOnly && mode === 'unpaid') return;
  const request = _stockSale.request;
  try {
    stockEl('stockSaleError').textContent = '';
    if (!await stockSalePrepareCodes() || request !== _stockSale.request || _stockSale.busy || _stockSale.checkout) return;
    if (mode === 'unpaid' && _stockSale.edit && !confirm('Отменить прежнюю оплату и сохранить продажу с долгом?')) return;
    if (mode === 'paid' && !stockEl('stockSaleGift')?.checked && !explicitMode && (e.submitter || e.target)) {
      stockSaleOpenPayment();
      return;
    }
  } catch (error) {
    stockEl('stockSaleError').textContent = error.message;
    return;
  }
  return stockSubmitSale(mode);
}

function stockSalePaid(sale) {
  const checkout = _stockSale.checkout;
  const modal = stockEl('stockSaleModal');
  const body = stockEl('stockSaleBody');
  _stockSale.readOnly = true;
  modal.classList.add('sale-paid');
  stockEl('stockSaleActions').style.display = 'none';
  const certs = (sale.certificates || []).map((c,i) =>
    `<li><button type="button" class="stock-link" data-issued="${i}">${stockEsc(c.title)} · Открыть</button><strong>Код ${stockEsc(c.code)}</strong></li>`).join('');
  body.innerHTML = `<section class="sale-success" role="status">
    <h3 tabindex="-1"><span aria-hidden="true">✓</span> Всё оплачено</h3>
    <p>${sale.id ? 'Продажа №' + stockEsc(sale.id) + ' · ' : ''}${stockMoney(checkout.total / 100)}</p>
    <div id="stockSaleBill">${stockSaleBill(checkout.items, checkout.parts)}</div>
    ${stockSaleAbonementNumbersHtml(sale.abonements, sale.status)}
    ${certs ? '<div class="stock-sale-abonement-numbers"><h4>Сертификаты</h4><ul>' + certs + '</ul></div>' : ''}
    <div class="sale-success-actions"><button type="button" data-print>Распечатать детали</button>
    <button type="button" data-done>Готово</button></div></section>`;
  body.scrollTop = 0;
  body.querySelector('h3')?.focus();
  body.querySelector('[data-print]')?.addEventListener('click', stockSalePrintDetails);
  body.querySelector('[data-done]')?.addEventListener('click', stockSaleClose);
  body.querySelectorAll('[data-issued]').forEach(button => button.onclick = () => {
    if (_stockSale.busy) return;
    stockSaleClose();
    void certificatesPage.openSold(sale.certificates[Number(button.dataset.issued)]);
  });
}

async function stockSubmitSale(mode, retryBody) {
  if (_stockSale.busy || _stockSale.readOnly || (_stockSale.uncertain && !retryBody)) return;
  const request = _stockSale.request;
  let payload = retryBody;
  _stockSale.busy = true;
  stockSaleSetButtonsDisabled(true);
  try {
    if (_stockSale.checkout) stockEl('stockSaleCheckout').inert = true;
    payload ||= stockSaleDraft(mode);
    const { document: sale } = _stockSale.edit
      ? await api('PATCH', '/api/finance/operations/' + _stockSale.edit.id + '/sale', payload)
      : await stockApi('/sales', payload);
    if (request !== _stockSale.request) return;
    _stockSale.uncertain = false;
    stockEl('stockSaleError').textContent = '';
    const message = (sale.id ? `Продажа №${sale.id} сохранена.` : 'Продажа сохранена.') + (sale.outstandingAmount > 0 ? ` Долг: ${stockMoney(sale.outstandingAmount)}.` : '');
    if (_stockSale.checkout && sale.paymentStatus === 'paid' && Number(sale.outstandingAmount) === 0) {
      stockSalePaid(sale);
    } else if (_stockSale.checkout) {
      _stockSale.readOnly = true;
      stockEl('stockSaleBody').textContent = 'Полная оплата не подтверждена. Проверьте продажу в журнале операций.';
    } else if (sale.abonements?.length) {
      _stockSale.readOnly = true;
      stockEl('stockSaleActions').style.display = 'none';
      stockEl('stockSaleError').textContent = '';
      const body = stockEl('stockSaleBody');
      body.innerHTML = `<header class="stock-sale-head"><h3 tabindex="-1">${stockEsc(message)}</h3></header>${stockSaleAbonementNumbersHtml(sale.abonements, sale.status)}`;
      body.querySelector('h3')?.focus();
    } else {
      stockEl('stockSaleModal').close();
    }
    if (_stockSale.onSold) {
      if (_stockSale.edit && !_stockSale.checkout) notify(message, 'ok');
      await _stockSale.onSold();
    } else if (_stockSale.fromJournal) {
      if (typeof jrSummaryLoad === 'function') void jrSummaryLoad();
      if (!_stockSale.checkout && !sale.abonements?.length) notify(message, 'ok');
    } else await stockRefreshAfterWrite();
    if (!_stockSale.edit) stockEl('stockStatus').textContent = message;
    if (!_stockSale.passOnly && typeof jrStockRefresh === 'function') await jrStockRefresh();
  } catch (e) {
    if (request !== _stockSale.request) return;
    if (_stockSale.readOnly) {
      stockEl('stockSaleError').textContent = 'Продажа сохранена. Не удалось обновить список операций.';
      return;
    }
    if (_stockSale.edit && (!e.status || e.status >= 500)) {
      e.uncertain = true;
      e.message = 'Результат сохранения неизвестен. Обновите список и проверьте продажу.';
    }
    stockEl('stockSaleError').textContent = e.message;
    _stockSale.uncertain = !!e.uncertain;
    if (_stockSale.checkout && !e.uncertain) stockSaleBack();
    if (_stockSale.checkout && e.uncertain && !_stockSale.edit) {
      const section = stockEl('stockSaleCheckout');
      section.inert = false;
      section.innerHTML = '<h3>Ожидаем подтверждения оплаты</h3><button type="button" data-retry>Повторить тот же запрос</button>';
      section.onclick = null;
      section.querySelector('[data-retry]').onclick = () => stockSubmitSale(mode, payload);
    }
  } finally {
    _stockSale.busy = false;
    stockSaleSetButtonsDisabled(!!_stockSale.uncertain || _stockSale.readOnly);
  }
}
stockEl('stockSaleModal').addEventListener('cancel', (e) => { e.preventDefault(); stockSaleClose(); });
