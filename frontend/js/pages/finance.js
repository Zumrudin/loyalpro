// ── FINANCE PAGE: «Финансы» — финансовые операции салона ───────────────────
// Данные: GET /api/finance/operations (таблица finance_operations: оплаты визитов, отмены,
// бонусы, кассовые операции YClients; owner/admin). Страница ТОЛЬКО читает.
// Зависимости: api(), notify(), TOKEN, navTo(). Разметка рисуется в #page-finance при первом заходе.
// Всё из данных клиентов/названий экранируется finEsc() и в тексте, и в атрибутах.

const FIN_KIND = {
  visit_payment: 'Оплата визита', payment_reversal: 'Отмена оплаты', bonus_redemption: 'Списание бонусов',
  bonus_accrual: 'Начисление бонусов', bonus_adjustment: 'Корректировка бонусов', bonus_opening: 'Входящий остаток бонусов',
  goods_sale: 'Продажа товаров', certificate_sale: 'Продажа сертификата', abonement_sale: 'Продажа абонемента',
  deposit: 'Депозит', other_income: 'Прочий приход', other_expense: 'Прочий расход', manual_income: 'Ручной приход', manual_expense: 'Ручной расход',
};
const FIN_METHOD = { cash: 'Наличные', card: 'Карта', bonus: 'Бонусы', other: 'Другое' };
const FIN_STATUS = {
  queued: 'В очереди (не отправлено в YClients)', sending: 'Передаётся', confirmed: 'Проведено',
  cancelled: 'Отменено', failed: 'Ошибка',
};
const FIN_STATUS_SHORT = { queued: 'В очереди', sending: 'Передаётся', confirmed: 'Проведено', cancelled: 'Отменено', failed: 'Ошибка' };
const FIN_ORIGIN = { journal: 'Журнал', yclients: 'YClients', loyalpro: 'LoyalPro', staff: 'Вручную', backfill: 'Перенос истории', opening: 'Входящий остаток' };
const FIN_PAGE_SIZES = [25, 50, 100];


const finState = { built: false, preset: 'recent-month', from: '', to: '', kind: '', method: '', account: '', status: '', cancellation: 'active', clientSearch: '', q: '',
  articleId: '', counterpartyId: '', staffId: '', documentNumber: '', goodId: '', serviceId: '', limit: 25,
  clientId: '', clientName: '', offset: 0, total: 0, req: 0, timer: null,
  optionsReq: 0, optionsTimer: null, disc: null, discOpen: false, discReq: 0 };

function finEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const finYmd = d => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(d);
function finCan(action) {
  if (typeof ME === 'undefined' || !ME) return false;
  if (ME.role === 'owner') return true;
  if (window.financeGrants?.actions) return window.financeGrants.actions.includes(action);
  return ME.role === 'admin';
}
function finPresetRange(p, now = new Date()) {
  const to = finYmd(now);
  if (p === 'last-month') {
    const end = new Date(Date.parse(to.slice(0,8) + '01T12:00:00Z') - 86400000).toISOString().slice(0,10);
    return { from:end.slice(0,8) + '01',to:end };
  }
  if (p === 'recent-month') {
    const earlier = finPresetRange('last-month',now);
    const day = Math.min(Number(to.slice(8)),Number(earlier.to.slice(8)));
    return { from:earlier.from.slice(0,8) + String(day).padStart(2,'0'),to };
  }
  if (p === 'today') return { from: to, to };
  if (p === 'week') {
    const start = new Date(to + 'T12:00:00Z');
    start.setUTCDate(start.getUTCDate() - 6);
    return { from: start.toISOString().slice(0, 10), to };
  }
  return { from: to.slice(0, 8) + '01', to };
}
const finRu = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? `${m[3]}.${m[2]}.${m[1]}` : '—'; };
const finNum = n => Math.abs(Number(n) || 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
function finAmount(r) {
  if (r.contribution != null) {
    const original = r.originalAmount ?? r.amount;
    return `<strong>${finDayMoney(r.contribution)}</strong>` +
      (original !== r.contribution ? `<br><span class="fin-sub">Операция ${finDayMoney(original)}</span>` : '');
  }
  const v = Number(r.amount) || 0;
  if (r.passRefund && r.kind === 'payment_reversal')
    return `<span>Возврат ${finNum(r.passRefund)} ₽</span><br><span class="fin-sub">Справочно</span>`;
  if (r.passRefund && r.kind === 'abonement_sale')
    return `<strong>${finNum(v)} ₽</strong><br><span class="fin-sub">${v === 0 ? 'Полный возврат' : 'Частичный возврат'}<br>Оплачено ${finNum(r.originalAmount)} ₽<br>Возвращено ${finNum(r.passRefund)} ₽</span>`;
  const unit = r.method === 'bonus' ? ' Б' : ' ₽';
  const cls = v < 0 ? 'fin-neg' : 'fin-pos';
  const sign = v < 0 ? '−' : '+';
  return `<span class="${cls}${r.status === 'cancelled' || r.status === 'failed' ? ' fin-dim' : ''}">${sign}${finNum(v)}${unit}</span>`;
}
function finTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
}

