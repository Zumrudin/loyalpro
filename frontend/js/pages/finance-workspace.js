const financeMenuGroups = {
  cashboxes:['cashboxes'], online:['online'], counterparties:['counterparties'], articles:['articles'],
  operations:['operations','import','files'], documents:['documents'], kkm:['kkm'], payments:['payments'],
  report:['report','pnl','day-report'], settings:['receipt']
};
const financeMenuActions = {
  cashboxes:['accounts'], online:['kkm'], counterparties:['directory'], articles:['directory'],
  operations:['view','manual','transfer','export'], documents:['reports'], kkm:['kkm'],
  report:['reports'], pnl:['reports'], 'day-report':['reports'], receipt:['receipts'], import:['import'], files:['export']
};
function financeTabVisible(key) {
  if (key === 'payments') return ME?.role === 'owner';
  if (window.financeGrants?.restricted && ['import','files','kkm','online','receipt'].includes(key)) return false;
  return (financeMenuActions[key] || []).some(finCan);
}
function financeMenuVisible(group) {
  return financeMenuGroups[group]?.some(financeTabVisible) || false;
}
function financeWorkspaceNav(page) {
  let panel = document.createElement('section');
  panel.id = 'finWorkspacePanel';
  panel.hidden = true;
  const navigation = document.createElement('nav');
  navigation.className = 'stock-subnav';
  navigation.setAttribute('aria-label', 'Разделы финансов');
  const journal = [...page.children];
  function select(key) {
    const isJournal = key === 'operations';
    page.classList.toggle('fin-section-open', !isJournal);
    for (const child of journal) {
      if (isJournal && child.dataset.financeTabHidden === '1') {
        child.hidden = false;
        delete child.dataset.financeTabHidden;
      } else if (!isJournal && !child.hidden) {
        child.dataset.financeTabHidden = '1';
        child.hidden = true;
      }
    }
    const nextPanel = document.createElement('section');
    nextPanel.id = 'finWorkspacePanel';
    nextPanel.hidden = isJournal;
    panel.replaceWith(nextPanel);
    panel = nextPanel;
    if (isJournal || key === 'journal-details') return;
    if (key === 'cashboxes') return window.loadFinanceCashboxes(panel);
    if (key === 'articles' || key === 'counterparties') return finDirectoryOpen(key);
    if (key === 'import' || key === 'files') return fnExchangeRender(key);
    if (key === 'online') return financeOnlineDevices(panel);
    if (key === 'payments') return financePaymentMethods(panel);
    if (key === 'kkm') return finFiscalRender(panel);
    if (key === 'receipt') return finReceiptSettings(panel);
    return fnReportsLoad(key);
  }
  const labels = { operations:'Журнал', import:'Импорт из Excel', files:'Выгрузки Excel', report:'Отчёт за период',
    pnl:'P&L', 'day-report':'Касса за день', receipt:'Нефискальный чек' };
  const sections = Object.keys(financeMenuGroups);
  let dayOpen = false;
  window.financeShowRoute = async function(arg, initial = false) {
    const day = finDayRoute(arg);
    const leaving = dayOpen && !day;
    if (day || leaving) {
      ++finState.req;
      dayOpen = !!day;
      finState.summaryKey = day && !day.error && !day.report ? day.key : '';
      page.classList.toggle('fin-day-open', !!finState.summaryKey);
      exportButton.hidden = !!finState.summaryKey;
      const banner = document.getElementById('finDayFilter');
      banner.hidden = !finState.summaryKey;
      if (day) {
        document.querySelectorAll('.tn[data-finance-tab]').forEach(item => {
          const active = item.dataset.financeTab === (finCan('view') ? 'operations' : 'report');
          item.classList.toggle('active',active);
          if (active) item.setAttribute('aria-current','page'); else item.removeAttribute('aria-current');
        });
        _navAfterHighlight();
        navigation.hidden = true;
        if (day.error) {
          select('journal-details');
          panel.textContent = day.error;
          return;
        }
        finResetDayFilters(day.date);
        if (day.report) {
          select('journal-details');
          return finJournalDetails(panel, day);
        }
        select('operations');
        banner.innerHTML = finDayHeader(day);
        banner.hidden = false;
        return finFetch();
      }
      finState.offset = 0;
      if (!initial) finLoadList();
    }
    const file = /^export\/([1-9]\d{0,14})$/.exec(arg || '');
    const requested = file ? 'files' : arg || 'operations';
    const group = sections.find(g => (g === requested || financeMenuGroups[g].includes(requested)) && financeMenuVisible(g))
      || sections.find(financeMenuVisible);
    if (!group) return;
    const tabs = financeMenuGroups[group].filter(financeTabVisible);
    const key = tabs.includes(requested) ? requested : tabs[0];
    document.querySelectorAll('.tn[data-finance-tab]').forEach(item => {
      const current = item.dataset.financeTab === group;
      item.classList.toggle('active',current);
      if (current) item.setAttribute('aria-current','page'); else item.removeAttribute('aria-current');
    });
    _navAfterHighlight();
    navigation.replaceChildren();
    if (tabs.length > 1) for (const tab of tabs) {
      const link = document.createElement('a');
      link.href = '#finance/' + tab;
      link.textContent = labels[tab];
      if (tab === key) link.setAttribute('aria-current','page');
      navigation.append(link);
    }
    navigation.hidden = navigation.childElementCount === 0;
    try {
      await select(key);
      if (file && key === 'files' && panel.isConnected && location.hash === '#finance/'+arg) {
        const link = document.createElement('button');
        link.type = 'button'; link.className = 'btn btn-sec'; link.textContent = 'Скачать мою выгрузку Excel';
        link.onclick = () => fnExchangeDownload('/api/finance/exchange/files/'+file[1]+'/download','finance-'+file[1]+'.xlsx');
        panel.prepend(link);
      }
    } catch (error) { notify(error.message || 'Не удалось открыть раздел финансов','err'); }
  };
  const exportButton = document.createElement('button');
  exportButton.className = 'btn btn-sec btn-sm';
  exportButton.type = 'button';
  exportButton.textContent = 'Выгрузить в Excel';
  exportButton.onclick = async () => {
    exportButton.disabled = true;
    try {
      await fnExchangeDownload('/api/finance/exchange/export.xlsx?' + finQuery(), 'finance-operations.xlsx');
    } finally { exportButton.disabled = false; }
  };
  if (finCan('export')) page.querySelector('#finExport')?.before(exportButton);
  page.prepend(navigation);
  page.append(panel);
  if (!finCan('view')) {
    for (const id of ['finFound','finChips','finPager','finTiles','finDisc']) page.querySelector('#'+id).hidden = true;
    page.querySelector('#finBody').closest('.card').hidden = true;
    if (!finCan('export')) page.querySelector('#finFilterForm').hidden = true;
  }
}

