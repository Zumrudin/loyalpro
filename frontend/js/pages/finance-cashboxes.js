/* Cashboxes and cashbox movements are tenant-scoped by the finance API. */
const finCashboxesMoney = value => value == null ? 'Нет данных' : (Number(value) < 0 ? '−' : '') + finNum(value) + ' ₽';

function finCashboxesDialog(title) {
  const dialog = document.createElement('dialog');
  dialog.className = 'fin-cashboxes-dialog';
  dialog.innerHTML = `<header><h2>${finEsc(title)}</h2><button type="button" class="btn btn-sec btn-sm" aria-label="Закрыть">×</button></header>
    <div class="fin-cashboxes-content" aria-live="polite"></div>`;
  dialog.querySelector('header button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  return { dialog, content: dialog.querySelector('.fin-cashboxes-content') };
}

function finCashboxesForm(title, fields, submit, afterSave, options = {}) {
  const { dialog, content } = finCashboxesDialog(title);
  content.innerHTML = `<form class="fin-cashboxes-form">${fields}
    <p role="alert"></p><button class="btn btn-pri" type="submit">${finEsc(options.submitText || 'Сохранить')}</button></form>`;
  const form = content.querySelector('form');
  let pending = null;
  let busy = false;
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  const button = form.querySelector('button[type=submit]');
  const fieldsToLock = [...form.querySelectorAll('input,select,textarea')];
  let disabledBeforeSave = null;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const values = pending || Object.fromEntries(new FormData(form));
    if (!pending) disabledBeforeSave = new Map(fieldsToLock.map(el => [el, el.disabled]));
    button.disabled = true;
    dialog.querySelector('header button').disabled = true;
    fieldsToLock.forEach(el => { el.disabled = true; });
    form.querySelector('[role=alert]').textContent = '';
    try {
      await submit(values);
      dialog.close();
      afterSave?.();
    } catch (error) {
      pending = options.retry && (!error.status || error.status === 408 || error.status >= 500) ? values : null;
      form.querySelector('[role=alert]').textContent = pending
        ? 'Результат сохранения неизвестен. Повторите сохранение для проверки.' : error.message;
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = pending ? 'Повторить сохранение' : options.submitText || 'Сохранить';
      dialog.querySelector('header button').disabled = false;
      fieldsToLock.forEach(el => { el.disabled = !!pending || disabledBeforeSave.get(el); });
    }
  });
  return dialog;
}

