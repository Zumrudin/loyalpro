'use strict';

const {
  db
} = require('../db');
const read = require('./finance-read');
const money = v => Math.round((Number(v) || 0) * 100) / 100;
function mapVisit(row) {
  const raw = row.raw_payload || {};
  const source = Array.isArray(raw.services) ? raw.services : Array.isArray(row.services) ? row.services : [];
  const services = source.map(service => {
    const quantity = Number(service.amount ?? service.quantity) || 1;
    const payable = money(service.cost);
    const gross = money(service.first_cost ?? (Number(service.price) || 0) * quantity);
    return {
      title: String(service.title || ''),
      quantity,
      gross,
      payable,
      discount: money(Math.max(0, gross - payable))
    };
  });
  return {
    id: Number(row.yclients_record_id),
    date: row.date,
    visitAt: row.visit_at,
    client: String(raw.client?.name || raw.client?.display_name || 'Без клиента'),
    staff: row.staff_name || 'Не указан',
    services,
    contents: services.map(s => s.title + ' × ' + s.quantity).join('; '),
    gross: money(services.reduce((sum, s) => sum + s.gross, 0)),
    discount: money(services.reduce((sum, s) => sum + s.discount, 0)),
    payable: money(services.reduce((sum, s) => sum + s.payable, 0)),
    paid: money(row.paid),
    loyalty: money(row.loyalty),
    method: row.methods || '—'
  };
}
async function load(salon, f, predicate, {
  exportAll = false
} = {}) {
  const restricted = !!f.access && (f.access.accounts !== null || f.access.historyDays !== null);
  const selection = restricted || f.accounts.length || f.goodIds.length || f.serviceIds.length || f.method || f.article || f.kind || f.category || f.goodCategory || f.counterpartyId;
  const params = [...predicate.params];
  let staffWhere = '';
  if (f.staffIds.length) {
    params.push(f.staffIds);
    staffWhere = ' AND member.id=ANY($' + params.length + '::bigint[])';
  }
  // Payment grouping happens before the records join, so several service lines
  // never multiply paid totals. Restricted callers only see permitted records.
  const cte = `WITH payments AS (
    SELECT COALESCE(f.yclients_record_id,-COALESCE(o.create_outbox_id,o.id)) AS yclients_record_id,
      COALESCE(SUM(f.amount) FILTER(WHERE f.status='confirmed' AND f.method IN ('cash','card','other')),0) AS paid,
      COALESCE(-SUM(f.amount) FILTER(WHERE f.status='confirmed' AND f.method='bonus'),0) AS loyalty,
      string_agg(DISTINCT f.method,', ') FILTER(WHERE f.status='confirmed') AS methods
    ${read.FROM_SQL}
    LEFT JOIN journal_outbox o ON o.salon_id=f.salon_id AND o.id=f.outbox_id
      AND o.overlay->>'localVisit'='true' AND o.yclients_record_id IS NULL
    WHERE ${predicate.sql} AND (f.yclients_record_id IS NOT NULL OR o.id IS NOT NULL) GROUP BY 1
  ), uses AS (
    SELECT a.record_id, MAX(a.outbox_id) AS last_id, MAX(a.visit_at) AS visit_at,
      MAX(a.staff_yc_id) AS staff_id, MAX(ap.client_id) AS client_id,
      SUM(a.amount) AS amount
    FROM abonement_visit_uses a JOIN abonement_passes ap ON ap.salon_id=a.salon_id AND ap.id=a.pass_id
    WHERE a.salon_id=$1 AND a.visit_at >= $2::date::timestamp AT TIME ZONE 'Europe/Moscow'
      AND a.visit_at < ($3::date+1)::timestamp AT TIME ZONE 'Europe/Moscow'
    GROUP BY a.record_id
  ), source AS (
    SELECT r.yclients_record_id,r.raw_payload,r.services,r.visit_date,r.visit_datetime,
      COALESCE(r.raw_payload->>'staff_id',r.raw_payload->'staff'->>'id',r.staff->>'id') AS staff_id,
      0::numeric AS used
    FROM records r WHERE r.salon_id=$1 AND r.visit_date BETWEEN $2::date AND $3::date
      AND COALESCE(r.status,'')<>'deleted' AND COALESCE(r.raw_payload->>'deleted','false')<>'true'
      AND NOT EXISTS(SELECT 1 FROM abonement_visit_uses a WHERE a.salon_id=r.salon_id AND a.record_id=r.yclients_record_id)
    UNION ALL
    SELECT a.record_id,jsonb_build_object('client',jsonb_build_object('name',c.name)),
      COALESCE(o.overlay->'services',o.overlay->'patch'->'services'),(a.visit_at AT TIME ZONE 'Europe/Moscow')::date,
      a.visit_at,a.staff_id::text,a.amount
    FROM uses a JOIN journal_outbox o ON o.salon_id=$1 AND o.id=a.last_id
    JOIN clients c ON c.salon_id=$1 AND c.id=a.client_id
  ), visits AS (
    SELECT r.yclients_record_id,r.raw_payload,r.services,r.visit_date::text AS date,
      to_char(r.visit_datetime AT TIME ZONE 'Europe/Moscow','HH24:MI') AS visit_at,
      member.name AS staff_name,p.paid,COALESCE(p.loyalty,0)+COALESCE(r.used,0) AS loyalty,
      NULLIF(concat_ws(', ',p.methods,CASE WHEN r.used>0 THEN 'Абонемент' END),'') AS methods
    FROM source r LEFT JOIN payments p ON p.yclients_record_id=r.yclients_record_id
    LEFT JOIN staff_members member ON member.salon_id=$1 AND member.yclients_staff_id::text=r.staff_id
    WHERE TRUE ${selection ? 'AND p.yclients_record_id IS NOT NULL' : ''}${staffWhere}
  )`;
  const [count, rows] = await Promise.all([db.oneOrNone(cte + ' SELECT count(*)::int AS total FROM visits', params), db.any(cte + ` SELECT * FROM visits ORDER BY date,visit_at,yclients_record_id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, exportAll ? 20000 : f.limit, exportAll ? 0 : f.offset])]);
  return {
    rows: rows.map(mapVisit),
    total: Number(count?.total) || 0,
    from: f.from,
    to: f.to,
    note: restricted ? 'Показаны только записи с доступными финансовыми операциями.' : 'Оплаты учитываются по дате денежной операции за выбранный период.'
  };
}
module.exports = {
  load,
  mapVisit
};
