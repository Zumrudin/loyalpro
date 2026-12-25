'use strict';
// Client panel reads only the salon's local records and client profile.
const { buildClientsQuery } = require('../../clients-query');
const { db } = require('../../db');
const bonusLedger = require('../bonus-ledger');
const m = require('./model');
function canonPhone(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^\d{10,15}$/.test(d) ? d : null;
}
const countOf = v => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
// Same filter as the agent tool get-client-abonements: no expired, no used-up;
// frozen ones stay and are marked.
function abonementsView(list, nowMs = Date.now()) {
  return (Array.isArray(list) ? list : []).map(a => {
    const links = Array.isArray(a?.balance_container?.links) ? a.balance_container.links : [];
    const unlimited = !!a?.is_united_balance_unlimited;
    const balance = unlimited ? 'безлимит'
      : a?.is_united_balance ? Number(a.united_balance_services_count) || 0
      : links.reduce((s, l) => s + (Number(l.count) || 0), 0);
    return { title: String(a?.type?.title || a?.balance_string || 'Абонемент'), balance, expires: a?.expiration_date || null,
      status: (a?.status && (a.status.extended_title || a.status.title)) || null, frozen: !!a?.is_frozen };
  }).filter(x => x.balance === 'безлимит' || x.balance > 0)
    .filter(x => { const t = Date.parse(x.expires || ''); return !x.expires || !Number.isFinite(t) || t >= nowMs; });
}
const CLIENT_COLS = `id, name, phone, yclients_client_id, yclients_data->'abonements' AS abonements, bonus_balance, yclients_card_balance, loyalty_level, total_spent,
  to_char(birthday, 'YYYY-MM-DD') AS birthday, NULLIF(btrim(yclients_data->>'comment'), '') AS note,
  NULLIF(btrim(yclients_data->'custom_fields'->>'nomer-dogovra'), '') AS contract_no,
  EXISTS (SELECT 1 FROM finance_operations o WHERE o.salon_id=clients.salon_id AND o.client_id=clients.id AND o.kind='bonus_opening') AS ledger_open`;
const CLIENT_ORDER = `ORDER BY ($2::bigint IS NOT NULL AND yclients_client_id=$2) DESC, (yclients_card_balance IS NOT NULL) DESC,
  (yclients_client_id IS NOT NULL) DESC, id LIMIT 1`;
// Exact phone forms ($3 = text[]) hit idx_clients_salon_phone; the suffix match is the fallback only.
const CLIENT_SQL = `SELECT ${CLIENT_COLS} FROM clients WHERE salon_id=$1
  AND (($2::bigint IS NOT NULL AND yclients_client_id=$2) OR phone = ANY($3::text[])) ${CLIENT_ORDER}`;
const CLIENT_SUFFIX_SQL = `SELECT ${CLIENT_COLS} FROM clients WHERE salon_id=$1
  AND right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=right($3,10) ${CLIENT_ORDER}`;
// With a YClients client id only the indexed id is used; phone (raw_payload) is for unknown ids, last 2 years.
const ALIVE = `COALESCE(status,'')<>'deleted' AND COALESCE(raw_payload->>'deleted','false') NOT IN ('true','1')`;
const PHONE_WHO = `right(regexp_replace(COALESCE(raw_payload->'client'->>'phone',''),'\\D','','g'),10)=right($2,10)
  AND visit_date >= CURRENT_DATE - 730`;
const VISITS_BY_ID_SQL = `SELECT visit_datetime, raw_payload FROM records WHERE salon_id=$1 AND yclients_client_id=$2
  AND ${ALIVE} AND visit_datetime <= NOW() ORDER BY visit_datetime DESC LIMIT 10`;
const VISITS_BY_PHONE_SQL = `SELECT visit_datetime, raw_payload FROM records WHERE salon_id=$1 AND ${PHONE_WHO}
  AND ${ALIVE} AND visit_datetime <= NOW() ORDER BY visit_datetime DESC LIMIT 10`;
// Counters ride on the client object of the most recently CHANGED record.
const FRESH_CLIENT_SQL = `SELECT raw_payload->'client' AS client FROM records WHERE salon_id=$1 AND yclients_client_id=$2
  ORDER BY raw_payload->>'last_change_date' DESC NULLS LAST LIMIT 1`;
const COUNTS_COLS = `count(*) FILTER (WHERE raw_payload->>'attendance'='1')::int AS success,
  count(*) FILTER (WHERE raw_payload->>'attendance'='-1')::int AS fail`;
