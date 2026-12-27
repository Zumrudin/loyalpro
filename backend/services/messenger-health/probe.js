'use strict';

const { randomUUID } = require('crypto');
const { db, withTransaction } = require('../../db');
const gw = require('../messaging/gateway-client');
const { signal, diagnose, advance } = require('./model');
const { one, rows, lockedSettings, accounts, enqueue, closeSilently, cancelPending, HealthError } = require('./store');

async function probe(account, salonId) {
  if (!account) return signal('unknown','no_account');
  if (account.provider !== 'gateway') return signal('unknown','provider_unsupported','provider');
  try {
    return diagnose(await gw.health(account.id,salonId));
  } catch (e) {
    // A valid HTTP response specific to this account proves the gateway is reachable.
    if (e.code === 'health_unavailable') return signal('unknown','gateway_diagnostics_unavailable');
    if (e.status >= 400 && e.status < 500) return signal('unknown','diagnostics_unknown');
    return signal('unknown','gateway_unreachable');
  }
}
async function claim(salonId, manual) {
  return withTransaction(async c => {
    const s = await lockedSettings(c,salonId);
    const now = Date.now();
    if (manual && s.manual_check_at && now - s.manual_check_at < 30000) {
      throw new HealthError(429,'check_rate_limited','Проверку можно повторить через 30 секунд.');
    }
    if (s.lease_until > now || (!manual && (!s.enabled || s.next_check_at > now))) {
      if (manual) throw new HealthError(409,'check_in_progress','Проверка уже выполняется.');
      return null;
    }
    const token = randomUUID();
    await c.query(`UPDATE messenger_health_settings SET lease_token=$2,lease_until=now()+interval '40 seconds',
      manual_check_at=CASE WHEN $3 THEN now() ELSE manual_check_at END WHERE salon_id=$1`,[salonId,token,manual]);
    return { s,token, active: await accounts(c,salonId) };
  });
}
async function record(c,s,channel,account,sample,manual,now,affected = []) {
  const salon = s.salon_id;
  const state = await one(c,`SELECT * FROM messenger_health_states WHERE salon_id=$1 AND channel=$2`,[salon,channel]);
  const id = account?.id || null, provider = account?.provider || null;
  await c.query(`INSERT INTO messenger_health_states(salon_id,channel,account_id,provider,status,reason_code,source,auth_state,connection_state,checked_at,last_success_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $5='healthy' THEN $10::timestamptz END)
    ON CONFLICT(salon_id,channel) DO UPDATE SET account_id=$3,provider=$4,status=$5,reason_code=$6,source=$7,auth_state=$8,
    connection_state=$9,checked_at=$10,last_success_at=CASE WHEN $5='healthy' THEN $10::timestamptz
    WHEN messenger_health_states.account_id IS DISTINCT FROM $3 OR messenger_health_states.provider IS DISTINCT FROM $4 THEN NULL ELSE messenger_health_states.last_success_at END`,
    [salon,channel,id,provider,sample.status,sample.reasonCode,sample.source,sample.authState,sample.connectionState,new Date(now)]);
  if (manual) return;
  const replaced = state?.sample_at && (state.sample_account_id !== id || state.sample_provider !== provider);
  if (replaced) await closeSilently(c,salon,channel);
  let incident = await one(c,'SELECT * FROM messenger_health_incidents WHERE salon_id=$1 AND channel=$2 AND closed_at IS NULL',[salon,channel]);
  const step = advance(replaced ? null : state,sample,now,incident);
  await c.query(`UPDATE messenger_health_states SET sample_at=$3,sample_account_id=$4,sample_provider=$5,first_failure_at=$6,failures=$7,successes=$8 WHERE salon_id=$1 AND channel=$2`,
    [salon,channel,new Date(now),id,provider,step.since,step.failures,step.successes]);
  if (step.openNow) {
    incident = await one(c,`INSERT INTO messenger_health_incidents(salon_id,channel,reason_code,affected_channels,opened_at,next_reminder_at)
      VALUES($1,$2,$3,$4,$5,now()+interval '60 minutes') RETURNING *`,[salon,channel,sample.reasonCode,affected,step.since]);
    if (s.test_delivered_at) await enqueue(c,s,incident,'alert');
  } else if (step.closeNow) {
    await c.query('UPDATE messenger_health_incidents SET closed_at=now() WHERE salon_id=$1 AND id=$2',[salon,incident.id]);
    const sent = await one(c,`SELECT 1 FROM messenger_health_outbox WHERE salon_id=$1 AND incident_id=$2
      AND destination_version=$3 AND status='confirmed' LIMIT 1`,[salon,incident.id,s.destination_version]);
    await cancelPending(c,salon,incident.id);
    if (s.test_delivered_at) await enqueue(c,s,incident,sent ? 'recovery' : 'summary');
  } else if (incident && sample.status !== 'healthy' && sample.reasonCode !== 'gateway_blocked') {
    await c.query('UPDATE messenger_health_incidents SET reason_code=$3,affected_channels=$4 WHERE salon_id=$1 AND id=$2',
      [salon,incident.id,sample.reasonCode,affected]);
    if (s.test_delivered_at) {
      const notified = await one(c,`SELECT 1 FROM messenger_health_outbox WHERE salon_id=$1 AND incident_id=$2
        AND destination_version=$3 AND kind='alert'`,[salon,incident.id,s.destination_version]);
      if (!notified) await enqueue(c,s,incident,'alert');
    }
    if (s.test_delivered_at && incident.next_reminder_at <= now) {
      const waiting = await one(c,`SELECT 1 FROM messenger_health_outbox WHERE salon_id=$1 AND incident_id=$2
        AND destination_version=$3 AND status IN ('pending','sending','accepted') LIMIT 1`,[salon,incident.id,s.destination_version]);
      if (!waiting) {
        const n = incident.reminder_number + 1;
        await enqueue(c,s,incident,'reminder',n);
        await c.query(`UPDATE messenger_health_incidents SET reminder_number=$3,next_reminder_at=now()+interval '60 minutes' WHERE salon_id=$1 AND id=$2`,[salon,incident.id,n]);
      }
    }
  }
}
async function check(salonId, manual = false) {
  const batch = await claim(salonId,manual);
  if (!batch) return false;
  const selected = batch.s.channels;
  const measured = await Promise.all(selected.map(async channel => {
    const account = batch.active.find(a => a.channel === channel);
    return { channel,account,sample:await probe(account,salonId) };
  }));
  return withTransaction(async c => {
    const s = await lockedSettings(c,salonId);
    if (s.lease_token !== batch.token || s.version !== batch.s.version || s.lease_until <= Date.now()) return false;
    const current = await accounts(c,salonId,true);
    const now = Date.now();
    const valid = measured.filter(m => {
      const actual = current.find(a => a.channel === m.channel);
      return m.account?.id === actual?.id && m.account?.provider === actual?.provider;
    });
    const routed = valid.filter(m => m.account?.provider === 'gateway');
    const gatewayFailed = m => ['gateway_unreachable','gateway_diagnostics_unavailable'].includes(m.sample.reasonCode);
    const outage = routed.length > 0 && routed.every(gatewayFailed);
    const gatewayReason = routed.some(m => m.sample.reasonCode === 'gateway_diagnostics_unavailable') ? 'gateway_diagnostics_unavailable' : 'gateway_unreachable';
    for (const m of valid) {
      let sample = m.sample;
      if (gatewayFailed(m)) sample = signal('unknown',outage ? 'gateway_blocked' : 'diagnostics_unknown');
      await record(c,s,m.channel,m.account,sample,manual,now);
    }
    if (routed.length) {
      const sample = outage ? signal('unknown',gatewayReason) : signal('healthy','connected');
      await record(c,s,'gateway',null,sample,manual,now,routed.map(m => m.channel));
    } else if (valid.length === selected.length && !manual) {
      await closeSilently(c,salonId,'gateway');
      await c.query(`UPDATE messenger_health_states SET status='unknown',reason_code='diagnostics_unknown',checked_at=NULL,
        sample_at=NULL,successes=0,failures=0 WHERE salon_id=$1 AND channel='gateway'`,[salonId]);
    }
    // Leave headroom for the bounded request inside the one-minute cron interval.
    await c.query(`UPDATE messenger_health_settings SET lease_token=NULL,lease_until=NULL,
      next_check_at=CASE WHEN $2 THEN next_check_at ELSE now()+interval '45 seconds' END,
      heartbeat_at=CASE WHEN $2 THEN heartbeat_at ELSE now() END WHERE salon_id=$1`,[salonId,manual]);
    return true;
  });
}
async function scheduledSalons() {
  return rows(db,`SELECT s.salon_id FROM messenger_health_settings s JOIN salons t ON t.id=s.salon_id WHERE s.enabled AND t.is_active ORDER BY s.salon_id`,[]);
}
module.exports = { probe, check, scheduledSalons };
