// Журнал записи: карточка записи. Общая глобальная область с journal.js (префикс jr).
const JR_EXTRA_COLORS = [
  ['#f4a0a0', 'Красный'], ['#ffad79', 'Оранжевый'], ['#f7c76d', 'Жёлтый'],
  ['#c5e384', 'Зелёный'], ['#a8d8f0', 'Голубой'], ['#b3bdfd', 'Синий'], ['#d7a6e8', 'Фиолетовый'],
];
const JR_LOCAL_NOTIFICATION_LABEL_ID = -1;
const JR_EXTRA_FIELDS = {
  comment: 'Комментарий к записи',
  resourceInstanceIds: 'Ресурсы',
  labelIds: 'Категории записи',
  customColor: 'Цвет записи',
};
const jrExtraPins = new Set(['comment']);

function jrExtraFields(r) {
  const can = jrCanChange(r), reshape = jrCanReshape(r);
  const off = flag => (flag ? '' : ' disabled');
  const pauseSec = Number(r.technicalBreak) || 0;
  const pause = Math.round(pauseSec / 60);
  const offGrid = pauseSec > 0 && !(pauseSec % 300 === 0 && pauseSec <= 3600);
  return `<section class="jr-extra">
    <label class="jr-side-label">Длительность, мин<input id="jrDurationEdit" type="number" min="5" max="720" step="5" value="${jrEscape(r.duration)}"${off(reshape)}></label>
    <label class="jr-side-label">Технический перерыв<select id="jrBreakEdit"${off(can)}>${Array.from({ length: 13 }, (_, i) => i * 5).map(v => `<option value="${v}"${!offGrid && v === pause ? ' selected' : ''}>${v ? v + ' мин' : 'Нет'}</option>`).join('')}${offGrid ? `<option value="${pauseSec / 60}" selected>${jrEscape(Math.round(pauseSec / 6) / 10)} мин</option>` : ''}</select></label>
    <label class="jr-notify"><input type="checkbox" id="jrNoNotify"${r.notifyClient === false ? ' checked' : ''}${off(can)}> Не уведомлять клиента</label>
  </section>`;
}

function jrExtraValues(record) {
  const ids = values => [...new Set(values.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  const resourceIds = ids(record.resourceInstanceIds || []);
  return {
    resources: resourceIds.length ? resourceIds : [null],
    labels: [...new Set((record.labelIds || (record.labels || []).map(label => label.id)).map(Number)
      .filter(id => id === JR_LOCAL_NOTIFICATION_LABEL_ID || (Number.isSafeInteger(id) && id > 0)))],
    color: JR_HEX.test(record.customColor || '') ? record.customColor.toLowerCase() : null,
  };
}
function jrExtraComment(id, record, canEdit) {
  const creating = id === 'jrComment';
  canEdit = canEdit && jrAppointmentAllows('addRecordComment', record);
  if (record.comment && (record.appointmentAccess || journal.data?.appointmentAccess)) {
    const parts = record.recordComments || [{ text: record.comment }];
    const canRemove = id !== 'jrComment' && record.id && jrAppointmentAllows('deleteOwnRecordComment', record)
      && !record.deleted && !record.paid && !jrLocked(record);
    const saved = parts.map(part => `<span style="display:block;white-space:pre-wrap;overflow-wrap:anywhere">${jrEscape(part.text)}${part.removeKey && canRemove
      ? ` <button type="button" class="btn btn-sec" data-jr-remove-comment="${jrEscape(part.removeKey)}">Удалить свой комментарий</button>` : ''}</span>`).join('');
    return saved + `<textarea id="${id}" rows="3" maxlength="1000" placeholder="Добавить комментарий"${canEdit ? '' : ' hidden readonly'}>${jrEscape(record.appendComment || '')}</textarea>`;
  }
  return `<textarea id="${id}" rows="${creating ? 3 : 4}" maxlength="1000" placeholder="${creating ? 'Добавить комментарий' : 'Комментарий не указан'}"${canEdit ? '' : ' readonly'}>${jrEscape(record.appendComment || record.comment || '')}</textarea>`;
}
function jrExtraResourceChoices(values, canEdit, pinned) {
  const resources = journal.data?.resources || [];
  const selected = new Set(values.filter(Boolean));
  const hasAvailable = resources.some(resource => !selected.has(Number(resource.id)));
  return values.map((value, index) => {
    const unknown = value && !resources.some(resource => Number(resource.id) === value);
    return `<select data-jr-resource="${index}" aria-label="Ресурс ${index + 1}"${canEdit && (resources.length || value) ? '' : ' disabled'}>
      <option value="">Не выбран</option>
      ${unknown ? `<option value="${value}" selected>№${value} (нет в справочнике)</option>` : ''}
      ${resources.map(resource => {
        const id = Number(resource.id);
        return `<option value="${id}"${id === value ? ' selected' : selected.has(id) ? ' disabled' : ''}>${jrEscape(resource.title)}</option>`;
      }).join('')}
    </select>`;
  }).join('') + `<button type="button"${pinned ? '' : ' id="jrExtraResourceAdd"'} class="jr-extra-icon jr-extra-add" data-jr-resource-add aria-label="Добавить аппарат" title="Добавить аппарат"${canEdit && hasAvailable && !values.includes(null) ? '' : ' disabled'}>${jrIcon('plus')}</button>`;
}
function jrExtraLabelText(ids) {
  const labels = journal.data?.labels || [];
  return ids.map(id => labels.find(label => Number(label.id) === id)?.title || '№' + id).join(', ') || 'Не выбраны';
}
function jrExtraColorText(color) {
  const title = JR_EXTRA_COLORS.find(([value]) => value === color)?.[1] || color || 'По умолчанию';
  return `<i class="jr-extra-swatch"${color ? ` style="background:${color}"` : ''} aria-hidden="true"></i><span>${jrEscape(title)}</span>`;
}
function jrExtraControl(key, values, canEdit, pinned = false) {
  if (key === 'resourceInstanceIds') {
    return `<div${pinned ? '' : ' id="jrExtraResources"'} class="jr-extra-resources" data-jr-extra-resources>${jrExtraResourceChoices(values.resources, canEdit, pinned)}</div>`;
  }
  if (key === 'labelIds') {
    const labels = journal.data?.labels || [];
    const orphans = values.labels.filter(id => !labels.some(label => Number(label.id) === id));
    const choices = labels.map(label => {
      const id = Number(label.id);
      return `<label class="jr-label-choice"><input type="checkbox" data-label="${id}"${values.labels.includes(id) ? ' checked' : ''}${canEdit ? '' : ' disabled'}><i class="jr-label-dot" style="background:${JR_HEX.test(label.color || '') ? label.color : '#999999'}"></i>${jrEscape(label.title)}</label>`;
    }).concat(orphans.map(id => `<label class="jr-label-choice"><input type="checkbox" data-label="${id}" checked disabled>№${id} (нет в справочнике)</label>`));
    return `<details${pinned ? '' : ' id="jrExtraLabels"'} class="jr-extra-dropdown" data-jr-extra-labels><summary aria-label="Категории записи"><span data-jr-extra-label-text>${jrEscape(jrExtraLabelText(values.labels))}</span>${jrIcon('chevron')}</summary>
      <div class="jr-extra-options">${choices.join('') || '<span class="jr-hint">Нет категорий записи</span>'}</div></details>`;
  }
  const extraColor = values.color && !JR_EXTRA_COLORS.some(([color]) => color === values.color) ? [[values.color, values.color]] : [];
  const colors = [['', 'По умолчанию'], ...JR_EXTRA_COLORS, ...extraColor];
  return `<details${pinned ? '' : ' id="jrExtraColor"'} class="jr-extra-dropdown" data-jr-extra-color><summary aria-label="Цвет записи"><span data-jr-extra-color-text>${jrExtraColorText(values.color)}</span>${jrIcon('chevron')}</summary>
    <div class="jr-extra-options">${colors.map(([color, title]) => `<button type="button" class="jr-extra-color-choice${(values.color || '') === color ? ' is-current' : ''}" data-color="${color}" aria-pressed="${(values.color || '') === color}"${canEdit ? '' : ' disabled'}><i class="jr-extra-swatch"${color ? ` style="background:${color}"` : ''} aria-hidden="true"></i>${title}</button>`).join('')}</div></details>
    ${pinned ? '' : `<small id="jrExtraColorHint" class="jr-extra-hint"${values.color ? ' hidden' : ''}>Цвет задан по статусу записи</small>`}`;
}
function jrPinnedOptions(values, canEdit) {
  return Object.entries(JR_EXTRA_FIELDS).filter(([key]) => key !== 'comment' && jrExtraPins.has(key))
    .map(([key, title]) => `<div class="jr-side-label jr-extra-pinned-field"><span>${title}</span>${jrExtraControl(key, values, canEdit, true)}</div>`).join('');
}
function jrPinnedFields(record, canEdit, commentId) {
  const pinned = jrExtraPins.has('comment');
  const card = commentId === 'jrCommentEdit';
  return `<div id="jrPinnedFields"${jrExtraPins.size ? '' : ' hidden'}><h4 class="jr-pinned">${jrIcon('pin')}Закрепленные поля</h4>
    ${card && canEdit && jrAppointmentAllows('addRecordComment', record) ? `<button type="button" class="jr-card-mobile jr-card-link" id="jrMobileComment" aria-controls="${commentId}"${!pinned || record.comment ? ' hidden' : ''}>${jrIcon('plus')} Добавить комментарий к записи</button>` : ''}
    <label class="jr-side-label${card ? ' jr-card-comment' + (!record.comment ? ' is-empty' : '') : ''}"${pinned ? '' : ' hidden'}>${JR_EXTRA_FIELDS.comment}${jrExtraComment(commentId, record, canEdit)}</label>
    <div id="jrPinnedOptions">${jrPinnedOptions(jrExtraValues(record), canEdit)}</div></div>`;
}
function jrExtraPanel(record, canEdit) {
  const values = jrExtraValues(record);
  return `<section id="jrExtraPanel" class="jr-extra-panel" aria-labelledby="jrExtraTitle" hidden>
    <header class="jr-extra-header"><h3 id="jrExtraTitle">Расширенные поля</h3><button type="button" id="jrExtraClose" class="btn btn-sec">Закрыть</button></header>
    <div class="jr-extra-fields">${Object.entries(JR_EXTRA_FIELDS).map(([key, title]) => `<div class="jr-extra-field">
      ${key === 'comment' ? `<label class="jr-extra-label" for="jrExtraComment">${title}</label>` : `<span class="jr-extra-label">${title}</span>`}
      <div class="jr-extra-input">${key === 'comment' ? jrExtraComment('jrExtraComment', record, canEdit) : jrExtraControl(key, values, canEdit)}</div>
      <button type="button" class="jr-extra-icon jr-extra-pin" data-jr-extra-pin="${key}" aria-label="Закрепить поле «${title}»" aria-pressed="${jrExtraPins.has(key)}" title="Закрепить поле «${title}»">${jrIcon('pin')}</button>
    </div>`).join('')}</div></section>`;
}
function jrBindExtraPanel(record, { canEdit, commentId, onEdit }) {
  const panel = jrEl('jrExtraPanel'), main = jrEl('jrExtraMain');
  const openButton = jrEl('jrExtraOpen'), closeButton = jrEl('jrExtraClose');
  const pinned = jrEl('jrPinnedFields'), pinnedOptions = jrEl('jrPinnedOptions');
  const sideComment = jrEl(commentId), extraComment = jrEl('jrExtraComment');
  if (!panel || !main || !openButton || !closeButton || !pinned || !pinnedOptions || !sideComment || !extraComment) return;
  const roots = [panel, pinned];
  const values = jrExtraValues(record);
  const modalBody = jrEl('jrModalBody'), column = main.parentElement;
  let mainScroll = 0, bodyScroll = 0;
  const setOpen = (open, restoreFocus = true) => {
    if (open) {
      jrCloseHistory(record.id, false);
      mainScroll = column?.scrollTop || 0;
      bodyScroll = modalBody.scrollTop;
    }
    main.hidden = open;
    panel.hidden = !open;
    openButton.setAttribute?.('aria-expanded', String(open));
    if (open) {
      if (column) column.scrollTop = 0;
      closeButton.focus?.();
    } else {
      for (const dropdown of panel.querySelectorAll('details[open]')) dropdown.open = false;
      if (restoreFocus) openButton.focus?.({ preventScroll: true });
      if (column) column.scrollTop = mainScroll;
      modalBody.scrollTop = bodyScroll;
    }
  };
  openButton.onclick = () => setOpen(panel.hidden);
  closeButton.onclick = () => setOpen(false);

  const mobileComment = jrEl('jrMobileComment');
  const commentLabel = sideComment.closest?.('label');
  const bindComment = (source, target) => {
    source.oninput = () => {
      target.value = source.value;
      if (source === extraComment) {
        commentLabel?.classList.toggle('is-empty', !record.comment && !source.value);
        if (mobileComment) mobileComment.hidden = !jrExtraPins.has('comment') || !!record.comment || !!source.value;
      }
      const key = record.id && (record.appointmentAccess || journal.data?.appointmentAccess) ? 'appendComment' : 'comment';
      if (key === 'appendComment' && !source.value.trim()) {
        jrClearCommentDraft();
        return;
      }
      onEdit(key, source.value);
    };
  };
  if (canEdit && jrAppointmentAllows('addRecordComment', record)) {
    bindComment(sideComment, extraComment);
    bindComment(extraComment, sideComment);
  }
  for (const button of panel.querySelectorAll('[data-jr-extra-pin]')) {
    button.onclick = () => {
      const key = button.dataset.jrExtraPin;
      const active = !jrExtraPins.has(key);
      if (active) jrExtraPins.add(key);
      else jrExtraPins.delete(key);
      button.setAttribute('aria-pressed', String(active));
      pinned.hidden = !jrExtraPins.size;
      if (key === 'comment') {
        if (commentLabel) commentLabel.hidden = !active;
        if (mobileComment) mobileComment.hidden = !active || !commentLabel?.classList.contains('is-empty');
      } else {
        pinnedOptions.innerHTML = jrPinnedOptions(values, canEdit);
      }
    };
  }

  const all = selector => roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
  main.closest?.('.jr-booking-layout')?.addEventListener('click', event => {
    all('details[open]').forEach(dropdown => {
      if (!dropdown.contains(event.target)) dropdown.open = false;
    });
  });
  const colorHint = jrEl('jrExtraColorHint');
  const refreshResources = (group, focusIndex) => {
    for (const node of all('[data-jr-extra-resources]')) {
      node.innerHTML = jrExtraResourceChoices(values.resources, canEdit, pinned.contains(node));
    }
    group.querySelector(`[data-jr-resource="${focusIndex}"]`)?.focus();
  };
  for (const root of roots) {
    root.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      const dropdown = event.target.closest('details[open]');
      if (!dropdown && (root !== panel || panel.hidden)) return;
      event.preventDefault();
      event.stopPropagation();
      if (dropdown) {
        dropdown.open = false;
        dropdown.querySelector('summary')?.focus();
      } else {
        setOpen(false);
      }
    });
    if (!canEdit) continue;
    root.addEventListener('change', event => {
      const { jrResource, label } = event.target.dataset;
      if (jrResource !== undefined) {
        const index = Number(jrResource), id = Number(event.target.value) || null;
        if (id && values.resources.includes(id) && values.resources[index] !== id) return;
        if (!id && values.resources.length > 1) values.resources.splice(index, 1);
        else values.resources[index] = id;
        onEdit('resourceInstanceIds', values.resources.filter(Boolean));
        refreshResources(event.target.closest('[data-jr-extra-resources]'), Math.min(index, values.resources.length - 1));
      }
      if (label !== undefined) {
        const id = Number(label);
        values.labels = event.target.checked ? [...values.labels, id] : values.labels.filter(value => value !== id);
        onEdit('labelIds', values.labels);
        all('[data-label]').forEach(box => { box.checked = values.labels.includes(Number(box.dataset.label)); });
        all('[data-jr-extra-label-text]').forEach(text => { text.textContent = jrExtraLabelText(values.labels); });
      }
    });
    root.addEventListener('click', event => {
      const add = event.target.closest('[data-jr-resource-add]');
      if (add && !add.disabled) {
        values.resources.push(null);
        refreshResources(add.closest('[data-jr-extra-resources]'), values.resources.length - 1);
      }
      const choice = event.target.closest('[data-color]');
      if (choice && !choice.disabled) {
        values.color = choice.dataset.color || null;
        onEdit('customColor', values.color);
        if (colorHint) colorHint.hidden = !!values.color;
        all('[data-color]').forEach(button => {
          const current = button.dataset.color === (values.color || '');
          button.classList.toggle('is-current', current);
          button.setAttribute('aria-pressed', String(current));
        });
        all('[data-jr-extra-color-text]').forEach(text => { text.innerHTML = jrExtraColorText(values.color); });
        const dropdown = choice.closest('details');
        dropdown.open = false;
        dropdown.querySelector('summary')?.focus();
      }
    });
  }
  return () => { if (!panel.hidden) setOpen(false, false); };
}
// One field of the card's session edit; enables «Сохранить изменения».
function jrClearCommentDraft() {
  const edit = journal.session?.edit;
  if (!edit) return;
  delete edit.appendComment;
  if (Object.keys(edit).length) return;
  delete journal.session.edit;
  if (jrEl('jrSaveChanges') && !(typeof jrStockHasDirtyGoods === 'function' && jrStockHasDirtyGoods())) jrEl('jrSaveChanges').disabled = true;
  if (jrEl('jrCancel')) jrEl('jrCancel').disabled = false;
}
function jrCardEdit(key, value) {
  if (!jrCanEditJournal()) return false;
  if (!journal.session) return;
  journal.session.edit ||= {};
  journal.session.edit[key] = value;
  jrEl('jrSaveChanges').disabled = false;
  // Cancel would contradict the draft (as for status/services edits).
  if (jrEl('jrCancel')) jrEl('jrCancel').disabled = true;
}
function jrDeleteRecord(r) {
  if (!jrCanEditJournal()) return false;
  // Unsaved card edits are not sent with a deletion (the server refuses
  // [edit, delete]): ask first, as «Записать повторно» and closing do.
  const kind = journal.session?.edit ? jrUnsavedKind() : null;
  if (kind) return jrAskClose(kind);
  jrShowModal('Удалить запись');
  journal.draft = { action: 'delete', recordId: r.id };
  journal.session = jrNewSession({ recordId: r.id });
  journal.payment = null;
  jrEl('jrModalBody').innerHTML = `<p>${jrEscape(r.clientName)} · ${jrEscape(r.date)} ${jrEscape(r.time)}</p><p>Удалить запись насовсем? В отличие от отмены (статус «Не пришёл»), удалённая запись исчезнет из журнала. Вернуть её будет нельзя.</p>${r.paid ? '<p>Оплаты этой записи тоже будут удалены.</p>' : ''}<div class="jr-actions"><button type="button" class="btn btn-pri jr-danger" id="jrApply">Да, удалить запись</button><button type="button" class="btn btn-sec" id="jrBack">Назад</button></div>`;
  jrEl('jrApply').onclick = () => jrSave({ sessionId: journal.session.sessionId, recordId: r.id, status: 'delete' });
  jrEl('jrBack').onclick = () => jrOpen(r.id);
}
// «Записать повторно»: the same client and services, the date is chosen anew.
function jrRecordServiceKey(service) {
  return Number(service.recordServiceId ?? service.yclientsId) || 0;
}
function jrRebook(r) {
  if (!jrCanEditJournal() || !jrAppointmentAllows('editComposition', r)) return false;
  // Unsaved card edits are not dropped silently: ask first, as on close.
  const kind = journal.session?.edit ? jrUnsavedKind() : null;
  if (kind) return jrAskClose(kind);
  const ids = new Set((r.services || []).map(s => Number(s.id)));
  const serviceIds = (journal.data?.services || []).filter(s => ids.has(jrRecordServiceKey(s)) && (s.staffIds || []).includes(r.staffId)).map(s => s.id);
  jrForm(null, { staffId: r.staffId, date: '', serviceIds, client: { name: r.clientName, phone: jrCanViewPhones(r) ? r.clientPhone || '' : '' } });
  journal.formTouched = true; // a preset form counts as changed: closing asks
}

