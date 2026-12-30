const certificatesPage = (() => {
  const page = document.getElementById('page-certificates');
  const root = '/api/certificates';
  const pageSize = 50;
  const labels = { active: 'Активен', used: 'Погашен', expired: 'Просрочен', refunded: 'Возвращён' };
  const eventLabels = { sale: 'Продажа', redeem: 'Погашение', undo: 'Отмена погашения', refund: 'Возврат', adjust: 'Изменение остатка', expiry: 'Изменение срока' };
  const correctionRights = { undo: 'undoCertificate', refund: 'refundCertificate', adjust: 'adjustCertificateBalance', expiry: 'editCertificateExpiry' };
  const themes = { rose: 'Роза', forest: 'Лес', night: 'Ночь' };
  const methods = { cash: 'Наличными', card: 'Картой' };
  const rubles = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 });
  const timestamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
  const can = right => ME?.certificateAccess?.[right] === true;
  const allowed = () => can('viewCertificates');
  const canSell = () => allowed() && can('sellCertificate');
  const canBackdate = () => ['owner', 'admin'].includes(ME?.role);
  const personal = item => item.ownerClientId != null;
  const restricted = item => Array.isArray(item.serviceIds) && item.serviceIds.length > 0;
  const manualRedeem = item => !personal(item) && !restricted(item) && can('redeemCertificate');
  const batchAllowed = type => type?.preprinted && !type.archived && allowed() &&
    can('manageCertificateTypes') && can('revealCertificateCode');
  const restrictedHint = 'Применяется только в визитах, где все платные услуги входят в список.';
  const moscowInput = () => new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short'
  }).format(new Date()).replace(' ', 'T');
  function earliestSale(dateTime) {
    const [year, month, day] = dateTime.slice(0, 10).split('-').map(Number);
    const previous = new Date(Date.UTC(year, month - 2, 1));
    const days = new Date(Date.UTC(year, month - 1, 0)).getUTCDate();
    previous.setUTCDate(Math.min(day, days));
    return previous.toISOString().slice(0, 10) + dateTime.slice(10);
  }

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = value => rubles.format(value);
  const date = value => value ? String(value).slice(0, 10).split('-').reverse().join('.') : 'Бессрочно';
  const time = value => value && Number.isFinite(Date.parse(value)) ? timestamp.format(new Date(value)) : '—';
  const call = (method, path, body) => api(method, root + path, body);
  const passPath = id => '/passes/' + encodeURIComponent(id);
  const button = (action, label, primary = false, id = '') =>
    '<button type="button" class="btn ' + (primary ? 'btn-pri' : 'btn-sec') + '" data-gc="' + action + '" data-id="' + esc(id) + '">' + esc(label) + '</button>';
  const badge = status => '<span class="gc-badge" data-status="' + esc(status) + '">' + esc(labels[status] || '—') + '</span>';
  const typeTerm = type => type.expiresOn ? 'По ' + date(type.expiresOn) + ' включительно'
    : type.validMonths ? type.validMonths + ' мес. с даты продажи'
    : type.validDays ? type.validDays + ' дн. с даты продажи' : 'Бессрочно';
  const nominalRange = type => type.minNominal != null
    ? money(type.minNominal) + ' – ' + money(type.maxNominal) : money(type.nominal);
  const usage = type => type.singleUse ? 'Одно погашение. Неиспользованный остаток сгорает.' : 'Можно погашать частями.';
  const mask = pass => {
    if (personal(pass)) return 'Именной';
    const value = String(pass.maskedCode ?? pass.codeMasked ?? pass.code ?? '');
    return value === '••••' || !value ? '••••' : '•••• ' + value.slice(-4);
  };
  let tab = 'passes', query = '', number = 1, revision = 0;
  let dialog, mode, current, draft, busy = false, reading = false, modalRevision = 0;
  let types = [], saleTypes = [], currentEvents = [], revealedCode = '', redeemCode = '', correction, saleContext;
  const pending = new Map();

  function initialize() {
    page.innerHTML = '<header class="gc-header"><div><h1>Подарочные сертификаты</h1><p>Реестр сертификатов LoyalPro. Сертификаты YCLIENTS доступны в журнале.</p></div>' +
      button('sell', 'Продать сертификат', true) + '</header>' +
      '<nav class="gc-tabs" aria-label="Сертификаты">' + button('passes', 'Реестр') + button('types', 'Типы сертификатов') + '</nav>' +
      '<form class="gc-search" data-form="search"><label>Код сертификата<input name="query" type="search" maxlength="32" placeholder="Введите код" autocomplete="off"></label>' +
      '<button class="btn btn-sec">Найти</button></form><p class="gc-status" role="status"></p><div class="gc-content"></div>' +
      '<dialog class="gc-dialog" aria-labelledby="gc-dialog-title"><div class="gc-modal"></div><p class="gc-error" role="alert"></p></dialog>';
    dialog = page.querySelector('dialog');
    document.body.append(dialog);
    bindDialog();
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      close();
    });
  }

  async function load(nextTab = tab) {
    if (!page || !allowed()) return;
    if (!dialog) initialize();
    page.querySelector('[name=query]').placeholder = can('revealCertificateCode') ? 'Введите код' : 'Полный код или последние 4 знака';
    page.querySelector('.gc-header [data-gc="sell"]').hidden = !can('sellCertificate');
    tab = nextTab;
    const token = ++revision;
    const status = page.querySelector('.gc-status');
    const content = page.querySelector('.gc-content');
    page.querySelector('.gc-search').hidden = tab !== 'passes';
    page.querySelectorAll('.gc-tabs button').forEach(el => {
      if (el.dataset.gc === tab) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
    status.textContent = 'Загрузка…';
    content.replaceChildren();
    try {
      if (tab === 'types') {
        const data = await call('GET', '/types');
        if (token !== revision || !allowed()) return;
        types = data.types;
        content.innerHTML = '<div class="gc-toolbar">' + (can('manageCertificateTypes') ? button('new', 'Создать тип', true) : '') + '</div>' +
          (types.length ? '<div class="gc-types">' + types.map(type =>
            '<article class="gc-type"><span class="gc-swatch gc-' + theme(type) + '" aria-hidden="true"></span><h2>' + esc(type.title) + '</h2>' + (type.category ? '<p>' + esc(type.category) + '</p>' : '') + '<strong>' +
            nominalRange(type) + '</strong><p>' + (type.minNominal != null ? 'Цена равна номиналу' : 'Цена ' + money(type.price)) + ' · ' + esc(typeTerm(type)) + '</p><p>' + esc(usage(type)) +
            '</p>' + (type.allowEdits ? '<p>Разрешено изменение остатка и срока</p>' : '') +
            (restricted(type) ? '<p>Разрешённых услуг: ' + type.serviceIds.length + '</p><p>' + restrictedHint + '</p>' : '') +
            (type.preprinted ? '<p>Номеров тиража доступно: ' + esc(type.availableCount ?? '—') + '</p>' : '') +
            (type.archived ? '<p><span class="gc-badge">В архиве</span></p>' : '') +
            (can('manageCertificateTypes') ? '<div class="gc-detail-tools">' +
              (batchAllowed(type) && typeof openCertificateBatch === 'function' ? button('batch', 'Загрузить номера', false, type.id) : '') +
              button('archive', type.archived ? 'Восстановить' : 'В архив', false, type.id) + '</div>' : '') +
            '</article>').join('') + '</div>' : '<p class="gc-empty">Типов сертификатов пока нет.</p>');
      } else {
        const data = await call('POST', '/search', { page: number, query });
        if (token !== revision || !allowed()) return;
        content.innerHTML = (data.items.length ? '<div class="gc-register">' + data.items.map(pass =>
          '<article class="gc-row"><div><h2>' + esc(pass.title) + '</h2><span class="gc-code">' + '№' + esc(pass.id) + ' · ' + esc(mask(pass)) +
          '</span></div><div><span class="gc-muted">Остаток</span><strong>' + money(pass.balance) +
          '</strong></div><div><span class="gc-muted">Срок действия</span><span>' + esc(date(pass.expiresOn)) +
          '</span></div>' + badge(pass.status) + button('detail', 'Открыть', false, pass.id) +
          '</article>').join('') + '</div>' : '<p class="gc-empty">' + (query ? 'Сертификаты по этому коду не найдены.' : 'Проданных сертификатов пока нет.') + '</p>') +
          '<div class="gc-pagination">' + (data.total ? '<span>' + ((number - 1) * pageSize + 1) + '–' +
          ((number - 1) * pageSize + data.items.length) + ' из ' + esc(data.total) + '</span>' : '') +
          (number > 1 ? button('prev', 'Назад') : '') + (number * pageSize < data.total ? button('next', 'Далее') : '') + '</div>';
      }
      status.textContent = '';
    } catch (error) {
      if (token !== revision) return;
      status.textContent = error.message;
      content.innerHTML = button('refresh', 'Повторить загрузку');
    }
  }

  function theme(type) {
    return Object.hasOwn(themes, type.theme) ? type.theme : 'rose';
  }

  function gift(type, code, preview = false) {
    const term = preview ? typeTerm(type) : type.expiresOn ? 'Действует по ' + date(type.expiresOn) + ' включительно' : 'Бессрочно';
    return '<article class="gc-gift gc-' + theme(type) + '"><p class="gc-gift-label">Подарочный сертификат</p><h3>' +
      esc(type.title) + '</h3><div class="gc-gift-value">' + money(type.nominal) + '</div>' +
      (type.description ? '<p class="gc-gift-description">' + esc(type.description) + '</p>' : '') +
      '<div class="gc-gift-bottom">' + (personal(type) ? '' : '<div><p class="gc-gift-label">Код сертификата</p><strong class="gc-code">' +
      esc(code || 'Появится после продажи') + '</strong></div>') + '<span>' + esc(term) + '</span></div><p class="gc-gift-terms">' +
      (personal(type) ? 'Именной. Применяется при оплате визита владельца. ' : 'На предъявителя. ') +
      esc(usage(type)) + (restricted(type) ? ' Действует только на выбранные услуги. Перечень уточните в салоне.' : '') + '</p></article>';
  }

  function show(title, content) {
    dialog.querySelector('.gc-modal').innerHTML = '<div class="gc-modal-head"><h2 id="gc-dialog-title">' + esc(title) + '</h2>' +
      button('close', 'Закрыть') + '</div>' + content;
    message('');
    if (!dialog.open) dialog.showModal();
  }

  function message(value) {
    if (mode === 'sell' && !dialog.open && stockEl('stockSaleModal').open) stockEl('stockSaleError').textContent = value;
    else dialog.querySelector('.gc-error').textContent = value;
  }

  function close() {
    if (busy) return;
    modalRevision++;
    reading = false;
    dialog.close();
    dialog.querySelector('.gc-modal').replaceChildren();
    message('');
    current = draft = correction = saleContext = null;
    currentEvents = [];
    revealedCode = redeemCode = '';
  }

  function field(label, markup) {
    return '<label>' + label + markup + '</label>';
  }

  function options(values, selected) {
    return Object.entries(values).map(([key, value]) => '<option value="' + esc(key) + '"' +
      (String(selected) === key ? ' selected' : '') + '>' + esc(value) + '</option>').join('');
  }

  function newType() {
    if (!can('manageCertificateTypes')) return;
    mode = 'new';
    show('Новый тип сертификата', '<form class="gc-form" data-form="new"><fieldset>' +
      field('Название', '<input name="title" maxlength="120" required autofocus>') +
      field('Категория', '<input name="category" maxlength="80">') +
      '<label class="gc-check"><input name="variable" type="checkbox">Свободная сумма, цена равна номиналу</label>' +
      '<div class="gc-grid" data-type-fixed>' +
      field('Номинал, ₽', '<input type="number" name="nominal" min="1" max="10000000" step="1" required>') +
      field('Цена продажи, ₽', '<input type="number" name="price" min="1" max="10000000" step="1" required>') + '</div>' +
      '<div class="gc-grid" data-type-variable hidden>' +
      field('Минимальный номинал, ₽', '<input type="number" name="minNominal" min="1" max="10000000" step="1" required disabled>') +
      field('Максимальный номинал, ₽', '<input type="number" name="maxNominal" min="1" max="10000000" step="1" required disabled>') + '</div>' +
      '<div class="gc-grid">' +
      field('Срок действия', '<select name="term">' + options({ forever: 'Бессрочно', days: 'В днях', months: 'В месяцах', date: 'До даты' }) + '</select>') +
      '<div data-type-term="days" hidden>' + field('Дней', '<input type="number" name="validDays" min="1" max="3650" step="1" required disabled>') + '</div>' +
      '<div data-type-term="months" hidden>' + field('Месяцев', '<input type="number" name="validMonths" min="1" max="120" step="1" required disabled>') + '</div>' +
      '<div data-type-term="date" hidden>' + field('Действует по включительно', '<input type="date" name="expiresOn" required disabled>') + '</div>' +
      field('Оформление', '<select name="theme">' + options(themes) + '</select>') + '</div>' +
      '<p class="gc-muted" id="gc-valid-note">Первый день срока — день продажи по московскому времени.</p>' +
      field('Текст на сертификате', '<textarea name="description" rows="2" maxlength="2000"></textarea>') +
      '<label class="gc-check"><input name="preprinted" type="checkbox">Только номера из тиража</label>' +
      '<label class="gc-check"><input name="restrictServices" type="checkbox">Ограничить список услуг</label>' +
      '<div class="gc-services" data-type-services hidden><p class="gc-muted">' + restrictedHint + '</p>' +
      field('Найти услугу', '<input type="search" class="gc-service-query" autocomplete="off">') +
      '<p class="gc-muted" data-service-count role="status"></p><div class="gc-service-list" role="group" aria-label="Разрешённые услуги"></div></div>' +
      '<label class="gc-check"><input name="singleUse" type="checkbox">Одно погашение с аннулированием остатка</label>' +
      '<label class="gc-check"><input name="allowEdits" type="checkbox">Разрешить изменение остатка и срока после продажи</label></fieldset>' +
      '<button class="btn btn-pri">Создать тип</button></form>');
  }

  function filterServices(list, query) {
    const term = query.trim().toLocaleLowerCase('ru-RU');
    const choices = [...list.querySelectorAll('.gc-service-item')];
    for (const group of list.children) {
      const header = group.querySelector('.gc-service-category');
      const all = header.textContent.toLocaleLowerCase('ru-RU').includes(term);
      const items = [...group.querySelectorAll('.gc-service-item')];
      for (const label of items) label.hidden = !all && !label.textContent.toLocaleLowerCase('ru-RU').includes(term);
      group.hidden = items.every(label => label.hidden);
      const toggle = header.querySelector('input');
      const checked = group.querySelectorAll('[name=serviceId]:checked').length;
      toggle.checked = checked === items.length;
      toggle.indeterminate = checked > 0 && !toggle.checked;
    }
    const selected = list.querySelectorAll('[name=serviceId]:checked').length;
    const visible = choices.filter(label => !label.hidden).length;
    list.parentElement.querySelector('[data-service-count]').textContent = 'Выбрано: ' + selected +
      (visible ? '' : ' · Услуги не найдены');
  }

  async function loadServices(form) {
    const list = form.querySelector('.gc-service-list');
    if (list.dataset.loading || list.dataset.ready || !can('manageCertificateTypes')) return;
    const token = modalRevision;
    const status = list.parentElement.querySelector('[data-service-count]');
    list.dataset.loading = 'true';
    list.replaceChildren();
    status.textContent = 'Загрузка услуг…';
    try {
      const result = await call('GET', '/services');
      if (token !== modalRevision || !list.isConnected || !allowed() || !can('manageCertificateTypes')) return;
      const groups = new Map();
      for (const service of result.services) {
        if (!groups.has(service.categoryId)) groups.set(service.categoryId, []);
        groups.get(service.categoryId).push(service);
      }
      list.innerHTML = [...groups.values()].map(items =>
        '<div><label class="gc-check gc-service-category"><input type="checkbox" data-category-toggle>Вся группа · ' +
        esc(items[0].category || 'Без категории') + '</label>' +
        items.map(service => '<label class="gc-check gc-service-item"><input type="checkbox" name="serviceId" value="' +
          esc(service.id) + '">' + esc(service.title) + '</label>').join('') + '</div>').join('');
      list.dataset.ready = 'true';
      filterServices(list, form.querySelector('.gc-service-query').value);
    } catch (error) {
      if (token !== modalRevision || !list.isConnected) return;
      status.textContent = error.message;
      list.innerHTML = button('load-services', 'Повторить загрузку услуг');
    } finally {
      delete list.dataset.loading;
    }
  }

  const clientLabel = client => client.name
    ? client.name + ' · №' + client.id : 'Клиент №' + client.id;

  function clientPicker(role, label, selected) {
    return '<div class="gc-client-picker" data-client-picker="' + role + '">' +
      field(label, '<select name="' + role + 'ClientId">' + options({
        '': 'Выберите клиента', ...(selected?.id ? { [selected.id]: clientLabel(selected) } : {})
      }, selected?.id) + '</select>') +
      '<div class="gc-code-field">' + field('Имя или ID клиента', '<input type="search" class="gc-client-query" autocomplete="off" maxlength="100">') +
      button('find-client', 'Найти') + '</div><p class="gc-muted" role="status"></p></div>';
  }

  async function findClient(trigger) {
    if (!canSell()) return;
    const picker = trigger.closest('[data-client-picker]');
    const query = picker.querySelector('.gc-client-query').value.trim();
    const status = picker.querySelector('[role=status]');
    if (!/^\d+$/.test(query) && query.length < 2) {
      status.textContent = 'Введите ID или хотя бы два символа имени клиента.';
      return;
    }
    const token = modalRevision;
    const select = picker.querySelector('select');
    trigger.disabled = true;
    status.textContent = 'Поиск…';
    try {
      const result = await call('POST', '/clients', { query });
      if (token !== modalRevision || !canSell()) return;
      const selected = select.selectedOptions[0];
      const choices = { '': 'Выберите клиента' };
      if (selected?.value) choices[selected.value] = selected.textContent;
      for (const client of result.clients) choices[client.id] = clientLabel(client);
      select.innerHTML = options(choices, select.value);
      status.textContent = result.clients.length ? 'Выберите клиента из списка.' : 'Клиенты не найдены.';
    } catch (error) {
      if (token === modalRevision && canSell()) status.textContent = error.message;
    } finally {
      trigger.disabled = false;
    }
  }

  async function sell(context = {}) {
    if (!page || !canSell() || busy || dialog?.open || stockEl('stockSaleModal').open || _stockSale.busy) return;
    if (!dialog) initialize();
    mode = 'sell';
    saleContext = context;
    draft = pending.get('sell') || null;
    const token = ++modalRevision;
    show('Продажа сертификата', '<p role="status">Загрузка формы…</p>');
    try {
      const [data, saleOptions] = await Promise.all([
        call('GET', '/types'),
        call('GET', '/sale-options')
      ]);
      if (token !== modalRevision || !canSell()) return;
      saleTypes = data.types.filter(type => !type.archived || String(type.id) === String(draft?.body.typeId));
      if (!saleTypes.length && !draft) {
        return show('Продажа сертификата', '<p>Для продажи нужен действующий тип сертификата.</p>' + (can('manageCertificateTypes') ? button('new', 'Создать тип', true) : ''));
      }
      const saved = draft?.body;
      const selected = role => {
        if (!saved) return context.client;
        const id = saved[role + 'ClientId'];
        return id && { id, name: String(context.client?.id) === String(id) ? context.client.name : null };
      };
      const dateMax = moscowInput();
      const saleSelect = (name, list, label, initial) => '<select name="' + name + '">' +
        options({ '': 'Не выбран', ...Object.fromEntries(list.map(row => [row.id, row[label]])) }, (saved ? saved[name] : initial) ?? '') + '</select>';
      dialog.close();
      const buyer = selected('buyer');
      const editor = stockSaleOpenCertificate({
        date: stockSaleDateFields(saved?.soldAt || dateMax, !canBackdate()),
        fields: '<div class="stock-sale-meta">' + field('Сотрудник', saleSelect('staffId', saleOptions.staff, 'name', context.staffId)) +
        field('Склад', saleSelect('storageId', saleOptions.storages, 'title', context.storageId ||
          (saleOptions.storages.length === 1 ? saleOptions.storages[0].id : null))) + '</div>' +
        '<section class="stock-sale-lines"><div class="stock-sale-meta">' +
        field('Сертификат', '<select name="typeId" required>' + options(Object.fromEntries(saleTypes.map(type =>
          [type.id, type.title + ' · ' + (type.minNominal != null ? nominalRange(type) : money(type.price))])), saved?.typeId) + '</select>') +
        '<div data-sale-nominal hidden>' + field('Номинал и цена, ₽', '<input type="number" name="nominal" step="1" value="' + esc(saved?.nominal) + '" required disabled>') + '</div>' +
        '<div data-sale-code class="stock-pass-codes"><label>Код сертификата<span><input name="code" maxlength="32" pattern="[A-Z0-9]{6,32}" value="' +
        esc(saved?.code) + '" placeholder="Автоматически при продаже" autocomplete="off" spellcheck="false" aria-describedby="gc-code-note">' +
        '<button type="button" data-gc="suggest" aria-label="Сгенерировать код" title="Сгенерировать код">⟳</button></span></label></div></div>' +
        '<p class="gc-muted" id="gc-code-note"></p>' +
        '<label class="stock-check gc-sale-personal"><input name="personal" type="checkbox"' + (saved?.ownerClientId ? ' checked' : '') + '>Именной сертификат</label>' +
        clientPicker('owner', 'Владелец', selected('owner')) +
        '<div class="stock-sale-add"><p id="stockSaleTotal" aria-live="polite"></p></div></section>' +
        '<details class="stock-sale-comment"><summary>Предпросмотр сертификата</summary><div class="gc-preview"></div></details>'
      }, {
        buyer: buyer && { id: buyer.id, displayName: clientLabel(buyer) },
        search: query => call('POST', '/clients', { query }),
        submit: submitSale, close, locked: () => Boolean(draft)
      });
      editor.addEventListener('click', clickAction);
      editor.addEventListener('keydown', searchOnEnter);
      editor.addEventListener('input', event => {
        if (event.target.name === 'code') event.target.value = event.target.value.toUpperCase();
        if (event.target.name === 'typeId') {
          editor.form.elements.nominal.value = '';
          editor.form.elements.code.value = '';
        }
        preview();
      });
      preview();
      if (draft) {
        editor.disabled = true;
        openPayment(editor.form, saved.method);
        lockPayment();
        message('Предыдущая продажа ожидает подтверждения сервера. Повторите сохранение.');
      }
    } catch (error) {
      if (token === modalRevision) message(error.message);
    }
  }

  function preview() {
    const form = stockEl('stockSaleEditor').form;
    const { typeId, personal, ownerClientId, code, nominal } = form.elements;
    const type = saleTypes.find(item => String(item.id) === typeId.value);
    if (!type) return;
    const preprinted = type.preprinted === true;
    const named = !preprinted && personal.checked;
    personal.disabled = preprinted;
    form.querySelector('.gc-sale-personal').hidden = preprinted;
    form.querySelector('[data-client-picker=owner]').hidden = !named;
    ownerClientId.disabled = !named;
    ownerClientId.required = named;
    form.querySelector('[data-sale-code]').hidden = named;
    code.disabled = named;
    code.required = preprinted;
    form.querySelector('[data-gc=suggest]').hidden = preprinted;
    form.querySelector('#gc-code-note').hidden = named;
    form.querySelector('#gc-code-note').textContent = preprinted
      ? 'Введите номер из тиража этого типа, от 6 до 32 латинских букв и цифр. Доступно: ' + (type.availableCount ?? '—') + '.'
      : 'От 6 до 32 латинских букв и цифр. Пустое поле — автоматический код при продаже.';
    const variable = type.minNominal != null;
    form.querySelector('[data-sale-nominal]').hidden = !variable;
    nominal.disabled = !variable;
    if (variable) {
      nominal.min = type.minNominal;
      nominal.max = type.maxNominal;
    }
    const value = variable ? Number(nominal.value || type.minNominal) : type.nominal;
    form.querySelector('.gc-preview').innerHTML = gift({ ...type, nominal: value, ownerClientId: named ? true : null }, code.value, true);
    stockEl('stockSaleTotal').textContent = variable && !nominal.value ? 'Введите сумму от ' + nominalRange(type) + '.'
      : 'К оплате ' + money(variable ? value : type.price);
  }

  function openPayment(form, method) {
    const type = saleTypes.find(item => String(item.id) === form.elements.typeId.value);
    const total = (type.minNominal == null ? type.price : Number(form.elements.nominal.value)) * 100;
    stockSaleCheckout([{ title: type.title, qty: 1, amount: total }], total, method);
  }

  function lockPayment() {
    stockEl('stockSaleCheckout').inert = true;
    stockEl('stockSaleSave').textContent = 'Повторить сохранение';
  }

  function submitSale(form, checkout) {
    if (!canSell() || busy || reading || mode !== 'sell') return;
    message('');
    if (!draft) {
      const fields = Object.fromEntries(new FormData(form));
      const type = saleTypes.find(item => String(item.id) === fields.typeId);
      if (!type) return;
      const dateTime = stockSaleDateValue();
      if (canBackdate() && (dateTime > moscowInput() || dateTime < earliestSale(moscowInput()))) {
        return message('Укажите дату продажи за последний месяц по московскому времени.');
      }
      if (type.preprinted && !/^[A-Z0-9]{6,32}$/.test(fields.code || '')) return message('Введите номер из тиража этого типа.');
      if (!_stockSale.clientId && stockEl('stockSaleClientSearch').value.trim()) return message('Выберите клиента из списка или очистите поиск.');
      if (!checkout) return openPayment(form);
      if (checkout.remaining !== 0 || checkout.parts.length !== 1 ||
          checkout.total !== (type.minNominal == null ? type.price : Number(fields.nominal)) * 100) {
        return message('Выберите один способ оплаты на всю сумму.');
      }
      const body = { typeId: Number(fields.typeId), method: checkout.parts[0].method, requestId: crypto.randomUUID() };
      if (canBackdate()) body.soldAt = dateTime + ':00+03:00';
      if (fields.personal && !type.preprinted) body.ownerClientId = Number(fields.ownerClientId);
      else body.code = fields.code;
      if (_stockSale.clientId) body.buyerClientId = Number(_stockSale.clientId);
      for (const key of ['staffId', 'storageId', 'nominal']) {
        if (fields[key]) body[key] = Number(fields[key]);
      }
      draft = { body };
    }
    pending.set('sell', draft);
    return write(form, '/passes', draft.body, 'sell');
  }

  async function detail(id, preserveCode = false) {
    if (!preserveCode) revealedCode = '';
    redeemCode = '';
    mode = 'detail';
    const token = ++modalRevision;
    reading = true;
    if (!preserveCode) show('Сертификат', '<p role="status">Загрузка карточки…</p>');
    try {
      const data = await call('GET', passPath(id));
      if (token !== modalRevision || !allowed()) return;
      present(data.item, data.events);
    } catch (error) {
      if (token === modalRevision) message(error.message);
    } finally {
      if (token === modalRevision) reading = false;
    }
  }

  function canCorrect(action, item, event) {
    if (!can(correctionRights[action]) || item.status === 'refunded') return false;
    if (action === 'undo') return event?.kind === 'redeem' && !event.visit && !event.undone;
    if (action === 'refund') return item.refundable === true;
    return item.allowEdits === true;
  }

  function tools(item) {
    return badge(item.status) + (!personal(item) && can('revealCertificateCode')
      ? (revealedCode ? button('hide-code', 'Скрыть код') : button('reveal-code', 'Показать код')) +
        (revealedCode && item.status === 'active' && item.balance === item.nominal ? button('print', 'Печать сертификата') : '')
      : '');
  }

  function present(item, events) {
    mode = 'detail';
    correction = null;
    current = item;
    currentEvents = events;
    draft = pending.get(passPath(item.id)) || null;
    const byId = new Map(events.map(event => [event.id, event]));
    const history = events.map(event => {
      const source = byId.get(event.sourceEventId);
      const change = event.kind === 'expiry' ? date(event.beforeValue) + ' → ' + date(event.afterValue) :
        event.kind === 'adjust' ? money(event.beforeValue) + ' → ' + money(event.afterValue) : money(event.amount);
      return '<li><div><strong>' + esc(eventLabels[event.kind] || 'Операция') +
        (event.undone ? ' · Отменено' : '') + '</strong><span class="gc-muted">' + esc(time(event.createdAt)) + ' МСК' +
        (event.actorId == null ? '' : ' · Сотрудник №' + esc(event.actorId)) + '</span>' +
        (event.reason ? '<span class="gc-reason">' + esc(event.reason) + '</span>' : '') +
        (source ? '<span class="gc-muted">Исходная операция · ' + esc(eventLabels[source.kind] || 'Операция') + ', ' +
          esc(time(source.createdAt)) + ' МСК · ' + money(source.amount) + '</span>' : '') + '</div><div><strong>' + esc(change) + '</strong>' +
        (event.forfeited > 0 ? '<span class="gc-muted">' + (event.kind === 'undo' ? 'Восстановлено из сгоревшего ' : 'Сгорело ') +
          money(event.forfeited) + '</span>' : '') +
        (event.kind === 'redeem' && event.visit && !event.undone ? '<span class="gc-muted">Отмена в журнале</span>'
          : canCorrect('undo', item, event) ? button('undo', 'Отменить погашение', false, event.id) : '') + '</div></li>';
    }).join('');
    show(item.title + ' · №' + item.id, gift(item, revealedCode || mask(item)) + '<div class="gc-detail-tools gc-code-tools">' + tools(item) + '</div>' +
      '<dl class="gc-facts"><div><dt>Остаток</dt><dd>' + money(item.balance) + '</dd></div><div><dt>Оплачено</dt><dd>' +
      money(item.price) + ' · ' + esc(methods[item.method] || '—') + '</dd></div><div><dt>Продан</dt><dd>' + esc(time(item.soldAt)) + ' МСК</dd></div></dl>' +
      '<div class="gc-detail-tools">' +
      (manualRedeem(item) && item.status === 'active' && item.balance > 0 ? button('redeem', 'Погасить сертификат', true) : '') +
      (canCorrect('refund', item) ? button('refund', 'Отменить продажу') : '') +
      (canCorrect('adjust', item) ? button('adjust', 'Изменить остаток') : '') +
      (canCorrect('expiry', item) ? button('expiry', 'Изменить срок') : '') + '</div>' +
      (restricted(item) ? '<p class="gc-muted">' + restrictedHint + '</p>' : '') +
      '<section class="gc-history"><h3>История операций</h3>' + (history ? '<ul>' + history + '</ul>' : '<p class="gc-muted">История пока недоступна.</p>') + '</section>');
    if (!draft) return;
    if (draft.action === 'redeem' && manualRedeem(item)) confirmRedeem(draft.body.amount, draft.forfeited);
    else if (can(correctionRights[draft.action])) confirmCorrection(draft.action, draft.item, draft.source, draft.body);
  }

  function updateCode(code) {
    revealedCode = code;
    dialog.querySelector('.gc-gift .gc-code').textContent = code || mask(current);
    dialog.querySelector('.gc-code-tools').innerHTML = tools(current);
    dialog.querySelector('[data-gc="' + (code ? 'hide-code' : 'reveal-code') + '"]')?.focus();
  }

  async function reveal() {
    if (mode !== 'detail' || personal(current) || reading || !can('revealCertificateCode')) return;
    const token = modalRevision;
    const trigger = dialog.querySelector('[data-gc="reveal-code"]');
    reading = true;
    trigger.disabled = true;
    message('');
    try {
      const result = await call('POST', passPath(current.id) + '/reveal');
      if (token === modalRevision && allowed() && can('revealCertificateCode')) updateCode(result.code);
    } catch (error) {
      if (token === modalRevision) message(error.message);
    } finally {
      if (token === modalRevision) reading = false;
      trigger.disabled = false;
    }
  }

  function archive(id) {
    if (!can('manageCertificateTypes')) return;
    const type = types.find(item => String(item.id) === id);
    if (!type) return;
    mode = 'archive';
    correction = { type };
    show(type.archived ? 'Восстановить тип?' : 'Архивировать тип?', '<form class="gc-form" data-form="archive"><p><strong>' +
      esc(type.title) + '</strong></p><p>' + (type.archived ? 'Тип снова будет доступен для продажи.' :
        'Тип исчезнет из продажи. Уже проданные сертификаты сохранятся.') + '</p><button class="btn btn-pri">' +
        (type.archived ? 'Восстановить' : 'Архивировать') + '</button></form>');
  }

  function startCorrection(action, eventId) {
    const source = currentEvents.find(event => event.id === eventId);
    if (!current || !canCorrect(action, current, source) || draft) return;
    revealedCode = '';
    correction = { action, item: current, source };
    mode = 'correction';
    const extra = action === 'adjust'
      ? field('Новый остаток, ₽', '<input type="number" name="balance" min="0" max="' + esc(current.nominal) +
        '" step="1" value="' + esc(current.balance) + '" required>')
      : action === 'expiry'
        ? field('Действует по включительно', '<input type="date" name="expiresOn" value="' + esc(expiryValue(current) || '') + '">') +
          '<p class="gc-muted">Пустая дата означает бессрочный сертификат.</p>'
        : '';
    show(action === 'refund' ? 'Отменить продажу' : eventLabels[action], '<form class="gc-form" data-form="correction">' + extra +
      field(action === 'refund' ? 'Причина отмены' : 'Причина', '<textarea name="reason" maxlength="300" placeholder="Без персональных данных и кодов" rows="3" required></textarea>') +
      '<div class="gc-detail-tools"><button class="btn btn-pri">Проверить операцию</button>' +
      button('detail', 'К карточке', false, current.id) + '</div></form>');
  }

  const expiryValue = item => item.expiresOn ? String(item.expiresOn).slice(0, 10) : null;

  function confirmCorrection(action, item, source, body) {
    correction = { action, item, source, body };
    mode = 'confirm-correction';
    let summary;
    switch (action) {
      case 'undo':
        summary = '<p>Исходное погашение · ' + esc(time(source.createdAt)) + ' МСК · ' + money(source.amount) + '</p>' +
          (source.actorId == null ? '' : '<p>Сотрудник №' + esc(source.actorId) + '</p>') +
          '<p>На сертификат вернётся <strong>' + money(source.amount + source.forfeited) + '</strong>' +
          (source.forfeited > 0 ? ', включая сгоревший остаток ' + money(source.forfeited) : '') + '.</p>' +
          '<p>Итоговый остаток <strong>' + money(item.balance + source.amount + source.forfeited) + '</strong></p>';
        break;
      case 'refund':
        summary = '<p>К возврату <strong>' + money(item.price) + '</strong> · ' + esc(methods[item.method] || '—') + '</p>' +
          '<p class="gc-warning">Подтвердите только после фактического возврата денег. LoyalPro запишет операцию в кассе. Перевода на карту не будет.</p>' +
          '<p>Исходная продажа · ' + esc(time(item.soldAt)) + ' МСК</p><p>Итоговый остаток <strong>' + money(0) + '</strong></p>';
        break;
      case 'adjust':
        summary = '<p>Остаток ' + money(item.balance) + ' → <strong>' + money(body.balance) + '</strong></p>';
        break;
      case 'expiry':
        summary = '<p>Срок действия ' + esc(date(item.expiresOn)) + ' → <strong>' + esc(date(body.expiresOn)) +
          '</strong></p><p>Итоговый остаток <strong>' + money(item.balance) + '</strong></p>';
        break;
    }
    show('Подтвердите операцию', '<form class="gc-form" data-form="confirm-correction"><p><strong>' + esc(eventLabels[action]) +
      '</strong></p>' + summary + '<p class="gc-reason">Причина · ' + esc(body.reason) + '</p>' +
      '<p class="gc-muted">Ответственный · текущий сотрудник' + (ME?.id ? ' №' + esc(ME.id) : '') + '</p>' +
      '<div class="gc-detail-tools"><button class="btn btn-pri">' + (draft ? 'Повторить отправку' : 'Подтвердить операцию') +
      '</button>' + button('detail', 'К карточке', false, item.id) + '</div></form>');
    if (draft) message('Операция ожидает подтверждения сервера.');
  }

  function redeem() {
    if (!current || !manualRedeem(current) || current.status !== 'active' || current.balance <= 0) return;
    revealedCode = redeemCode = '';
    mode = 'redeem';
    show('Погашение сертификата', '<form class="gc-form" data-form="redeem"><p>Доступный остаток ' + money(current.balance) + '</p>' +
      field('Сумма погашения, ₽', '<input type="number" name="amount" min="1" max="' + esc(current.balance) + '" step="1" required autofocus>') +
      (can('redeemCertificateWithoutCode') ? '' : field('Полный код сертификата',
        '<input name="code" maxlength="32" minlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" required>')) +
      '<p class="gc-muted">Ручное погашение сертификата не меняет оплату визита.</p><div class="gc-detail-tools">' +
      '<button class="btn btn-pri">Проверить сумму</button>' + button('detail', 'К карточке', false, current.id) + '</div></form>');
  }

  function confirmRedeem(amount, forfeited) {
    mode = 'confirm';
    show('Подтвердите погашение', '<form class="gc-form" data-form="confirm"><p>Будет списано <strong>' + money(amount) + '</strong>.</p>' +
      (forfeited > 0 ? '<p class="gc-warning">После погашения остаток <strong>' + money(forfeited) + '</strong> сгорит.</p>' : '') +
      (!draft ? '<fieldset>' + (forfeited > 0 ? '<label class="gc-check"><input type="checkbox" required>Подтверждаю сгорание остатка</label>' : '') +
      '<input type="hidden" name="amount" value="' + esc(amount) + '"></fieldset>' : '') +
      '<div class="gc-detail-tools"><button class="btn btn-pri">' + (draft ? 'Повторить погашение' : 'Подтвердить списание') + '</button>' +
      (draft ? '' : button('redeem', 'Изменить данные')) + '</div></form>');
    if (draft) message('Предыдущее погашение ожидает подтверждения сервера.');
  }

  async function write(form, path, body, retry) {
    const token = modalRevision;
    const selling = retry === 'sell';
    if (selling) _stockSale.busy = true;
    const submit = selling ? stockEl('stockSaleSave') : form.querySelector('button:not([type="button"])');
    const fields = form.querySelector('fieldset');
    busy = true;
    submit.disabled = true;
    if (fields) fields.disabled = true;
    message('');
    try {
      const result = await call('POST', path, body);
      if (retry && pending.get(retry)?.body === body) pending.delete(retry);
      if (token !== modalRevision || !allowed()) return;
      draft = null;
      if (mode === 'new' || mode === 'archive') {
        busy = false;
        close();
        load('types');
      } else {
        if (mode === 'sell') {
          stockSaleClearCertificate();
          stockEl('stockSaleModal').close();
          revealedCode = !personal(result.item) && can('revealCertificateCode') && /^[A-Z0-9]{6,32}$/.test(result.item.code) ? result.item.code : '';
          query = '';
          number = 1;
          page.querySelector('.gc-search').reset();
          const refresh = saleContext?.onSold;
          if (refresh) void Promise.resolve().then(refresh).catch(() => {});
        }
        redeemCode = '';
        present({ ...result.item, code: mask(result.item) }, []);
        if (page.classList.contains('active')) load('passes');
        detail(result.item.id, true);
      }
    } catch (error) {
      const definitive = error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
      if (retry && definitive && pending.get(retry)?.body === body) pending.delete(retry);
      if (token !== modalRevision) return;
      draft = definitive ? null : draft;
      if (fields) fields.disabled = Boolean(retry && draft);
      if (mode === 'confirm' && current) {
        const forfeited = current.singleUse ? current.balance - body.amount : 0;
        confirmRedeem(body.amount, forfeited);
      }
      if (mode === 'confirm-correction') {
        confirmCorrection(correction.action, correction.item, correction.source, body);
      }
      if (selling) {
        if (draft) lockPayment();
        else {
          stockEl('stockSaleCheckout').inert = false;
          stockSaleBack();
        }
      }
      message(error.message);
    } finally {
      busy = false;
      if (selling) _stockSale.busy = false;
      submit.disabled = false;
    }
  }

  function submitForm(event) {
    const form = event.target;
    event.preventDefault();
    if (!allowed() || busy || reading) return;
    if (form.dataset.form === 'search') {
      query = form.elements.query.value.trim().toUpperCase();
      form.elements.query.value = '';
      number = 1;
      load('passes');
      return;
    }
    const fields = Object.fromEntries(new FormData(form));
    switch (form.dataset.form) {
      case 'archive':
        if (!can('manageCertificateTypes')) return;
        write(form, '/types/' + encodeURIComponent(correction.type.id) + '/archive', { archived: !correction.type.archived });
        break;
      case 'new': {
        if (!can('manageCertificateTypes')) return;
        const minNominal = fields.variable ? Number(fields.minNominal) : null;
        const maxNominal = fields.variable ? Number(fields.maxNominal) : null;
        if (minNominal > maxNominal) {
          message('Максимальный номинал должен быть не меньше минимального.');
          return;
        }
        const serviceIds = fields.restrictServices
          ? Array.from(form.querySelectorAll('[name=serviceId]:checked'), input => Number(input.value)) : [];
        if (serviceIds.length > 500) return message('Можно выбрать до 500 услуг');
        if (fields.restrictServices && !serviceIds.length) {
          message('Выберите хотя бы одну разрешённую услугу.');
          return;
        }
        write(form, '/types', {
          preprinted: fields.preprinted === 'on', serviceIds,
          title: fields.title.trim(), category: fields.category.trim(),
          nominal: minNominal ?? Number(fields.nominal), price: minNominal ?? Number(fields.price),
          minNominal, maxNominal, validDays: fields.validDays ? Number(fields.validDays) : null,
          validMonths: fields.validMonths ? Number(fields.validMonths) : null, expiresOn: fields.expiresOn || null,
          theme: fields.theme, singleUse: fields.singleUse === 'on', allowEdits: fields.allowEdits === 'on',
          description: fields.description.trim()
        });
        break;
      }
      case 'redeem': {
        if (!current || !manualRedeem(current)) return;
        redeemCode = can('redeemCertificateWithoutCode') ? '' : fields.code.trim().toUpperCase();
        if (!can('redeemCertificateWithoutCode') && !/^[A-Z0-9]{6,32}$/.test(redeemCode)) {
          message('Введите полный код из 6–32 латинских букв и цифр.');
          return;
        }
        const amount = Number(fields.amount);
        confirmRedeem(amount, current.singleUse ? current.balance - amount : 0);
        break;
      }
      case 'confirm': {
        if (!current || !manualRedeem(current)) return;
        const key = passPath(current.id);
        const amount = Number(fields.amount);
        if (!draft) {
          const body = { amount, requestId: crypto.randomUUID(), confirmForfeit: Boolean(form.querySelector('input[type=checkbox]:checked')) };
          if (!can('redeemCertificateWithoutCode')) body.code = redeemCode;
          draft = { action: 'redeem', body, forfeited: current.singleUse ? current.balance - amount : 0 };
        }
        pending.set(key, draft);
        write(form, key + '/redeem', draft.body, key);
        break;
      }
      case 'correction': {
        const { action, item, source } = correction;
        if (!canCorrect(action, item, source)) return;
        const reason = fields.reason.trim();
        if (!reason || Array.from(reason).length > 300 || reason.includes('\0')) {
          message('Укажите причину от 1 до 300 символов.');
          return;
        }
        const body = { reason };
        if (action === 'undo') body.eventId = source.id;
        if (action === 'adjust') {
          body.balance = Number(fields.balance);
          body.expectedBalance = item.balance;
        }
        if (action === 'expiry') {
          body.expiresOn = fields.expiresOn || null;
          body.expectedExpiresOn = expiryValue(item);
        }
        confirmCorrection(action, item, source, body);
        break;
      }
      case 'confirm-correction': {
        const { action, item, source, body } = correction;
        if (!can(correctionRights[action]) || (!draft && !canCorrect(action, item, source))) return;
        const key = passPath(item.id);
        draft ||= { action, item, source, body: { ...body, requestId: crypto.randomUUID() } };
        pending.set(key, draft);
        write(form, key + '/' + action, draft.body, key);
        break;
      }
    }
  }

  async function suggest() {
    if (!can('sellCertificate')) return;
    const token = modalRevision;
    const form = stockEl('stockSaleEditor').form;
    const trigger = form.querySelector('[data-gc="suggest"]');
    if (trigger.hidden || form.elements.code.disabled) return;
    reading = true;
    trigger.disabled = true;
    message('');
    try {
      const result = await call('POST', '/suggest');
      if (token !== modalRevision || !allowed()) return;
      form.elements.code.value = result.code;
      preview();
    } catch (error) {
      if (token === modalRevision) message(error.message);
    } finally {
      trigger.disabled = false;
      if (token === modalRevision) reading = false;
    }
  }

  function print() {
    if (!current || personal(current) || !can('revealCertificateCode') || !revealedCode || current.status !== 'active' || current.balance !== current.nominal) return;
    const card = dialog.querySelector('.gc-gift').cloneNode(true);
    card.classList.add('gc-print');
    document.body.append(card);
    document.body.classList.add('gc-printing');
    try {
      window.print();
    } finally {
      document.body.classList.remove('gc-printing');
      card.remove();
    }
  }

  function clickAction(event) {
    const trigger = event.target.closest('[data-gc]');
    if (!trigger || busy || !allowed() || (reading && trigger.dataset.gc !== 'close')) return;
    switch (trigger.dataset.gc) {
      case 'passes': load('passes'); break;
      case 'types': load('types'); break;
      case 'refresh': load(); break;
      case 'prev': number--; load(); break;
      case 'next': number++; load(); break;
      case 'new': newType(); break;
      case 'sell': sell(); break;
      case 'detail': detail(trigger.dataset.id); break;
      case 'close': close(); break;
      case 'suggest': if (!reading) suggest(); break;
      case 'find-client': findClient(trigger); break;
      case 'load-services': loadServices(trigger.closest('form')); break;
      case 'batch': {
        const type = types.find(item => String(item.id) === trigger.dataset.id);
        if (batchAllowed(type) && typeof openCertificateBatch === 'function') openCertificateBatch(type);
        break;
      }
      case 'redeem': redeem(); break;
      case 'archive': archive(trigger.dataset.id); break;
      case 'reveal-code': reveal(); break;
      case 'hide-code': updateCode(''); break;
      case 'undo':
      case 'refund':
      case 'adjust':
      case 'expiry': startCorrection(trigger.dataset.gc, trigger.dataset.id); break;
      case 'print': print(); break;
    }
  }

  page?.addEventListener('submit', submitForm);
  page?.addEventListener('click', clickAction);

  function searchOnEnter(event) {
    if (event.key !== 'Enter' || !event.target.matches('.gc-client-query, .gc-service-query')) return;
    event.preventDefault();
    event.target.closest('[data-client-picker]')?.querySelector('[data-gc=find-client]').click();
  }

  function bindDialog() {
    dialog.addEventListener('submit', submitForm);
    dialog.addEventListener('click', clickAction);
    dialog.addEventListener('keydown', searchOnEnter);
    dialog.addEventListener('input', event => {
      const form = event.target.form;
      if (form?.dataset.form === 'new') {
        const restriction = form.querySelector('[data-type-services]');
        restriction.hidden = !form.elements.restrictServices.checked;
        if (!restriction.hidden && event.target.name === 'restrictServices') void loadServices(form);
        if (event.target.matches('[data-category-toggle]')) {
          const group = event.target.closest('.gc-service-category').parentElement;
          group.querySelectorAll('[name=serviceId]').forEach(box => { box.checked = event.target.checked; });
        }
        if (event.target.matches('.gc-service-query, [name=serviceId], [data-category-toggle]')) {
          const list = restriction.querySelector('.gc-service-list');
          if (list.dataset.ready) filterServices(list, form.querySelector('.gc-service-query').value);
        }
        for (const selector of ['[data-type-fixed]', '[data-type-variable]', '[data-type-term]']) {
          form.querySelectorAll(selector).forEach(group => {
            group.hidden = group.dataset.typeTerm ? group.dataset.typeTerm !== form.elements.term.value
              : group.hasAttribute('data-type-variable') !== form.elements.variable.checked;
            group.querySelectorAll('input').forEach(input => { input.disabled = group.hidden; });
          });
        }
      }
    });
  }

  function reset(clearPending = false) {
    if (typeof resetCertificateBatch === 'function') resetCertificateBatch();
    revision++;
    modalRevision++;
    if (clearPending) pending.clear();
    if (mode === 'sell' && typeof stockSaleClearCertificate === 'function' && _stockSale.certificate) {
      stockSaleClearCertificate();
      stockEl('stockSaleModal').close();
    }
    current = draft = correction = saleContext = null;
    currentEvents = [];
    revealedCode = redeemCode = '';
    mode = null;
    reading = false;
    query = '';
    number = 1;
    tab = 'passes';
    types = [];
    saleTypes = [];
    if (!dialog) return;
    if (dialog.open) dialog.close();
    page.querySelector('.gc-search').reset();
    page.querySelector('.gc-content').replaceChildren();
    dialog.querySelector('.gc-modal').replaceChildren();
    page.querySelector('.gc-status').textContent = '';
    message('');
  }

  function mountClient(container, identify, activeOnly = false) {
    if (!container || !allowed()) return;
    let request = 0;
    let client;
    container.innerHTML = '<div class="gc-client-head"><h3>Сертификаты LoyalPro</h3>' +
      (canSell() ? button('client-sell', 'Продать сертификат') : '') + '</div><div class="gc-client-assets" aria-live="polite"></div>';
    const list = container.querySelector('.gc-client-assets');
    const active = token => allowed() && container.isConnected && container.contains(list) && token === request;
    const sale = container.querySelector('[data-gc=client-sell]');
    async function refresh() {
      const token = ++request;
      if (sale) sale.disabled = true;
      client = null;
      list.textContent = 'Загрузка…';
      try {
        const id = await identify();
        if (!active(token)) return;
        if (!id) {
          list.textContent = 'Клиент для локальных сертификатов не определён.';
          return;
        }
        const data = await call('POST', '/client', { id: Number(id) });
        if (!active(token)) return;
        client = data.client;
        const items = data.items.filter(item => !activeOnly || item.status === 'active');
        list.innerHTML = items.length ? '<ul>' + items.map(item =>
          '<li><strong>' + esc(item.title) + '</strong> · ' + esc(mask(item)) +
          (personal(item) && String(item.ownerClientId) !== String(client.id) ? ' · Приобретён в подарок' : '') + ' · ' + money(item.balance) +
          ' · ' + esc(date(item.expiresOn)) + ' ' + badge(item.status) + '</li>').join('') + '</ul>'
          : '<p class="gc-muted">' + (activeOnly ? 'Активных сертификатов нет.' : 'Сертификатов нет.') + '</p>';
      } catch {
        if (active(token)) list.textContent = 'Не удалось загрузить сертификаты.';
      } finally {
        if (sale && active(token)) sale.disabled = false;
      }
    }
    if (sale) sale.onclick = () => sell({ client, onSold: () => { if (active(request)) return refresh(); } });
    void refresh();
  }

  return { load, reset, sell, canSell, canView: allowed, mountClient };
})();

function loadCertificates() { return certificatesPage.load(); }
function resetCertificates(clearPending) { certificatesPage.reset(clearPending); }
