/* Finance document register and reports. All requests use the shared Bearer API. */
const fnReportState = {
  request: 0,
  tab: 'period',
  offset: 0,
  limit: 50,
  query: null,
  data: null
};
const fnReportTitles = {
  documents: 'Документы',
  period: 'Финансовый отчёт за период',
  report: 'Финансовый отчёт за период',
  pnl: 'P&L',
  day: 'Отчёт по кассе за день',
  'day-report': 'Отчёт по кассе за день',
  'day-summary': 'Финансовые показатели за день'
};
const fnReportEsc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[c]);
function fnReportsRender(tab = 'period') {
  const host = document.getElementById('finWorkspacePanel');
  if (!host) return;
  fnReportState.request++;
  fnReportState.tab = tab === 'report' ? 'period' : tab === 'day-report' ? 'day' : tab;
  fnReportState.offset = 0;
  const day = fnReportState.tab.startsWith('day');
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow'
  }).format(new Date());
  const from = day ? today : fnReportState.tab === 'pnl' ? fnReportTrailingYear(today) : today.slice(0, 8) + '01';
  host.innerHTML = `<section class="fn-reports"><h2>${fnReportEsc(fnReportTitles[tab] || 'Отчёт')}</h2><form id="fnReportForm" class="fn-report-filters">
    <label>С <input name="from" type="date" value="${from}" required></label><label>По <input name="to" type="date" value="${today}" required></label>
    <label>Группировка <select name="group"><option value="${fnReportState.tab === 'pnl' ? 'month' : 'day'}">${fnReportState.tab === 'pnl' ? 'По месяцам' : 'По дням'}</option><option value="article">По статьям</option><option value="account">По кассам</option><option value="method">По типу кассы</option><option value="staff">По сотрудникам</option><option value="position">По должностям</option></select></label>
    <label>Тип кассы <select name="method"><option value="">Все</option><option value="cash">Наличная</option><option value="card">Безналичная</option><option value="other">Другая</option></select></label>
    <label>Кассы <select name="accounts" multiple aria-label="Кассы"></select></label><label>Статья <select name="article"><option value="">Все</option></select></label>
    <label>Сотрудник <select name="staffIds"><option value="">Все</option></select></label><label>Товар <select name="goodIds"><option value="">Все</option></select></label><label>Услуга <select name="serviceIds"><option value="">Все</option></select></label>
    <label>Категория услуг <select name="category"><option value="">Все</option></select></label><label>Категория товаров <select name="goodCategory"><option value="">Все</option></select></label><label>Контрагент <select name="counterpartyId"><option value="">Все</option></select></label>
    ${fnReportState.tab === 'documents' ? '<label>Номер документа <input name="documentNumber" maxlength="200"></label><label>Содержимое <input name="contents" maxlength="200"></label><label>Тип документа <select name="kind"><option value="">Все</option><option value="visit_payment">Оплата визита</option><option value="goods_sale">Продажа товаров</option><option value="abonement_sale">Продажа абонементов</option><option value="manual_income">Приход</option><option value="manual_expense">Расход</option><option value="consumable">Расходные материалы</option><option value="receipt">Приход товаров</option><option value="writeoff">Списание товаров</option><option value="move">Перемещение</option><option value="inventory">Инвентаризация</option></select></label>' : ''}
    <button class="btn">Показать</button><button type="button" class="btn btn-sec" id="fnReportExport">Выгрузить в Excel</button></form>
    <p id="fnReportNote" class="fin-sub"></p><div id="fnReportSummary" class="fn-report-summary"></div><div id="fnReportResult" aria-live="polite"></div><div id="fnReportPager"></div><div id="fnReportDetail" aria-live="polite"></div><div id="fnReportVisits" aria-live="polite"></div></section>`;
  host.querySelector('form').addEventListener('submit', e => {
    e.preventDefault();
    fnReportState.offset = 0;
    fnReportRead();
  });
  host.querySelector('#fnReportExport').addEventListener('click', fnReportExport);
  host.querySelector('#fnReportResult').addEventListener('click', e => {
    const source = e.target.closest('[data-report-source]');
    if (source) fnReportOpenSource(source.dataset.reportSource, Number(source.dataset.reportId));
    const b = e.target.closest('[data-report-row]');
    if (b) fnReportDrilldown(Number(b.dataset.reportRow));
    const v = e.target.closest('[data-report-visit]');
    if (v && typeof finOpenVisit === 'function') finOpenVisit(Number(v.dataset.reportVisit));
  });
  host.querySelector('#fnReportDetail').addEventListener('click', e => {
    const page = e.target.closest('[data-report-detail-offset]');
    if (page) fnReportDrilldown(fnReportState.detailIndex, Number(page.dataset.reportDetailOffset));
    if (e.target.closest('[data-report-detail-export]')) fnReportExport('drilldown', fnReportState.detailQuery);
    const source = e.target.closest('[data-report-source]');
    if (source) fnReportOpenSource(source.dataset.reportSource, Number(source.dataset.reportId));
    const v = e.target.closest('[data-report-visit]');
    if (v && typeof finOpenVisit === 'function') finOpenVisit(Number(v.dataset.reportVisit));
  });
  host.querySelector('#fnReportVisits').addEventListener('click', e => {
    const page = e.target.closest('[data-report-visits-offset]');
    if (page) fnReportLoadVisits(Number(page.dataset.reportVisitsOffset));
    if (e.target.closest('[data-report-visits-export]')) fnReportExport('day-visits', fnReportState.query);
    const visit = e.target.closest('[data-report-visit]');
    if (visit && typeof finOpenVisit === 'function') finOpenVisit(Number(visit.dataset.reportVisit));
  });
  host.querySelector('#fnReportPager').addEventListener('click', e => {
    const b = e.target.closest('[data-report-offset]');
    if (b) {
      fnReportState.offset = Number(b.dataset.reportOffset);
      fnReportFetch();
    }
  });
  if (day) {
    const journalButton = document.createElement('button');
    journalButton.type = 'button';
    journalButton.className = 'btn btn-sec';
    journalButton.textContent = 'Открыть день в журнале';
    journalButton.onclick = () => fnReportOpenJournal(document.getElementById('fnReportForm').elements.from.value);
    host.querySelector('form').appendChild(journalButton);
  }
  fnReportLoadOptions();
  fnReportRead();
}
async function fnReportLoadOptions() {
  const request = fnReportState.request,
    form = document.getElementById('fnReportForm');
  const results = await Promise.allSettled([api('GET', '/api/finance/accounts'), api('GET', '/api/finance/references'), api('GET', '/api/finance/filter-options'), api('GET', '/api/finance/reports/options')]);
  if (!form.isConnected || request !== fnReportState.request && form !== document.getElementById('fnReportForm')) return;
  const add = (name, rows, label = 'name') => {
    if (!Array.isArray(rows)) return;
    form.elements[name].innerHTML += rows.map(r => `<option value="${fnReportEsc(r.id)}">${fnReportEsc(r[label])}</option>`).join('');
  };
  if (results[0].status === 'fulfilled') add('accounts', results[0].value.accounts, 'title');
  if (results[1].status === 'fulfilled') add('article', results[1].value.articles, 'title');
  if (results[3].status === 'fulfilled') {
    add('category', results[3].value.services);
    add('goodCategory', results[3].value.goods);
  }
  if (results[2].status === 'fulfilled') {
    const d = results[2].value;
    for (const [name, key] of [['staffIds', 'staff'], ['goodIds', 'goods'], ['serviceIds', 'services'], ['counterpartyId', 'counterparties']]) add(name, d[key]);
  }
}
function fnReportRead() {
  const form = document.getElementById('fnReportForm');
  if (!form) return;
  const q = new URLSearchParams();
  for (const [k, v] of new FormData(form)) if (v) q.append(k, v);
  q.set('accounts', Array.from(form.elements.accounts.selectedOptions).map(o => o.value).join(','));
  if (fnReportState.tab.startsWith('day')) {
    q.set('to', q.get('from'));
    form.elements.to.value = q.get('from');
  }
  fnReportState.query = q;
  fnReportFetch();
}
async function fnReportFetch() {
  const request = ++fnReportState.request,
    q = new URLSearchParams(fnReportState.query);
  q.set('offset', fnReportState.offset);
  q.set('limit', fnReportState.limit);
  const result = document.getElementById('fnReportResult');
  if (!result) return;
  result.textContent = 'Загрузка…';
  document.getElementById('fnReportDetail').innerHTML = '';
  try {
    const data = await api('GET', '/api/finance/reports/' + fnReportState.tab + '?' + q);
    if (request !== fnReportState.request || !result.isConnected) return;
    fnReportState.data = data;
    document.getElementById('fnReportNote').textContent = data.note || 'Документы по данным локального учёта. Отменённые документы сохраняются в истории.';
    if (fnReportState.tab === 'documents') {
      result.innerHTML = fnReportDocuments(data.rows);
      document.getElementById('fnReportSummary').textContent = 'Найдено: ' + data.total;
      document.getElementById('fnReportPager').innerHTML = `${fnReportState.offset ? `<button class="btn btn-sec" data-report-offset="${Math.max(0, fnReportState.offset - 50)}">Назад</button>` : ''} ${fnReportState.offset + 50 < data.total ? `<button class="btn btn-sec" data-report-offset="${fnReportState.offset + 50}">Вперёд</button>` : ''}`;
    } else {
      const s = data.summary || {};
      document.getElementById('fnReportSummary').textContent = `Приход: ${fnReportMoney(s.income)} · Расход: ${fnReportMoney(s.expense)} · Результат: ${fnReportMoney(s.net)}`;
      if (data.journalDaily) {
        const j = data.journalDaily;
        document.getElementById('fnReportSummary').textContent += ` · Выполнено: ${fnReportMoney(j.completedAmount)} · Записей на сумму: ${fnReportMoney(j.bookedAmount)} · Товаров: ${fnReportMoney(j.goodsAmount)} · Лояльность: ${fnReportMoney(j.loyaltyAmount)}`;
      }
      if (data.metrics) {
        const m = data.metrics;
        document.getElementById('fnReportSummary').textContent += ` · Клиентов: ${m.clients} · Записей: ${m.records} · Без клиента: ${m.anonymous} · Наличные: ${fnReportMoney(m.cash)} · Карта: ${fnReportMoney(m.card)} · Бонусы: ${fnReportMoney(m.bonus)} · Средняя оплата: ${m.averagePayment === null ? 'Нет данных' : fnReportMoney(m.averagePayment)} · Остаток на начало: ${m.openingBalance === null ? 'Нет данных' : fnReportMoney(m.openingBalance)} · На конец: ${m.closingBalance === null ? 'Нет данных' : fnReportMoney(m.closingBalance)}`;
      }
      if (data.journalDaily) {
        const refunds = document.createElement('div');
        refunds.textContent = 'Поступили в кассу — ' + fnReportMoney(data.journalDaily.total) +
          ' · Возвраты абонементов (справочно) — ' + fnReportMoney(data.journalDaily.abonementRefunds ?? 0);
        document.getElementById('fnReportSummary').appendChild(refunds);
      }
      result.innerHTML = '<div class="tw"><table class="fin-table"><thead><tr><th>Группа</th><th>Статья</th><th>Приход</th><th>Расход</th><th>Результат</th><th>Операций</th></tr></thead><tbody>' + data.rows.map((r, i) => `<tr><td><button class="btn btn-sec" data-report-row="${i}">${fnReportEsc(r.label || r.key)}</button></td><td>${fnReportEsc(r.articleTitle || r.article)}</td><td>${fnReportMoney(r.income)}</td><td>${fnReportMoney(r.expense)}</td><td>${fnReportMoney(r.net)}</td><td>${r.count}</td></tr>`).join('') + '</tbody></table></div>' + (data.rows.length ? '' : '<p>Нет операций за период.</p>');
    }
    if (fnReportState.tab.startsWith('day')) fnReportLoadVisits(0);
  } catch (e) {
    if (request === fnReportState.request && result.isConnected) result.textContent = e.message || 'Не удалось загрузить отчёт.';
  }
}
const fnReportMoney = v => new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB'
}).format(Number(v) || 0);
function fnReportDocuments(rows) {
  return '<div class="tw"><table class="fin-table"><thead><tr><th>Дата / документ</th><th>Получатель / плательщик</th><th>Статья / содержимое</th><th>Касса</th><th>Сумма</th><th>Статус</th><th>Визит</th></tr></thead><tbody>' + rows.map(r => `<tr><td>${fnReportEsc(r.date)}<br>${r.number ? `<button class="btn btn-sec" data-report-source="${fnReportEsc(r.number)}" data-report-id="${r.id}">${fnReportEsc(r.number)}</button>` : "—"}</td><td>${fnReportEsc(r.recipient)}</td><td>${fnReportEsc(r.article)}<details><summary>Содержимое</summary>${(r.items || []).map(i => fnReportEsc(i.title) + (i.quantity != null ? ' × ' + fnReportEsc(i.quantity) : '') + (i.amount != null ? ' · ' + fnReportMoney(i.amount) : '')).join('<br>') || 'Состав не указан'}<p>${fnReportEsc(r.comment)}</p></details></td><td>${fnReportEsc(r.account)}</td><td>${fnReportMoney(r.amount)}</td><td>${fnReportEsc(r.status)}</td><td>${r.visitId ? `<button class="btn btn-sec" data-report-visit="${r.visitId}">#${r.visitId}</button>` : '—'}</td></tr>`).join('') + '</tbody></table></div>' + (rows.length ? '' : '<p>Нет документов за период.</p>');
}
async function fnReportDrilldown(index, offset = 0) {
  const row = fnReportState.data?.rows[index];
  if (!row) return;
  const request = fnReportState.request,
    detailRequest = fnReportState.detailRequest = (fnReportState.detailRequest || 0) + 1,
    q = new URLSearchParams(fnReportState.query);
  q.set('key', row.key);
  q.set('group', fnReportState.data.group);
  q.set('month', row.month);
  q.set('article', row.article);
  q.set('limit', '50');
  q.set('offset', String(offset));
  fnReportState.detailIndex = index;
  fnReportState.detailQuery = q;
  const host = document.getElementById('fnReportDetail');
  host.textContent = 'Загрузка детализации…';
  try {
    const d = await api('GET', '/api/finance/reports/drilldown?' + q);
    if (request !== fnReportState.request || detailRequest !== fnReportState.detailRequest) return;
    host.innerHTML = '<h3>Операции</h3><button class="btn btn-sec" data-report-detail-export>Выгрузить детализацию в Excel</button>' + fnReportDocuments(d.rows) + `<p>Показано ${d.rows.length ? offset + 1 : 0}–${offset + d.rows.length} из ${d.total}.</p>` + (offset ? `<button class="btn btn-sec" data-report-detail-offset="${Math.max(0, offset - 50)}">Назад</button>` : '') + (offset + d.rows.length < d.total ? `<button class="btn btn-sec" data-report-detail-offset="${offset + 50}">Вперёд</button>` : '');
  } catch (e) {
    if (request === fnReportState.request && detailRequest === fnReportState.detailRequest) host.textContent = e.message;
  }
}
async function fnReportExport(mode, filters) {
  try {
    const report = typeof mode === 'string' ? mode : fnReportState.tab;
    const q = new URLSearchParams(filters || fnReportState.query);
    if (report.startsWith('day')) {
      const form = document.getElementById('fnReportForm');
      if (form) {
        q.set('from', form.elements.from.value);
        q.set('to', form.elements.to.value);
      }
    }
    const response = await fetch('/api/finance/reports/' + report + '/export.xlsx?' + q, {
      headers: {
        Authorization: 'Bearer ' + TOKEN
      }
    });
    if (!response.ok) {
      const d = await response.json();
      throw new Error(d.error || 'Ошибка выгрузки');
    }
    const url = URL.createObjectURL(await response.blob()),
      a = document.createElement('a');
    a.href = url;
    a.download = 'finance-' + report + '.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) {
    notify(e.message, 'err');
  }
}
function fnReportsLoad(tab) {
  fnReportsRender(tab);
}
function fnReportOpenJournal(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  navTo('journal');
  setTimeout(() => {
    const input = document.getElementById('jrDate');
    if (input) {
      input.value = date;
      input.dispatchEvent(new Event('change', {
        bubbles: true
      }));
    }
    if (typeof jrSummaryLoad === 'function') jrSummaryLoad(date);
  }, 700);
}
function fnReportOpenSource(number, id) {
  if (/^ST-\d+$/.test(number)) {
    navTo('stock');
    location.hash = '#stock/docs';
    setTimeout(() => {
      if (typeof stockOpenDocument === 'function') stockOpenDocument(Number(number.slice(3)));
    }, 500);
  } else if (Number.isSafeInteger(id) && id > 0 && typeof window.finOperationOpen === 'function') window.finOperationOpen(id);
}
function fnReportTrailingYear(today) {
  const date = new Date(today + 'T12:00:00Z'),
    month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
async function fnReportLoadVisits(offset = 0) {
  const request = fnReportState.request,
    visitsRequest = fnReportState.visitsRequest = (fnReportState.visitsRequest || 0) + 1,
    q = new URLSearchParams(fnReportState.query);
  q.set('limit', '50');
  q.set('offset', String(offset));
  const host = document.getElementById('fnReportVisits');
  if (!host) return;
  host.textContent = 'Загрузка записей…';
  try {
    const data = await api('GET', '/api/finance/reports/day-visits?' + q);
    if (request !== fnReportState.request || visitsRequest !== fnReportState.visitsRequest || !host.isConnected) return;
    host.innerHTML = '<h3>Детализация по записям</h3><button class="btn btn-sec" data-report-visits-export>Выгрузить записи в Excel</button><p>' + fnReportEsc(data.note) + '</p><div class="tw"><table class="fin-table"><thead><tr><th>Время / визит</th><th>Клиент</th><th>Сотрудник</th><th>Услуги</th><th>Стоимость</th><th>Скидка</th><th>К оплате</th><th>Оплачено деньгами</th><th>Лояльность</th><th>Способ оплаты</th></tr></thead><tbody>' + data.rows.map(r => `<tr><td>${fnReportEsc(r.visitAt)}<button class="btn btn-sec" data-report-visit="${r.id}">#${r.id}</button></td><td>${fnReportEsc(r.client)}</td><td>${fnReportEsc(r.staff)}</td><td>${fnReportEsc(r.contents)}</td><td>${fnReportMoney(r.gross)}</td><td>${fnReportMoney(r.discount)}</td><td>${fnReportMoney(r.payable)}</td><td>${fnReportMoney(r.paid)}</td><td>${fnReportMoney(r.loyalty)}</td><td>${fnReportEsc(r.method)}</td></tr>`).join('') + '</tbody></table></div>' + `<p>Показано ${data.rows.length ? offset + 1 : 0}–${offset + data.rows.length} из ${data.total}.</p>` + (offset ? `<button class="btn btn-sec" data-report-visits-offset="${Math.max(0, offset - 50)}">Назад</button>` : '') + (offset + data.rows.length < data.total ? `<button class="btn btn-sec" data-report-visits-offset="${offset + 50}">Вперёд</button>` : '');
  } catch (error) {
    if (request === fnReportState.request && visitsRequest === fnReportState.visitsRequest && host.isConnected) host.textContent = error.message;
  }
}