function finBuild() {
  const el = document.getElementById('page-finance');
  if (!el) return false;
  const opt = (map, all) => `<option value="">${all}</option>` + Object.entries(map).map(([k, v]) => `<option value="${finEsc(k)}">${finEsc(v)}</option>`).join('');
  el.innerHTML = `
    <div class="bc-head fin-head">
      <div><div class="fin-breadcrumb">Финансы</div><h1 class="bc-head-title">Финансовые операции</h1><div class="bc-head-sub" id="finRangeLbl"></div></div>
      <div class="fin-head-actions"><button class="btn btn-sec btn-sm" type="button" id="finExport">Скачать CSV</button>
      <button class="btn btn-pri" type="button" id="finNewPayment">＋ Новый платёж</button><button class="btn btn-sec" type="button" id="finTransfer">Перевод</button></div>
    </div>
    <div id="finDayFilter" class="fin-day-filter" hidden></div>
    <form class="fin-filter-form" id="finFilterForm">
      <div class="fin-filters">
        <label class="fin-date"><span>С</span><input type="date" id="finFrom" aria-label="С"></label>
        <label class="fin-date"><span>По</span><input type="date" id="finTo" aria-label="По"></label>
        <select id="finFlow" aria-label="Вид платежа">${opt({income:'Доходы',expense:'Расходы',transfer:'Переводы'},'Все виды платежей')}</select>
        <select id="finCounterparty" aria-label="Контрагент"><option value="">Контрагент не выбран</option></select>
        <select id="finAccount" aria-label="Касса"><option value="">Выберите кассу</option></select>
        <select id="finArticle" aria-label="Статья платежа"><option value="">Статья платежа не выбрана</option></select>
        <select id="finEmployee" aria-label="Сотрудник"><option value="">Сотрудник не выбран</option></select>
        <select id="finStatus" aria-label="Статус"><option value="active">Не отменённые</option><option value="cancelled">Отменённые</option><option value="all">Все операции</option></select>
        <div class="fin-client-filter"><input type="search" id="finQ" placeholder="Поиск клиента (имя или телефон)" maxlength="100" aria-label="Поиск клиента" autocomplete="off"><div id="finClientChoices" hidden></div></div>
        <input type="search" id="finDocument" placeholder="Поиск по номеру документа" maxlength="100" aria-label="Номер документа">
        <select id="finGoods" aria-label="Товары"><option value="">Выберите товары…</option></select>
        <select id="finService" aria-label="Услуги"><option value="">Выберите услуги…</option></select>
      </div>
      <div class="fin-filter-footer">
        <button type="button" class="btn btn-sec" id="finLastMonth">Прошлый месяц</button>
        <label class="fin-page-size"><select id="finPageSize" aria-label="Платежей на странице">${FIN_PAGE_SIZES.map(n => `<option value="${n}">${n}</option>`).join('')}</select> платежей на странице</label>
        <details class="fin-more"><summary>Дополнительные фильтры</summary><div><div class="fin-reference-search"><label for="finReferenceSearch">Поиск в справочниках</label><input type="search" id="finReferenceSearch" maxlength="100" placeholder="Сотрудники, товары, услуги, контрагенты"><span id="finReferenceNote" role="status"></span></div><select id="finMethod" aria-label="Способ оплаты">${opt(FIN_METHOD,'Все способы оплаты')}</select><select id="finKind" aria-label="Тип операции">${opt(FIN_KIND, 'Все типы операций, включая бонусы')}</select></div></details>
        <button type="submit" class="btn btn-sec" id="finApply">Показать</button>
      </div>
    </form>
    <div id="finFound" class="fin-found" aria-live="polite"></div>
    <div class="fin-chip-row" id="finChips"></div>
    <div class="card" style="padding:0"><div class="tw"><table class="fin-table">
      <thead><tr><th>Дата</th><th>№ док-та</th><th>Получатель/Плательщик</th><th>Назначение</th><th>Касса</th><th>Комментарий</th><th>Автор</th><th style="text-align:right">Сумма</th><th>Остаток в кассе</th><th>Услуга/Товар</th><th>Визит</th></tr></thead>
      <tbody id="finBody"><tr><td colspan="11" class="empty">Загрузка…</td></tr></tbody>
    </table></div></div>
    <div class="fin-pager" id="finPager"></div>
    <div class="fin-tiles" id="finTiles"></div>
    <form id="finOpening" hidden><label>Дата начального остатка (00:00 МСК) <input name="date" type="date" required></label>
      <label>Общий остаток филиала, ₽ <input name="amount" type="number" step="0.01" required></label>
      <button class="btn btn-sec">Сохранить начальный остаток</button></form>
    <div class="fin-disc" id="finDisc" style="display:none"></div>`;

  window.financeWorkspaceNav?.(el);
  el.querySelector('#finTransfer').addEventListener('click', () => window.finCashboxesTransfer?.());
  el.querySelector('#finLastMonth').addEventListener('click', () => {
    const range = finPresetRange('last-month');
    el.querySelector('#finFrom').value = range.from;
    el.querySelector('#finTo').value = range.to;
    finReadFilters(true);
  });
  el.querySelector('#finOpening').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const { date, amount } = form.elements;
    if (!confirm(`Зафиксировать остаток филиала ${amount.value} ₽ на начало ${date.value} по Москве?`)) return;
    try {
      await api('POST', '/api/finance/branch-opening', { date: date.value, amount: amount.value });
      await finFetch();
    } catch (error) { notify(error.message, 'err'); }
  });
  el.querySelector('#finFilterForm').addEventListener('submit', e => { e.preventDefault(); finReadFilters(true); });
  el.querySelector('#finNewPayment').addEventListener('click', () => {
    if (typeof window.finPaymentOpen === 'function') window.finPaymentOpen();
    else notify('Форма платежа недоступна. Обновите страницу.', 'err');
  });
  el.querySelector('#finReferenceSearch').addEventListener('input', e => {
    clearTimeout(finState.optionsTimer);
    finState.optionsTimer = setTimeout(() => finLoadFilterOptions(e.target.value.trim(), false), 250);
  });
  el.querySelector('#finExport').hidden = !finCan('export');
  el.querySelector('#finNewPayment').hidden = !finCan('manual');
  el.querySelector('#finTransfer').hidden = !finCan('transfer');
  const input = el.querySelector('#finQ');
  const options = el.querySelector('#finClientChoices');
  input.addEventListener('input', () => {
    finState.draftClient = null;
    clearTimeout(finState.clientTimer);
    const q = input.value.trim(), request = (finState.clientSearchReq || 0) + 1;
    finState.clientSearchReq = request;
    options.hidden = true;
    if (q.length < 2) return;
    finState.clientTimer = setTimeout(async () => {
      try {
        const data = await api('GET','/api/finance/recipients?' + new URLSearchParams({ type:'client',q }));
        if (finState.clientSearchReq !== request) return;
        options.replaceChildren();
        for (const row of data.rows.slice(0,10)) {
          const button = document.createElement('button');
          button.type = 'button'; button.textContent = row.name;
          button.onclick = () => {
            ++finState.clientSearchReq;
            finState.draftClient = row;
            input.value = row.name; options.hidden = true;
          };
          options.append(button);
        }
        options.hidden = !options.childElementCount;
      } catch (_) { /* The journal still accepts a text search. */ }
    },180);
  });
  input.addEventListener('keydown', event => { if (event.key === 'Escape') options.hidden = true; });
  el.querySelector('#finExport').addEventListener('click', finExport);
  el.querySelector('#finBody').addEventListener('click', finBodyClick);
  el.querySelector('#finChips').addEventListener('click', e => {
    if (e.target.closest('[data-fin-clear-client]')) { finState.clientId = ''; finState.clientName = ''; finState.clientSearch = ''; finState.draftClient = null; el.querySelector('#finQ').value = ''; finState.offset = 0; finFetch(); }
  });
  el.querySelector('#finDisc').addEventListener('click', e => {
    if (e.target.closest('[data-fin-disc-toggle]')) { finState.discOpen = !finState.discOpen; finRenderDisc(); }
  });
  el.querySelector('#finPager').addEventListener('click', e => {
    const b = e.target.closest('[data-fin-off]');
    if (b && !b.disabled) { finState.offset = Math.max(0, Number(b.dataset.finOff)); finFetch(); }
  });
  return true;
}

