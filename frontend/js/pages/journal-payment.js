// Журнал записи: форма оплаты визита. Общая глобальная область с journal.js (префикс jr).
// Currency, bonus and certificate choices are local. Pass choices are checked
// without saving; «Готово» or confirmed closing commits the session.
const jrKop = value => Math.round((Number(value) || 0) * 100);
const jrRub = value => Number(value).toLocaleString('ru-RU') + ' ₽';
function jrPaymentView(base, session) {
  // Unsent payments the user deletes (dropPayments) return their amount like removes.
  const pays = session?.payments || [], removes = [...(session?.removePayments || []), ...(session?.dropPayments || [])];
  const sum = (list, filter = () => true) => list.filter(filter).reduce((n, p) => n + jrKop(p.amount), 0);
  const baseDue = jrKop(base.due);
  const certificateRemovals = (base.savedCertificates || []).filter(t => session?.removeCertificates?.some(r => r.eventId === t.eventId));
  const due = Math.max(0, baseDue - sum(pays) + sum(removes) - sum(session?.certificates || []) + sum(certificateRemovals));
  const isBonus = p => p.method === 'loyalty_card';
  const bonusNet = sum(pays, isBonus) - sum(removes, isBonus);
  const arrived = pays.some(p => p.confirmArrival === true);
  const methods = (base.methods || []).map(v => {
    if (v.method === 'loyalty_card') {
      const limit = Math.max(0, Math.min(jrKop(v.limit) - bonusNet, due));
      return { ...v, limit: limit / 100, available: limit > 0, unavailableReason: limit > 0 ? null : v.unavailableReason || 'Нет доступных бонусов' };
    }
    // An account was unavailable only because the visit was paid: it reopens when due appears.
    const open = !v.configurationDisabled && (v.available === true || baseDue === 0);
    return { ...v, limit: due / 100, available: open && due > 0, unavailableReason: open && due > 0 ? null : open ? 'Визит оплачен' : v.unavailableReason,
      requiresArrivalConfirmation: v.requiresArrivalConfirmation === true && !arrived };
  });
  return { ...base, due: due / 100, methods };
}
function jrPayTitle(t) {
  if (t.method === 'loyalty_card') return 'Бонусы';
  const m = (journal.payment?.base?.methods || []).find(v => v.method === t.method && Number(v.id) === Number(t.methodId));
  return m ? (m.cash ? 'Наличные' : 'Банковская карта') + ' · ' + m.title : 'Касса';
}
const JR_PAY_STATUS = { confirmed: 'Проведено', queued: 'Проведено', sending: 'Проведено', failed: 'Ошибка отправки' };
const jrPayBadge = status => JR_PAY_STATUS[status] ? `<em class="jr-pay-badge jr-pay-badge-${jrEscape(status)}">${jrEscape(JR_PAY_STATUS[status])}</em>` : '';
// Bill lines: «цена × кол-во, скидка −N ₽ (P %)». Old/live responses carry only `total`.
function jrBillItem(i) {
  const detailed = i.unitPrice !== undefined && i.unitPrice !== null;
  const detail = detailed ? `${jrRub(i.unitPrice)} × ${jrEscape(i.quantity)}${Number(i.discount) > 0 ? `, скидка −${jrRub(i.discount)}${Number(i.discountPercent) > 0 ? ` (${jrEscape(i.discountPercent)} %)` : ''}` : ''}` : `×${jrEscape(i.quantity)}`;
  return `<p>${jrEscape(i.title)}<small>${detail}</small>${i.abonementTitle ? `<small>Абонемент · ${jrEscape(i.abonementTitle)}</small>` : ''}<strong>${jrRub(i.total)}</strong></p>`;
}
function jrBillSummary(data, session) {
  const sm = data.summary;
  if (!sm) return '';
  const sum = (list, filter) => (list || []).filter(filter).reduce((n, x) => n + jrKop(x.amount), 0);
  const isBonus = x => x.method === 'loyalty_card';
  const bonusDelta = sum(session?.payments, isBonus) - sum(session?.removePayments, isBonus) - sum(session?.dropPayments, isBonus);
  const bonus = (data.methods || []).find(v => v.method === 'loyalty_card');
  const row = (label, value, cls = '') => `<div class="jr-bill-sum${cls}"><span>${label}</span><strong>${value}</strong></div>`;
  return `<div class="jr-bill-summary">${row('Без скидки', jrRub(sm.gross))}${Number(sm.discount) > 0 ? row('Скидка', '−' + jrRub(sm.discount)) : ''}${row('Итого к оплате за визит', jrRub(sm.total), ' jr-bill-sum-total')}`
    + `${Number(sm.bonusSpent) > 0 || bonusDelta > 0 ? row('Бонусов списано', jrRub((jrKop(sm.bonusSpent) + bonusDelta) / 100)) : ''}`
    + `${bonus && bonus.balanceAfter !== undefined && bonus.balanceAfter !== null ? row('Баланс бонусов после оплаты', jrRub(Math.max(0, jrKop(bonus.balanceAfter) - bonusDelta) / 100)) : ''}</div>`;
}
function jrPaymentBreakdown(data, session, readOnly = false, heading = 'Оплаты визита') {
  const removed = new Set((session?.removePayments || []).map(t => t.method + ':' + t.transactionId));
  const real = (data.paid || []).map((t, i) => {
    const gone = removed.has(t.method + ':' + t.id);
    return `<div class="jr-paid-row${gone ? ' jr-pay-queued jr-pay-removed' : ''}"><span>${jrEscape(t.title)}${gone ? '<small>будет удалено</small>' : Array.isArray(data.payments) ? jrPayBadge('confirmed') : ''}</span><strong>${jrRub(t.amount)}</strong>${readOnly || t.removable === false ? '' : gone
      ? `<button type="button" data-restore-payment="${i}" title="Не удалять" aria-label="Не удалять транзакцию ${jrEscape(t.title)}">↺</button>`
      : `<button type="button" data-remove-payment="${i}" title="Удалить транзакцию" aria-label="Удалить транзакцию ${jrEscape(t.title)}">${jrIcon('trash')}</button>`}</div>`;
  });
  // Saved in the journal, not confirmed yet: payments and cancellations. A saved
  // payment that has not been sent can be deleted here (dropPayments).
  const dropped = new Set((session?.dropPayments || []).map(d => d.outboxId + ':' + d.opId));
  const server = (Array.isArray(data.payments) ? data.payments : []).filter(t => t.status !== 'confirmed').map((t, i) => {
    if (t.method === 'gift_certificate') return '';
    const cancel = t.kind === 'remove_payment';
    const gone = dropped.has(t.outboxId + ':' + t.opId);
    const button = readOnly || !t.cancellable ? '' : gone
      ? `<button type="button" data-undrop-payment="${i}" title="Не удалять" aria-label="Не удалять оплату ${jrEscape(t.title)}">↺</button>`
      : `<button type="button" data-unqueue-payment="${i}" title="Удалить оплату" aria-label="Удалить оплату ${jrEscape(t.title)}">${jrIcon('trash')}</button>`;
    return `<div class="jr-paid-row jr-pay-queued jr-pay-server${cancel ? ' jr-pay-cancel' : ''}${gone ? ' jr-pay-removed' : ''}"><span>${cancel ? 'Отмена оплаты · ' : ''}${jrEscape(t.title)}${gone ? '<small>будет удалено</small>' : jrPayBadge(t.status)}</span><strong>${cancel ? '−' : ''}${jrRub(t.amount)}</strong>${button}</div>`;
  });
  const queued = (session?.payments || []).map((t, i) => `<div class="jr-paid-row jr-pay-queued"><span>${jrEscape(jrPayTitle(t))}<small>будет передано${t.confirmArrival ? ' · с отметкой прихода' : ''}</small></span><strong>${jrRub(t.amount)}</strong><button type="button" data-drop-payment="${i}" title="Убрать оплату" aria-label="Убрать оплату ${jrEscape(jrPayTitle(t))}">×</button></div>`);
  const passes = (data.savedAbonements || []).map((a,i) => {
    const gone = session?.removeAbonements?.some(r=>r.passId===a.passId);
    const name = jrEscape(a.title+' · № '+a.number);
    const label = gone ? 'Не отменять списание' : 'Отменить списание';
    const control = readOnly || !abonementAllows('undoAbonement') ? '' :
      `<button type="button" data-undo-pass="${i}" title="${label}" aria-label="${label} · ${name}"${session?.payments?.length || session?.abonements?.length || session?.certificates?.length || session?.removeCertificates?.length ? ' disabled' : ''}>${gone ? '↺' : jrIcon('trash')}</button>`;
    return `<div class="jr-paid-row${gone ? ' jr-pay-queued jr-pay-removed' : ''}"><span>${name}<small>${gone ? 'Вернётся на баланс' : 'Списано посещений'}: ${a.quantity}</small></span><strong>${jrRub(a.amount)}</strong>${control}</div>`;
  });
  const hint = data.summary?.hasAbonement ? 'Скидка по абонементу учтена в стоимости услуг' : 'Оплат пока нет';
  return `<h4>${jrEscape(heading)}</h4>${[...real, ...passes, ...jrCertificatePaymentRows(data, session, readOnly), ...server, ...queued].join('') || `<p class="jr-hint">${hint}</p>`}`;
}
function jrPaymentShow(base, opts = {}) {
  const prev = journal.payment;
  const recordId = journal.session?.create ? null : journal.session?.recordId ?? null;
  // A queued create (negative id) is paid like any record (11.11.2026): the
  // server queues the payment package after the create package (create_outbox_id).
  journal.payment = { recordId, base, live: !!opts.live, preferred: opts.preferred || prev?.preferred || 'all', readOnly: false };
  jrRenderPayment(opts.keepScroll !== false);
}
function jrPreferredMethod(v, preferred) {
  if (preferred === 'loyalty') return v.method === 'loyalty_card';
  if (v.method !== 'account') return false;
  return preferred === 'cash' ? v.cash === true : preferred === 'card' ? v.cash !== true : false;
}
function jrAbonementChoicesLocked(session) {
  return !!(session.certificates?.length || session.removeCertificates?.length || session.payments?.length || session.removePayments?.length || session.dropPayments?.length);
}
function jrPaymentAbonements(p, session) {
  const { abonements = [], appliedAbonements = [] } = p.base;
  const redeem = abonementAllows('redeemAbonement');
  const refresh = p.abonementRefresh && (redeem || abonementAllows('undoAbonement'));
  if (!(redeem && (abonements.length || appliedAbonements.length)) && !refresh) return '';
  const occupied = new Set(appliedAbonements.map(a => a.serviceId));
  const locked = jrAbonementChoicesLocked(session);
  const disabled = locked ? ' disabled' : '';
  const row = (a, i, applied) => {
    const name = `${a.title} · № ${a.number}`;
    const label = applied ? 'Убрать' : 'Применить';
    const balance = a.remaining === null ? 'безлимит' : `остаток ${a.remaining}`;
    const quantity = applied ? `Будет списано ${a.quantity}` : `К списанию ${a.quantity} · ${balance}`;
    return `<li><div><strong>${jrEscape(a.serviceTitle)}</strong><span>${jrEscape(name)}</span><small>${jrEscape(quantity)} · скидка ${jrRub(a.amount)}</small></div>
      <button type="button" class="btn btn-sec" data-${applied ? 'remove' : 'apply'}-abonement="${i}" aria-label="${jrEscape(label + ' ' + name + ' · ' + a.serviceTitle)}"${disabled}>${label}</button></li>`;
  };
  const available = redeem ? abonements.map((a, i) => occupied.has(a.serviceId) ? '' : row(a, i, false)).join('') : '';
  const applied = redeem ? appliedAbonements.map((a, i) => row(a, i, true)).join('') : '';
  const reload = refresh ? `<button type="button" class="btn btn-sec" id="jrPayReloadAbonements"${disabled}>${applied ? 'Сбросить выбор и обновить абонементы' : 'Обновить абонементы'}</button>` : '';
  return `<section class="jr-pay-abonements" id="jrPayAbonements" tabindex="-1" aria-labelledby="jrPayAbonementsTitle"><h4 id="jrPayAbonementsTitle">Абонементы</h4>
    ${locked ? '<p class="jr-hint">Уберите изменения в оплатах визита, чтобы изменить выбор абонемента.</p>' : ''}
    ${available || applied ? `<ul>${applied}${available}</ul>` : ''}${reload}</section>`;
}
const JR_PAY_TABS = { quick: 'Быстрая оплата', detailed: 'Детализированная оплата' };
function jrPayTabs(tab) {
  return `<div class="jr-pay-tabs" role="tablist" aria-label="Режим оплаты">${Object.entries(JR_PAY_TABS).map(([key, title]) => {
    const active = tab === key;
    return `<button type="button" class="jr-pay-tab${active ? ' is-active' : ''}" id="${jrPayTabId(key)}" data-pay-tab="${key}" role="tab" aria-selected="${active}" aria-controls="jrPayPanel" tabindex="${active ? 0 : -1}">${title}</button>`;
  }).join('')}</div>`;
}
function jrPayTabId(tab) {
  return tab === 'detailed' ? 'jrPayTabDetailed' : 'jrPayTabQuick';
}
function jrPayAmountKop(value, method) {
  const limit = jrKop(method.limit);
  if (!method.available || limit <= 0) return 0;
  if (value === undefined) return limit;
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) return 0;
  const amount = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount > 0 && amount <= limit ? amount : 0;
}
function jrPayMethodIcon(kind) {
  if (kind !== 'loyalty') return jrIcon(kind === 'cash' ? 'wallet' : kind);
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l2.8 2.5 3.8.2.9 3.7L22 12l-2.5 2.8-.9 3.7-3.8.2L12 22l-2.8-3.3-3.8-.2-.9-3.7L2 12l2.5-3.6.9-3.7 3.8-.2L12 2zM9 15l6-6M9 9h.01M15 15h.01"/></svg>';
}
function jrPayMethods(p, preferredIndex) {
  const detailed = p.tab === 'detailed';
  const methods = p.data.methods.map((method, index) => ({ method, index }));
  const accounts = methods.filter(({ method }) => method.method !== 'loyalty_card');
  const loyalty = methods.filter(({ method }) => method.method === 'loyalty_card');
  accounts.sort((a, b) => Number(!!a.method.cash) - Number(!!b.method.cash));
  const card = ({ method, index }) => {
    const kind = method.method === 'loyalty_card' ? 'loyalty' : method.cash ? 'cash' : 'card';
    const title = kind === 'loyalty' ? (detailed ? 'Карта лояльности' : 'Кешбэк') : kind === 'cash' ? 'Наличные' : 'Банковская карта';
    const subtitle = `<span class="jr-pay-card-subtitle">${jrEscape(method.title)}</span>`;
    const available = method.available && jrKop(method.limit) > 0;
    const preferred = index === preferredIndex ? ' is-preferred' : '';
    const balance = method.balance == null ? '' : `<small class="jr-pay-card-meta">Баланс: ${jrRub(method.balance)}</small>`;
    const needed = available ? `${kind === 'loyalty' ? (detailed ? 'Доступно к списанию' : 'Спишется') : (detailed ? 'Доступно к оплате' : 'К оплате')}: ${jrRub(method.limit)}` : jrEscape(method.unavailableReason || 'Недоступно для оплаты');
    const info = `${balance}<small class="jr-pay-card-meta" id="jrPayLimit${index}">${needed}</small>${method.requiresArrivalConfirmation ? '<small class="jr-pay-card-meta">Требуется подтверждение прихода</small>' : ''}`;
    const label = `<strong class="jr-pay-card-title">${title}</strong>`;
    if (!detailed) {
      return `<button type="button" class="jr-pay-method jr-pay-quick-card${preferred}" data-method-index="${index}"${available ? '' : ' disabled'}>
        <span class="jr-pay-card-heading"><span class="jr-pay-method-icon jr-pay-icon-${kind}">${jrPayMethodIcon(kind)}</span>
        <span>${label}${kind === 'loyalty' ? subtitle : ''}</span></span>${kind === 'loyalty' ? '' : subtitle}${info}</button>`;
    }
    return `<article class="jr-pay-method jr-pay-detailed-card${preferred}" aria-labelledby="jrPayCardTitle${index}">
      <div id="jrPayCardTitle${index}">${label}${subtitle}</div>
      <label class="jr-pay-amount">Сумма к оплате, ₽ <input id="jrPayAmount${index}" data-pay-amount="${index}" type="text" inputmode="decimal" autocomplete="off" aria-describedby="jrPayLimit${index} jrPayAuto${index}"${available ? '' : ' disabled'}></label>
      <small id="jrPayAuto${index}" hidden>Рассчитано автоматически</small>
      ${info}<button type="button" id="jrPaySubmit${index}" class="btn btn-sec jr-pay-card-submit" data-method-index="${index}" aria-label="Оплатить · ${title} · ${jrEscape(method.title)}" disabled>Оплатить</button></article>`;
  };
  if (!methods.length) return '<p>Способы оплаты недоступны.</p>';
  if (!detailed) return `<div class="jr-payment-methods jr-pay-quick">${[...accounts, ...loyalty].map(card).join('')}</div>`;
  return `${accounts.length ? `<div class="jr-payment-methods jr-pay-detailed">${accounts.map(card).join('')}</div>` : ''}${loyalty.length ? `<h4 class="jr-pay-loyalty-heading">Лояльностью</h4><div class="jr-payment-methods jr-pay-detailed">${loyalty.map(card).join('')}</div>` : ''}`;
}
// Only explicit clicks add payments to the session. Drafts are keyed by method
// and account id because the list may be reordered by a visit recalculation.
const jrPayKey = method => method.method + method.id;
const jrSplitValue = cents => cents > 0 ? String(cents / 100).replace('.', ',') : '';
function jrSplitInput(p, method, value) {
  const key = jrPayKey(method);
  const amounts = p.amounts ||= {};
  amounts[key] = value;
  if (method.method !== 'account') return;
  if (!value && p.autoKey === key) {
    p.autoKey = null;
    return;
  }
  const opposite = p.data.methods.filter(m => m.method === 'account' && m.available && !!m.cash !== !!method.cash);
  const targets = opposite.length > 1 ? opposite.filter(m => m.defaultAccount) : opposite;
  p.autoKey = targets.length === 1 && value ? jrPayKey(targets[0]) : null;
  if (p.autoKey) delete amounts[p.autoKey];
  // Never silently correct an invalid amount as it is being typed.
  const reserved = p.data.methods.reduce((sum, m) => {
    const other = jrPayKey(m);
    return sum + (other !== key && amounts[other] ? jrPayAmountKop(amounts[other], m) : 0);
  }, 0);
  const entered = jrPayAmountKop(value, method);
  p.manualKey = entered && entered + reserved <= jrKop(p.data.due) ? key : null;
}
function jrRefreshSplit(p) {
  const methods = p.data.methods;
  const amounts = p.amounts || {};
  let rest = jrKop(p.data.due), invalid = false;
  const values = methods.map(method => {
    const key = jrPayKey(method);
    const value = method.available ? amounts[key] || '' : '';
    if (value && key !== p.manualKey) {
      const cents = jrPayAmountKop(value, method);
      if (!cents) invalid = true;
      rest -= cents;
    }
    return value;
  });
  const manual = methods.findIndex(m => jrPayKey(m) === p.manualKey && m.available);
  const auto = methods.findIndex(m => jrPayKey(m) === p.autoKey && m.available);
  let adjusted = false;
  if (manual >= 0) {
    const requested = jrKop(values[manual].replace(',', '.'));
    if (requested > rest && !invalid && rest >= 0) {
      values[manual] = jrSplitValue(rest);
      adjusted = true;
    }
    rest -= Math.min(requested, Math.max(0, rest));
  }
  if (auto >= 0) values[auto] = invalid ? '' : jrSplitValue(rest);
  p.splitInvalid = invalid || rest < 0;
  const hint = jrEl('jrSplitHint');
  hint.textContent = p.splitInvalid ? 'Проверьте суммы и доступные лимиты. Остаток к оплате — ' + jrRub(p.data.due) + '.'
    : adjusted ? 'Сумма уменьшена до остатка после остальных списаний. Проверьте её перед оплатой.'
    : auto >= 0 && rest > 0 ? 'Остаток подставлен автоматически. Нажмите «Оплатить» для каждого выбранного способа.' : '';
  hint.hidden = !hint.textContent;
  methods.forEach((method, index) => {
    const input = jrEl('jrPayAmount' + index);
    const value = values[index];
    if (input.value !== value) input.value = value;
    const valid = jrPayAmountKop(value, method) > 0 && rest >= 0;
    input.setAttribute('aria-invalid', String(Boolean(value && !valid)));
    jrEl('jrPaySubmit' + index).disabled = !valid || invalid;
    jrEl('jrPayAuto' + index).hidden = !(value && (index === auto || (adjusted && index === manual)));
  });
}
function jrBindPayTabs(p) {
  for (const [tab, other] of [['quick', 'detailed'], ['detailed', 'quick']]) {
    const button = jrEl(jrPayTabId(tab));
    const select = next => {
      if (journal.busy || p.tab === next) return;
      if (p.arrival) jrMessage('');
      p.tab = next;
      jrRenderPayment();
      jrEl(jrPayTabId(next)).focus?.({ preventScroll: true });
    };
    button.onclick = () => select(tab);
    button.onkeydown = e => {
      const next = { ArrowLeft: other, ArrowRight: other, Home: 'quick', End: 'detailed' }[e.key];
      if (!next) return;
      e.preventDefault();
      select(next);
    };
  }
  if (p.tab !== 'detailed') return;
  p.data.methods.forEach((method, index) => {
    const input = jrEl('jrPayAmount' + index);
    input.oninput = () => {
      jrSplitInput(p, method, input.value);
      jrRefreshSplit(p);
      if (p.arrival) {
        jrClearArrivalConfirmation();
        jrMessage('Сумма изменилась. Выберите способ оплаты заново.');
      }
    };
  });
  jrRefreshSplit(p);
}
function jrRenderPayment(keepScroll = true) {
  const p = journal.payment, session = journal.session;
  if (!p || !session) return;
  const data = jrPaymentView(p.base, session);
  p.tab ||= 'quick';
  p.data = data; delete p.arrival;
  const scroll = jrEl('jrModalBody').scrollTop;
  const dirty = jrSessionPending();
  const preferred = v => v.available && v.limit && jrPreferredMethod(v, p.preferred);
  const preferredDefault = data.methods.findIndex(v => v.defaultAccount && v.available && v.limit && (p.preferred === 'all' || preferred(v)));
  const preferredIndex = preferredDefault >= 0 ? preferredDefault : data.methods.findIndex(preferred);
  const bill = `<aside class="jr-payment-bill"><h3>Общий счёт</h3>${(data.items || []).map(jrBillItem).join('')}${jrBillSummary(data, session)}<div class="jr-bill-total">${data.summary ? 'Остаток к оплате' : 'К оплате'} <strong>${jrRub(data.due)}</strong></div>${jrPaymentBreakdown(data, session, p.readOnly)}${data.summary?.breakdownIncomplete ? '<p class="jr-hint">Оплата учтена. Детализация из YClients получена не полностью.</p>' : ''}`;
  const fullyPaid = data.due === 0 && !dirty && !p.readOnly
    && (data.savedCertificates?.length || data.summary?.hasAbonement || Number(data.summary?.paidConfirmed) > 0 || (data.paid || []).some(t => Number(t.amount) > 0))
    && !(data.pending || []).length && !(data.payments || []).some(t => t.status !== 'confirmed')
    && !Number(data.summary?.paidQueued);
  if (fullyPaid) {
    const canDownload = Number(data.summary?.paidConfirmed)>0 && p.recordId != null && typeof ME !== 'undefined' && ['owner','admin'].includes(ME?.role);
    const receiptButton = canDownload ? '<button type="button" class="btn btn-sec" id="jrPayReceipt">Скачать чек PDF</button>' : '';
    jrEl('jrModalBody').innerHTML = `<div class="jr-payment-layout jr-payment-complete-layout"><aside class="jr-payment-bill"><h3>Общий счёт</h3>${(data.items || []).map(jrBillItem).join('')}${jrBillSummary(data, session)}${jrPaymentBreakdown(data, session, false, 'Оплачено')}${data.summary?.breakdownIncomplete ? '<p class="jr-hint">Детализация из YClients получена не полностью.</p>' : ''}</aside><section class="jr-payment-content jr-payment-complete-content"><header><h3>Оплата визита</h3>${receiptButton}<button type="button" class="btn btn-sec" id="jrPayClose">Закрыть</button></header><div class="jr-payment-complete-message" role="status"><div class="jr-payment-check" aria-hidden="true">${jrIcon('check')}</div><h3>Оплачено полностью</h3></div>${p.recordId != null ? '<div class="jr-actions"><button type="button" class="btn btn-sec" id="jrPayBack">К записи</button></div>' : ''}</section></div>`;
    jrEl('jrModalBody').scrollTop = keepScroll ? scroll : 0;
    if (canDownload) jrEl('jrPayReceipt').onclick = () => finReceiptDownload('visit', p.recordId);
    jrEl('jrPayClose').onclick = () => jrClose();
    if (p.recordId != null) jrEl('jrPayBack').onclick = () => jrPayBack(p.recordId);
    jrBindPaymentRows();
    return;
  }
  const header = '<header class="jr-pay-header"><h3>Оплата визита</h3><button type="button" class="btn btn-sec" id="jrPayClose">Закрыть</button></header>';
  if (p.readOnly) {
    jrEl('jrModalBody').innerHTML = `<div class="jr-payment-layout">${bill}${data.due === 0 ? '<div class="jr-payment-success" role="status">✓ Будет оплачено полностью</div>' : ''}</aside><section class="jr-payment-content">${header}<p class="jr-hint">Оплата сейчас недоступна.</p><div class="jr-actions"><button type="button" class="btn btn-pri" id="jrPayDone">Готово</button><button type="button" class="btn btn-sec" id="jrPayBack">К записи</button></div></section></div>`;
    jrEl('jrModalBody').scrollTop = keepScroll ? scroll : 0;
    jrEl('jrPayDone').onclick = jrPayDone;
    jrEl('jrPayClose').onclick = () => jrClose();
    jrEl('jrPayBack').onclick = () => jrPayBack(p.recordId);
    return;
  }
  jrEl('jrModalBody').innerHTML = `<div class="jr-payment-layout">${bill}${data.due === 0 ? `<div class="jr-payment-success" role="status">✓ ${dirty ? 'Будет оплачено полностью' : 'Оплачено полностью'}</div>` : ''}</aside>
    <section class="jr-payment-content">${header}${jrPayTabs(p.tab)}
      <div id="jrPayPanel" class="jr-pay-panel" role="tabpanel" aria-labelledby="${jrPayTabId(p.tab)}">${p.tab === 'detailed' ? '<p id="jrSplitHint" class="jr-hint" role="status" hidden></p>' : ''}
        ${jrPayMethods(p, preferredIndex)}
        <div id="jrPayArrival" role="group" aria-label="Приход клиента и оплата" aria-live="polite" hidden></div>
        ${jrPaymentLookup(p, session)}
        ${jrPaymentCertificates(p, session)}
        ${jrPaymentAbonements(p, session)}
      </div>
      <p class="jr-hint">${data.methods.some(v => v.requiresArrivalConfirmation && v.available) ? 'Подтвердите фактический приход при оплате в кассу. Статус визита станет «Пришёл». ' : ''}Чтобы сохранить выбранные оплаты, нажмите «Готово».</p>
      <div class="jr-actions jr-pay-actions">${p.recordId != null ? '<button type="button" class="btn btn-sec" id="jrPayBack">К записи</button>' : ''}<button type="button" class="btn btn-pri" id="jrPayDone">Готово</button></div>
    </section></div>`;
  jrEl('jrModalBody').scrollTop = keepScroll ? scroll : 0;
  jrEl('jrPayDone').onclick = jrPayDone;
  jrEl('jrPayClose').onclick = () => jrClose();
  if (p.recordId != null) jrEl('jrPayBack').onclick = () => jrPayBack(p.recordId);
  jrBindPayTabs(p);
  jrBindPaymentRows();
}
function jrBindPaymentRows() {
  const body = jrEl('jrModalBody');
  body.querySelectorAll('[data-method-index]').forEach(b => b.onclick = () => jrPayMethod(Number(b.dataset.methodIndex)));
  body.querySelectorAll('[data-remove-payment]').forEach(b => b.onclick = () => jrRemovePayment(Number(b.dataset.removePayment)));
  body.querySelectorAll('[data-restore-payment]').forEach(b => b.onclick = () => jrRestorePayment(Number(b.dataset.restorePayment)));
  body.querySelectorAll('[data-drop-payment]').forEach(b => b.onclick = () => jrDropPayment(Number(b.dataset.dropPayment)));
  body.querySelectorAll('[data-unqueue-payment]').forEach(b => b.onclick = () => jrUnqueuePayment(Number(b.dataset.unqueuePayment), true));
  body.querySelectorAll('[data-undrop-payment]').forEach(b => b.onclick = () => jrUnqueuePayment(Number(b.dataset.undropPayment), false));
  body.querySelectorAll('[data-undo-pass]').forEach(b => b.onclick = () => jrUndoPass(Number(b.dataset.undoPass)));
  body.querySelectorAll('[data-apply-abonement]').forEach(b => b.onclick = () => jrChooseAbonement(Number(b.dataset.applyAbonement)));
  body.querySelectorAll('[data-remove-abonement]').forEach(b => b.onclick = () => jrChooseAbonement(Number(b.dataset.removeAbonement), true));
  jrBindCertificatePayments(body);
  const reload = jrEl('jrPayReloadAbonements');
  if (reload) reload.onclick = () => jrPreviewAbonements([]);
}
function jrChooseAbonement(index, remove = false) {
  if (!abonementAllows('redeemAbonement')) return;
  const p = journal.payment, session = journal.session;
  const row = (remove ? p?.base.appliedAbonements : p?.base.abonements)?.[index];
  if (!row || !session) return;
  const selections = session.abonements || [];
  const { passId, serviceId, version } = row;
  if (remove) return jrPreviewAbonements(selections.filter(a => a.serviceId !== serviceId));
  if (!selections.some(a => a.serviceId === serviceId)) {
    return jrPreviewAbonements([...selections, { passId, serviceId, version }]);
  }
}
function jrUndoPass(index) {
  if (!abonementAllows('undoAbonement')) return;
  const s = journal.session, item = journal.payment?.base.savedAbonements?.[index];
  if (!item || !s || s.payments?.length || s.abonements?.length || s.certificates?.length || s.removeCertificates?.length) return;
  const removed = s.removeAbonements || [];
  const {passId,version} = item;
  return jrPreviewAbonements([],removed.some(r=>r.passId===passId)
    ? removed.filter(r=>r.passId!==passId) : [...removed,{passId,version}]);
}
async function jrPreviewAbonements(selections, removals = []) {
  const p = journal.payment, session = journal.session, request = journal.modalRequest;
  if (!p || p.readOnly || !session || journal.busy || session.payments?.length) return;
  const redeem = abonementAllows('redeemAbonement'), undo = abonementAllows('undoAbonement');
  if ((!redeem && !undo) || (selections.length && (!redeem || jrAbonementChoicesLocked(session))) || (removals.length && !undo)) return;
  const current = () => p === journal.payment && session === journal.session && request === journal.modalRequest;
  const focused = document.activeElement;
  let updated = false, conflict = false;
  await jrWithBusy('Проверяем абонементы…', async () => {
    try {
      const body = jrSessionBody();
      if (selections.length) body.abonements = selections;
      else delete body.abonements;
      if (removals.length) body.removeAbonements = removals;
      else delete body.removeAbonements;
      // The payment view applies pending payment removals separately.
      delete body.removePayments;
      delete body.dropPayments;
      let options;
      if (body.create || body.abonements || body.removeAbonements) {
        const result = await jrSubmitSession('sessions/validate', body);
        if (!result) return;
        options = result.options;
      } else {
        options = await jrApi(`payments/${p.recordId}?local=1`);
      }
      if (!current()) return;
      if (!options) throw new Error('Не удалось пересчитать оплату. Повторите действие.');
      session.abonements = selections;
      session.removeAbonements = removals;
      p.base = options;
      p.abonementRefresh = false;
      updated = true;
      jrMessage('');
    } catch (e) {
      if (!current()) return;
      if (e.status === 409) p.abonementRefresh = conflict = true;
      jrMessage(e.message);
    }
  });
  if (!current()) return;
  if (updated || conflict) {
    jrRenderPayment();
    const target = jrEl('jrPayAbonements') || jrEl('jrPayDone');
    target?.focus?.({ preventScroll: true });
  } else focused?.focus?.({ preventScroll: true });
}
function jrClearArrivalConfirmation() {
  if (journal.payment) delete journal.payment.arrival;
  const host = jrEl('jrPayArrival');
  if (host) { host.hidden = true; host.innerHTML = ''; }
}
function jrAddPayment(payment) {
  if (!journal.session || !journal.payment) return;
  const p = journal.payment;
  const key = payment.method + payment.methodId;
  if (p.amounts) delete p.amounts[key];
  if (p.manualKey === key) p.manualKey = null;
  if (p.autoKey === key) p.autoKey = null;
  (journal.session.payments ||= []).push(payment);
  jrMessage('');
  jrRenderPayment();
}
function jrConfirmArrivalPayment(selection) {
  if (journal.busy) return;
  const p = journal.payment, method = p?.data?.methods?.[selection?.index];
  if (!selection || p?.arrival !== selection || selection.modalRequest !== journal.modalRequest) return;
  if (method?.method !== 'account' || method.requiresArrivalConfirmation !== true || !method.available) { jrClearArrivalConfirmation(); return; }
  const entered = p.tab === 'detailed' ? jrEl('jrPayAmount' + selection.index).value : undefined;
  const cents = jrPayAmountKop(entered, method);
  if (p.tab !== selection.tab || cents === 0 || cents !== jrKop(selection.payment.amount)) {
    jrClearArrivalConfirmation(); jrMessage('Сумма изменилась. Выберите способ оплаты заново.'); return;
  }
  jrClearArrivalConfirmation();
  jrAddPayment({ ...selection.payment, confirmArrival: true });
}
function jrPayMethod(index) {
  if (journal.busy) return;
  const p = journal.payment, method = p?.data?.methods?.[index];
  if (p?.readOnly || !method?.available || !method.limit) return;
  jrClearArrivalConfirmation();
  if (journal.session?.payments?.length >= 10) return jrMessage('В одном сохранении можно добавить не более 10 оплат.');
  if (p.tab === 'detailed' && p.splitInvalid) return jrMessage('Проверьте суммы в полях оплаты.');
  const entered = p.tab === 'detailed' ? jrEl('jrPayAmount' + index).value : undefined;
  const cents = jrPayAmountKop(entered, method);
  if (cents === 0) {
    jrMessage('Укажите сумму больше нуля, не превышающую доступный лимит, с точностью до копеек.');
    return;
  }
  const amount = cents / 100;
  const payment = { method: method.method, methodId: method.id, amount };
  if (method.method === 'account' && method.requiresArrivalConfirmation === true) {
    const selection = { index, payment, tab: p.tab, modalRequest: journal.modalRequest }; p.arrival = selection;
    const host = jrEl('jrPayArrival');
    host.innerHTML = `<div class="jr-pay-review"><p>Оплата изменит статус визита на <strong>«Пришёл»</strong>. Подтверждайте только фактический приход клиента.</p><p><strong>${jrEscape(method.title)} · ${jrRub(amount)}</strong></p><div class="jr-actions"><button type="button" class="btn btn-pri" id="jrPayArrivalConfirm">Оплатить и отметить приход</button><button type="button" class="btn btn-sec" id="jrPayArrivalCancel">Отмена</button></div></div>`;
    host.hidden = false;
    host.scrollIntoView?.({ block: 'nearest' });
    jrEl('jrPayArrivalConfirm').onclick = () => jrConfirmArrivalPayment(selection);
    jrEl('jrPayArrivalCancel').onclick = () => { jrClearArrivalConfirmation(); jrMessage(''); };
    jrMessage('Подтвердите приход клиента и выбранную оплату.');
    return;
  }
  jrAddPayment(payment);
}
function jrRemovePayment(index) {
  if (journal.busy || !journal.session || journal.payment?.readOnly) return;
  const t = journal.payment?.base?.paid?.[index];
  if (!t || t.removable === false) return;
  if (journal.session.certificates?.length) return jrMessage('Сначала уберите выбранный сертификат или сохраните оплату.');
  const list = (journal.session.removePayments ||= []);
  if (!list.some(x => x.method === t.method && x.transactionId === t.id)) list.push({ transactionId: t.id, method: t.method, methodId: t.methodId, amount: t.amount });
  jrRenderPayment();
}
function jrRestorePayment(index) {
  if (journal.busy || !journal.session) return;
  const t = journal.payment?.base?.paid?.[index];
  if (!t) return;
  journal.session.removePayments = (journal.session.removePayments || []).filter(x => !(x.method === t.method && x.transactionId === t.id));
  jrRenderPayment();
}
function jrDropPayment(index) {
  if (journal.busy || !journal.session?.payments?.[index]) return;
  const [removed] = journal.session.payments.splice(index, 1);
  // Arrival is confirmed once for the visit, on the first remaining account.
  if (removed.confirmArrival) {
    const next = journal.session.payments.find(t => t.method === 'account');
    if (next) next.confirmArrival = true;
  }
  jrRenderPayment();
}
// Delete (on) / keep (off) a payment saved in the journal and not sent yet.
function jrUnqueuePayment(index, on) {
  if (journal.busy || !journal.session || journal.payment?.readOnly) return;
  const t = (journal.payment?.base?.payments || []).filter(x => x.status !== 'confirmed')[index];
  if (!t?.cancellable) return;
  if (on && journal.session.certificates?.length) return jrMessage('Сначала уберите выбранный сертификат или сохраните оплату.');
  const same = d => d.outboxId === t.outboxId && d.opId === t.opId;
  const list = (journal.session.dropPayments || []).filter(d => !same(d));
  if (on) list.push({ outboxId: t.outboxId, opId: t.opId, method: t.method, amount: t.amount });
  journal.session.dropPayments = list;
  jrRenderPayment();
}
function jrPayDone() {
  if (journal.busy) return;
  const p = journal.payment;
  if (p?.arrival) return jrMessage('Подтвердите приход или отмените выбранную оплату.');
  if (p?.tab === 'detailed' && p.data.due > 0 && p.data.methods.some((m,i) => m.available && jrEl('jrPayAmount' + i).value)) {
    if (!jrSessionPending()) return jrMessage('Сначала нажмите «Оплатить» для выбранного способа.');
    if (!confirm('В полях остались неподтверждённые суммы. Сохранить только добавленные оплаты? Остаток — ' + jrRub(p.data.due))) return;
  }
  if (jrSessionPending()) return jrSave(jrSessionBody());
  jrClose(true);
}
function jrPayBack(recordId) {
  if (journal.busy) return;
  if (jrSessionPending()) {
    if (typeof confirm === 'function' && confirm('Сохранить изменения?')) return jrSave(jrSessionBody());
  }
  return jrOpen(recordId);
}
// The payment form is built from LoyalPro data only (13.11.2026): no live request.
async function jrOpenPayment(recordId, preferred = 'all') {
  const request = ++journal.modalRequest;
  journal.slotRequest++; journal.draft = null; journal.payment = null;
  const session = journal.session = jrNewSession({ recordId, payments: [], removePayments: [], dropPayments: [] });
  jrShowModal('Оплата визита', true);
  jrEl('jrModal').className = 'jr-dialog jr-dialog-wide jr-dialog-card jr-dialog-payment';
  const current = () => request === journal.modalRequest && journal.session === session;
  try {
    const data = await jrApi(`payments/${recordId}?local=1`);
    if (!current()) return false;
    jrPaymentShow(data, { preferred, keepScroll: false });
    return true;
  } catch (e) {
    if (!current()) return false;
    jrMessage(e.message);
    jrEl('jrModalBody').innerHTML = '<button type="button" class="btn btn-sec" id="jrPayReload">Повторить загрузку оплаты</button>';
    jrEl('jrPayReload').onclick = () => jrOpenPayment(recordId, preferred);
    return false;
  }
}