function finCashboxEdit(box, refresh) {
  const dialog = finCashboxesForm(box ? 'Изменить кассу' : 'Новая касса',
    `<label>Название<input name="title" value="${finEsc(box?.title)}" maxlength="200" required></label>
     <label>Вид кассы<select name="method">${['cash','card','other'].map(method => `<option value="${method}"${box?.method === method ? ' selected' : ''}>${FIN_METHOD[method]}</option>`).join('')}</select></label>
     <label>Порядок<input name="order" type="number" min="-999999" max="999999" value="${box?.order ?? 0}" required></label>
     <div data-acquiring><label>Ставка эквайринга, %<input name="acquiringPercent" inputmode="decimal" maxlength="8" value="${finEsc(box?.acquiringPercent ?? '0')}"></label>
     <label>Поиск банка<input type="search" data-bank-query maxlength="100" placeholder="Название контрагента"></label>
     <label>Банк (необязательно)<select name="acquiringCounterpartyId"><option value="">Не выбран</option>
     ${box?.acquiringCounterparty?.active ? `<option value="${finEsc(box.acquiringCounterparty.id)}" selected>${finEsc(box.acquiringCounterparty.name)}</option>` : ''}
     </select></label><p data-bank-message role="status">${box?.acquiringCounterparty && !box.acquiringCounterparty.active
      ? 'Предыдущий банк в архиве. Ссылка сохраняется в проведённых комиссиях.'
      : box?.acquiringBank && !box.acquiringCounterparty ? 'Прежняя подпись банка: ' + finEsc(box.acquiringBank) : ''}</p></div>`,
    values => api(box ? 'PATCH' : 'POST', '/api/finance/cashboxes' + (box ? '/' + box.id : ''), { ...values, order: Number(values.order) }),
    refresh);
  const method = dialog.querySelector('[name=method]'), settings = dialog.querySelector('[data-acquiring]');
  const search = settings.querySelector('[data-bank-query]'), select = settings.querySelector('[name=acquiringCounterpartyId]');
  const message = settings.querySelector('[data-bank-message]');
  let request = 0, timer;
  async function loadBanks() {
    const current = ++request;
    try {
      const { rows } = await api('GET','/api/finance/recipients?' + new URLSearchParams({type:'counterparty',q:search.value.trim()}));
      if (current !== request || !dialog.open || settings.hidden) return;
      const chosen = select.selectedOptions[0];
      select.replaceChildren(new Option('Не выбран',''));
      for (const row of rows) select.add(new Option(row.name,String(row.id),false,String(row.id) === chosen?.value));
      if (chosen?.value && !rows.some(row => String(row.id) === chosen.value)) select.add(chosen);
      select.value = chosen?.value || '';
      if (message.dataset.error) { message.textContent=''; delete message.dataset.error; }
    } catch (error) {
      if (current !== request || !dialog.open || settings.hidden) return;
      message.textContent = error.message || 'Не удалось загрузить список банков.';
      message.dataset.error = '1';
    }
  }
  search.addEventListener('input',()=>{
    ++request; clearTimeout(timer);
    timer = setTimeout(loadBanks,250);
  });
  dialog.addEventListener('close',()=>clearTimeout(timer),{once:true});
  function showAcquiring() {
    settings.hidden = method.value !== 'card';
    for (const input of settings.querySelectorAll('input,select')) input.disabled = settings.hidden;
    if (!settings.hidden) loadBanks();
  }
  method.addEventListener('change', showAcquiring);
  showAcquiring();
}

function finCashboxOpening(box, refresh) {
  const date = finYmd(new Date());
  finCashboxesForm('Начальный остаток кассы', `<p>${finEsc(box.title)}</p>
    <label>Дата начала учёта (00:00 МСК)<input type="date" name="date" min="2000-01-01" max="${date}" value="${date}" required></label>
    <label>Подтверждённый остаток, ₽<input type="number" step="0.01" name="amount" required></label>`,
  values => api('POST', '/api/finance/cashboxes/' + box.id + '/opening', values), refresh);
}

function finCashboxChart(days) {
  const byDay = new Map(days.map(day => [day.date,day]));
  const today = new Date(finYmd(new Date()) + 'T12:00:00Z');
  const max = Math.max(1,...days.flatMap(day => [Number(day.income || 0),Number(day.expense || 0)]));
  const bars = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(today.getTime() - (29 - index) * 86400000).toISOString().slice(0,10);
    const day = byDay.get(date) || {};
    const label = `${finRu(date)} · Приход ${finCashboxesMoney(day.income || 0)} · Расход ${finCashboxesMoney(day.expense || 0)}`;
    const bar = value => Math.max(0,Number(value || 0) * 100 / max);
    return `<span title="${finEsc(label)}"><i style="height:${bar(day.income)}%"></i><b style="height:${bar(day.expense)}%"></b></span>`;
  }).join('');
  return `<h3>Движение за 30 дней</h3><div class="fin-cashboxes-chart" aria-hidden="true">${bars}</div><p>Зелёный — приход, красный — расход.</p>
    <details><summary>Суммы по дням</summary>${finCashboxActivityTable(days,'Дата',day => finRu(day.date))}</details>`;
}

function finCashboxActivityTable(rows, header, label) {
  return `<table class="fin-cashboxes-table"><thead><tr><th>${header}</th><th>Приход</th><th>Расход</th></tr></thead><tbody>
    ${rows.map(row => `<tr><td>${finEsc(label(row))}</td><td>${finCashboxesMoney(row.income || 0)}</td><td>${finCashboxesMoney(row.expense || 0)}</td></tr>`).join('')}
    ${rows.length ? '' : '<tr><td colspan="3">Движений нет</td></tr>'}</tbody></table>`;
}

