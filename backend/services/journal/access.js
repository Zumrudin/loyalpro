'use strict';
// Route authorization and response privacy are separate: opening the calendar
// must never implicitly grant writes, client search, dispatch or payment APIs.
const EDITORS = new Set(['owner', 'admin', 'admin_cashier']);
const READERS = new Set([...EDITORS, 'specialist']);
const VIEW_PATHS = new Set(['/day', '/day-summary', '/week', '/month']);
const canEdit = role => EDITORS.has(role);
const canViewPhones = role => EDITORS.has(role);
function capabilities(role, appointment) {
  const phones = appointment ? READERS.has(role) && appointment.viewPhone === true : canViewPhones(role);
  return { canEdit: canEdit(role), canViewPhones: phones,
    canUseClientTools: EDITORS.has(role), canManageSchedule: ['owner','admin'].includes(role) };
}
const sessionFields = ['sessionId', 'recordId', 'edit'];
const editFields = ['lines', 'servicesVersion', 'appendComment'];
const lineFields = ['serviceId', 'quantity', 'unitPrice', 'discount', 'mode', 'total'];
const hasOnly = (value, fields) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => fields.includes(key));

function specialistLineEdit(body, appointment) {
  return !!(appointment?.editComposition || appointment?.editPrice || appointment?.editDiscount)
    && hasOnly(body, sessionFields) && body.recordId != null
    && (body.edit?.appendComment === undefined || appointment.addRecordComment === true)
    && hasOnly(body.edit, editFields) && typeof body.edit.servicesVersion === 'string'
    && /^[a-f0-9]{64}$/.test(body.edit.servicesVersion) && Array.isArray(body.edit.lines)
    && body.edit.lines.length > 0 && body.edit.lines.length <= 10
    && body.edit.lines.every(line => hasOnly(line, lineFields));
}

function allowed(role, method, path, appointment, body) {
  if (!READERS.has(role)) return false;
  const p = String(path || '').split('?')[0].replace(/\/$/, '').toLowerCase();
  if (p === '/clients/phone-match') return method === 'POST' && canEdit(role) && appointment?.viewPhone === true && appointment.editComposition === true;
  if (p === '/clients/search' || p === '/clients/previous') {
    return method === 'GET' && canEdit(role) && appointment?.viewPhone === true && appointment.editComposition === true;
  }
  if (canEdit(role)) return true;
  if (/^\/records\/-?[1-9]\d*\/comments(?:\/[1-9]\d*\/remove)?$/.test(p)) {
    return !!(appointment?.addHistoryComment || appointment?.deleteOwnHistoryComment);
  }
  if (method === 'POST' && (p === '/sessions' || p === '/sessions/validate') &&
      hasOnly(body, sessionFields) && body.recordId != null &&
      hasOnly(body.edit, ['appendComment', 'removeComment', 'servicesVersion'])) {
    return !!((body.edit.appendComment && appointment?.addRecordComment) ||
      (body.edit.removeComment && appointment?.deleteOwnRecordComment));
  }
  if (method === 'POST' && (p === '/sessions' || p === '/sessions/validate')) return specialistLineEdit(body, appointment);
  if (method !== 'GET') return false;
  return VIEW_PATHS.has(p) || /^\/records\/-?[1-9]\d*(?:\/history)?$/.test(p);
}
// Explicit phone fields never leave the server. Phone-like text can also be in
// comments, sync errors, labels or a fallback patient name: redact there too.
// Dates/times have structural keys and are kept intact; no phone fields allowed
// even under those objects. Do not mutate shared cached YClients/mirror DTOs.
const PHONE_KEY = /phone|telephone|(?:^|_)tel(?:$|_|Number)|mobile|^contactNumber$/i;
const PHONE_TEXT = /(?<!\d)\+?\d(?:[\s().-]*\d){9,14}(?!\d)/gu;
const DATE_KEY = /^(?:date|datetime|from|to|time|fetchedAt|updatedAt|createdAt|at|timestamp)$/;
function clean(value, key = '') {
  if (typeof value === 'string') {
    // Only a syntactically valid timestamp/date is exempted, not arbitrary text
    // put in an audit 'from' or 'to' field.
    if (DATE_KEY.test(key) && /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)) return value;
    if (key === 'baseVersion' && /^[a-f0-9]{64}$/.test(value)) return value;
    if (key === 'selectionToken' && require('../certificate-visit').TOKEN.test(value)) return value;
    return value.replace(PHONE_TEXT, '[телефон скрыт]');
  }
  if (Array.isArray(value)) return value.map(v => clean(v));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !PHONE_KEY.test(k)).map(([k,v]) => [k,clean(v,k)]));
}
function present(data, role, appointment) {
  const caps = capabilities(role, appointment);
  const result = caps.canViewPhones ? data : clean(data);
  if (!result || typeof result !== 'object' || Array.isArray(result) || result instanceof Date) return result;
  // A generated revision can contain a phone-length digit sequence.
  // Keep the record's optimistic lock intact when masking client text.
  if (!caps.canViewPhones && /^[a-f0-9]{64}$/.test(data.servicesVersion || '')) {
    result.servicesVersion = data.servicesVersion;
  }
  if (!caps.canViewPhones) {
    for (const [source, target] of [[data, result], [data.options, result.options]]) {
      for (const key of ['abonements', 'appliedAbonements', 'savedAbonements']) {
        if (!Array.isArray(source?.[key])) continue;
        source[key].forEach((item, index) => {
          if (/^[a-f0-9]{64}$/.test(item?.version || '')) target[key][index].version = item.version;
        });
      }
    }
  }
  return { ...result, capabilities: caps };
}
module.exports = { canEdit, canViewPhones, capabilities, allowed, present, redactPhones: clean };