function finReadFilters(reset) {
  let from = document.getElementById('finFrom').value, to = document.getElementById('finTo').value;
  document.getElementById('finClientChoices').hidden = true;
  if (!from || !to) ({ from,to } = finPresetRange('recent-month'));
  document.getElementById('finFrom').value = from;
  document.getElementById('finTo').value = to;
  if (from > to) { notify('Начало периода позже конца', 'err'); return; }
  if ((Date.parse(to) - Date.parse(from)) / 864e5 + 1 > 366) { notify('Период не больше 366 дней', 'err'); return; }
  finState.from = from; finState.to = to;
  const fields = { flow:'finFlow', kind: 'finKind', method: 'finMethod', account: 'finAccount', cancellation: 'finStatus', clientSearch: 'finQ',
    articleId: 'finArticle', counterpartyId: 'finCounterparty', staffId: 'finEmployee', documentNumber: 'finDocument', goodId: 'finGoods', serviceId: 'finService' };
  for (const [key, id] of Object.entries(fields)) finState[key] = document.getElementById(id).value.trim();
  const limit = Number(document.getElementById('finPageSize').value);
  finState.limit = FIN_PAGE_SIZES.includes(limit) ? limit : 25;
  finState.clientId = finState.draftClient ? String(finState.draftClient.id) : '';
  finState.clientName = finState.draftClient?.name || '';
  if (reset) finState.offset = 0;
  finFetch();
}
function finQuery(extra) {
  const p = new URLSearchParams({ from: finState.from, to: finState.to });
  if (finState.summaryKey) p.set('summaryKey', finState.summaryKey);
  else for (const k of ['flow', 'kind', 'method', 'account', 'status', 'q', 'clientId', 'clientSearch', 'cancellation', 'articleId', 'counterpartyId', 'staffId', 'documentNumber', 'goodId', 'serviceId']) if (finState[k] && (k !== 'clientSearch' || !finState.clientId)) p.set(k, finState[k]);
  for (const [k, v] of Object.entries(extra || {})) p.set(k, v);
  return p;
}