// ---- Record window, laid out like the YClients record window (13.11.2026) ----
// Colours stay LoyalPro's; the structure follows YClients: master/date card,
// pinned comment and tool tiles on the left; status, services, service picker
// and quick payment in the middle; client panel on the right.
function jrDurationText(min) {
  const n = Math.round(Number(min) || 0);
  if (!n) return '';
  const h = Math.floor(n / 60), m = n % 60;
  const hours = h === 1 ? '1 час' : h >= 2 && h <= 4 ? h + ' часа' : h + ' часов';
  return h && m ? `${h} ч ${m} мин` : h ? hours : m + ' мин';
}
function jrTimeRange(record) {
  const start = String(record?.time || '');
  if (!/^\d\d:\d\d$/.test(start)) return start;
  const end = Number(record.duration) > 0 ? ' — ' + jrTimeLabel(jrMinutes(start) + Number(record.duration)) : '';
  const length = jrDurationText(record.duration);
  return start + end + (length ? ' · ' + length : '');
}
function jrPhonePretty(digits) {
  return /^7\d{10}$/.test(digits) ? `+7 ${digits.slice(1, 4)} ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9)}` : '+' + digits;
}
// A tile of the left/right grids: live (own id) or a disabled placeholder.
function jrTile(title, icon, id = null, extra = '') {
  const panel = { jrExtraOpen: 'jrExtraPanel', jrHistoryOpen: 'jrHistoryPanel' }[id];
  const controls = panel ? ` aria-controls="${panel}" aria-expanded="false"` : '';
  return id ? `<button type="button" class="jr-tool-live jr-placeholder${extra}" id="${id}"${controls}>${jrIcon(icon)}<span>${title}</span></button>` : jrStub(title, icon);
}
function jrTools(record, card = false) {
  // Negative IDs are locally queued records.  They already have a LoyalPro
  // history, even though YClients has not assigned an ID yet.
  const live = !!record && Number.isFinite(Number(record.id)) && Number(record.id) !== 0;
  const ids = { 'Списание расходников': card && record ? 'jrConsumablesOpen' : null, 'История изменений': live ? 'jrHistoryOpen' : null,
    'Расширенные поля': card ? 'jrExtraOpen' : null,
    'Повторение записи': card && record && !record.deleted && jrAppointmentAllows('editComposition', record) ? 'jrRebook' : null };
  return `<div class="jr-tools">${[['ЕГИСЗ','egisz'],['Текущий прием','plus'],['Расширенные поля','list'],['Повторение записи','repeat'],['Уведомления о визите','bell'],['Списание расходников','box'],['История изменений','receipt']]
    .map(([title, icon]) => jrTile(title, icon, ids[title])).join('')}</div>`;
}
function jrPhoneHtml(r) {
  if (!jrCanViewPhones(r)) return '<p class="jr-client-phone" aria-label="Телефон клиента скрыт">***********</p>';
  const digits = String(r?.clientPhone || '').replace(/\D/g, '');
  if (!digits) return '<p class="jr-hint">Телефон не указан</p>';
  const tel = '+' + digits;
  return `<p class="jr-client-phone"><a href="tel:${jrEscape(tel)}">${jrEscape(jrPhonePretty(digits))}</a><button type="button" class="jr-icon-btn" id="jrCopyPhone" data-phone="${jrEscape(tel)}" title="Копировать телефон" aria-label="Копировать телефон">${jrIcon('copy')}</button></p>`;
}
function jrClientPanel(record, creating = false, editable = false, draftClient = false) {
  const canSwap = jrCanSearchClients(record) && !creating && editable && record && jrCanReshape(record);
  const name = jrEscape(record?.clientName || 'Клиент');
  const mobile = !creating && editable && record;
  const initials = jrEscape(String(record?.clientName || 'К').trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0] || '').join(''));
  const phone = jrCanViewPhones(record) ? String(record?.clientPhone || '').replace(/\D/g, '') : '';
  return `<aside class="jr-booking-client jr-booking-panel">${mobile ? '<h3 class="jr-card-mobile jr-card-client-title">Клиент</h3>' : ''}${draftClient ? `<button type="button" class="jr-back-link" id="jrDraftChangeClient">${jrIcon('back')}Сменить клиента</button>` : canSwap
      ? `<button type="button" class="jr-back-link" id="jrChangeClient">${jrIcon('back')}Сменить клиента</button><div id="jrChangeClientBox" class="jr-fields jr-change-client" hidden><label>Найти клиента<input id="jrClientSearch" type="search" placeholder="Имя или телефон" autocomplete="off"></label><h4 id="jrClientsTitle">Последние клиенты</h4><div id="jrClientResults" aria-live="polite"></div></div>`
      : `<button type="button" class="jr-back-link jr-placeholder" disabled title="Сменить клиента — недоступно для этой записи">${jrIcon('back')}<span>Сменить клиента</span></button>`}
    ${!creating && editable && record
      ? '<div class="jr-client-tabs" role="tablist"><button type="button" role="tab" class="jr-tab is-active" id="jrTabClient" aria-selected="true">Клиент</button><button type="button" role="tab" class="jr-tab" id="jrTabChat" aria-selected="false"' + (jrCanViewPhones(record) ? '' : ' disabled') + '>Чат</button></div><div id="jrChatPane" class="jr-chat-pane" hidden></div><div id="jrClientPane">'
      : `<div class="jr-client-tabs"><span class="is-active">Клиент</span>${jrStub('Чат','chat','jr-tab-stub')}</div><div>`}${creating
    ? '<div class="jr-fields"><label>Имя клиента<input id="jrName" required maxlength="120" autocomplete="off" placeholder="Имя и фамилия"></label><label>Телефон с кодом страны<input id="jrPhone" required type="tel" maxlength="24" autocomplete="off" placeholder="Введите номер телефона"></label></div>'
    : `${mobile ? `<span class="jr-card-mobile jr-card-client-avatar" aria-hidden="true">${initials}</span>` : ''}<div class="jr-client-head"><div class="jr-client-identity">${editable && record && jrCanOpenClientCard(record)
      ? `<button type="button" class="jr-client-link" id="jrClientLink" title="Открыть карточку клиента"><span id="jrClientName">${name}</span></button>`
      : `<h3 id="jrClientName">${name}</h3>`}</div><div class="jr-client-acts">${editable && record && jrCanOpenClientCard(record) ? `<button type="button" class="jr-icon-btn" id="jrClientIcon" title="Карточка клиента" aria-label="Карточка клиента">${jrIcon('user')}</button>` : ''}<button type="button" class="jr-icon-btn jr-placeholder" disabled title="Другие действия — скоро появятся в журнале" aria-label="Другие действия">${jrIcon('dots')}</button></div></div>${editable ? jrPhoneHtml(record) : ''}`}
    ${mobile ? `<div id="jrMobileClientStats" class="jr-card-mobile jr-card-client-stats"></div>${phone ? `<a class="jr-card-mobile jr-card-call" href="tel:+${jrEscape(phone)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.1-8.7A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.8.7a2 2 0 0 1 1.8 2.1z"/></svg> Позвонить</a>` : ''}<button type="button" class="jr-card-mobile jr-card-link" id="jrMobileClientTools" aria-expanded="false" aria-controls="jrClientExtras">Данные и действия клиента</button>` : ''}
    <div class="jr-card-client-extras"${mobile ? ' id="jrClientExtras"' : ''}><div class="jr-client-tools">${[['Лист назначения','file'],['Медкарта','medcard'],['История посещений','clock'],['Лояльность','loyalty'],['Счета клиента','wallet'],['История комментариев','file']].map(([title, icon]) => {
      const live = !creating && editable && record && { 'Лист назначения': jrCanViewPrescription(record) && 'jrPrescriptionsOpen', 'Медкарта': 'jrMedicalCardOpen', 'История посещений': jrCanViewPhones(record) && 'jrVisitsOpen', 'Лояльность': jrCanViewPhones(record) && 'jrLoyaltyOpen', 'Счета клиента': 'jrClientAccountsOpen', 'История комментариев': 'jrCommentsOpen' }[title];
      return jrTile(title, icon, live || null);
    }).join('')}</div>
    <label class="jr-other-visitor"><input type="checkbox" disabled> Записывает другого посетителя</label>
    ${editable && jrCanViewPhones(record) ? '<div id="jrClientSummaryBox"><p class="jr-hint">Загрузка данных клиента…</p></div>'
      : '<section class="jr-client-info"><h4>Дополнительно</h4><div class="jr-info-row"><small>Примечание о клиенте</small><span>—</span></div><div class="jr-info-row"><small>Дата рождения</small><span>—</span></div></section><section class="jr-client-info"><h4>Статистика</h4><div class="jr-client-stats"><p>Последний визит<span>—</span></p><p>Всего визитов<span>—</span></p></div></section>'}
  </div></div></aside>`;
}
const jrRecordTotal = record => (record?.services || []).reduce((sum, s) => sum + Math.round(Number(s.cost || 0) * 100), 0) / 100;
const jrRecordDue = record => record?.paymentSummary?.due ?? jrRecordTotal(record);
// live: the record card (quick buttons work); otherwise a read-only copy (move form).
function jrPaymentPanel(record, live = false) {
  const payable = live && record && !record.deleted && record.attendance !== -1;
  const due = jrRecordDue(record);
  if (record?.paidFull && !record.paymentSync) {
    const amount = record.paymentSummary?.paidConfirmed ?? jrRecordTotal(record);
    const settled = record.paymentSummary?.hasAbonement ? (amount>0 ? 'Абонемент и '+jrRub(amount) : 'Оплачено абонементом') : 'Оплачено '+jrRub(amount);
    return `<section class="jr-payment-panel jr-payment-complete-card"><div class="jr-payment-check" aria-hidden="true">${jrIcon('check')}</div><h3 role="status"><span class="jr-card-desktop-label">${settled}</span><span class="jr-card-mobile">Оплачено полностью</span></h3><button type="button" class="btn btn-sec" id="jrPaymentOpen" ${payable ? '' : 'disabled'}>Детали оплаты</button></section>`;
  }
  const head = record?.paidFull ? '<span>Оплачено</span><strong>полностью</strong>' : `<span>К оплате</span><strong id="jrPayDue">${jrEscape(due.toLocaleString('ru-RU'))} ₽</strong>`;
  const tile = (key, icon, title, sub, id = '') => payable
    ? `<button type="button" class="jr-quick-pay${key === 'all' ? '' : ' is-quick'}"${id ? ` id="${id}"` : ''} data-quick-pay="${key}">${jrIcon(icon)}<strong>${title}</strong><small>${sub}</small></button>`
    : `<button type="button" class="jr-quick-pay jr-placeholder" disabled title="${record ? 'Оплата этой записи недоступна' : 'Оплата после создания записи'}">${jrIcon(icon)}<span>${title}</span><small>${sub}</small></button>`;
  return `<section class="jr-payment-panel"><div class="jr-pay-due">${head}</div>${record?.paid && !record.paidFull ? '<p class="jr-hint">Есть оплаты — подробности в «Все способы».</p>' : ''}
    ${(record?.paymentDetails || []).map(p => `<div class="jr-paid-row"><span>${jrEscape(p.title)}</span><strong>${jrRub(p.amount)}</strong></div>`).join('')}
    ${record?.paymentSummary?.breakdownIncomplete ? '<p class="jr-hint">Оплата учтена. Детализация из YClients получена не полностью.</p>' : ''}
    <div class="jr-pay-quick-head"><span>Быстрая оплата</span><button type="button" class="jr-link-btn jr-placeholder" disabled title="Настройка быстрой оплаты — скоро появится в журнале">${jrIcon('sliders')}<span>Настроить</span></button></div>
    <div class="jr-pay-quick">${tile('card', 'card', 'Карта', 'Расчётный счёт')}${tile('cash', 'cash', 'Наличные', 'Основная касса')}${tile('all', 'wallet', 'Все способы', 'Бонусы, частичная оплата', 'jrPaymentOpen')}</div></section>`;
}
function jrStatusBar(record, canEdit = false) {
  if (record?.deleted) return `<div class="jr-status-bar"><span class="jr-state-pill is-current">${['queued', 'running'].includes(record.sync?.status) ? record.sync?.status === 'running' ? 'Удаляется…' : 'Удалена (ждёт отправки)' : 'Запись удалена'}</span></div>`;
  const current = record ? record.attendance : 0;
  const states = [[0,'Ожидание','clock'],[1,'Пришёл','plus'],[-1,'Не пришёл','minus'],[2,'Подтвердил','check']];
  return `<div class="jr-status-bar" aria-label="Статус визита">${states.map(([value,label,icon]) => {
    if (value === current && !canEdit) return `<span class="jr-state-pill is-current" aria-current="true">${jrIcon(icon)}${label}</span>`;
    if (canEdit) return `<button type="button" data-attendance="${value}" class="jr-state-pill${value === current ? ' is-current' : ''}"${value === current ? ' aria-current="true"' : ''}>${jrIcon(icon)}${label}</button>`;
    if (jrSyncing(record)) return `<button type="button" class="jr-state-pill" disabled title="Идёт отправка изменений">${jrIcon(icon)}${label}</button>`;
    if (record?.paid) return `<button type="button" class="jr-state-pill" disabled title="Сначала удалите оплаты визита">${jrIcon(icon)}${label}</button>`;
    return jrStub(label,icon,'jr-state-pill');
  }).join('')}</div>`;
}
function jrServiceDuration(record, s) {
  // A saved visit is a snapshot, not today's price-list duration.
  const seconds = Number(s.seance_length);
  if (seconds > 0) return seconds / 60;
  return (record.services || []).length === 1 ? record.duration : null;
}
// Saved service snapshots share one staff/duration heading. Each editable row
// still opens the existing quantity/cost editor.
function jrServiceCards(record, editable = false) {
  const staffName = jrEscape(journal.data?.staff?.find(s => s.id === record.staffId)?.name || record.staffName || 'Сотрудник');
  const tag = editable ? 'button type="button" data-service-line' : 'div';
  const end = editable ? 'button' : 'div';
  const services = record.services || [];
  if (!services.length) return '<p class="jr-hint">Услуги не указаны</p>';
  const duration = jrDurationText(record.duration);
  return `<div class="jr-service-card"><small class="jr-service-staff">${staffName}${duration ? ' · ' + jrEscape(duration) : ''}</small>${services.map(s => {
    const quantity = Number(s.quantity), unitPrice = Number(s.unitPrice), cost = Number(s.cost);
    // Never use today's catalog price to imply a discount on a saved visit.
    const gross = s.quantity != null && quantity > 0 && s.unitPrice != null && Number.isFinite(unitPrice) && unitPrice >= 0
      ? Math.round(quantity * unitPrice * 100) : null;
    const total = s.cost != null && Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 100) : null;
    const discounted = Number.isSafeInteger(gross) && total !== null && gross > total;
    const discount = discounted ? Math.round((gross - total) / gross * 10000) / 100 : null;
    const duration = jrDurationText(jrServiceDuration(record, s));
    return `<${tag} class="jr-service-line"${editable ? ' title="Изменить количество и стоимость"' : ''}><span class="jr-service-title">${jrEscape(s.title || 'Услуга')}${duration ? `<small class="jr-card-mobile">${jrEscape(duration)}</small>` : ''}</span><span class="jr-service-amounts">${Number.isFinite(quantity) && quantity > 1 ? `<span class="jr-service-quantity">×${jrEscape(quantity.toLocaleString('ru-RU'))}</span>` : ''}${discounted ? `<span class="jr-service-discount">-${jrEscape(discount.toLocaleString('ru-RU', { maximumFractionDigits: 2 }))}%</span>` : ''}<span class="jr-service-price"><strong>${jrEscape(Number(s.cost || 0).toLocaleString('ru-RU'))} ₽</strong>${discounted ? `<del>${jrEscape((gross / 100).toLocaleString('ru-RU'))} ₽</del>` : ''}</span></span>${editable ? jrIcon('chevron') : ''}</${end}>`;
  }).join('')}</div>`;
}
function jrServicesPanel(record, editable = false) {
  return `<div class="jr-service-lines" id="jrLinesBox">${jrServiceCards(record, editable)}</div>`;
}
// The «Услуги / Товары» block with search, popular services of the master and
// the full catalog tree; a tile adds the service to the visit (card editor).
function jrServicePicker(record) {
  const staffName = journal.data?.staff?.find(s => s.id === record.staffId)?.name || record.staffName || '';
  return `<section class="jr-service-panel">
    <label class="jr-search">${jrIcon('search')}<input id="jrCardServiceSearch" type="search" placeholder="Поиск по услугам" autocomplete="off" aria-label="Поиск по услугам"></label>
    <h5 class="jr-popular-title" id="jrCardQuickTitle">Популярные услуги${staffName ? ': ' + jrEscape(staffName) : ''}</h5>
    <div id="jrCardQuick" class="jr-service-choices"></div>
    <details class="jr-all-services" id="jrCardAllBox"><summary>Все услуги${jrIcon('chevron')}</summary><div id="jrCardAll" class="jr-service-tree"></div></details></section>`;
}
function jrCardServiceMeta(service, staffId) {
  const specific = service.staffDetails?.find(s => s.id === staffId);
  const duration = jrDurationText(specific?.duration || service.duration);
  const price = specific?.priceMin ?? service.priceMin, max = specific?.priceMax ?? service.priceMax;
  return [duration, price != null ? (max > price ? 'от ' : '') + Number(price).toLocaleString('ru-RU') + ' ₽' : ''].filter(Boolean).join(' · ');
}
// Outbox package that could not be delivered to YClients: reason + safe next steps.
function jrSyncAlert(record) {
  const sync = record?.sync;
  if (sync?.status !== 'failed') return '';
  const uncertain = sync.errorCode === 'uncertain';
  const canRecover = !uncertain && jrCanDispatchSchedule() && jrCanMove(record);
  return `<div class="jr-sync-alert" role="alert"><strong>Ошибка отправки: ${jrEscape(sync.errorText || 'причина неизвестна')}</strong>${uncertain ? '<p>Нужна сверка — владелец: кнопка «Сверка операций».</p>' : ''}<div class="jr-actions">${!canRecover ? '' : '<button type="button" class="btn btn-sec" id="jrSyncRetry">Повторить отправку</button>'}${!canRecover ? '' : `<button type="button" class="btn btn-sec" id="jrSyncDismiss">${Number(record.id) < 0 ? 'Убрать из журнала' : 'Отменить неотправленные изменения'}</button>`}</div></div>`;
}
// A record whose changes are only saved locally stays editable (also a new
// record not yet in YClients); a package on its way or failed locks it.
const jrLocked = record => jrSyncing(record) || record.sync?.status === 'failed';
const jrCanChange = record => jrCanEditJournal() && !record.deleted && !record.paid && !jrLocked(record);
// Duration, client and deletion additionally exclude an arrived visit (spec §4.1).
const jrCanReshape = record => jrCanChange(record) && record.attendance !== 1;
// A new record saved only in the journal is deleted locally whatever its status
// and payments: nothing about it has left LoyalPro (sessions.deleteUnsent).
const jrCanDeleteUnsent = record => jrCanEditJournal() && !record.deleted && Number(record.id) < 0 && jrUnsent(record);
const jrMovableStatus = record => !record.deleted && record.attendance !== -1 && record.attendance !== 1 && !record.paid && !jrLocked(record);
const jrCanEdit = record => jrCanEditJournal() && jrMovableStatus(record);
function jrSpecialistCanEditLines(record) {
  return jrRole() === 'specialist' && !record.deleted && !record.paid && !jrLocked(record) &&
    ['editComposition', 'editPrice', 'editDiscount'].some(key => jrAppointmentAllows(key, record));
}
function jrSpecialistComments(record) {
  return jrRole() === 'specialist' && !record.deleted && !record.paid && !jrLocked(record) &&
    (jrAppointmentAllows('addRecordComment', record) || record.recordComments?.some(p => p.removeKey));
}
function jrReadonlyAppointmentCard(record) {
  const staff = journal.data?.staff?.find(item => item.id === record.staffId);
  const editLines = jrSpecialistCanEditLines(record);
  const comments = jrSpecialistComments(record);
  const history = jrAppointmentAllows('addHistoryComment', record) || jrAppointmentAllows('deleteOwnHistoryComment', record);
  const move = jrCanMove(record) && jrMovableStatus(record);
  const prescription = jrCanViewPrescription(record);
  return `<section class="jr-booking-panel jr-readonly-card">${editLines || move || comments || history ? '' : '<p class="jr-hint">Только просмотр записи</p>'}
    <div class="jr-booking-client"><h3>${jrEscape(record.clientName || 'Клиент')}</h3>${jrPhoneHtml(record)}
      ${prescription ? '<button type="button" class="btn btn-sec" id="jrPrescriptionsOpen">Лист назначения</button>' : ''}</div>
    <p>${jrEscape(record.date || '')} · ${jrEscape(jrTimeRange(record))} · ${jrEscape(staff?.name || record.staffName || 'Сотрудник')}</p>
    <p>${jrEscape(jrStatus(record))}</p>${jrServicesPanel(record, editLines)}
    ${editLines && jrAppointmentAllows('editComposition', record) ? jrServicePicker(record) : ''}
    ${move ? '<button type="button" class="btn btn-sec" id="jrMove">Перенести запись</button>' : ''}
    ${comments ? jrExtraComment('jrCommentEdit', record, true) : ''}
    ${history ? '<button type="button" class="btn btn-sec" id="jrCommentsOpen">История комментариев</button>' : ''}
    ${editLines || comments ? `<button type="button" class="btn btn-pri" id="jrSaveChanges" disabled>${comments ? 'Сохранить изменения' : 'Сохранить услуги'}</button>` : ''}
    ${!comments && record.comment ? '<h4>Комментарий к записи</h4><p>' + jrEscape(record.comment) + '</p>' : ''}
    <button type="button" class="btn btn-sec" id="jrHistoryOpen" aria-controls="jrHistoryPanel" aria-expanded="false">История изменений</button>${jrHistoryPanel()}</section>`;
}
function jrAppointmentCard(record) {
  if (!jrCanEditJournal() || record.capabilities?.canEdit === false) return jrReadonlyAppointmentCard(record);
  const canEdit = jrCanEdit(record),
    canChange = jrCanChange(record);
  const editNote = jrSyncing(record)
    ? "Идёт отправка изменений — карточка обновится автоматически."
    : record.sync?.status === "failed"
      ? "Сначала повторите или отмените неотправленные изменения."
      : canChange
        ? `Перенос и отмена недоступны для визита со статусом «${record.attendance === 1 ? "Пришёл" : "Не пришёл"}». Статус, услуги и стоимость можно менять.`
        : record.paid
          ? "Визит оплачен: чтобы изменить статус, услуги или стоимость, сначала удалите оплаты («Все способы»)."
          : "Этот визит сейчас изменить нельзя.";
  const staff = journal.data?.staff?.find((s) => s.id === record.staffId);
  const staffName = staff?.name || record.staffName || "Сотрудник";
  const initials = staffName
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0] || "")
    .join("");
  const avatar =
    staff?.avatar && /^https:\/\//.test(staff.avatar)
      ? `<img class="jr-staff-avatar" src="${jrEscape(staff.avatar)}" alt="" loading="lazy">`
      : `<span class="jr-staff-avatar">${jrEscape(initials)}</span>`;
  const day = record.date
    ? new Date(record.date + "T12:00:00+03:00").toLocaleDateString("ru", {
        day: "numeric",
        month: "long",
        timeZone: "Europe/Moscow",
      })
    : "Дата не указана";
  const heading = record.date && /^\d{4}-\d{2}-\d{2}$/.test(record.date)
    ? new Date(record.date + "T12:00:00+03:00").toLocaleDateString("ru", {
      weekday: "short", day: "numeric", month: "long", timeZone: "Europe/Moscow",
    }).replace(/^./u, letter => letter.toLocaleUpperCase("ru")) : day;
  const canCompose = canChange && jrAppointmentAllows('editComposition', record);
  const canEditLine = canCompose || canChange && (jrAppointmentAllows('editPrice', record) || jrAppointmentAllows('editDiscount', record));
  const canDelete = jrCanReshape(record) || jrCanDeleteUnsent(record);
  const canPay = !record.deleted && record.attendance !== -1 && !(record.paidFull && !record.paymentSync);
  const count = (record.services || []).length;
  return `${jrSyncAlert(record)}<div class="jr-booking-layout"><aside class="jr-booking-side jr-card-details">
    <div class="jr-card-mobile jr-card-section-heading"><h3>Детали записи</h3><button type="button" id="jrMobileEditDetails" class="jr-card-link" aria-expanded="false" aria-controls="jrExtraBox">${jrIcon('pencil')} Редактировать</button></div>
    <div class="jr-visit-summary"><div class="jr-staff-identity">${avatar}<div><strong>${jrEscape(staffName)}</strong><small>${jrEscape(staff?.specialization||"Специалист")}</small></div></div><div class="jr-visit-date"><span class="jr-date-icon">${jrIcon("calendar")}</span><div><strong>${jrEscape(day)}</strong><small data-visit-time>${jrEscape(jrTimeRange(record))}</small></div></div>
      <div class="jr-move-row">${!jrCanMove(record) ? '' : canEdit?`<button type="button" class="btn btn-sec jr-move-btn" id="jrMove">${jrIcon("move")}Перенести запись</button>`:`<button type="button" class="btn btn-sec jr-move-btn" disabled title="${jrEscape(editNote)}">${jrIcon("move")}Перенести запись</button>`}<button type="button" class="btn btn-sec jr-pencil" id="jrExtraToggle" title="Длительность, перерыв, уведомления" aria-label="Длительность, перерыв, уведомления" aria-expanded="false" aria-controls="jrExtraBox">${jrIcon("pencil")}</button></div></div>
    <div id="jrExtraBox" class="jr-extra-box" hidden>${jrExtraFields(record)}</div>
    ${jrPinnedFields(record, canChange, 'jrCommentEdit')}
    <button type="button" class="jr-card-mobile jr-card-link" id="jrMobileRecordTools" aria-expanded="false" aria-controls="jrRecordTools">Действия с записью</button>
    <div id="jrRecordTools" class="jr-card-record-tools">${jrTools(record,true)}${canEdit ? '<button type="button" class="jr-card-mobile jr-card-link" id="jrMobileCancel">Отменить запись</button>' : ''}</div></aside>
    <section class="jr-booking-main jr-booking-panel"><div id="jrExtraMain" class="jr-extra-main">
    <div class="jr-card-masthead">
      <div class="jr-card-mobile jr-card-title"><button type="button" id="jrMobileClose" class="jr-card-icon" aria-label="Закрыть карточку">×</button><div><strong>${jrEscape(heading)}</strong><small data-visit-time>${jrEscape(jrTimeRange(record))}</small></div><div class="jr-card-header-actions"><button type="button" id="jrMobileMove" class="jr-card-icon" aria-label="Перенести запись"${!jrCanMove(record) ? ' hidden disabled' : canEdit ? '' : ' disabled'}>${jrIcon('calendar')}</button><button type="button" id="jrMobileDelete" class="jr-card-icon" aria-label="Удалить запись"${canDelete ? '' : ' disabled'}>${jrIcon('trash')}</button></div></div>
      ${jrStatusBar(record,canChange)}
    </div>${!canEdit?`<p class="jr-hint jr-card-edit-note">${jrEscape(editNote)}</p>`:""}<section class="jr-card-services">
      <div class="jr-card-mobile jr-card-section-heading"><h3>Услуги <span id="jrMobileServiceCount" class="jr-card-count">${count}</span></h3></div>
      ${canCompose ? `<button type="button" class="jr-card-mobile jr-card-link" id="jrMobileAddService" aria-expanded="false" aria-controls="jrServicesPane">${jrIcon('plus')} Добавить услугу</button>` : ''}
      ${jrServicesPanel(record,canEditLine)}
      ${canPay && !record.paidFull && record.id > 0 && typeof ME !== 'undefined' &&
        ME?.certificateAccess?.viewCertificates && ME.certificateAccess.redeemCertificate
        ? `<div class="jr-pay-certificates"><form id="jrServiceCertificate" autocomplete="off">
          <label>Номер сертификата LoyalPro<input type="password" id="jrServiceCertificateCode" required minlength="6" maxlength="32" spellcheck="false"></label>
          <button type="submit" class="btn btn-sec">Найти и перейти к оплате</button>
        </form></div>` : ''}
    </section>
    <section class="jr-card-goods${jrCanUseStock() ? '' : ' jr-card-no-stock'}">
      ${jrCanUseStock() ? `<div class="jr-card-mobile jr-card-section-heading"><h3>Товары</h3></div>${canChange ? `<button type="button" class="jr-card-mobile jr-card-link" id="jrMobileAddGoods" aria-expanded="false" aria-controls="jrGoodsPane">${jrIcon('plus')} Добавить товар</button>` : ''}` : ''}
      <div id="jrGoodsLines" class="jr-goods-lines" aria-live="polite"></div><p id="jrGoodsSummary" class="jr-goods-summary"></p><div id="jrGoodsPayment"></div><p id="jrGoodsError" role="alert"></p></section><div class="jr-service-catalog"><div class="jr-service-tabs"><button type="button" id="jrTabServices" class="is-active" ${UIEvents.attrs("click","journal-card-1",[])}>${jrIcon("list")} Услуги</button><button type="button" id="jrTabGoods" ${UIEvents.attrs("click","journal-card-2",[])}>${jrIcon("box")} Товары</button></div><div id="jrServicesPane">${canEditLine?'<button type="button" id="jrEditServices" hidden>Изменить услуги, количество и стоимость</button>'+(canCompose ? jrServicePicker(record) : ''):""}</div><div id="jrGoodsPane" hidden></div><div id="jrConsumablesPane" hidden></div></div>${jrPaymentPanel(record,true)}</div>${jrExtraPanel(record, canChange)}${jrHistoryPanel()}</section>${jrClientPanel(record,false,true)}</div>
    <footer class="jr-booking-footer">${canEdit?'<button type="button" class="btn btn-sec" id="jrCancel">Отменить запись</button>':""}${canDelete?'<button type="button" class="btn btn-sec" id="jrDelete">Удалить запись</button>':""}${canChange?'<button type="button" class="btn btn-pri" id="jrSaveChanges" disabled>Сохранить запись</button>':jrStub("Сохранить запись","check","jr-stub-inline")}${canPay ? `<button type="button" class="jr-card-mobile btn btn-pri" id="jrMobilePay" aria-haspopup="dialog">${record.paidFull ? 'Детали оплаты' : `К оплате · <span id="jrMobilePayDue">${jrRub(jrRecordDue(record))}</span>`}</button>` : ''}</footer>
    ${canPay ? jrMobilePaymentSheet(record) : ''}`;
}

