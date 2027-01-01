'use strict';

const { db, withTransaction } = require('../../db');
const { bound, current } = require('./enrollment-db');
const { handleEvent } = require('./enroll');
const { DEFAULTS } = require('./settings');
const log = require('../../logger').createLogger('NotificationEvents');

// Oldest unprocessed change per visit first. Don't skip a failed move and
// accidentally send an outdated reminder while its retry is pending.
async function processNext() {
  let event;
  try {
    return await withTransaction(async conn => {
      const query = conn.query.bind(conn);
      event = (await query(`SELECT e.* FROM notification_local_events e
        WHERE processed_at IS NULL AND retry_at<=now() AND NOT EXISTS (
          SELECT 1 FROM notification_local_events prior WHERE prior.salon_id=e.salon_id AND prior.record_id=e.record_id
          AND prior.outbox_id<e.outbox_id AND prior.processed_at IS NULL)
        ORDER BY created_at,outbox_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`)).rows[0];
      if (!event) return false;
      const {salon_id:id, outbox_id:outbox} = event;
      const cfg = (await query('SELECT * FROM notification_settings WHERE salon_id=$1 FOR SHARE',[id])).rows[0];
      // Only new journal events have this marker. Historical snapshots have
      // already gone through the former webhook and must never be replayed.
      if (event.snapshot?.postVisit) {
        await bound(query, async () => {
          const deps = { db: current() };
          const reminders = require('../reminders/enroll');
          await require('../care/enroll').handleRecordEvent({id}, event.snapshot, deps);
          await reminders.handleRecordEvent({id}, event.snapshot, deps);
          await reminders.handleAttribution({id}, event.snapshot, deps);
        });
      }
      if (event.source_version > 0 && cfg?.event_source === 'loyalpro' && cfg.source_version === event.source_version && ['shadow','live'].includes(cfg.mode)) {
        const salon = (await query('SELECT id,name FROM salons WHERE id=$1',[id])).rows[0];
        const result = await bound(query, () => handleEvent(salon,event.snapshot,{...DEFAULTS,...cfg}));
        if (result?.reviewRequired) throw new Error('rule_failed');
      }
      await query(`UPDATE notification_local_events SET processed_at=now(), snapshot=NULL
        WHERE salon_id=$1 AND outbox_id=$2`,[id,outbox]);
      return true;
    });
  } catch (e) {
    if (!event) throw e;
    log.error('local_notification_enrollment_failed');
    await db.query(`UPDATE notification_local_events SET attempts=attempts+1,
        retry_at=now()+make_interval(secs=>LEAST(300,10*(attempts+1)))
      WHERE salon_id=$1 AND outbox_id=$2 AND processed_at IS NULL`,[event.salon_id,event.outbox_id]);
    return true;
  }
}
async function drain() {
  for (let i=0;i<50;i++) if (!await processNext()) break;
}
module.exports = { drain, processNext };