async function loadFinance() {
  if (!finState.built) finState.built = finBuild();
  if (!finState.built) return;
  const arg = location.hash.split('/').slice(1).join('/');
  window.financeShowRoute?.(arg, true);
  if (!finDayRoute(arg)) finLoadList();
}

function finLoadList() {
  if (!finState.from) { const r = finPresetRange(finState.preset === 'custom' ? 'month' : finState.preset); finState.from = r.from; finState.to = r.to; }
  document.getElementById('finFrom').value = finState.from;
  document.getElementById('finTo').value = finState.to;
  if (finCan('view') || finCan('export')) { finLoadAccounts(); finLoadFilterOptions(); }
  if (finCan('view')) { finLoadDisc(); finFetch(); }
}

async function finLoadAccounts() {
  try {
    const d = await api('GET', '/api/finance/accounts');
    const sel = document.getElementById('finAccount');
    if (!sel || !d || !Array.isArray(d.accounts)) return;
    const cur = finState.account;
    sel.innerHTML = '<option value="">Все кассы</option>' + d.accounts.map(a => {
      const v = a.id != null ? String(a.id) : String(a.title);
      return `<option value="${finEsc(v)}"${v === cur ? ' selected' : ''}>${finEsc(a.title)}</option>`;
    }).join('');
  } catch (e) { /* фильтр кассы необязателен */ }
}