function jrCertificateCan(p, action) {
  return Number(p?.recordId) > 0 && !p.readOnly && jrCanEditJournal() && p.base.certificateAccess?.[action] === true;
}

function jrCertificateLimit(choice, due) {
  return Math.floor(Math.min(jrKop(choice.available), jrKop(due)) / 100);
}

function jrCertificateForfeit(choice, amount) {
  if (!choice.requiresForfeitConfirmation) return 0;
  if (choice.balance == null) return null;
  return Math.max(0, jrKop(choice.balance) - jrKop(amount)) / 100;
}

function jrCertificateForfeitText(value) {
  return value == null ? 'При списании неиспользованный остаток сгорит' : `При списании сгорит ${jrRub(value)}`;
}

function jrCanSearchPaymentCertificate(p, session) {
  return jrCertificateCan(p, 'lookup') && p.data.due >= 1 && !session.removeCertificates?.length
    && !session.removePayments?.length && !session.dropPayments?.length && !session.removeAbonements?.length
    && !session.edit && !session.move && !session.status && !(session.certificates?.length >= 10);
}

function jrCanSearchPaymentAbonement(p, session) {
  return !p.readOnly && abonementAllows('redeemAbonement') && !jrAbonementChoicesLocked(session)
    && (p.base.abonements || []).some(a => !p.base.appliedAbonements?.some(applied => applied.serviceId === a.serviceId));
}

