// Receipt-only editor. Other document forms retain their existing line model.
const STOCK_RECEIPT = { id: null, updatedAt: null, lines: [], goods: [], supplierId: null, request: 0 };
function stockReceiptAmount(line) {
  return Math.round(Number(line.qty) * Number(line.costPerUnit) * (1 - Number(line.discount || 0) / 100) * 100) / 100;
}
function stockReceiptPrice(amount, qty, discount) {
  return Number(qty) > 0 && Number(discount) < 100
    ? Number(amount) / (Number(qty) * (1 - Number(discount || 0) / 100)) : null;
}
function stockReceiptDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: p.hour, minute: p.minute };
}
function stockReceiptRows(lines) {
  return [...lines.filter(line => Number(line.goodRowId) > 0), { goodRowId: null, qty: 1, unitType: 1, costPerUnit: 0, discount: 0 }];
}
function stockReceiptBody(header, lines) {
  return { kind: 'receipt', storageId: Number(header.storageId), supplierId: Number(header.supplierId) || null,
    docDate: `${header.date}T${String(header.hour).padStart(2, '0')}:${String(header.minute).padStart(2, '0')}:00+03:00`,
    isPaid: !!header.isPaid, comment: header.comment || '', ...(header.updatedAt ? { updatedAt: header.updatedAt } : {}),
    lines: lines.filter(line => Number(line.goodRowId) > 0).map(line => ({ goodRowId: Number(line.goodRowId), qty: Number(line.qty), unitType: Number(line.unitType), costPerUnit: Number(line.costPerUnit), discount: Number(line.discount || 0) })) };
}
function stockReceiptEditable(d) { return d.kind === 'receipt' && d.origin === 'loyalpro' && d.status === 'posted'; }
function stockReceiptEditHtml(d) {
  const active = d.payments?.find(p => p.status === 'confirmed');
  return stockReceiptEditable(d) ? `<button type="button" data-stock-receipt-edit="${Number(d.id)}">Редактировать</button>${active ? `<button type="button" data-stock-receipt-cancel="${Number(d.id)}" data-payment="${Number(active.id)}">Отменить оплату</button>` : ''}` : '';
}
function stockReceiptTimeOptions(count, selected, suffix) {
  return Array.from({ length: count }, (_, n) => `<option value="${n}" ${n === Number(selected) ? 'selected' : ''}>${String(n).padStart(2, '0')} ${suffix}</option>`).join('');
}
async function stockReceiptOpen(id) {
  if (_stockDoc.busy) return;
  const request = ++_stockDoc.request;
  try {
    const [dict, data, d] = await Promise.all([stockEnsureDictionaries(), stockApi('/goods?active=1'), id ? stockApi('/documents/' + Number(id)) : null]);
    if (request !== _stockDoc.request) return;
    if (d && !stockReceiptEditable(d)) throw new Error('Можно изменить только проведённый приход LoyalPro.');
    Object.assign(STOCK_RECEIPT, { id: d?.id || null, paymentKey: stockPaymentUuid(), updatedAt: d?.updated_at || null, supplierId: d?.supplier_id || null, goods: data.goods || [], request, selected: new Set(), supplierUncertain: false,
      lines: (d?.lines || []).map(l => ({ goodRowId: Number(l.good_row_id), title: l.title || l.good_title, unit: l.unit, service_unit: l.service_unit, qty: Number(l.qty), unitType: Number(l.unit_type), costPerUnit: Number(l.cost_per_unit), discount: Number(l.discount || 0) })) });
    Object.assign(_stockDoc, { kind: 'receipt', uncertain: false });
    const dt = stockReceiptDate(d?.doc_date || new Date());
    const modal = stockEl('stockDocModal');
    modal.classList.toggle('stock-receipt-modal', true);
    stockEl('stockDocBody').innerHTML = `<section class="stock-receipt"><h3>${d ? 'Приход товара №' + Number(d.id) : 'Приход товара'}</h3>
      <div class="stock-receipt-field stock-receipt-date"><label for="stockReceiptDate">Дата и время</label><div><input id="stockReceiptDate" type="date" required value="${dt.date}"><select id="stockReceiptHour" aria-label="Час">${stockReceiptTimeOptions(24, dt.hour, 'ч')}</select><select id="stockReceiptMinute" aria-label="Минута">${stockReceiptTimeOptions(60, dt.minute, 'мин')}</select></div></div>
      <div class="stock-receipt-field"><label for="stockReceiptType">Тип</label><select id="stockReceiptType" ${d ? 'disabled' : ''}><option>Приход товара</option></select></div>
      <div class="stock-receipt-field"><label for="stockReceiptSupplier">Контрагент</label><div><input id="stockReceiptSupplier" autocomplete="off" maxlength="200" placeholder="Введите и выберите контрагента" value="${stockEsc(d?.supplier_title || '')}"><div id="stockReceiptSuppliers" class="stock-receipt-suggestions"></div></div></div>
      <div class="stock-receipt-field"><label for="stockReceiptStorage">Склад</label><select id="stockReceiptStorage" required>${stockOptions(dict.storages.filter(s => s.is_active !== false), d?.storage_id)}</select></div>
      <div class="stock-receipt-table"><div class="stock-receipt-line stock-receipt-head"><span>№</span><span>Товар</span><span>Цена поставки, ₽</span><span>Количество</span><span>Скидка, %</span><span>Сумма, ₽</span><span></span></div><div id="stockReceiptLines"></div></div>
      <div class="stock-receipt-actions"><button type="button" class="stock-receipt-primary" data-stock-receipt-action="add">+ Добавить товар</button><button type="button" data-stock-receipt-action="list">Добавить из списка</button><button type="button" data-stock-receipt-action="import">Загрузить из Excel</button><input id="stockReceiptFile" type="file" accept=".xlsx,.csv" hidden></div>
      <div id="stockReceiptImportResult" role="status"></div><p id="stockReceiptTotal" class="stock-receipt-total"></p>
      <div class="stock-receipt-field"><span>Оплата</span><label class="stock-receipt-paid"><input id="stockReceiptPaid" type="checkbox" ${d?.is_paid ? 'checked' : ''}>Оплачено</label></div>
      <div class="stock-receipt-field"><label for="stockReceiptAccount">Касса оплаты</label><select id="stockReceiptAccount" ${d?.is_paid ? '' : 'disabled'}>${stockOptions(dict.accounts || [],d?.payments?.find(p => p.status === 'confirmed')?.account_id,'Касса филиала')}</select></div>
      <div class="stock-receipt-field"><label for="stockReceiptComment">Комментарий</label><textarea id="stockReceiptComment" maxlength="1000">${stockEsc(d?.comment || '')}</textarea></div></section>`;
    stockEl('stockDocSave').hidden = false;
    stockEl('stockDocSave').disabled = false;
    stockEl('stockDocError').textContent = '';
    stockReceiptRenderLines();
    if (!modal.open) modal.showModal();
  } catch (e) { stockEl('stockDocError').textContent = e.message; stockEl('stockStatus').textContent = e.message; }
}
function stockReceiptLineHtml(line, i) {
  const good = STOCK_RECEIPT.goods.find(g => Number(g.id) === Number(line.goodRowId)) || line;
  const empty = !line.goodRowId;
  const disabled = empty ? 'disabled' : '';
  const input = (field, label, value, attrs) => `<label><span>${label}</span><input data-field="${field}" aria-label="${label}" type="number" value="${empty ? '' : value}" ${attrs} ${disabled}></label>`;
  return `<div class="stock-receipt-line" data-receipt-line="${i}" ${empty ? 'data-receipt-empty' : ''}><span class="stock-receipt-number">${i + 1}</span><div class="stock-receipt-good"><input data-field="good" aria-label="Товар" autocomplete="off" placeholder="Введите название или артикул товара" value="${stockEsc(empty ? '' : good.title || line.title || '')}">${empty ? '' : `<button type="button" data-stock-receipt-good="${Number(line.goodRowId)}" aria-label="Открыть карточку товара"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m12 3 9 5v8l-9 5-9-5V8Z M3 8l9 5 9-5 M12 13v8 M7.5 5.5l9 5"/></svg></button>`}<div class="stock-receipt-suggestions" data-receipt-suggestions></div></div>
    ${input('costPerUnit', 'Цена поставки, ₽', line.costPerUnit, 'min="0" step="any" required')}
    <div class="stock-receipt-quantity">${input('qty', 'Количество', line.qty, 'min="0.0001" step="any" required')}<select data-field="unitType" aria-label="Единица" ${disabled}><option value="1" ${line.unitType === 1 ? 'selected' : ''}>${stockEsc(good.unit || 'шт')}</option><option value="2" ${line.unitType === 2 ? 'selected' : ''}>${stockEsc(good.service_unit || good.unit || 'шт')}</option></select></div>
    ${input('discount', 'Скидка, %', line.discount, 'min="0" max="100" step="any"')}${input('amount', 'Сумма, ₽', stockReceiptAmount(line), `min="0" step="0.01" ${stockReceiptPrice(0, line.qty, line.discount) === null ? 'readonly' : ''}`)}<button type="button" class="stock-receipt-remove" aria-label="Удалить товар" data-stock-receipt-remove="${i}" ${disabled}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7"/></svg></button></div>`;
}
function stockReceiptRenderLines() {
  STOCK_RECEIPT.lines = stockReceiptRows(STOCK_RECEIPT.lines).slice(0, -1);
  stockEl('stockReceiptLines').innerHTML = stockReceiptRows(STOCK_RECEIPT.lines).map(stockReceiptLineHtml).join('');
  stockReceiptTotal();
}
function stockReceiptTotal() { stockEl('stockReceiptTotal').textContent = 'Итого: ' + stockMoney(stockLinesTotal(STOCK_RECEIPT.lines) / 100); }
function stockReceiptAddGood(g, lineIndex) {
  const line = { goodRowId: Number(g.id), title: g.title, qty: 1, unitType: 1, costPerUnit: Number(g.actual_cost) || 0, discount: 0 };
  if (lineIndex == null || lineIndex >= STOCK_RECEIPT.lines.length) STOCK_RECEIPT.lines.push(line);
  else STOCK_RECEIPT.lines[lineIndex] = line;
  stockReceiptRenderLines();
}
async function stockReceiptSearch(input) {
  const row = input.closest('[data-receipt-line]');
  const query = input.value;
  const request = STOCK_RECEIPT.request;
  const seq = STOCK_RECEIPT.searchSeq = (STOCK_RECEIPT.searchSeq || 0) + 1;
  try {
    const data = await stockApi('/goods?active=1&search=' + encodeURIComponent(query));
    if (request !== _stockDoc.request || seq !== STOCK_RECEIPT.searchSeq || !input.isConnected || input.value !== query) return;
    const byId = new Map(STOCK_RECEIPT.goods.map(g => [Number(g.id), g]));
    for (const g of data.goods) byId.set(Number(g.id), g);
    STOCK_RECEIPT.goods = [...byId.values()];
    row.querySelector('[data-receipt-suggestions]').innerHTML = data.goods.slice(0, 30).map(g => `<button type="button" data-stock-receipt-pick="${Number(g.id)}">${stockEsc(g.title)}${g.article ? ' · ' + stockEsc(g.article) : ''}</button>`).join('') || '<p>Товары не найдены</p>';
  } catch (e) { stockEl('stockDocError').textContent = e.message; }
}
function stockReceiptSupplierSuggestions() {
  STOCK_RECEIPT.supplierId = null;
  const query = stockEl('stockReceiptSupplier').value.trim();
  const rows = _stock.dictionaries.suppliers.filter(s => s.is_active !== false && s.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  stockEl('stockReceiptSuppliers').innerHTML = rows.slice(0, 20).map(s => `<button type="button" data-stock-receipt-supplier="${Number(s.id)}">${stockEsc(s.title)}</button>`).join('') + (query && !STOCK_RECEIPT.supplierUncertain ? `<button type="button" data-stock-receipt-action="supplier">Создать «${stockEsc(query)}»</button>` : '');
}
async function stockReceiptCreateSupplier() {
  if (_stockDoc.busy || STOCK_RECEIPT.supplierUncertain) return;
  const title = stockEl('stockReceiptSupplier').value.trim();
  if (!title) return;
  _stockDoc.busy = true;
  stockEl('stockDocSave').disabled = true;
  try {
    const supplier = await stockApi('/suppliers', { title });
    _stock.dictionaries.suppliers.push(supplier);
    STOCK_RECEIPT.supplierId = supplier.id;
    stockEl('stockReceiptSupplier').value = supplier.title;
    stockEl('stockReceiptSuppliers').innerHTML = '';
  } catch (e) { STOCK_RECEIPT.supplierUncertain = !!e.uncertain; stockEl('stockDocError').textContent = e.message; }
  finally { _stockDoc.busy = false; stockEl('stockDocSave').disabled = false; }
}
function stockReceiptPickerOpen() {
  let picker = stockEl('stockReceiptPicker');
  if (!picker) {
    picker = document.createElement('dialog'); picker.id = 'stockReceiptPicker'; picker.className = 'stock-modal'; picker.setAttribute('aria-label', 'Добавить из списка');
    stockEl('stockDocModal').appendChild(picker);
  }
  const categories = new Map();
  for (const path of _stock.dictionaries.categories || []) for (const c of path) categories.set(String(c.id), c.title || c.name);
  for (const g of STOCK_RECEIPT.goods) if (g.local_category) categories.set(String(g.local_category), g.local_category);
  STOCK_RECEIPT.selected = new Set();
  picker.innerHTML = `<h3>Добавить из списка</h3><label>Поиск<input id="stockReceiptPickerSearch" type="search" placeholder="Название, артикул или штрихкод"></label><label>Категория<select id="stockReceiptPickerCategory">${stockOptions([...categories].map(([id,title]) => ({id,title})), '', 'Все категории')}</select></label><div id="stockReceiptPickerList"></div><button type="button" data-stock-receipt-action="selected">Добавить выбранные</button><button type="button" data-stock-receipt-action="picker-close">Закрыть</button>`;
  picker.showModal(); stockReceiptPickerLoad();
}
async function stockReceiptPickerLoad() {
  const request = STOCK_RECEIPT.request;
  const seq = STOCK_RECEIPT.pickerSeq = (STOCK_RECEIPT.pickerSeq || 0) + 1;
  try {
    const data = await stockApi('/goods?active=1&search=' + encodeURIComponent(stockEl('stockReceiptPickerSearch').value) + '&category=' + encodeURIComponent(stockEl('stockReceiptPickerCategory').value));
    if (request !== _stockDoc.request || seq !== STOCK_RECEIPT.pickerSeq || !stockEl('stockReceiptPicker')?.open) return;
    const byId = new Map(STOCK_RECEIPT.goods.map(g => [Number(g.id), g]));
    for (const g of data.goods) byId.set(Number(g.id), g);
    STOCK_RECEIPT.goods = [...byId.values()];
    stockEl('stockReceiptPickerList').innerHTML = data.goods.map(g => `<label><input type="checkbox" data-stock-receipt-select="${Number(g.id)}" ${STOCK_RECEIPT.selected.has(Number(g.id)) ? 'checked' : ''}>${stockEsc(g.title)} · ${stockMoney(g.actual_cost)}</label>`).join('') || '<p>Товары не найдены</p>';
  } catch (e) { stockEl('stockReceiptPickerList').textContent = e.message; }
}
async function stockReceiptImport(file) {
  if (!file || _stockDoc.busy) return;
  if (file.size > 2 * 1024 * 1024) { stockEl('stockDocError').textContent = 'Файл не должен превышать 2 МБ.'; return; }
  const form = new FormData(); form.append('file', file);
  _stockDoc.busy = true; stockEl('stockDocSave').disabled = true;
  try {
    const response = await fetch('/api/stock/documents/import-lines', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: form });
    const data = await response.json();
    if (!response.ok) throw new Error((data.errors || [data.error || 'Не удалось прочитать файл.']).join(' '));
    STOCK_RECEIPT.lines.push(...data.lines);
    stockReceiptRenderLines();
    stockEl('stockReceiptImportResult').innerHTML = `<p>Добавлено строк: ${data.lines.length}</p>${(data.unmatched || []).length ? '<ul>' + data.unmatched.map(r => `<li>Строка ${Number(r.row)}: ${stockEsc(r.value)} — ${stockEsc(r.reason)}</li>`).join('') + '</ul>' : ''}`;
  } catch (e) { stockEl('stockDocError').textContent = e.message; }
  finally { _stockDoc.busy = false; stockEl('stockDocSave').disabled = false; stockEl('stockReceiptFile').value = ''; }
}
function stockReceiptDraft() {
  if (stockEl('stockReceiptSupplier').value.trim() && !STOCK_RECEIPT.supplierId) throw new Error('Выберите контрагента из подсказок или создайте его.');
  if (!STOCK_RECEIPT.lines.length) throw new Error('Добавьте хотя бы один товар.');
  for (const row of stockEl('stockReceiptLines').querySelectorAll('[data-receipt-line]')) {
    const line = STOCK_RECEIPT.lines[Number(row.dataset.receiptLine)];
    if (!line) { if (row.querySelector('[data-field="good"]').value.trim()) throw new Error('Выберите товар из подсказок.'); continue; }
    const good = STOCK_RECEIPT.goods.find(g => Number(g.id) === Number(line.goodRowId)) || line;
    if (row.querySelector('[data-field="good"]').value !== (good.title || line.title || '')) throw new Error('Выберите товар из подсказок.');
  }
  const body = stockReceiptBody({ storageId: stockEl('stockReceiptStorage').value, supplierId: STOCK_RECEIPT.supplierId, date: stockEl('stockReceiptDate').value, hour: stockEl('stockReceiptHour').value, minute: stockEl('stockReceiptMinute').value, isPaid: stockEl('stockReceiptPaid').checked, comment: stockEl('stockReceiptComment').value, updatedAt: STOCK_RECEIPT.updatedAt }, STOCK_RECEIPT.lines);
  if (body.isPaid) {
    body.accountId = Number(stockEl('stockReceiptAccount').value) || null;
    if (!STOCK_RECEIPT.id) body.requestId = STOCK_RECEIPT.paymentKey;
  }
  return body;
}
async function stockReceiptSave() {
  if (_stockDoc.busy || _stockDoc.uncertain) return;
  let body;
  try { body = stockReceiptDraft(); } catch (e) { stockEl('stockDocError').textContent = e.message; return; }
  _stockDoc.busy = true; stockEl('stockDocSave').disabled = true;
  try {
    const d = await stockApi(STOCK_RECEIPT.id ? '/documents/' + Number(STOCK_RECEIPT.id) : '/documents', body, STOCK_RECEIPT.id ? 'PUT' : 'POST');
    stockEl('stockDocModal').close();
    await stockRefreshAfterWrite();
    stockEl('stockStatus').textContent = (d.warnings || []).join(' ');
  } catch (e) {
    _stockDoc.uncertain = !!e.uncertain || e.status === 409;
    stockEl('stockDocError').textContent = e.message + (e.status === 409 ? ' Закройте форму и откройте документ заново; введённые изменения не сохранены.' : '');
  } finally { _stockDoc.busy = false; stockEl('stockDocSave').disabled = !!_stockDoc.uncertain; }
}
stockEl('stockDocModal').addEventListener('input', e => {
  if (e.target.id === 'stockReceiptSupplier') return stockReceiptSupplierSuggestions();
  if (e.target.id === 'stockReceiptPickerSearch') return stockReceiptPickerLoad();
  const row = e.target.closest('[data-receipt-line]');
  if (!row) return;
  const field = e.target.dataset.field;
  if (field === 'good') return stockReceiptSearch(e.target);
  const line = STOCK_RECEIPT.lines[Number(row.dataset.receiptLine)];
  if (!line) return;
  if (field === 'amount') {
    const price = stockReceiptPrice(e.target.value, line.qty, line.discount);
    if (price !== null) { line.costPerUnit = price; row.querySelector('[data-field="costPerUnit"]').value = price; }
  } else if (['qty', 'costPerUnit', 'discount', 'unitType'].includes(field)) line[field] = Number(e.target.value);
  const amount = row.querySelector('[data-field="amount"]');
  amount.readOnly = stockReceiptPrice(0, line.qty, line.discount) === null;
  if (field !== 'amount') amount.value = stockReceiptAmount(line);
  stockReceiptTotal();
});
stockEl('stockDocModal').addEventListener('change', e => {
  if (e.target.id === 'stockReceiptPaid') stockEl('stockReceiptAccount').disabled = !e.target.checked;
  if (e.target.id === 'stockReceiptFile') stockReceiptImport(e.target.files[0]);
  if (e.target.id === 'stockReceiptPickerCategory') stockReceiptPickerLoad();
  if (e.target.dataset.stockReceiptSelect) {
    const id = Number(e.target.dataset.stockReceiptSelect);
    if (e.target.checked) STOCK_RECEIPT.selected.add(id); else STOCK_RECEIPT.selected.delete(id);
  }
});
stockEl('stockDocModal').addEventListener('click', async e => {
  const button = e.target.closest('button'); if (!button || _stockDoc.busy) return;
  const data = button.dataset;
  if (data.stockReceiptCancel) {
    if (!confirm('Отменить оплату закупки? Товар останется на складе.')) return;
    _stockDoc.busy = true;
    try {
      await stockApi('/documents/' + Number(data.stockReceiptCancel) + '/payments/' + Number(data.payment) + '/cancel', {});
      stockEl('stockDocModal').close();
      await stockRefreshAfterWrite();
    } catch (error) { stockEl('stockDocError').textContent = error.message; }
    finally { _stockDoc.busy = false; }
    return;
  }
  if (data.stockReceiptEdit) return stockReceiptOpen(Number(data.stockReceiptEdit));
  if (data.stockReceiptGood) return stockOpenGood(Number(data.stockReceiptGood));
  if (data.stockReceiptRemove != null) { STOCK_RECEIPT.lines.splice(Number(data.stockReceiptRemove), 1); return stockReceiptRenderLines(); }
  if (data.stockReceiptPick) return stockReceiptAddGood(STOCK_RECEIPT.goods.find(g => Number(g.id) === Number(data.stockReceiptPick)), Number(button.closest('[data-receipt-line]').dataset.receiptLine));
  if (data.stockReceiptSupplier) {
    const supplier = _stock.dictionaries.suppliers.find(s => Number(s.id) === Number(data.stockReceiptSupplier));
    STOCK_RECEIPT.supplierId = supplier.id; stockEl('stockReceiptSupplier').value = supplier.title; stockEl('stockReceiptSuppliers').innerHTML = ''; return;
  }
  switch (data.stockReceiptAction) {
    case 'add': stockEl('stockReceiptLines').querySelector('[data-receipt-empty] [data-field="good"]').focus(); break;
    case 'list': stockReceiptPickerOpen(); break;
    case 'import': stockEl('stockReceiptFile').click(); break;
    case 'supplier': stockReceiptCreateSupplier(); break;
    case 'picker-close': stockEl('stockReceiptPicker').close(); break;
    case 'selected':
      for (const id of STOCK_RECEIPT.selected) stockReceiptAddGood(STOCK_RECEIPT.goods.find(g => Number(g.id) === id));
      stockEl('stockReceiptPicker').close(); break;
  }
});
