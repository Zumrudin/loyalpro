'use strict';

const { applyOverlay, RECENT_DONE_MS } = require('../journal/overlay');
const { recordSnapshot } = require('./events');
const { hasServiceOptOut } = require('./service-opt-out');

const ACTIVE = ['queued', 'running', 'failed'];
const VERSION_SQL = `SELECT source_version FROM notification_settings
  WHERE salon_id=$1 AND event_source='loyalpro' AND mode IN ('live','shadow')
  UNION ALL SELECT 0 WHERE EXISTS (SELECT 1 FROM care_programs WHERE salon_id=$1 AND is_enabled)
    OR EXISTS (SELECT 1 FROM reminder_rules WHERE salon_id=$1 AND is_enabled)
    OR EXISTS (SELECT 1 FROM care_enrollments WHERE salon_id=$1 AND status='active' AND yclients_record_id=$2)
    OR EXISTS (SELECT 1 FROM reminder_queue WHERE salon_id=$1 AND status='scheduled' AND anchor_record_id=$2)
  ORDER BY source_version DESC LIMIT 1`;
const INSERT_SQL = `INSERT INTO notification_local_events (salon_id,outbox_id,source_version,snapshot,record_id)
  VALUES ($1,$2,$3,$4,$5)`;

function forNotification(raw, id) {
  const staffId = raw.staff_id ?? raw.staff?.id;
  return {
    id,
    datetime: raw.datetime || raw.date,
    seance_length: Number(raw.seance_length || raw.length) || 0,
    attendance: Number(raw.attendance) || 0,
    paid_full: Number(raw.paid_full) || 0,
    deleted: raw.deleted === true,
    staff_id: staffId,
    staff: { id: staffId, name: Number(raw.staff?.id) === Number(staffId) ? raw.staff.name : '' },
    services: (Array.isArray(raw.services) ? raw.services : []).filter(Boolean).map(({id, title}) => ({id, title})),
    client: { id: raw.client?.id, name: raw.client?.name, phone: raw.client?.phone },
    local_client_id: raw.client?.localId ?? raw.local_client_id,
    created_user_id: raw.created_user_id,
    short_link: raw.short_link,
    record_labels: raw.record_labels,
    notify_client: raw.notify_client !== false,
  };
}

function signature(raw) {
  const snap = recordSnapshot({data: raw});
  return JSON.stringify([
    snap.visitAt, snap.seanceLength, snap.attendance, raw.paid_full, snap.deleted, snap.staffId,
    Number(raw.local_client_id ?? snap.clientYcId), snap.phone,
    [...new Set(snap.services.map(s => s.id))].sort(), hasServiceOptOut(snap.services), raw.notify_client,
    (Array.isArray(raw.record_labels) ? raw.record_labels : []).map(label => String(label?.id ?? label)).sort(),
  ]);
}

async function clientAndStaff(salonId, records, query) {
  if (!records.length) return [];
  const clientIds = records.map(raw => Number(raw.local_client_id)).filter(id => id > 0);
  const externalIds = records.map(raw => Number(raw.client.id)).filter(id => id > 0);
  const staffIds = records.map(raw => Number(raw.staff_id)).filter(id => id > 0);
  const clients = (await query(`SELECT id, yclients_client_id, name, phone FROM clients
    WHERE salon_id=$1 AND (id=ANY($2::int[]) OR yclients_client_id=ANY($3::bigint[]))`,
  [salonId, clientIds, externalIds])).rows;
  const staff = (await query(`SELECT yclients_staff_id, name FROM staff_members
    WHERE salon_id=$1 AND yclients_staff_id=ANY($2::bigint[])`, [salonId, staffIds])).rows;
  const byId = new Map(clients.map(c => [Number(c.id), c]));
  const byExternal = new Map(clients.filter(c => c.yclients_client_id != null).map(c => [Number(c.yclients_client_id), c]));
  const staffById = new Map(staff.map(s => [Number(s.yclients_staff_id), s.name]));
  return records.map(raw => {
    const client = raw.local_client_id != null ? byId.get(Number(raw.local_client_id)) : byExternal.get(Number(raw.client.id));
    return {
      ...raw,
      local_client_id: client ? Number(client.id) : null,
      client: client ? { id: client.yclients_client_id ?? raw.client.id, name: client.name, phone: client.phone || raw.client.phone } : raw.client,
      staff: { ...raw.staff, name: staffById.get(Number(raw.staff_id)) || raw.staff.name },
    };
  });
}