async function finLoadFilterOptions(q = '', includeArticles = true) {
  const request = ++finState.optionsReq;
  const fill = (id, rows, valueKey = 'id', labelKey = 'name') => {
    const el = document.getElementById(id);
    if (!el || !Array.isArray(rows)) return;
    const current = el.value, first = el.options[0].outerHTML;
    const selected = current && !rows.some(row => String(row[valueKey]) === current) ? el.selectedOptions[0]?.outerHTML || '' : '';
    el.innerHTML = first + selected + rows.map(row => `<option value="${finEsc(row[valueKey])}">${finEsc(row[labelKey])}</option>`).join('');
    el.value = current;
  };
  const results = await Promise.allSettled([includeArticles ? api('GET', '/api/finance/references?includeArchived=1') : Promise.resolve(null), api('GET', '/api/finance/filter-options?' + new URLSearchParams({ q }))]);
  if (request !== finState.optionsReq) return;
  if (results[0].status === 'fulfilled' && results[0].value) fill('finArticle', results[0].value.articles, 'id', 'title');
  if (results[1].status === 'fulfilled') {
    const data = results[1].value;
    const truncated = data.truncated === true || Object.values(data.truncated || {}).some(Boolean);
    document.getElementById('finReferenceNote').textContent = truncated ? 'Показаны первые 500 совпадений. Уточните поиск.' : '';
    for (const [id, key] of [['finEmployee', 'staff'], ['finGoods', 'goods'], ['finService', 'services'], ['finCounterparty', 'counterparties']]) fill(id, data[key]);
  }
  if (results.some(result => result.status === 'rejected')) notify('Не удалось загрузить часть фильтров. Обновите раздел.', 'err');
}

async function finFetch() {
  if (!finCan('view')) return;
  const my = ++finState.req;
  const body = document.getElementById('finBody');
  if (!body) return;
  document.getElementById('finRangeLbl').textContent = `${finRu(finState.from)} — ${finRu(finState.to)}`;
  try {
    const d = await api('GET', '/api/finance/operations?' + finQuery({ limit: finState.limit, offset: finState.offset }));
    if (my !== finState.req) return;   // ответ устаревшего запроса
    finState.total = d.total || 0;
    document.getElementById('finFound').textContent = `Найдено: ${finState.total}`;
    if (finState.summaryKey) {
      document.getElementById('finFound').textContent =
        `${d.scoped ? 'Только доступные операции · ' : ''}Найдено: ${finState.total} · Итого по сводке: ${finDayMoney(d.contributionTotal)}`;
    } else finRenderTiles(d.summary || {});
    finRenderRows(d.rows || []);
    finRenderPager();
    finRenderChips();
  } catch (e) {
    if (my !== finState.req) return;
    body.innerHTML = `<tr><td colspan="11" class="empty">${finEsc(e.message || 'Не удалось загрузить')}</td></tr>`;
    notify(e.message || 'Не удалось загрузить финансовые операции', 'err');
  }
}

