// ── «💰 ЭКОНОМИКА» (только владелец): себестоимость и маржинальность по услугам ──
// Вкладки: services, goods, tech-cards, pay, fixed, equipment, settings. Период —
// пресеты + произвольный диапазон, как на дашборде. Зависимости: api(), esc(),
// notify(), ecoMoney()/ecoPct()/ecoSort()/ecoTotals() из economics-table.js.
const ECO_TABS = ['services', 'goods', 'tech-cards', 'pay', 'fixed', 'equipment', 'settings'];
const ECO_MAX_STAFF_IDS = 100;
let _eco = { tab: 'services', from: null, to: null, preset: 'month', report: null, reportQs: null, sortKey: 'revenue', sortDir: 'desc', dicts: null, goods: null, cards: null,
  staffIds: [], staffOptions: [], staffDraft: null };
let _ecoServicesSeq = 0;
let _ecoDetailSeq = 0;

function ecoEnsurePeriod() { if (!_eco.from) { const p = ecoPeriodPreset('month', ecoTodayMsk()); _eco.from = p.from; _eco.to = p.to; } }
function loadEconomics() {
  _eco.dicts = null; _eco.report = null;
  ecoEnsurePeriod();
  ecoRenderPeriod();
  ecoSwitchTab(_eco.tab || 'services');
}
function ecoSwitchTab(tab) {
  _eco.tab = tab;
  if (tab !== 'services') {
    _ecoServicesSeq++;
    ecoCloseService();
    ecoCloseStaffFilter();
  }
  for (const t of ECO_TABS) {
    const pane = document.getElementById(`ecoTab-${t}`); const btn = document.getElementById(`ecoTabBtn-${t}`);
    if (pane) pane.style.display = t === tab ? '' : 'none';
    if (btn) btn.classList.toggle('active', t === tab);
  }
  const loaders = { services: ecoLoadServices, goods: ecoLoadGoods, 'tech-cards': ecoLoadTechCards, pay: ecoLoadPay, fixed: ecoLoadFixed, equipment: ecoLoadEquipment, settings: ecoLoadSettings };
  if (typeof loaders[tab] === 'function') loaders[tab]();
}
function ecoRenderPeriod() {
  document.querySelectorAll('#ecoPeriod .pb-btn').forEach(b => b.classList.toggle('active', b.dataset.preset === _eco.preset));
  const f = document.getElementById('ecoFrom'), t = document.getElementById('ecoTo');
  if (f) f.value = _eco.from; if (t) t.value = _eco.to;
  const lbl = document.getElementById('ecoPeriodLabel'); if (lbl) lbl.textContent = `${_eco.from} — ${_eco.to}`;
}
function ecoSetPreset(preset) {
  _eco.preset = preset;
  if (preset !== 'custom') { const p = ecoPeriodPreset(preset, ecoTodayMsk()); _eco.from = p.from; _eco.to = p.to; }
  _eco.report = null; ecoRenderPeriod();
  const r = document.getElementById('ecoRange'); if (r) r.style.display = preset === 'custom' ? '' : 'none';
  if (preset !== 'custom') ecoSwitchTab(_eco.tab);
}
function ecoApplyRange() {
  const f = document.getElementById('ecoFrom').value, t = document.getElementById('ecoTo').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return notify('Укажите обе даты', 'err');
  _eco.from = f <= t ? f : t; _eco.to = f <= t ? t : f; _eco.report = null; ecoRenderPeriod(); ecoSwitchTab(_eco.tab);
}
function ecoQs() { return `from=${_eco.from}&to=${_eco.to}`; }
function ecoServicesQs() {
  const staff = _eco.staffIds.join(',');
  return staff ? `${ecoQs()}&staff_ids=${staff}` : ecoQs();
}
// Общий справочник из настроек; исторические строки сохранены для отчётов.
async function ecoDicts() {
  if (_eco.dicts) return _eco.dicts;
  const d = await api('GET', '/api/economics/dictionaries');
  if (ecoDictsCacheable(d)) _eco.dicts = d;
  else if (d && d.degraded) notify('Не удалось полностью загрузить справочник услуг из настроек', 'err');
  return d;
}
function ecoDictLabel(i) { return (i.name || i.title || String(i.id)) + (i.is_active === false ? ' (не работает)' : '') + (i.in_catalog === false ? ' (нет в каталоге)' : ''); }
function ecoDictName(list, id) { const x = (list || []).find(i => String(i.id) === String(id)); return x ? x.name || x.title : String(id); }

function ecoBindStaffFilter() {
  const filter = document.getElementById('ecoStaffFilter');
  if (!filter || filter.dataset.bound) return;
  filter.dataset.bound = '1';
  const button = document.getElementById('ecoStaffFilterButton');
  const panel = document.getElementById('ecoStaffFilterPanel');
  const search = document.getElementById('ecoStaffSearch');
  button.addEventListener('click', () => {
    if (!panel.hidden) return ecoCloseStaffFilter();
    _eco.staffDraft = new Set(_eco.staffIds);
    search.value = '';
    document.getElementById('ecoStaffFilterStatus').textContent = '';
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    ecoRenderStaffOptions();
    search.focus();
  });
  search.addEventListener('input', ecoRenderStaffOptions);
  document.getElementById('ecoStaffOptions').addEventListener('change', event => {
    const option = event.target;
    if (!_eco.staffDraft || !option.matches('input[type="checkbox"]')) return;
    const status = document.getElementById('ecoStaffFilterStatus');
    if (option.checked && _eco.staffDraft.size >= ECO_MAX_STAFF_IDS) {
      option.checked = false;
      status.textContent = `Можно выбрать до ${ECO_MAX_STAFF_IDS} сотрудников`;
      return;
    }
    const id = Number(option.value);
    if (option.checked) _eco.staffDraft.add(id);
    else _eco.staffDraft.delete(id);
    status.textContent = '';
    document.getElementById('ecoStaffApply').disabled = !_eco.staffDraft.size;
  });
  document.getElementById('ecoStaffApply').addEventListener('click', () => {
    if (_eco.staffDraft?.size) ecoApplyStaffFilter(_eco.staffDraft);
  });
  document.getElementById('ecoStaffReset').addEventListener('click', () => ecoApplyStaffFilter([]));
  filter.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    ecoCloseStaffFilter();
    button.focus();
  });
  document.addEventListener('click', event => {
    if (!panel.hidden && !filter.contains(event.target)) ecoCloseStaffFilter();
  });
}

function ecoCloseStaffFilter() {
  _eco.staffDraft = null;
  const panel = document.getElementById('ecoStaffFilterPanel');
  if (!panel) return;
  panel.hidden = true;
  document.getElementById('ecoStaffFilterButton').setAttribute('aria-expanded', 'false');
}

function ecoApplyStaffFilter(ids) {
  const next = [...ids].sort((a, b) => a - b);
  ecoCloseStaffFilter();
  document.getElementById('ecoStaffFilterButton')?.focus();
  if (next.join(',') === _eco.staffIds.join(',')) return;
  _eco.staffIds = next;
  _eco.report = null;
  const breakdown = document.getElementById('ecoStaffBreakdown');
  if (breakdown) breakdown.open = next.length > 0;
  return ecoLoadServices();
}

function ecoRenderStaffFilter() {
  const button = document.getElementById('ecoStaffFilterButton');
  if (!button) return;
  const ids = _eco.staffIds;
  const selected = _eco.staffOptions.find(s => s.id === ids[0]);
  button.disabled = !_eco.staffOptions.length;
  button.textContent = ids.length === 0 ? 'Все сотрудники'
    : ids.length === 1 ? selected?.name || `Сотрудник #${ids[0]}` : `Выбрано: ${ids.length}`;
  if (_eco.staffDraft) ecoRenderStaffOptions();
}

function ecoRenderStaffOptions() {
  if (!_eco.staffDraft) return;
  const q = document.getElementById('ecoStaffSearch').value.trim().toLocaleLowerCase('ru');
  const options = _eco.staffOptions.filter(s => s.name.toLocaleLowerCase('ru').includes(q));
  document.getElementById('ecoStaffOptions').innerHTML = options.map(s => `
    <label class="eco-staff-option"><input type="checkbox" value="${s.id}" ${_eco.staffDraft.has(s.id) ? 'checked' : ''}>
      <span>${esc(ecoDictLabel(s))}</span></label>`).join('') || '<div class="eco-kpi-sub">Сотрудники не найдены</div>';
  document.getElementById('ecoStaffApply').disabled = !_eco.staffDraft.size;
}

function ecoUpdateStaffOptions(options = []) {
  const next = new Map();
  for (const option of options) {
    const id = Number(option.id);
    if (Number.isSafeInteger(id) && id > 0) {
      next.set(id, { id, name: String(option.name || `Сотрудник #${id}`), is_active: option.is_active });
    }
  }
  // Исторический сотрудник из выбранного периода может отсутствовать в новом.
  for (const id of [..._eco.staffIds, ...(_eco.staffDraft || [])]) {
    if (!next.has(id)) {
      const previous = _eco.staffOptions.find(s => s.id === id);
      next.set(id, previous || { id, name: `Сотрудник #${id}`, is_active: false });
    }
  }
  _eco.staffOptions = [...next.values()];
  ecoRenderStaffFilter();
}

// Загрузчики вкладок — задачи 16–18, 20–21. Заглушки, чтобы каркас работал.
async function ecoLoadServices() {
  const box = document.getElementById('ecoServices');
  const sum = document.getElementById('ecoSummary');
  const warnings = document.getElementById('ecoWarnings');
  const qs = ecoServicesQs();
  const seq = ++_ecoServicesSeq;
  const isCurrent = () => seq === _ecoServicesSeq && qs === ecoServicesQs() && _eco.tab === 'services';
  ecoCloseService();
  ecoBindStaffFilter();
  ecoRenderStaffFilter();
  try {
    if (!_eco.report || _eco.reportQs !== qs) {
      box.className = ''; box.innerHTML = '<div class="empty">Загрузка…</div>'; sum.innerHTML = '';
      ecoRenderWarnings([], warnings);
      ecoRenderSalonContext(null);
      ecoRenderStaffBreakdown(null);
      const r = await api('GET', `/api/economics/services?${qs}`);
      if (!isCurrent()) return;
      _eco.report = r;
      _eco.reportQs = qs;
      ecoUpdateStaffOptions(r.staffOptions);
    }
    box.className = '';
    const { summary = {}, services = [], byStaff, salonContext } = _eco.report;
    ecoRenderSummary(summary, sum);
    ecoRenderSalonContext(_eco.staffIds.length ? salonContext : null);
    ecoRenderWarnings(summary.warnings, warnings);
    ecoRenderStaffBreakdown(byStaff);
    ecoRenderServices(services, box);
  } catch (e) {
    if (!isCurrent()) return;
    _eco.report = null;
    box.innerHTML = `<div class="empty" role="alert">Ошибка: ${esc(e.message)} <button type="button" class="btn btn-sm" data-eco-retry-services>Повторить</button></div>`;
    box.querySelector('[data-eco-retry-services]').addEventListener('click', ecoLoadServices);
    sum.innerHTML = '';
    ecoRenderWarnings([], warnings);
    ecoRenderSalonContext(null);
    ecoRenderStaffBreakdown(null);
  }
}