function jrPaymentLookup(p, session) {
  if (!jrCanSearchPaymentCertificate(p, session) && !jrCanSearchPaymentAbonement(p, session)) return '';
  return `<form class="jr-pay-lookup" id="jrCertificateLookup" autocomplete="off">
    <label class="jr-pay-lookup-label" for="jrCertificateCode">Номер абонемента или сертификата</label>
    <input class="jr-pay-lookup-input" id="jrCertificateCode" type="password" maxlength="100" placeholder="000000" required spellcheck="false">
    <button class="btn btn-sec jr-pay-lookup-button" type="submit" aria-label="Найти">${jrIcon('search')}</button>
  </form>`;
}

async function jrLookupPaymentInstrument() {
  const p = journal.payment, session = journal.session, field = jrEl('jrCertificateCode');
  if (!p || !session || !field || journal.busy) return;
  const number = field.value.trim();
  field.value = '';
  if (!number) return jrMessage('Введите номер абонемента или сертификата.');
  if (jrCanSearchPaymentAbonement(p, session)) {
    const index = p.base.abonements.findIndex(a => String(a.number) === number
      && !p.base.appliedAbonements?.some(applied => applied.serviceId === a.serviceId));
    if (index >= 0) {
      delete p.certificateChoices;
      jrMessage('');
      jrRenderPayment();
      const panel = jrEl('jrPayAbonements');
      panel?.querySelectorAll('[data-apply-abonement]').forEach(button => {
        if (String(p.base.abonements[button.dataset.applyAbonement].number) === number) {
          button.closest('li').classList.add('is-found');
        }
      });
      panel?.querySelector(`[data-apply-abonement="${index}"]`)?.focus();
      return;
    }
  }
  if (jrCanSearchPaymentCertificate(p, session) && /^[a-z0-9]{6,32}$/i.test(number)) {
    return jrLookupCertificates(number);
  }
  delete p.certificateChoices;
  jrRenderPayment();
  jrEl('jrCertificateCode')?.focus?.();
  jrMessage('По этому номеру нет доступных абонементов или сертификатов.');
}

