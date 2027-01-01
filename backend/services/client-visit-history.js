'use strict';

const { db } = require('../db');
const { buildEntry } = require('./visit-archive');
const { getJournalAccess } = require('./journal-access');
const { getAppointmentAccess } = require('./appointment-access');
const { getAbonementAccess } = require('./abonement-access');
const { getCertificateAccess } = require('./certificate-access');
const finance = require('./finance-access-policy');
const scope = require('./journal/scope');
const { redactPhones } = require('./journal/access');
const { applyOverlay } = require('./journal/overlay');
const { getReference } = require('./journal/reference-cache');
const { fail, moscowParts } = require('./journal/model');

const PAGE_SIZE = 20;
// IDs are positive for mirrored records, negative for local creates. The last
// explicit client replacement wins, even if it removes the client altogether.
const ROWS = `WITH archive AS (
  SELECT a.yclients_record_id AS id, a.entry FROM visit_archive a
  JOIN salons s ON s.id=a.salon_id AND s.yclients_company_id::text=a.company_id::text
  WHERE a.salon_id=$1 AND a.yclients_client_id=$3 AND a.published
), packages AS (
  SELECT COALESCE(o.yclients_record_id,-o.create_outbox_id,-o.id) AS key,
    o.id,o.yclients_record_id,o.create_outbox_id,o.status,o.overlay,
    COALESCE(o.overlay#>>'{client,localId}', (SELECT step#>>'{params,selectedClientId}'
      FROM jsonb_array_elements(o.steps) step WHERE step->>'kind'='create' LIMIT 1)) AS selected
  FROM journal_outbox o WHERE o.salon_id=$1 AND o.status IN ('queued','running','failed')
    AND o.overlay->>'kind' IN ('create','patch')
), active AS (
  SELECT key, jsonb_agg(to_jsonb(p) ORDER BY p.id) AS edits,
    (array_agg(overlay#>>'{patch,client,localId}' ORDER BY id DESC)
      FILTER (WHERE overlay->'patch' ? 'client'))[1] AS replacement,
    bool_or(COALESCE(overlay->'patch' ? 'client',false)) AS replaced,
    max(selected) FILTER (WHERE overlay->>'kind'='create') AS selected
  FROM packages p GROUP BY key
), ids AS (
  SELECT id FROM archive
  UNION SELECT yclients_record_id FROM records WHERE salon_id=$1 AND (client_id=$2 OR (client_id IS NULL AND yclients_client_id=$3))
  UNION SELECT key FROM active WHERE replacement=$2::int::text OR selected=$2::int::text
)
SELECT i.id, CASE WHEN NOT COALESCE(o.replaced,false) THEN a.entry END AS entry,
  r.raw_payload, r.visit_datetime, r.status, o.edits
FROM ids i LEFT JOIN archive a ON a.id=i.id
LEFT JOIN records r ON r.salon_id=$1 AND r.yclients_record_id=i.id
LEFT JOIN active o ON o.key=i.id
WHERE CASE WHEN o.replaced THEN o.replacement=$2::int::text
  WHEN i.id<0 THEN o.selected=$2::int::text
  WHEN r.client_id IS NOT NULL THEN r.client_id=$2
  WHEN r.yclients_client_id IS NOT NULL THEN r.yclients_client_id=$3
  ELSE a.id IS NOT NULL END`;

// Include only confirmed local changes on archived visits. External settlement
// is already captured by the archive, including separate equal-value payments.
const PAYMENTS = `SELECT COALESCE(f.yclients_record_id,-o.create_outbox_id,-o.id) AS record_id,
  'op-'||f.id AS id, f.occurred_at AS at, f.method, f.amount, f.kind,
  o.overlay->>'localVisit'='true' AS local
  FROM finance_operations f LEFT JOIN journal_outbox o ON o.salon_id=f.salon_id AND o.id=f.outbox_id
  WHERE f.salon_id=$1 AND f.status='confirmed' AND (f.client_id IS NULL OR f.client_id=$3)
    AND f.kind IN ('visit_payment','bonus_redemption','payment_reversal','bonus_accrual')
    AND COALESCE(f.yclients_record_id,-o.create_outbox_id,-o.id)=ANY($2::bigint[])
  UNION ALL SELECT u.record_id,'pass-'||u.event_id,u.visit_at,'pass',u.amount,'visit_payment',true
    FROM abonement_visit_uses u JOIN abonement_passes p ON p.salon_id=u.salon_id AND p.id=u.pass_id
    WHERE u.salon_id=$1 AND u.record_id=ANY($2::bigint[]) AND p.client_id=$3
  UNION ALL SELECT u.record_id,'cert-'||u.event_id,e.created_at,'certificate',e.amount,'visit_payment',true
    FROM gift_certificate_visit_uses u JOIN gift_certificate_events e
      ON e.salon_id=u.salon_id AND e.certificate_id=u.certificate_id AND e.id=u.event_id
    WHERE u.salon_id=$1 AND u.record_id=ANY($2::bigint[]) AND u.undo_event_id IS NULL AND u.client_id=$3
  ORDER BY at,id`;

