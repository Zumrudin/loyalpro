// Owner-only editor. Keep the employee's assignment and a template edit in separate drafts.
const staffPermissionsRoot = '/api/staff-permissions';

function spCopy(policy) {
  return { actions: [...policy.actions], accounts: policy.accounts === null ? null : [...policy.accounts], historyDays: policy.historyDays };
}

function spSameList(a, b) {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every(value => b.includes(value));
}

function spAttr(value) {
  return escAttr(esc(String(value)));
}

function spOption(value, label) {
  return `<option value="${spAttr(value)}">${esc(label)}</option>`;
}

function spButton(action, label, style = 'btn-sec btn-sm') {
  return `<button type="button" class="btn ${style}" data-sp="${action}">${label}</button>`;
}

function spDifferences(before, after, actionName, accountNames) {
  const lines = [];
  const added = after.actions.filter(key => !before.actions.includes(key)).map(actionName);
  const removed = before.actions.filter(key => !after.actions.includes(key)).map(actionName);
  if (added.length) lines.push('Добавятся права: ' + added.join(', '));
  if (removed.length) lines.push('Будут сняты права: ' + removed.join(', '));
  if (!spSameList(before.accounts, after.accounts))
    lines.push('Кассы: ' + accountNames(before.accounts) + ' → ' + accountNames(after.accounts));
  if (before.historyDays !== after.historyDays) {
    const days = value => value === null ? 'без ограничения' : value + ' дн.';
    lines.push('История операций: ' + days(before.historyDays) + ' → ' + days(after.historyDays));
  }
  return lines;
}

function spToggleAction(actions, key, checked) {
  function set(action) {
    if (checked && !actions.includes(action)) actions.push(action);
    if (!checked && actions.includes(action)) actions.splice(actions.indexOf(action), 1);
  }
  if (key === 'editPrescription' && checked) set('viewPrescription');
  if (key === 'viewPrescription' && !checked) set('editPrescription');
  set(key);
}