function jrPaymentCertificates(p, session) {
  if (!jrCanSearchPaymentCertificate(p, session)) return '';
  if (!p.certificateChoices) return '<section id="jrCertificatePanel" hidden></section>';
  const choices = p.certificateChoices?.map((choice, index) => {
    const limit = jrCertificateLimit(choice, p.data.due);
    const used = session.certificates?.some(c => c.id === choice.id);
    const forfeit = jrCertificateForfeit(choice, limit);
    return `<li><strong>${jrEscape(choice.title)}</strong>${choice.linksClient ? '<small>После оплаты сертификат появится в карточке клиента визита.</small>' : '<small>Клиент не определён. Списание пройдёт без привязки.</small>'}${choice.balance == null ? '' : `<small>Остаток на сертификате: ${jrRub(choice.balance)}</small>`}<small>Доступно к оплате визита: ${jrRub(limit)}</small>
      ${used ? '<small>Сертификат уже выбран</small>' : limit < 1 ? '<small>Списание для визита недоступно</small>' : `
        <label>Сумма списания, ₽ <input id="jrCertificateAmount${index}" type="number" min="1" max="${limit}" step="1" value="${limit}"></label>
        ${choice.requiresForfeitConfirmation ? `<label class="jr-certificate-confirm" id="jrCertificateForfeitLabel${index}"${forfeit === 0 ? ' hidden' : ''}><input id="jrCertificateForfeit${index}" type="checkbox"> <span id="jrCertificateForfeitText${index}">${jrCertificateForfeitText(forfeit)}</span></label>` : ''}
        <button type="button" class="btn btn-sec" data-apply-certificate="${index}">Применить</button>`}</li>`;
  }).join('');
  return `<section class="jr-pay-certificates" aria-labelledby="jrPayCertificates" id="jrCertificatePanel" tabindex="-1">
    <h4 id="jrPayCertificates">Сертификаты</h4>
    ${choices ? `<ul>${choices}</ul>` : '<p class="jr-hint" role="status">Подходящих сертификатов нет.</p>'}
  </section>`;
}

