// Local paths stay compatible with catalog clients that store category text.
function stockOpenCategories() {
  if (stockEl('stockCategoriesModal') || !['owner', 'admin'].includes(ME.role)) return;
  const modal = document.createElement('dialog');
  modal.id = 'stockCategoriesModal';
  modal.className = 'stock-modal';
  modal.setAttribute('aria-labelledby', 'stockCategoriesTitle');
  modal.innerHTML = `<div class="stock-toolbar"><h2 id="stockCategoriesTitle">Категории товаров</h2>
    <button type="button" data-close>Закрыть</button></div>
    <form><label>Локальная категория<select id="stockCategoryEdit"></select></label>
    <label>Название<input id="stockCategoryName" maxlength="200" required></label>
    <label>Родительская категория<select id="stockParentCategory"></select></label>
    <p role="status"></p><div class="stock-toolbar">
    <button class="btn btn-pri" type="submit">Сохранить</button>
    <button type="button" id="stockCategoryArchive">Архивировать</button></div></form>`;
  document.body.append(modal);
  let rows = _stock.dictionaries.localCategories || [];
  let busy = false;
  const select = stockEl('stockCategoryEdit'), parent = stockEl('stockParentCategory');
  const title = stockEl('stockCategoryName'), archive = stockEl('stockCategoryArchive');
  const form = modal.querySelector('form'), status = modal.querySelector('[role=status]');
  const selected = () => rows.find(r => String(r.id) === select.value);
  const option = r => `<option value="${Number(r.id)}">${stockEsc(r.path)}</option>`;
  function edit() {
    const current = selected();
    const parts = current?.path.split(' › ') || [];
    title.value = parts.pop() || '';
    parent.innerHTML = '<option value="">Верхний уровень</option>' +
      rows.filter(r => !r.archived && r !== current && !r.path.startsWith(current?.path + ' › ')).map(option).join('');
    parent.value = String(rows.find(r => r.path === parts.join(' › '))?.id || '');
    title.disabled = parent.disabled = form.querySelector('[type=submit]').disabled = !!current?.archived;
    archive.hidden = !current;
    archive.textContent = current?.archived ? 'Восстановить' : 'Архивировать';
    status.textContent = current?.archived ? 'Категория в архиве.' : current
      ? 'Изменение пути перенесёт подкатегории и локальные товары.' : 'Можно добавить существующую текстовую категорию по её названию.';
  }
  function render(id) {
    select.innerHTML = '<option value="">+ Новая категория</option>' +
      ['Активные', 'Архив'].map((name,i) => `<optgroup label="${name}">${rows.filter(r => !!r.archived === !!i).map(option).join('')}</optgroup>`).join('');
    select.value = String(id || '');
    edit();
  }
  async function save(change) {
    if (busy) return;
    const current = selected();
    if (current) change.expectedPath = current.path;
    busy = form.inert = true;
    status.textContent = 'Сохранение…';
    try {
      const result = await stockApi('/local-categories' + (current ? '/' + current.id : ''), change, current ? 'PUT' : 'POST');
      const old = stockEl('stockCategory').value;
      rows = await stockApi('/local-categories');
      _stock.dictionaries.localCategories = rows;
      _stock.localCategories.clear();
      _stock.categories.clear();
      _stock.goods = [];
      stockRenderFilters();
      if (current && (old === current.path || old.startsWith(current.path + ' › ')))
        stockEl('stockCategory').value = result.archived ? '' : result.path + old.slice(current.path.length);
      await stockLoadGoods({ keepPage: true });
      render(result.id);
      status.textContent = 'Сохранено';
    } catch (error) {
      status.textContent = error.message;
    } finally { busy = form.inert = false; }
  }
  select.onchange = edit;
  form.onsubmit = e => {
    e.preventDefault();
    save({ title: title.value.trim(), parentId: parent.value || null });
  };
  archive.onclick = () => save({ archived: !selected().archived });
  modal.querySelector('[data-close]').onclick = () => { if (!busy) modal.close(); };
  modal.oncancel = e => { if (busy) e.preventDefault(); };
  modal.onclose = () => modal.remove();
  render(rows.find(r => r.path === stockEl('stockCategory').value)?.id);
  modal.showModal();
}
