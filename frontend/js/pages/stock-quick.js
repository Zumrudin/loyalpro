// Быстрая правка локального товара поверх открытой карточки.
function stockQuickOpen(g) {
  if (g?.source !== 'loyalpro' || !Number.isSafeInteger(Number(g.id)) || Number(g.id) <= 0 || stockEl('stockQuickModal')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'stockQuickModal';
  dialog.className = 'stock-modal';
  dialog.setAttribute('aria-labelledby', 'stockQuickHeading');
  dialog.innerHTML = `<form id="stockQuickForm">
    <h2 id="stockQuickHeading">Быстрая правка · ${stockEsc(g.title)}</h2>
    <div class="stock-form-row">
      ${stockInput('stockQuickArticle', 'Артикул', g.article, 'text', 'maxlength="200"')}
      ${stockInput('stockQuickBarcode', 'Штрихкод', g.barcode, 'text', 'maxlength="64"')}
    </div>
    <div class="stock-form-row">
      ${stockInput('stockQuickPrice', 'Цена продажи, ₽', g.local_sale_price, 'number', 'min="0" max="999999999999.99" step="0.01"')}
      ${stockInput('stockQuickCost', 'Себестоимость упаковки, ₽', g.actual_cost, 'number', 'min="0" max="9999999999.9999" step="0.0001"')}
    </div>
    <p id="stockQuickError" role="alert"></p>
    <div class="stock-toolbar">
      <button id="stockQuickSave" type="submit" class="btn btn-pri">Сохранить</button>
      <button id="stockQuickCancel" type="button">Отмена</button>
    </div>
  </form>`;
  document.body.appendChild(dialog);
  const form = dialog.querySelector('#stockQuickForm');
  const save = stockEl('stockQuickSave'), cancel = stockEl('stockQuickCancel'), error = stockEl('stockQuickError');
  const read = () => ({
    article: stockEl('stockQuickArticle').value.trim() || null,
    barcode: stockEl('stockQuickBarcode').value || null,
    salePrice: stockEl('stockQuickPrice').value === '' ? null : Number(stockEl('stockQuickPrice').value),
    actualCost: stockEl('stockQuickCost').value === '' ? null : Number(stockEl('stockQuickCost').value),
  });
  const original = read();
  let busy = false;
  const canClose = () => !busy && (save.disabled || JSON.stringify(read()) === JSON.stringify(original)
    || window.confirm('Закрыть быструю правку без сохранения изменений?'));
  cancel.onclick = () => { if (canClose()) dialog.close(); };
  dialog.addEventListener('cancel', e => { if (!canClose()) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || save.disabled || !form.reportValidity()) return;
    const body = Object.fromEntries(Object.entries(read()).filter(([key, value]) => value !== original[key]));
    if (!Object.keys(body).length) return dialog.close();
    busy = true;
    error.textContent = '';
    for (const field of form.elements) field.disabled = true;
    let saved = false;
    try {
      if (g.updated_at) body.expectedUpdatedAt = g.updated_at;
      const updated = await stockApi('/goods/' + Number(g.id), body, 'PUT');
      saved = true;
      await stockQuickSaved(g.id, body, updated);
      dialog.close();
    } catch (e) {
      if (saved || e.uncertain) {
        error.textContent = saved
          ? 'Изменения сохранены. Обновите каталог, чтобы увидеть их.'
          : 'Результат сохранения неизвестен. Обновите каталог и проверьте товар перед повтором.';
        cancel.textContent = 'Закрыть';
        cancel.disabled = false;
        save.disabled = true;
      } else {
        error.textContent = e.message || 'Не удалось сохранить товар.';
        for (const field of form.elements) field.disabled = false;
      }
    } finally {
      busy = false;
    }
  });
  dialog.showModal();
}