async function permissions(user) {
  const journal = await getJournalAccess(user);
  const visibility = await scope.resolve(user.salonId, journal);
  if (user.role === 'owner') return { visibility, phones: true, money: true };
  const [appointment, passes, certificates, row] = await Promise.all([
    getAppointmentAccess(user), getAbonementAccess(user), getCertificateAccess(user),
    db.oneOrNone('SELECT policy FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2', [user.salonId,user.userId]),
  ]);
  const rights = finance.resolveAccess(user, row?.policy ? [{ ...row.policy, userId: user.userId }] : []);
  return { visibility, phones: journal.showPhones && appointment.viewPhone,
    money: passes.viewAbonements && certificates.viewCertificates && finance.can(rights,'view') && !finance.scoped(rights) };
}

function merge(row, staff) {
  const archived = row.entry;
  if (archived && !row.edits?.length && row.status !== 'deleted') return archived;
  const id = Number(row.id);
  const base = id > 0 ? [{ ...row.raw_payload, id, datetime: row.raw_payload?.datetime || row.visit_datetime,
    deleted: row.status === 'deleted' || row.raw_payload?.deleted }] : [];
  const record = applyOverlay(base,row.edits || [])[0];
  if (!record) return null;
  const specialist = staff.find(s => Number(s.id) === Number(record.staff_id));
  if (specialist && Number(record.staff?.id) !== Number(record.staff_id)) record.staff = specialist;
  const entry = buildEntry(record, [], false);
  const patches = (row.edits || []).map(o => o.overlay?.patch || {});
  const changed = key => patches.some(p => Object.hasOwn(p,key));
  if (patches.some(p => p.cancel) && record.attendance === -1 && !record.deleted) entry.status = 'Отменена';
  if (archived) {
    // Apply just the edited fields, not the entire (potentially stale) mirror.
    return { ...archived, source: 'LoyalPro',
      ...(changed('staff_id') && { staffId: entry.staffId, staff: entry.staff }),
      ...(changed('datetime') && { at: entry.at }),
      ...(changed('seance_length') && { duration: entry.duration }),
      ...(changed('comment') && { comment: entry.comment }),
      ...(changed('record_labels') && { labels: entry.labels }),
      ...((changed('attendance') || changed('cancel') || record.deleted) && { status: entry.status }),
      ...(changed('services') && { services: entry.services, total: entry.total, paidFull: null }),
    };
  }
  return { ...entry, source: 'LoyalPro' };
}

function withoutFinance(entry) {
  const lines = list => (list || []).map(({title,quantity}) => ({title,quantity}));
  return { recordId: entry.recordId, visitId: entry.visitId, source: entry.source,
    at: entry.at, duration: entry.duration, status: entry.status, staff: entry.staff,
    partial: entry.partial, comment: entry.comment, labels: entry.labels, fields: [],
    services: lines(entry.services), goods: lines(entry.goods), consumables: lines(entry.consumables),
    payments: [], financeHidden: true };
}

async function load(user, clientId, pageText = '1', recordId) {
  if (recordId !== undefined && (typeof recordId !== 'string' || !/^[1-9]\d{0,15}$/.test(recordId))) fail('Некорректная запись.');
  if (!['owner','admin'].includes(user.role)) scope.deny();
  if (!/^[1-9]\d{0,9}$/.test(clientId) || Number(clientId)>2147483647 ||
      typeof pageText !== 'string' || !/^[1-9]\d{0,7}$/.test(pageText)) fail('Некорректный клиент или страница.');
  const salonId = user.salonId, page = Number(pageText), offset = (page - 1) * PAGE_SIZE;
  const client = await db.oneOrNone('SELECT id,yclients_client_id FROM clients WHERE salon_id=$1 AND id=$2', [salonId, Number(clientId)]);
  if (!client) fail('Клиент не найден.',404);
  const { visibility, phones, money } = await permissions(user);
  const rows = await db.any(ROWS,[salonId,client.id,client.yclients_client_id]);
  const staff = await getReference(salonId,'staff') || [];
  const archived = new Set(rows.filter(r => r.entry).map(r => Number(r.id)));
  const visible = rows.filter(r => recordId === undefined || String(r.id) === recordId).map(r => merge(r, staff)).filter(e => e && visibility.visible({
    staffId: e.staffId, date: moscowParts(e.at)?.date,
  })).sort((a,b) => Date.parse(b.at) - Date.parse(a.at) || b.recordId - a.recordId);
  let entries = visible.slice(offset,offset+PAGE_SIZE);
  if (!money) entries = entries.map(withoutFinance);
  else if (entries.length) {
    const byId = new Map(entries.map(e => [Number(e.recordId),e]));
    const payments = await db.any(PAYMENTS,[salonId,[...byId.keys()],client.id]);
    for (const p of payments) {
      const id = Number(p.record_id), entry = byId.get(id);
      if (!entry || (archived.has(id) && !p.local)) continue;
      const title = ({cash:'Наличные', card:'Банковская карта', bonus:'Бонусы', pass:'Абонемент', certificate:'Сертификат'})[p.method] || 'Оплата';
      const prefix = p.kind === 'payment_reversal' ? 'Возврат · ' : p.kind === 'bonus_accrual' ? 'Начисление · ' : '';
      if (p.local && p.kind !== 'bonus_accrual') entry.paidFull = null;
      entry.payments.push({ id:p.id, title:prefix + title, amount:Number(p.amount), unit:p.method === 'bonus' ? 'бонусов' : '₽', at:p.at });
    }
  }
  return { entries: phones ? entries : redactPhones(entries), page, hasMore: visible.length>offset+PAGE_SIZE, total: visible.length };
}

module.exports = { load, ROWS, PAYMENTS };