const COUNTS_BY_ID_SQL = `SELECT ${COUNTS_COLS} FROM records WHERE salon_id=$1 AND yclients_client_id=$2 AND COALESCE(status,'')<>'deleted'`;
const COUNTS_BY_PHONE_SQL = `SELECT ${COUNTS_COLS} FROM records WHERE salon_id=$1 AND ${PHONE_WHO} AND COALESCE(status,'')<>'deleted'`;

// The client of a journal card by phone and/or YClients id (shared with the visit history).
async function resolveClient(salonId, query = {}) {
  const phone = query.phone != null && query.phone !== '' ? canonPhone(query.phone) : null;
  if (query.phone != null && query.phone !== '' && !phone) m.fail('Некорректный телефон.');
  const ycClientId = query.ycClientId != null && query.ycClientId !== '' ? m.positiveId(query.ycClientId) : null;
  if (!phone && !ycClientId) m.fail('Укажите телефон или клиента.');
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [salonId]);
  if (!salon) m.fail('Салон не найден.', 404);
  const forms = phone ? [phone, '+' + phone, '8' + phone.slice(1)] : [];
  let client = await db.oneOrNone(CLIENT_SQL, [salonId, ycClientId, forms]);
  if (!client && phone) client = await db.oneOrNone(CLIENT_SUFFIX_SQL, [salonId, ycClientId, phone]);
  const yc = ycClientId || (client?.yclients_client_id != null ? Number(client.yclients_client_id) : null);
  const ph = phone || canonPhone(client?.phone);
  return { salon, client, yc, ph };
}
// Date of the last visit the client actually came to (rows are newest first).
function lastArrivedDate(rows) {
  const v = rows.find(x => Number(x.raw_payload?.attendance) === 1);
  if (!v) return null;
  const at = v.raw_payload.datetime || (v.visit_datetime instanceof Date ? v.visit_datetime.toISOString() : v.visit_datetime);
  return m.moscowParts(at)?.date || null;
}
async function summary(salonId, query = {}) {
  const { client, yc, ph } = await resolveClient(salonId, query);
  const rows = yc ? await db.any(VISITS_BY_ID_SQL, [salonId, yc])
    : ph ? await db.any(VISITS_BY_PHONE_SQL, [salonId, ph]) : [];
  const fresh = yc ? (await db.oneOrNone(FRESH_CLIENT_SQL, [salonId, yc]))?.client : rows[0]?.raw_payload?.client;
  let visits = { success: countOf(fresh?.success_visits_count), fail: countOf(fresh?.fail_visits_count) };
  if (visits.success === null || visits.fail === null) {
    const c = yc ? await db.oneOrNone(COUNTS_BY_ID_SQL, [salonId, yc]) : ph ? await db.oneOrNone(COUNTS_BY_PHONE_SQL, [salonId, ph]) : null;
    visits = { success: visits.success ?? (Number(c?.success) || 0), fail: visits.fail ?? (Number(c?.fail) || 0) };
  }
  const ledger = bonusLedger.isPrimary() && !!client?.ledger_open;
  const bonusBalance = !client ? null : ledger ? Number(client.bonus_balance) || 0
    : client.yclients_card_balance != null ? Number(client.yclients_card_balance) : Number(client.bonus_balance) || 0;
  return {
    profile: client ? {id:client.id, name:client.name, phone:client.phone} : null,
    clientId: client?.id ?? null,
    name: client?.name || rows[0]?.raw_payload?.client?.name || null,
    phone: ph,
    visits, bonusBalance,
    loyaltyLevel: client?.loyalty_level || null,
    totalSpent: client ? Number(client.total_spent) || 0 : null,
    birthday: client?.birthday || null,
    note: client?.note ? String(client.note).slice(0, 1000) : null,
    contractNo: client?.contract_no ? String(client.contract_no).slice(0, 60) : null,
    lastVisitDate: lastArrivedDate(rows),
    lastVisits: rows.map(v => {
      const p = v.raw_payload || {};
      const at = m.moscowParts(p.datetime || (v.visit_datetime instanceof Date ? v.visit_datetime.toISOString() : v.visit_datetime));
      return { date: at?.date || null, staffName: String(p.staff?.name || ''),
        services: (Array.isArray(p.services) ? p.services : []).map(s => String(s?.title || '')).filter(Boolean),
        attendance: Number(p.attendance) || 0 };
    }),
    abonements: Array.isArray(client?.abonements) ? abonementsView(client.abonements) : null,
    bonusesSource: ledger ? 'ledger' : 'card',
  };
}
// Combine local saves, incoming record events and visit payments before ranking clients.
async function previous(salonId) {
  const clients = await db.any(`WITH today AS (
    SELECT (date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow') AS starts_at
  ), activity AS (
    SELECT o.*, COALESCE(o.create_outbox_id, o.id) AS parent_id
    FROM journal_outbox o
    WHERE o.salon_id=$1 AND o.status IN ('queued','running','done')
      AND o.created_at >= (SELECT starts_at FROM today)
      AND o.created_at <= now()
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.steps) step
        WHERE step->>'kind' IN ('create','edit','move','confirm','cancel','pay'))
  ), identities AS (
    SELECT a.id, a.created_at, COALESCE(change.client, r.raw_payload->'client') AS client
    FROM activity a
    LEFT JOIN records r ON r.salon_id=a.salon_id AND r.yclients_record_id=a.yclients_record_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(h.overlay#>'{patch,client}', h.overlay->'client') AS client
      FROM journal_outbox h WHERE h.salon_id=a.salon_id AND h.id<=a.id
        AND (h.id=a.parent_id OR h.create_outbox_id=a.parent_id OR h.yclients_record_id=a.yclients_record_id)
        AND h.status IN ('queued','running','done')
        AND (h.overlay#>'{patch,client}' IS NOT NULL OR h.overlay->'client' IS NOT NULL)
      ORDER BY h.id DESC LIMIT 1
    ) change ON true
    UNION ALL
    SELECT w.id, w.created_at, COALESCE(NULLIF(w.payload#>'{data,client}', 'null'::jsonb), r.raw_payload->'client')
    FROM webhook_logs w LEFT JOIN records r
      ON r.salon_id=w.salon_id AND r.yclients_record_id=CASE WHEN w.resource_id ~ '^[0-9]{1,18}$' THEN w.resource_id::bigint END
    WHERE w.salon_id=$1 AND w.event_type='record' AND w.payload->>'status' IN ('create','update')
      AND w.created_at BETWEEN (SELECT starts_at FROM today) AND now()
    UNION ALL
    SELECT f.id, f.occurred_at, COALESCE(r.raw_payload->'client','{}'::jsonb) ||
      jsonb_strip_nulls(jsonb_build_object('localId',f.client_id,'id',f.yclients_client_id))
    FROM finance_operations f LEFT JOIN records r
      ON r.salon_id=f.salon_id AND r.yclients_record_id=f.yclients_record_id
    WHERE f.salon_id=$1 AND f.kind IN ('visit_payment','bonus_redemption')
      AND f.status IN ('queued','sending','confirmed')
      AND f.op_date=(now() AT TIME ZONE 'Europe/Moscow')::date
      AND f.occurred_at BETWEEN (SELECT starts_at FROM today) AND now()
  ), resolved AS (
    SELECT i.created_at, i.id AS event_id, c.id, c.yclients_client_id, c.email,
      COALESCE(c.name,i.client->>'name') AS name, COALESCE(c.phone,i.client->>'phone') AS phone
    FROM identities i LEFT JOIN LATERAL (
      SELECT c.* FROM clients c WHERE c.salon_id=$1 AND
        (c.id::text=i.client->>'localId' OR
         (i.client->>'localId' IS NULL AND c.yclients_client_id::text=i.client->>'id'))
      ORDER BY c.id LIMIT 1
    ) c ON true
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY id, CASE WHEN id IS NULL THEN name END,
      CASE WHEN id IS NULL THEN regexp_replace(phone,'[^0-9]','','g') END
      ORDER BY created_at DESC,event_id DESC) AS position
    FROM resolved WHERE id IS NOT NULL OR (name<>'' AND phone<>'')
  )
  SELECT id,yclients_client_id,email,name,phone FROM ranked WHERE position=1
  ORDER BY created_at DESC,event_id DESC LIMIT 5`, [salonId]);
  return { clients };
}

async function search(salonId, query = '') {
  if (typeof query !== 'string' || query.length > 255) m.fail('Некорректный запрос поиска клиента.');
  const { whereSql, params } = buildClientsQuery({ search: query.trim() }, salonId);
  const clients = await db.any(
    `SELECT id, yclients_client_id, name, phone, email, visits_count, bonus_balance FROM clients c WHERE ${whereSql}
     ORDER BY last_visit_at DESC NULLS LAST, id DESC LIMIT 6`, params);
  return { clients };
}

module.exports = { previous, search, summary, resolveClient, canonPhone, abonementsView, CLIENT_SQL, CLIENT_SUFFIX_SQL, VISITS_BY_ID_SQL, VISITS_BY_PHONE_SQL, FRESH_CLIENT_SQL, COUNTS_BY_ID_SQL, COUNTS_BY_PHONE_SQL };
