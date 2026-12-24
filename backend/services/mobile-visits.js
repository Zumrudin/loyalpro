'use strict';

const { db } = require('../db');
const { applyOverlay } = require('./journal/overlay');
const m = require('./journal/model');

// Public ids remain records.id for imported visits and -create-package-id for local visits.
// An explicit change of client supersedes the original owner, including an unlinked replacement.
const VISITS_SQL = `WITH base AS (
  SELECT r.id::bigint AS id,r.yclients_record_id AS journal_id,r.client_id AS owner_id,
    r.visit_datetime,r.raw_payload,r.status,r.services,r.staff,r.amount,r.bonus_accrued
  FROM records r WHERE r.salon_id=$2 AND r.status<>'deleted' AND ($3::bigint IS NULL OR r.id=$3)
    AND (r.client_id=$1 OR EXISTS (SELECT 1 FROM journal_outbox a WHERE a.salon_id=$2
      AND a.yclients_record_id=r.yclients_record_id AND a.overlay#>>'{patch,client,localId}'=$1::bigint::text))
  UNION ALL
  SELECT -o.id,-o.id,COALESCE(o.overlay#>>'{client,localId}',c.params->>'selectedClientId')::bigint,
    NULL,NULL,NULL,NULL,NULL,NULL,NULL
  FROM journal_outbox o LEFT JOIN LATERAL (
    SELECT step->'params' AS params FROM jsonb_array_elements(o.steps) step WHERE step->>'kind'='create' LIMIT 1
  ) c ON TRUE WHERE o.salon_id=$2 AND o.yclients_record_id IS NULL AND o.overlay->>'kind'='create'
    AND o.status IN ('queued','running','failed') AND ($3 IS NULL OR -o.id=$3)
)
SELECT b.*, history.packages,p.id AS prescription_id
FROM base b
LEFT JOIN LATERAL (
  SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) AS packages,
    (array_agg(o.overlay->'patch'->'client' ORDER BY o.id DESC) FILTER (WHERE o.overlay->'patch' ? 'client'))[1] AS new_client
  FROM journal_outbox o WHERE o.salon_id=$2 AND o.status IN ('queued','running','failed')
    AND ((b.journal_id>0 AND o.yclients_record_id=b.journal_id)
      OR (b.journal_id<0 AND (o.id=-b.journal_id OR o.create_outbox_id=-b.journal_id)))
) history ON TRUE
LEFT JOIN LATERAL (
  SELECT id FROM home_care_prescriptions WHERE client_id=$1 AND salon_id=$2
    AND (record_id=b.id OR (record_id IS NULL AND DATE(created_at)=DATE(b.visit_datetime)))
  ORDER BY record_id DESC NULLS LAST,created_at DESC LIMIT 1
) p ON TRUE
WHERE CASE WHEN history.new_client IS NOT NULL THEN history.new_client->>'localId'=$1::bigint::text
  ELSE b.owner_id=$1 END`;

async function owned(client, bookingId = null, query = db.query) {
  const id = bookingId == null ? null : m.nonZeroId(bookingId);
  const { rows } = await query(VISITS_SQL, [client.clientId, client.salonId, id]);
  return rows.flatMap(row => {
    const imported = Number(row.id) > 0;
    const base = imported ? [{ ...row.raw_payload, id: row.journal_id, datetime: row.raw_payload?.datetime || row.visit_datetime,
      services: row.raw_payload?.services || row.services || [] }] : [];
    const record = applyOverlay(base, row.packages || [])[0];
    if (!record || record.deleted) return [];
    const at = m.moscowParts(record.datetime instanceof Date ? record.datetime.toISOString() : record.datetime);
    if (!at) return [];
    const changedStatus = (row.packages || []).some(p => p.overlay?.patch?.attendance !== undefined || p.overlay?.patch?.cancel === true);
    const attendanceStatus = ({'-1':'no_show',0:'waiting',1:'arrived',2:'confirmed'})[record.attendance];
    const status = imported && !changedStatus ? row.status : attendanceStatus || row.status || 'waiting';
    return [{row, record, at, status}];
  });
}
async function one(client, id, query) {
  const [visit] = await owned(client, id, query);
  if (!visit) m.fail('Запись не найдена.',404);
  return visit;
}
async function present(client, visits, detail) {
  const staff = await require('./journal/reference-cache').getReference(client.salonId,'staff') || [];
  const now = Date.now();
  return visits.map(({row, record, at, status}) => {
    const specialist = staff.find(s => Number(s.id) === Number(record.staff_id));
    const specialistName = specialist?.name || (Number(record.staff?.id) === Number(record.staff_id) ? record.staff?.name : null)
      || (Number(row.staff?.[0]?.id) === Number(record.staff_id) ? row.staff?.[0]?.name : null);
    const services = (record.services || []).map(s => ({id:s.id,title:s.title,cost:s.cost,amount:s.amount}));
    return {id:Number(row.id), dateTime:new Date(at.ms).toISOString(), status, serviceName:services[0]?.title || null,
      specialistName, price:services.some(s => s.cost != null) ? services.reduce((n,s)=>n+Number(s.cost || 0),0) : row.amount,
      withinActionWindow:at.ms>now && at.ms<=now+86400000 && !!row.journal_id,
      hasPrescription:row.prescription_id != null, prescriptionId:row.prescription_id,
      ...(detail ? {services,staff:specialistName ? [{id:record.staff_id,name:specialistName}] : [],
        client_id:client.clientId,bonusAccrued:row.bonus_accrued || 0} : {})};
  });
}
async function list(client,type) {
  const now = Date.now();
  const visits = (await owned(client)).filter(v => type==='upcoming' ? v.at.ms>now : type==='past' ? v.at.ms<=now : true);
  visits.sort((a,b) => type==='upcoming' ? a.at.ms-b.at.ms : b.at.ms-a.at.ms);
  return present(client,visits.slice(0,50),false);
}
async function detail(client,id) {
  const visit = await one(client,id);
  const [result] = await present(client,[visit],true);
  if (visit.row.journal_id && (visit.row.raw_payload || Number(visit.row.id)<0)) {
    const bill = await require('./journal/payments-local').localPaymentOptions(client.salonId,Number(visit.row.journal_id));
    result.payment = {total:bill.summary.total,paid:bill.summary.paidConfirmed,due:bill.due};
  }
  return result;
}
module.exports = {one,list,detail};
