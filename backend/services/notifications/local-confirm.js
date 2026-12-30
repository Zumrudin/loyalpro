'use strict';

const { randomUUID } = require('crypto');
const { db } = require('../../db');
const sessions = require('../journal/sessions');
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
  const session = sessions.parseSession({ sessionId: randomUUID(), recordId, status: 'confirm' });
  try {
    await sessions.enqueue(salonId, null, session, undefined, async (query, before) => {
      const cfg = (await query(`SELECT mode, pilot_phones FROM notification_settings WHERE salon_id=$1 AND event_source='loyalpro' FOR SHARE`, [salonId])).rows[0];
      const [data] = await clientAndStaff(salonId, [forNotification(before, recordId)], query);
      const current = recordSnapshot({ data });
      const stale = current.deleted || current.attendance !== 0 || current.visitAt <= Date.now() ||
        current.visitAt !== expectedAt || current.phone !== job.phone ||
        (job.client_id != null && Number(data.local_client_id) !== Number(job.client_id));
      const enabled = cfg?.mode === 'live' || (cfg?.mode === 'shadow' && isPilotPhone(cfg, job.phone));
      if (!enabled || stale) {
        throw new JournalError(409, 'Запись изменилась.', 'stale_confirmation');
      }
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof JournalError) return { ok: false };
    throw error;
  }
}

module.exports = { confirm };