function ecoRenderSummary(s, el) {
  el.innerHTML = ecoTilesHtml(ecoSummaryTiles(s, { includeSalonRates: !_eco.staffIds.length }));
}

function ecoTilesHtml(tiles) {
  return tiles.map(t =>
    `<div class="sc"><div class="eco-kpi">${esc(t.kpi)}</div><div>${esc(t.title)}</div>${t.sub ? `<div class="eco-kpi-sub">${esc(t.sub)}</div>` : ''}</div>`).join('');
}

function ecoRenderSalonContext(context) {
  const el = document.getElementById('ecoSalonContext');
  if (!el) return;
  el.hidden = !context;
  el.innerHTML = context ? `<h3>По всему салону</h3><div class="eco-summary">${ecoTilesHtml(ecoSalonContextTiles(context))}</div><div data-eco-salon-warnings></div>` : '';
  if (context?.warnings?.length) ecoRenderWarnings(context.warnings, el.querySelector('[data-eco-salon-warnings]'));
}

const ECO_WARN_MAX = 30;
const ECO_WARN_ICON = { sync_gap: '🕳️', no_consumables: '📦', overrun: '📈', no_price: '🏷️', price_jump: '💹' };
function ecoRenderWarnings(list, el) {
  if (!el) return;
  const lines = ecoWarningLines(list);
  if (!lines.length) { el.innerHTML = ''; return; }
  const items = lines.slice(0, ECO_WARN_MAX).map(l => `<li><span aria-hidden="true">${ECO_WARN_ICON[l.type] || '•'}</span> ${esc(l.text)}</li>`).join('');
  const more = lines.length > ECO_WARN_MAX ? `<li class="eco-kpi-sub">… и ещё ${lines.length - ECO_WARN_MAX}</li>` : '';
  el.innerHTML = `<div class="card eco-warnings"><div class="eco-warnings-head">⚠️ Предупреждения (${lines.length})</div><ul>${items}${more}</ul>
    <div class="eco-kpi-sub">Только то, что видно в данных: нет техкарты, нормы или сопоставимых приходов — предупреждения нет. Дни, когда в салоне не было ни одного списания, не проверяются (вероятно, данные не загружены).</div></div>`;
}

function ecoRenderServices(groups, el) {
  if (!groups.length) {
    const message = _eco.staffIds.length ? 'У выбранных сотрудников нет состоявшихся визитов за период' : 'Состоявшихся визитов в периоде нет';
    el.innerHTML = `<div class="empty">${message}</div>`;
    return;
  }
  const rows = ecoSort(groups, _eco.sortKey, _eco.sortDir);
  const t = ecoTotals(groups);
  const numCls = (c) => (c.fmt === 'text' ? '' : 'num');
  const th = ECO_SERVICE_COLS.map(c => `<th class="${numCls(c)}${_eco.sortKey===c.key?' sorted '+_eco.sortDir:''}" ${UIEvents.attrs("click","economics-1",[String(c.key)])}>${esc(c.title)}</th>`).join('');
  const body = rows.map(g => `<tr class="eco-row" ${UIEvents.attrs("click","economics-2",[UIEvents.value(Number(g.key))])}>${ECO_SERVICE_COLS.map(c => ecoReportCell(g, c)).join('')}</tr>`).join('');
  const total = `<tr class="eco-total">${ECO_SERVICE_COLS.map(c => {
    const v = t[c.key]; const neg = c.fmt === 'money' && typeof v === 'number' && v < 0;
    return `<td class="${numCls(c)}${neg ? ' eco-neg' : ''}">${c.key === 'label' ? 'Итого' : esc(ecoFmt(v, c.fmt))}</td>`;
  }).join('')}</tr>`;
  el.innerHTML = `<div class="card eco-card-flush"><div class="tw"><table class="eco-tbl eco-tbl-sort"><thead><tr>${th}</tr></thead><tbody>${body}${total}</tbody></table></div></div>
    <div class="eco-kpi-sub" style="margin-top:8px">Материалы — факт списаний YClients по записи; «оценка N» — у N строк списаний не было, взята норма техкарты. Эквайринг без привязанных оплат — по средней доле периода. «Визитов» в итоге — сумма по услугам (визит с двумя услугами считается дважды). Клик по услуге — детализация.</div>`;
}
function ecoSortBy(key) {
  const n = ecoSortNext(_eco, key); _eco.sortKey = n.sortKey; _eco.sortDir = n.sortDir;
  if (_eco.report && _eco.reportQs === ecoServicesQs()) ecoRenderServices(_eco.report.services || [], document.getElementById('ecoServices'));
}

function ecoReportCell(group, column) {
  const v = group[column.key];
  const neg = column.fmt === 'money' && typeof v === 'number' && v < 0;
  if (column.fmt === 'text') {
    const flags = ecoFlags(group).map(f => `<span class="badge ${f.cls}" title="${escAttr(f.title)}">${esc(f.text)}</span>`).join('');
    return `<td>${esc(v || '—')}${flags ? `<div class="eco-flags">${flags}</div>` : ''}</td>`;
  }
  return `<td class="num${neg ? ' eco-neg' : ''}${column.strong ? ' eco-strong' : ''}">${esc(ecoFmt(v, column.fmt))}</td>`;
}