function jrCertificatePaymentRows(data, session, readOnly) {
  const canUndo = !readOnly && jrCertificateCan(journal.payment, 'undo');
  const saved = (data.savedCertificates || []).map((t, i) => {
    const removed = session?.removeCertificates?.some(r => r.eventId === t.eventId);
    const label = removed ? 'Сохранить списание' : 'Отменить списание';
    const control = canUndo && !session?.certificates?.length
      ? `<button type="button" data-review-certificate="${i}" aria-label="${label} · ${jrEscape(t.title)}" title="${label}"${removed && session?.payments?.length ? ' disabled' : ''}>${removed ? '↺' : jrIcon('trash')}</button>`
      : '';
    return `<div class="jr-paid-row${removed ? ' jr-pay-queued jr-pay-removed' : ''}"><span>Сертификат · ${jrEscape(t.title)}${removed ? '<small>Баланс будет восстановлен</small>' : ''}</span><strong>${jrRub(t.amount)}</strong>${control}</div>`;
  });
  const publicRows = (data.payments || []).filter(t => t.method === 'gift_certificate' && t.status === 'confirmed'
    && !data.savedCertificates?.some(item => String(item.id) === String(t.methodId)))
    .map(t => `<div class="jr-paid-row"><span>Сертификат · ${jrEscape(t.title)}</span><strong>${jrRub(t.amount)}</strong></div>`);
  const queued = (session?.certificates || []).map((t, i) => `<div class="jr-paid-row jr-pay-queued"><span>Сертификат · ${jrEscape(t.title)}<small>Будет списано</small></span><strong>${jrRub(t.amount)}</strong><button type="button" data-drop-certificate="${i}" aria-label="Убрать сертификат · ${jrEscape(t.title)}">×</button></div>`);
  return [...saved, ...publicRows, ...queued, ...(canUndo && saved.length ? ['<div id="jrCertificateUndoReview" hidden></div>'] : [])];
}