async function finCashboxActivity(box) {
  const { dialog, content } = finCashboxesDialog(box.title);
  content.textContent = 'Загрузка…';
  try {
    const data = await api('GET','/api/finance/cashboxes/' + box.id + '/activity');
    if (!dialog.open) return;
    content.innerHTML = `<p>Остаток ${finCashboxesMoney(box.balance)}</p>${finCashboxChart(data.days)}
      <h3>По статьям за 30 дней</h3><p>Доход от продажи абонементов показан за вычетом возвратов. График выше показывает фактическое движение денег.</p>${finCashboxActivityTable(data.articles,'Статья',row => row.title || 'Без статьи')}
      <h3>Последние операции</h3>${data.recent.length ? `<ul>${data.recent.map(row => `<li>
        <button class="btn btn-sec btn-sm" type="button" data-fin-recent="${finEsc(row.id)}">${finRu(finYmd(new Date(row.occurred_at)))} ${finTime(row.occurred_at)}</button>
        ${finEsc(row.title || 'Операция')} · ${finCashboxesMoney(row.amount)} · ${finEsc(FIN_STATUS_SHORT[row.status] || row.status)}</li>`).join('')}</ul>` : '<p>Операций нет.</p>'}`;
    content.addEventListener('click', event => {
      const row = event.target.closest('[data-fin-recent]');
      if (row) finOperationOpen(row.dataset.finRecent);
    });
  } catch (error) { content.textContent = error.message; }
}

let finCashboxesDashboardRequest = 0;
async function loadFinanceCashboxes(target) {
  if (target) {
    await finCashboxesDashboard(target);
    return;
  }
  const { content } = finCashboxesDialog('Кассы и счета');
  await finCashboxesDashboard(content);
}
async function finCashboxesDashboard(content) {
  const request = ++finCashboxesDashboardRequest;
  content.textContent = 'Загрузка касс…';
  try {
    const { accounts } = await api('GET','/api/finance/cashboxes');
    if (request !== finCashboxesDashboardRequest || !content.isConnected) return;
    const owner = typeof ME !== 'undefined' && ME?.role === 'owner';
    const manage = owner || window.financeGrants?.cashboxesWrite === true;
    content.innerHTML = `<div class="fin-cashboxes-actions">
      ${manage && !window.financeGrants?.accountRestricted ? '<button class="btn btn-pri" type="button" data-box-action="new">Новая касса</button>' : ''}
      ${owner ? '<button class="btn btn-sec" type="button" data-box-action="defaults">Способы оплаты</button>' : ''}
      ${finCan('transfer') ? '<button class="btn btn-sec" type="button" data-box-action="transfer">Перевод между кассами</button>' : ''}</div>
      <div class="fin-cashboxes-grid">${accounts.map(box => `<article class="card">
        <h3>${finEsc(box.title)}</h3><p>${finEsc(FIN_METHOD[box.method] || box.method)}${box.active ? '' : ' · Архив'}</p>
        ${box.method === 'card' && Number(box.acquiringPercent) > 0 ? `<p>Эквайринг ${finEsc(Number(box.acquiringPercent).toLocaleString('ru-RU', { maximumFractionDigits: 4 }))}%${box.acquiringCounterparty
          ? ' · ' + finEsc(box.acquiringCounterparty.name) + (box.acquiringCounterparty.active ? '' : ' (архив)')
          : box.acquiringBank ? ' · ' + finEsc(box.acquiringBank) : ''}</p>` : ''}
        <strong>${finCashboxesMoney(box.balance)}</strong>
        <div class="fin-cashboxes-actions">
          <button class="btn btn-sec btn-sm" type="button" data-box-action="activity" data-box-id="${box.id}">Движение</button>
          ${manage ? `<button class="btn btn-sec btn-sm" type="button" data-box-action="edit" data-box-id="${box.id}">Изменить</button>
            ${owner && box.active && !box.startsAt ? `<button class="btn btn-sec btn-sm" type="button" data-box-action="opening" data-box-id="${box.id}">Внести остаток</button>` : ''}
            <button class="btn btn-sec btn-sm" type="button" data-box-action="status" data-box-id="${box.id}">${box.active ? 'В архив' : 'Восстановить'}</button>` : ''}
        </div></article>`).join('') || '<p>Кассы ещё не добавлены.</p>'}</div>`;
    content.onclick = async event => {
      const button = event.target.closest('[data-box-action]');
      if (!button) return;
      const box = accounts.find(row => row.id === Number(button.dataset.boxId));
      const refresh = () => { finCashboxesDashboard(content); if (document.getElementById('finBody')) { finLoadAccounts(); finFetch(); } };
      switch (button.dataset.boxAction) {
        case 'new': finCashboxEdit(null,refresh); break;
        case 'defaults': finPaymentDefaultsOpen(accounts); break;
        case 'edit': finCashboxEdit(box,refresh); break;
        case 'opening': finCashboxOpening(box,refresh); break;
        case 'activity': finCashboxActivity(box); break;
        case 'transfer': finCashboxesTransfer(refresh,accounts); break;
        case 'status':
          if (box.active && !confirm('Перенести кассу в архив?')) break;
          button.disabled = true;
          try { await api('PATCH','/api/finance/cashboxes/' + box.id + '/status',{ active: !box.active }); refresh(); }
          catch (error) { button.disabled = false; notify(error.message,'err'); }
          break;
      }
    };
  } catch (error) { if (request === finCashboxesDashboardRequest) content.textContent = error.message; }
}