async function financeOnlineDevices(panel) {
  const cfg = await api('GET','/api/finance/kkm');
  if (!panel.isConnected) return;
  panel.innerHTML = '<h2>Онлайн-кассы</h2><p></p><a class="btn btn-sec" href="#finance/kkm">Операции с ККМ</a>';
  const status = panel.querySelector('p');
  if (cfg.evotorEnabled) {
    if (cfg.configured) status.textContent = 'Подключён ' + cfg.provider;
    else status.remove();
    panel.querySelector('a').before(finEvotorSettings());
  } else {
    status.textContent = cfg.configured ? 'Подключён ' + cfg.provider : 'ККМ-Сервер для этого филиала не подключён.';
  }
}

async function financePaymentMethods(panel) {
  const {accounts} = await api('GET','/api/finance/cashboxes');
  if (!panel.isConnected) return;
  panel.innerHTML = '<h2>Прием платежей</h2><button class="btn btn-sec" type="button">Способы оплаты визитов и продаж</button>';
  panel.querySelector('button').onclick = () => finPaymentDefaultsOpen(accounts);
}
function finDirectoryFilter(filters, label) {
  history.pushState(null,'','#finance/operations');
  window.financeShowRoute('operations');
  for (const [key, id] of Object.entries({articleId:'finArticle', counterpartyId:'finCounterparty'})) {
    const select = document.getElementById(id);
    const value = String(filters[key] || '');
    if (value && ![...select.options].some(option => option.value === value)) select.add(new Option(label || value, value));
    select.value = value;
  }
  finReadFilters(true);
}

const FIN_DAY_LABELS = {
  total:'Поступили в кассу', cash:'Оплата наличными', cashless:'Оплата безналичными',
  otherAmount:'Прочие поступления', goodsAmount:'Товаров на сумму', abonementRefunds:'Возвраты абонементов',
  bookedAmount:'Записей на сумму', completedAmount:'Выполнено на сумму', loyaltyAmount:'Лояльность на сумму'
};
function finDayRoute(arg) {
  if (!/^operations\/day(?:\/|$)/.test(arg)) return null;
  const match = /^operations\/day\/(\d{4}-\d{2}-\d{2})\/([a-zA-Z]+)$/.exec(arg);
  if (!match || !Object.hasOwn(FIN_DAY_LABELS, match[2]) || !Number.isFinite(Date.parse(match[1])) ||
      new Date(match[1]).toISOString().slice(0,10) !== match[1]) return {error:'Некорректная ссылка на сводку.'};
  const [,date,key] = match;
  const report = ['bookedAmount','completedAmount','loyaltyAmount'].includes(key);
  if (!finCan(report ? 'reports' : 'view') || key === 'loyaltyAmount' && window.financeGrants?.accountRestricted)
    return {error:'Нет доступа к детализации.'};
  return {date,key,report};
}

