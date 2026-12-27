'use strict';

const { randomUUID } = require('crypto');
const { db } = require('../db');

// One statement: the acknowledgement can never outlive a missing work plan.
async function receive(salon, payload, steps) {
  const owner = randomUUID();
  const row = await db.one(
    `WITH received AS (
       INSERT INTO webhook_logs (salon_id,event_type,resource_id,payload)
       VALUES ($1,$2,$3,$4) RETURNING id, salon_id
     )
     INSERT INTO webhook_work (salon_id,log_id,remaining,lease_owner,company_id)
       SELECT salon_id,id,$5,$6,$7 FROM received RETURNING log_id AS id`,
    [salon.id, payload.resource || payload.resource_type, payload.data?.id || null, JSON.stringify(payload),
      steps, owner, String(salon.yclients_company_id)]);
  if (!row?.id) throw Object.assign(Error(), { code: 'persist_failed' });
  return { id: row.id, salonId: salon.id, owner };
}

// Only the process owning a valid lease may advance to the next effect.
function check(result) {
  if (result.rowCount !== 1) throw Object.assign(Error(), { code: 'webhook_lease_lost' });
}

async function checkpoint(job, remaining, review) {
  check(await db.query(
    `UPDATE webhook_work SET remaining=$4,review=$5,lease_until=now()+interval '5 minutes'
      WHERE salon_id=$1 AND log_id=$2 AND lease_owner=$3 AND state='running' AND lease_until>clock_timestamp()`,
    [job.salonId, job.id, job.owner, remaining, review]));
}

// Keep the compatibility flag and the final checkpoint atomic. An expired
// worker cannot mark a more recent owner's work as successful.
async function finish(job, state, remaining, review, error, ms, conn = db) {
  const fields = state === 'done' ? 'processed=TRUE,error_message=$1' : 'error_message=$1,processed=FALSE';
  check(await conn.query(
    `WITH completed AS (
       UPDATE webhook_work SET state=$6,remaining=$7,review=$8,
         lease_until=now()+interval '1 minute'
        WHERE salon_id=$4 AND log_id=$3 AND lease_owner=$5 AND state='running' AND lease_until>clock_timestamp()
        RETURNING log_id,salon_id
     )
     UPDATE webhook_logs l SET ${fields},processing_ms=$2
       FROM completed w WHERE l.id=w.log_id AND l.salon_id=w.salon_id`,
    [error, ms, job.id, job.salonId, job.owner, state, remaining, review]));
}

// No history scan. A crash during recovery also consumes the single attempt.
async function claim(salonId) {
  const owner = randomUUID();
  const row = await db.oneOrNone(
    `WITH candidate AS (
       SELECT salon_id,log_id,recovery_attempted FROM webhook_work
        WHERE salon_id=$1 AND state IN ('running','failed') AND lease_until<=now()
        ORDER BY lease_until,log_id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE webhook_work w SET lease_owner=$2,lease_until=now()+interval '5 minutes',
       state='running',recovery_attempted=true
       FROM candidate c, webhook_logs l
      WHERE w.salon_id=$1 AND w.salon_id=c.salon_id AND w.log_id=c.log_id
        AND l.salon_id=w.salon_id AND l.id=w.log_id
      RETURNING w.log_id AS id,w.remaining,w.review,w.company_id,c.recovery_attempted,
                l.resource_id,l.event_type,w.created_at`, [salonId, owner]);
  return row && { ...row, salonId, owner };
}

function metrics(salonId) {
  return db.one(
    `SELECT count(*) FILTER (WHERE state='running')::int AS running,
            count(*) FILTER (WHERE state='failed')::int AS failed,
            count(*) FILTER (WHERE state='review')::int AS review,
            GREATEST(0,extract(epoch FROM now()-min(created_at)))::int AS oldest_seconds
       FROM webhook_work WHERE salon_id=$1 AND state<>'done'`, [salonId]);
}

module.exports = { receive, checkpoint, finish, claim, metrics };
