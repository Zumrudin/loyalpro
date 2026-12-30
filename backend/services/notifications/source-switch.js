'use strict';

const { db, withTransaction } = require('../../db');
const { DEFAULTS, EVENT_SOURCES } = require('./settings');
const { bound } = require('./enrollment-db');
const { recordSnapshot } = require('./events');
const { future } = require('./local-events');
const { backfillReminders, insertJob, saveState } = require('./enroll');

function reject(status = 409) {
  throw Object.assign(new Error('notification_source_conflict'), {status});
}
const key = (rule, id, ms) => [rule, id, ms].join('/');

async function load(query, id, lock) {
  if (lock) {
    // Same lock order as journal saves. Enrollment and delivery claims hold
    // a shared settings lock; a source switch takes the exclusive side.
    await query("SET LOCAL lock_timeout='3s'");
    await query('SELECT pg_advisory_xact_lock(31841,$1::integer)',[id]);
    await query('INSERT INTO notification_settings(salon_id) VALUES($1) ON CONFLICT DO NOTHING',[id]);
  }
  const row = (await query('SELECT * FROM notification_settings WHERE salon_id=$1' + (lock ? ' FOR UPDATE' : ''),[id])).rows[0];
  return {...DEFAULTS,...row,salon_id:id};
}

async function inspect(query, id, target, cfg) {
  const salon = (await query('SELECT id,name FROM salons WHERE id=$1',[id])).rows[0];
  if (!salon) reject();
  const local = await future(id,query);
  const records = target === 'loyalpro' ? local : (await query(`SELECT raw_payload FROM records
    WHERE salon_id=$1 AND visit_datetime>now() AND status<>'deleted' AND raw_payload IS NOT NULL`,[id])).rows.map(r=>r.raw_payload);
  const visits = new Map();
  let conflicts = 0;
  for (const raw of records) {
    const snap = recordSnapshot({data:raw});
    if (!Number.isSafeInteger(snap.recordId) || !snap.recordId || !snap.visitAt || visits.has(snap.recordId)) conflicts++;
    else visits.set(snap.recordId,snap);
  }
  // Two unlinked records are never merged by time/phone. Flag a possible
  // copy across sources so that a second reminder cannot be created silently.
  const positive = new Set([...visits.values()].filter(s=>s.recordId>0 && !s.deleted && s.phone && s.attendance!==-1)
    .map(s=>key(s.staffId,s.phone,s.visitAt)));
  for (const s of visits.values()) {
    if (s.recordId<0 && !s.deleted && s.attendance!==-1 && positive.has(key(s.staffId,s.phone,s.visitAt))) conflicts++;
  }
  // An unlinked local record cannot safely be handed back to the YC mirror.
  if (target === 'yclients' && cfg.event_source === 'loyalpro') {
    for (const raw of local) {
      const current = recordSnapshot({data:raw});
      const other = visits.get(current.recordId);
      if (!other && (current.deleted || current.attendance===-1)) continue;
      if (!other || current.visitAt !== other.visitAt || current.phone !== other.phone ||
          current.attendance !== other.attendance || current.deleted !== other.deleted) conflicts++;
    }
  }
  const jobs = (await query(`SELECT id,rule_id,trigger_type,yclients_record_id,visit_datetime,status,
      phone,decision_reason,channel_used,sent_at,scheduled_at FROM notification_jobs WHERE salon_id=$1
      AND yclients_record_id<>0 AND (status='pending' OR visit_datetime>now()
      OR (status='sent' AND channel_used IS NULL AND sent_at>now()-interval '10 minutes'))`,[id])).rows;
  // The only safe cross-system match is the explicit create-package link.
  const negativeIds = [...new Set(jobs.map(j=>-Number(j.yclients_record_id)).filter(n=>n>0))];
  const links = negativeIds.length ? (await query(`SELECT id, yclients_record_id FROM journal_outbox
    WHERE salon_id=$1 AND id=ANY($2::bigint[]) AND overlay->>'kind'='create'
      AND yclients_record_id IS NOT NULL`,[id,negativeIds])).rows : [];
  const linked = new Map(links.map(r=>[-Number(r.id),Number(r.yclients_record_id)]));
  for (const job of jobs) {
    const mapped = linked.get(Number(job.yclients_record_id));
    if (mapped) job.yclients_record_id = mapped;
  }
  const waiting = (await query('SELECT count(*)::int AS n FROM notification_local_events WHERE salon_id=$1 AND processed_at IS NULL',[id])).rows[0].n;
  const inflight = waiting + jobs.filter(j=>j.status==='sent' && !j.channel_used).length;
  const known = new Map(jobs.map(j=>[key(j.rule_id,j.yclients_record_id,+new Date(j.visit_datetime)),j]));
  if (known.size < jobs.filter(j=>j.rule_id!=null).length) conflicts++;
  const planned = new Map();
  await backfillReminders(salon,records,Date.now(),{dryRun:true,settings:cfg,
    collect: p => planned.set(key(p.rule.id,p.snap.recordId,p.snap.visitAt),p)});
  const obsolete = [], kept = [], missing = [];
  for (const j of jobs) {
    if (j.status !== 'pending') continue;
    const snap = visits.get(Number(j.yclients_record_id));
    const valid = snap && !snap.deleted && snap.phone === j.phone && snap.visitAt === +new Date(j.visit_datetime);
    const reminder = j.trigger_type === 'visit_reminder';
    const match = planned.get(key(j.rule_id,j.yclients_record_id,+new Date(j.visit_datetime)));
    // A due reminder can be waiting for its first delivery or a cascade retry.
    const stale = reminder ? !valid || snap.attendance !== 0 || (!match && +new Date(j.scheduled_at)>Date.now())
      : ['visit_after','visit_review','record_cancelled'].includes(j.trigger_type) ? false : !valid || snap.attendance === -1;
    (stale ? obsolete : kept).push(j.id);
  }
  for (const [k,p] of planned) {
    const old = known.get(k);
    if (!old || (old.status==='cancelled' && old.decision_reason==='смена источника')) missing.push(p);
  }
  return {visits,kept,obsolete,missing,links,summary:{event_source:cfg.event_source,source_version:cfg.source_version,
    future:visits.size,kept:kept.length,obsolete:obsolete.length,missing:missing.length,conflicts,inflight}};
}

