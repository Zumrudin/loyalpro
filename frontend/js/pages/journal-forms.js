// Журнал записи: формы создания/переноса, поиск клиента, вопрос при закрытии. Общая глобальная область с journal.js.
// What would be lost by closing now; null = nothing unsaved.
function jrUnsavedKind() {
  if (journal.scheduleForm) return 'schedule';
  if (journal.payment) return jrSessionPending() ? 'payment' : null;
  const apply = jrEl('jrApply'), applyReady = !!(jrEl('jrForm') && apply && !apply.disabled);
  if (journal.draft?.action === 'move') return applyReady || journal.session?.edit ? 'move' : null;
  if (journal.draft?.action === 'create') return journal.formTouched ? (applyReady ? 'create' : 'create-incomplete') : null;
  if (journal.session?.edit || journal.goodsDirty) return 'edit';
  return null;
}
function jrHideCloseAsk() {
  const box = jrEl('jrCloseAsk');
  if (box) { box.hidden = true; box.innerHTML = ''; }
  journal.closeAsk = false;
}
// Closing with unsaved changes (11.11.2026): the user chooses — save, discard
// or keep editing. Before, closing the card/move form saved silently.
function jrAskClose(kind) {
  const box = jrEl('jrCloseAsk');
  if (!box) return;
  const canSave = kind !== 'create-incomplete';
  journal.closeAsk = true;
  box.hidden = false;
  box.innerHTML = `<p><strong>${kind === 'create' || kind === 'create-incomplete' ? 'Запись ещё не создана.' : 'Есть несохранённые изменения.'}</strong> ${canSave ? 'Сохранить их перед закрытием?' : 'Заполнены не все поля — закрыть без сохранения?'}</p><div class="jr-actions">${canSave ? `<button type="button" class="btn btn-pri" id="jrCloseSave">${kind === 'create' ? 'Создать запись' : 'Сохранить'}</button>` : ''}<button type="button" class="btn btn-sec" id="jrCloseDiscard">Закрыть без сохранения</button><button type="button" class="btn btn-sec" id="jrCloseStay">Продолжить редактирование</button></div>`;
  if (canSave) jrEl('jrCloseSave').onclick = () => {
    jrHideCloseAsk();
    if (kind === 'schedule') return jrEl('jrScheduleForm').requestSubmit();
    const form = jrEl('jrForm'), apply = jrEl('jrApply');
    if ((kind === 'move' || kind === 'create') && form && apply && !apply.disabled) { journal.payAfterCreate = null; return form.requestSubmit(); }
    return jrSave(jrSessionBody());
  };
  jrEl('jrCloseDiscard').onclick = () => jrClose(true);
  jrEl('jrCloseStay').onclick = jrHideCloseAsk;
}
function jrClose(force) {
  if (journal.busy) return;
  // The header close button on an embedded detail page is the page's back
  // action. It must leave the record DOM and its draft/session untouched.
  if (journal.section && force !== true) {
    jrSectionClose();
    return;
  }
  if (journal.section) jrSectionClose(true);
  if (force !== true) {
    if (journal.closeAsk) { jrHideCloseAsk(); return; }
    const kind = jrUnsavedKind();
    if (kind) return jrAskClose(kind);
  }
  jrHideCloseAsk();
  jrStopRecordWatch();
  journal.modalRequest++; journal.slotRequest++; journal.draft = null; journal.session = null; journal.payment = null; journal.goodsDirty = false; journal.formTouched = false;
  journal.scheduleForm = null;
  jrEl('jrModal').close();
}
function jrCountryOptions() {
  const names = new Intl.DisplayNames(['ru'], { type: 'region' });
  return libphonenumber.getCountries().sort((a,b) => names.of(a).localeCompare(names.of(b), 'ru'))
    .map(country => `<option value="${country}" ${country === 'RU' ? 'selected' : ''}>+${libphonenumber.getCountryCallingCode(country)} · ${names.of(country)}</option>`).join('');
}
function jrManualPhone() {
  const value = jrEl('jrPhone').value.trim();
  const country = jrEl('jrCountry').value;
  if (!country || !/^[+\d ()-]+$/.test(value)) return '';
  const phone = libphonenumber.parsePhoneNumberFromString(value, {defaultCountry: country, extract: false});
  return phone?.country === country && phone.isValid() ? phone.number : '';
}
function jrValidateManualPhone() {
  const input = jrEl('jrPhone');
  const error = input.value && !input.readOnly && !jrManualPhone() ? 'Проверьте номер для выбранной страны.' : '';
  input.setCustomValidity(error);
  jrEl('jrPhoneHint').textContent = error;
}
async function jrCheckBookingPhone() {
  const input = jrEl('jrPhone');
  const box = jrEl('jrPhoneMatches');
  const hint = jrEl('jrPhoneHint');
  const ticket = journal.phoneRequest = (journal.phoneRequest || 0) + 1;
  const modal = journal.modalRequest;
  box.textContent = '';
  jrValidateManualPhone();
  const phone = !input.readOnly && jrManualPhone();
  if (!phone || !jrCanSearchClients()) return;
  const message = text => { input.setCustomValidity(text); hint.textContent = text; };
  const current = () => ticket === journal.phoneRequest && modal === journal.modalRequest && !input.readOnly;
  message('Проверяем телефон…');
  try {
    const { clients } = await jrApi('clients/phone-match', {phone});
    if (!current()) return;
    message(clients.length ? 'Этот телефон уже есть в базе. Выберите карточку клиента.' : '');
    for (const client of clients) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'jr-client-result';
      button.textContent = [client.name || 'Без имени', client.phone].filter(Boolean).join(' · ');
      button.onclick = () => jrSelectClient(client);
      box.append(button);
    }
  } catch {
    if (!current()) return;
    message('Не удалось проверить телефон.');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Повторить проверку';
    retry.onclick = jrCheckBookingPhone;
    box.append(retry);
  }
}
function jrCreateClientPanel() {
  return `<aside id="jrCreateLookupPanel" class="jr-booking-client jr-booking-panel jr-create-client"><div class="jr-fields">
    <div id="jrClientLookup" class="jr-client-lookup" ${jrCanSearchClients() ? '' : 'hidden'}><label>Найти клиента<input id="jrClientSearch" type="search" placeholder="Имя или телефон" autocomplete="off"></label>
      <div id="jrLookupPopup" class="jr-lookup-popup" hidden><strong id="jrClientsTitle">Последние клиенты</strong><div id="jrClientResults" aria-live="polite"></div></div></div>
    <button type="button" class="btn btn-sec" id="jrClearClient" hidden>Другой / новый клиент</button>
    <label>Фамилия<input id="jrSurname" maxlength="60" autocomplete="off" placeholder="Фамилия"></label>
    <label>Имя<input id="jrName" required maxlength="120" autocomplete="off" placeholder="Имя"></label>
    <label>Отчество<input id="jrPatronymic" maxlength="60" autocomplete="off" placeholder="Отчество"></label>
    <div id="jrCreatePhoneField"><label for="jrPhone">Телефон</label><div class="jr-phone-row"><select id="jrCountry" aria-label="Страна и телефонный код">${jrCountryOptions()}</select><input id="jrPhone" required type="tel" maxlength="24" autocomplete="off" aria-describedby="jrPhoneHint" placeholder="Номер без кода страны"></div><small id="jrPhoneHint" class="jr-hint" aria-live="polite"></small><div id="jrPhoneMatches"></div></div>
    <label id="jrCreateEmailField">Email<input id="jrEmail" type="email" readonly placeholder="Из карточки выбранного клиента"><small>Редактирование — в разделе «Клиенты»</small></label>
    </div><label class="jr-other-visitor"><input type="checkbox" disabled> Записывает другого посетителя <small>Скоро</small></label>

    <div id="jrClientSummary" class="jr-hint"></div>
    ${jrCanSearchClients() ? '<section aria-labelledby="jrPreviousTitle"><h3 id="jrPreviousTitle">Предыдущие клиенты</h3><div id="jrPreviousClients" aria-live="polite">Загрузка…</div></section>' : ''}</aside><div id="jrDraftClientCard" hidden></div>`;
}
function jrRenderClientChoices(container, clients, onPick, emptyText) {
  container.innerHTML = clients.length ? clients.map((c,i) => `<button type="button" class="jr-client-result" data-client-index="${i}"><span>${jrEscape(c.name || 'Без имени')}</span><small>${jrEscape(c.phone || 'Нет телефона')}</small></button>`).join('') : '<p class="jr-hint">' + emptyText + '</p>';
  container.querySelectorAll('[data-client-index]').forEach(button => { button.onclick = () => onPick(clients[Number(button.dataset.clientIndex)]); });
}
async function jrLoadPreviousClients() {
  const container = jrEl('jrPreviousClients');
  if (!container || !jrCanSearchClients() || !jrCanEditJournal()) return;
  try {
    const { clients } = await jrApi('clients/previous');
    jrRenderClientChoices(container, clients.slice(0, 5), jrSelectClient, 'Сегодня ещё не создавали, не изменяли и не оплачивали записи.');
  } catch (_) {
    container.textContent = 'Не удалось загрузить предыдущих клиентов.';
  }
}
async function jrLoadClients(query = '', onPick = jrSelectClient) {
  if (!jrCanEditJournal()) return false;
  if (!jrCanSearchClients()) {
    jrEl('jrClientResults').innerHTML = '<p class="jr-hint">Введите данные клиента вручную.</p>';
    return;
  }
  const modal = journal.modalRequest;
  const request = journal.clientRequest = (journal.clientRequest || 0) + 1;
  jrEl('jrClientResults').textContent = 'Загрузка…';
  try {
    const result = await jrApi('clients/search?' + new URLSearchParams({search: query}));
    if (modal !== journal.modalRequest || request !== journal.clientRequest) return;
    journal.clientResults = result.clients || [];
    jrEl('jrClientsTitle').textContent = query ? 'Найденные клиенты' : 'Последние клиенты';
    jrRenderClientChoices(jrEl('jrClientResults'), journal.clientResults, onPick, 'Клиенты не найдены. Заполните данные нового клиента.');
  } catch (_) {
    if (modal === journal.modalRequest && request === journal.clientRequest) jrEl('jrClientResults').textContent = 'Не удалось загрузить клиентов. Повторите поиск.';
  }
}
function jrSelectClient(client) {
  journal.phoneRequest = (journal.phoneRequest || 0) + 1;
  jrEl('jrPhoneMatches').textContent = '';
  journal.selectedClient = client || null;
  // Local names may already contain the full name. Preserve that exact value
  // when submitting: POST /records can rename the upstream client by phone.
  const parts = client ? String(client.name || '').trim().split(/\s+/) : [];
  const split = parts.length === 3;
  jrEl('jrSurname').value = split ? parts[0] : '';
  jrEl('jrName').value = split ? parts[1] : client?.name || '';
  jrEl('jrPatronymic').value = split ? parts[2] : '';
  jrEl('jrPhone').value = client?.phone || '';
  jrEl('jrCountry').hidden = !!client?.phone;
  jrEl('jrCountry').value = 'RU';
  jrEl('jrLookupPopup').hidden = true;
  jrEl('jrClientSearch').value = '';
  jrEl('jrEmail').value = client?.email || '';
  ['jrSurname','jrName','jrPatronymic','jrPhone'].forEach(id => { jrEl(id).readOnly = !!client; });
  jrEl('jrPhone').readOnly = !!client?.phone;
  jrValidateManualPhone();
  jrEl('jrClearClient').hidden = !client;
  const card = jrEl('jrDraftClientCard');
  const lookup = jrEl('jrCreateLookupPanel');
  const phoneField = jrEl('jrCreatePhoneField');
  if (phoneField.parentElement && !lookup.contains(phoneField)) jrEl('jrCreateEmailField').before(phoneField);
  const showCard = !!client?.id;
  lookup.hidden = showCard;
  card.hidden = !showCard;
  card.innerHTML = '';
  journal.clientSummary = null;
  jrChatStop();
  journal.chat = null;
  if (showCard && card.querySelector) {
    const record = { clientName: client.name, clientPhone: client.phone, localClientId: client.id, ycClientId: client.yclients_client_id };
    card.innerHTML = jrClientPanel(record, false, true, true);
    if (!client.phone) card.querySelector('#jrClientPane').prepend(phoneField);
    jrBindCopyPhone();
    jrBindClientPanel(record);
    jrBindMobileRecord(record);
    jrLoadClientSummary(record);
    const editor = cBindProfileEditor(card.querySelector('#jrClientPane'), client, {
      name:jrAppointmentAllows('editClientName'), phone:['admin','owner'].includes(jrRole()) && jrAppointmentAllows('editClientPhone')
    }, () => {
      if (journal.section) jrSectionClose(true);
      jrSelectClient(client);
    });
    for (const id of ['jrClientLink','jrClientIcon']) {
      if (editor && jrEl(id)) jrEl(id).onclick = () => { editor.open = true; editor.querySelector('input').focus(); };
    }
    jrEl('jrDraftChangeClient').onclick = () => {
      if (journal.section) jrSectionClose(true);
      jrSelectClient(null);
      jrEl('jrClientSearch').focus();
    };
  }
  const hasStats = client && (client.visits_count !== undefined || client.bonus_balance !== undefined);
  jrEl('jrClientSummary').textContent = hasStats ? `Визитов: ${Number(client.visits_count) || 0} · Бонусы: ${Number(client.bonus_balance) || 0}. Данные из карточки LoyalPro.` : '';
}
function jrServiceMeta(service) {
  const specific = service.staffDetails?.find(s => s.id === Number(jrEl('jrStaff').value));
  const duration = specific?.duration || service.duration;
  const price = specific?.priceMin ?? service.priceMin;
  const max = specific?.priceMax ?? service.priceMax;
  return [duration ? duration + ' мин' : '', price != null ? (max > price ? 'от ' : '') + Number(price).toLocaleString('ru-RU') + ' ₽' : 'Цена не указана'].filter(Boolean).join(' · ');
}
function jrLineCalculation(line) {
  const quantity = Number(line.quantity), price = Number(line.unitPrice), discount = Number(line.discount);
  if (line.unitPrice === '' || !Number.isFinite(price) || price < 0 || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) return null;
  const gross = Math.round(price * 100) * quantity;
  const total = line.mode === 'total' ? Math.round(Number(line.total) * 100) : Math.round(gross * (10000 - Math.round(discount * 100)) / 10000);
  if (!Number.isFinite(total) || total < 0 || total > gross || (line.mode !== 'total' && (discount < 0 || discount > 100))) return null;
  return {gross:gross/100,total:total/100,discount:gross?Math.round((gross-total)/gross*10000)/100:0};
}
function jrSelectedLines() {
  return Array.from(jrEl('jrServices').selectedOptions).map(o => journal.lines?.[o.value]).filter(Boolean);
}
function jrLineEditors(choices, selected) {
  journal.lines ||= {};
  const rows = choices.filter(s => selected.has(s.id));
  for (const s of rows) if (!journal.lines[s.id]) {
    const price=s.staffDetails?.find(x=>x.id===Number(jrEl('jrStaff').value))?.priceMin ?? s.priceMin;
    journal.lines[s.id]={serviceId:s.id,quantity:1,unitPrice:price ?? '',discount:0,total:price ?? '',mode:'discount'};
  }
  jrEl('jrServiceSelection').innerHTML = rows.map(s => {
    const line=journal.lines[s.id], calc=jrLineCalculation(line);
    return `<section class="jr-line-editor"><div class="jr-line-heading"><strong>${jrEscape(s.title)}</strong><button type="button" data-remove-service="${s.id}" aria-label="Удалить услугу">×</button></div><div class="jr-line-fields"><label>Кол-во<input type="number" min="1" max="100" step="1" required data-line="${s.id}" data-field="quantity" value="${line.quantity}"></label><label>Цена, ₽<input type="number" min="0" max="1000000000" step="0.01" required data-line="${s.id}" data-field="unitPrice"${jrLineEditable('unitPrice') ? '' : ' disabled'} value="${jrEscape(line.unitPrice)}"></label><label>Скидка, %<input type="number" min="0" max="100" step="0.01" required data-line="${s.id}" data-field="discount"${jrLineEditable('discount') ? '' : ' disabled'} value="${line.mode==='total' ? calc?.discount ?? 0 : line.discount}"></label><label>Итого, ₽<input type="number" min="0" step="0.01" required data-line="${s.id}" data-field="total"${jrLineEditable('total') ? '' : ' disabled'} value="${calc?.total ?? ''}"></label></div>${calc ? '' : '<p class="jr-hint">Проверьте цену, количество и скидку.</p>'}</section>`;
  }).join('');
  jrEl('jrServiceSelection').querySelectorAll('[data-line]').forEach(input => {input.onchange=()=>{
    const line=journal.lines[input.dataset.line],field=input.dataset.field;
    const previousDiscount=line.mode==='total' ? jrLineCalculation(line)?.discount ?? 0 : Number(line.discount)||0;
    line[field]=input.value===''?'':Number(input.value);
    if(field==='total')line.mode='total';
    else {line.mode='discount';line.discount=field==='discount'?Number(input.value):previousDiscount;}
    if(field==='quantity')jrEl('jrServices').onchange();
    else jrRenderServiceChoices();
  };});
  jrEl('jrServiceSelection').querySelectorAll('[data-remove-service]').forEach(button=>{button.onclick=()=>{
    const option=Array.from(jrEl('jrServices').options).find(o=>Number(o.value)===Number(button.dataset.removeService));
    if(option){option.selected=false;delete journal.lines[button.dataset.removeService];jrEl('jrServices').onchange();}
  };});
  jrUpdateBill();
}
function jrUpdateBill() {
  const lines=jrSelectedLines(), totals=lines.map(jrLineCalculation);
  const total=totals.every(Boolean)?totals.reduce((sum,l)=>sum+Math.round(l.total*100),0)/100:null;
  if(jrEl('jrBillTotal'))jrEl('jrBillTotal').textContent=total===null?'Проверьте стоимость':Number(total).toLocaleString('ru-RU')+' ₽';
}
function jrCreatePaymentPanel() {
  return `<section class="jr-create-payment"><div class="jr-bill-total">К оплате <strong id="jrBillTotal">0 ₽</strong></div><p class="jr-hint">Выберите способ — запись и оплата сохранятся вместе по кнопке «Готово».</p><div class="jr-pay-shortcuts"><button type="button" class="btn btn-sec" data-pay-next="card">Карта</button><button type="button" class="btn btn-sec" data-pay-next="cash">Наличные</button><button type="button" class="btn btn-sec" data-pay-next="all">Все способы / бонусы</button></div></section>`;
}
function jrServiceCategoryTree(choices, tile, query, expanded = new Set()) {
  const nodes = new Map((journal.data.categories || []).map(c => [Number(c.id), { ...c, children: [], services: [] }]));
  const roots = [], uncategorized = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(Number(node.parent_id));
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  for (const service of choices) {
   for(const categoryId of new Set(service.categoryIds?.length?service.categoryIds:[service.categoryId])) {
    const node = nodes.get(Number(categoryId));
    const names = [service.title], seen = new Set();
    let ancestor = node;
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id); names.push(ancestor.title);
      ancestor = nodes.get(Number(ancestor.parent_id));
    }
    if (query && !names.some(name => String(name).toLowerCase().includes(query))) continue;
    (node ? node.services : uncategorized).push(service);
   }
  }
  const visited = new Set();
  const render = node => {
    if (visited.has(node.id)) return '';
    visited.add(node.id);
    const children = node.children.map(render).join('');
    if (!node.services.length && !children) return '';
    return `<details class="jr-service-category" data-category-id="${Number(node.id)}"${query || expanded.has(String(node.id)) ? ' open' : ''}><summary>${jrEscape(node.title)}</summary><div class="jr-category-content">${node.services.length ? '<div class="jr-service-choices">' + node.services.map(tile).join('') + '</div>' : ''}${children}</div></details>`;
  };
  let html = roots.map(render).join('');
  // Defensive handling of malformed category graphs keeps services reachable.
  for (const node of nodes.values()) if (!visited.has(node.id)) html += render(node);
  if (uncategorized.length) html += `<section class="jr-uncategorized"><h4>Без категории</h4><div class="jr-service-choices">${uncategorized.map(tile).join('')}</div></section>`;
  return html || '<p class="jr-hint">Нет подходящих услуг у выбранного специалиста.</p>';
}
function jrRenderServiceChoices() {
  const selected = new Set(Array.from(jrEl('jrServices').selectedOptions).map(o => Number(o.value)));
  const query = jrEl('jrServiceSearch').value.trim().toLowerCase();
  const choices = journal.data.services.filter(s => s.staffIds.includes(Number(jrEl('jrStaff').value)));
  const tile = s => `<button type="button" class="jr-service-choice${selected.has(s.id) ? ' is-selected' : ''}" data-service-id="${s.id}" aria-pressed="${selected.has(s.id)}"><span>${jrEscape(s.title)}</span><small>${jrEscape(jrServiceMeta(s))}</small>${selected.has(s.id) ? '<b>✓ Выбрано</b>' : ''}</button>`;
  jrEl('jrQuickServices').innerHTML = (query ? choices.filter(s => s.title.toLowerCase().includes(query)) : choices.slice(0,3)).map(tile).join('') || '<p class="jr-hint">Услуги не найдены</p>';
  const expanded = new Set(Array.from(jrEl('jrAllServices').querySelectorAll('details[open]')).map(node => node.dataset.categoryId));
  jrEl('jrAllServices').innerHTML = jrServiceCategoryTree(choices, tile, query, expanded);
  jrLineEditors(choices, selected);
  jrEl('jrModalBody').querySelectorAll('[data-service-id]').forEach(button => { button.onclick = () => {
    const option = Array.from(jrEl('jrServices').options).find(o => Number(o.value) === Number(button.dataset.serviceId));
    if (option) { option.selected = !option.selected; jrEl('jrServices').onchange(); }
  }; });
}
function jrUpdateEndTime() {
  const time = jrEl('jrTime').value;
  const end = jrEl('jrEndTime'), length = jrEl('jrDuration');
  if (journal.draft?.action !== 'create') {
    length.value = journal.duration ? journal.duration + ' мин' : 'По выбранным услугам';
    end.value = time && journal.duration ? jrTimeLabel(jrMinutes(time) + journal.duration) : '—';
    return;
  }
  const automatic = journal.duration;
  const start = time ? jrMinutes(time) : 0;
  if (start + journal.draft.duration_minutes > 1440) delete journal.draft.duration_minutes;
  const minutes = journal.draft.duration_minutes ?? automatic;
  const lengths = Array.from({ length: 144 }, (_, i) => (i + 1) * 5);
  if (automatic && !lengths.includes(automatic)) lengths.push(automatic);
  const choices = lengths.filter(n => n + start <= 1440).sort((a,b) => a - b);
  length.innerHTML = automatic ? choices.map(n => {
    const hours = Math.floor(n / 60), mins = n % 60;
    const label = [hours && hours + ' ч', mins && mins + ' мин'].filter(Boolean).join(' ');
    return `<option value="${n}">${label}</option>`;
  }).join('') : '<option value="">По выбранным услугам</option>';
  end.innerHTML = time && automatic ? choices.map(n => {
    const label = jrTimeLabel(start + n);
    return `<option value="${label}">${label}</option>`;
  }).join('') : '<option value="">—</option>';
  length.disabled = !automatic;
  end.disabled = !time || !automatic;
  if (minutes) {
    length.value = String(minutes);
    if (time) end.value = jrTimeLabel(start + minutes);
  }
}
function jrChangeCreateDuration(minutes) {
  const prior = journal.draft.duration_minutes;
  if (minutes === journal.duration) delete journal.draft.duration_minutes;
  else journal.draft.duration_minutes = minutes;
  jrUpdateEndTime();
  if (minutes < journal.duration || prior < journal.duration) {
    journal.preferredTime = jrEl('jrTime').value || journal.preferredTime;
    return jrFindSlots();
  }
}
function jrMoveServices(record, lines) {
  if (!lines) return jrServicesPanel(record);
  const services = lines.map(line => {
    const saved = record.services.find(s => Number(s.id) === Number(line.serviceId));
    const title = saved?.title || journal.data.services.find(s => jrRecordServiceKey(s) === Number(line.serviceId))?.title;
    return { ...saved, id: line.serviceId, title, quantity: line.quantity, unitPrice: line.unitPrice,
      cost: jrLineCalculation(line)?.total };
  });
  return jrServicesPanel({ ...record, services });
}