function finRenderTiles(s) {
  const t = (label, val, unit, cls, hint) => `<div class="sc fin-tile" title="${finEsc(hint)}"><div class="sl">${finEsc(label)}</div><div class="sv ${cls}">${finNum(val)}<span class="fin-unit"> ${unit}</span></div></div>`;
  document.getElementById('finOpening').hidden = s.branchBalance != null || typeof ME === 'undefined' || ME?.role !== 'owner';
  document.getElementById('finTiles').innerHTML =
    `<div class="sc fin-tile"><div class="sl">Общий остаток филиала</div><div class="sv">${s.branchBalance == null ? 'Нет данных' : (s.branchBalance < 0 ? '−' : '') + finNum(s.branchBalance) + ' ₽'}</div></div>` +
    t('Приход', s.income, '₽', 'fin-pos', 'Доход за вычетом возвратов абонементов по дате продажи') +
    t('Расход / возврат', s.expense, '₽', 'fin-neg', 'Расходы и возвраты, кроме возвратов абонементов') +
    t('Бонусов списано', s.bonusRedeemed, 'Б', '', 'Списание бонусов за вычетом возвратов, включая ещё не отправленное') +
    t('Бонусов начислено', s.bonusAccrued, 'Б', '', 'Кэшбэк, подарки и корректировки, включая ещё не отправленное') +
    `<div class="sc fin-tile" title="Операции журнала, которые ещё не проведены в YClients"><div class="sl">Не отправлено в YClients</div><div class="sv${(s.queued || 0) > 0 ? ' fin-warn' : ''}">${Number(s.queued) || 0}<span class="fin-unit"> оп.</span></div></div>`;
}