async function finCashboxesTransfer(refresh = finFetch, accounts, edit = null) {
  try {
    const boxes = (accounts || (await api('GET','/api/finance/references')).accounts).filter(box => box.active !== false);
    if (boxes.length < 2) throw new Error('Для перевода нужны две доступные кассы.');
    const options = selected => '<option value="">Выберите кассу</option>' + boxes.map(box =>
      `<option value="${box.id}" ${box.id === Number(selected) ? 'selected' : ''}>${finEsc(box.title)}</option>`).join('');
    const now = finPaymentMoscow(edit ? new Date(edit.occurredAt) : new Date());
    const idempotencyKey = crypto.randomUUID();
    finCashboxesForm(edit ? 'Изменить перевод' : 'Перевод между кассами', `<label>Из кассы<select name="from" required>${options(edit?.legs?.[0]?.accountId)}</select></label>
      <label>В кассу<select name="to" required>${options(edit?.legs?.[1]?.accountId)}</select></label><label>Дата и время (МСК)
        <input type="datetime-local" name="time" value="${now.date}T${now.hour}:${now.minute}" required></label>
      <label>Сумма, ₽<input name="amount" inputmode="decimal" maxlength="13" value="${edit ? Math.abs(edit.amount).toFixed(2) : ''}" required></label>
      <label>Комментарий<textarea name="comment" maxlength="2000">${finEsc(edit?.comment)}</textarea></label>`,
    values => {
      if (values.from === values.to) throw Object.assign(new Error('Выберите две разные кассы.'),{ status: 400 });
      return api(edit ? 'PATCH' : 'POST',edit ? '/api/finance/operations/' + edit.id : '/api/finance/transfers',{
        from: values.from,to: values.to,amount: values.amount,occurredAt: values.time + ':00+03:00',comment: values.comment,
        ...(edit ? { revision: edit.revision } : { idempotencyKey }),
      });
    },refresh,{ retry: true });
  } catch (error) { notify(error.message,'err'); }
}