function jrMobilePaymentSheet(record) {
  return `<dialog id="jrMobilePaySheet" class="jr-card-mobile" aria-labelledby="jrMobilePaySheetTitle">
    <div class="jr-card-pay-sheet-content">
      <div class="jr-card-pay-sheet-heading"><h3 id="jrMobilePaySheetTitle">К оплате</h3><strong id="jrMobileSheetDue">${jrRub(jrRecordDue(record))}</strong><button type="button" id="jrMobilePaySheetClose" class="jr-card-icon" aria-label="Закрыть способы оплаты">×</button></div>
      <div class="jr-card-pay-options">
        <button type="button" class="btn btn-pri" data-mobile-pay="cash">Наличные<small>Основная касса</small></button>
        <button type="button" class="btn btn-pri" data-mobile-pay="card">Карта<small>Расчётный счёт</small></button>
        <button type="button" class="btn btn-sec" data-mobile-pay="loyalty">Лояльность</button>
        <button type="button" class="btn btn-sec" data-mobile-pay="all">Разделить</button>
      </div>
    </div>
  </dialog>`;
}

function jrBindMobileRecord(r) {
  const close = jrEl('jrMobileClose');
  if (close) close.onclick = () => jrClose();
  for (const [id, target] of [['jrMobileMove', 'jrMove'], ['jrMobileDelete', 'jrDelete'], ['jrMobileCancel', 'jrCancel']]) {
    const button = jrEl(id);
    if (button) button.onclick = () => jrEl(target)?.click();
  }
  for (const [id, target] of [['jrMobileClientTools', 'jrClientExtras'], ['jrMobileRecordTools', 'jrRecordTools'], ['jrMobileAddService', 'jrServicesPane']]) {
    const button = jrEl(id), pane = jrEl(target);
    if (!button || !pane) continue;
    button.onclick = () => {
      const open = pane.classList.toggle('is-mobile-expanded');
      button.setAttribute('aria-expanded', String(open));
      if (open && id === 'jrMobileAddService') {
        jrEl('jrTabServices')?.click();
        jrEl('jrMobileAddGoods')?.setAttribute('aria-expanded', 'false');
        jrEl('jrCardServiceSearch')?.focus();
      }
    };
  }
  const goods = jrEl('jrMobileAddGoods');
  if (goods) goods.onclick = () => {
    const open = jrEl('jrGoodsPane').hidden;
    jrEl(open ? 'jrTabGoods' : 'jrTabServices')?.click();
    goods.setAttribute('aria-expanded', String(open));
    jrEl('jrServicesPane').classList.remove('is-mobile-expanded');
    jrEl('jrMobileAddService')?.setAttribute('aria-expanded', 'false');
  };
  const comment = jrEl('jrMobileComment'), field = jrEl('jrCommentEdit');
  if (comment && field) comment.onclick = () => {
    field.closest('label').classList.remove('is-empty');
    comment.hidden = true;
    field.focus();
  };
  const pay = jrEl('jrMobilePay'), sheet = jrEl('jrMobilePaySheet');
  if (!pay || !sheet) return;
  pay.onclick = () => {
    if (journal.busy) return;
    if (r.paidFull) return jrPayFromCard(r.id);
    sheet.showModal();
    const mobile = window.matchMedia('(max-width:700px)');
    const closeOnDesktop = () => { if (!mobile.matches && sheet.open) sheet.close(); };
    mobile.addEventListener('change', closeOnDesktop);
    sheet.addEventListener('close', () => mobile.removeEventListener('change', closeOnDesktop), { once: true });
  };
  jrEl('jrMobilePaySheetClose').onclick = () => sheet.close();
  sheet.addEventListener('cancel', event => {
    event.preventDefault();
    event.stopPropagation();
    sheet.close();
  });
  sheet.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    sheet.close();
  });
  sheet.addEventListener('click', event => { if (event.target === sheet) sheet.close(); });
  sheet.querySelectorAll('[data-mobile-pay]').forEach(button => {
    button.onclick = () => {
      sheet.close();
      if (typeof jrStockHasDirtyGoods === 'function' && jrStockHasDirtyGoods() && !journal.session?.edit) {
        jrMessage('Сначала сохраните изменения товаров.');
        return;
      }
      jrPayFromCard(r.id, button.dataset.mobilePay);
    };
  });
}