function ecoStaffTable(groups, detail = false) {
  if (!groups.length) return '<div class="empty">Нет данных по сотрудникам</div>';
  const head = ECO_STAFF_COLS.map(c => `<th scope="col"${c.fmt === 'text' ? '' : ' class="num"'}>${esc(c.title)}</th>`).join('');
  const body = groups.map(g => `<tr>${ECO_STAFF_COLS.map(c => ecoReportCell(g, c)).join('')}</tr>`).join('');
  return `<div class="tw"><table class="eco-tbl"${detail ? ' data-eco-detail-staff' : ''}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function ecoRenderStaffBreakdown(groups) {
  const el = document.getElementById('ecoStaffBreakdown');
  if (!el) return;
  el.hidden = !groups?.length;
  document.getElementById('ecoByStaff').innerHTML = groups?.length ? ecoStaffTable(groups) : '';
}

function ecoCloseService() {
  _ecoDetailSeq++;
  const el = document.getElementById('ecoDetail');
  if (el) el.innerHTML = '';
}

async function ecoOpenService(serviceId) {
  const el = document.getElementById('ecoDetail');
  const qs = ecoServicesQs();
  const seq = ++_ecoDetailSeq;
  const isCurrent = () => seq === _ecoDetailSeq && qs === ecoServicesQs() && _eco.tab === 'services';
  el.innerHTML = '<div class="empty">Загрузка…</div>';
  try {
    const d = await api('GET', `/api/economics/services/${Number(serviceId)}?${qs}`);
    if (!isCurrent()) return;
    const s = d.service || {};
    const items = ecoDetailLines(s, d.settings).map(l =>
      `<tr class="${l.total ? 'eco-total' : ''}"><td>${esc(l.label)}</td><td class="num">${esc(l.value)}</td><td class="eco-kpi-sub">${esc(l.note)}</td></tr>`).join('');
    const neg = (v) => (typeof v === 'number' && v < 0 ? ' eco-neg' : '');
    const visits = (d.visits || []).map(v => `<tr><td>${esc(v.visit_date)}</td><td>${esc(v.staff_name || '—')}</td><td class="num">${ecoMoney(v.first_cost)}</td><td class="num">${ecoMoney(v.discount)}</td><td class="num">${ecoMoney(v.bonus_applied)}</td><td class="num">${ecoMoney(v.revenue)}</td><td class="num">${ecoMoney(v.materials_used)}</td><td class="num">${ecoMoney(v.doctor_cost)}</td><td class="num">${ecoMoney(v.acquiring_cost)}</td><td class="num${neg(v.contribution)}">${ecoMoney(v.contribution)}</td><td class="num">${ecoNum(v.minutes)}</td><td class="eco-kpi-sub">${esc(ecoVisitFlags(v).join(' · '))}</td></tr>`).join('');
    el.innerHTML = `<div class="card eco-detail">
      <div class="bc-head"><div><div class="bc-head-title">${esc(s.label)}</div><div class="bc-head-sub">${ecoNum(s.visits)} визитов · ${ecoNum(s.hours,1)} ч</div></div><button type="button" class="btn btn-sm" data-eco-close-service>✕ Закрыть</button></div>
      <div class="tw"><table class="eco-tbl eco-pl"><tbody>${items}</tbody></table></div>
      <h4 class="eco-h4">По сотрудникам</h4>
      ${ecoStaffTable(d.byStaff || [], true)}
      <h4 class="eco-h4">Визиты</h4>
      <div class="tw"><table class="eco-tbl"><thead><tr><th>Дата</th><th>Сотрудник</th><th class="num">Прайс</th><th class="num">Скидка</th><th class="num">Бонусами</th><th class="num">Выручка</th><th class="num">Материалы</th><th class="num">Врач</th><th class="num">Экв.</th><th class="num">Марж.</th><th class="num">Мин</th><th>Флаги</th></tr></thead><tbody>${visits}</tbody></table></div>
    </div>`;
    el.querySelector('[data-eco-close-service]').addEventListener('click', ecoCloseService);
    if (document.getElementById('page-economics')?.classList.contains('active')) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    if (isCurrent()) el.innerHTML = `<div class="empty" role="alert">Ошибка: ${esc(e.message)}</div>`;
  }
}

// ── Материалы ──
// Шапка с поиском рисуется один раз (иначе перерисовка съедает фокус поля), перерисовывается только тело.
let _ecoGoodsSeq = 0;
async function ecoLoadGoods() {
  const el = document.getElementById('ecoGoods');
  if (!document.getElementById('ecoGoodsBody')) {
    el.className = '';
    el.innerHTML = `<div class="bc-head"><div><div class="bc-head-title">🧴 Материалы</div><div class="bc-head-sub">Цена единицы списания: последняя закупка → ручная → себестоимость YClients</div></div>
        <div class="eco-toolbar"><input id="ecoGoodsSearch" placeholder="Поиск…" ${UIEvents.attrs("keydown","economics-4",[])}><label class="eco-check"><input type="checkbox" id="ecoGoodsOnly" checked ${UIEvents.attrs("change","economics-5",[])}> только расходники</label></div></div>
      <div class="card eco-card-flush"><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Товар</th><th>Ед. списания</th><th class="num">Последняя закупка</th><th class="num">Себест. YClients</th><th class="num">Ручная цена</th><th></th></tr></thead><tbody id="ecoGoodsBody"></tbody></table></div></div>`;
  }
  const body = document.getElementById('ecoGoodsBody');
  const q = document.getElementById('ecoGoodsSearch').value;
  const only = document.getElementById('ecoGoodsOnly').checked;
  const seq = ++_ecoGoodsSeq;
  body.innerHTML = '<tr><td colspan="6" class="empty">Загрузка…</td></tr>';
  try {
    const r = await api('GET', `/api/economics/goods?search=${encodeURIComponent(q)}&only_consumables=${only ? 1 : 0}`);
    if (seq !== _ecoGoodsSeq) return; // поиск уже сменился — ответ устарел
    _eco.goods = r.goods || [];
    body.innerHTML = _eco.goods.map(g => {
      const u = ecoGoodsUnit(g);
      return `<tr>
      <td>${esc(g.title)}<div class="eco-kpi-sub">${esc(g.category_title||'')}</div></td>
      <td>${esc(u.main)}${u.sub?`<div class="eco-kpi-sub">${esc(u.sub)}</div>`:''}</td>
      <td class="num">${g.last_receipt_price!=null?ecoNum(g.last_receipt_price,2):'—'}${g.last_receipt_at?`<div class="eco-kpi-sub">${esc(ecoMskDate(g.last_receipt_at))}</div>`:''}</td>
      <td class="num">${g.unit_actual_cost!=null?ecoNum(g.unit_actual_cost,2):'—'}</td>
      <td class="num"><input type="text" inputmode="decimal" class="eco-price" value="${g.override_price!=null?escAttr(String(g.override_price)):''}" placeholder="—" ${UIEvents.attrs("change","economics-6",[UIEvents.value(Number(g.good_id))])}></td>
      <td><button class="btn btn-sm" ${UIEvents.attrs("click","economics-7",[UIEvents.value(Number(g.good_id))])}>История</button></td>
    </tr>`;
    }).join('') || '<tr><td colspan="6" class="empty">Ничего не найдено</td></tr>';
  } catch (e) { if (seq === _ecoGoodsSeq) body.innerHTML = `<tr><td colspan="6" class="empty">Ошибка: ${esc(e.message)}</td></tr>`; }
}
async function ecoSavePrice(goodId, input) {
  const p = ecoPriceValue(input.value);
  if (p.error) { notify(p.error, 'err'); return ecoLoadGoods(); }
  try {
    await api('PUT', `/api/economics/goods/${Number(goodId)}/price`, { unitPrice: p.value });
    _eco.report = null; notify(p.value === null ? 'Ручная цена снята' : 'Ручная цена сохранена');
  } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoShowReceipts(goodId, btn) {
  const tr = btn.closest('tr');
  const next = tr.nextElementSibling;
  if (next && next.classList.contains('eco-receipts')) { next.remove(); return; }
  try {
    const r = await api('GET', `/api/economics/goods/${Number(goodId)}/receipts`);
    if (tr.nextElementSibling && tr.nextElementSibling.classList.contains('eco-receipts')) return; // двойной клик
    const rows = (r.receipts || []).map(x => `<tr><td>${esc(ecoMskDate(x.create_date))}</td><td class="num">${ecoQty(x.amount)} ${esc(x.unit_title || '')}</td><td class="num">${ecoNum(x.cost_per_unit, 2)}</td><td class="num">${ecoNum(x.discount, 2)}%</td><td class="num">${ecoMoney(x.cost)}</td><td>${esc(x.supplier_title || '')}</td></tr>`).join('');
    tr.insertAdjacentHTML('afterend', `<tr class="eco-receipts"><td colspan="6"><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Дата</th><th class="num">Кол-во</th><th class="num">Цена за ед.</th><th class="num">Скидка</th><th class="num">Сумма</th><th>Поставщик</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="empty">Поступлений нет</td></tr>'}</tbody></table></div></td></tr>`);
  } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}

