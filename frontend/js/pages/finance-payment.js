// Manual documents are local financial operations. Server derives salon and author.
const finPaymentState = { open: false, dirty: false, busy: false, generation: 0, search: 0,
  timer: null, hidden: [], references: null, recipient: null, key: null, pending: null };
function finPaymentMoscow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: p.hour, minute: p.minute };
}
function finPaymentAmount(value) {
  const s = String(value).trim().replace(',', '.');
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(s)) throw new Error('Введите сумму с точностью до копеек');
  const [whole, fraction = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 999999999999) throw new Error('Укажите положительную сумму не больше 9 999 999 999,99 ₽');
  return `${Number(whole)}.${fraction.padEnd(2, '0')}`;
}
function finPaymentEl(id) { return document.getElementById(id); }
function finPaymentError(message) { const el = finPaymentEl('finPaymentError'); if (el) el.textContent = message || ''; }
function finPaymentType() { return document.querySelector('input[name="finPaymentRecipientType"]:checked')?.value || 'counterparty'; }
function finPaymentLock() {
  const s = finPaymentState;
  const fields = finPaymentEl('finPaymentFields');
  if (fields) fields.disabled = s.busy || !!s.pending || !s.references;
  const save = finPaymentEl('finPaymentSave');
  if (save) { save.disabled = s.busy || !s.references; save.textContent = s.busy ? 'Сохранение…' : s.pending ? 'Повторить сохранение' : 'Сохранить'; }
}
async function finPaymentOpen(edit = null) {
  if (typeof finCan === 'function' ? !finCan(edit ? 'edit' : 'manual') : typeof ME === 'undefined' || !ME || !['owner', 'admin'].includes(ME.role)) return;
  const s = finPaymentState;
  if (s.open) return;
  const page = finPaymentEl('page-finance');
  if (!page) return;
  s.open = true; s.dirty = false; s.busy = false; s.references = null; s.recipient = null; s.pending = null;
  s.edit = edit;
  s.key = crypto.randomUUID();
  const generation = ++s.generation;
  s.hidden = Array.from(page.children).map(el => ({ el, hidden: el.hidden, display: el.style.display }));
  s.hidden.forEach(({ el }) => { el.hidden = true; el.style.display = 'none'; });
  const now = finPaymentMoscow(edit ? new Date(edit.occurredAt) : new Date());
  const options = (n, unit, current) => Array.from({ length: n }, (_, i) => {
    const v = String(i).padStart(2, '0');
    return `<option value="${v}"${v === current ? ' selected' : ''}>${i} ${unit}</option>`;
  }).join('');
  const view = document.createElement('section'); view.id = 'finPaymentView'; view.className = 'fin-payment';
  view.innerHTML = `<div class="fin-payment-crumb"><button type="button" id="finPaymentBack">Финансы</button><span>/</span><span>Финансовые операции</span></div>
    <h2>${edit ? 'Изменить платёж' : 'Новый платёж'}</h2><form id="finPaymentForm" class="fin-payment-form">
    <div id="finPaymentError" class="fin-payment-error" role="alert"></div>
    <fieldset id="finPaymentFields" disabled>
    <div class="fin-payment-row"><label for="finPaymentDate">Дата и время</label><div class="fin-payment-date">
    <input type="date" id="finPaymentDate" min="2000-01-01" max="2100-12-31" required value="${now.date}"><select id="finPaymentHour" aria-label="Часы">${options(24, 'ч', now.hour)}</select><select id="finPaymentMinute" aria-label="Минуты">${options(60, 'мин', now.minute)}</select></div></div>
    <hr class="fin-payment-divider">
    <div class="fin-payment-row"><label for="finPaymentArticle">Статья платежа</label><select id="finPaymentArticle" required><option value="">Загрузка…</option></select></div>
    <div class="fin-payment-row"><label for="finPaymentAccount">Касса</label><div><select id="finPaymentAccount" required><option value="">Выберите кассу</option></select><p class="fin-payment-help">Остаток кассы не подтверждён.</p></div></div>
    <div class="fin-payment-row"><span class="fin-payment-label" id="finPaymentTypeLabel">Получатель / плательщик</span><div class="fin-payment-types" role="group" aria-labelledby="finPaymentTypeLabel">
    ${[['counterparty', 'Контрагент'], ['client', 'Клиент'], ['staff', 'Сотрудник']].map(([v, title], i) => `<label><input type="radio" name="finPaymentRecipientType" value="${v}"${v === (edit?.recipientType || 'counterparty') ? ' checked' : ''}>${title}</label>`).join('')}</div></div>
    <div class="fin-payment-row"><label id="finPaymentRecipientLabel" for="finPaymentRecipient">Контрагент</label><div><input type="search" id="finPaymentRecipient" autocomplete="off" maxlength="100" placeholder="Поиск по имени" required aria-describedby="finPaymentRecipientHelp">
    <p id="finPaymentRecipientHelp" class="fin-payment-help">Выберите получателя из результатов поиска.</p><div id="finPaymentResults" class="fin-payment-results" aria-live="polite"></div>
    <button type="button" class="btn btn-sec btn-sm" id="finPaymentNewCounterparty" hidden>Новый контрагент</button></div></div>
    <div class="fin-payment-row"><label for="finPaymentAmount">Сумма</label><div class="fin-payment-money"><input type="text" inputmode="decimal" id="finPaymentAmount" required maxlength="13" autocomplete="off"><span>₽</span></div></div>
    <div class="fin-payment-row"><label for="finPaymentComment">Комментарий</label><textarea id="finPaymentComment" rows="3" maxlength="2000"></textarea></div>
    </fieldset><hr class="fin-payment-divider"><div class="fin-payment-actions"><button class="btn btn-pri" type="submit" id="finPaymentSave" disabled>Сохранить</button><button class="btn btn-sec" type="button" id="finPaymentCancel">Отмена</button></div>
    <p class="fin-payment-help">Платёж учитывается в LoyalPro.</p></form>`;
  page.appendChild(view);
  finPaymentEl('finPaymentBack').addEventListener('click', finPaymentBack);
  finPaymentEl('finPaymentCancel').addEventListener('click', finPaymentBack);
  finPaymentEl('finPaymentForm').addEventListener('submit', finPaymentSubmit);
  finPaymentEl('finPaymentFields').addEventListener('input', () => { s.dirty = true; });
  finPaymentEl('finPaymentFields').addEventListener('change', () => { s.dirty = true; });
  view.querySelectorAll('input[name="finPaymentRecipientType"]').forEach(el => el.addEventListener('change', finPaymentRecipientType));
  finPaymentEl('finPaymentRecipient').addEventListener('input', () => {
    s.recipient = null; ++s.search; clearTimeout(s.timer);
    finPaymentEl('finPaymentNewCounterparty').hidden = true;
    finPaymentEl('finPaymentResults').replaceChildren();
    s.timer = setTimeout(finPaymentSearch, 250);
  });
  finPaymentEl('finPaymentRecipient').addEventListener('focus', () => { if (!s.recipient) finPaymentSearch(); });
  finPaymentEl('finPaymentNewCounterparty').addEventListener('click', finPaymentNewCounterparty);
  try {
    const refs = await api('GET', '/api/finance/references');
    if (!s.open || s.generation !== generation) return;
    if (edit?.articleId && !refs.articles.some(article => article.id === edit.articleId)) {
      refs.articles.push({ id:edit.articleId,title:edit.articleTitle || edit.articleId });
    }
    s.references = refs;
    finPaymentEl('finPaymentArticle').innerHTML = '<option value="">Выберите статью платежа</option>' + refs.articles.map(a => `<option value="${finEsc(a.id)}">${finEsc(a.title)}</option>`).join('');
    finPaymentEl('finPaymentAccount').innerHTML = '<option value="">Выберите кассу</option>' + refs.accounts.map(a => `<option value="${finEsc(a.id)}">${finEsc(a.title)}</option>`).join('');
    if (edit) {
      finPaymentEl('finPaymentArticle').value = edit.articleId || '';
      finPaymentEl('finPaymentAccount').value = edit.accountId ?? '';
      finPaymentEl('finPaymentAmount').value = Math.abs(edit.amount).toFixed(2);
      finPaymentEl('finPaymentComment').value = edit.comment || '';
      s.recipient = edit.recipientId == null ? null : { id: edit.recipientId, name: edit.recipientName };
      finPaymentEl('finPaymentRecipient').value = edit.recipientName || '';
      finPaymentEl('finPaymentRecipientLabel').textContent = { counterparty: 'Контрагент', client: 'Клиент', staff: 'Сотрудник' }[finPaymentType()];
    }
    const showBalance = () => {
      const account = refs.accounts.find(a => String(a.id) === finPaymentEl('finPaymentAccount').value);
      const help = finPaymentEl('finPaymentAccount').nextElementSibling;
      if (account && account.balance != null) help.textContent = 'Остаток кассы ' + finCashboxesMoney(account.balance);
      else help.textContent = 'Остаток кассы не подтверждён.';
    };
    finPaymentEl('finPaymentAccount').addEventListener('change',showBalance);
    showBalance();
    finPaymentLock(); finPaymentEl('finPaymentArticle').focus();
  } catch (e) { if (s.open && s.generation === generation) finPaymentError(e.message || 'Не удалось загрузить справочники. Вернитесь к списку и откройте форму снова.'); }
}
function finPaymentRecipientType() {
  const s = finPaymentState;
  s.recipient = null; ++s.search; clearTimeout(s.timer);
  finPaymentEl('finPaymentRecipient').value = '';
  finPaymentEl('finPaymentRecipientLabel').textContent = { counterparty: 'Контрагент', client: 'Клиент', staff: 'Сотрудник' }[finPaymentType()];
  finPaymentEl('finPaymentResults').replaceChildren();
  finPaymentEl('finPaymentNewCounterparty').hidden = true;
  finPaymentSearch();
}
async function finPaymentSearch() {
  const s = finPaymentState;
  if (!s.open || s.busy || s.pending) return;
  const request = ++s.search, generation = s.generation, type = finPaymentType();
  const q = finPaymentEl('finPaymentRecipient').value.trim();
  try {
    const data = await api('GET', '/api/finance/recipients?' + new URLSearchParams({ type, q }));
    if (!s.open || generation !== s.generation || request !== s.search) return;
    const list = finPaymentEl('finPaymentResults'); list.replaceChildren();
    finPaymentEl('finPaymentRecipientHelp').textContent = data.rows.length ? 'Выберите получателя из результатов поиска.' : 'Ничего не найдено.';
    finPaymentEl('finPaymentNewCounterparty').hidden = type !== 'counterparty' || !q || data.rows.length > 0 ||
      (typeof finCan === 'function' && !finCan('directory'));
    for (const row of data.rows) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = row.name;
      button.addEventListener('click', () => { s.recipient = row; s.dirty = true; ++s.search; finPaymentEl('finPaymentRecipient').value = row.name; list.replaceChildren(); finPaymentEl('finPaymentNewCounterparty').hidden = true; finPaymentEl('finPaymentRecipientHelp').textContent = 'Получатель выбран.'; });
      list.appendChild(button);
    }
  } catch (e) { if (s.open && generation === s.generation && request === s.search) finPaymentError(e.message || 'Поиск недоступен'); }
}
async function finPaymentNewCounterparty() {
  const s = finPaymentState;
  if (!s.open || s.busy || s.pending || finPaymentType() !== 'counterparty') return;
  const name = finPaymentEl('finPaymentRecipient').value.trim(); if (!name) return;
  s.busy = true; finPaymentLock(); finPaymentError('');
  try {
    const row = await api('POST', '/api/finance/counterparties', { name });
    s.recipient = row; s.dirty = true; ++s.search;
    finPaymentEl('finPaymentRecipient').value = row.name;
    finPaymentEl('finPaymentResults').replaceChildren();
    finPaymentEl('finPaymentNewCounterparty').hidden = true;
    finPaymentEl('finPaymentRecipientHelp').textContent = 'Контрагент создан и выбран.';
  } catch (e) { finPaymentError(e.message || 'Не удалось создать контрагента'); }
  finally { s.busy = false; finPaymentLock(); }
}
function finPaymentPayload() {
  const s = finPaymentState;
  const articleId = finPaymentEl('finPaymentArticle').value;
  const accountId = Number(finPaymentEl('finPaymentAccount').value);
  if (!s.references.articles.some(a => a.id === articleId)) throw new Error('Выберите статью платежа');
  if (!s.references.accounts.some(a => Number(a.id) === accountId)) throw new Error('Выберите кассу');
  if (!s.recipient) throw new Error('Выберите получателя из результатов поиска');
  const date = finPaymentEl('finPaymentDate').value, hour = finPaymentEl('finPaymentHour').value, minute = finPaymentEl('finPaymentMinute').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^(?:[01]\d|2[0-3])$/.test(hour) || !/^[0-5]\d$/.test(minute)) throw new Error('Укажите корректную дату и время');
  if (date < '2000-01-01' || date > '2100-12-31') throw new Error('Дата вне допустимого диапазона');
  const occurredAt = `${date}T${hour}:${minute}:00+03:00`;
  const parsed = new Date(occurredAt);
  if (Number.isNaN(parsed.getTime()) || finPaymentMoscow(parsed).date !== date) throw new Error('Укажите корректную дату');
  return { idempotencyKey: s.key, ...(s.edit ? { revision: s.edit.revision } : {}), articleId, accountId, recipientType: finPaymentType(), recipientId: s.recipient.id,
    occurredAt, amount: finPaymentAmount(finPaymentEl('finPaymentAmount').value), comment: finPaymentEl('finPaymentComment').value.trim() };
}
async function finPaymentSubmit(event) {
  event?.preventDefault();
  const s = finPaymentState;
  if (!s.open || s.busy || !s.references) return;
  let payload;
  try { payload = s.pending || finPaymentPayload(); } catch (e) { finPaymentError(e.message); return; }
  s.busy = true; s.pending = payload; s.dirty = true; finPaymentError(''); finPaymentLock();
  try {
    const editing = s.edit;
    const result = await api(editing ? 'PATCH' : 'POST', '/api/finance/operations' + (editing ? '/' + editing.id : ''), payload);
    s.busy = false; s.pending = null; s.dirty = false;
    finPaymentClose();
    notify(editing ? 'Платёж изменён' : 'Платёж сохранён' + (result?.documentNumber ? ': ' + result.documentNumber : ''), 'ok');
    if (typeof finFetch === 'function') finFetch();
  } catch (e) {
    s.busy = false;
    // Explicit rejection permits corrections. Network/5xx may have committed: retry the exact document.
    if (e.status >= 400 && e.status < 500 && (s.edit ? e.status !== 408 : ![408, 409].includes(e.status))) s.pending = null;
    finPaymentError(s.pending ? 'Результат сохранения не подтверждён. Повторите сохранение: повторный платёж не создастся. ' + (e.message || '') : e.message);
    finPaymentLock();
  }
}
function finPaymentCanLeave() {
  const s = finPaymentState;
  if (s.busy) { finPaymentError('Дождитесь завершения сохранения.'); return false; }
  if (!s.dirty) return true;
  return window.confirm(s.pending ? 'Результат сохранения не подтверждён. Перед созданием нового платежа проверьте журнал операций. Выйти из формы?' : 'Выйти из формы? Несохранённые изменения будут потеряны.');
}
function finPaymentClose() {
  const s = finPaymentState;
  clearTimeout(s.timer); ++s.generation; ++s.search;
  finPaymentEl('finPaymentView')?.remove();
  s.hidden.forEach(({ el, hidden, display }) => { el.hidden = hidden; el.style.display = display; }); s.hidden = [];
  s.open = false; s.dirty = false; s.pending = null; s.recipient = null; s.references = null; s.key = null; s.edit = null;
}
function finPaymentBack() { if (finPaymentCanLeave()) finPaymentClose(); }
function finPaymentBeforeNavigate() {
  if (!finPaymentState.open) return true;
  if (!finPaymentCanLeave()) { history.replaceState(null, '', '#finance'); return false; }
  finPaymentClose(); return true;
}
window.addEventListener('beforeunload', event => {
  if (finPaymentState.open && (finPaymentState.dirty || finPaymentState.busy)) { event.preventDefault(); event.returnValue = ''; }
});