// Call inside the same transaction that accepted the outbox package.
async function enqueue(salonId, row, { recordId, createOutboxId, overlay, beforeRecord }, query) {
  if (overlay.kind !== 'create' && !beforeRecord) return;
  const id = Number(recordId ?? -Number(createOutboxId ?? row.id));
  const before = beforeRecord && forNotification(beforeRecord, id);
  const raw = applyOverlay(beforeRecord ? [{ ...beforeRecord, id }] : [], [{
    id: row.id, yclients_record_id: recordId, create_outbox_id: createOutboxId,
    status: 'queued', overlay,
  }])[0];
  const after = forNotification({ ...raw, notify_client: overlay.notify_client ?? raw.notify_client }, id);
  if (overlay.kind === 'create' || overlay.patch?.record_labels !== undefined || overlay.patch?.notify_client !== undefined) {
    await require('./label-opt-out').cancelPendingForLocalOptOut(salonId, id, after, query);
  }
  if (before && signature(before) === signature(after)) return;
  const { rows } = await query(VERSION_SQL, [salonId, id]);
  if (!rows.length) return;
  if (before && beforeRecord.notify_client === undefined) {
    if (recordId > 0) {
      const pref = await query('SELECT notify_client FROM journal_record_prefs WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, recordId]);
      before.notify_client = pref.rows[0]?.notify_client !== false;
    } else {
      const { rows: parents } = await query('SELECT steps FROM journal_outbox WHERE salon_id=$1 AND id=$2', [salonId, createOutboxId]);
      const step = parents[0]?.steps?.find(step => step.kind === 'create');
      before.notify_client = step?.params?.notifyClient !== false;
    }
    if (overlay.patch?.notify_client === undefined) after.notify_client = before.notify_client;
  }
  if (before && signature(before) === signature(after)) return;
  const [data, previous] = await clientAndStaff(salonId, before ? [after, before] : [after], query);
  const status = overlay.kind === 'create' ? 'create' : data.deleted ? 'delete' : 'update';
  await query(INSERT_SQL, [salonId, row.id, rows[0].source_version, JSON.stringify({ status, data, previous, postVisit: true }),id]);
}

async function snapshot(salonId, outboxId, query) {
  const { rows } = await query('SELECT snapshot FROM notification_local_events WHERE salon_id=$1 AND outbox_id=$2', [salonId, outboxId]);
  return rows[0]?.snapshot ?? null;
}

async function visitPackages(salonId, query, recordId = 0, now = Date.now()) {
  const { rows } = await query(`SELECT o.id, o.status, o.created_at, o.updated_at, o.steps, o.overlay, o.create_outbox_id,
      COALESCE(o.yclients_record_id, parent.yclients_record_id) AS yclients_record_id
    FROM journal_outbox o LEFT JOIN journal_outbox parent ON parent.salon_id=o.salon_id AND parent.id=o.create_outbox_id
    WHERE o.salon_id=$1 AND (o.status=ANY($2::text[]) OR (o.status='done' AND
      (o.yclients_record_id IS NULL OR o.updated_at>$3 OR o.id=-$4::bigint)))
      AND o.overlay->>'kind' IN ('create','patch') ORDER BY o.id`, [salonId, ACTIVE, new Date(now - RECENT_DONE_MS), recordId]);
  return rows.map(row => {
    if (row.overlay.kind !== 'create') return row;
    const step = row.steps?.find(step => step.kind === 'create');
    return { ...row, status: row.status === 'done' && row.yclients_record_id == null ? 'queued' : row.status, overlay: {
      ...row.overlay, notify_client: row.overlay.notify_client ?? (step?.params?.notifyClient !== false),
    } };
  });
}

function mirroredVisit(row) {
  return {
    ...row.raw_payload, id: Number(row.yclients_record_id),
    linked_client_id: row.client_id,
    deleted: row.status === 'deleted' || row.raw_payload.deleted === true,
    attendance: row.raw_payload.attendance ?? (['arrived', 'completed'].includes(row.status) ? 1 : 0),
    notify_client: row.notify_client ?? row.raw_payload.notify_client,
  };
}

async function future(salonId, query) {
  const now = Date.now();
  const packages = await visitPackages(salonId, query, 0, now);
  const ids = packages.map(row => row.yclients_record_id).filter(id => id != null);
  const { rows: mirrored } = await query(`SELECT r.yclients_record_id, r.client_id, r.raw_payload, r.status, p.notify_client
    FROM records r LEFT JOIN journal_record_prefs p ON p.salon_id=r.salon_id AND p.yclients_record_id=r.yclients_record_id
    WHERE r.salon_id=$1 AND (r.visit_datetime>=NOW()
      OR (r.visit_datetime IS NULL AND r.visit_date >= (NOW() AT TIME ZONE 'Europe/Moscow')::date)
      OR r.yclients_record_id=ANY($2::bigint[]))`, [salonId, ids]);
  const bases = mirrored.filter(row => row.raw_payload).map(mirroredVisit);
  const records = applyOverlay(bases, packages, now)
    .filter(raw => recordSnapshot({data: raw}).visitAt > now)
    .map(raw => forNotification(raw, raw.id));
  return clientAndStaff(salonId, records, query);
}

async function pastVisitsCount(salonId, raw, query) {
  const localId = Number(raw.local_client_id) || null;
  const ycId = Number(raw.client?.id) || null;
  if (!localId && !ycId) return 0;
  const packages = await visitPackages(salonId, query, Number(raw.id));
  const matches = client => (localId != null && Number(client?.localId) === localId)
    || (client?.localId == null && ycId != null && Number(client?.id) === ycId);
  const assignmentIds = packages.filter(row => row.yclients_record_id != null && matches(row.overlay.patch?.client))
    .map(row => row.yclients_record_id);
  const { rows } = await query(`SELECT yclients_record_id, client_id, raw_payload, status FROM records
    WHERE salon_id=$1 AND (client_id=$2 OR yclients_client_id=$3 OR yclients_record_id=ANY($4::bigint[]))`,
  [salonId, localId, ycId, assignmentIds]);
  const bases = rows.map(row => mirroredVisit({ ...row, raw_payload: row.raw_payload || {} }));
  const clientsById = new Map(bases.map(rec => [rec.id, rec.client]));
  const alias = packages.find(row => Number(row.id) === -Number(raw.id) && row.overlay.kind === 'create');
  const currentId = Number(alias?.yclients_record_id ?? raw.id);
  return applyOverlay(bases, packages).filter(rec => {
    if (rec.id === currentId || rec.deleted || Number(rec.attendance) !== 1) return false;
    if (matches(rec.client)) return true;
    return localId != null && rec.client === clientsById.get(rec.id) && Number(rec.linked_client_id) === localId;
  }).length;
}

module.exports = { enqueue, snapshot, future, pastVisitsCount, clientAndStaff, forNotification };