// ── Техкарты и покрытие ──
let _ecoCardsSeq = 0;
let _ecoCardsContainer = 'ecoTechCards';
async function ecoLoadTechCards(containerId = 'ecoTechCards') {
  ecoEnsurePeriod();
  if (_ecoCardsContainer !== containerId) { const old = document.getElementById(_ecoCardsContainer); if(old) old.innerHTML = ''; }
  _ecoCardsContainer = containerId;
  const el = document.getElementById(containerId);
  const qs = ecoQs(); const seq = ++_ecoCardsSeq;
  try {
    const [cov, cards] = await Promise.all([api('GET', `/api/economics/coverage?${qs}`), api('GET', '/api/economics/tech-cards?catalog=1')]);
    if (seq !== _ecoCardsSeq || qs !== ecoQs()) return;
    el.className = '';
    _eco.cards = cards.cards || [];
    const cardOpts = (sel) => `<option value="">— выбрать техкарту —</option>` + _eco.cards.map(c => `<option value="${Number(c.id)}" ${sel === c.id ? 'selected' : ''}>${esc(c.title)}${c.source === 'manual' ? ' (норма LoyalPro)' : ''}</option>`).join('');
    const services = [...(cov.services || [])];
    const periodIds = new Set(services.map(service => Number(service.service_yc_id)));
    for (const service of cards.bindingServices || []) {
      if (periodIds.has(Number(service.service_yc_id))) continue;
      const card = _eco.cards.find(c => Number(c.id) === Number(service.tech_card_id));
      services.push({ ...service, catalogOnly: true, tech_card: card ? { ...card, source: service.link_source } : null });
    }
    const rows = services.map(s => {
      const tc = s.tech_card; const sid = Number(s.service_yc_id);
      const sugg = (s.suggestions || []).map(x => `<button class="btn btn-sm" ${UIEvents.attrs("click","economics-8",[UIEvents.value(sid),UIEvents.value(Number(x.tech_card_id))])}>Похоже: ${esc(x.title)}</button>`).join(' ');
      return `<tr>
        <td>${esc(s.title)}<div class="eco-kpi-sub">${s.catalogOnly ? 'Каталог услуг' : esc(ecoCoverageHint(s))}</div></td>
        <td>${tc?`<b>${esc(tc.title)}</b> <span class="badge eco-badge-muted">${esc(tc.source)}${tc.staff_yc_id?' · сотрудник '+esc(String(tc.staff_yc_id)):''}</span><div class="eco-kpi-sub">${esc(ecoCardItemsText(tc.items))}</div>`:`<span class="badge eco-badge-warn">нет техкарты</span> ${sugg}`}</td>
        <td><div class="eco-actions">
          <select ${UIEvents.attrs("change","economics-9",[UIEvents.value(sid)])}>${cardOpts(tc?tc.id:null)}</select>
          ${!s.catalogOnly ? `<button class="btn btn-sm" data-staff="${escAttr((s.staff_yc_ids||[]).join(','))}" ${UIEvents.attrs("click","economics-10",[UIEvents.value(sid)])} title="default_for_staff_and_service по каждому исполнителю (≤4 вызова)">Найти в YClients</button>` : ''}
          ${tc&&tc.source==='manual'?`<button class="btn btn-sm" ${UIEvents.attrs("click","economics-11",[UIEvents.value(sid),UIEvents.value(tc.staff_yc_id!=null?Number(tc.staff_yc_id):null)])}>Отвязать</button>`:''}
        </div></td></tr>`;
    }).join('');
    const manual = _eco.cards.filter(c => c.source === 'manual').map(c => `<tr><td>${esc(c.title)}</td><td class="eco-kpi-sub">${esc(ecoCardItemsText(c.items))}</td><td class="num">${ecoNum(c.links)}</td><td><button class="btn btn-sm" ${UIEvents.attrs("click","economics-12",[UIEvents.value(Number(c.id))])}>Удалить</button></td></tr>`).join('');
    const open = document.getElementById('ecoManualForm');
    const keepForm = open && open.firstChild ? open : null; // открытую форму переносим узлом — набранные значения сохраняются
    if (keepForm) keepForm.remove();
    el.innerHTML = `<div class="bc-head"><div><div class="bc-head-title">📋 Техкарты и покрытие</div><div class="bc-head-sub">Техкарта задаёт расходники и количество на одну услугу.</div></div>
        <div class="eco-toolbar"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-13",[])}>⟳ Импорт из YClients</button><button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-14",[])}>+ Завести норму</button></div></div>
      <div class="card eco-card-flush"><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Услуга</th><th>Техкарта</th><th>Привязка</th></tr></thead><tbody>${rows||'<tr><td colspan="3" class="empty">Услуги не найдены</td></tr>'}</tbody></table></div></div>
      <div id="ecoManualForm"></div>
      <h4 class="eco-h4">Нормы LoyalPro (ручные)</h4>
      <div class="card eco-card-flush"><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Название</th><th>Состав</th><th class="num">Привязок</th><th></th></tr></thead><tbody>${manual||'<tr><td colspan="4" class="empty">Ручных норм нет</td></tr>'}</tbody></table></div></div>
      <div class="eco-kpi-sub" style="margin-top:8px">Импортированных техкарт YClients: ${_eco.cards.filter(c=>c.source==='yclients').length} (только чтение; состав — в YClients).</div>`;
    if (keepForm) document.getElementById('ecoManualForm').replaceWith(keepForm);
  } catch (e) { if (seq === _ecoCardsSeq) el.innerHTML = `<div class="empty">Ошибка: ${esc(e.message)}</div>`; }
}
async function ecoLinkCard(serviceId, cardId) {
  if (!cardId) return; // плейсхолдер «— выбрать техкарту —» ничего не делает; снять — кнопкой «Отвязать»
  try { await api('PUT', `/api/economics/services/${Number(serviceId)}/tech-card`, { techCardId: Number(cardId) }); _eco.report = null; notify('Привязка сохранена'); ecoLoadTechCards(_ecoCardsContainer); }
  catch (e) { notify('Ошибка: ' + e.message, 'err'); ecoLoadTechCards(_ecoCardsContainer); }
}
// Снимает только РУЧНУЮ привязку (выученные из списаний/найденные в YClients вернул бы ночной проход).
async function ecoUnlinkCard(serviceId, staffYcId) {
  if (!confirm('Снять ручную привязку техкарты к услуге?')) return;
  const qs = staffYcId ? `?staffYcId=${Number(staffYcId)}` : '';
  try {
    const r = await api('DELETE', `/api/economics/services/${Number(serviceId)}/tech-card${qs}`);
    if (r && r.removed) { _eco.report = null; notify('Ручная привязка снята'); } else notify('Ручной привязки нет — снимать нечего', 'err');
    ecoLoadTechCards(_ecoCardsContainer);
  } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoLookupCard(serviceId, btn) {
  const staffIds = String(btn.dataset.staff || '').split(',').filter(Boolean).map(Number);
  if (!staffIds.length) return notify('У услуги в периоде нет исполнителей', 'err');
  btn.disabled = true;
  try {
    const r = await api('POST', `/api/economics/services/${Number(serviceId)}/tech-card/lookup`, { staffYcIds: staffIds });
    _eco.report = null;
    const found = r.found || [];
    notify(found.length ? `Найдено: ${found.map(f => f.title).join(', ')}` : `Проверено исполнителей: ${r.checked}, техкарты в YClients нет`, found.length ? undefined : 'err');
    ecoLoadTechCards(_ecoCardsContainer);
  } catch (e) { btn.disabled = false; notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoSyncCards() {
  try { const r = await api('POST', '/api/economics/tech-cards/sync'); _eco.report = null; notify(`Импортировано техкарт: ${ecoNum(r.cards)}`); ecoLoadTechCards(_ecoCardsContainer); }
  catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoNewManual() {
  const box = document.getElementById('ecoManualForm');
  box.innerHTML = `<div class="card eco-detail">
    <div class="fg"><label class="fl">Название нормы</label><input id="ecoManTitle" placeholder="Например: Чистка лица — расходники"></div>
    <div id="ecoManItems"></div>
    <button class="btn btn-sm" ${UIEvents.attrs("click","economics-15",[])}>+ Позиция</button>
    <div class="eco-actions" style="margin-top:10px"><button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-16",[])}>Сохранить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-17",[])}>Отмена</button></div></div>`;
  if (!_eco.consGoods) { try { _eco.consGoods = (await api('GET', '/api/economics/goods')).goods || []; } catch { _eco.consGoods = []; } }
  ecoManAddItem();
}
function ecoManAddItem() {
  const box = document.getElementById('ecoManItems'); if (!box) return;
  const goods = _eco.consGoods || [];
  const opts = '<option value="">— товар —</option>' + goods.map(g => `<option value="${g.good_id == null ? `local:${Number(g.good_row_id)}` : Number(g.good_id)}" data-unit="${escAttr(ecoGoodsUnit(g).main)}">${esc(g.title)}</option>`).join('');
  box.insertAdjacentHTML('beforeend', `<div class="eco-form eco-man-item">
    <div class="fg"><label class="fl">Товар</label>${goods.length ? `<select class="eco-man-good" ${UIEvents.attrs("change","economics-18",[])}>${opts}</select>` : '<input class="eco-man-good" inputmode="numeric" placeholder="id товара YClients">'}</div>
    <div class="fg"><label class="fl">Количество</label><input class="eco-man-amount" inputmode="decimal"></div>
    <div class="fg"><label class="fl">Единица</label><input class="eco-man-unit" placeholder="мл / ед. / шт."></div></div>`);
}
function ecoManPickGood(sel) {
  const u = sel.closest('.eco-man-item').querySelector('.eco-man-unit');
  const opt = sel.options[sel.selectedIndex];
  if (u && !u.value && opt && opt.dataset.unit) u.value = opt.dataset.unit;
}
async function ecoSaveManual() {
  const rows = [...document.querySelectorAll('.eco-man-item')].map(d => ({ goodId: d.querySelector('.eco-man-good').value, amount: d.querySelector('.eco-man-amount').value, unit: d.querySelector('.eco-man-unit').value }));
  const p = ecoParseManualItems(document.getElementById('ecoManTitle').value, rows);
  if (p.error) return notify(p.error, 'err');
  try { await api('POST', '/api/economics/tech-cards', p.value); _eco.report = null; notify('Норма сохранена'); document.getElementById('ecoManualForm').innerHTML = ''; ecoLoadTechCards(_ecoCardsContainer); }
  catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoDeleteManual(id) {
  if (!confirm('Удалить норму? Привязки к ней тоже удалятся.')) return;
  try { await api('DELETE', `/api/economics/tech-cards/${Number(id)}`); _eco.report = null; ecoLoadTechCards(_ecoCardsContainer); } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
// ── Оплата труда: схемы и назначения (спека 2026-10-19-economics-pay-schemes-design.md §5) ──
let _ecoPaySeq = 0;
function ecoSchemeById(id) { return (_eco.schemes || []).find(s => Number(s.id) === Number(id)) || null; }
function ecoPayNames(d) {
  return { staff: new Map((d.staff || []).map(s => [String(s.id), s.name])), services: new Map((d.services || []).map(s => [String(s.id), s.title])), categories: new Map((d.categories || []).map(c => [String(c.id), c.title])), goods: new Map((d.goods || []).map(g => [String(g.id), g.title])), goodsCategories: new Map((d.goodsCategories || []).map(c => [String(c.id), c.title])) };
}
async function ecoLoadPay() {
  const el = document.getElementById('ecoPay'); const seq = ++_ecoPaySeq;
  try {
    const [r, d, st] = await Promise.all([api('GET', '/api/economics/pay-schemes'), ecoDicts(), api('GET', '/api/economics/settings')]);
    if (seq !== _ecoPaySeq) return;
    el.className = '';
    _eco.schemes = r.schemes || []; _eco.assignments = r.assignments || []; _eco.payDicts = d; _eco.schemeDraft = null;
    _eco.salonMult = Number(st.settings && st.settings.payroll_multiplier) || 1.3;
    const nm = ecoPayNames(d);
    const staffName = (id) => nm.staff.get(String(id)) || `id ${id}`;
    const cards = _eco.schemes.map(s => `<div class="card eco-scheme"><div class="eco-scheme-head"><div><div class="eco-strong">${esc(s.title)}</div><div class="eco-kpi-sub">${s.assigned.length?'назначена: '+esc(s.assigned.map(staffName).join(', ')):'никому не назначена'}${s.note?' · '+esc(s.note):''}</div></div><div class="eco-actions"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-19",[UIEvents.value(Number(s.id))])}>Изменить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-20",[UIEvents.value(Number(s.id))])}>Удалить</button></div></div><ul class="eco-lines">${(s.lines||[]).map(l=>`<li>${esc(ecoLineText(l))}</li>`).join('')}</ul></div>`).join('');
    const aRows = _eco.assignments.map(a => `<tr><td>${esc(staffName(a.staff_yc_id))}</td><td>${esc((ecoSchemeById(a.scheme_id)||{}).title||`схема #${a.scheme_id}`)}</td><td>${esc(a.valid_from||'…')} — ${esc(a.valid_to||'…')}</td><td>${esc(a.note||'')}</td><td><div class="eco-actions"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-21",[UIEvents.value(Number(a.id))])}>Изменить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-22",[UIEvents.value(Number(a.id))])}>Удалить</button></div></td></tr>`).join('');
    const without = ecoStaffWithoutScheme(d.staff, _eco.assignments, ecoTodayMsk());
    el.innerHTML = `<div class="bc-head"><div><div class="bc-head-title">👩‍⚕️ Схемы оплаты</div><div class="bc-head-sub">Линия задаёт процент или фикс за единицу услуги / косметики. Конкретный объект важнее категории; категория важнее линии «остальные»</div></div><button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-23",[])}>+ Схема</button></div>
      <div id="ecoSchemeForm"></div>
      ${cards||'<div class="card"><div class="empty">Схем нет — создайте схему и назначьте её специалистам, иначе оплата врача в отчёте равна 0</div></div>'}
      <div class="bc-head" style="margin-top:18px"><div><div class="bc-head-title">Назначение специалистам</div><div class="bc-head-sub">Одна схема — любому числу специалистов; периоды одного специалиста не пересекаются</div></div><button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-24",[])}>+ Назначить</button></div>
      <div id="ecoAssignForm"></div>
      <div class="card eco-card-flush"><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Сотрудник</th><th>Схема</th><th>Период</th><th>Заметка</th><th></th></tr></thead><tbody>${aRows||'<tr><td colspan="5" class="empty">Назначений нет</td></tr>'}</tbody></table></div></div>
      ${without.length?`<div class="eco-kpi-sub" style="margin-top:6px">Без схемы на сегодня: ${esc(without.map(s=>s.name).join(', '))} — в отчёте у них «нет правила оплаты»</div>`:''}
      <div class="card" style="margin-top:14px"><div class="bc-head"><div class="bc-head-title">Сверка с YClients</div><div><input type="month" id="ecoPcMonth" value="${escAttr(ecoTodayMsk().slice(0,7))}"> <button class="btn btn-sm" ${UIEvents.attrs("click","economics-25",[])}>Сверить</button> <button class="btn btn-sm" id="ecoPcSync" ${UIEvents.attrs("click","economics.payroll-sync",[])}>Обновить данные абонементов</button></div></div><div id="ecoPcSyncStatus" role="status"></div><div id="ecoPcBody" class="eco-kpi-sub">Наш расчёт оплаты услуг и косметики против итога «Расчёт зарплат» YClients за месяц. Ничего не пересчитывает; по одному запросу в YClients на сотрудника.</div></div>`;
  } catch (e) { if (seq === _ecoPaySeq) el.innerHTML = `<div class="empty">Ошибка: ${esc(e.message)}</div>`; }
}
let _ecoPcSeq = 0;
async function ecoPayrollCheck() {
  const el = document.getElementById('ecoPcBody'); const seq = ++_ecoPcSeq;
  const month = document.getElementById('ecoPcMonth').value;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { el.textContent = 'Выберите месяц'; return; }
  el.textContent = 'Считаем… (по запросу на каждого сотрудника)';
  try {
    const r = await api('GET', `/api/economics/payroll-check?month=${encodeURIComponent(month)}`);
    if (seq !== _ecoPcSeq || month !== document.getElementById('ecoPcMonth').value) return;
    const nodata = (t) => `<span class="eco-kpi-sub" title="${escAttr(t || 'YClients не отдал значение')}">нет данных</span>`;
    const rows = r.rows || [];
    const body = rows.map(x => `<tr><td>${esc(x.staff_name)}${x.no_pay_rule_rows ? `<div class="eco-kpi-sub">без правила оплаты: ${ecoNum(x.no_pay_rule_rows)} стр.</div>` : ''}${x.payroll_incomplete ? '<div class="badge eco-badge-warn">Расчёт неполный</div>' : ''}</td><td class="num">${ecoNum(x.visits)}</td><td class="num">${ecoMoney(x.services_pay === undefined ? x.our_pay : x.services_pay)}</td><td class="num">${ecoMoney(x.goods_pay === undefined ? 0 : x.goods_pay)}</td><td class="num eco-strong">${ecoMoney(x.our_pay)}</td><td class="num">${x.yc_salary === null || x.yc_salary === undefined ? nodata(x.error) : ecoMoney(x.yc_salary)}</td><td class="num ${x.diff < 0 ? 'eco-neg' : ''}">${x.diff === null || x.diff === undefined ? '—' : ecoMoney(x.diff)}</td></tr>
      <tr><td colspan="7">${ecoPayrollDetailsHtml(x.details || [])}</td></tr>`).join('');
    const incomplete = r.payroll_incomplete || rows.some(x => x.payroll_incomplete);
    const unassigned = Number(r.unassigned_goods) || 0;
    const pendingGoods = Number(r.pending_goods_sales) || 0, unresolvedRefunds = Number(r.unresolved_goods_refunds) || 0;
    el.innerHTML = `${incomplete ? '<div class="eco-warnings" role="status">⚠️ Итог предварительный: для данных абонементов или отдельных начислений требуется проверка. Обновите данные абонементов и проверьте начисления.</div>' : ''}${unassigned ? `<div class="eco-warnings" role="status">Продажи без указанного продавца: ${ecoNum(unassigned)}. Начисления по ним не распределены между сотрудниками.</div>` : ''}${pendingGoods ? `<div class="eco-warnings" role="status">Продажи товаров, требующие проверки: ${ecoNum(pendingGoods)}.</div>` : ''}${unresolvedRefunds ? `<div class="eco-warnings" role="status">Возвраты товаров, требующие проверки: ${ecoNum(unresolvedRefunds)}.</div>` : ''}<div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Сотрудник</th><th class="num">Визитов</th><th class="num">Услуги</th><th class="num">Косметика</th><th class="num">Общая зарплата</th><th class="num">YClients</th><th class="num">Разница</th></tr></thead><tbody>${body || '<tr><td colspan="7" class="empty">За месяц нет визитов и продаж</td></tr>'}</tbody></table></div>${r.truncated ? '<div class="eco-kpi-sub">Показаны не все сотрудники (кап запросов)</div>' : ''}`;
  } catch (e) { if (seq === _ecoPcSeq) el.textContent = 'Ошибка: ' + e.message; }
}
function ecoPayrollDetailsHtml(rows) {
  if (!rows.length) return '<span class="eco-kpi-sub">Детализации нет</span>';
  const body = rows.map(x => {
    const legacyRate = [];
    if (x.percent !== null && x.percent !== undefined) legacyRate.push(`${ecoNum(x.percent, 2)} %`);
    if (Number(x.fixed_per_visit) > 0) legacyRate.push(`${ecoMoney(x.fixed_per_visit)} за визит (доля)`);
    const rate = x.no_pay_rule ? '—' : x.pay_type === 'fixed' ? `${ecoMoney(x.fixed_per_unit)} / ед.` : x.pay_type === 'percent' ? `${ecoNum(x.percent, 2)} %` : legacyRate.join(' + ') || 'Прежняя линия';
    const line = x.scheme_id === null || x.scheme_id === undefined ? 'Нет правила' : `Схема #${x.scheme_id}, линия ${Number(x.line_idx) + 1}`;
    return `<tr><td>${esc(x.item_type === 'goods' ? 'Косметика' : 'Услуга')}: ${esc(x.title)}${x.incomplete ? '<div class="badge eco-badge-warn">Неполные данные</div>' : ''}</td><td>${esc(x.date || '—')}</td><td class="num">${ecoNum(x.quantity, 2)}</td><td class="num">${x.pay_type === 'fixed' ? '—' : ecoMoney(x.base)}${x.abonement_applied ? `<div class="eco-kpi-sub">${x.pay_type === 'fixed' ? 'Оплата абонементом' : 'в т. ч. абонемент'}${typeof x.abonement_applied === 'number' ? ': ' + ecoMoney(x.abonement_applied) : ''}</div>` : ''}</td><td>${esc(rate)}</td><td class="num">${ecoMoney(x.pay)}</td><td>${esc(line)}</td></tr>`;
  }).join('');
  return `<details><summary>Детализация начислений (${rows.length})</summary><div class="tw"><table class="mtbl eco-tbl"><thead><tr><th>Объект</th><th>Дата</th><th>Количество</th><th>База</th><th>Ставка</th><th>Начислено</th><th>Правило</th></tr></thead><tbody>${body}</tbody></table></div></details>`;
}
async function ecoPayrollSync() {
  if (_eco.payrollSyncing) return;
  const month = document.getElementById('ecoPcMonth').value, el = document.getElementById('ecoPcSyncStatus');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { el.textContent = 'Выберите месяц'; return; }
  const btn = document.getElementById('ecoPcSync'); _eco.payrollSyncing = true;
  if (btn) btn.disabled = true;
  el.textContent = 'Обновляем данные абонементов…';
  const refreshes = _eco.payrollRefreshBefore || (_eco.payrollRefreshBefore = {});
  const body = { month };
  if (refreshes[month]) body.refreshBefore = refreshes[month];
  try {
    const r = await api('POST', '/api/economics/payroll-sync', body);
    if (r.complete) delete refreshes[month];
    else if (!refreshes[month] && typeof r.refreshBefore === 'string') refreshes[month] = r.refreshBefore;
    el.textContent = `За ${month}: обработано ${Number(r.processed) || 0}, осталось ${Number(r.pending) || 0}, ошибок ${Number(r.failed) || 0}. ${r.complete ? 'Обновление завершено.' : 'Обновление не завершено — повторите обновление, чтобы продолжить.'}`;
    _eco.report = null; await ecoPayrollCheck();
  } catch (e) { el.textContent = 'Ошибка обновления: ' + e.message; }
  finally { _eco.payrollSyncing = false; if (btn) btn.disabled = false; }
}
// Черновик сохраняет выбранные значения при перерисовке переключателей и пикеров.
function ecoNewLine() { return { itemType: 'service', payType: 'percent', percent: '30', base: 'gross', mult: '', fixed: '', categories: [], services: [], goods: [], goodsCategories: [] }; }
function ecoLineFromApi(l) {
  const legacyFixed = !l.pay_type && Number(l.fixed_per_visit) > 0;
  return { itemType: ecoLineItemType(l), payType: legacyFixed ? '' : l.pay_type || 'percent', legacyFixed,
    legacyPercent: Number(l.percent) || 0, legacyPerVisit: Number(l.fixed_per_visit) || 0,
    percent: String(Number(l.percent) || 0), base: l.base || 'gross', mult: l.payroll_multiplier === null || l.payroll_multiplier === undefined ? '' : String(Number(l.payroll_multiplier)),
    fixed: l.pay_type === 'fixed' ? String(Number(l.fixed_per_unit) || 0) : '', categories: (l.categories || []).map(Number), services: (l.services || []).map(Number),
    goods: (l.goods || []).map(Number), goodsCategories: (l.goods_categories || l.goodsCategories || []).map(Number) };
}
function ecoEditScheme(id) {
  const s = id ? ecoSchemeById(id) : null;
  if (id && !s) return notify('Схема не найдена — обновите вкладку', 'err');
  _eco.schemeDraft = { id: id ? Number(id) : null, title: s ? s.title : '', note: s ? s.note || '' : '', lines: s ? (s.lines || []).map(ecoLineFromApi) : [ecoNewLine()] };
  ecoRenderSchemeForm();
  const t = document.getElementById('ecoSchTitle'); if (t) t.focus();
}
function ecoRenderSchemeForm() {
  const dr = _eco.schemeDraft; const box = document.getElementById('ecoSchemeForm'); if (!dr || !box) return;
  const lines = dr.lines.map((l, i) => `<div class="card eco-line"><div class="eco-line-head"><div class="eco-strong">Линия ${i+1} <span class="eco-kpi-sub" id="ecoLineKind-${i}">${ecoLineIsFallback(l)?'· остальные '+(l.itemType === 'goods' ? 'товары' : 'услуги'):''}</span></div><button class="btn btn-sm" ${UIEvents.attrs("click","economics-26",[UIEvents.value(i)])}>Убрать</button></div>
    ${l.legacyFixed && !l.payType ? `<div class="eco-warnings" role="status">Прежняя линия: ${ecoNum(l.legacyPercent)} % + фикс ${ecoMoney(l.legacyPerVisit)} за визит. Выберите новый режим явно. Новый фикс начисляется за каждую выполненную единицу; прежняя сумма автоматически не переносится.</div>` : ''}
    <div class="eco-form">
      <div class="fg"><label class="fl">Объект начисления</label><select data-eco-item-type="${i}" ${UIEvents.attrs("change","economics.line-item-type",[i])}><option value="service" ${l.itemType !== 'goods' ? 'selected' : ''}>Услуги</option><option value="goods" ${l.itemType === 'goods' ? 'selected' : ''}>Косметика</option></select></div>
      <div class="fg"><label class="fl">Тип оплаты</label><select data-eco-pay-type="${i}" ${UIEvents.attrs("change","economics.line-pay-type",[i])}>${!l.payType ? '<option value="" selected>— выберите новый режим —</option>' : ''}<option value="percent" ${l.payType === 'percent' ? 'selected' : ''}>Процент</option><option value="fixed" ${l.payType === 'fixed' ? 'selected' : ''}>Фикс за единицу</option></select></div>
      ${l.payType === 'percent' ? `<div class="fg"><label class="fl">Процент</label><input data-eco-percent="${i}" type="text" inputmode="decimal" value="${escAttr(l.percent)}" ${UIEvents.attrs("input","economics-27",[i])}></div>
      <div class="fg"><label class="fl">База процента</label><select ${UIEvents.attrs("change","economics-28",[i])}><option value="gross" ${l.base!=='net_of_materials'?'selected':''}>от выручки</option>${l.itemType === 'goods' ? '' : `<option value="net_of_materials" ${l.base==='net_of_materials'?'selected':''}>выручка − материалы</option>`}</select></div>` : ''}
      ${l.payType === 'fixed' ? `<div class="fg"><label class="fl">Фикс за ${l.itemType === 'goods' ? 'проданную единицу' : 'выполненную единицу услуги'}, ₽</label><input data-eco-fixed="${i}" type="text" inputmode="decimal" value="${escAttr(l.fixed)}" ${UIEvents.attrs("input","economics-30",[i])}></div>` : ''}
      <div class="fg"><label class="fl">Коэффициент ФОТ</label><input type="text" inputmode="decimal" placeholder="из настроек: ${escAttr(String(_eco.salonMult))}" value="${escAttr(l.mult)}" ${UIEvents.attrs("input","economics-29",[i])}></div>
    </div>
    ${l.itemType === 'goods' ? ecoPickerHtml(i,'goodsCategories','Категории товаров') + ecoPickerHtml(i,'goods','Товары') : ecoPickerHtml(i,'categories','Категории') + ecoPickerHtml(i,'services','Услуги')}</div>`).join('');
  box.innerHTML = `<div class="card eco-detail"><div class="eco-form">
    <div class="fg"><label class="fl">Название схемы</label><input id="ecoSchTitle" maxlength="120" value="${escAttr(dr.title)}" ${UIEvents.attrs("input","economics-31",[])}></div>
    <div class="fg"><label class="fl">Заметка</label><input maxlength="500" value="${escAttr(dr.note)}" ${UIEvents.attrs("input","economics-32",[])}></div></div>
    ${lines}
    <div class="eco-kpi-sub" style="margin-top:8px">Приоритет: конкретная услуга или товар → категория → остальные. Для услуг и косметики независимые линии «остальные» и проверки пересечений. Фикс начисляется за каждую выполненную или проданную единицу. Пустой коэффициент ФОТ — множитель из настроек.</div>
    <div class="eco-actions" style="margin-top:10px"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-33",[])}>+ Линия</button><button class="btn btn-sm btn-pri" id="ecoSchSave" ${UIEvents.attrs("click","economics-34",[])}>Сохранить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-35",[])}>Отмена</button></div></div>`;
}
function ecoCancelScheme() { _eco.schemeDraft = null; const b = document.getElementById('ecoSchemeForm'); if (b) b.innerHTML = ''; }
function ecoLineField(i, key, value) { const l = _eco.schemeDraft && _eco.schemeDraft.lines[i]; if (l) l[key] = value; }
function ecoAddLine() { if (!_eco.schemeDraft) return; _eco.schemeDraft.lines.push(ecoNewLine()); ecoRenderSchemeForm(); }
function ecoRemoveLine(i) { if (!_eco.schemeDraft) return; _eco.schemeDraft.lines.splice(i, 1); ecoRenderSchemeForm(); }
function ecoPickerList(kind) { return ((_eco.payDicts || {})[kind]) || []; }
function ecoPickerCatTitle(kind, x) {
  if (!['services', 'goods'].includes(kind) || x.category_id === null || x.category_id === undefined) return '';
  const c = ((_eco.payDicts || {})[kind === 'goods' ? 'goodsCategories' : 'categories'] || []).find(y => Number(y.id) === Number(x.category_id));
  return c ? ` <span class="eco-kpi-sub">(${esc(c.title)})</span>` : '';
}
function ecoChipsHtml(i, kind) {
  const l = _eco.schemeDraft.lines[i]; const byId = new Map(ecoPickerList(kind).map(x => [Number(x.id), x]));
  return l[kind].map(id => `<span class="eco-chip">${esc(byId.has(id)?ecoDictLabel(byId.get(id)):`id ${id}`)}<button type="button" title="Убрать" ${UIEvents.attrs("click","economics-36",[UIEvents.value(i),String(kind),UIEvents.value(id)])}>×</button></span>`).join('') || '<span class="eco-kpi-sub">ничего не выбрано</span>';
}
function ecoPickerListHtml(i, kind, q) {
  const l = _eco.schemeDraft.lines[i]; const chosen = new Set(l[kind].map(Number)); const needle = String(q || '').trim().toLowerCase();
  const items = ecoPickerList(kind).filter(x => !needle || ecoDictLabel(x).toLowerCase().includes(needle));
  if (!items.length) return '<div class="eco-kpi-sub" style="padding:6px">Ничего не найдено</div>';
  return items.map(x => `<label class="eco-pick"><input type="checkbox" ${chosen.has(Number(x.id))?'checked':''} ${UIEvents.attrs("change","economics-37",[UIEvents.value(i),String(kind),UIEvents.value(Number(x.id))])}> ${esc(ecoDictLabel(x))}${ecoPickerCatTitle(kind,x)}</label>`).join('');
}
function ecoPickerHtml(i, kind, label) {
  return `<div class="eco-picker"><label class="fl">${label}</label><div class="eco-chips" id="ecoChips-${i}-${kind}">${ecoChipsHtml(i,kind)}</div><input type="text" placeholder="Поиск…" id="ecoPkQ-${i}-${kind}" ${UIEvents.attrs("input","economics-38",[UIEvents.value(i),String(kind)])}><div class="eco-picker-list" id="ecoPk-${i}-${kind}">${ecoPickerListHtml(i,kind,'')}</div></div>`;
}
function ecoPickerFilter(i, kind, q) { const el = document.getElementById(`ecoPk-${i}-${kind}`); if (el) el.innerHTML = ecoPickerListHtml(i, kind, q); }
function ecoPickerToggle(i, kind, id) {
  const l = _eco.schemeDraft && _eco.schemeDraft.lines[i]; if (!l) return;
  const n = Number(id);
  l[kind] = l[kind].includes(n) ? l[kind].filter(x => x !== n) : [...l[kind], n];
  const q = document.getElementById(`ecoPkQ-${i}-${kind}`); ecoPickerFilter(i, kind, q ? q.value : '');
  const chips = document.getElementById(`ecoChips-${i}-${kind}`); if (chips) chips.innerHTML = ecoChipsHtml(i, kind);
  const kindEl = document.getElementById(`ecoLineKind-${i}`); if (kindEl) kindEl.textContent = ecoLineIsFallback(l) ? '· остальные ' + (l.itemType === 'goods' ? 'товары' : 'услуги') : '';
}
async function ecoSaveScheme() {
  const dr = _eco.schemeDraft; if (!dr) return;
  const p = ecoParseSchemeForm({ title: dr.title, note: dr.note, lines: dr.lines, names: ecoPayNames(_eco.payDicts || {}) });
  if (p.error) return notify(p.error, 'err');
  const btn = document.getElementById('ecoSchSave'); if (btn) btn.disabled = true;
  try {
    await api(dr.id ? 'PUT' : 'POST', dr.id ? `/api/economics/pay-schemes/${dr.id}` : '/api/economics/pay-schemes', p.value);
    _eco.schemeDraft = null; _eco.report = null; notify('Схема сохранена'); ecoLoadPay();
  } catch (e) { if (btn) btn.disabled = false; notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoDeleteScheme(id) {
  const s = ecoSchemeById(id);
  if (s && s.assigned && s.assigned.length) return notify('Схема назначена специалистам — сначала снимите назначения', 'err');
  if (!confirm('Удалить схему?')) return;
  try { await api('DELETE', `/api/economics/pay-schemes/${Number(id)}`); _eco.report = null; ecoLoadPay(); } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
function ecoEditAssignment(id) {
  const d = _eco.payDicts || {};
  const a = id ? (_eco.assignments || []).find(x => Number(x.id) === Number(id)) : { staff_yc_id: '', scheme_id: '', valid_from: '', valid_to: '', note: '' };
  if (!a) return notify('Назначение не найдено — обновите вкладку', 'err');
  const opt = (list, sel, label, text) => `<option value="">${label}</option>` + (sel && !list.some(i => String(i.id) === String(sel)) ? `<option value="${escAttr(String(sel))}" selected>id ${esc(String(sel))} (нет в справочнике)</option>` : '') + list.map(i => `<option value="${escAttr(String(i.id))}" ${String(sel) === String(i.id) ? 'selected' : ''}>${esc(text(i))}</option>`).join('');
  document.getElementById('ecoAssignForm').innerHTML = `<div class="card eco-detail"><div class="eco-form">
    <div class="fg"><label class="fl">Сотрудник</label><select id="ecoAStaff">${opt(d.staff||[],a.staff_yc_id,'— выберите —',ecoDictLabel)}</select></div>
    <div class="fg"><label class="fl">Схема</label><select id="ecoAScheme">${opt(_eco.schemes||[],a.scheme_id,'— выберите —',s=>s.title)}</select></div>
    <div class="fg"><label class="fl">Действует с</label><input id="ecoAFrom" type="date" value="${escAttr(a.valid_from||'')}"></div>
    <div class="fg"><label class="fl">по</label><input id="ecoATo" type="date" value="${escAttr(a.valid_to||'')}"></div>
    <div class="fg"><label class="fl">Заметка</label><input id="ecoANote" maxlength="500" value="${escAttr(a.note||'')}"></div></div>
    <div class="eco-kpi-sub" style="margin-top:6px">Период можно не заполнять — схема действует бессрочно.</div>
    <div class="eco-actions" style="margin-top:10px"><button class="btn btn-sm btn-pri" id="ecoASave" ${UIEvents.attrs("click","economics-39",[UIEvents.value(id?Number(id):null)])}>Сохранить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-40",[])}>Отмена</button></div></div>`;
}
async function ecoSaveAssignment(id) {
  const v = (i) => document.getElementById(i).value;
  const p = ecoParseAssignmentForm({ staff: v('ecoAStaff'), scheme: v('ecoAScheme'), from: v('ecoAFrom'), to: v('ecoATo'), note: v('ecoANote') });
  if (p.error) return notify(p.error, 'err');
  const clash = ecoAssignmentsOverlap(_eco.assignments || [], { id, staff_yc_id: p.value.staffYcId, valid_from: p.value.validFrom, valid_to: p.value.validTo });
  if (clash.length) return notify(`Период пересекается с назначением «${(ecoSchemeById(clash[0].scheme_id) || {}).title || '#' + clash[0].scheme_id}» (${clash[0].valid_from || '…'} — ${clash[0].valid_to || '…'})`, 'err');
  const btn = document.getElementById('ecoASave'); if (btn) btn.disabled = true;
  try {
    await api(id ? 'PUT' : 'POST', id ? `/api/economics/pay-assignments/${Number(id)}` : '/api/economics/pay-assignments', p.value);
    _eco.report = null; notify('Назначение сохранено'); ecoLoadPay();
  } catch (e) { if (btn) btn.disabled = false; notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoDeleteAssignment(id) {
  if (!confirm('Снять назначение? Оплата врача за визиты этого периода в отчёте станет 0.')) return;
  try { await api('DELETE', `/api/economics/pay-assignments/${Number(id)}`); _eco.report = null; ecoLoadPay(); } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}

// ── Настройки ──
let _ecoSetSeq = 0;
async function ecoLoadSettings() {
  const el = document.getElementById('ecoSettings'); const seq = ++_ecoSetSeq;
  try {
    const r = await api('GET', '/api/economics/settings');
    if (seq !== _ecoSetSeq) return;
    el.className = '';
    const s = r.settings || {}; const stored = s.acquiring || {};
    const accounts = (r.accounts || []).map(a => ({ title: a.title, ops: a.operations }));
    // кассы, которые есть в настройках, но в оплатах за 12 месяцев уже не встречаются, не теряем при сохранении
    for (const k of Object.keys(stored)) if (!accounts.some(a => a.title === k)) accounts.push({ title: k, ops: null });
    const acc = accounts.map(a => `<div class="fg"><label class="fl">${esc(a.title)} <span class="eco-kpi-sub">${a.ops === null ? '(нет оплат за 12 мес.)' : `(${ecoNum(a.ops)} оп.)`}</span></label><input class="eco-acq" data-account="${escAttr(a.title)}" type="text" inputmode="decimal" value="${escAttr(String(stored[a.title] ?? 0))}"></div>`).join('');
    const sel = (cond) => (cond ? 'selected' : '');
    el.innerHTML = `<div class="card"><div class="bc-head-title">⚙️ Настройки расчёта</div>
      <div class="eco-form" style="margin-top:12px;align-items:start">
        <div class="fg"><label class="fl">Множитель налогов на ФОТ</label><input id="ecoSMult" type="text" inputmode="decimal" value="${escAttr(String(Number(s.payroll_multiplier)))}"><div class="eco-kpi-sub">1,30 — взносы 30 %. Если процент врача «на руки» — 1,494 (= 1,30 / 0,87)</div></div>
        <div class="fg"><label class="fl">База процента врача</label><select id="ecoSBase"><option value="0" ${sel(!s.pay_base_includes_bonuses)}>выручка (после списания бонусов)</option><option value="1" ${sel(s.pay_base_includes_bonuses)}>стоимость услуг до вычета бонусов (как схемы YClients)</option></select></div>
        <div class="fg"><label class="fl">Драйвер постоянных расходов</label><select id="ecoSDriver"><option value="minutes" ${sel(s.allocation_driver!=='visits')}>по минутам визита (рекомендуется)</option><option value="visits" ${sel(s.allocation_driver==='visits')}>поровну на визит</option></select><div class="eco-kpi-sub">По минутам: аренду и администратора потребляет время кабинета. «Поровну» нагружает 15-минутную процедуру как 90-минутную.</div></div>
        <div class="fg"><label class="fl">Ставка УСН, %</label><input id="ecoSUsn" type="text" inputmode="decimal" value="${escAttr(String(Number(s.usn_rate)))}"><div class="eco-kpi-sub">Оценка от положительной операционной прибыли услуги</div></div>
      </div>
      <h4 class="eco-h4">Эквайринг по кассам, %</h4>
      <div class="eco-kpi-sub" style="margin-bottom:8px">Кассы — из оплат за 12 месяцев. С 2026 года комиссия по картам облагается НДС 22 % — закладывайте в процент. Наличные — 0. Допустимо 0–10.</div>
      <div class="eco-form">${acc||'<div class="eco-kpi-sub">Оплат по услугам пока нет</div>'}</div>
      <div class="eco-actions" style="margin-top:14px"><button class="btn btn-pri" id="ecoSSave" ${UIEvents.attrs("click","economics-41",[])}>Сохранить</button><button class="btn" id="ecoSSync" ${UIEvents.attrs("click","economics-42",[])}>⟳ Синхронизировать с YClients сейчас</button></div></div>`;
  } catch (e) { if (seq === _ecoSetSeq) el.innerHTML = `<div class="empty">Ошибка: ${esc(e.message)}</div>`; }
}
async function ecoSaveSettings() {
  const acquiring = [...document.querySelectorAll('.eco-acq')].map(i => ({ account: i.dataset.account, value: i.value }));
  const p = ecoParseSettingsForm({ mult: document.getElementById('ecoSMult').value, base: document.getElementById('ecoSBase').value, driver: document.getElementById('ecoSDriver').value, usn: document.getElementById('ecoSUsn').value, acquiring });
  if (p.error) return notify(p.error, 'err');
  const btn = document.getElementById('ecoSSave'); if (btn) btn.disabled = true;
  try { await api('PUT', '/api/economics/settings', p.value); _eco.report = null; notify('Настройки сохранены'); }
  catch (e) { notify('Ошибка: ' + e.message, 'err'); }
  finally { if (btn) btn.disabled = false; }
}
async function ecoRunSync() {
  const btn = document.getElementById('ecoSSync'); if (btn) btn.disabled = true;
  try {
    const r = await api('POST', '/api/economics/sync'); _eco.report = null;
    notify(r.ok ? 'Синхронизация выполнена' : 'Синхронизация с ошибками: ' + Object.keys(r.errors || {}).join(', '), r.ok ? undefined : 'err');
  } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// ── Постоянные расходы ──
let _ecoFixSeq = 0;
async function ecoLoadFixed() {
  const el = document.getElementById('ecoFixed'); const seq = ++_ecoFixSeq;
  try {
    const r = await api('GET', '/api/economics/fixed-costs');
    if (seq !== _ecoFixSeq) return;
    el.className = '';
    _eco.fixed = r.rows || [];
    const blocks = ecoFixedMonths(_eco.fixed, ecoTodayMsk()).map(m => {
      const rows = ecoFixedForMonth(_eco.fixed, m);
      const tr = rows.map(x => `<tr><td>${esc(ECO_FIXED_CATS[x.category]||x.category)}</td><td>${esc(x.title)}${x.note?`<div class="eco-kpi-sub">${esc(x.note)}</div>`:''}</td><td class="num">${ecoMoney(x.amount_month)}</td><td>${esc(x.month_from.slice(0,7))} — ${x.month_to?esc(x.month_to.slice(0,7)):'…'}</td><td><div class="eco-actions"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-43",[UIEvents.value(Number(x.id))])}>Изменить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-44",[UIEvents.value(Number(x.id))])}>Удалить</button></div></td></tr>`).join('');
      return `<div class="card eco-card-flush" style="margin-bottom:12px"><div class="bc-head" style="padding:12px 16px 0"><div class="bc-head-title">${esc(m)} · ${ecoMoney(ecoFixedTotal(rows))} в месяц</div><button class="btn btn-sm" ${UIEvents.attrs("click","economics-45",[String(m)])}>Скопировать в ${esc(ecoNextMonth(m))}</button></div>
        <div class="tw"><table class="eco-tbl"><thead><tr><th>Статья</th><th>Название</th><th class="num">В месяц</th><th>Действует</th><th></th></tr></thead><tbody>${tr||'<tr><td colspan="5" class="empty">Статей нет</td></tr>'}</tbody></table></div></div>`;
    }).join('');
    el.innerHTML = `<div class="bc-head"><div><div class="bc-head-title">🏢 Постоянные расходы</div><div class="bc-head-sub">Помесячный бюджет по статьям. В отчёте делится по минутам визитов (или поровну) с учётом доли дней месяца в периоде</div></div><button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-46",[])}>+ Статья</button></div><div id="ecoFixedForm"></div>${blocks}`;
  } catch (e) { if (seq === _ecoFixSeq) el.innerHTML = `<div class="empty">Ошибка: ${esc(e.message)}</div>`; }
}
function ecoEditFixed(id) {
  const x = id ? (_eco.fixed || []).find(f => Number(f.id) === Number(id)) : { category: 'rent', title: '', amount_month: '', month_from: ecoTodayMsk().slice(0, 7) + '-01', month_to: null, note: '' };
  if (!x) return notify('Статья не найдена — обновите вкладку', 'err');
  const cats = Object.entries(ECO_FIXED_CATS).map(([k, v]) => `<option value="${escAttr(k)}" ${x.category === k ? 'selected' : ''}>${esc(v)}</option>`).join('');
  document.getElementById('ecoFixedForm').innerHTML = `<div class="card eco-detail" style="margin-bottom:12px"><div class="eco-form">
    <div class="fg"><label class="fl">Статья</label><select id="ecoFCat">${cats}</select></div>
    <div class="fg"><label class="fl">Название</label><input id="ecoFTitle" maxlength="255" value="${escAttr(x.title)}" placeholder="Аренда, 2 этаж"></div>
    <div class="fg"><label class="fl">Сумма в месяц, ₽</label><input id="ecoFAmount" type="text" inputmode="decimal" value="${escAttr(String(x.amount_month===''?'':Number(x.amount_month)))}"></div>
    <div class="fg"><label class="fl">С месяца</label><input id="ecoFFrom" type="month" value="${escAttr(x.month_from.slice(0,7))}"></div>
    <div class="fg"><label class="fl">По месяц (пусто — бессрочно)</label><input id="ecoFTo" type="month" value="${escAttr(x.month_to?x.month_to.slice(0,7):'')}"></div>
    <div class="fg"><label class="fl">Заметка</label><input id="ecoFNote" maxlength="500" value="${escAttr(x.note||'')}"></div>
    </div><div class="eco-actions" style="margin-top:10px"><button class="btn btn-sm btn-pri" id="ecoFSave" ${UIEvents.attrs("click","economics-47",[UIEvents.value(id?Number(id):null)])}>Сохранить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-48",[])}>Отмена</button></div></div>`;
}
async function ecoSaveFixed(id) {
  const v = (i) => document.getElementById(i).value;
  const p = ecoParseFixedForm({ category: v('ecoFCat'), title: v('ecoFTitle'), amount: v('ecoFAmount'), from: v('ecoFFrom'), to: v('ecoFTo'), note: v('ecoFNote') });
  if (p.error) return notify(p.error, 'err');
  const btn = document.getElementById('ecoFSave'); if (btn) btn.disabled = true;
  try { await api(id ? 'PUT' : 'POST', id ? `/api/economics/fixed-costs/${Number(id)}` : '/api/economics/fixed-costs', p.value); _eco.report = null; notify('Сохранено'); ecoLoadFixed(); }
  catch (e) { if (btn) btn.disabled = false; notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoDeleteFixed(id) {
  if (!confirm('Удалить статью?')) return;
  try { await api('DELETE', `/api/economics/fixed-costs/${Number(id)}`); _eco.report = null; ecoLoadFixed(); } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoCopyFixed(month) {
  if (!ecoIsMonth(month)) return;
  const next = ecoNextMonth(month);
  try { const r = await api('POST', `/api/economics/fixed-costs/copy?from=${month}&to=${next}`); _eco.report = null; notify(`Скопировано статей: ${ecoNum(r.copied)} → ${next}`); ecoLoadFixed(); }
  catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}

// ── Аппараты ──
let _ecoEqSeq = 0;
async function ecoLoadEquipment() {
  const el = document.getElementById('ecoEquipment'); const seq = ++_ecoEqSeq;
  try {
    const [r, d] = await Promise.all([api('GET', '/api/economics/equipment'), ecoDicts()]);
    if (seq !== _ecoEqSeq) return;
    el.className = '';
    _eco.equipment = r.rows || [];
    const svcNames = (ids) => (ids || []).length ? (ids || []).map(id => esc(ecoDictName(d.services, id))).join(', ') : '<span class="badge eco-badge-warn">не привязан</span>';
    const rows = _eco.equipment.map(e => `<tr${e.is_active?'':' style="opacity:.5"'}><td>${esc(e.name)}${e.is_active?'':' <span class="badge eco-badge-muted">не активен</span>'}${e.note?`<div class="eco-kpi-sub">${esc(e.note)}</div>`:''}</td><td class="num">${ecoMoney(e.purchase_price)}</td><td>${esc(e.purchase_date||'—')}</td><td class="num">${ecoNum(e.useful_life_months)}</td><td class="num">${ecoNum(Number(e.residual_pct),1)}%</td><td class="num">${ecoMoney(e.maintenance_monthly)}</td><td class="num eco-strong">${ecoMoney(e.monthly&&e.monthly.total!==undefined?e.monthly.total:e.monthly)}</td><td>${svcNames(e.service_ids)}</td><td><div class="eco-actions"><button class="btn btn-sm" ${UIEvents.attrs("click","economics-49",[UIEvents.value(Number(e.id))])}>Изменить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-50",[UIEvents.value(Number(e.id))])}>Удалить</button></div></td></tr>`).join('');
    el.innerHTML = `<div class="bc-head"><div><div class="bc-head-title">🔬 Аппараты</div><div class="bc-head-sub">В месяц = (цена − остаточная) / срок + ТО. Делится только между визитами привязанных услуг. Насадки и картриджи — в техкартах, здесь не дублировать</div></div>
      <div class="eco-actions">${_eco.equipment.length?'':`<button class="btn btn-sm" id="ecoEqSeed" ${UIEvents.attrs("click","economics-52",[])}>Заполнить списком с сайта</button>`}<button class="btn btn-sm btn-pri" ${UIEvents.attrs("click","economics-51",[])}>+ Аппарат</button></div></div>
      <div id="ecoEqForm"></div>
      <div class="card eco-card-flush"><div class="tw"><table class="eco-tbl"><thead><tr><th>Аппарат</th><th class="num">Цена</th><th>Куплен</th><th class="num">Срок, мес</th><th class="num">Остаточная</th><th class="num">ТО/мес</th><th class="num">В месяц</th><th>Услуги</th><th></th></tr></thead><tbody>${rows||'<tr><td colspan="9" class="empty">Реестр пуст — нажмите «Заполнить списком с сайта» или добавьте аппарат</td></tr>'}</tbody></table></div></div>`;
  } catch (e) { if (seq === _ecoEqSeq) el.innerHTML = `<div class="empty">Ошибка: ${esc(e.message)}</div>`; }
}
async function ecoSeedEq() {
  const btn = document.getElementById('ecoEqSeed'); if (btn) btn.disabled = true;
  let done = 0;
  try {
    const { seed } = await api('GET', '/api/economics/equipment/seed');
    for (const s of seed) { await api('POST', '/api/economics/equipment', ecoSeedBody(s)); done++; }
    _eco.report = null; notify(`Добавлено аппаратов: ${done}. Проверьте цены и привяжите услуги`);
  } catch (e) { notify(`Добавлено ${done}, затем ошибка: ${e.message}`, 'err'); }
  finally { _eco.report = null; ecoLoadEquipment(); }
}
async function ecoEditEq(id) {
  let d;
  try { d = await ecoDicts(); } catch (e) { return notify('Ошибка: ' + e.message, 'err'); }
  const x = id ? (_eco.equipment || []).find(e => Number(e.id) === Number(id)) : { name: '', purchase_price: '', purchase_date: '', useful_life_months: 60, residual_pct: 0, maintenance_monthly: 0, service_ids: [], is_active: true, note: '' };
  if (!x) return notify('Аппарат не найден — обновите вкладку', 'err');
  const sel = (x.service_ids || []).map(String);
  const known = new Set((d.services || []).map(s => String(s.id)));
  const missing = sel.filter(i => !known.has(i)).map(i => `<option value="${escAttr(i)}" selected>id ${esc(i)} (нет в справочнике)</option>`).join('');
  const opts = missing + (d.services || []).map(s => `<option value="${escAttr(String(s.id))}" ${sel.includes(String(s.id)) ? 'selected' : ''}>${esc(ecoDictLabel(s))}</option>`).join('');
  const num = (v) => escAttr(v === '' || v === null || v === undefined ? '' : String(Number(v)));
  document.getElementById('ecoEqForm').innerHTML = `<div class="card eco-detail" style="margin-bottom:12px"><div class="eco-form">
    <div class="fg"><label class="fl">Название</label><input id="ecoEName" maxlength="255" value="${escAttr(x.name)}"></div>
    <div class="fg"><label class="fl">Цена покупки, ₽</label><input id="ecoEPrice" type="text" inputmode="decimal" value="${num(x.purchase_price)}"></div>
    <div class="fg"><label class="fl">Дата покупки</label><input id="ecoEDate" type="date" value="${escAttr(x.purchase_date||'')}"></div>
    <div class="fg"><label class="fl">Срок службы, мес</label><input id="ecoELife" type="text" inputmode="numeric" value="${escAttr(String(x.useful_life_months))}"></div>
    <div class="fg"><label class="fl">Остаточная, %</label><input id="ecoERes" type="text" inputmode="decimal" value="${num(x.residual_pct)}"></div>
    <div class="fg"><label class="fl">ТО в месяц, ₽</label><input id="ecoEMaint" type="text" inputmode="decimal" value="${num(x.maintenance_monthly)}"></div>
    <div class="fg"><label class="fl">Активен</label><select id="ecoEActive"><option value="1" ${x.is_active?'selected':''}>да</option><option value="0" ${!x.is_active?'selected':''}>нет</option></select></div>
    <div class="fg" style="grid-column:1/-1"><label class="fl">Услуги (Ctrl/⌘ — несколько)</label><select id="ecoESvc" multiple size="8">${opts}</select></div>
    <div class="fg" style="grid-column:1/-1"><label class="fl">Заметка</label><input id="ecoENote" maxlength="500" value="${escAttr(x.note||'')}"></div>
    </div><div class="eco-actions" style="margin-top:10px"><button class="btn btn-sm btn-pri" id="ecoESave" ${UIEvents.attrs("click","economics-53",[UIEvents.value(id?Number(id):null)])}>Сохранить</button><button class="btn btn-sm" ${UIEvents.attrs("click","economics-54",[])}>Отмена</button></div></div>`;
}
async function ecoSaveEq(id) {
  const v = (i) => document.getElementById(i).value;
  const p = ecoParseEquipmentForm({ name: v('ecoEName'), price: v('ecoEPrice'), date: v('ecoEDate'), life: v('ecoELife'), residual: v('ecoERes'), maint: v('ecoEMaint'), active: v('ecoEActive'), note: v('ecoENote'),
    serviceIds: [...document.getElementById('ecoESvc').selectedOptions].map(o => o.value) });
  if (p.error) return notify(p.error, 'err');
  const btn = document.getElementById('ecoESave'); if (btn) btn.disabled = true;
  try { await api(id ? 'PUT' : 'POST', id ? `/api/economics/equipment/${Number(id)}` : '/api/economics/equipment', p.value); _eco.report = null; notify('Сохранено'); ecoLoadEquipment(); }
  catch (e) { if (btn) btn.disabled = false; notify('Ошибка: ' + e.message, 'err'); }
}
async function ecoDeleteEq(id) {
  if (!confirm('Удалить аппарат?')) return;
  try { await api('DELETE', `/api/economics/equipment/${Number(id)}`); _eco.report = null; ecoLoadEquipment(); } catch (e) { notify('Ошибка: ' + e.message, 'err'); }
}
