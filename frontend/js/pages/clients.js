// ── CLIENTS PAGE ───────────────────────────────────────────────
// Зависимости: api(), notify(), esc(), openModal(), closeModal()
// avc(), avi(), LVL_B, LVL_L, fireConfetti()

let cPage_ = 1, cSortCol = 'last_visit_at', cSortDir = 'desc';
let bonusTarget = null;

function cId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

// ── Синхронизация карты (старая версия, вызывается из других мест) ──
async function syncClientCard(clientId) {
  try {
    const r = await api('POST', `/api/clients/${clientId}/sync-card`);
    if (r.ok) notify(`Карта синхронизирована. Баланс: ${r.balance} бонусов, транзакций: ${r.transactionsImported}`, 'ok');
    else notify(r.message || 'Карта не найдена', 'err');
  } catch(e) { notify(e.message, 'err'); }
}

// ── Таблица клиентов ───────────────────────────────────────────
function cPage(d) { cPage_ = Math.max(1, cPage_ + d); loadClients(); }

function cFilter() { cPage_ = 1; loadClients(); }

function cSort(col) {
  if (cSortCol === col) {
    cSortDir = cSortDir === 'asc' ? 'desc' : 'asc';
  } else {
    cSortCol = col;
    cSortDir = col === 'name' || col === 'phone' ? 'asc' : 'desc';
  }
  cUpdateSortUI();
  cPage_ = 1;
  loadClients();
}

function cUpdateSortUI() {
  document.querySelectorAll('#page-clients .th-sort').forEach(th => {
    th.classList.remove('asc', 'desc');
    if (th.dataset.col === cSortCol) th.classList.add(cSortDir);
  });
}

