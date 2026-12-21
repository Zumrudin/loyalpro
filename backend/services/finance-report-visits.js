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
    SELECT f.yclients_record_id,
      COALESCE(SUM(f.amount) FILTER(WHERE f.status='confirmed' AND f.method IN ('cash','card','other')),0) AS paid,
      COALESCE(-SUM(f.amount) FILTER(WHERE f.status='confirmed' AND f.method='bonus'),0) AS loyalty,
      string_agg(DISTINCT f.method,', ') FILTER(WHERE f.status='confirmed') AS methods
    ${read.FROM_SQL} WHERE ${predicate.sql} AND f.yclients_record_id IS NOT NULL GROUP BY f.yclients_record_id
  ), visits AS (
    SELECT r.yclients_record_id,r.raw_payload,r.services,r.visit_date::text AS date,
      to_char(r.visit_datetime AT TIME ZONE 'Europe/Moscow','HH24:MI') AS visit_at,
      member.name AS staff_name,p.paid,p.loyalty,p.methods
    FROM records r LEFT JOIN payments p ON p.yclients_record_id=r.yclients_record_id
    LEFT JOIN staff_members member ON member.salon_id=r.salon_id AND member.yclients_staff_id::text=COALESCE(r.raw_payload->>'staff_id',r.raw_payload->'staff'->>'id',r.staff->>'id')
    WHERE r.salon_id=$1 AND r.visit_date BETWEEN $2::date AND $3::date
      AND COALESCE(r.status,'')<>'deleted' AND COALESCE(r.raw_payload->>'deleted','false')<>'true'
      ${selection ? 'AND p.yclients_record_id IS NOT NULL' : ''}${staffWhere}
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