function openStaffPermissions(id) {
  if (ME.role !== 'owner' || document.getElementById('staffPermissionsDialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'sp-dialog';
  dialog.id = 'staffPermissionsDialog';
  dialog.setAttribute('aria-labelledby', 'spHeading');
  dialog.innerHTML = `
    <header class="sp-head"><h2 id="spHeading">Права сотрудника</h2>${spButton('close', 'Закрыть')}</header>
    <div class="sp-body" aria-busy="true"><p>Загрузка…</p></div>
    <div class="sp-feedback" role="alert" hidden></div>
    <footer class="sp-footer">
      ${spButton('reload', 'Перечитать данные')}
      ${spButton('cancel', 'Отмена')}
      ${spButton('save', 'Сохранить', 'btn-pri')}
    </footer>`;
  document.body.append(dialog);
  dialog.showModal();
  const body = dialog.querySelector('.sp-body');
  const feedback = dialog.querySelector('.sp-feedback');
  const find = name => dialog.querySelector('[data-sp="' + name + '"]');
  const save = find('save');
  let catalog, assignment, employeeDraft, templateEdit;
  let busy = false;
  let conflicted = false;
  let writing = false;
  const collapsedSearch = new Set();
  let expanded = new Set(['appointment', 'finance']);
  let selectedTemplate = '';

  const current = () => templateEdit || employeeDraft;
  const selected = () => catalog.templates.find(t => String(t.id) === selectedTemplate);
  const accountName = id => catalog.accounts.find(a => Number(a.id) === id)?.title || 'Недоступная касса № ' + id;
  const accountsText = ids => ids === null ? 'Все кассы' : ids.map(accountName).join(', ') || 'Ни одной';
  const actionName = key => key === 'branch-opening' ? 'Входящий остаток (только владелец)'
    : catalog.categories.flatMap(c => c.actions).find(a => a.key === key)?.title || key;
  const differences = () => spDifferences(current().original, current().policy, actionName, accountsText);
  const sourceChanged = () => employeeDraft.source && (
    employeeDraft.source.type !== assignment.source?.type ||
    String(employeeDraft.source.id) !== String(assignment.source?.id) ||
    employeeDraft.source.version !== assignment.source?.version
  );
  const dirty = () => !!current() && (differences().length > 0 ||
    (templateEdit ? templateEdit.name !== templateEdit.originalName || !templateEdit.template : sourceChanged()));
  const staleIds = () => (current().policy.accounts || []).filter(id => !catalog.accounts.some(a => Number(a.id) === id));

  function message(text) {
    feedback.textContent = text;
    feedback.hidden = !text;
  }

  function validDays(value) {
    return value === null || (Number.isInteger(value) && value >= 1 && value <= 36500);
  }

  function buttons() {
    save.disabled = busy || conflicted || !current() || !dirty() || !!staleIds().length ||
      (templateEdit && !templateEdit.name.trim()) || !validDays(current().policy.historyDays) ||
      body.querySelector('input:invalid') !== null;
    find('reload').hidden = !conflicted && (busy || !!current());
    find('cancel').disabled = writing;
    find('close').disabled = writing;
    body.inert = busy;
    body.setAttribute('aria-busy', String(busy));
  }

  async function run(operation, write = false) {
    if (busy) return;
    busy = true;
    writing = write;
    message('');
    buttons();
    try { await operation(); }
    catch (e) {
      const stale = e.status === 409 && e.code !== 'TEMPLATE_NAME_TAKEN';
      if (stale) conflicted = true;
      message(stale ? e.message + ' Перечитайте данные перед сохранением.' : e.message);
    } finally {
      busy = false;
      writing = false;
      buttons();
    }
  }

  function assign(response) {
    assignment = response;
    employeeDraft = {
      policy: spCopy(response.policy), original: spCopy(response.policy),
      baseline: spCopy(response.baseline), source: null, excluded: [],
    };
    templateEdit = null;
    selectedTemplate = '';
    expanded = new Set(['appointment', 'finance']);
  }

  async function load(userId) {
    const [data, response] = await Promise.all([
      api('GET', staffPermissionsRoot + '/catalog'), api('GET', staffPermissionsRoot + '/users/' + userId),
    ]);
    if (!dialog.open) return;
    catalog = data;
    assign(response);
    conflicted = false;
    layout();
  }

  function layout() {
    collapsedSearch.clear();
    dialog.querySelector('h2').textContent = templateEdit
      ? (templateEdit.template ? 'Редактировать набор' : 'Новый набор прав') : 'Права сотрудника';
    const target = assignment.user;
    const people = catalog.users.filter(u => u.role !== 'owner');
    body.innerHTML = (templateEdit ? `
      <label class="sp-field">Название набора<input data-sp="name" maxlength="100" required></label>
    ` : `
      <section>
        <label class="sp-field">Сотрудник<select data-sp="employee">${people.map(u => spOption(u.id, u.name)).join('')}</select></label>
        <p class="sp-note">Системная роль: ${esc(ROLE_LABEL[target.role] || target.role)}</p>
        <p class="sp-note" data-sp="origin"></p>
      </section>
      <section>
        <div class="sp-tools">
          <label class="sp-field">Набор прав<select data-sp="template"><option value="">Выберите набор</option>${catalog.templates.map(t => spOption(t.id, t.name)).join('')}</select></label>
          ${spButton('apply', 'Применить набор')}
        </div>
        <div class="sp-tools">
          ${spButton('new-template', 'Сохранить текущие права как набор')}
          ${spButton('duplicate', 'Копировать набор')}
          ${spButton('edit-template', 'Изменить набор')}
        </div>
      </section>
      <div class="sp-tools">
        <label class="sp-field">Права другого сотрудника<select data-sp="copy-user"><option value="">Выберите источник</option>${people.filter(u => Number(u.id) !== Number(target.id)).map(u => spOption(u.id, u.name)).join('')}</select></label>
        ${spButton('copy', 'Скопировать права')}
      </div>
    `) + `
      <section><h3>Права доступа</h3>
        <input type="search" data-sp="search" aria-label="Поиск по правам доступа" placeholder="Поиск категории или права">
        <div class="sp-list" data-sp="categories"></div>
      </section>
      <section data-sp="summary" aria-live="polite"></section>
      ${templateEdit?.template ? `<div>${spButton('delete-template', 'Удалить набор', 'btn-sec btn-dng btn-sm')}</div>` : ''}`;
    if (templateEdit) find('name').value = templateEdit.name;
    else {
      find('employee').value = String(target.id);
      find('template').value = selectedTemplate;
      find('copy').disabled = true;
      templateButtons();
    }
    categories();
    summary();
  }

  function templateButtons() {
    const item = selected();
    find('apply').disabled = !item;
    find('duplicate').disabled = !item;
    find('edit-template').disabled = !item || item.system;
  }

  function scopeHtml() {
    const { policy } = current();
    const stale = staleIds();
    const accountOptions = catalog.accounts.concat(stale.map(id => ({id, title: accountName(id)})));
    return `<div class="sp-scope">
      <label class="sp-field">Доступные кассы<select data-sp="scope">
        <option value="all"${policy.accounts === null ? ' selected' : ''}>Все кассы</option>
        <option value="limited"${policy.accounts !== null ? ' selected' : ''}>Только выбранные</option>
      </select></label>
      ${policy.accounts === null ? '' : `<div class="sp-accounts">
        ${accountOptions.map(a => `<label class="sp-check"><input type="checkbox" data-account="${Number(a.id)}"${policy.accounts.includes(Number(a.id)) ? ' checked' : ''}> ${esc(a.title)}</label>`).join('') || '<span class="sp-note">Кассы отсутствуют</span>'}
      </div>`}
      <label class="sp-field">История операций, дней
        <input type="number" min="1" max="36500" step="1" data-sp="days" value="${spAttr(policy.historyDays ?? '')}" placeholder="Без ограничения">
      </label>
    </div>`;
  }

  function availableActions(cat) {
    const allowed = !templateEdit && (cat.key === 'appointment' ? assignment?.allowedAppointmentActions
      : cat.key === 'abonements' ? assignment?.allowedAbonementActions : null);
    return allowed ? cat.actions.filter(a => allowed.includes(a.key)) : cat.actions;
  }
  function categories() {
    const { policy, baseline } = current();
    const query = find('search').value.trim().toLocaleLowerCase('ru');
    find('categories').innerHTML = catalog.categories.map(category => {
      const cat = {...category, actions:availableActions(category)};
      if (cat.key === 'abonements' && !cat.actions.length) return '';
      const match = cat.title.toLocaleLowerCase('ru').includes(query);
      const visible = cat.actions.filter(a => match || a.title.toLocaleLowerCase('ru').includes(query));
      if (!match && !visible.length) return '';
      const count = cat.actions.filter(a => policy.actions.includes(a.key)).length;
      const isOpen = query ? !collapsedSearch.has(cat.key) : expanded.has(cat.key);
      const key = spAttr(cat.key);
      if (!cat.actions.length) return `<div class="sp-group"><div class="sp-row"><div class="sp-title">${esc(cat.title)}<span class="sp-count">Права ещё не подключены</span></div></div></div>`;
      return `<div class="sp-group">
        <div class="sp-row"><button type="button" class="sp-title" data-expand="${key}" aria-expanded="${isOpen}">${esc(cat.title)}
          <span class="sp-count">${count} из ${cat.actions.length} · ${isOpen ? 'Свернуть' : 'Раскрыть'}</span></button>
          <label class="sp-check"><input type="checkbox" aria-label="Все права категории ${spAttr(cat.title)}" data-group="${key}"${count === cat.actions.length ? ' checked' : ''}${count && count < cat.actions.length ? ' data-mixed' : ''}> Все</label>
        </div>
        ${isOpen ? `<div class="sp-details">${visible.map(a => {
          const checked = policy.actions.includes(a.key);
          const changed = baseline && checked !== baseline.actions.includes(a.key);
          return `<div class="sp-action"><label class="sp-check"><input data-action="${spAttr(a.key)}" type="checkbox"${checked ? ' checked' : ''}> ${esc(a.title)}${a.key === 'editPrescription' ? ' <small>(требует просмотра)</small>' : ''}</label>
            ${changed ? `<button type="button" data-reset="${spAttr(a.key)}" class="sp-reset" aria-label="Вернуть исходное значение права ${spAttr(a.title)}">Вернуть исходное</button>` : ''}</div>`;
        }).join('')}${cat.key === 'finance' ? scopeHtml() : ''}</div>` : ''}
      </div>`;
    }).join('') || '<p class="sp-note">Совпадений нет</p>';
    for (const input of find('categories').querySelectorAll('[data-mixed]')) input.indeterminate = true;
  }

  function summary() {
    const draft = current();
    const lines = differences();
    if (!templateEdit) {
      const source = employeeDraft.source || assignment.source;
      find('origin').textContent = source
        ? (source.type === 'user' ? 'Права скопированы от сотрудника: ' : 'Применённый набор: ') + source.name
        : 'Действуют индивидуальные настройки или исходные права роли';
      if (sourceChanged()) lines.unshift('Источник прав: ' + source.name);
      if (draft.excluded.length) lines.push('Недоступны для этой роли: ' + draft.excluded.map(actionName).join(', '));
    }
    if (staleIds().length) lines.push('Снимите отметки у недоступных касс или выберите действующие кассы.');
    find('summary').innerHTML = lines.length
      ? '<h3>Изменения перед сохранением</h3>' + lines.map(line => '<p>' + esc(line) + '</p>').join('')
      : '';
    buttons();
  }

  function redraw(control) {
    categories();
    summary();
    if (control) {
      const { name, value } = control;
      const match = Array.from(find('categories').querySelectorAll('[' + name + ']')).find(el => el.getAttribute(name) === value);
      match?.focus();
    }
  }

  function toggle(values, value, checked) {
    if (checked && !values.includes(value)) values.push(value);
    if (!checked && values.includes(value)) values.splice(values.indexOf(value), 1);
  }

  dialog.addEventListener('change', e => {
    const input = e.target;
    const policy = current()?.policy;
    if (!policy || busy) return;
    if (input.dataset.sp === 'employee') {
      if (dirty() && !confirm('Отменить несохранённые изменения сотрудника?')) {
        input.value = String(assignment.user.id);
        return;
      }
      const userId = Number(input.value);
      input.value = String(assignment.user.id);
      run(() => load(userId));
    } else if (input.dataset.sp === 'template') {
      selectedTemplate = input.value;
      templateButtons();
    } else if (input.dataset.sp === 'copy-user') {
      find('copy').disabled = !input.value;
    } else if (input.hasAttribute('data-action')) {
      spToggleAction(policy.actions, input.dataset.action, input.checked);
      redraw({ name: 'data-action', value: input.dataset.action });
    } else if (input.hasAttribute('data-group')) {
      const cat = catalog.categories.find(c => c.key === input.dataset.group);
      for (const a of availableActions(cat)) spToggleAction(policy.actions, a.key, input.checked);
      redraw({ name: 'data-group', value: cat.key });
    } else if (input.dataset.sp === 'scope') {
      policy.accounts = input.value === 'all' ? null : [];
      redraw({ name: 'data-sp', value: 'scope' });
    } else if (input.hasAttribute('data-account')) {
      toggle(policy.accounts, Number(input.dataset.account), input.checked);
      redraw({ name: 'data-account', value: input.dataset.account });
    }
  });

  dialog.addEventListener('input', e => {
    const input = e.target;
    if (busy) return;
    if (input.dataset.sp === 'search') { collapsedSearch.clear(); categories(); }
    if (input.dataset.sp === 'name') {
      templateEdit.name = input.value;
      buttons();
    }
    if (input.dataset.sp === 'days') {
      current().policy.historyDays = input.value === '' ? null : Number(input.value);
      summary();
    }
  });

  function beginTemplate(item, duplicate) {
    const editing = item && !duplicate;
    const policy = item ? item.policy : employeeDraft.policy;
    const name = editing ? item.name : item ? item.name + ' — копия' : '';
    templateEdit = { template: editing ? item : null, name, originalName: name,
      policy: spCopy(policy), original: spCopy(policy), baseline: spCopy(policy) };
    layout();
    find('name').focus();
  }

  async function previewSource(type, id, version) {
    const response = await api('POST', staffPermissionsRoot + '/users/' + assignment.user.id + '/preview',
      { version: assignment.version, source: { type, id, version } });
    if (!dialog.open) return;
    // An account can disappear after opening the editor. Keep the stale ID in the
    // draft so the owner can explicitly remove it before saving.
    const unavailable = new Set(response.staleAccounts);
    catalog.accounts = catalog.accounts.filter(a => !unavailable.has(Number(a.id)));
    employeeDraft.policy = spCopy(response.policy);
    employeeDraft.baseline = spCopy(response.baseline);
    employeeDraft.source = response.source;
    employeeDraft.excluded = response.excluded;
    redraw();
  }

  async function saveDraft() {
    if (templateEdit) {
      const { template, name, policy } = templateEdit;
      const payload = { name: name.trim(), policy };
      if (template) payload.version = template.version;
      const saved = await api(template ? 'PUT' : 'POST',
        staffPermissionsRoot + '/templates' + (template ? '/' + encodeURIComponent(template.id) : ''), payload);
      if (!dialog.open) return;
      catalog.templates = catalog.templates.filter(t => String(t.id) !== String(saved.id)).concat(saved);
      selectedTemplate = String(saved.id);
      templateEdit = null;
      layout();
      notify('Набор сохранён', 'ok');
    } else {
      const payload = { version: assignment.version, policy: employeeDraft.policy };
      if (employeeDraft.source) {
        const { type, id, version } = employeeDraft.source;
        payload.source = { type, id, version };
      }
      await api('PUT', staffPermissionsRoot + '/users/' + assignment.user.id, payload);
      if (!dialog.open) return;
      dialog.close();
      notify('Права сотрудника сохранены', 'ok');
    }
  }

  function cancel() {
    if (writing) return;
    if (templateEdit && !busy) {
      templateEdit = null;
      layout();
    } else dialog.close();
  }

  dialog.addEventListener('click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    const op = button.dataset.sp;
    if (op === 'close') { if (!writing) dialog.close(); return; }
    if (op === 'cancel') { cancel(); return; }
    if (busy) return;
    if (op === 'reload') { run(() => load(assignment?.user.id || id)); return; }
    if (op === 'apply') { const t = selected(); run(() => previewSource('template', t.id, t.version)); }
    if (op === 'copy') run(() => previewSource('user', Number(find('copy-user').value)));
    if (op === 'save' && !save.disabled) run(saveDraft, true);
    if (op === 'new-template') beginTemplate(null, false);
    if (op === 'edit-template') beginTemplate(selected(), false);
    if (op === 'duplicate') beginTemplate(selected(), true);
    if (op === 'delete-template' && confirm('Удалить набор? Назначенные сотрудникам права сохранятся.')) {
      run(async () => {
        const t = templateEdit.template;
        await api('DELETE', staffPermissionsRoot + '/templates/' + encodeURIComponent(t.id), { version: t.version });
        if (!dialog.open) return;
        catalog.templates = catalog.templates.filter(row => row.id !== t.id);
        selectedTemplate = '';
        templateEdit = null;
        layout();
        notify('Набор удалён', 'ok');
      }, true);
    }
    if (button.hasAttribute('data-expand')) {
      const key = button.dataset.expand;
      const disclosure = find('search').value.trim() ? collapsedSearch : expanded;
      if (disclosure.has(key)) disclosure.delete(key);
      else disclosure.add(key);
      redraw({ name: 'data-expand', value: key });
    }
    if (button.hasAttribute('data-reset')) {
      const key = button.dataset.reset;
      spToggleAction(current().policy.actions, key, current().baseline.actions.includes(key));
      redraw({ name: 'data-action', value: key });
    }
  });

  dialog.addEventListener('cancel', e => { e.preventDefault(); cancel(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  run(() => load(id));
}