function jrBindCertificatePayments(body) {
  const search = jrEl('jrCertificateLookup');
  if (search) search.onsubmit = event => { event.preventDefault(); void jrLookupPaymentInstrument(); };
  journal.payment?.certificateChoices?.forEach((choice, index) => {
    const field = jrEl('jrCertificateAmount' + index);
    if (!field || !choice.requiresForfeitConfirmation) return;
    field.oninput = () => {
      const amount = Number(field.value);
      const forfeit = jrCertificateForfeit(choice, amount);
      jrEl('jrCertificateForfeit' + index).checked = false;
      jrEl('jrCertificateForfeitLabel' + index).hidden = forfeit === 0 || !Number.isSafeInteger(amount) || amount < 1;
      jrEl('jrCertificateForfeitText' + index).textContent = jrCertificateForfeitText(forfeit);
    };
  });
  body.querySelectorAll('[data-apply-certificate]').forEach(b => b.onclick = () => jrApplyCertificate(Number(b.dataset.applyCertificate)));
  body.querySelectorAll('[data-drop-certificate]').forEach(b => b.onclick = () => jrDropCertificate(Number(b.dataset.dropCertificate)));
  body.querySelectorAll('[data-review-certificate]').forEach(b => b.onclick = () => jrReviewCertificateUndo(Number(b.dataset.reviewCertificate)));
}