function jrForm(record, preset = {}) {
  if (record ? !jrCanMove(record) : !jrCanCreateAppointment()) return false;
  if (!journal.data) return;
  journal.modalRequest++; journal.slotRequest++;
  journal.slots = []; journal.duration = null; journal.selectedClient = null; journal.lines = {}; journal.payAfterCreate = null;
  journal.preferredTime = preset.time || null;
  journal.draft = { action: record ? 'move' : 'create', ...(record ? { recordId: record.id } : {}) };
  journal.session = record ? jrNewSession({ recordId: record.id, ...(preset.carry || {}) }) : jrNewSession({ create: null, payments: [] });
  journal.payment = null;
  const extra = { ...record, ...journal.session.edit };
  const commentId = 'jrComment';
  const canEditExtra = !record || jrCanChange(record);
  jrShowModal(record ? 'Перенести запись' : 'Новая запись', true);
  jrEl('jrModal').classList?.add('jr-dialog-card', 'jr-dialog-form');
  jrEl('jrModalBody').innerHTML = `<form id="jrForm"${record ? '' : ' class="jr-create-form"'}><div class="jr-booking-layout"><aside class="jr-booking-side"><div class="jr-visit-summary jr-fields${record ? '' : ' jr-create-schedule'}">
      <label>${record ? jrIcon('user') + ' Сотрудник' : 'Специалист'}<select id="jrStaff" required><option value="">Выберите сотрудника</option>${journal.data.staff.map(s => `<option value="${s.id}">${jrEscape(s.name)}</option>`).join('')}</select></label>
      <label>${record ? jrIcon('calendar') + ' ' : ''}Дата<input id="jrFormDate" type="date" required min="${jrToday()}"></label>
      ${record ? `<label>${jrIcon('clock')} Начало визита<select id="jrTime" required disabled><option value="">Выберите услуги</option></select></label>
      <label>Окончание<input id="jrEndTime" readonly value="—"></label><label>Длительность<input id="jrDuration" readonly value="По выбранным услугам"></label>` : `
      <fieldset><legend>Время и длительность</legend><div class="jr-create-times">
        <select id="jrTime" aria-label="Начало визита" required disabled><option value="">—</option></select>
        <select id="jrEndTime" aria-label="Окончание визита" required disabled><option value="">—</option></select>
      </div><select id="jrDuration" aria-label="Длительность визита" required disabled><option value="">По выбранным услугам</option></select></fieldset>
      <div class="jr-create-break"><label for="jrCreateBreak">Технический перерыв</label>
        <button id="jrBreakAdd" type="button" class="btn btn-sec">＋ Добавить</button>
        <select id="jrCreateBreak" hidden><option value="0">Без перерыва</option>${Array.from({ length: 12 }, (_, i) => `<option value="${(i+1)*300}">${(i+1)*5} мин</option>`).join('')}</select>
      </div>`}<p id="jrSlotInfo" class="jr-hint" role="status"></p></div>
    ${record ? '' : '<button type="button" class="btn btn-sec jr-create-extra" id="jrExtraOpen" aria-controls="jrExtraPanel" aria-expanded="false">' + jrIcon('list') + 'Расширенные поля</button>'}
    ${jrPinnedFields(extra, canEditExtra, commentId)}
    ${record ? jrTools(null, true) : '<div class="jr-tools">' + jrStub('Повторение записи','repeat') + jrStub('Уведомления о визите','bell') + '</div>'}</aside>
    <section class="jr-booking-main jr-booking-panel"><div id="jrExtraMain" class="jr-extra-main">${jrStatusBar(record && preset.carry?.edit?.attendance !== undefined ? { ...record, attendance: preset.carry.edit.attendance } : record)}${record && preset.carry?.edit ? '<p class="jr-hint" role="status">Изменения из карточки сохранятся вместе с переносом.</p>' : ''}${record ? jrMoveServices(record, preset.carry?.edit?.lines) : `<div id="jrServiceSelection" class="jr-selected-services" aria-live="polite"></div><section class="jr-service-panel"><div class="jr-service-tabs"><span class="is-active">${jrIcon('list')} Услуги</span>${jrStub('Товары','box','jr-tab-stub')}</div><label class="jr-service-search">Поиск по услугам<input id="jrServiceSearch" type="search" placeholder="Название услуги" autocomplete="off"></label><select id="jrServices" multiple hidden aria-label="Выбранные услуги"></select><p id="jrServicesHint" class="jr-hint">Услуги специалиста · нажмите, чтобы выбрать</p><div id="jrQuickServices" class="jr-service-choices"></div><details class="jr-all-services"><summary>Все услуги</summary><div id="jrAllServices" class="jr-service-tree"></div></details></section>`}${record ? jrCanEditJournal() ? jrPaymentPanel(record) : '' : jrCreatePaymentPanel()}</div>${jrExtraPanel(extra, canEditExtra)}</section>${record ? jrCanEditJournal() ? jrClientPanel(record) : `<aside class="jr-booking-client">${jrEscape(record.clientName)}</aside>` : jrCreateClientPanel()}</div>
    <footer class="jr-booking-footer">${record ? '' : '<label class="jr-notify"><input type="checkbox" id="jrCreateNoNotify"> Не уведомлять клиента</label>'}<span class="jr-hint">Запись сохранится в журнале.</span><div><button type="button" class="btn btn-sec" id="jrFormClose">Закрыть</button><button type="submit" class="btn btn-pri" id="jrApply" disabled>${record ? 'Сохранить перенос' : 'Создать запись'}</button></div></footer></form>`;
  jrEl('jrFormClose').onclick = jrClose;
  journal.formTouched = false;
  { const form = jrEl('jrForm'); if (form?.addEventListener) {
    const touch = () => { journal.formTouched = true; };
    form.addEventListener('input', touch); form.addEventListener('change', touch);
    form.addEventListener('click', e => { if (e.target?.closest?.('[data-service-id],.jr-client-result,.jr-state-pill')) touch(); });
  } }
  jrEl('jrApply').onclick = () => { journal.payAfterCreate = null; };
  jrEl('jrModalBody').querySelectorAll('[data-pay-next]').forEach(button=>{button.onclick=()=>{
    if(!journal.slots.includes(jrEl('jrTime').value)){jrMessage('Сначала выберите услуги и свободное время.');return;}
    journal.payAfterCreate=button.dataset.payNext;
    jrEl('jrForm').requestSubmit();
  };});
  // «Записать повторно» passes date:'' — the date is chosen anew.
  jrEl('jrFormDate').value = record?.date || (preset.date !== undefined ? preset.date : jrEl('jrDate').value);
  jrEl('jrStaff').value = String(record?.staffId || preset.staffId || jrEl('jrStaffFilter').value || '');
  const invalidate = () => { delete journal.draft.duration_minutes; journal.slotRequest++; journal.slots = []; jrEl('jrTime').innerHTML = '<option value="">Выберите время</option>'; jrEl('jrTime').disabled = true; jrEl('jrApply').disabled = true; jrEl('jrSlotInfo').textContent = ''; journal.duration = null; jrUpdateEndTime(); };
  const services = () => {
    if (record) return;
    const staffId = Number(jrEl('jrStaff').value);
    journal.lines = {};
    jrEl('jrServiceSearch').value = '';
    jrEl('jrServiceSelection').textContent = '';
    jrEl('jrServices').innerHTML = journal.data.services.filter(s => s.staffIds.includes(staffId)).map(s => `<option value="${s.id}">${jrEscape(s.title)} · ${jrEscape(jrServiceMeta(s))}</option>`).join('');
    jrRenderServiceChoices();
    if (!jrEl('jrServices').options.length) jrEl('jrSlotInfo').textContent = 'У сотрудника нет доступных услуг. Проверьте раздел «Услуги» и импорт каталога.';
  };
  services();
  if (!record && Array.isArray(preset.serviceIds) && preset.serviceIds.length) {
    for (const o of Array.from(jrEl('jrServices').options)) if (o) o.selected = preset.serviceIds.includes(Number(o.value));
    jrRenderServiceChoices();
  }
  if (journal.preferredTime) {
    jrEl('jrTime').innerHTML = `<option value="">${jrEscape(journal.preferredTime)} — проверим после выбора услуг</option>`;
    jrEl('jrSlotInfo').textContent = 'Выберите услуги: проверим выбранное время и длительность визита.';
  }
  jrBindExtraPanel(extra, { canEdit: canEditExtra, commentId, onEdit(key, value) {
    journal.formTouched = true;
    const target = record ? (journal.session.edit ||= {}) : (journal.draft.extra ||= {});
    target[key] = value;
    if (key === 'resourceInstanceIds') {
      journal.preferredTime = jrEl('jrTime').value || journal.preferredTime;
      invalidate();
      jrFindSlots();
    }
  } });
  jrEl('jrStaff').onchange = () => { journal.preferredTime = null; invalidate(); services(); return jrFindSlots(); };
  jrEl('jrFormDate').onchange = () => { journal.preferredTime = null; invalidate(); return jrFindSlots(); };
  if (!record) {
    jrEl('jrEndTime').onchange = () => jrChangeCreateDuration(jrMinutes(jrEl('jrEndTime').value) - jrMinutes(jrEl('jrTime').value));
    jrEl('jrDuration').onchange = () => jrChangeCreateDuration(Number(jrEl('jrDuration').value));
    const pause = jrEl('jrCreateBreak'), addPause = jrEl('jrBreakAdd');
    pause.onchange = () => {
      journal.draft.technicalBreak = Number(pause.value);
      pause.hidden = !journal.draft.technicalBreak;
      addPause.hidden = !pause.hidden;
      if (pause.hidden) addPause.focus?.();
      journal.preferredTime = jrEl('jrTime').value || journal.preferredTime;
      return jrFindSlots();
    };
    addPause.onclick = () => {
      journal.formTouched = true;
      pause.value = '300';
      pause.onchange();
      pause.focus?.();
    };
    jrEl('jrServiceSearch').oninput = jrRenderServiceChoices;
    jrEl('jrServices').onchange = () => {
      if (jrEl('jrTime').value) journal.preferredTime = jrEl('jrTime').value;
      invalidate(); jrRenderServiceChoices();
      if (jrEl('jrServices').selectedOptions.length) jrFindSlots();
    };
    const search = jrEl('jrClientSearch');
    jrLoadPreviousClients();
    const lookup = jrEl('jrClientLookup');
    const popup = jrEl('jrLookupPopup');
    search.onfocus = search.oninput = () => {
      popup.hidden = false;
      jrLoadClients(search.value.trim());
    };
    lookup.onfocusout = e => { if (!lookup.contains(e.relatedTarget)) popup.hidden = true; };
    lookup.onkeydown = e => {
      if (e.key === 'Escape' && !popup.hidden) {
        e.preventDefault();
        e.stopPropagation();
        search.focus();
        popup.hidden = true;
      }
    };
    jrEl('jrCountry').onchange = jrEl('jrPhone').oninput = jrCheckBookingPhone;
    jrEl('jrClearClient').onclick = () => jrSelectClient(null);
    if (preset.client?.phone) {
      if (preset.client.id) jrSelectClient(preset.client);
      else {
        jrEl('jrName').value = preset.client.name || '';
        const digits = preset.client.phone.replace(/\D/g,'');
        const parsed = libphonenumber.parsePhoneNumberFromString('+' + digits);
        if (parsed?.country) jrEl('jrCountry').value = parsed.country;
        jrEl('jrPhone').value = parsed?.nationalNumber || digits;
        jrCheckBookingPhone();
      }
    }
  }
  jrEl('jrTime').onchange = () => { jrEl('jrApply').disabled = !journal.slots.includes(jrEl('jrTime').value); jrUpdateEndTime(); };
  jrFindSlots();
  jrEl('jrForm').onsubmit = e => {
    e.preventDefault();
    const session = journal.session;
    if (!session) return;
    const draft = jrFormDraft(record);
    if (!record && journal.payAfterCreate) return jrCreateWithPayment(draft, journal.payAfterCreate);
    return jrSave(record ? { sessionId: session.sessionId, recordId: record.id, move: draft, ...(session.edit ? { edit: { ...session.edit, ...(session.servicesVersion ? { servicesVersion: session.servicesVersion } : {}) } } : {}) } : { sessionId: session.sessionId, create: draft });
  };
}
function jrBookingPhone(client) {
  if (!client?.phone) return jrManualPhone();
  if (!client.id || client.phone.trim().startsWith('+')) return client.phone;
  const digits = client.phone.replace(/\D/g,'');
  // Local legacy rows may store a Russian number without +7 or with trunk 8.
  if (/^\d{10}$|^8\d{10}$/.test(digits)) {
    const ru = libphonenumber.parsePhoneNumberFromString(digits,'RU');
    if (ru?.isValid() && ru.country === 'RU') return ru.number;
  }
  return '+' + digits;
}
function jrFormDraft(record) {
  const draft = { date: jrEl('jrFormDate').value, time: jrEl('jrTime').value, staffId: Number(jrEl('jrStaff').value) };
  if (!record) Object.assign(draft, { ...journal.draft?.extra, ...(journal.draft?.duration_minutes ? { duration_minutes: journal.draft.duration_minutes } : {}),
    ...(journal.draft?.technicalBreak ? { technicalBreak: journal.draft.technicalBreak } : {}), serviceSource: journal.data.serviceSource, ...(journal.data.serviceSource === 'internal' ? {lines:jrSelectedLines()} : {}), serviceIds: Array.from(jrEl('jrServices').selectedOptions).map(o => Number(o.value)), ...(journal.selectedClient?.id ? {selectedClientId:journal.selectedClient.id} : {}), clientName: journal.selectedClient?.name || [jrEl('jrSurname').value,jrEl('jrName').value,jrEl('jrPatronymic').value].map(s => s.trim()).filter(Boolean).join(' '), clientPhone: jrBookingPhone(journal.selectedClient), comment: jrEl('jrComment').value, ...(jrEl('jrCreateNoNotify')?.checked ? { notifyClient: false } : {}) });
  return draft;
}
async function jrFindSlots() {
  if (journal.draft?.recordId ? !jrCanMove() : !jrCanEditJournal()) return false;
  const request = ++journal.slotRequest;
  const params = { date: jrEl('jrFormDate').value, staffId: jrEl('jrStaff').value };
  if (journal.draft.recordId) params.recordId = journal.draft.recordId;
  else params.serviceIds = Array.from(jrEl('jrServices').selectedOptions).map(o => o.value).join(',');
  if (!params.recordId && journal.data.serviceSource) { params.serviceSource = journal.data.serviceSource; params.quantities = Array.from(jrEl('jrServices').selectedOptions).map(o=>journal.lines?.[o.value]?.quantity || 1).join(','); }
  const assigned = (params.recordId ? journal.session?.edit : journal.draft.extra)?.resourceInstanceIds;
  if (assigned) params.resourceInstanceIds = assigned.join(',');
  if (!params.recordId && journal.draft.duration_minutes < journal.duration) params.duration_minutes = journal.draft.duration_minutes;
  if (!params.recordId && journal.draft.technicalBreak) params.technicalBreak = journal.draft.technicalBreak;
  if (!params.date || !params.staffId || (!params.recordId && !params.serviceIds)) return;
  jrMessage('');
  journal.slots = []; jrEl('jrApply').disabled = true; jrEl('jrTime').disabled = true;
  jrEl('jrSlotInfo').textContent = 'Проверяем график и оборудование…';
  try {
    const result = await jrApi('slots?' + new URLSearchParams(params));
    if (request !== journal.slotRequest) return;
    journal.slots = result.slots; journal.duration = result.serviceDuration ?? result.duration;
    jrEl('jrTime').innerHTML = '<option value="">Выберите время</option>' + result.slots.map(t => `<option value="${jrEscape(t)}">${jrEscape(t)}</option>`).join('');
    jrEl('jrTime').disabled = !result.slots.length;
    if (journal.preferredTime && result.slots.includes(journal.preferredTime)) {
      jrEl('jrTime').value = journal.preferredTime; jrEl('jrApply').disabled = false;
    }
    jrUpdateEndTime();
    jrEl('jrSlotInfo').textContent = result.slots.length ? (params.recordId ? `Длительность визита: ${result.duration} мин.` : '') : 'Свободного времени нет. Выберите другой день или сотрудника.';
    if (journal.preferredTime && !result.slots.includes(journal.preferredTime)) jrEl('jrSlotInfo').textContent += ` Выбранное время ${journal.preferredTime} недоступно для этих услуг. Выберите другое время.`;
  } catch (e) { if (request === journal.slotRequest) { jrEl('jrSlotInfo').textContent = ''; jrMessage(e.message); } }
}
async function jrCreateWithPayment(draft, preferred) {
  if (!jrCanEditJournal()) return false;
  const session = journal.session;
  if (!session) return;
  let options = null;
  await jrWithBusy('Проверяем запись…', async () => {
    try { options = (await jrSubmitSession('sessions/validate', { sessionId: session.sessionId, create: draft }))?.options; }
    catch (e) { jrMessage(e.message); }
  });
  if (!options || journal.session !== session) return;
  session.create = draft; session.payments = []; session.removePayments = [];
  journal.modalRequest++; journal.slotRequest++;
  jrShowModal('Оплата визита', true);
  jrEl('jrModal').className = 'jr-dialog jr-dialog-wide jr-dialog-card jr-dialog-payment';
  jrPaymentShow(options, { preferred, keepScroll: false });
}