function finRenderRows(rows) {
  const body = document.getElementById('finBody');
  if (!rows.length) { body.innerHTML = '<tr><td colspan="11" class="empty">Операций за период нет</td></tr>'; return; }
  body.innerHTML = rows.map(r => {
    const visit = r.yclientsRecordId
      ? `<a href="#journal" class="fin-visit" data-rec="${finEsc(r.yclientsRecordId)}" title="Открыть визит в журнале">#${finEsc(r.yclientsRecordId)}</a>`
      : (r.outboxId ? `<a href="#journal" class="fin-visit" data-rec="${finEsc(-r.outboxId)}" title="Новая запись в очереди журнала">очередь №${finEsc(r.outboxId)}</a>` : '—');
    const client = r.clientId
      ? `<a href="#clients" class="fin-client" data-cid="${finEsc(r.clientId)}" data-cname="${finEsc(r.clientName || '')}"><strong>${finEsc(r.clientName || 'Без имени')}</strong></a><br><span class="fin-sub">${finEsc(r.clientPhone || '')}</span>`
      : '<span class="fin-sub">—</span>';
    const recipient = r.recipientName ? finEsc(r.recipientName) : client;
    const sale = ['goods_sale', 'certificate_sale', 'abonement_sale'].includes(r.kind);
    const detail = `<details class="fin-operation-detail"><summary>${finEsc(FIN_STATUS_SHORT[r.status] || r.status)}</summary><p>${finEsc(r.transferId ? 'Перевод между кассами' : FIN_KIND[r.kind] || r.kind)}</p><p>${finEsc(FIN_METHOD[r.method] || r.method || '—')} · ${finEsc(FIN_ORIGIN[r.origin] || r.origin)}</p></details>`;
    const items = Array.isArray(r.items) && r.items.length ? r.items.map(i => finEsc(i.title || '—')).join('<br>')
      : r.kind === 'goods_sale' ? '<span class="fin-sub">Название товара недоступно</span>' : '—';
    const visitDate = r.visitAt ? new Date(r.visitAt) : null;
    const visitTime = visitDate && !isNaN(visitDate) ? `${finRu(finYmd(visitDate))} ${finTime(r.visitAt)}` : '';
    const balance = r.balanceComplete && r.balance != null ? `${Number(r.balance) < 0 ? '−' : ''}${finNum(r.balance)} ₽` : '<span class="fin-sub" title="Недостаточно данных для расчёта остатка кассы">Нет данных</span>';
    return `<tr class="fin-row fin-s-${finEsc(r.status)}">
      <td class="fin-card-title" style="white-space:nowrap"><button type="button" class="btn btn-sec btn-sm" ${sale ? 'data-fin-sale' : 'data-fin-op'}="${finEsc(r.id)}">${finEsc(finRu(r.date))}<span class="fin-sub"> · ${finEsc(finTime(r.occurredAt))}</span></button></td>
      <td data-label="№ док-та">${sale ? `<button type="button" class="btn btn-sec btn-sm" data-fin-sale="${finEsc(r.id)}">${finEsc(r.documentNumber || r.id)}</button> <button type="button" class="btn btn-sec btn-sm" aria-label="Карточка операции" title="Карточка операции" data-fin-op="${finEsc(r.id)}">⋯</button>` : finEsc(r.documentNumber || '—')}</td>
      <td data-label="Получатель/Плательщик">${recipient}</td>
      <td data-label="Назначение">${finEsc(r.articleTitle || r.title || FIN_KIND[r.kind] || r.kind)}${detail}</td>
      <td data-label="Касса">${finEsc(r.accountTitle || '—')}</td>
      <td data-label="Комментарий">${finEsc(r.comment || '—')}</td>
      <td data-label="Автор">${finEsc(r.userName || '—')}</td>
      <td data-label="Сумма" class="fin-amt">${finAmount(r)}</td>
      <td data-label="Остаток в кассе" class="fin-amt">${balance}</td>
      <td data-label="Услуга/Товар">${items}</td>
      <td data-label="Визит">${visit}${visitTime ? `<br><span class="fin-sub">${finEsc(visitTime)}</span>` : ''}</td>
    </tr>`;
  }).join('');
}

function finRenderPager() {
  const el = document.getElementById('finPager');
  const total = finState.total, off = finState.offset;
  if (!total) { el.innerHTML = ''; return; }
  const to = Math.min(total, off + finState.limit);
  el.innerHTML = `<span>Операции ${off + 1}–${to} из ${total}</span>
    <button type="button" class="btn btn-sec" data-fin-off="${off - finState.limit}" ${off <= 0 ? 'disabled' : ''}>← Назад</button>
    <button type="button" class="btn btn-sec" data-fin-off="${off + finState.limit}" ${to >= total ? 'disabled' : ''}>Вперёд →</button>`;
}
function finRenderChips() {
  document.getElementById('finChips').innerHTML = finState.clientId
    ? `<span class="fin-chip">Клиент: ${finEsc(finState.clientName || '#' + finState.clientId)} <button type="button" data-fin-clear-client aria-label="Сбросить клиента">×</button></span>` : '';
}

function finBodyClick(e) {
  const sale = e.target.closest('[data-fin-sale]');
  if (sale) { stockSaleViewOperation(sale.dataset.finSale); return; }
  const operation = e.target.closest('[data-fin-op]');
  if (operation) { window.finOperationOpen?.(operation.dataset.finOp); return; }
  const v = e.target.closest('.fin-visit');
  if (v) { e.preventDefault(); finOpenVisit(Number(v.dataset.rec)); return; }
  const c = e.target.closest('.fin-client');
  if (c) {
    e.preventDefault();
    finState.clientId = c.dataset.cid;
    finState.clientName = c.dataset.cname || '';
    finState.draftClient = { id:finState.clientId,name:finState.clientName };
    document.getElementById('finQ').value = finState.clientName;
    finState.offset = 0;
    finFetch();
  }
}
// Журнал сам не читает хвост адреса, поэтому открываем раздел, а карточку визита — его же функцией jrOpen,
// когда журнал загрузился. Нет jrOpen — остаёмся в разделе «Журнал записи».
function finOpenVisit(id) {
  if (!Number.isFinite(id) || !id) return;
  navTo('journal');
  setTimeout(() => { try { if (typeof jrOpen === 'function') jrOpen(id); } catch (e) { /* журнал откроется без карточки */ } }, 700);
}