function finDayMoney(value) {
  return Number(value).toLocaleString('ru-RU',{maximumFractionDigits:2}) + ' ₽';
}

function finDayHeader(day) {
  const method = {cash:'Наличные', cashless:'Карта', otherAmount:'Другое'}[day.key];
  return `<strong>${FIN_DAY_LABELS[day.key]}</strong>
    ${method ? `<span>Способ оплаты · ${method}</span>` : ''}
    <label>С <input type="date" readonly value="${day.date}"></label>
    <label>По <input type="date" readonly value="${day.date}"></label>
    ${day.report ? '' : '<span>Проведено</span>'}
    ${finCan('view') ? '<a href="#finance/operations">Снять фильтр сводки</a>' : ''}`;
}

function finResetDayFilters(date) {
  clearTimeout(finState.clientTimer);
  clearTimeout(finState.optionsTimer);
  finState.clientSearchReq = (finState.clientSearchReq || 0) + 1;
  ++finState.optionsReq;
  const form = document.getElementById('finFilterForm');
  form.reset();
  for (const select of form.querySelectorAll('select')) select.selectedIndex = 0;
  document.getElementById('finClientChoices').hidden = true;
  for (const key of ['flow','kind','method','account','status','clientSearch','q','articleId','counterpartyId',
    'staffId','documentNumber','goodId','serviceId','clientId','clientName']) finState[key] = '';
  Object.assign(finState, {from:date, to:date, offset:0, cancellation:'active', draftClient:null, preset:'custom'});
  for (const id of ['finFrom','finTo']) document.getElementById(id).value = date;
  document.getElementById('finPageSize').value = finState.limit;
  for (const id of ['finBody','finFound','finChips','finPager','finTiles']) document.getElementById(id).replaceChildren();
  document.getElementById('finOpening').hidden = true;
}

async function finJournalDetails(panel, day, offset = 0) {
  const request = ++finState.req;
  const limit = 25;
  panel.innerHTML = `<h1 class="bc-head-title">Финансовые операции</h1>
    <div class="fin-day-filter">${finDayHeader(day)}</div><p role="status">Загрузка…</p>`;
  const status = panel.querySelector('p');
  try {
    const query = new URLSearchParams({date:day.date, summaryKey:day.key, limit, offset});
    const data = await api('GET', '/api/finance/reports/journal-details?' + query);
    if (!panel.isConnected || request !== finState.req) return;
    status.textContent = `${data.scoped ? 'Только доступные сотрудники · ' : ''}Найдено: ${data.total} · Итого по сводке: ${finDayMoney(data.contributionTotal)}`;
    const sources = {bonus_redemption:'Списание бонусов', payment_reversal:'Возврат бонусов',
      difference:'Расчётная разница по услугам', pass:'Оплата абонементом'};
    const attendance = {'-1':'Неявка', 0:'Ожидание', 1:'Клиент пришёл', 2:'Подтверждено'};
    panel.insertAdjacentHTML('beforeend', `<div class="card fin-day-rows">${data.rows.map(row =>
      `<div><time>${finEsc(row.time || '—')}</time><span>${finEsc(sources[row.source] || attendance[row.attendance])}
      <small>${finEsc((row.services || []).join(', '))}</small></span><b>${finDayMoney(row.contribution)}</b></div>`
    ).join('') || '<p>За этот день нет данных</p>'}</div>
    <div class="fin-pager"><button class="btn btn-sec" ${offset ? '' : 'disabled'}>← Назад</button>
    <button class="btn btn-sec" ${offset + limit >= data.total ? 'disabled' : ''}>Вперёд →</button></div>`);
    panel.querySelectorAll('.fin-pager button').forEach((button,i) => {
      button.onclick = () => finJournalDetails(panel, day, offset + (i ? limit : -limit));
    });
  } catch (e) {
    if (panel.isConnected && request === finState.req) status.textContent = e.message || 'Не удалось загрузить детализацию.';
  }
}
