const FIN_DIRECTORY = {
  articles: { title: 'Статьи платежей', add: 'Добавить статью', name: 'title', filter: 'articleId' },
  counterparties: { title: 'Контрагенты', add: 'Добавить контрагента', name: 'name', filter: 'counterpartyId' },
};
const FIN_DIR_TYPES = { person: 'Физическое лицо', company: 'Юридическое лицо', entrepreneur: 'ИП' };
const FIN_DIR_FIELDS = [
  ['inn', 'ИНН', 12], ['kpp', 'КПП', 9], ['contact', 'Контактное лицо', 200], ['phone', 'Телефон', 50, 'tel'],
  ['email', 'Email', 254, 'email'], ['address', 'Адрес', 500], ['comment', 'Комментарий', 2000, 'textarea'],
];

function finDirectoryOpen(kind) {
  const panel = document.getElementById('finWorkspacePanel');
  const config = FIN_DIRECTORY[kind];
  if (!panel || !Object.hasOwn(FIN_DIRECTORY, kind) || !['owner', 'admin'].includes(ME?.role)) return;
  const isArticle = kind === 'articles';
  const base = '/api/finance/' + kind;
  panel.innerHTML = `<section class="fin-directory">
    <div class="bc-head fin-head"><h2 class="bc-head-title">${config.title}</h2><div class="fin-head-actions">
      ${isArticle ? '' : '<button type="button" class="btn btn-sec" data-import>Импорт из Excel</button>'}
      <button type="button" class="btn btn-pri" data-add>${config.add}</button></div></div>
    <form class="fin-directory-tools">
      <input type="search" name="q" maxlength="100" placeholder="Поиск по названию" aria-label="Поиск по названию">
      <label><input type="checkbox" name="archived"> Включая архивные</label>
      <button type="submit" class="btn btn-sec">Показать</button>
    </form>
    <p data-message role="status" hidden></p>
    <div data-list></div><div class="fin-directory-pager"></div>
    <dialog class="fin-directory-dialog" aria-label="${config.title}"></dialog>
  </section>`;
  const view = panel.firstElementChild, list = view.querySelector('[data-list]');
  const pager = view.querySelector('.fin-directory-pager'), toolbar = view.querySelector('form');
  const dialog = view.querySelector('dialog'), message = view.querySelector('[data-message]');
  let request = 0, offset = 0;

  async function load() {
    const current = ++request;
    const q = toolbar.elements.q.value.trim();
    const archived = toolbar.elements.archived.checked;
    list.textContent = 'Загрузка…';
    pager.replaceChildren();
    try {
      const query = new URLSearchParams({ q, includeArchived: archived ? '1' : '0', offset });
      const data = await api('GET', isArticle ? base : base + '?' + query);
      if (!view.isConnected || current !== request) return;
      const rows = isArticle ? data.rows.filter(row => (archived || row.active) &&
        row.title.toLowerCase().includes(q.toLowerCase())) : data.rows;
      if (!rows.length) list.textContent = 'Совпадений нет.';
      else renderList(rows);
      if (offset > 0) pageButton('Назад', Math.max(offset - 50, 0));
      if (data.nextOffset != null) pageButton('Далее', data.nextOffset);
    } catch (error) {
      if (view.isConnected && current === request) list.textContent = error.message || 'Ошибка загрузки.';
    }
  }

  function pageButton(label, nextOffset) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn btn-sec'; button.textContent = label;
    button.addEventListener('click', () => { offset = nextOffset; load(); });
    pager.append(button);
  }

  function renderList(rows) {
    const columns = isArticle ? ['Название', 'Направление', 'Комментарий', 'Статус']
      : ['Название', 'Тип', 'Контакты', 'ИНН / КПП', 'Статус'];
    list.innerHTML = `<div class="card tw"><table class="fin-directory-table"><thead><tr>
      ${columns.map(label => `<th scope="col">${label}</th>`).join('')}<th scope="col">Действия</th>
      </tr></thead><tbody>${rows.map((row, i) => {
        const name = row[config.name];
        const description = isArticle ? [
          row.direction === 'income' ? 'Доход' : 'Расход', row.comment,
        ] : [FIN_DIR_TYPES[row.type], [row.contact, row.phone, row.email, row.address].filter(Boolean).join(' · '),
          [row.inn, row.kpp].filter(Boolean).join(' / ')];
        const cells = [name, ...description, row.system ? 'Системная' : row.active ? 'Активная запись' : 'В архиве'];
        return `<tr>${cells.map((value, col) => `<td data-label="${columns[col]}">${finEsc(value || '—')}</td>`).join('')}
          <td class="fin-directory-actions"><button type="button" class="btn btn-sec btn-sm" data-history="${i}">История операций</button>
          ${row.system ? '' : `<button type="button" class="btn btn-sec btn-sm" data-edit="${i}">Изменить</button>`}</td></tr>`;
      }).join('')}</tbody></table></div>`;
    list.querySelectorAll('[data-history]').forEach(button => button.addEventListener('click', () => {
      const row = rows[button.dataset.history];
      finDirectoryFilter({ [config.filter]: String(row.id) }, row[config.name]);
    }));
    list.querySelectorAll('[data-edit]').forEach(button => button.addEventListener('click', () => edit(rows[button.dataset.edit])));
  }

  function showForm(title, content) {
    dialog.innerHTML = `<form><h3>${title}</h3><div class="fin-directory-form-fields">${content}</div>
      <p data-error role="alert" hidden></p><div class="fin-directory-actions">
        <button type="submit" class="btn btn-pri">Сохранить</button>
        <button type="button" class="btn btn-sec" data-cancel>Отмена</button></div></form>`;
    const form = dialog.firstElementChild;
    dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
    dialog.showModal();
    return form;
  }

  async function perform(form, action, success) {
    const buttons = Array.from(form.querySelectorAll('button'));
    const alert = form.querySelector('[data-error]');
    buttons.forEach(button => { button.disabled = true; });
    dialog.addEventListener('cancel', preventCancel);
    alert.hidden = true;
    try {
      const result = await action();
      if (view.isConnected && dialog.open) success(result);
    } catch (error) {
      alert.textContent = error.message || 'Не удалось сохранить данные.';
      alert.hidden = false;
    } finally {
      buttons.forEach(button => { button.disabled = false; });
      dialog.removeEventListener('cancel', preventCancel);
    }
  }
  function preventCancel(event) { event.preventDefault(); }
  function saved(text) {
    dialog.close();
    message.textContent = text; message.hidden = false;
    offset = 0;
    load();
  }

  function edit(row) {
    const value = key => finEsc(row?.[key] || '');
    const input = (key, label, max, type = 'text', required = false) => `<label class="fin-directory-field">${label}
      ${type === 'textarea' ? `<textarea name="${key}" maxlength="${max}" rows="3">${value(key)}</textarea>`
        : `<input type="${type}" name="${key}" maxlength="${max}" value="${value(key)}"${required ? ' required' : ''}>`}</label>`;
    const select = (name, label, options) => `<label class="fin-directory-field">${label}
      <select name="${name}" required><option value="">Выберите</option>${Object.entries(options)
        .map(([key, text]) => `<option value="${key}"${row?.[name] === key ? ' selected' : ''}>${text}</option>`).join('')}</select></label>`;
    const details = isArticle ? select('direction', 'Тип статьи', { income: 'Доход', expense: 'Расход' }) + input('comment', 'Комментарий', 2000, 'textarea')
      : select('type', 'Тип контрагента', FIN_DIR_TYPES) + FIN_DIR_FIELDS.map(args => input(...args)).join('');
    const form = showForm(row ? 'Редактирование' : config.add, input(config.name, 'Название', 200, 'text', true) + details);
    const path = row ? base + '/' + encodeURIComponent(row.id) : base;
    form.addEventListener('submit', event => {
      event.preventDefault();
      perform(form, () => api(row ? 'PATCH' : 'POST', path, Object.fromEntries(new FormData(form))), () => saved('Данные сохранены.'));
    });
    if (row) {
      const archive = document.createElement('button');
      archive.type = 'button'; archive.className = 'btn btn-sec';
      archive.textContent = row.active ? 'В архив' : 'Восстановить';
      archive.addEventListener('click', () => perform(form, () => api('PATCH', path, { active: !row.active }),
        () => saved(row.active ? 'Запись в архиве.' : 'Запись восстановлена.')));
      form.querySelector('.fin-directory-actions').append(archive);
    }
  }

  function openImport() {
    const form = showForm('Импорт контрагентов из Excel', `<p>Скопируйте диапазон вместе с заголовками, до 500 строк. Обязательные столбцы — «Название» и «Тип» (Физическое лицо, Юридическое лицо, ИП).</p>
      <p>Дополнительные столбцы — ИНН, КПП, Контактное лицо, Телефон, Email, Адрес, Комментарий. Совпадения по названию пропускаются.</p>
      <label class="fin-directory-field">Данные из Excel<textarea required name="text" rows="8" maxlength="600000" spellcheck="false"></textarea></label>
      <p data-preview role="status" hidden></p>`);
    const submit = form.querySelector('[type=submit]'), preview = form.querySelector('[data-preview]');
    const field = form.elements.text;
    let validated = null;
    submit.textContent = 'Проверить';
    field.addEventListener('input', () => { validated = null; submit.textContent = 'Проверить'; preview.hidden = true; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const text = field.value;
      const previewOnly = text !== validated;
      perform(form, () => api('POST', base + '/import', { text, preview: previewOnly }), result => {
        if (!previewOnly) {
          saved(`Добавлено: ${result.inserted}. Пропущено: ${result.skipped}.`);
        } else if (field.value === text) {
          validated = text;
          preview.textContent = `Проверено записей: ${result.count}. Повторов в таблице: ${result.duplicates}.`;
          preview.hidden = false;
          submit.textContent = 'Импортировать';
        }
      });
    });
  }

  toolbar.addEventListener('submit', event => { event.preventDefault(); offset = 0; load(); });
  view.querySelector('[data-add]').addEventListener('click', () => edit());
  view.querySelector('[data-import]')?.addEventListener('click', openImport);
  load();
}