async function jrServiceCertificatePayment(recordId) {
  if (journal.busy || !jrCanEditJournal() || recordId <= 0) return;
  const field = jrEl('jrServiceCertificateCode');
  const code = field.value.trim();
  if (!/^[a-z0-9]{6,32}$/i.test(code)) {
    jrMessage('Введите от 6 до 32 латинских букв или цифр.');
    return;
  }
  if (typeof jrStockHasDirtyGoods === 'function' && jrStockHasDirtyGoods()) {
    jrMessage('Перед оплатой сохраните изменения товаров.');
    return;
  }
  if (journal.session?.edit && !confirm('Сохранить изменения записи и перейти к поиску сертификата?')) return;
  field.value = '';
  if (!await jrPayFromCard(recordId) || journal.payment?.recordId !== recordId) return;
  if (!jrCertificateCan(journal.payment, 'lookup') || !jrEl('jrCertificatePanel')) {
    jrMessage('Оплата сертификатом для этой записи недоступна.');
    return;
  }
  await jrLookupCertificates(code);
  jrEl('jrCertificatePanel')?.scrollIntoView?.({ block: 'nearest' });
}

async function jrLookupCertificates(serviceCode) {
  const p = journal.payment, session = journal.session, request = journal.modalRequest;
  if (journal.busy || !session || !jrCanSearchPaymentCertificate(p, session)) return;
  const field = jrEl('jrCertificateCode');
  const code = serviceCode ?? field?.value.trim();
  if (field) field.value = '';
  if (!/^[a-z0-9]{6,32}$/i.test(code || '')) { jrMessage('Код сертификата должен содержать от 6 до 32 латинских букв или цифр.'); return; }
  const current = () => p === journal.payment && session === journal.session && request === journal.modalRequest;
  await jrWithBusy('Ищем сертификаты…', async () => {
    try {
      const result = await jrApi(`payments/${p.recordId}/certificates`, { code });
      if (!current()) return;
      p.certificateChoices = result.certificates || [];
      jrMessage('');
    } catch (e) {
      if (!current()) return;
      delete p.certificateChoices;
      jrMessage(e.status === 403 ? 'Поиск сертификатов недоступен.' : 'Не удалось найти сертификаты. Повторите поиск.');
    }
  });
  if (!current()) return;
  jrRenderPayment();
  jrEl('jrCertificatePanel')?.focus?.();
}