function cResetFilters() {
  ['cf-name','cf-phone','cf-bonus-min','cf-bonus-max','cf-spent-min','cf-spent-max',
   'cf-visits-min','cf-visits-max','cf-visit-from','cf-visit-to'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const lvl = document.getElementById('cf-level');
  if (lvl) lvl.value = '';
  const stat = document.getElementById('cstat');
  if (stat) stat.value = '';
  cSortCol = 'last_visit_at'; cSortDir = 'desc';
  cUpdateSortUI();
  cPage_ = 1;
  loadClients();
}

function cGetFilters() {
  const g = id => document.getElementById(id)?.value || '';
  return {
    name:            g('cf-name'),
    phone:           g('cf-phone'),
    level:           g('cf-level'),
    status:          g('cstat'),
    bonus_min:       g('cf-bonus-min'),
    bonus_max:       g('cf-bonus-max'),
    spent_min:       g('cf-spent-min'),
    spent_max:       g('cf-spent-max'),
    visits_min:      g('cf-visits-min'),
    visits_max:      g('cf-visits-max'),
    last_visit_from: g('cf-visit-from'),
    last_visit_to:   g('cf-visit-to'),
  };
}

async function loadClients() {
  try {
    const f = cGetFilters();
    const params = { page: cPage_, limit: 50, sort: cSortCol, sort_dir: cSortDir };
    Object.entries(f).forEach(([k, v]) => { if (v) params[k] = v; });
    const q = new URLSearchParams(params);
    const d = await api('GET', '/api/clients?' + q);
    const tb = document.getElementById('cBody');
    if (!d.clients?.length) { tb.innerHTML = '<tr><td colspan="8" class="empty">Клиенты не найдены</td></tr>'; return; }
    tb.innerHTML = d.clients.map(c => `
      <tr ${UIEvents.attrs("click","clients-1",[UIEvents.value(cId(c.id))])}>
        <td class="c-card-title"><div style="display:flex;align-items:center;gap:9px"><div class="av" style="background:${avc(c.name)};color:#fff;font-size:10px">${esc(avi(c.name))}</div><div style="font-weight:600">${esc(c.name)}</div></div></td>
        <td data-label="Телефон" style="color:var(--t2)">${esc(c.phone||'—')}</td>
        <td data-label="Уровень"><span class="badge ${LVL_B[c.loyalty_level]||'bgr'}">${LVL_L[c.loyalty_level]||'—'}</span></td>
        <td data-label="Бонусы" style="font-weight:700;color:var(--a)">${Number(c.bonus_balance||0).toLocaleString('ru')}</td>
        <td data-label="Потрачено">${parseFloat(c.total_spent||0).toLocaleString('ru')} ₽</td>
        <td data-label="Визитов">${Number(c.visits_count)||0}</td>
        <td data-label="Последний визит" style="color:var(--t3)">${c.last_visit_at?new Date(c.last_visit_at).toLocaleDateString('ru',{day:'numeric',month:'short',year:'numeric'}):'—'}</td>
        <td class="c-card-arrow"><button class="btn btn-sec btn-sm" ${UIEvents.attrs("click","clients-2",[UIEvents.value(cId(c.id))])}>→</button></td>
      </tr>`).join('');
    const shown = Math.min(cPage_ * 50, d.total);
    const from  = d.total === 0 ? 0 : (cPage_ - 1) * 50 + 1;
    document.getElementById('cPager').textContent = `Показано ${from}–${shown} из ${d.total}`;
    cUpdateSortUI();
  } catch(e) { notify(e.message, 'err'); }
}

// ── Карточка клиента ───────────────────────────────────────────
let cdRequest = 0;

function cdBonusHistory(history, local = []) {
  const lctRows = local.map(t => ({
    created_at:    t.txn_date || t.created_at,
    amount:        parseFloat(t.amount || 0),
    description:   t.title || (parseFloat(t.amount || 0) >= 0 ? 'Начисление' : 'Списание'),
    balance_after: t.balance_after,
    _src: 'card'
  }));
  const bonusRows = (history || []).map(t => ({
    created_at:    t.created_at,
    amount:        parseFloat(t.amount || 0),
    description:   t.description || t.type,
    balance_after: t.balance_after,
    _src: 'bonus'
  }));

  const allTxns = lctRows.length > 0
    ? [...lctRows, ...bonusRows.filter(b => !lctRows.some(l =>
        Math.abs(new Date(l.created_at) - new Date(b.created_at)) < 86400000 &&
        Math.abs(l.amount - b.amount) < 0.01
      ))]
    : bonusRows;

  allTxns.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  const rows = allTxns.slice(0, 50).map(t => `
    <tr>
      <td style="color:var(--t3)">${t.created_at ? new Date(t.created_at).toLocaleDateString('ru', {day:'numeric',month:'short',year:'2-digit'}) : '—'}</td>
      <td style="color:${t.amount > 0 ? 'var(--a)' : 'var(--danger)'};font-weight:600">${t.amount > 0 ? '+' : ''}${parseFloat(t.amount).toLocaleString('ru')}</td>
      <td style="color:var(--t2);font-size:12px">${esc(t.description || '—')}</td>
      <td style="font-weight:600">${t.balance_after != null ? parseFloat(t.balance_after).toLocaleString('ru') : '—'}</td>
    </tr>`).join('');

  return `<div class="cd-history-head">
      <h3>История операций</h3>
      <span>${allTxns.length} операций</span>
    </div>
    ${rows?`<div class="cd-history-table"><table><thead><tr><th>Дата</th><th>Сумма</th><th>Описание</th><th>Баланс</th></tr></thead><tbody>${rows}</tbody></table></div>`:'<div class="empty">Нет операций</div>'}`;
}

function cdLoyaltyHtml(c, history) {
  const cardBlock = c.yclients_card_id
    ? `<div class="cd-loyalty-card">
         <div>
           <div style="font-size:12px;color:var(--t3)">Карта YClients</div>
           <div style="font-size:13px;font-weight:600">№${esc(String(c.yclients_card_number||c.yclients_card_id))} · Баланс: <span style="color:var(--a)">${parseFloat(c.yclients_card_balance||0).toLocaleString('ru')} бонусов</span></div>
         </div>
         <button class="btn btn-sec btn-sm" id="syncCardBtn_${cId(c.id)}" ${UIEvents.attrs("click","clients-3",[UIEvents.value(cId(c.id))])}>
           🔄 Синхронизировать карту
         </button>
       </div>`
    : `<div class="cd-loyalty-card">
         Карта лояльности YClients не привязана.
         <button class="btn btn-sec btn-sm" id="syncCardBtn_${cId(c.id)}" ${UIEvents.attrs("click","clients-4",[UIEvents.value(cId(c.id))])}>Найти и привязать</button>
       </div>`;

  return `<div class="cd-summary">
      <div class="sc"><div class="sl">Бонусы (наша БД)</div><div class="sv" style="font-size:20px;color:var(--a)">${Number(c.bonus_balance||0).toLocaleString('ru')}</div></div>
      <div class="sc"><div class="sl">Потрачено</div><div class="sv" style="font-size:20px">${parseFloat(c.total_spent||0).toLocaleString('ru')} ₽</div></div>
      <div class="sc"><div class="sl">Визитов</div><div class="sv" style="font-size:20px">${Number(c.visits_count)||0}</div></div>
    </div>
    ${cardBlock}
    <div class="div"></div>
    <div class="fg"><label class="fl">Ручная корректировка</label>
      <div class="cd-quick-bonus">
        <input type="number" id="qAmt" min="1" step="1" max="2147483647" placeholder="Бонусы" aria-label="Количество бонусов">
        <input type="text" id="qCmt" placeholder="Причина" aria-label="Причина корректировки">
        <button class="btn btn-pri btn-sm" data-bonus-submit ${UIEvents.attrs("click","clients-5",[UIEvents.value(cId(c.id))])}>+ Начислить</button>
        <button class="btn btn-sec btn-sm btn-dng" data-bonus-submit ${UIEvents.attrs("click","clients-6",[UIEvents.value(cId(c.id))])}>− Списать</button>
      </div>
    </div>
    <div class="div"></div>
    <div id="cdBonusHistory">${cdBonusHistory(history)}</div>
    <div id="cardTxnsBlock_${cId(c.id)}"></div>`;
}

async function openCD(id, { isCurrent, section = 'profile' } = {}) {
  id = cId(id);
  if (!id || isCurrent?.() === false) return;
  const modal = document.getElementById('clientModal');
  const title = document.getElementById('cmTitle');
  const body = document.getElementById('cmBody');
  const request = ++cdRequest;
  const active = () => request === cdRequest && modal.classList.contains('open');
  const canRender = () => {
    if (!active()) return false;
    if (isCurrent?.() !== false) return true;
    closeModal('clientModal');
    return false;
  };
  title.textContent = 'Карточка пациента';
  body.innerHTML = '<p class="cd-loading" role="status">Загружаем карточку…</p>';
  openModal('clientModal');
  modal.onkeydown = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      closeModal('clientModal');
    }
    if (event.key !== 'Tab') return;
    const controls = [...modal.querySelectorAll('button, input, textarea, select, summary, a[href], [tabindex]')]
      .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };
  modal.querySelector('.mc')?.focus();
  const transactions = api('GET', '/api/clients/' + id + '/card-transactions').catch(() => null);
  try {
    const { client: c, history, profilePermissions } = await api('GET', '/api/clients/' + id);
    if (!canRender()) return;
    title.textContent = c.name || 'Карточка пациента';
    const icon = key => typeof jrIcon === 'function' ? jrIcon(key) : '';
    const sections = [
      ['profile', 'Карточка клиента', `<div class="cd-profile">
        <div id="cdProfile"></div>
        <aside class="cd-profile-summary">
          <div class="cd-avatar" aria-hidden="true">${icon('user')}</div>
          <div id="cdCommentsHome"><div id="cdComments"></div></div>
        </aside>
      </div>`, 'user'],
      ['stats', 'Статистика', `<h3>Статистика</h3><dl class="cd-stats">
        <dt>Визитов</dt><dd>${Number(c.visits_count)||0}</dd>
        <dt>Последний визит</dt><dd>${c.last_visit_at ? new Date(c.last_visit_at).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'}) : '—'}</dd>
        <dt>Потрачено</dt><dd>${Number(c.total_spent||0).toLocaleString('ru')} ₽</dd>
        <dt>Уровень лояльности</dt><dd>${LVL_L[c.loyalty_level] || '—'}</dd>
        <dt>Бонусы</dt><dd>${Number(c.bonus_balance||0).toLocaleString('ru')}</dd>
      </dl>`, 'list'],
      ['loyalty', 'Лояльность', cdLoyaltyHtml(c, history), 'loyalty'],
      ['comments', 'История комментариев', '<div id="cdCommentsFull"></div>', 'chat'],
      ['purchases', 'Покупки', `<div id="cdPurchases_${id}"></div>`, 'box'],
      ['documents', 'Документы', `<div class="card pf-client" id="cdPaperFolder">${cdPaperFolderHtml(id, c.paper_folder)}</div>
        <div id="edClientBlock_${cId(c.id)}"></div>`, 'folder'],
    ];
    if (typeof mountVisitHistory === 'function' && typeof ME !== 'undefined' && ['owner', 'admin'].includes(ME?.role) &&
      (typeof _navAllowed !== 'function' || _navAllowed('clients'))) {
      sections.splice(1, 0, ['visits', 'История посещений', '<div id="cdVisitHistory"></div>', 'clock']);
    }
    if (profilePermissions?.viewPrescription) {
      sections.push(['sheets', 'Лист назначения', '<div id="cdSheets"></div>', 'file']);
    }
    if (typeof certificatesPage !== 'undefined' && certificatesPage.canView()) {
      sections.push(['certificates', 'Сертификаты', '<div class="card" id="cdGiftCertificates"></div>', 'card']);
    }
    if (!sections.some(([key]) => key === section)) section = 'profile';
    const control = ([key, label, , symbol]) => `<button type="button" data-cd-section="${key}" aria-pressed="${key === section}" aria-controls="cd-panel-${key}">${icon(symbol)}<span>${label}</span></button>`;
    const tools = [['sheets','Лист назначения','file'], ['medical','Медкарта','medcard'], ['visits','История посещений','clock'],
      ['loyalty','Лояльность','loyalty'], ['accounts','Счета клиента','wallet'], ['comments','История комментариев','file']];
    body.innerHTML = `
      <nav class="cd-nav" aria-label="Разделы карточки">
        <div class="cd-links">${sections.map(control).join('')}</div>
        <div class="cd-tools">${tools.map(([key,label,symbol]) => {
          const item = sections.find(s => s[0] === key);
          return item ? control(item) : `<button type="button" disabled title="Раздел недоступен">${icon(symbol)}<span>${label}</span></button>`;
        }).join('')}</div>
      </nav>
      <div class="cd-content">
        ${sections.map(([key, label, content]) => `<section id="cd-panel-${key}" aria-label="${label}" data-cd-panel="${key}"${key === section ? '' : ' hidden'}>${content}</section>`).join('')}
      </div>`;
    const buttons = body.querySelectorAll('[data-cd-section]');
    const panels = body.querySelectorAll('[data-cd-panel]');
    const comments = document.getElementById('cdComments');
    if (comments && typeof mountClientComments === 'function') mountClientComments(comments, id, profilePermissions || {});
    function selectSection(key) {
      buttons.forEach(item => item.setAttribute('aria-pressed', String(item.dataset.cdSection === key)));
      panels.forEach(panel => { panel.hidden = panel.dataset.cdPanel !== key; });
      const link = body.querySelector('.cd-links [aria-pressed="true"]');
      link?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (key === 'visits') expandVisits();
      if (key === 'sheets') cdLoadSheets(document.getElementById('cdSheets'), id);
      if (comments && (key === 'comments' || key === 'profile')) {
        document.getElementById(key === 'comments' ? 'cdCommentsFull' : 'cdCommentsHome').append(comments);
      }
      body.querySelector('.cd-content').scrollTop = 0;
    }
    buttons.forEach(button => { button.onclick = () => selectSection(button.dataset.cdSection); });

    cBindProfileEditor(document.getElementById('cdProfile'), c, profilePermissions, () => {
      if (!active()) return;
      title.textContent = c.name || 'Карточка пациента';
    }, { expanded: true });

    const visits = document.getElementById('cdVisitHistory');
    function expandVisits() {
      const historyPanel = visits?.querySelector('details');
      if (historyPanel) historyPanel.open = true;
    }
    if (visits) {
      mountVisitHistory(visits, id);
    }
    if (section !== 'profile') selectSection(section);
    cdBindPaperFolder(c.id);
    const certificates = document.getElementById('cdGiftCertificates');
    if (certificates) certificatesPage.mountClient(certificates, () => id);
    cdLoadPurchases(id);
    if (typeof edRenderClientBlock === 'function') edRenderClientBlock(c.id);
    transactions.then(result => {
      if (active() && result?.local?.length) document.getElementById('cdBonusHistory').innerHTML = cdBonusHistory(history, result.local);
    });
  } catch(e) {
    if (!canRender()) return;
    body.innerHTML = '<p class="cd-loading" role="alert">Карточку загрузить не удалось.</p>';
    notify(e.message, 'err');
  }
}

