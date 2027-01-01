'use strict';

const { stableSessionId } = require('../agent/booking');
const { db } = require('../../db');
const sessions = require('../journal/sessions');
const { loadContext } = require('../journal/payments-local');
const { JournalError } = require('../journal/model');
const { recordSnapshot } = require('./events');
const { isPilotPhone } = require('./settings');
const { clientAndStaff, forNotification } = require('./local-events');

async function confirm(salonId, job) {
  let recordId = Number(job.yclients_record_id);
  const expectedAt = new Date(job.visit_datetime).getTime();
  if (!Number.isSafeInteger(recordId) || !recordId || !job.phone || !Number.isFinite(expectedAt)) return { ok: false };
  if (recordId < 0) {
    const parent = await db.oneOrNone(`SELECT yclients_record_id FROM journal_outbox
      WHERE salon_id=$1 AND id=$2 AND overlay->>'kind'='create' AND status<>'cancelled'`, [salonId, -recordId]);
    if (!parent) return { ok: false };
    if (parent.yclients_record_id != null) recordId = Number(parent.yclients_record_id);
  }
  const sessionId = stableSessionId(salonId, 'confirm', 'reminder', job.phone, job.id, [recordId, expectedAt]);
  const session = sessions.parseSession({ sessionId, recordId, status: 'confirm' });
  const check = async (query, before) => {
    const cfg = (await query(`SELECT mode, pilot_phones FROM notification_settings WHERE salon_id=$1 AND event_source='loyalpro' FOR SHARE`, [salonId])).rows[0];
    const raw = { ...before, local_client_id: before._linkedClientId ?? before.local_client_id,
      client: { ...before.client, id: before.client?.id ?? before._linkedExternalClientId } };
    const [data] = await clientAndStaff(salonId, [forNotification(raw, recordId)], query);
    const current = recordSnapshot({ data });
    const stale = current.deleted || !current.services.length || ![0, 2].includes(current.attendance) || current.visitAt <= Date.now() ||
      current.visitAt !== expectedAt || current.phone !== job.phone ||
      (job.client_id != null && Number(data.local_client_id) !== Number(job.client_id));
    const enabled = cfg?.mode === 'live' || (cfg?.mode === 'shadow' && isPilotPhone(cfg, job.phone));
    if (!enabled || stale) throw new JournalError(409, 'Запись изменилась.', 'stale_confirmation');
    return current.attendance;
  };
  try {
    const [saved] = await sessions.enqueueAgent(salonId, [session], async (query, before) => {
      if (await check(query, before) === 2) throw new JournalError(409, 'Запись уже подтверждена.', 'already_confirmed');
    });
    if (saved?.replayed) {
      // A retry can recover a lost response after COMMIT. It must not
      // acknowledge a confirmation since superseded by a staff change.
      const { record } = await loadContext(salonId, recordId);
      const current = await check(db.query.bind(db), record);
      return current === 2 ? { ok: true, already: true } : { ok: false };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof JournalError) {
      return error.code === 'already_confirmed' ? { ok: true, already: true } : { ok: false };
    }
    throw error;
  }
}

module.exports = { confirm };