function jrApplyCertificate(index) {
  const p = journal.payment, session = journal.session, choice = p?.certificateChoices?.[index];
  if (journal.busy || !session || !choice || !jrCanSearchPaymentCertificate(p, session)
    || session.certificates?.some(c => c.id === choice.id)) return;
  const amount = Number(jrEl('jrCertificateAmount' + index)?.value);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > jrCertificateLimit(choice, p.data.due)) {
    jrMessage('Укажите сумму целыми рублями в пределах доступного остатка.');
    return;
  }
  const needsConfirmation = jrCertificateForfeit(choice, amount) !== 0;
  const confirmForfeit = needsConfirmation && jrEl('jrCertificateForfeit' + index)?.checked === true;
  if (needsConfirmation && !confirmForfeit) {
    jrMessage('Подтвердите сгорание неиспользованного остатка.');
    return;
  }
  (session.certificates ||= []).push({ id: choice.id, title: choice.title, selectionToken: choice.selectionToken, amount, confirmForfeit: !!confirmForfeit });
  delete p.certificateChoices;
  jrMessage('');
  jrRenderPayment();
  (jrEl('jrCertificateCode') || jrEl('jrPayDone'))?.focus?.({ preventScroll: true });
}

function jrDropCertificate(index) {
  const session = journal.session;
  if (journal.busy || !session?.certificates?.[index]) return;
  session.certificates.splice(index, 1);
  jrMessage('');
  jrRenderPayment();
}

function jrReviewCertificateUndo(index) {
  const p = journal.payment, session = journal.session;
  const item = p?.base.savedCertificates?.[index];
  if (journal.busy || !session || !item || !jrCertificateCan(p, 'undo') || session.certificates?.length) return;
  if (session.removeCertificates?.some(r => r.eventId === item.eventId)) {
    if (session.payments?.length) return;
    session.removeCertificates = session.removeCertificates.filter(r => r.eventId !== item.eventId);
    jrMessage('');
    jrRenderPayment();
    return;
  }
  const panel = jrEl('jrCertificateUndoReview');
  panel.innerHTML = `<div class="jr-pay-review"><p>${jrEscape(item.title)} · ${jrRub(item.amount)}. Баланс сертификата будет восстановлен после сохранения.</p>
    <label>Причина отмены <input id="jrCertificateReason" maxlength="600"></label>
    <div class="jr-actions"><button type="button" class="btn btn-sec" id="jrCertificateUndoConfirm">Отменить списание</button><button type="button" class="btn btn-sec" id="jrCertificateUndoDismiss">Закрыть</button></div></div>`;
  panel.hidden = false;
  jrEl('jrCertificateUndoConfirm').onclick = () => jrUndoCertificate(index);
  jrEl('jrCertificateUndoDismiss').onclick = () => { panel.hidden = true; panel.innerHTML = ''; };
  jrEl('jrCertificateReason').focus();
}

function jrUndoCertificate(index) {
  const p = journal.payment, session = journal.session;
  const item = p?.base.savedCertificates?.[index];
  if (journal.busy || !session || !item || !jrCertificateCan(p, 'undo') || session.certificates?.length
    || session.removeCertificates?.some(r => r.eventId === item.eventId)) return;
  const reason = jrEl('jrCertificateReason')?.value.trim();
  if (!reason) { jrMessage('Укажите причину отмены списания.'); return; }
  if (Array.from(reason).length > 300) { jrMessage('Укажите причину длиной до 300 символов.'); return; }
  (session.removeCertificates ||= []).push({ eventId: item.eventId, reason });
  jrMessage('');
  jrRenderPayment();
  jrEl('jrPayDone')?.focus?.({ preventScroll: true });
}
