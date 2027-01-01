// The catalog owns selection and paging. Each row owns an independent save queue.
const STOCK_BULK_FIELDS = [
  ['article', 'article', 'Артикул', 'type="text" maxlength="200"'],
  ['barcode', 'barcode', 'Штрихкод', 'type="text" maxlength="64"'],
  ['salePrice', 'local_sale_price', 'Цена, ₽', 'type="number" min="0" max="999999999999.99" step="0.01"'],
  ['actualCost', 'actual_cost', 'Себестоимость, ₽', 'type="number" min="0" max="9999999999.9999" step="0.0001"'],
  ['netWeight', 'net_weight', 'Нетто, г', 'type="number" min="0" max="99999999999.999" step="0.001"'],
  ['grossWeight', 'gross_weight', 'Брутто, г', 'type="number" min="0" max="99999999999.999" step="0.001"'],
];

function stockBulkRows() {
  const selected = _stock.selectedGoods;
  return stockCatalogPageRows().rows.filter(g => g.source === 'loyalpro' && Number.isSafeInteger(Number(g.id)) &&
    Number(g.id) > 0 && (!selected.size || selected.has(Number(g.id))));
}

function stockBulkBindRow(row, good) {
  const fields = [...row.querySelectorAll('input')];
  const status = row.querySelector('[role="status"]');
  const read = () => Object.fromEntries(fields.map(input => [input.name,
    input.type === 'number' ? (input.value === '' ? null : input.valueAsNumber) : input.value.trim() || null]));
  let saved = read(), version = good.updated_at, blocked = false, queue = Promise.resolve();
  const changes = values => Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== saved[key]));
  function report(message, error = false) {
    status.textContent = message;
    status.classList.toggle('stock-neg', error);
  }
  async function save(values) {
    if (blocked) return;
    const body = changes(values);
    if (!Object.keys(body).length) return report('');
    if (version) body.expectedUpdatedAt = version;
    report('Сохранение…');
    try {
      const result = await stockApi('/goods/' + Number(good.id), body, 'PUT');
      if (Number(result?.id) !== Number(good.id) || (version && !result.updated_at)) throw { uncertain: true };
      version = result.updated_at;
      saved = values;
      report('Сохранено');
    } catch (e) {
      blocked = e.uncertain || e.status === 409;
      if (blocked) fields.forEach(input => { input.readOnly = true; });
      if (e.uncertain) report('Результат неизвестен. Скопируйте ввод и проверьте товар после закрытия.', true);
      else if (e.status === 409) report('Товар уже изменён. Скопируйте ввод и откройте товар заново.', true);
      else report(e.message || 'Не удалось сохранить.', true);
    }
  }
  row.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.target.matches('input')) {
      event.preventDefault();
      event.target.blur();
    }
  });
  row.addEventListener('focusout', event => {
    if (blocked || !event.target.matches('input')) return;
    const values = read();
    const invalid = fields.find(input => !input.validity.valid);
    queue = queue.then(() => {
      if (blocked) return;
      if (invalid) return report('Проверьте поле «' + invalid.getAttribute('aria-label') + '».', true);
      return save(values);
    });
  });
  return {
    settled: () => queue,
    unsaved: () => fields.some(input => !input.validity.valid) || !!Object.keys(changes(read())).length,
  };
}

function stockOpenBulk() {
  if (!['owner', 'admin'].includes(ME?.role) || _stock.goodsLoading || _stock.bulkBusy || stockEl('stockBulkModal')) return;
  const goods = stockBulkRows();
  if (!goods.length) {
    stockEl('stockStatus').textContent = 'Для быстрой правки выберите локальные товары на текущей странице.';
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.id = 'stockBulkModal';
  dialog.className = 'stock-modal';
  dialog.setAttribute('aria-labelledby', 'stockBulkTitle');
  dialog.innerHTML = `<header><div><h2 id="stockBulkTitle">Массовое редактирование товаров</h2>
    <p>Локальных товаров: ${goods.length}. Изменения сохраняются по Enter или при выходе из поля.</p></div>
    <button type="button" id="stockBulkClose" autofocus>Закрыть</button></header>
    <div class="stock-bulk-grid stock-bulk-heading" aria-hidden="true"><span>Товар</span>
      ${STOCK_BULK_FIELDS.map(([, , label]) => `<span>${label}</span>`).join('')}</div>
    <div class="stock-bulk-list">${goods.map(g => `<div class="stock-bulk-grid" role="group" data-bulk-good="${Number(g.id)}" aria-label="${stockEsc(g.title)}">
      <div><strong>${stockEsc(g.title)}</strong><small role="status"></small></div>
      ${STOCK_BULK_FIELDS.map(([key, prop, label, attrs]) => `<label><span>${label}</span>
        <input name="${key}" aria-label="${label}" ${attrs} value="${stockEsc(g[prop] ?? '')}"></label>`).join('')}
    </div>`).join('')}</div>`;
  const rows = [...dialog.querySelectorAll('[data-bulk-good]')].map((row, i) => stockBulkBindRow(row, goods[i]));
  async function close(event) {
    event.preventDefault();
    if (dialog.inert) return;
    dialog.querySelector('input:focus')?.blur();
    dialog.inert = true;
    await Promise.all(rows.map(row => row.settled()));
    dialog.inert = false;
    if (rows.some(row => row.unsaved()) && !window.confirm('Есть несохранённые изменения. Закрыть и потерять их?')) return;
    dialog.close();
  }
  dialog.querySelector('#stockBulkClose').onclick = close;
  dialog.addEventListener('cancel', close);
  dialog.addEventListener('close', () => {
    dialog.remove();
    stockLoadGoods({ keepPage: true });
  }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
}
