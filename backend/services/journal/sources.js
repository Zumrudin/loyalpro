'use strict';
// Local base records and durable journal changes, scoped to one salon.
const { db } = require('../../db');
const m = require('./model');
const reference = require('./reference-cache');
const { withNotificationLabel } = require('./notification-label');
const overlay = require('./overlay');
const scheduleOverlay = require('./schedule-overlay');

const OPEN_OUTBOX_SQL = `SELECT * FROM journal_outbox WHERE salon_id=$1
  AND (status IN ('queued','running','failed') OR overlay->>'localSchedule'='true' OR (status='done' AND updated_at > NOW()-interval '5 minutes'))
  ORDER BY id`;
const RECORD_SELECT = `SELECT r.raw_payload, c.name AS client_display_name FROM records r
  LEFT JOIN clients c ON c.salon_id=r.salon_id AND c.yclients_client_id=r.yclients_client_id
  WHERE r.salon_id=$1`;
const RECORDS_SQL = `${RECORD_SELECT}
  AND r.status<>'deleted' AND (r.visit_date BETWEEN $2::date AND $3::date OR EXISTS (
    SELECT 1 FROM journal_outbox o WHERE o.salon_id=r.salon_id AND o.yclients_record_id=r.yclients_record_id
      AND o.status IN ('queued','running','failed')
      AND left(o.overlay#>>'{patch,datetime}',10) BETWEEN to_char($2::date,'YYYY-MM-DD') AND to_char($3::date,'YYYY-MM-DD')
  ))`;

// Display metadata only: preserve the upstream client and record revisions.
function withClientDisplayName(row) {
  if (!row?.raw_payload) return null;
  return { ...row.raw_payload, _clientDisplayName: row.client_display_name || null };
}

async function localLabels(salonId) {
  return withNotificationLabel(await reference.getReference(salonId, 'labels'));
}

async function openOutbox(salonId) {
  return db.any(OPEN_OUTBOX_SQL, [salonId]);
}

function local(salon, query) {

  let pending = null;
  const outbox = () => pending || (pending = query ? query(OPEN_OUTBOX_SQL, [salon.id]).then(result => result.rows) : openOutbox(salon.id));
  const ref = kind => async () => {
    const value = await reference.getReference(salon.id, kind);
    if (value == null) throw new m.JournalError(503, 'Справочники журнала ещё не загружены.', 'cache_cold');
    return value;
  };
  return {
    kind: 'local',
    staff: ref('staff'), services: ref('services'), resources: ref('resources'), accounts: ref('accounts'),
    // The local notification category remains available with a cold cache.
    labels: () => localLabels(salon.id),
    // A single snapshot for both choosing the first working employee and rendering the grid.
    async schedules(staffIds, from, to) {
      const [cached, rows] = await Promise.all([reference.getSchedules(salon.id, staffIds, from, to), outbox()]);
      const index = new Map();
      for (const day of scheduleOverlay.applyMany(cached, rows)) {
        index.set(scheduleOverlay.keyOf(day.staff_id, day.date), [day]);
      }
      return (staffId, date) => index.get(scheduleOverlay.keyOf(staffId, date)) || [];
    },
    // Cache plus local full-day overlays (a miss without an overlay is null,
    // never a YClients call): for scans over many masters/days.
    async cachedSchedule(staffId, date) {
      const [cached, rows] = await Promise.all([reference.getSchedule(salon.id, staffId, date), outbox()]);
      return scheduleOverlay.applyOne(cached, rows, staffId, date);
    },
    async schedule(staffId, date) {
      const [cached, rows] = await Promise.all([reference.getSchedule(salon.id, staffId, date), outbox()]);
      const overlaid = scheduleOverlay.applyOne(cached, rows, staffId, date);
      return overlaid || [];
    },
    async records(from, to) {
      const [rows, pendingRows] = await Promise.all([db.any(RECORDS_SQL, [salon.id, from, to]), outbox()]);
      const list = rows.map(withClientDisplayName).filter(r => r && !r.deleted);
      return overlay.applyOverlay(list, pendingRows);
    },
  };
}

function forSalon(salon) {
  return local(salon);
}

module.exports = { live: local, local, forSalon, openOutbox, OPEN_OUTBOX_SQL, RECORDS_SQL, RECORD_SELECT, withClientDisplayName };