async function apply(query,id,cfg,target,plan) {
  if (plan.summary.conflicts || plan.summary.inflight) reject();
  const version = cfg.source_version+1;
  for (const link of plan.links) {
    await query(`UPDATE notification_jobs SET yclients_record_id=$3
      WHERE salon_id=$1 AND yclients_record_id=$2 AND (status='pending' OR visit_datetime>now())`,
      [id,-Number(link.id),link.yclients_record_id]);
  }
  await query(`UPDATE notification_settings SET event_source=$2,source_version=$3,updated_at=now() WHERE salon_id=$1`,[id,target,version]);
  await query(`UPDATE notification_jobs SET status='cancelled',decision_reason='смена источника'
    WHERE salon_id=$1 AND id=ANY($2::bigint[]) AND status='pending'`,[id,plan.obsolete]);
  await query(`UPDATE notification_jobs SET event_source=$2,source_version=$3,last_attempt_at=NULL
    WHERE salon_id=$1 AND status='pending' AND yclients_record_id<>0`,[id,target,version]);
  for (const snap of plan.visits.values()) await saveState(id,snap);
  await query(`UPDATE notification_record_state SET source_seeded=true
    WHERE salon_id=$1 AND yclients_record_id=ANY($2::bigint[])`,[id,[...plan.visits.keys()]]);
  for (const {rule,snap,client,at,text} of plan.missing) {
    await insertJob(id,rule,{...snap,source:target,version},client,at,text,{meta:{backfill:true}});
  }
  return {...plan.summary,event_source:target,source_version:version};
}

function preview(id,target) {
  if (!EVENT_SOURCES.includes(target)) reject(400);
  return withTransaction(async conn=>{
    const query = conn.query.bind(conn);
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const cfg = await load(query,id,false);
    return bound(query,async ()=>(await inspect(query,id,target,cfg)).summary);
  });
}

function switchSource(id,target,version,userId) {
  if (!EVENT_SOURCES.includes(target) || !Number.isSafeInteger(Number(userId)) || Number(userId)<=0) reject(400);
  return withTransaction(async conn=>{
    const query = conn.query.bind(conn);
    const cfg = await load(query,id,true);
    if (version!==cfg.source_version || target===cfg.event_source) reject();
    return bound(query,async ()=>{
      const plan = await inspect(query,id,target,cfg);
      const result = await apply(query,id,cfg,target,plan);
      await query(`INSERT INTO notification_source_history(salon_id,user_id,previous_source,event_source,source_version,summary)
        VALUES($1,$2,$3,$4,$5,$6::jsonb)`,[id,userId,cfg.event_source,target,result.source_version,JSON.stringify(result)]);
      return result;
    });
  });
}

function changeMode(id,previous,next,write) {
  return withTransaction(async conn=>{
    const query = conn.query.bind(conn);
    const cfg = await load(query,id,true);
    if (cfg.mode!==previous) reject();
    await write(query);
    if (next==='off') {
      await query(`UPDATE notification_jobs SET status='cancelled',decision_reason='режим выключен'
        WHERE salon_id=$1 AND status='pending' AND trigger_type<>'visit_reminder'`,[id]);
      await query(`UPDATE notification_local_events SET processed_at=now(),snapshot=NULL
        WHERE salon_id=$1 AND processed_at IS NULL`,[id]);
    } else if (previous==='off') {
      await query(`UPDATE notification_jobs SET status='cancelled',decision_reason='пропущено при отключении'
        WHERE salon_id=$1 AND status='pending' AND scheduled_at<=now()`,[id]);
      const updated = await load(query,id,false);
      await bound(query,async ()=>apply(query,id,updated,updated.event_source,await inspect(query,id,updated.event_source,updated)));
    }
  });
}

const history = id => db.any(`SELECT created_at,user_id,previous_source,event_source
  FROM notification_source_history WHERE salon_id=$1 ORDER BY id DESC LIMIT 50`,[id]);
module.exports = {preview,switchSource,history,changeMode};
