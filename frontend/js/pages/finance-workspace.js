const financeMenuGroups = {
  cashboxes:['cashboxes'], online:['online'], counterparties:['counterparties'], articles:['articles'],
  operations:['operations','import','files'], documents:['documents'], kkm:['kkm'], payments:['payments'],
  report:['report','pnl','day-report'], settings:['receipt','permissions']
};
const financeMenuActions = {
  cashboxes:['accounts'], online:['kkm'], counterparties:['directory'], articles:['directory'],
  operations:['view','manual','transfer','export'], documents:['reports'], kkm:['kkm'],
  report:['reports'], pnl:['reports'], 'day-report':['reports'], receipt:['receipts'], import:['import'], files:['export']
};
function financeTabVisible(key) {
  if (key === 'permissions' || key === 'payments') return ME?.role === 'owner';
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
    if (isJournal) return;
    if (key === 'cashboxes') return window.loadFinanceCashboxes(panel);
    if (key === 'articles' || key === 'counterparties') return finDirectoryOpen(key);
    if (key === 'import' || key === 'files') return fnExchangeRender(key);
    if (key === 'online') return financeOnlineDevices(panel);
    if (key === 'payments') return financePaymentMethods(panel);
    if (key === 'kkm') return finFiscalRender(panel);
    if (key === 'permissions') return finAccessSettings(panel);
    if (key === 'receipt') return finReceiptSettings(panel);
    return fnReportsLoad(key);
  }
  const labels = { operations:'Журнал', import:'Импорт из Excel', files:'Выгрузки Excel', report:'Отчёт за период',
    pnl:'P&L', 'day-report':'Касса за день', receipt:'Нефискальный чек', permissions:'Права доступа' };
  const sections = Object.keys(financeMenuGroups);
  window.financeShowRoute = async function(arg) {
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
  panel.querySelector('p').textContent = cfg.configured ? 'Касса филиала подключена через ' + cfg.provider : 'Для филиала онлайн-касса не настроена.';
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

async function finAccessSettings(panel) {
  const {rows,actions} = await api('GET','/api/finance/permissions');
  if (panel.hidden) return;
  const labels = {view:'Просмотр',export:'Выгрузка','branch-opening':'Входящий остаток',manual:'Создание платежей',edit:'Изменение',cancel:'Отмена',transfer:'Переводы',accounts:'Кассы',directory:'Справочники',reports:'Отчёты',receipts:'Нефискальные чеки',refund:'Возвраты',import:'Импорт',kkm:'Операции ККМ'};
  panel.innerHTML = '<h2>Права сотрудников</h2>';
  for (const row of rows) {
    const form = document.createElement('form');
    form.innerHTML = '<h3></h3>' + actions.map(action => '<label><input type="checkbox" name="grant" value="'+finEsc(action)+'"> '+finEsc(labels[action]||action)+'</label> ').join('') +
      '<p><label>Доступные кассы (ID через запятую, пусто — все) <input name="accounts"></label></p><label>Глубина истории в днях (пусто — вся) <input name="days" type="number" min="1" max="36500"></label> <button class="btn btn-sec">Сохранить</button>';
    form.querySelector('h3').textContent = row.name + ' · ' + (NAV_ROLE_LBL[row.role] || row.role || '');
    for (const el of form.querySelectorAll('[name=grant]')) el.checked = (row.policy?.actions || (row.role === 'admin' ? actions : [])).includes(el.value);
    form.elements.accounts.value = row.policy?.accounts?.join(', ') || '';
    form.elements.days.value = row.policy?.historyDays || '';
    form.onsubmit = async e => {
      e.preventDefault();
      const grants = [...form.querySelectorAll('[name=grant]:checked')].map(el=>el.value);
      try {
        await api('PUT','/api/finance/permissions/'+encodeURIComponent(row.id),{actions:grants,accounts:form.elements.accounts.value.trim()?form.elements.accounts.value.split(',').map(v=>v.trim()):null,historyDays:form.elements.days.value||null});
        notify('Права сохранены');
      } catch(error){notify(error.message,'err');}
    };
    panel.append(form);
  }
  if (!rows.length) panel.append('В филиале нет сотрудников, которым можно назначить права.');
}
