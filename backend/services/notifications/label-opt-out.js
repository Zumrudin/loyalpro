'use strict';

const { db } = require('../../db');
const { applyOverlay } = require('../journal/overlay');

const { LABEL_TITLE, isOptOutTitle, isLocalNotificationLabelId } = require('../journal/notification-label');
const { OPT_OUT_REASON } = require('../journal/record-prefs');
const LABEL_OPT_OUT_REASON = `метка «${LABEL_TITLE}»`;
const labelId = (label) => String(label?.id ?? label ?? '').trim();

// Read the mirror, open label edits and directory from a single tenant-scoped
// snapshot. A negative record id follows its create package if it has synced.
const LABEL_STATE_SQL = `
WITH parent AS (
  SELECT id, yclients_record_id
  FROM journal_outbox
  WHERE salon_id=$1 AND overlay->>'kind'='create'
    AND (id=-$2::bigint OR yclients_record_id=$2)
  ORDER BY id DESC LIMIT 1
), target AS (
  SELECT COALESCE((SELECT yclients_record_id FROM parent), $2::bigint) AS record_id
)
SELECT target.record_id,
       r.raw_payload->'record_labels' AS record_labels,
       r.raw_payload->>'last_change_date' AS last_change_date,
       ref.payload AS labels,
       prefs.notify_client,
       (
         SELECT jsonb_agg(jsonb_build_object(
           'id', o.id, 'yclients_record_id', o.yclients_record_id,
           'create_outbox_id', o.create_outbox_id, 'status', o.status,
           'created_at', o.created_at, 'updated_at', o.updated_at,
           'overlay', CASE WHEN o.overlay->>'kind'='create'
             THEN jsonb_strip_nulls(jsonb_build_object(
               'kind', 'create', 'record_labels', o.overlay->'record_labels',
               'notify_client', COALESCE(o.overlay->'notify_client',
                 jsonb_path_query_first(o.steps, '$[*] ? (@.kind == "create").params.notifyClient'))))
             ELSE jsonb_build_object('kind', 'patch', 'patch', jsonb_strip_nulls(jsonb_build_object(
               'record_labels', o.overlay#>'{patch,record_labels}',
               'notify_client', o.overlay#>'{patch,notify_client}')))
           END))
         FROM journal_outbox o
         WHERE o.salon_id=$1
           AND (o.yclients_record_id=target.record_id OR o.id=(SELECT id FROM parent)
             OR o.create_outbox_id=(SELECT id FROM parent))
           AND (o.status IN ('queued','running','failed')
             OR (o.status='done' AND o.updated_at > NOW()-interval '5 minutes'))
           AND (o.overlay->>'kind'='create'
             OR (o.overlay->>'kind'='patch' AND ((o.overlay->'patch') ?| ARRAY['record_labels', 'notify_client'])))
       ) AS outbox
FROM target
LEFT JOIN records r ON r.salon_id=$1 AND r.yclients_record_id=target.record_id
LEFT JOIN journal_reference_cache ref ON ref.salon_id=$1 AND ref.kind='labels'
LEFT JOIN journal_record_prefs prefs ON prefs.salon_id=$1 AND prefs.yclients_record_id=target.record_id`;

async function getVisitOptOut(salonId, recordId, record = null, query = db.query) {
  const { rows } = await query(LABEL_STATE_SQL, [salonId, recordId]);
  const state = rows[0] || {};
  const id = Number(state.record_id ?? recordId);
  const base = {
    id,
    record_labels: record?.record_labels ?? state.record_labels,
    notify_client: state.notify_client,
    last_change_date: record?.last_change_date ?? state.last_change_date,
  };

  // A linked create can still have local child edits stored under the old id.
  const edits = (state.outbox || []).map((row) =>
    id > 0 && row.create_outbox_id && row.yclients_record_id == null ? { ...row, yclients_record_id: id } : row);
  const [effective] = applyOverlay(id > 0 ? [base] : [], edits);
  const labels = effective?.record_labels ?? base.record_labels;
  const blockedIds = new Set((Array.isArray(state.labels) ? state.labels : [])
    .filter(isOptOutTitle).map(labelId).filter(Boolean));
  const blocks = (entries) => Array.isArray(entries) && entries.some((label) =>
    isOptOutTitle(label) || blockedIds.has(labelId(label)) || isLocalNotificationLabelId(labelId(label)));
  // A queued snapshot with an explicit ban stays suppressed even if the
  // label was removed before the event consumer saw it.
  if (blocks(record?.record_labels) || blocks(labels)) {
    return LABEL_OPT_OUT_REASON;
  }
  return record?.notify_client === false || (effective?.notify_client ?? base.notify_client) === false
    ? OPT_OUT_REASON : null;
}

async function isBlocked(...args) {
  return (await getVisitOptOut(...args)) !== null;
}

// The caller commits the visit edit and cancellation in the same transaction.
async function cancelPendingForLocalOptOut(salonId, recordId, record, query) {
  if (record?.notify_client !== false && !record?.record_labels?.length) return 0;
  // Enrollment holds a shared lock on this row. Waiting here lets in-progress
  // enrollment finish before cancellation, and later enrollment see the edit.
  await query('SELECT 1 FROM notification_settings WHERE salon_id=$1 FOR UPDATE', [salonId]);
  const reason = await getVisitOptOut(salonId, recordId, record, query);
  if (!reason) return 0;
  const { rowCount } = await query(
    `WITH aliases AS (
       SELECT -id AS local_id, yclients_record_id
       FROM journal_outbox
       WHERE salon_id=$1 AND overlay->>'kind'='create'
         AND (id=-$2::bigint OR yclients_record_id=$2)
     )
     UPDATE notification_jobs
        SET status='cancelled', decision_reason=$3
      WHERE salon_id=$1 AND status='pending' AND (meta->'test') IS DISTINCT FROM 'true'::jsonb
        AND (yclients_record_id=$2 OR yclients_record_id IN (SELECT local_id FROM aliases)
             OR yclients_record_id IN (SELECT yclients_record_id FROM aliases))`,
    [salonId, recordId, reason]);
  return rowCount || 0;
}

module.exports = { getVisitOptOut, isBlocked, cancelPendingForLocalOptOut, LABEL_OPT_OUT_REASON };