// These client modules are not available in the journal yet. They still use
// the same page transition so every tile has predictable navigation and makes
// the limitation explicit instead of looking broken or silently doing nothing.
function jrOpenUnavailable(title) {
  const state = jrSectionOpen(title, 'jr-dialog-unavailable');
  if (!state) return;
  state.page.innerHTML = `<div class="jr-section-empty"><p class="jr-hint">Раздел «${jrEscape(title)}» пока недоступен в журнале записи.</p><button type="button" class="btn btn-sec" data-jr-section-back>К записи</button></div>`;
  state.page.querySelector('[data-jr-section-back]')?.addEventListener('click', () => jrSectionClose());
}

async function jrOpen(id) {
  const request = ++journal.modalRequest;
  journal.slotRequest++; journal.draft = null; journal.session = null; journal.payment = null;
  jrShowModal('Карточка записи', true);
  try {
    const r = await jrApi('records/' + id);
    if (request !== journal.modalRequest) return;
    jrRenderRecord(r);
    if (jrSyncing(r)) jrWatchRecord(r.id);

  } catch (e) { if (request === journal.modalRequest) jrMessage(e.message); }
}
function jrRenderRecord(r) {
    const canEdit = jrCanEdit(r);
    const historyFocused = document.activeElement?.id === 'jrHistoryClose';
    jrEl('jrModalBody').innerHTML = jrAppointmentCard(r);
    jrEl('jrModal').classList?.add('jr-dialog-card');
    jrSetCardStatus(r.deleted ? null : r.attendance);
    if (jrEl('jrModal')?.dataset) { if (r.paidFull) jrEl('jrModal').dataset.paidFull = '1'; else delete jrEl('jrModal').dataset.paidFull; }
    jrBindCopyPhone();
    jrEl('jrModalBody').querySelectorAll('[data-jr-remove-comment]').forEach(button => {
      button.onclick = () => {
        if (journal.session?.edit || (typeof jrStockHasDirtyGoods === 'function' && jrStockHasDirtyGoods())) {
          return jrMessage('Сначала сохраните изменения записи.');
        }
        if (confirm('Удалить свой комментарий к записи?')) {
          jrSave({ sessionId: journal.session.sessionId, recordId: r.id, edit: { removeComment: button.dataset.jrRemoveComment } });
        }
      };
    });
    if (!jrCanEditJournal() || r.capabilities?.canEdit === false) {
      jrBindHistory(r.id, null, historyFocused);
      if (jrCanMove(r) && jrMovableStatus(r)) jrEl('jrMove').onclick = () => {
        if (journal.session?.edit && !confirm('Несохранённые изменения будут потеряны. Продолжить перенос?')) return;
        jrForm(r);
      };
      if (jrCanViewPrescription(r) && jrEl('jrPrescriptionsOpen')) jrEl('jrPrescriptionsOpen').onclick = () => jrOpenPrescriptions(r);
      if (jrEl('jrCommentsOpen')) jrEl('jrCommentsOpen').onclick = () => jrOpenCardComments(r);
      if (jrSpecialistCanEditLines(r) || jrSpecialistComments(r)) {
        journal.session = jrNewSession({ recordId: r.id, servicesVersion: r.servicesVersion, specialistLines: true });
        jrEl('jrSaveChanges').onclick = () => jrSave(jrSessionBody());
        if (jrSpecialistCanEditLines(r)) jrBindServiceLines(r, () => { jrEl('jrSaveChanges').disabled = false; });
        const field = jrEl('jrCommentEdit');
        if (field && jrAppointmentAllows('addRecordComment', r)) field.oninput = () => {
          journal.session.edit ||= {};
          if (!field.value.trim()) return jrClearCommentDraft();
          journal.session.edit.appendComment = field.value;
          jrEl('jrSaveChanges').disabled = false;
        };
      }
      return;
    }
    jrBindMobileRecord(r);
    if (!r.deleted && r.attendance !== -1) {
      const certificateForm = jrEl('jrServiceCertificate');
      if (certificateForm) certificateForm.onsubmit = event => {
        event.preventDefault();
        void jrServiceCertificatePayment(r.id);
      };
      jrEl('jrPaymentOpen').onclick = () => jrPayFromCard(r.id);
      // Quick payment preselects the method in the payment form.
      jrEl('jrModalBody').querySelectorAll('.jr-quick-pay.is-quick').forEach(b => { b.onclick = () => jrPayFromCard(r.id, b.dataset.quickPay); });
    }
    const extraBox = jrEl('jrExtraBox'), extraToggle = jrEl('jrExtraToggle');
    const toggleExtra = () => {
      extraBox.hidden = !extraBox.hidden;
      extraToggle.setAttribute?.('aria-expanded', String(!extraBox.hidden));
      extraToggle.classList?.toggle('is-current', !extraBox.hidden);
      jrEl('jrMobileEditDetails')?.setAttribute('aria-expanded', String(!extraBox.hidden));
    };
    if (extraBox && extraToggle) extraToggle.onclick = toggleExtra;
    if (extraBox && jrEl('jrMobileEditDetails')) jrEl('jrMobileEditDetails').onclick = toggleExtra;
    if (r.sync?.status === 'failed' && jrCanDispatchSchedule() && jrCanMove(r)) {
      if (r.sync.errorCode !== 'uncertain') jrEl('jrSyncRetry').onclick = () => jrSyncAction(r.sync.outboxId, 'retry');
      if (r.sync.errorCode !== 'uncertain') jrEl('jrSyncDismiss').onclick = () => jrSyncAction(r.sync.outboxId, 'dismiss');
    }
    if (jrCanChange(r)) jrBindRecordEdit(r);
    const closeExtra = jrBindExtraPanel(r, { canEdit: jrCanChange(r), commentId: 'jrCommentEdit', onEdit: jrCardEdit });
    if (canEdit) {
      if (jrCanMove(r)) jrEl('jrMove').onclick = () => jrForm(r, { carry: journal.session?.edit ? { edit: journal.session.edit, servicesVersion: journal.session.servicesVersion } : null });

      jrEl('jrCancel').onclick = () => jrConfirmAction(r, 'cancel');
    }
    if ((jrCanReshape(r) || jrCanDeleteUnsent(r)) && jrEl('jrDelete')) jrEl('jrDelete').onclick = () => jrDeleteRecord(r);
    if (!r.deleted && jrEl('jrRebook')) jrEl('jrRebook').onclick = () => jrRebook(r);
    jrBindClientPanel(r);
    jrBindHistory(r.id, closeExtra, historyFocused);
    // Lazy, once per opened card; errors stay inside the panel.
    const goods = jrCanUseStock();
    const consumables = goods || (jrRole() === 'admin_cashier' && jrCanEditJournal());
    if (consumables && typeof jrStockBind === 'function') jrStockBind(r, goods);
    for (const [id, allowed] of [['jrTabGoods', goods], ['jrConsumablesOpen', consumables]]) {
      const el = jrEl(id);
      if (el && !allowed) { el.disabled = true; el.hidden = true; }
    }
    jrLoadClientSummary(r);
}
function jrBindCopyPhone() {
    const copy = jrEl('jrCopyPhone');
    if (copy) copy.onclick = () => {
      const clip = typeof navigator !== 'undefined' && navigator.clipboard;
      (clip ? clip.writeText(copy.dataset?.phone || '') : Promise.reject(new Error('no clipboard')))
        .then(() => notify('Телефон скопирован.'))
        .catch(() => notify('Не удалось скопировать — выделите номер вручную.', 'err'));
    };
}
function jrBindClientPanel(r) {
    if (jrEl('jrCommentsOpen')) jrEl('jrCommentsOpen').onclick = () => jrOpenCardComments(r);
    if (jrEl('jrVisitsOpen')) jrEl('jrVisitsOpen').onclick = () => jrOpenVisits(r);
    if (jrEl('jrLoyaltyOpen')) jrEl('jrLoyaltyOpen').onclick = () => jrOpenLoyalty(r);
    if (jrEl('jrPrescriptionsOpen')) jrEl('jrPrescriptionsOpen').onclick = () => jrOpenPrescriptions(r);
    for (const [id, title] of [['jrMedicalCardOpen', 'Медкарта'], ['jrClientAccountsOpen', 'Счета клиента']]) {
      if (jrEl(id)) jrEl(id).onclick = () => jrOpenUnavailable(title);
    }
    if (jrEl('jrClientLink')) jrEl('jrClientLink').onclick = () => jrOpenClientCard(r);
    if (jrEl('jrClientIcon')) jrEl('jrClientIcon').onclick = () => jrOpenClientCard(r);
    // «Клиент / Чат»: the chat pane loads our conversation with this client.
    if (jrCanViewPhones(r) && jrEl('jrTabChat')) {
      jrEl('jrTabChat').onclick = () => jrChatShowTab(r, 'chat');
      jrEl('jrTabClient').onclick = () => jrChatShowTab(r, 'client');
    }
}
// The card is tinted by the visit status (like the block in the grid) and
// follows a status click at once, before saving.
function jrSetCardStatus(attendance) {
  const modal = jrEl('jrModal');
  if (!modal?.dataset) return;
  if (attendance === null || attendance === undefined) delete modal.dataset.status;
  else modal.dataset.status = String(attendance);
}
function jrStopRecordWatch() {
  clearTimeout(journal.cardTimer);
  journal.cardTimer = null;
  journal.cardWatch = null;
}
function jrWatchRecord(id) {
  jrStopRecordWatch();
  const watch = { id, request: journal.modalRequest };
  journal.cardWatch = watch;
  const current = () => journal.cardWatch === watch && journal.modalRequest === watch.request && jrEl('jrModal').open;
  const schedule = () => { journal.cardTimer = setTimeout(refresh, 2000); };
  const refresh = async () => {
    journal.cardTimer = null;
    if (!current()) return;
    if (document.hidden || journal.busy) { schedule(); return; }
    try {
      const record = await jrApi('records/' + id);
      if (!current()) return;
      jrRenderRecord(record);
      if (!jrSyncing(record)) { jrStopRecordWatch(); return; }
    } catch (error) {
      // A transient read failure must not permanently freeze the open card.
      if (!current()) return;
      if (error.status === 403) {
        jrStopRecordWatch();
        jrEl('jrModalBody').innerHTML = '';
        jrMessage(error.message);
        return;
      }
    }
    schedule();
  };
  schedule();
}
async function jrSyncAction(outboxId, action) {
  if (!jrCanDispatchSchedule() || !jrCanMove()) return false;
  let ok = false;
  await jrWithBusy(action === 'retry' ? 'Отправляем повторно…' : 'Убираем…', async () => {
    try { await jrApi(`sessions/${encodeURIComponent(outboxId)}/${action}`, {}); ok = true; }
    catch (e) { jrMessage(e.message); }
  });
  if (!ok) return false;
  jrMessage(''); jrClose(true); loadJournal({ silent: true });
  return true;
}
function jrConfirmAction(r, action) {
  if (!jrCanEditJournal()) return false;
  jrShowModal(action === 'cancel' ? 'Отменить запись' : 'Подтвердить запись');
  journal.draft = { action, recordId: r.id };
  journal.session = jrNewSession({ recordId: r.id });
  journal.payment = null;
  jrEl('jrModalBody').innerHTML = `<p>${jrEscape(r.clientName)} · ${jrEscape(r.date)} ${jrEscape(r.time)}</p><p>${action === 'cancel' ? 'Отменить визит? Будет установлен статус «Не пришёл», длительность сократится до 5 минут.' : 'Подтвердить запись?'}</p><div class="jr-actions"><button class="btn btn-pri" id="jrApply">${action === 'cancel' ? 'Да, отменить запись' : 'Подтвердить запись'}</button><button class="btn btn-sec" id="jrBack">Назад</button></div>`;
  jrEl('jrApply').onclick = () => jrSave({ sessionId: journal.session.sessionId, recordId: r.id, status: action });
  jrEl('jrBack').onclick = () => jrOpen(r.id);
}
// «Оплата визита» from the card (11.11.2026): an unsaved status/services edit
// (typically «Пришёл») is saved as its own package first, then the payment form
// opens. Before, the button was disabled after any change and the cashier had
// to save, reopen the card and only then pay.
async function jrPayFromCard(recordId, preferred = 'all') {
  if (!jrCanEditJournal()) return false;
  if (journal.busy) return;
  if (journal.session?.edit && !journal.payment) {
    const saved = await jrSave(jrSessionBody());
    if (!saved) return false;
  }
  return preferred === 'all' ? jrOpenPayment(recordId) : jrOpenPayment(recordId, preferred);
}
function jrBindRecordEdit(record) {
  if (!jrCanEditJournal()) return false;
  journal.session = jrNewSession({ recordId: record.id, servicesVersion: record.servicesVersion });
  const changed = () => {
    jrEl('jrSaveChanges').disabled = false;
    // Other workflows open a new session; save this draft before entering them.
    // Cancel would contradict the draft; payment stays open — it saves the draft
    // first (the server keeps edits and payments in separate packages).
    if (jrEl('jrCancel')) jrEl('jrCancel').disabled = true;
  };
  const validDuration = n => Number.isInteger(n) && n >= 5 && n <= 720 && n % 5 === 0;
  let automatic = false;
  const showDuration = minutes => {
    jrEl('jrDurationEdit').value = String(minutes);
    const range = jrTimeRange({ ...record, duration: minutes });
    jrEl('jrModalBody').querySelectorAll('[data-visit-time]').forEach(el => { el.textContent = range; });
  };
  const updateDuration = lines => {
    if (!jrCanReshape(record)) return;
    automatic = true;
    const edit = journal.session.edit;
    let minutes = 0;
    for (const line of lines) {
      const service = journal.data?.services?.find(s => jrRecordServiceKey(s) === Number(line.serviceId));
      const staff = service?.staffDetails?.find(s => s.id === record.staffId);
      const saved = record.services.find(s => Number(s.id) === Number(line.serviceId));
      const unit = staff?.duration || service?.duration ||
        (saved && jrServiceDuration(record, saved) / (saved.quantity || 1));
      if (!(unit > 0)) { minutes = 0; break; }
      minutes += unit * Number(line.quantity);
    }
    delete edit.seanceLength;
    if (edit.attendance !== 1 && lines.length) {
      if (!validDuration(minutes)) notify('Не удалось рассчитать длительность. Проверьте время визита вручную.');
      else if (minutes !== Number(record.duration)) edit.seanceLength = minutes;
    }
    showDuration(edit.seanceLength ?? record.duration);
  };
  jrEl('jrModalBody').querySelectorAll('[data-attendance]').forEach(button => {
    button.onclick = () => {
      journal.session.edit ||= {};
      journal.session.edit.attendance = Number(button.dataset.attendance);
      jrEl('jrModalBody').querySelectorAll('.jr-state-pill').forEach(el => {
        el.classList.remove('is-current'); el.removeAttribute('aria-current');
      });
      button.classList.add('is-current'); button.setAttribute('aria-current', 'true');
      if (automatic) updateDuration(journal.session.edit.lines);
      jrSetCardStatus(journal.session.edit.attendance);
      changed();
    };
  });
  jrEl('jrSaveChanges').onclick = () => jrSave(jrSessionBody());
  // Parity fields (12.11.2026): each goes into the same session edit.
  const duration = jrEl('jrDurationEdit');
  if (duration && !duration.disabled) duration.onchange = () => {
    const n = Number(duration.value);
    if (!validDuration(n)) { jrMessage('Длительность — от 5 до 720 минут, кратно 5.'); return; }
    jrMessage('');
    automatic = false;
    showDuration(n);
    jrCardEdit('seanceLength', n);
  };
  const pause = jrEl('jrBreakEdit');
  if (pause) pause.onchange = () => jrCardEdit('technicalBreak', Number(pause.value) * 60);
  const noNotify = jrEl('jrNoNotify');
  if (noNotify) noNotify.onchange = () => jrCardEdit('notifyClient', !noNotify.checked);
  const body = jrEl('jrModalBody');
  const pickClient = client => {
    const name = String(client?.name || '').trim();
    let digits = String(client?.phone || '').replace(/\D/g, '');
    if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
    if (digits.length < 11 || digits.length > 15) { notify('У клиента нет корректного телефона (11–15 цифр) — выберите другого.', 'err'); return; }
    if (!name || name.length > 120) { notify('У клиента нет имени или оно длиннее 120 символов — выберите другого.', 'err'); return; }
    jrMessage('');
    jrCardEdit('client', { name, phone: digits });
    jrEl('jrChangeClientBox').hidden = true;
    jrEl('jrClientName').textContent = `${name} — заменит клиента после сохранения`;
  };
  const changeClient = jrEl('jrChangeClient');
  if (changeClient) changeClient.onclick = () => {
    jrEl('jrChangeClientBox').hidden = false;
    jrEl('jrClientSearch').oninput = () => jrLoadClients(jrEl('jrClientSearch').value.trim(), pickClient);
    jrLoadClients('', pickClient);
  };
  jrBindServiceLines(record, changed, updateDuration);
}
function jrBindServiceLines(record, changed, updateDuration) {
  // Services editor: the lines box turns into editors of quantity and cost;
  // the picker below adds services (an existing one gets +1 to its quantity).
  const choices = (journal.data?.services || []).filter(s => jrRecordServiceKey(s) !== 0 && (s.staffIds || []).includes(record.staffId));
  let lines = null;
  const mark = compositionChanged => {
    journal.session.edit ||= {};
    journal.session.edit.lines = lines.map(({ title, ...line }) => line);
    if (compositionChanged) updateDuration?.(lines);
    changed();
  };
  const renderLines = () => {
    const box = jrEl('jrLinesBox');
    box.innerHTML = lines.map((l, i) => {
      const calc = jrLineCalculation(l);
      return `<section class="jr-line-editor"><div class="jr-line-heading"><strong>${jrEscape(l.title)}</strong><button type="button" data-remove="${i}"${jrAppointmentAllows('editComposition', record) ? '' : ' disabled'} aria-label="Удалить услугу">×</button></div><div class="jr-line-fields">${[['quantity','Кол-во'],['unitPrice','Цена, ₽'],['discount','Скидка, %'],['total','Итого, ₽']].map(([key,label]) => `<label>${label}<input type="number" min="${key === 'quantity' ? 1 : 0}" step="${key === 'quantity' ? 1 : '0.01'}" data-edit-line="${i}" data-field="${key}"${jrLineEditable(key, record) ? '' : ' disabled'} value="${jrEscape(key === 'total' ? calc?.total ?? l.total : key === 'discount' && l.mode === 'total' ? calc?.discount ?? 0 : l[key])}"></label>`).join('')}</div></section>`;
    }).join('') + '<p class="jr-hint">Добавить услугу — в блоке «Услуги» ниже.</p>';
    // «К оплате» follows the draft (until saved it is the draft total).
    const totals = lines.map(jrLineCalculation);
    const due = totals.every(Boolean) ? jrRub(totals.reduce((sum, t) => sum + Math.round(t.total * 100), 0) / 100) : 'Проверьте стоимость';
    for (const id of ['jrPayDue', 'jrMobilePayDue', 'jrMobileSheetDue']) if (jrEl(id)) jrEl(id).textContent = due;
    if (jrEl('jrMobileServiceCount')) jrEl('jrMobileServiceCount').textContent = lines.length;
    box.querySelectorAll('[data-edit-line]').forEach(input => { input.onchange = () => {
      const l = lines[Number(input.dataset.editLine)], key = input.dataset.field;
      const discount = jrLineCalculation(l)?.discount ?? 0;
      l[key] = input.value;
      l.mode = key === 'total' ? 'total' : 'discount';
      if (key !== 'discount') l.discount = discount;
      mark(key === 'quantity'); renderLines();
    }; });
    box.querySelectorAll('[data-remove]').forEach(b => { b.onclick = () => { lines.splice(Number(b.dataset.remove), 1); mark(true); renderLines(); }; });
  };
  const startEdit = () => {
    if (!lines) lines = record.services.map(s => ({ serviceId: s.id, title: s.title, quantity: s.quantity || 1,
      unitPrice: s.unitPrice ?? s.cost, total: s.cost, mode: 'total', discount: 0 }));
    renderLines();
  };
  const addService = id => {
    const s = choices.find(x => jrRecordServiceKey(x) === Number(id));
    if (!s) return;
    if (!lines) startEdit();
    const same = lines.find(l => l.serviceId === jrRecordServiceKey(s));
    if (same) {
      const discount = jrLineCalculation(same)?.discount ?? 0;
      same.quantity = Number(same.quantity) + 1; same.mode = 'discount'; same.discount = discount;
    } else {
      const price = s.staffDetails?.find(x => x.id === record.staffId)?.priceMin ?? s.priceMin ?? 0;
      lines.push({ serviceId: jrRecordServiceKey(s), title: s.title, quantity: 1, unitPrice: price, total: price, discount: 0, mode: 'discount' });
    }
    mark(true); renderLines();
    notify(`Добавлено: ${s.title}. Сохраните запись.`);
  };
  if (jrEl('jrEditServices')) jrEl('jrEditServices').onclick = startEdit;
  jrEl('jrModalBody').querySelectorAll('[data-service-line]').forEach(line => { line.onclick = startEdit; });
  const renderPicker = () => {
    const quick = jrEl('jrCardQuick'), all = jrEl('jrCardAll');
    if (!quick || !all) return;
    const query = String(jrEl('jrCardServiceSearch')?.value || '').trim().toLowerCase();
    const last = new Set();
    const summary = journal.clientSummary?.request === journal.modalRequest ? journal.clientSummary : null;
    for (const v of summary?.lastVisits || []) for (const t of v.services || []) last.add(String(t).toLowerCase());
    const tile = s => `<button type="button" class="jr-service-choice" data-add-service="${jrRecordServiceKey(s)}"><span>${jrEscape(s.title)}</span><small>${jrEscape(jrCardServiceMeta(s, record.staffId))}</small>${last.has(String(s.title).toLowerCase()) ? '<em class="jr-last-tag">Последний визит</em>' : ''}</button>`;
    const popular = query ? choices.filter(s => s.title.toLowerCase().includes(query))
      : [...choices.filter(s => last.has(String(s.title).toLowerCase())), ...choices.filter(s => !last.has(String(s.title).toLowerCase()))].slice(0, 3);
    if (jrEl('jrCardQuickTitle')) jrEl('jrCardQuickTitle').hidden = !!query;
    quick.innerHTML = popular.slice(0, query ? 12 : 3).map(tile).join('') || '<p class="jr-hint">Услуги не найдены</p>';
    const expanded = new Set(Array.from(all.querySelectorAll('details[open]')).map(node => node.dataset.categoryId));
    all.innerHTML = journal.data ? jrServiceCategoryTree(choices, tile, query, expanded) : '';
    jrEl('jrModalBody').querySelectorAll('[data-add-service]').forEach(b => { b.onclick = () => addService(b.dataset.addService); });
  };
  if (jrEl('jrCardServiceSearch')) jrEl('jrCardServiceSearch').oninput = renderPicker;
  journal.cardPicker = { request: journal.modalRequest, render: renderPicker };
  renderPicker();
}

