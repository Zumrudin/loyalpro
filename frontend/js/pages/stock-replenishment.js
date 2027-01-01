// All quantities in this report are expressed in the product's sale unit.
function stockReplenishmentFilter(rows, search, onlyNeeded) {
  const query = search.trim().toLocaleLowerCase('ru');
  return rows.filter(r => (!onlyNeeded || Number(r.needed) > 0) &&
    (!query || [r.title, r.article, r.barcode].some(v => String(v ?? '').toLocaleLowerCase('ru').includes(query))));
}
function stockReplenishmentCsv(rows, storage) {
  const number = value => value == null || !Number.isFinite(Number(value)) ? '' : String(Number(value)).replace('.', ',');
  const header = ['Склад', 'Товар', 'Артикул', 'Единица', 'Остаток', 'Критический', 'Желаемый', 'К закупке'];
  return '\ufeff' + [header.map(stockCsvCell).join(';'), ...rows.map(r => [
    ...[storage, r.title, r.article, r.unit].map(stockCsvCell),
    ...[r.balance, r.critical_amount, r.desired_amount, r.needed].map(number),
  ].join(';'))].join('\r\n');
}
function stockOpenReplenishment() {
  const user = ME;
  const allowed = () => ME === user && ['owner', 'admin'].includes(ME?.role);
  if (!allowed() || stockEl('stockReplenishmentModal')?.open) return;
  const storages = _stock.dictionaries.storages.filter(s => s.is_active !== false);
  const dialog = document.createElement('dialog');
  dialog.id = 'stockReplenishmentModal';
  dialog.className = 'stock-modal';
  dialog.setAttribute('aria-labelledby', 'stockReplenishmentTitle');
  dialog.innerHTML = `<header><h2 id="stockReplenishmentTitle">Потребность в закупке</h2>
    <button type="button" id="stockReplenishmentClose">Закрыть</button></header>
    <p>Показаны единицы продажи. Желаемый остаток из карточки применяется к выбранному складу. Прочерк означает, что значение не задано.</p>
    <div class="stock-replenishment-filters">
      <label>Склад<select id="stockReplenishmentStorage">${storages.map(s => `<option value="${stockEsc(s.id)}">${stockEsc(s.title)}</option>`).join('')}</select></label>
      <label>Поиск<input type="search" id="stockReplenishmentSearch" placeholder="Название, артикул или штрихкод"></label>
      <button type="button" id="stockReplenishmentRefresh">Обновить</button>
    </div>
    <div class="stock-replenishment-actions">
      <label class="stock-check"><input type="checkbox" id="stockReplenishmentOnly" checked>Только к закупке</label>
      <button type="button" id="stockReplenishmentCsv" disabled>Скачать CSV</button>
    </div>
    <p role="status" id="stockReplenishmentStatus"></p>
    <div id="stockReplenishmentRows"></div>`;
  document.body.append(dialog);
  const el = key => dialog.querySelector('#stockReplenishment' + key);
  const storage = el('Storage'), search = el('Search'), only = el('Only'), csv = el('Csv');
  const status = el('Status'), result = el('Rows');
  const selected = stockEl('stockStorage')?.value;
  if (storages.some(s => String(s.id) === selected)) storage.value = selected;
  let request = 0, rows = null, visible = [], complete = false;
  const format = value => value == null ? '—' : Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 4 });
  function render() {
    if (!rows || !allowed()) return;
    visible = stockReplenishmentFilter(rows, search.value, only.checked);
    csv.disabled = !complete || !visible.length;
    status.textContent = (!complete ? 'Данные неполные. Выгрузка отключена. ' : '') +
      (visible.length ? `Показано товаров: ${visible.length} из ${rows.length}.` :
        search.value.trim() ? 'По запросу ничего не найдено.' : only.checked ? 'Нет товаров к закупке. Снимите флажок, чтобы проверить цели.' : 'Нет активных товаров.');
    result.innerHTML = visible.length ? `<table class="stock-table"><thead><tr>
      <th>Товар</th><th>Артикул</th><th>Единица</th><th>Остаток</th><th>Критический</th><th>Желаемый</th><th>К закупке</th>
      </tr></thead><tbody>${visible.map(r => `<tr>
      <td data-label="Товар">${stockEsc(r.title)}</td><td data-label="Артикул">${stockEsc(r.article || '—')}</td>
      <td data-label="Единица">${stockEsc(r.unit || 'ед.')}</td>
      <td data-label="Остаток" class="${r.balance < 0 ? 'stock-neg' : Number(r.balance) < Number(r.critical_amount) ? 'stock-crit' : ''}">${format(r.balance)}</td>
      <td data-label="Критический">${format(r.critical_amount)}</td><td data-label="Желаемый">${format(r.desired_amount)}</td>
      <td data-label="К закупке"><strong>${format(r.needed)}</strong></td></tr>`).join('')}</tbody></table>` : '';
  }
  async function load() {
    if (!allowed() || !storage.value) return;
    const seq = ++request;
    rows = null;
    csv.disabled = true;
    result.innerHTML = '';
    status.textContent = 'Загрузка остатков…';
    try {
      const data = await stockApi('/replenishment?storage=' + encodeURIComponent(storage.value));
      if (seq !== request || !dialog.open || !allowed()) return;
      if (String(data.storageId) !== storage.value || !Array.isArray(data.rows)) throw new Error();
      complete = data.complete === true;
      rows = data.rows;
      render();
    } catch {
      if (seq === request && dialog.open) status.textContent = 'Не удалось получить остатки. Нажмите «Обновить».';
    }
  }
  csv.onclick = () => {
    if (!allowed() || !rows || !complete || !visible.length) return;
    const data = stockReplenishmentCsv(visible, storage.selectedOptions[0].textContent);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([data], { type: 'text/csv;charset=utf-8' }));
    link.download = 'replenishment-' + storage.value + '.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  };
  storage.onchange = el('Refresh').onclick = load;
  search.oninput = only.onchange = render;
  const close = () => dialog.close();
  el('Close').onclick = close;
  window.addEventListener('hashchange', close);
  dialog.onclose = () => {
    window.removeEventListener('hashchange', close);
    dialog.remove();
  };
  dialog.showModal();
  if (storages.length) load();
  else {
    storage.disabled = search.disabled = only.disabled = el('Refresh').disabled = true;
    status.textContent = 'Нет активных складов.';
  }
}
