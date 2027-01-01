// Journal toolbar: compact navigation, filters and popups.
const JR_TOOLBAR_STATUS_OPTIONS = [
  [0, 'Ожидание клиента'], [1, 'Клиент пришёл'], [-1, 'Клиент не пришёл'], [2, 'Клиент подтвердил'],
];
let jrSummaryRequest = 0;
const jrToolbarIcon = name => ({
  chevron: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
}[name] || '');
function jrToolbarSync() {
  const input = document.getElementById('jrDate'), label = document.getElementById('jrDateLabel');
  if (!input || !label || !input.value) return;
  const date = new Date(input.value + 'T12:00:00Z');
  const parts = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', weekday: 'long', timeZone: 'UTC' }).formatToParts(date);
  const value = key => parts.find(part => part.type === key)?.value || '';
  const mobile = typeof jrIsMobile === 'function' && jrIsMobile();
  label.textContent = `${value('day')} ${value('month')}${mobile ? '' : `, ${value('weekday')}`}`;
  const allStaff = document.getElementById('jrStaffFilter')?.querySelector?.('option[value=""]');
  if (allStaff) allStaff.textContent = mobile ? 'Все' : 'Все сотрудники';
  jrMobileWeekRender(input.value, mobile);
  jrMobileStockSync(mobile);
}
function jrSaleAllowed(kind) {
  if (kind === 'certificate') return typeof certificatesPage !== 'undefined' && certificatesPage.canSell();
  if (typeof stockSaleOpen !== 'function') return false;
  if (kind === 'abonement') return abonementAllows('sellAbonement');
  return typeof jrCanUseStock === 'function' && jrCanUseStock() &&
    typeof _navAllowed === 'function' && _navAllowed('stock');
}
function jrFirstSale() {
  return ['goods', 'abonement', 'certificate'].find(jrSaleAllowed);
}
function jrMobileStockSync(mobile) {
  let button = document.getElementById('jrMobileStock');
  const kind = jrFirstSale();
  if (!mobile || !kind) { if (button) button.hidden = true; return; }
  if (!button) {
    button = document.createElement('button');
    button.id = 'jrMobileStock';
    button.className = 'jr-mobile-stock';
    button.type = 'button';
    button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m7 8 2-5m8 5-2-5M4 8h16l-2 12H6L4 8Z"/><circle cx="18" cy="18" r="4"/><path d="M18 16v4m-2-2h4"/></svg>';
    document.getElementById('page-journal')?.appendChild(button);
  }
  const menu = kind !== 'certificate' && jrSaleAllowed('certificate');
  button.setAttribute('aria-label', menu ? 'Продажа' :
    { goods: 'Продажа товара', abonement: 'Продажа абонемента', certificate: 'Продажа сертификата' }[kind]);
  if (menu) {
    button.setAttribute('aria-controls', 'jrSalePopup');
    if (!button.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', 'false');
  } else {
    button.removeAttribute('aria-controls');
    button.removeAttribute('aria-expanded');
  }
  button.onclick = () => menu ? jrToolbarPopupToggle('sale', button) : jrOpenSale(kind, button);
  button.hidden = false;
}
// Calendar dates stay in UTC; a device's local timezone must not move a day.
function jrMobileWeekRender(selected, mobile) {
  let strip = document.getElementById('jrMobileWeek');
  if (!mobile) { if (strip) strip.hidden = true; return; }
  if (!strip) {
    strip = document.createElement('nav');
    strip.id = 'jrMobileWeek';
    strip.className = 'jr-mobile-week';
    strip.setAttribute('aria-label', 'Дни недели');
    document.getElementById('page-journal')?.appendChild(strip);
  }
  strip.hidden = false;
  const monday = new Date(selected + 'T12:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const labels = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
  strip.innerHTML = labels.map((label, index) => {
    const date = new Date(monday);
    date.setUTCDate(monday.getUTCDate() + index);
    const key = date.toISOString().slice(0, 10);
    const current = key === selected;
    const fullDate = date.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    return `<button type="button" class="jr-mobile-day${current ? ' is-selected' : ''}${index > 4 ? ' is-weekend' : ''}" data-jr-date="${key}"${key < document.getElementById('jrDate')?.min ? ' disabled' : ''} aria-label="${fullDate}"${current ? ' aria-current="date"' : ''}><span>${label}</span><b>${date.getUTCDate()}</b></button>`;
  }).join('');
  strip.querySelectorAll('[data-jr-date]').forEach(button => {
    button.onclick = () => {
      if (button.dataset.jrDate === document.getElementById('jrDate').value) return;
      jrToolbarPopupClose(false);
      document.getElementById('jrDate').value = button.dataset.jrDate;
      loadJournal();
    };
  });
}
function jrToolbarStep(value) {
  const step = Number(value);
  if (![5, 10, 15].includes(step)) return;
  if (typeof jrSetGridStep === 'function') jrSetGridStep(step);
  document.querySelectorAll('[data-jr-step]').forEach(el => { el.checked = Number(el.value) === step; });
  jrToolbarPopupClose(true);
}
function jrToolbarStatuses() {
  if (!journal.statusFilter) journal.statusFilter = new Set([0, 1, -1, 2]);
  const selected = Array.from(document.querySelectorAll('[data-jr-status]:checked')).map(el => Number(el.value));
  journal.statusFilter = new Set(selected.length ? selected : []);
  if (typeof jrRender === 'function') jrRender();
  return journal.statusFilter;
}
function jrRecordVisible(record) {
  const filter = journal.statusFilter;
  return !(filter instanceof Set) || filter.has(Number(record && record.attendance));
}
function jrToolbarPopupClose(restoreFocus = false) {
  document.querySelectorAll('.jr-toolbar-popup:not([hidden])').forEach(popup => { popup.hidden = true; });
  document.querySelectorAll('.jr-toolbar [aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
  const button = journal.toolbarPopupButton;
  button?.setAttribute?.('aria-expanded', 'false');
  journal.toolbarPopupButton = null;
  journal.toolbarPopupId = null;
  if (restoreFocus) button?.focus?.();
}
function jrToolbarPopupToggle(kind, button) {
  if (kind === 'summary' && button.disabled) return;
  const popup = document.getElementById(`jr${kind[0].toUpperCase()}${kind.slice(1)}Popup`);
  if (!popup) return;
  const opening = popup.hidden;
  jrToolbarPopupClose(false);
  if (!opening) return;
  if (kind === 'scale') jrToolbarScaleRender(popup);
  if (kind === 'status') jrToolbarStatusRender(popup);
  if (kind === 'summary' && !popup.textContent.trim()) jrSummaryRender();
  popup.hidden = false;
  const anchor = kind === 'sale' ? button.offsetLeft + button.offsetWidth - popup.offsetWidth : button.offsetLeft - 8;
  popup.style.left = kind === 'summary' ? 'auto' : `${Math.max(0, anchor)}px`;
  popup.style.right = kind === 'summary' ? '0' : 'auto';
  if (kind !== 'summary') {
    const box = popup.getBoundingClientRect();
    if (box.right > window.innerWidth) popup.style.left = `${Math.max(8, button.offsetLeft - box.width + button.offsetWidth)}px`;
    if (box.left < 0) popup.style.left = '8px';
  }
  journal.toolbarPopupButton = button;
  journal.toolbarPopupId = popup.id;
  button?.setAttribute('aria-expanded', 'true');
  const first = kind === 'sale' ? `[data-jr-sale="${jrFirstSale()}"]` : 'input,button,a[href]';
  popup.querySelector(first)?.focus();
}
function jrToolbarScaleRender(popup) {
  const current = Number(journal.gridStep) || (typeof jrGridStep === 'function' ? Number(jrGridStep()) : 15) || 15;
  popup.innerHTML = `<strong>Масштаб</strong>${[5, 10, 15].map(value => `<label><input type="radio" name="jr-grid-step" data-jr-step value="${value}" ${value === current ? 'checked' : ''}>${value} минут</label>`).join('')}`;
  popup.querySelectorAll('[data-jr-step]').forEach(input => { input.onchange = () => jrToolbarStep(input.value); });
}
function jrToolbarStatusRender(popup) {
  if (!(journal.statusFilter instanceof Set)) journal.statusFilter = new Set([0, 1, -1, 2]);
  popup.innerHTML = `<strong>Статусы</strong>${JR_TOOLBAR_STATUS_OPTIONS.map(([value, label]) => `<label><input type="checkbox" data-jr-status value="${value}" ${journal.statusFilter.has(value) ? 'checked' : ''}>${label}</label>`).join('')}`;
  popup.querySelectorAll('[data-jr-status]').forEach(input => { input.onchange = jrToolbarStatuses; });
  if (typeof jrIsMobile === 'function' && jrIsMobile()) jrToolbarMobileTools(popup);
}
function jrToolbarMobileTools(popup) {
  const actions = [
    ['jrScaleBtn', 'Масштаб'], ['jrMoreBtn', 'Поиск и другие действия'],
    ['jrSummaryBtn', 'Сводка за день'], ['jrScheduleAdd', 'Добавить сотрудника'],
    ['jrScheduleChanges', 'Изменения графика'], ['jrDispatch', 'Отправить в YClients'],
    ['jrReview', 'Сверить незавершённые операции'],
  ];
  const visible = actions.filter(([id]) => {
    const button = document.getElementById(id);
    return button && !button.hidden && !button.disabled;
  });
  popup.insertAdjacentHTML('beforeend', `<div class="jr-mobile-tools">${visible.map(([id, title]) => `<button type="button" class="btn btn-sec" data-jr-tool="${id}">${title}</button>`).join('')}</div>`);
  popup.querySelectorAll('[data-jr-tool]').forEach(proxy => {
    proxy.onclick = event => {
      event.stopPropagation();
      const original = document.getElementById(proxy.dataset.jrTool);
      if (!original || original.hidden || original.disabled) return;
      jrToolbarPopupClose(false);
      original.click();
      if (journal.toolbarPopupButton === original) {
        const sliders = document.getElementById('jrStatusBtn');
        original.setAttribute('aria-expanded', 'false');
        journal.toolbarPopupButton = sliders;
        sliders?.setAttribute('aria-expanded', 'true');
        const current = document.getElementById(journal.toolbarPopupId);
        if (!current?.querySelector('input,button,a[href]')) sliders?.focus?.();
      }
    };
  });
}
function jrSummaryRender(data) {
  const popup = document.getElementById('jrSummaryPopup'), total = document.getElementById('jrSummaryTotal');
  if (!popup) return;
  if (!data) { popup.innerHTML = '<p>Сводка будет доступна после подключения данных.</p>'; if (total) total.textContent = '—'; return; }
  if (data.loading) { popup.innerHTML = '<p>Загрузка сводки…</p>'; if (total) total.textContent = '—'; return; }
  if (data.error) { popup.innerHTML = `<p class="jr-summary-error">${jrToolbarEscape(data.error)}</p><button type="button" class="btn btn-sec jr-summary-retry" data-summary-retry>Повторить</button>`; popup.querySelector('[data-summary-retry]').onclick = () => jrSummaryLoad(data.date); if (total) total.textContent = '—'; return; }
  const services = [
    ['completedAmount', 'Выполнено на сумму', data.completedAmount, 'Стоимость услуг в визитах со статусом «Клиент пришёл».'],
    ['bookedAmount', 'Записей на сумму', data.bookedAmount, 'Сумма к оплате по всем неудалённым записям дня, включая неявки.'],
  ];
  const rows = data.scoped ? services : [
    ['total', 'Поступили в кассу', data.total, 'Поступления за день с учётом товаров. Возвраты абонементов показаны отдельно.'],
    ['cash', 'Оплата наличными', data.cash, 'Подтверждённые оплаты наличными. Возвраты абонементов показаны отдельно.'],
    ['cashless', 'Оплата безналичными', data.cashless, 'Подтверждённые безналичные оплаты. Возвраты абонементов показаны отдельно.'],
    ...services,
    ['loyaltyAmount', 'Лояльность на сумму', data.loyaltyAmount, 'Стоимость услуг, оплаченных абонементами, учитывается на дату визита. Списанные бонусы учитываются за вычетом возвратов.'],
    ['abonementRefunds', 'Возвраты абонементов', data.abonementRefunds ?? 0, 'Справочно. Возвраты уменьшают доход исходной продажи в финансовых отчётах.'],
    ['goodsAmount', 'Товаров на сумму', data.goodsAmount, 'Подтверждённые продажи товаров; входят в общую сумму поступлений.'],
  ];
  if (!data.scoped && data.otherAmount !== null && data.otherAmount !== undefined && Number.isFinite(Number(data.otherAmount)) && Number(data.otherAmount) !== 0) rows.push(['otherAmount', 'Прочие поступления', data.otherAmount, 'Денежные операции с прочим способом оплаты; входят в поступления.']);
  const clients = data.clientCount === null || data.clientCount === undefined || data.clientCount === '' ? null : (Number.isFinite(Number(data.clientCount)) ? Math.max(0, Number(data.clientCount)) : null);
  function row([key, label, value, hint], footer = false) {
    const report = ['bookedAmount','completedAmount','loyaltyAmount'].includes(key);
    const enabled = typeof finCan === 'function' && finCan(report ? 'reports' : 'view')
      && !(key === 'loyaltyAmount' && window.financeGrants?.accountRestricted)
      && /^\d{4}-\d{2}-\d{2}$/.test(data.date) && jrToolbarMoney(value) !== '—';
    const title = enabled ? `<a href="#finance/operations/day/${data.date}/${key}">${label}</a>` : label;
    const info = hint ? ` <i class="jr-summary-info" title="${jrToolbarEscape(hint)}" aria-label="${jrToolbarEscape(hint)}">i</i>` : '';
    return `<div class="${footer ? 'jr-summary-total' : ''} ${enabled ? 'jr-summary-link' : ''}"><span>${title}${info}</span><b>${jrToolbarMoney(value)}</b></div>`;
  }
  popup.innerHTML = `<strong>${jrToolbarDate(data.date || 'За день')}</strong>${clients == null ? '' : `<span class="jr-summary-clients">${clients} клиентов</span>`}${data.scoped ? '<small>Только доступные сотрудники</small>' : ''}${rows.map(item => row(item)).join('')}${data.scoped ? '' : row(['total', 'Всего за день', data.total], true)}${!data.scoped && Number(data.pendingCount) > 0 ? `<small class="jr-summary-pending">Ожидают подтверждения: ${Math.max(0, Number(data.pendingCount))}</small>` : ''}`;
  popup.querySelectorAll('.jr-summary-link a').forEach(link => {
    link.onclick = () => jrToolbarPopupClose(false);
  });
  if (total) total.textContent = jrToolbarMoney(data.scoped ? data.bookedAmount : data.total).replace(/\s₽$/, '');
}
function jrToolbarMoney(value) {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return '—';
  return `${Number(value).toLocaleString('ru-RU')} ₽`;
}
function jrToolbarDate(value) {
  const match = /^\d{4}-\d\d-(\d\d)$/.exec(String(value || ''));
  if (!match) return jrToolbarEscape(value || 'За день');
  const date = new Date(`${value}T12:00:00Z`);
  return jrToolbarEscape(date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' }));
}
function jrToolbarEscape(value) { return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
async function jrOpenSale(kind, button) {
  if (!jrSaleAllowed(kind) || button.disabled) return;
  jrToolbarPopupClose(true);
  button.disabled = true;
  try {
    if (kind === 'certificate') {
      await certificatesPage.sell({ onSold: () => jrSummaryLoad() });
      return;
    }
    await stockSaleOpen({ kind, fromJournal: true });
    if (!document.getElementById('stockSaleModal')?.open) notify('Не удалось открыть продажу. Попробуйте ещё раз.', 'err');
  } finally {
    button.disabled = false;
  }
}
function jrToolbarSummarySync() {
  const trigger = document.getElementById('jrSummaryBtn');
  const visible = !!journal.data && jrShowStats();
  if (trigger) trigger.hidden = trigger.disabled = !visible;
  if (!visible) {
    ++jrSummaryRequest;
    const popup = document.getElementById('jrSummaryPopup');
    if (popup) { popup.hidden = true; popup.innerHTML = ''; }
    trigger?.setAttribute?.('aria-expanded', 'false');
    const total = document.getElementById('jrSummaryTotal');
    if (total) total.textContent = '—';
  }
  const button = document.getElementById('jrSummaryPlus');
  if (!button) return;
  const sale = Boolean(jrFirstSale());
  document.getElementById('jrSalePopup')?.querySelectorAll('[data-jr-sale]').forEach(item => {
    item.style.display = jrSaleAllowed(item.dataset.jrSale) ? '' : 'none';
  });
  const booking = typeof jrCanCreateAppointment === 'function' && jrCanCreateAppointment();
  button.hidden = !sale && !booking;
  button.disabled = !sale && (!booking || !journal.data?.staff?.length);
  button.title = sale ? 'Продажа' : 'Новая запись';
  button.setAttribute?.('aria-label', button.title);
  if (!sale && journal.toolbarPopupId === 'jrSalePopup') jrToolbarPopupClose(false);
  button.onclick = () => {
    if (jrFirstSale()) jrToolbarPopupToggle('sale', button);
    else if (jrCanCreateAppointment()) jrForm();
  };
}
async function jrSummaryLoad(date) {
  if (typeof jrShowStats === 'function' && !jrShowStats()) return;
  const selected = String(date || document.getElementById('jrDate')?.value || '');
  const request = ++jrSummaryRequest;
  jrSummaryRender({ loading: true, date: selected });
  try {
    const data = await jrApi(`day-summary?${new URLSearchParams({ date: selected })}`);
    const current = String(document.getElementById('jrDate')?.value || '');
    if (request !== jrSummaryRequest || current !== selected) return;
    if (String(data?.date || '') !== selected) {
      jrSummaryRender({ error: 'Сводка пришла для другой даты. Повторите загрузку.', date: selected });
      return;
    }
    jrSummaryRender(data);
  } catch (error) {
    const current = String(document.getElementById('jrDate')?.value || '');
    if (request !== jrSummaryRequest || current !== selected) return;
    jrSummaryRender({ error: error?.message || 'Не удалось загрузить сводку.', date: selected });
  }
}
function jrToolbarInit() {
  if (!(journal.statusFilter instanceof Set)) journal.statusFilter = new Set([0, 1, -1, 2]);
  jrToolbarSync();
  jrSummaryRender();
  jrToolbarSummarySync();
  if (typeof document.addEventListener !== 'function') return;
  document.getElementById('jrSalePopup')?.querySelectorAll('[data-jr-sale]').forEach(item => {
    item.onclick = () => jrOpenSale(item.dataset.jrSale, journal.toolbarPopupButton || document.getElementById('jrSummaryPlus'));
  });
  document.addEventListener('click', event => {
    const button = journal.toolbarPopupButton;
    const popup = button && document.getElementById(journal.toolbarPopupId || button.getAttribute('aria-controls'));
    if (button && !button.contains(event.target) && !popup?.contains(event.target)) jrToolbarPopupClose(false);
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') jrToolbarPopupClose(true); });
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', jrToolbarInit, { once: true });
  else jrToolbarInit();
}