// ---- History of changes (spec 4.2) and client panel (4.4) ----
function jrHistoryPanel() {
  return `<section id="jrHistoryPanel" class="jr-extra-panel jr-history-panel" aria-labelledby="jrHistoryTitle" hidden>
    <header class="jr-extra-header"><h3 id="jrHistoryTitle">История изменений</h3><button type="button" class="btn btn-sec" id="jrHistoryClose">Закрыть</button></header>
    <div id="jrHistory" aria-live="polite"></div></section>`;
}
function jrHistoryTime(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '—';
  const timeZone = 'Europe/Moscow';
  const day = date.toLocaleDateString('ru', { timeZone, weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })
    .replace(/\s*г\.$/u, '').replace(/^./u, letter => letter.toLocaleUpperCase('ru'));
  const time = date.toLocaleTimeString('ru', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `<time datetime="${date.toISOString()}">${jrEscape(`${day}, ${time}`)}</time>`;
}
const jrHistoryValue = (value, field) => {
  if (value === null || value === undefined || value === '') return '—';
  const staff = field === 'staff' && /^#([1-9]\d*)$/.exec(value);
  if (staff) return journal.data?.staff?.find(item => String(item.id) === staff[1])?.name || value;
  return String(value);
};
const JR_HISTORY_FIELD_ICONS = new Map([
  ['datetime', 'calendar'], ['staff', 'user'], ['client', 'user'], ['attendance', 'user'], ['services', 'list'],
  ['duration', 'clock'], ['seance_length', 'clock'], ['technical_break', 'clock'], ['technical_break_duration', 'clock'],
  ['comment', 'chat'], ['payment', 'card'], ['bonus_payment', 'wallet'],
]);
function jrHistoryHtml(events) {
  if (!events?.length) return '<p class="jr-hint">Изменений не зафиксировано. История изменений ведётся с 04.11.2026.</p>';
  return `<ol class="jr-history">${events.map(event => {
    const creation = event.action === 'create' || !event.action && /^(?:Запись создана(?:\s|$)|создание(?:[,\s]|$))/iu.test(event.title || '');
    const icon = creation ? 'check' : event.source === 'finance' ? 'receipt' : 'pencil';
    const changes = (event.changes || []).map(change => {
      const { field, label, from, to } = change;
      const after = jrEscape(jrHistoryValue(to, field));
      const values = creation && from == null ? after : `${jrEscape(jrHistoryValue(from, field))} → ${after}`;
      return `<li>${jrIcon(JR_HISTORY_FIELD_ICONS.get(field) || 'file')}<span>${jrEscape(label || field || 'Поле')}: ${values}</span></li>`;
    }).join('');
    const error = event.error ? `<p class="jr-sync-failed-note">${jrEscape(event.error)}${event.errorCode ? ' (' + jrEscape(event.errorCode) + ')' : ''}</p>` : '';
    return `<li><div class="jr-history-head">${jrIcon(icon)}<div><strong>${jrEscape(event.author || 'Автор не указан')}</strong> <span>— ${jrEscape(event.title || 'Изменение')} —</span> ${jrHistoryTime(event.at)}</div></div>${changes ? `<ul class="jr-history-changes">${changes}</ul>` : ''}${error}</li>`;
  }).join('')}</ol>`;
}
function jrHistoryState(id) {
  const state = journal.history;
  return state && state.request === journal.modalRequest && String(state.id) === String(id) ? state : null;
}
function jrBindHistory(id, closeExtra, restoreFocus) {
  const button = jrEl('jrHistoryOpen'), panel = jrEl('jrHistoryPanel'), close = jrEl('jrHistoryClose');
  if (!button || !panel || !close) return;
  button.onclick = () => {
    if (jrHistoryState(id)?.open) return jrCloseHistory(id);
    closeExtra?.();
    return jrOpenHistory(id);
  };
  close.onclick = () => jrCloseHistory(id);
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || panel.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    jrCloseHistory(id);
  });
  const state = jrHistoryState(id);
  if (!state) journal.history = null;
  jrShowHistory(!!state?.open);
  if (state?.open) {
    // Outbox polling can replace the card while history is open.
    void jrLoadHistory(state);
    if (restoreFocus) close.focus?.({ preventScroll: true });
  }
}
function jrShowHistory(open) {
  const panel = jrEl('jrHistoryPanel'), main = jrEl('jrExtraMain');
  if (!panel) return;
  panel.hidden = !open;
  if (main) main.hidden = open;
  jrEl('jrHistoryOpen')?.setAttribute?.('aria-expanded', String(open));
}
function jrOpenHistory(id) {
  const state = jrHistoryState(id) || { id, request: journal.modalRequest };
  const column = jrEl('jrHistoryPanel').parentElement;
  state.mainScroll = column?.scrollTop || 0;
  state.bodyScroll = jrEl('jrModalBody').scrollTop;
  journal.history = state;
  state.open = true;
  jrShowHistory(true);
  if (column) column.scrollTop = 0;
  jrEl('jrHistoryClose').focus?.();
  return jrLoadHistory(state);
}
function jrCloseHistory(id, restoreFocus = true) {
  const state = jrHistoryState(id);
  if (!state?.open) return;
  state.open = false;
  jrShowHistory(false);
  const column = jrEl('jrHistoryPanel')?.parentElement;
  if (restoreFocus) {
    const button = jrEl('jrHistoryOpen');
    const target = button?.getClientRects?.().length === 0 ? jrEl('jrMobileRecordTools') : button;
    target?.focus?.({ preventScroll: true });
  }
  if (column) column.scrollTop = state.mainScroll;
  jrEl('jrModalBody').scrollTop = state.bodyScroll;
}
function jrDrawHistory(state) {
  const box = jrEl('jrHistory');
  if (!box) return;
  box.setAttribute?.('aria-busy', String(state.loading));
  box.innerHTML = state.html || '<p class="jr-hint">Загрузка истории…</p>';
}
async function jrLoadHistory(state) {
  if (state.loading) {
    jrDrawHistory(state);
    return;
  }
  state.loading = true;
  jrDrawHistory(state);
  let html;
  try {
    const data = await jrApi(`records/${encodeURIComponent(state.id)}/history`);
    html = jrHistoryHtml(data.events);
  } catch (e) {
    html = `<p class="jr-hint">${jrEscape(e.message)}</p>`;
  }
  if (state.request !== journal.modalRequest || journal.history !== state) return;
  state.loading = false;
  state.html = html;
  jrDrawHistory(state);
}
const jrLongDate = iso => /^\d{4}-\d{2}-\d{2}/.test(String(iso || '')) ? new Date(String(iso).slice(0, 10) + 'T12:00:00+03:00').toLocaleDateString('ru', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' }).replace(/\s*г\.$/, '') : null;
function jrAge(iso, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  const today = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
  let age = Number(today.slice(0, 4)) - Number(m[1]);
  if (today.slice(5) < `${m[2]}-${m[3]}`) age--;
  if (age < 0 || age > 130) return null;
  const tail = age % 10, teen = age % 100 >= 11 && age % 100 <= 14;
  return `${age} ${teen ? 'лет' : tail === 1 ? 'год' : tail >= 2 && tail <= 4 ? 'года' : 'лет'}`;
}
// «Дополнительно» and «Статистика» of the client panel (local data, abonements live).
function jrClientSummaryHtml(s) {
  if (!s) return '<p class="jr-hint">Нет данных клиента.</p>';
  const v = value => jrEscape(value ?? '—');
  const add = label => `<button type="button" class="jr-add-stub jr-placeholder" disabled title="${jrEscape(label)} — скоро появится в журнале">${jrIcon('plus')}<span>${jrEscape(label)}</span></button>`;
  const birth = jrLongDate(s.birthday);
  const age = birth ? jrAge(s.birthday) : null;
  const extra = `<section class="jr-client-info"><h4>Дополнительно</h4>
    <div class="jr-info-row"><small>Примечание о клиенте</small>${s.note ? `<span class="jr-note">${jrEscape(s.note)}</span>` : add('Добавить примечание')}</div>
    <div class="jr-info-row"><small>Дата рождения</small><span>${birth ? jrEscape(birth + (age ? ', ' + age : '')) : '-'}</span></div>
    <div class="jr-info-row"><small>Дополнительный телефон</small><span>-</span></div>
    <div class="jr-info-row"><small>Номер договора</small>${s.contractNo ? `<span>${jrEscape(s.contractNo)}</span>` : add('Добавить «Номер договора»')}</div></section>`;
  const abonements = s.abonements === null || s.abonements === undefined ? '<p class="jr-hint">Абонементы: не удалось прочитать.</p>'
    : s.abonements.length ? `<ul class="jr-abonements">${s.abonements.map(a => `<li>${jrEscape(a.title)}${a.balance != null ? ' · осталось ' + jrEscape(a.balance) : ''}${a.expires ? ' · до ' + jrEscape(String(a.expires).slice(0, 10)) : ''}${a.frozen ? ' · заморожен' : ''}</li>`).join('')}</ul>`
    : '<p class="jr-hint">Абонементов нет.</p>';
  const last = (s.lastVisits || []).length ? `<h5>Последние визиты</h5><ul class="jr-last-visits">${s.lastVisits.map(x => `<li>${jrEscape(x.date)} · ${jrEscape(x.staffName)} · ${jrEscape((x.services || []).join(', '))} · ${jrEscape(jrStatus({ attendance: x.attendance }))}</li>`).join('')}</ul>` : '';
  const source = s.bonusesSource === 'ledger' ? 'по журналу LoyalPro' : s.bonusesSource === 'card' ? 'по карте лояльности' : '';
  const lastVisit = jrLongDate(s.lastVisitDate);
  return `${extra}<section class="jr-client-info"><h4>Статистика</h4><div class="jr-client-stats"><p>Последний визит<span>${lastVisit ? jrEscape(lastVisit) : '—'}</span></p><p>Всего визитов<span>${v(s.visits?.success)}</span></p><p>Неявок<span>${v(s.visits?.fail)}</span></p><p>Бонусы<span>${v(s.bonusBalance)}</span></p><p>Уровень<span>${v(s.loyaltyLevel)}</span></p><p>Потрачено<span>${s.totalSpent == null ? '—' : jrEscape(Number(s.totalSpent).toLocaleString('ru-RU') + ' ₽')}</span></p></div>${source ? `<small class="jr-hint">Бонусы ${source}</small>` : ''}<h5>Абонементы</h5>${abonements}${last}</section>`;
}
function jrBindSummaryProfile(record, summary, host) {
  if (!summary?.profile || !host || journal.draft?.action === 'create' || typeof cBindProfileEditor !== 'function') return;
  cBindProfileEditor(host, summary.profile, {
    name:jrAppointmentAllows('editClientName', record),
    phone:['owner','admin'].includes(jrRole()) && jrAppointmentAllows('editClientPhone', record),
  }, updates => {
    if (updates.name) record.clientName = updates.name;
    if (updates.phone) record.clientPhone = updates.phone;
    journal.clientSummary = null;
    const name = jrEl('jrClientName');
    if (name) name.textContent = record.clientName;
    const phone = jrEl('jrClientPane')?.querySelector('.jr-client-phone');
    if (phone) phone.outerHTML = jrPhoneHtml(record);
    jrBindCopyPhone();
    jrLoadClientSummary(record);
  });
}
async function jrLoadClientSummary(r) {
  if (!jrCanUseClientTools() || !jrCanViewPhones(r)) return;
  const box = jrEl('jrClientSummaryBox');
  if (!box) return;
  const phone = String(r?.clientPhone || '').replace(/\D/g, '');
  if (!phone) { box.innerHTML = '<p class="jr-hint">Телефон клиента неизвестен — данных нет.</p>'; return; }
  const request = journal.modalRequest;
  const cached = journal.clientSummary;
  if (cached && cached.phone === phone && cached.request === request) {
    if (cached.html) { box.innerHTML = cached.html; jrBindSummaryProfile(r, cached, box); }
    if (jrEl('jrMobileClientStats') && cached.mobileStats) jrEl('jrMobileClientStats').innerHTML = cached.mobileStats;
    return; // loaded already, or the request is in flight and will fill the current box
  }
  const pending = journal.clientSummary = { phone, request, html: null };
  box.innerHTML = '<p class="jr-hint">Загрузка данных клиента…</p>';
  try {
    const s = await jrApi('clients/summary?' + new URLSearchParams(r.ycClientId ? {ycClientId:r.ycClientId} : {phone}));
    if (request !== journal.modalRequest || journal.clientSummary !== pending) return;
    const html = jrClientSummaryHtml(s);
    const mobileStats = `<span>Всего визитов: ${jrEscape(s?.visits?.success ?? '—')}</span><span class="jr-card-no-shows">Неявок: ${jrEscape(s?.visits?.fail ?? '—')}</span>`;
    journal.clientSummary = { phone, request, html, mobileStats, profile:s.profile, clientId: s?.clientId ?? null, lastVisits: s?.lastVisits || [] };
    if (jrEl('jrMobileClientStats')) jrEl('jrMobileClientStats').innerHTML = mobileStats;
    const now = jrEl('jrClientSummaryBox');
    if (now) { now.innerHTML = html; jrBindSummaryProfile(r, journal.clientSummary, now); }
    if (journal.cardPicker?.request === request) journal.cardPicker.render();
  } catch (e) {
    if (request !== journal.modalRequest || journal.clientSummary !== pending) return;
    journal.clientSummary = null; // let the next render retry
    const now = jrEl('jrClientSummaryBox');
    if (now) now.innerHTML = `<p class="jr-hint">Не удалось загрузить данные клиента: ${jrEscape(e.message)}</p>`;
  }
}
// The client name opens the LoyalPro client card (clients.js openCD). The journal
// dialog is modal (top layer), so it is closed first; unsaved edits ask as on ✕.
async function jrOpenClientCard(r) {
  if (!jrCanOpenClientCard(r)) return false;
  const kind = jrUnsavedKind();
  if (kind) return jrAskClose(kind);
  const phone = String(r?.clientPhone || '').replace(/\D/g, '');
  if (!phone) return jrMessage('Телефон клиента неизвестен — карточку клиента найти нельзя.');
  const request = journal.modalRequest;
  let id = journal.clientSummary?.phone === phone ? journal.clientSummary.clientId : undefined;
  if (id === undefined) {
    try { id = (await jrApi('clients/summary?' + new URLSearchParams({ phone })))?.clientId ?? null; }
    catch (e) { if (request === journal.modalRequest) jrMessage(e.message); return; }
    if (request !== journal.modalRequest) return;
  }
  if (!id) return jrMessage('Клиента нет в базе LoyalPro.');
  if (typeof openCD !== 'function') return jrMessage('Карточка клиента недоступна.');
  jrClose(true);
  openCD(id);
}

async function jrOpenCardComments(record) {
  const section = jrSectionOpen('История комментариев', 'jr-comment-history');
  if (!section) return;
  const request = section.request;
  const active = () => journal.section === section && journal.sectionRequest === request;
  const page = section.page;
  try {
    const path = 'records/' + encodeURIComponent(record.id) + '/comments';
    const { entries, clientId: expectedClientId } = await jrApi(path);
    if (!active()) return;
    page.innerHTML = '<div class="jr-card-comments"></div><p role="status"></p>' +
      (jrAppointmentAllows('addHistoryComment', record) ? '<form><label>Новый комментарий<textarea required maxlength="10000" rows="4"></textarea></label><button class="btn btn-primary" type="submit">Добавить комментарий</button></form>' : '');
    const status = page.querySelector('[role=status]');
    const list = page.querySelector('.jr-card-comments');
    const render = items => {
      list.innerHTML = items.map(item => {
        const date = new Date(item.createdAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
        return `<article class="jr-comment-card">
          <header><strong>${jrEscape(item.author)}</strong><time datetime="${jrEscape(item.createdAt)}">${jrEscape(date)}</time></header>
          <p>${jrEscape(item.body)}</p>
          ${item.removeKey && jrAppointmentAllows('deleteOwnHistoryComment', record)
            ? `<button type="button" class="btn btn-sec" data-remove="${jrEscape(item.removeKey)}">Удалить свой комментарий</button>` : ''}
        </article>`;
      }).join('') || '<p>Комментариев пока нет.</p>';
    };
    list.onclick = async event => {
      const button = event.target.closest('[data-remove]');
      if (!button || button.disabled || !confirm('Удалить свой комментарий из истории?')) return;
      button.disabled = true;
      try {
        await jrApi(path + '/' + encodeURIComponent(button.dataset.remove) + '/remove', { expectedClientId });
        const fresh = await jrApi(path);
        if (active()) { render(fresh.entries); status.textContent = 'Комментарий удалён.'; }
      } catch (e) { if (active()) { status.textContent = e.message; button.disabled = false; } }
    };
    render(entries);
    const form = page.querySelector('form');
    if (!form) return;
    const field = form.querySelector('textarea'), button = form.querySelector('button');
    let key = crypto.randomUUID();
    field.oninput = () => { key = crypto.randomUUID(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (button.disabled || !field.value.trim()) return;
      button.disabled = true;
      field.readOnly = true;
      try {
        await jrApi(path, { body: field.value, requestId: key, expectedClientId });
        if (!active()) return;
        field.value = '';
        key = crypto.randomUUID();
        status.textContent = 'Комментарий добавлен.';
        const fresh = await jrApi(path);
        if (active()) render(fresh.entries);
      } catch (e) { if (active()) status.textContent = e.message; }
      finally { field.readOnly = false; button.disabled = false; }
    };
  } catch (e) { if (active()) page.textContent = e.message; }
}