async function finOperationOpen(id) {
  const { dialog, content } = finCashboxesDialog('Финансовая операция');
  content.textContent = 'Загрузка…';
  try {
    const row = await api('GET','/api/finance/operations/' + encodeURIComponent(id));
    if (!dialog.open) return;
    const fields = [['Документ',row.documentNumber],['ID операции',row.id],['Дата и время',`${finRu(row.date)} ${finTime(row.occurredAt)} (МСК)`],
      ['Статья',row.articleTitle],['Касса',row.accountTitle],['Получатель / плательщик',row.recipientName],
      ...(row.passRefund ? (row.kind==='abonement_sale'
        ? [['Оплачено',finCashboxesMoney(row.originalAmount)],['Возвращено',finCashboxesMoney(row.passRefund)],['Доход после возврата',finCashboxesMoney(row.amount)]]
        : [['Возврат абонемента (справочно)',finCashboxesMoney(row.passRefund)]])
        : [['Сумма',finCashboxesMoney(row.amount)]]),
      ['Остаток в кассе',finCashboxesMoney(row.balance)],
      ['Способ',FIN_METHOD[row.method]],['Статус',FIN_STATUS_SHORT[row.status]],['Источник',FIN_ORIGIN[row.origin]],
      ['Автор',row.userName],['Комментарий',row.comment]];
    content.innerHTML = `<dl>${fields.map(([label,value]) => `<dt>${label}</dt><dd>${finEsc(value || '—')}</dd>`).join('')}</dl>
      ${row.legs?.length ? `<h3>Проводки перевода</h3><ul>${row.legs.map(leg => `<li>${finEsc(leg.accountTitle)} · ${finCashboxesMoney(leg.amount)}</li>`).join('')}</ul>` : ''}
      ${row.history?.length ? `<h3>История изменений</h3><ul>${row.history.map(item => `<li>${item.action === 'cancel' ? 'Отмена' : 'Изменение'} · ${finEsc(finRu(finYmd(new Date(item.createdAt))))} ${finEsc(finTime(item.createdAt))} · ${finEsc(item.userName || '—')}</li>`).join('')}</ul>` : ''}
      ${row.refunds?.length ? `<h3>Возвраты в LoyalPro</h3><ul>${row.refunds.map(item => `<li><button type="button" class="btn btn-sec btn-sm" data-refund-id="${finEsc(item.id)}">Возврат · ${finEsc(finCashboxesMoney(item.amount))}</button></li>`).join('')}</ul>` : ''}
      <p role="alert"></p><div class="fin-cashboxes-actions">
      ${row.refundSourceId ? '<button type="button" class="btn btn-sec" data-op="refund-source">Открыть исходную продажу</button>' : ''}
      ${row.refundable ? '<button type="button" class="btn btn-sec" data-op="refund">Оформить возврат</button>' : ''}
      ${row.acquiringSourceId ? '<button type="button" class="btn btn-sec" data-op="acquiring-source">Открыть исходный платёж</button>' : ''}
      ${row.acquiringFeeId ? '<button type="button" class="btn btn-sec" data-op="acquiring-fee">Открыть комиссию эквайринга</button>' : ''}
      ${row.yclientsRecordId || row.outboxId ? '<button type="button" class="btn btn-sec" data-op="visit">Открыть визит</button>' : ''}
      ${row.editable ? '<button type="button" class="btn btn-pri" data-op="edit">Изменить</button>' : ''}
      ${row.cancellable ? '<button type="button" class="btn btn-sec" data-op="cancel">Отменить операцию</button>' : ''}</div>`;
    content.querySelector('[data-op=visit]')?.addEventListener('click', () => {
      dialog.close(); finOpenVisit(row.yclientsRecordId || -row.outboxId);
    });
    for (const [action, linked] of [['acquiring-source', row.acquiringSourceId], ['acquiring-fee', row.acquiringFeeId], ['refund-source', row.refundSourceId]]) {
      content.querySelector('[data-op=' + action + ']')?.addEventListener('click', () => {
        dialog.close(); finOperationOpen(linked);
      });
    }
    content.querySelectorAll('[data-refund-id]').forEach(button => button.addEventListener('click', () => {
      dialog.close(); finOperationOpen(button.dataset.refundId);
    }));
    content.querySelector('[data-op=refund]')?.addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      const alert = content.querySelector('[role=alert]');
      alert.textContent = '';
      try {
        const info = await api('GET', '/api/finance/refunds/' + encodeURIComponent(id));
        if (!dialog.open) return;
        if (info.external) { dialog.close(); finExternalRefunds(id, info); return; }
        if (Number(info.available) <= 0) { alert.textContent = 'Доступный остаток возврата исчерпан.'; return; }
        dialog.close(); finRefundForm(id, info);
      } catch (error) {
        alert.textContent = error.message;
      } finally { button.disabled = false; }
    });
    content.querySelector('[data-op=edit]')?.addEventListener('click', () => {
      dialog.close();
      if (row.transferId) finCashboxesTransfer(finFetch,null,row);
      else finPaymentOpen(row);
    });
    content.querySelector('[data-op=cancel]')?.addEventListener('click', async event => {
      if (!confirm(row.transferId ? 'Отменить обе проводки перевода?' : 'Отменить эту операцию?')) return;
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await api('POST','/api/finance/operations/' + row.id + '/cancel',{ revision: row.revision });
        dialog.close();
        finFetch();
      } catch (error) { button.disabled = false; content.querySelector('[role=alert]').textContent = error.message; }
    });
  } catch (error) { content.textContent = error.message; }
}
function finRefundForm(id, info) {
  const requestKey = crypto.randomUUID();
  const lines = info.lines.filter(line => Number(line.quantity) > 0);
  const tenders = info.tenders?.length > 1 ? info.tenders.filter(tender => Number(tender.amount)>0) : [];
  const fields = info.stock
    ? lines.map(line => `<label>${finEsc(line.title)} · доступно ${finEsc(Number(line.quantity))}
      <input type="number" inputmode="decimal" name="line-${finEsc(line.id)}" min="0" max="${finEsc(line.quantity)}" step="0.0001" value="${finEsc(line.quantity)}"></label>`).join('')
    : `<label>Сумма, ₽<input name="amount" type="number" inputmode="decimal" min="0.01" step="0.01"
      max="${finEsc(info.available)}" value="${finEsc(info.available)}" required></label>`;
  finCashboxesForm('Возврат оплаты', `<p>Доступно к возврату: ${finEsc(finCashboxesMoney(info.available))}.</p>
    <p>Проводка учитывается в LoyalPro. Возврат денег и фискальный чек оформляются отдельно через исходный способ оплаты.</p>
    ${fields}${tenders.length ? `<p>Сумма по выбранным позициям: <output data-refund-total></output></p>
      ${tenders.map(tender=>`<label>${finEsc(tender.account || FIN_METHOD[tender.method])} · доступно ${finEsc(finCashboxesMoney(tender.amount))}
      <input type="number" inputmode="decimal" name="tender-${finEsc(tender.id)}" min="0" max="${finEsc(tender.amount)}" step="0.01" value="${finEsc(tender.amount)}"></label>`).join('')}` : ''}
    <label>Причина<textarea name="reason" maxlength="500" required></textarea></label>`, values => {
    const body = { requestKey, reason: values.reason };
    if (info.stock) body.lines = lines.filter(line => Number(values['line-' + line.id]) > 0)
      .map(line => ({ id: line.id, qty: values['line-' + line.id] }));
    else body.amount = values.amount;
    if (tenders.length) body.tenders = tenders.filter(tender=>Number(values['tender-'+tender.id])>0)
      .map(tender=>({id:tender.id,amount:values['tender-'+tender.id]}));
    return api('POST', '/api/finance/refunds/' + encodeURIComponent(id), body);
  }, () => { finFetch(); finOperationOpen(id); }, { retry: true, submitText: 'Провести в LoyalPro' });
  const output = document.querySelector('dialog[open] [data-refund-total]');
  if (output) {
    const form = output.closest('form');
    const scale = (value, factor) => BigInt(Math.round(Number(value || 0) * factor));
    const update = () => {
      const cents = lines.reduce((sum,line)=>{
        const total = scale(line.originalQuantity,10000), cost = scale(line.cost,100);
        const before = scale(line.returnedQuantity,10000), qty = scale(form.elements['line-'+line.id].value,10000);
        const portion = quantity => (2n * cost * quantity + total) / (2n * total);
        return sum + portion(before+qty) - portion(before);
      },0n);
      output.textContent = finCashboxesMoney(Number(cents)/100);
    };
    form.addEventListener('input',update); update();
  }
}