async function finExport() {
  try {
    const r = await fetch('/api/finance/operations/export.csv?' + finQuery(), { headers: { Authorization: 'Bearer ' + TOKEN } });
    if (!r.ok) {
      let msg = 'HTTP ' + r.status;
      try { msg = (await r.json()).error || msg; } catch (_) { /* не JSON */ }
      throw new Error(msg);
    }
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = url; a.download = `finance-${finState.from}_${finState.to}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) { notify(e.message || 'Не удалось скачать CSV', 'err'); }
}

// ── Расхождения бонусов с картой YClients (только при BONUS_LEDGER_PRIMARY) ──
// Грузится отдельно и независимо от основного списка: сбой прячет плашку, остальное живёт.
async function finLoadDisc() {
  const my = ++finState.discReq;
  try {
    const d = await api('GET', '/api/finance/bonus-discrepancies?limit=200');
    if (my !== finState.discReq) return;
    finState.disc = d && d.enabled && Array.isArray(d.rows) ? d.rows : null;
  } catch (e) {
    if (my !== finState.discReq) return;
    finState.disc = null;
  }
  finRenderDisc();
}
function finRenderDisc() {
  const el = document.getElementById('finDisc');
  if (!el) return;
  const rows = finState.disc;
  if (!rows) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  const n = rows.length;
  const btn = `<button type="button" class="btn btn-sec btn-sm fin-disc-btn${n ? ' fin-disc-has' : ''}" data-fin-disc-toggle aria-expanded="${finState.discOpen ? 'true' : 'false'}">Расхождения с YClients: ${n}</button>`;
  if (!finState.discOpen) { el.innerHTML = btn; return; }
  const sgn = v => (v > 0 ? '+' : v < 0 ? '−' : '') + finNum(v);
  const body = n ? rows.map(r => `<tr>
      <td class="fin-card-title"><strong>${finEsc(r.name || 'Без имени')}</strong><br><span class="fin-sub">${finEsc(r.phone || '')}</span></td>
      <td data-label="Наш баланс" class="fin-amt">${finEsc(finNum(r.ours))} Б</td>
      <td data-label="Не отправлено" class="fin-amt">${finEsc(sgn(Number(r.unsent) || 0))} Б</td>
      <td data-label="Карта YClients" class="fin-amt">${r.card == null ? '—' : finEsc(finNum(r.card)) + ' Б'}</td>
      <td data-label="Разница" class="fin-amt"><span class="${(Number(r.diff) || 0) < 0 ? 'fin-neg' : 'fin-warn'}">${finEsc(sgn(Number(r.diff) || 0))} Б</span></td>
    </tr>`).join('') : '<tr><td colspan="5" class="empty">Расхождений нет</td></tr>';
  el.innerHTML = btn + `<div class="card fin-disc-panel" style="padding:0"><div class="tw"><table class="fin-table">
    <thead><tr><th>Клиент</th><th style="text-align:right">Наш баланс</th><th style="text-align:right">Не отправлено</th><th style="text-align:right">Карта YClients</th><th style="text-align:right">Разница</th></tr></thead>
    <tbody>${body}</tbody></table></div></div>
    <div class="fin-sub" style="margin-top:6px">Разница = подтверждённые бонусные операции − показание карты YClients. Автоматически ничего не правится.</div>`;
}
