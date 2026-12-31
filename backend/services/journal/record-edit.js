'use strict';
const m = require('./model');
const { LOCAL_LABEL_ID, isLocalNotificationLabelId } = require('./notification-label');
const pricing = require('./pricing');
const { shiftDate } = require('./mirror');
const HEX = /^#[0-9a-f]{6}$/i;
const MAX_LABELS = 20;
const EDIT_META = new Set(['version', 'servicesVersion']);

// The lower-edge resize exception is deliberately narrow: metadata may ride
// with the form, but duration must be its only behavioural change. Whether it
// is actually shorter is checked against the record currently being edited.
function isDurationOnlyEdit(edit) {
  if (!edit || typeof edit !== 'object' || Array.isArray(edit) || edit.seanceLength === undefined) return false;
  const fields = Object.keys(edit).filter(k => !EDIT_META.has(k));
  return fields.length === 1 && fields[0] === 'seanceLength';
}
function isDurationOnlyShortening(record, edit) {
  const oldSeconds = Number(record?.seance_length);
  return isDurationOnlyEdit(edit) && Number.isInteger(edit.seanceLength)
    && oldSeconds > 0 && edit.seanceLength * 60 < oldSeconds;
}
// One card edit (12.11.2026: comment, duration, client, colour, labels,
// technical break and «не уведомлять» next to status and services).
function parse(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) m.fail('Некорректные изменения записи.');
  const out = {};
  // `version` (whole-record) is still accepted from older clients but no
  // longer decides anything: it made every edit after the user's own status
  // or payment package fail as «stale» (10.11.2026, outbox 16).
  if (input.version !== undefined && !/^[a-f0-9]{64}$/.test(input.version)) m.fail('Некорректная версия записи.');
  if (input.servicesVersion !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(input.servicesVersion)) m.fail('Некорректная версия записи.');
    out.servicesVersion = input.servicesVersion;
  }
  if (input.attendance !== undefined) {
    if (!Number.isInteger(input.attendance) || ![-1, 0, 1, 2].includes(input.attendance)) m.fail('Неизвестный статус записи.');
    out.attendance = input.attendance;
  }
  if (input.lines !== undefined) {
    try { out.lines = pricing.quote(input.lines, input.lines.map(l => Number(l.serviceId)), { allowLocal: true }).lines; }
    catch (_) { m.fail('Проверьте услуги, количество, цену и скидку.'); }
  }
  if (['comment', 'appendComment', 'removeComment'].filter(k => input[k] !== undefined).length > 1) m.fail('Выберите одно действие с комментарием.');
  if (input.appendComment !== undefined) {
    if (typeof input.appendComment !== 'string' || !input.appendComment.trim() || input.appendComment.length > 1000) m.fail('Проверьте комментарий.');
    out.appendComment = input.appendComment.trim();
  }
  if (input.removeComment !== undefined) {
    if (typeof input.removeComment !== 'string' || !/^[1-9]\d{0,18}$/.test(input.removeComment)) m.fail('Проверьте комментарий.');
    out.removeComment = input.removeComment;
  }
  if (input.comment !== undefined) {
    if (typeof input.comment !== 'string') m.fail('Некорректный комментарий.');
    const comment = input.comment.trim();
    if (comment.length > 1000) m.fail('Комментарий слишком длинный.');
    out.comment = comment;
  }
  if (input.seanceLength !== undefined) out.seanceLength = m.seanceMinutes(input.seanceLength);
  if (input.client !== undefined) {
    const c = input.client;
    if (!c || typeof c !== 'object' || Array.isArray(c)) m.fail('Некорректный клиент.');
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!name || name.length > 120) m.fail('Укажите имя клиента (до 120 символов).');
    let phone = (typeof c.phone === 'string' || typeof c.phone === 'number' ? String(c.phone) : '').replace(/[\s()+-]/g, '');
    if (!/^\d{11,15}$/.test(phone)) m.fail('Укажите телефон с кодом страны.');
    if (phone.length === 11 && phone[0] === '8') phone = '7' + phone.slice(1);
    out.client = { name, phone };
  }
  if (input.customColor !== undefined) {
    if (input.customColor === null || input.customColor === '') out.customColor = null;
    else if (typeof input.customColor === 'string' && HEX.test(input.customColor)) out.customColor = input.customColor.toLowerCase();
    else m.fail('Некорректный цвет записи.');
  }
  if (input.labelIds !== undefined) {
    if (!Array.isArray(input.labelIds) || input.labelIds.length > MAX_LABELS) m.fail('Некорректный список меток.');
    // Numbers or digit strings only (positiveId would take `true` as 1).
    out.labelIds = [...new Set(input.labelIds.map(v => {
      if (isLocalNotificationLabelId(v)) return LOCAL_LABEL_ID;
      if (typeof v !== 'number' && !(typeof v === 'string' && /^\d+$/.test(v))) m.fail('Некорректная метка.');
      return m.positiveId(v);
    }))];
  }
  if (input.technicalBreak !== undefined) out.technicalBreak = m.breakSeconds(input.technicalBreak);
  if (input.resourceInstanceIds !== undefined) out.resourceInstanceIds = m.parseResourceInstanceIds(input.resourceInstanceIds);
  if (input.notifyClient !== undefined) {
    if (typeof input.notifyClient !== 'boolean') m.fail('Некорректный флаг уведомления.');
    out.notifyClient = input.notifyClient;
  }
  if (!Object.keys(out).some(k => k !== 'servicesVersion')) m.fail('Нет изменений для сохранения.');
  return out;
}
async function appearance(edit, src) {
  const out = {};
  if (edit.customColor !== undefined) out.custom_color = edit.customColor ? edit.customColor.slice(1) : '';
  if (edit.labelIds !== undefined) {
    if (edit.labelIds.length) {
      const known = typeof src.labels === 'function' ? await src.labels() : null;
      if (!Array.isArray(known) || !known.length) m.fail('Справочник меток ещё не загружен. Повторите позже.', 503, 'cache_cold');
      const ids = new Set(m.normalizeLabels(known).map(l => l.id));
      if (edit.labelIds.some(id => !ids.has(id) && id !== LOCAL_LABEL_ID)) m.fail('Метка не найдена. Обновите журнал.', 409);
    }
    out.record_labels = edit.labelIds;
  }
  return out;
}
async function patch(salon, record, input, src, availability, paid = false, appointmentAccess) {
  const edit = parse(input);
  const shortening = isDurationOnlyShortening(record, edit);
  if (edit.lines && edit.servicesVersion && edit.servicesVersion !== m.servicesRevision(record)) m.fail('Услуги визита изменились. Откройте карточку заново.', 409, 'edit_conflict');
  if (record.deleted) m.fail('Запись удалена.', 409);
  // A strictly shorter duration-only edit is safe after payment: it cannot
  // move the start, change the bill or recreate payment data in YClients.
  if ((paid || record.paid_full || Number(record.paid_amount) > 0) && !shortening) m.fail('У визита есть оплаты. Сначала удалите оплаты визита.', 409);
  // Other duration/client changes of an arrived visit stay blocked.
  if ((edit.seanceLength !== undefined || edit.client) && (Number(record.attendance) === 1 || edit.attendance === 1) && !shortening) {
    m.fail('Длительность и клиента пришедшего визита изменить нельзя.', 409);
  }
  const out = {};
  if (edit.attendance !== undefined) out.attendance = edit.attendance;
  if (edit.comment !== undefined) out.comment = edit.comment;
  // YClients re-links the visit to the card found by this phone.
  if (edit.client) out.client = { phone: edit.client.phone, name: edit.client.name };
  // YClients stores the colour without «#» (ffeb3b); inside LoyalPro it is #rrggbb.
  Object.assign(out, await appearance(edit, src));
  if (edit.technicalBreak !== undefined) out.technical_break_duration = edit.technicalBreak;
  if (edit.resourceInstanceIds !== undefined) out.resource_instance_ids = edit.resourceInstanceIds;
  if (edit.seanceLength !== undefined) out.seance_length = edit.seanceLength * 60;
  let compositionChanged = false;
  if (edit.lines) {
    const existing = record.services || [];
    const all = await src.services();
    const includeLocal = src.kind === 'local';
    if (!includeLocal && edit.lines.some(line => line.serviceId < 0)) m.fail('Локальные услуги доступны только в журнале LoyalPro.', 409);
    const policy = require('../service-catalog-policy');
    const managed = await policy.load(salon.id);
    const addedIds = edit.lines.filter(l => !existing.some(s => Number(s.id) === l.serviceId)).map(l => l.serviceId);
    const added = await require('./service-assignments').requireAssigned(salon.id, addedIds, record.staff_id, { includeLocal });
    require('./line-permissions').checkEdit(edit.lines, existing, appointmentAccess, id => {
      const service = added.find(s => Number(s.recordServiceId ?? s.yclientsId) === id);
      return service?.staffDetails?.find(s => Number(s.id) === Number(record.staff_id))?.priceMin ?? service?.priceMin;
    });
    out.services = edit.lines.map(l => {
      const old = existing.find(s => Number(s.id) === l.serviceId);
      const isLocal = l.serviceId < 0;
      const service = isLocal ? added.find(s => s.recordServiceId === l.serviceId) : all.find(s => Number(s.id) === l.serviceId);
      if (!old && !isLocal) {
        policy.pair(managed, l.serviceId, record.staff_id);
        if (!service || service.deleted || service.archive || service.is_deleted || !service.staff?.some(s => Number(s.id || s) === Number(record.staff_id))) m.fail('Услуга недоступна у сотрудника.', 409);
      }
      // cost_to_pay/manual_cost describe the OLD price; carried over they would
      // contradict the new cost (YClients recalculates them from cost).
      const { cost_to_pay, manual_cost, ...kept } = old || {};
      return { ...kept, ...(!old ? { stockServiceId: l.serviceId } : {}),
        ...(isLocal ? { catalogServiceId: -l.serviceId } : {}), id: l.serviceId,
        title: String(old?.title || service?.title || ''), amount: l.quantity,
        cost_per_unit: l.unitPrice, first_cost: l.gross,
        discount: appointmentAccess?.editDiscount === false && old?.discount != null ? Number(old.discount) : l.discount,
        cost: l.total };
    });
    // Quantity/price changes cannot collide; only a different SET of services
    // (equipment) can.
    const ids = list => [...new Set(list.map(s => Number(s.id)))].sort((a, b) => a - b).join(',');
    compositionChanged = ids(out.services) !== ids(existing);
  }
  const lengthChanged = (edit.seanceLength !== undefined && edit.seanceLength * 60 !== Number(record.seance_length))
    || (edit.technicalBreak !== undefined && edit.technicalBreak !== m.nonNegSeconds(record.technical_break_duration));
  // A visit that has already started occupies its time regardless — free-time
  // search excludes the past and would refuse every after-visit correction.
  const at = m.moscowParts(record.datetime);
  const updated = { ...record, ...out };
  const assigned = m.recordResourceIds(updated);
  const reactivate = Number(record.attendance) === -1 && edit.attendance !== undefined && edit.attendance !== -1;
  const checkSlots = (compositionChanged || lengthChanged) && !shortening && !(at && at.ms <= Date.now());
  if (!checkSlots && assigned.length && (edit.resourceInstanceIds !== undefined || reactivate || (lengthChanged && !shortening))) {
    const groups = await src.resources();
    if (Number(updated.attendance) === -1) {
      const known = new Set(m.normalizeResources(groups).map(r => r.id));
      if (assigned.some(id => !known.has(id))) m.fail('Аппарат не найден. Обновите журнал.', 409);
    } else {
      if (!at) m.fail('Некорректное время записи.', 409);
      const [records, services] = await Promise.all([src.records(shiftDate(at.date, -1), shiftDate(at.date, 1)), src.services()]);
      m.checkAssignedResources(updated, m.withResourceGroups(records, services), groups);
    }
  }
  // Shrinking the existing interval cannot collide with another visit and must
  // remain possible after the old shift/date has fallen out of the cache.
  if (checkSlots) {
    if (!at) m.fail('Некорректное время записи.', 409);
    const draft = { staffId: Number(record.staff_id), date: at.date, time: at.time,
      ...(edit.seanceLength !== undefined ? { durationOverride: edit.seanceLength } : {}),
      ...(edit.technicalBreak !== undefined ? { technicalBreak: edit.technicalBreak } : {}) };
    const available = await availability(salon, draft, updated, src);
    if (!available.slots.includes(at.time)) {
      m.fail(compositionChanged ? 'Новый состав услуг недоступен в этом времени. Перенесите запись.' : 'Новая длительность не помещается: время занято.', 409, 'slot_taken');
    }
  }
  return out;
}
// Removal receipts reverse only matching method + transaction IDs. Unknown
// receipts stay blocked rather than being interpreted as an unpaid visit.
function hasActivePayments(rows) {
  const removed = new Set(rows.filter(r => r.action === 'remove').flatMap(r =>
    [...(r.external_ids || []), ...(r.target_transaction_id != null ? [r.target_transaction_id] : [])]
      .map(id => r.method + ':' + String(id))));
  return rows.some(r => r.action !== 'remove' &&
    (!Array.isArray(r.external_ids) || !r.external_ids.length ||
      r.external_ids.some(id => !removed.has(r.method + ':' + String(id)))));
}
module.exports = { parse, patch, appearance, hasActivePayments, isDurationOnlyEdit, isDurationOnlyShortening };