function finExternalRefunds(id,info) {
  const { dialog,content } = finCashboxesDialog('Сверка внешнего возврата');
  const path = '/api/finance/refunds/' + encodeURIComponent(id);
  const refresh = async () => {
    try { finExternalRefunds(id,await api('GET',path)); }
    catch (error) { notify(error.message,'err'); }
  };
  content.innerHTML = `<p>Проведите возврат во внешней системе. Когда проводка появится в журнале финансов, укажите её ID для сверки.</p>
    ${info.voucher ? '<p>Получите подтверждение остатка сертификата или абонемента до и после корректировки у ответственного за программу.</p>' : ''}
    <p>Доступно для запросов: ${finEsc(finCashboxesMoney(info.available))}</p>
    ${Number(info.available)>0 ? '<button type="button" class="btn btn-pri" data-open-refund>Создать запрос</button>' : ''}
    <ul>${info.rows.map(row=>`<li><strong>${finEsc(finCashboxesMoney(row.amount))}</strong> ·
      ${{verified:'Сверено',pending:'Ожидает внешнюю проводку',needs_review:'Требуется повторная сверка',closed:'Закрыт'}[row.status]} · ${finEsc(row.reason)}
      ${row.voucherRemaining != null ? `<span>Остаток: ${finEsc(Number(row.voucherBefore))} → ${finEsc(Number(row.voucherRemaining))} ${row.voucherUnit==='money'?'₽':'сеансов'}</span>` : ''}
      ${row.evidence ? `<p>${finEsc(row.evidence)}</p>` : ''}
      ${row.reversalId ? `<button type="button" class="btn btn-sec btn-sm" data-review-link="${finEsc(row.reversalId)}">Открыть проводку №${finEsc(row.reversalId)}</button>` : ''}
      ${['pending','needs_review'].includes(row.status) ? `<button type="button" class="btn btn-sec btn-sm" data-reconcile="${finEsc(row.id)}">Сверить проводку</button>` : ''}
      ${row.status==='pending' ? `<button type="button" class="btn btn-sec btn-sm" data-close-request="${finEsc(row.id)}">Закрыть запрос</button>` : ''}
      </li>`).join('')}</ul>`;
  content.querySelector('[data-open-refund]')?.addEventListener('click',()=>{
    dialog.close();
    const requestKey = crypto.randomUUID();
    finCashboxesForm('Запрос внешнего возврата',
      `<label>Сумма, ₽<input name="amount" type="number" min="0.01" max="${finEsc(info.available)}" step="0.01" required></label>
      <label>Причина<textarea name="reason" maxlength="500" required></textarea></label>`,
      values=>api('POST',path+'/external',{...values,requestKey}),refresh,{retry:true,submitText:'Создать запрос'});
  });
  content.querySelectorAll('[data-review-link]').forEach(button=>button.addEventListener('click',()=>{
    dialog.close(); finOperationOpen(button.dataset.reviewLink);
  }));
  content.querySelectorAll('[data-close-request]').forEach(button=>button.addEventListener('click',async ()=>{
    button.disabled=true;
    try { await api('DELETE',path+'/external/'+encodeURIComponent(button.dataset.closeRequest)); dialog.close(); refresh(); }
    catch(error) { notify(error.message,'err'); }
    finally { button.disabled=false; }
  }));
  content.querySelectorAll('[data-reconcile]').forEach(button=>button.addEventListener('click',()=>{
    dialog.close();
    finCashboxesForm('Сверка проводки',
      `<label>ID возвратной проводки<input name="reversalId" type="number" min="1" step="1" required></label>
      ${info.voucher ? '<label>Единица остатка<select name="voucherUnit"><option value="money">Рубли</option><option value="sessions">Сеансы</option></select></label><label>Остаток до корректировки<input name="voucherBefore" type="number" min="0" step="0.0001" required></label><label>Остаток после корректировки<input name="voucherRemaining" type="number" min="0" step="0.0001" required></label>' : ''}
      <label>Подтверждение сверки<textarea name="evidence" maxlength="500" required></textarea></label>`,
      values=>api('PATCH',path+'/external/'+encodeURIComponent(button.dataset.reconcile),values),refresh,{submitText:'Подтвердить сверку'});
  }));
}