async function doSyncCard(clientId) {
  const btn = document.getElementById(`syncCardBtn_${clientId}`);
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Загрузка...'; }
  try {
    const r = await api('POST', `/api/clients/${clientId}/sync-card`);
    if (r.ok) {
      notify(`✓ Карта синхронизирована. Баланс: ${parseFloat(r.balance || 0).toLocaleString('ru')} бонусов. Транзакций загружено: ${r.transactionsImported}`, 'ok');
      if (btn && document.getElementById(btn.id) === btn && document.getElementById('clientModal').classList.contains('open')) {
        openCD(clientId, { section: 'loyalty' });
      }
    } else {
      notify(r.message || 'Карта не найдена у клиента', 'err');
    }
  } catch(e) { notify('Ошибка синхронизации: ' + e.message, 'err'); }
  finally { if (btn) { btn.disabled = false; btn.innerHTML = label; } }
}

async function loadCardTxns(clientId) {
  const el = document.getElementById(`cardTxnsBlock_${clientId}`);
  if (!el) return;
  el.innerHTML = '<div style="margin-top:14px;font-size:13px;color:var(--t3)"><span class="spinner"></span> Загрузка полной истории...</div>';
  try {
    const r = await api('GET', `/api/clients/${clientId}/card-transactions`);
    const txns = r.transactions || [];
    if (!txns.length) { el.innerHTML = '<div class="empty" style="margin-top:10px">История операций пуста</div>'; return; }

    const TYPE_LBL = {accrual:'Начисление',redemption:'Списание',birthday:'День рождения',referral:'Реферал',manual:'Вручную',cancellation:'Отмена',expiry:'Сгорание'};
    const rows = txns.map(t => {
      const amt  = parseFloat(t.amount || 0);
      const date = t.created_at ? new Date(t.created_at).toLocaleDateString('ru', {day:'numeric',month:'short',year:'2-digit'}) : '—';
      const desc = t.description || TYPE_LBL[t.type] || t.type || '—';
      const bal  = parseFloat(t.balance_after || 0);
      const svc  = Array.isArray(t.record_services) ? t.record_services.map(s => s.title || s).join(', ') : '';
      return `<tr>
        <td style="color:var(--t3)">${date}</td>
        <td style="color:${amt >= 0 ? 'var(--a)' : 'var(--danger)'};font-weight:600">${amt >= 0 ? '+' : ''}${amt.toLocaleString('ru')}</td>
        <td style="color:var(--t2);font-size:12px">${esc(desc)}${svc ? '<br><span style="color:var(--t3)">' + esc(svc) + '</span>' : ''}</td>
        <td style="font-weight:600">${bal.toLocaleString('ru')}</td>
      </tr>`;
    }).join('');

    const s = r.summary || {};
    el.innerHTML = `
      <div class="div"></div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <div style="font-size:13px;font-weight:700">Полная история операций (${txns.length})</div>
        <div style="font-size:12px;color:var(--t3)">
          Начислено: <span style="color:var(--a);font-weight:600">+${parseFloat(s.totalAccrued || 0).toLocaleString('ru')}</span> ·
          Списано: <span style="color:var(--danger);font-weight:600">-${parseFloat(s.totalRedeemed || 0).toLocaleString('ru')}</span>
        </div>
      </div>
      <div style="max-height:300px;overflow-y:auto">
        <table><thead><tr><th>Дата</th><th>Сумма</th><th>Описание</th><th>Баланс</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;
  } catch(e) { el.innerHTML = `<div style="margin-top:10px;font-size:12.5px;color:var(--danger)">Ошибка: ${esc(e.message)}</div>`; }
}

let bonusPending = false;
async function adjustBonus(id, sign, modal, amountId, commentId) {
  if (bonusPending) return;
  if (!id) { notify('Выберите клиента', 'err'); return; }
  const input = document.getElementById(amountId);
  const amount = Number(input?.value);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647) {
    notify('Введите целое количество бонусов от 1 до 2 147 483 647', 'err');
    return;
  }
  const description = document.getElementById(commentId)?.value || 'Ручная корректировка';
  const buttons = document.querySelectorAll('[data-bonus-submit]');
  bonusPending = true;
  buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await api('POST', '/api/clients/' + id + '/bonus', { amount: sign * amount, description });
    if (!result?.ok || !Number.isSafeInteger(result.newBalance)) {
      notify('Не удалось подтвердить операцию. Проверьте историю бонусов.', 'err');
      return;
    }
    notify(`${sign > 0 ? 'Начислено' : 'Списано'} ${amount.toLocaleString('ru')}. Остаток ${result.newBalance.toLocaleString('ru')}`, 'ok');
    if (document.getElementById(amountId) === input && (modal !== 'bonusModal' || bonusTarget === id)) {
      input.value = '';
      closeModal(modal);
    }
    if (modal === 'bonusModal' && sign > 0) fireConfetti();
    loadClients();
  } catch (e) { notify(e.message, 'err'); }
  finally {
    bonusPending = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}

function quickB(id, sign) {
  return adjustBonus(id, sign, 'clientModal', 'qAmt', 'qCmt');
}

// ── Бонусный модал (поиск клиента + начисление) ────────────────
async function searchBonusC(q) {
  const el = document.getElementById('bmr'); bonusTarget = null;
  if (!q) { el.innerHTML = ''; return; }
  try {
    const d = await api('GET', '/api/clients?search=' + encodeURIComponent(q) + '&limit=5');
    if (!d.clients?.length) { el.innerHTML = '<div style="font-size:12px;color:var(--t3)">Не найдено</div>'; return; }
    // Never interpolate client names into inline onclick handlers — HTML
    // attribute decoding bypasses esc()/escAttr() and produces XSS.
    // Use data-* + event delegation instead.
    el.innerHTML = d.clients.map(c => `
      <div data-bonus-pick="${cId(c.id)}" data-bonus-balance="${Number(c.bonus_balance) || 0}" style="padding:7px 10px;border:1px solid var(--bd);border-radius:7px;cursor:pointer;margin-bottom:4px;font-size:12.5px">
        <strong>${esc(c.name)}</strong> · ${esc(c.phone || '—')} · <span style="color:var(--a)">${Number(c.bonus_balance) || 0} бонусов</span>
      </div>`).join('');
    if (!el._bonusDelegated) {
      el.addEventListener('click', (e) => {
        const row = e.target.closest('[data-bonus-pick]');
        if (!row) return;
        const id = parseInt(row.dataset.bonusPick, 10);
        const balance = parseFloat(row.dataset.bonusBalance) || 0;
        const name = row.querySelector('strong')?.textContent || '';
        selBC(id, name, balance);
      });
      el._bonusDelegated = true;
    }
  } catch(e) { console.error('searchBonusC:', e); }
}

function selBC(id, name) {
  bonusTarget = id;
  document.getElementById('bms').value = name;
  document.getElementById('bmr').innerHTML = `<div style="font-size:12px;color:var(--a)">✓ ${esc(name)}</div>`;
}

function submitBonus(sign) {
  return adjustBonus(bonusTarget, sign, 'bonusModal', 'bma', 'bmc');
}

function cdPurchasesHtml(rows) {
  if (!rows.length) return '<h3>Покупки</h3><p>Покупок нет</p>';
  return '<h3>Покупки</h3>'+rows.map(r=>`<article class="card"><button class="stock-link" ${UIEvents.attrs("click","clients-7",[UIEvents.value(Number(r.id))])}>${stockDate(r.doc_date)} · ${stockMoney(r.total_cost)}</button>${stockDocBadge(r)}<p>${(r.lines||[]).map(l=>stockEsc(l.title)).join(', ')}</p><p>${(r.payments||[]).map(p=>`${p.method==='cash'?'Наличные':'Карта'}: ${stockMoney(p.amount)}`).join(' · ')||'Без локальной оплаты'}</p></article>`).join('');
}
async function cdLoadPurchases(id) {
  const el=document.getElementById('cdPurchases_'+id);if(!el)return;
  el.textContent='Покупки: загрузка…';
  try { const rows=await api('GET','/api/stock/clients/'+Number(id)+'/purchases');if(document.getElementById('cdPurchases_'+id)===el)el.innerHTML=cdPurchasesHtml(rows); }
  catch (_) { if(document.getElementById('cdPurchases_'+id)===el)el.textContent='Покупки: —'; }
}
function cdOpenPurchase(id) { closeModal('clientModal');location.hash='stock/doc/'+Number(id);navTo('stock',{keepHash:true}); }


function cdPaperFolderHtml(id, folder) {
  const f = folder || {};
  const number = Number(f.number);
  return `<div class="ct">Бумажная папка: ${Number.isInteger(number) && number > 0 ? '№ ' + number : 'номер не назначен'}</div>
    <label><input type="checkbox" id="cdPaperArchive" ${f.archived ? 'checked disabled' : ''}> Архив</label>
    <div class="wd-sub">${f.archived ? 'Архив снимается автоматически после состоявшегося полностью оплаченного визита.' : ''} ${f.prepared ? 'Пакет создан.' : 'Пакет ещё не создан.'} Номер назначается автоматически при записи. При переносе в архив освободите папку от бумаг.</div>
    ${f.archived && f.number ? '<button type="button" class="btn btn-sec btn-sm" id="cdPaperReturn">Убрать подготовленный пакет</button>' : ''}
    ${f.archived && f.archivedAt ? '<div class="wd-sub">В архиве с ' + esc(new Date(f.archivedAt).toLocaleDateString('ru', { timeZone: 'Europe/Moscow' })) + '</div>' : ''}
    ${!f.archived && !f.number ? `<details><summary>Зарегистрировать существующую бумажную папку</summary>
      <label for="cdPaperNumber">Номер уже используемой папки (1–3000)</label>
      <input type="number" min="1" max="3000" step="1" id="cdPaperNumber">
      <button type="button" class="btn btn-sec btn-sm" id="cdPaperNumberSave">Сохранить номер</button></details>` : ''}`;
}

function cdBindPaperFolder(id) {
  const checkbox = document.getElementById('cdPaperArchive');
  if (checkbox) checkbox.addEventListener('change', () => cdSetPaperArchive(id, checkbox));
  const save = document.getElementById('cdPaperNumberSave');
  if (save) save.addEventListener('click', () => cdRegisterPaperNumber(id, save));
  const returnButton = document.getElementById('cdPaperReturn');
  if (returnButton) returnButton.addEventListener('click', () => cdReturnPaperFolder(id, returnButton));
}

async function cdSetPaperArchive(id, checkbox) {
  const archived = checkbox.checked;
  if (archived && !confirm('Бумаги пациента вынуты из папки и перенесены в архив? Номер будет освобождён для другого пациента.')) {
    checkbox.checked = false;
    return;
  }
  checkbox.disabled = true;
  try {
    const result = await api('PATCH', '/api/clients/' + cId(id) + '/paper-folder', { archived });
    // Do not update a different client card opened while the request was running.
    if (document.getElementById('cdPaperArchive') === checkbox) {
      document.getElementById('cdPaperFolder').innerHTML = cdPaperFolderHtml(id, result.paperFolder);
      cdBindPaperFolder(id);
    }
  } catch (e) {
    checkbox.checked = !archived;
    notify(e.message, 'err');
  } finally { checkbox.disabled = false; }
}

async function cdRegisterPaperNumber(id, button) {
  const input = document.getElementById('cdPaperNumber');
  const number = Number(input && input.value);
  if (!Number.isInteger(number) || number < 1 || number > 3000) {
    notify('Укажите номер папки от 1 до 3000', 'err');
    return;
  }
  button.disabled = true;
  try {
    const result = await api('PATCH', '/api/clients/' + cId(id) + '/paper-folder', { number });
    if (document.getElementById('cdPaperNumberSave') === button) {
      document.getElementById('cdPaperFolder').innerHTML = cdPaperFolderHtml(id, result.paperFolder);
      cdBindPaperFolder(id);
    }
  } catch (e) { notify(e.message, 'err'); }
  finally { button.disabled = false; }
}

async function cdReturnPaperFolder(id, button) {
  if (!confirm('Бумаги пациента вынуты из папки и перенесены в архив? Номер будет освобождён для другого пациента.')) return;
  button.disabled = true;
  try {
    const result = await api('PATCH', '/api/clients/' + cId(id) + '/paper-folder', { archived: true });
    if (document.getElementById('cdPaperReturn') === button) {
      document.getElementById('cdPaperFolder').innerHTML = cdPaperFolderHtml(id, result.paperFolder);
      cdBindPaperFolder(id);
    }
  } catch (e) { notify(e.message, 'err'); }
  finally { button.disabled = false; }
}

function cBindProfileEditor(host, client, rights, saved, { expanded = false } = {}) {
  const canEdit = rights?.name || rights?.phone;
  if (!host || !client.id || (!expanded && !canEdit)) return;
  const editor = document.createElement(expanded ? 'div' : 'details');
  editor.className = expanded ? 'cd-profile-fields' : 'jr-fields';
  if (!expanded) {
    const summary = document.createElement('summary');
    summary.textContent = 'Изменить данные клиента';
    editor.append(summary);
  }
  const labels = expanded ? cProfileFields(client) : [
    ['name', 'ФИО', 'text', client.name],
    ['phone', 'Телефон с кодом страны', 'tel', client.phone],
  ];
  const fields = {};
  for (const [key, title, type, value] of labels) {
    const editable = (key === 'name' || key === 'phone') && rights?.[key];
    if (!expanded && !editable) continue;
    const grouped = expanded && (key === 'birthday' || key === 'category');
    const label = document.createElement(grouped ? 'div' : 'label');
    if (expanded) {
      label.className = 'cd-profile-field cd-field-' + key;
      const caption = document.createElement('span');
      caption.className = 'cd-profile-label';
      caption.textContent = title;
      label.append(caption);
    } else {
      label.textContent = title;
    }
    if (grouped) {
      const group = document.createElement('div');
      group.className = 'cd-field-values';
      for (const part of value.length ? value : ['—']) {
        const span = document.createElement('span');
        span.textContent = part;
        group.append(span);
      }
      label.append(group);
      editor.append(label);
      continue;
    }
    const input = document.createElement(type === 'textarea' ? 'textarea' : 'input');
    if (type !== 'textarea') input.type = type;
    input.value = String(value ?? '');
    if (editable) {
      input.maxLength = key === 'phone' ? 24 : 120;
      fields[key] = input;
    } else {
      input.readOnly = true;
      input.placeholder = '—';
    }
    label.append(input);
    editor.append(label);
  }
  host.prepend(editor);
  if (!canEdit) return editor;

  const save = document.createElement('button');
  save.type = 'button';
  save.className = expanded ? 'btn btn-pri' : 'btn btn-sec';
  save.textContent = expanded ? 'Сохранить' : 'Сохранить данные клиента';
  const status = document.createElement('p');
  status.setAttribute('role','status');
  editor.append(save, status);
  save.onclick = async () => {
    const patch = {};
    for (const [key,input] of Object.entries(fields)) {
      const previous = client[key] || '';
      if (previous !== input.value.trim()) patch[key] = {previous, value:input.value.trim()};
    }
    status.textContent = '';
    if (!Object.keys(patch).length) {
      if (!expanded) editor.open = false;
      return;
    }
    save.disabled = true;
    try {
      const result = await api('PATCH', '/api/clients/' + client.id + '/profile', patch);
      if (editor.isConnected) {
        Object.assign(client, result);
        if (expanded) {
          for (const key of Object.keys(patch)) fields[key].value = client[key] || '';
          status.textContent = 'Данные сохранены';
        } else {
          editor.open = false;
        }
        saved(result);
      }
    } catch (e) { status.textContent = e.message; }
    finally { save.disabled = false; }
  };
  return editor;
}

function cProfileFields(client) {
  const yc = client.yclients_data || {};
  const categories = Array.isArray(yc.categories)
    ? yc.categories.map(category => category?.title).filter(title => typeof title === 'string' && title.trim())
    : [];
  const birthDate = client.birthday || yc.birth_date;
  const birthday = birthDate && new Date(birthDate);
  const sex = ['Неизвестно', 'Мужской', 'Женский'];
  const importance = ['Без класса важности', 'Бронза', 'Серебро', 'Золото'];
  return [
    ['name', 'Имя', 'text', client.name],
    ['patronymic', 'Отчество', 'text', yc.patronymic],
    ['surname', 'Фамилия', 'text', yc.surname],
    ['phone', 'Сотовый', 'tel', client.phone],
    ['additionalPhone', 'Дополнительный телефон', 'tel', yc.additional_phone || yc.phone2],
    ['email', 'E-mail', 'email', client.email || yc.email],
    ['category', 'Категория', 'text', categories],
    ['sex', 'Пол', 'text', yc.sex || sex[yc.sex_id]],
    ['importance', 'Важность', 'text', yc.importance || importance[yc.importance_id]],
    ['discount', 'Скидка', 'text', yc.discount === 0 || yc.discount ? String(yc.discount) + ' %' : ''],
    ['card', 'Номер карты', 'text', client.yclients_card_number || yc.card],
    ['birthday', 'Дата рождения', 'text', birthday && Number.isFinite(birthday.getTime())
      ? new Intl.DateTimeFormat('ru-RU', {day:'numeric', month:'long', year:'numeric', timeZone:'Europe/Moscow'})
          .formatToParts(birthday).filter(part => part.type !== 'literal').map(part => part.value)
        : ['—','—','—']],
    ['contract', 'Номер договора', 'text', yc.custom_fields?.['nomer-dogovra']],
    ['note', 'Примечание', 'textarea', yc.comment],
  ];
}

// Client-level list, independent of the currently selected journal appointment.
async function cdLoadSheets(host, clientId, page = 1) {
  if (!host || host.dataset.loading) return;
  host.dataset.loading = 'true';
  host.innerHTML = '<p role="status">Загружаем назначения…</p>';
  try {
    const { rows, total } = await api('GET', '/api/home-care?' + new URLSearchParams({ client_id: clientId, page, limit: 20 }));
    if (!host.isConnected) return;
    const date = value => value ? new Date(value).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }) : '—';
    host.innerHTML = '<h3>Лист назначения</h3>' + (rows.map(row => `
      <article class="cd-sheet">
        <div><strong>${date(row.created_at)} · ${esc(row.specialist_name || 'Специалист не указан')}</strong>
        <p>${row.start_date ? 'Курс с ' + date(row.start_date) : ''}${row.end_date ? ' по ' + date(row.end_date) : ''}</p>
        <p>${esc(row.notes || '')}</p></div>
        <button type="button" class="btn btn-sec" data-preview="${cId(row.id)}">Просмотр</button>
        <button type="button" class="btn btn-sec" data-pdf="${cId(row.id)}">PDF</button>
      </article>`).join('') || '<p class="empty">Назначений пока нет.</p>') +
      `<div class="cd-pages">${page > 1 ? '<button class="btn btn-sec" data-step="-1">Новее</button>' : ''}
      ${page * 20 < total ? '<button class="btn btn-sec" data-step="1">Старее</button>' : ''}</div>`;
    host.onclick = event => {
      const button = event.target.closest('button');
      if (!button) return;
      const { preview, pdf, step } = button.dataset;
      if (preview) hcPrintById(cId(preview));
      if (pdf) hcDownloadPdf(cId(pdf));
      if (step) cdLoadSheets(host, clientId, page + Number(step));
    };
  } catch (e) {
    host.innerHTML = '<p role="alert">Не удалось загрузить назначения.</p><button class="btn btn-sec">Повторить</button>';
    host.querySelector('button').onclick = () => cdLoadSheets(host, clientId, page);
  } finally { delete host.dataset.loading; }
}
