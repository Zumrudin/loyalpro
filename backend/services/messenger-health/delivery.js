'use strict';

const { randomUUID } = require('crypto');
const { db, withTransaction } = require('../../db');
const gw = require('../messaging/gateway-client');
const fallback = require('../messenger-health-fallback');
const { message } = require('./model');
const { probe } = require('./probe');
const { limits, HealthError, one, rows, lockedSettings, enqueue, accounts, bad } = require('./store');

function canDeliver() { return limits().enabled && limits().deliveryEnabled; }
function retry(attempt, reasonCode, minimum = 0) {
  const delay = [60,300,900][attempt - 1] || 3600;
  return { status:'pending',reasonCode,seconds:Math.max(delay,minimum) };
}
async function test(salonId, route, destinationVersion) {
  if (!['mila','backup'].includes(route)) throw bad();
  if (!canDeliver()) throw new HealthError(503,'delivery_disabled','Служебная отправка выключена на сервере.');
  const event = await withTransaction(async c => {
    const s = await lockedSettings(c,salonId);
    if (String(destinationVersion) !== String(s.destination_version)) throw new HealthError(409,'settings_changed','Назначение изменилось. Обновите страницу и подтвердите тест.');
    if (!s.verified_at || !s.sender_account_id || !s.group_id) throw new HealthError(409,'group_unverified','Сначала сохраните проверенное назначение.');
    if (route === 'backup' && !fallback.isConfigured(salonId,s.group_id,s.topic_id)) throw bad();
    if (s.manual_test_at && Date.now() - s.manual_test_at < 60000) throw new HealthError(429,'test_rate_limited','Повторная отправка теста доступна через минуту.');
    const waiting = await one(c,`SELECT 1 FROM messenger_health_outbox WHERE salon_id=$1 AND kind='test' AND route=$2
      AND destination_version=$3 AND status IN ('pending','sending','accepted') LIMIT 1`,[salonId,route,s.destination_version]);
    if (waiting) throw new HealthError(409,'test_in_progress','Предыдущая тестовая отправка ещё выполняется.');
    await c.query('UPDATE messenger_health_settings SET manual_test_at=now() WHERE salon_id=$1',[salonId]);
    return enqueue(c,s,null,'test',0,route);
  });
  await processOne(salonId,event.id);
}

async function claim(salonId, id) {
  return withTransaction(async c => {
    await lockedSettings(c,salonId);
    // Once a send was dispatched, losing its result must never make it eligible to send again.
    await c.query(`UPDATE messenger_health_outbox SET status='unknown',reason_code='delivery_unknown',updated_at=now(),
      lease_until=NULL,lease_token=NULL WHERE salon_id=$1 AND status='sending' AND lease_until<=now()`,[salonId]);
    const event = await one(c,`SELECT * FROM messenger_health_outbox WHERE salon_id=$1 AND ($2::bigint IS NULL OR id=$2)
      AND status IN ('pending','accepted') AND due_at<=now() AND (lease_until IS NULL OR lease_until<=now())
      ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[salonId,id || null]);
    if (!event) return null;
    const token = randomUUID();
    await c.query(`UPDATE messenger_health_outbox SET lease_token=$3,lease_until=now()+interval '120 seconds',
      status=CASE WHEN status='pending' THEN 'sending' ELSE status END,updated_at=now()
      WHERE salon_id=$1 AND id=$2`,[salonId,event.id,token]);
    return {event,token};
  });
}

async function poll(salonId,event) {
  let result;
  try { result = await gw.groupDeliveryStatus(event.sender_account_id,event.delivery_id,salonId); }
  catch { /* A failed status query can be repeated without sending. */ }
  if (result?.status === 'confirmed') return {status:'confirmed'};
  if (result?.status === 'failed') return {status:'failed',reasonCode:'delivery_rejected'};
  if (event.poll_count >= 9) return {status:'unknown',reasonCode:'delivery_unknown'};
  return {status:'accepted',seconds:60,reasonCode:'awaiting_confirmation'};
}

async function viaBackup(salonId,event,text) {
  try {
    const r = await fallback.send(salonId,event.group_id,text,event.topic_id);
    if (r?.status === 'confirmed') return {status:'confirmed',deliveryId:r.id,route:'backup'};
    return {status:'unknown',reasonCode:'delivery_unknown',route:'backup'};
  } catch (e) {
    if (e.code === 'fallback_forbidden') return {status:'failed',reasonCode:'group_forbidden',route:'backup'};
    if (e.definite === true) return {...retry(event.attempts+1,'backup_unavailable',e.retryAfterSeconds),route:'backup'};
    return {status:'unknown',reasonCode:'delivery_unknown',route:'backup'};
  }
}
const backupReady = (s,e) => e.kind !== 'test' && s.backup_enabled && s.backup_test_delivered_at &&
  fallback.isConfigured(s.salon_id,s.group_id,s.topic_id);

async function dispatch(c,s,event,incident) {
  const salonId = s.salon_id;
  if (!canDeliver() || s.destination_version !== event.destination_version || !s.verified_at ||
      (event.kind !== 'test' && (!s.enabled || !s.test_delivered_at))) return {status:'cancelled'};
  const activeAccounts = await accounts(c,salonId,true);
  if (incident) {
    const alarm = ['alert','reminder'].includes(event.kind);
    if (incident.closed_at && alarm) return {status:'cancelled'};
    if (alarm && incident.channel === 'gateway') {
      const samples = await rows(c,`SELECT channel,sample_account_id,sample_provider FROM messenger_health_states
        WHERE salon_id=$1 AND channel=ANY($2)`,[salonId,incident.affected_channels]);
      const routesChanged = incident.affected_channels.some(ch => {
        const current = activeAccounts.find(a => a.channel === ch);
        const sample = samples.find(r => r.channel === ch);
        return !s.channels.includes(ch) || current?.provider !== 'gateway' || sample?.sample_provider !== 'gateway' ||
          current.id !== sample.sample_account_id;
      });
      // The next scheduled probe updates affected_channels or closes the
      // aggregate incident. A replacement route may still need the same alert.
      if (routesChanged) return {status:'pending',seconds:60,reasonCode:'awaiting_fresh_probe',deferred:true};
    }
    if (alarm && incident.channel !== 'gateway') {
      const sample = await one(c,`SELECT sample_account_id,sample_provider,reason_code FROM messenger_health_states
        WHERE salon_id=$1 AND channel=$2`,[salonId,incident.channel]);
      const current = activeAccounts.find(a => a.channel === incident.channel);
      if (!sample || sample.sample_account_id !== (current?.id ?? null) || sample.sample_provider !== (current?.provider ?? null)) {
        return {status:'cancelled',reasonCode:'account_changed'};
      }
      if (sample.reason_code === 'gateway_blocked') return {status:'pending',seconds:60,reasonCode:'gateway_blocked',deferred:true};
    }
    if (incident.closed_at && ['summary','recovery'].includes(event.kind)) {
      const prior = await rows(c,`SELECT status FROM messenger_health_outbox WHERE salon_id=$1 AND incident_id=$2
        AND destination_version=$3 AND kind IN ('alert','reminder')`,[salonId,incident.id,event.destination_version]);
      if (prior.some(p => ['accepted','sending'].includes(p.status))) {
        return {status:'pending',seconds:60,reasonCode:'awaiting_prior_delivery',deferred:true};
      }
      // A provider may confirm the alarm after the second successful probe.
      // Report the final type in history as well as in the service message.
      const kind = prior.some(p => p.status === 'confirmed') ? 'recovery' : 'summary';
      if (event.kind !== kind) {
        await c.query('UPDATE messenger_health_outbox SET kind=$3 WHERE salon_id=$1 AND id=$2',[salonId,event.id,kind]);
        event.kind = kind;
      }
    }
    const channel = await one(c,`SELECT paused_until FROM messenger_health_states WHERE salon_id=$1 AND channel=$2`,[salonId,incident.channel]);
    let until = channel?.paused_until;
    if (incident.channel === 'gateway' && incident.affected_channels.length) {
      const paused = await rows(c,`SELECT paused_until FROM messenger_health_states WHERE salon_id=$1 AND channel=ANY($2)
        AND paused_until>now() ORDER BY paused_until`,[salonId,incident.affected_channels]);
      if (paused.length === incident.affected_channels.length && (!until || until < paused[0].paused_until)) until = paused[0].paused_until;
    }
    if (until > Date.now()) return {status:'pending',seconds:Math.ceil((until-Date.now())/1000),reasonCode:'paused',deferred:true};
  }
  const text = message(salonId,event,incident);
  if (event.route === 'backup' && (event.kind === 'test' || backupReady(s,event))) return viaBackup(salonId,event,text);
  const active = activeAccounts.find(a => a.id === s.sender_account_id && a.channel === 'tdlib' && a.provider === 'gateway');
  const diagnosis = active && await probe(active,salonId);
  if (diagnosis?.status !== 'healthy') {
    if (backupReady(s,event)) return viaBackup(salonId,event,text);
    return retry(event.attempts+1,'sender_unavailable');
  }
  try {
    const r = await gw.sendGroup(active.id,s.group_id,s.topic_id,text,salonId);
    if (/^g\d{1,20}$/.test(r?.deliveryId || '')) return {status:'accepted',deliveryId:r.deliveryId,seconds:10,route:'mila'};
    return {status:'unknown',reasonCode:'delivery_unknown'};
  } catch (e) {
    if (['group_forbidden','sender_unavailable'].includes(e.code)) {
      if (backupReady(s,event)) return viaBackup(salonId,event,text);
      if (e.code === 'sender_unavailable') return retry(event.attempts+1,e.code);
      return {status:'failed',reasonCode:e.code};
    }
    return {status:'unknown',reasonCode:'delivery_unknown'};
  }
}
async function settle(c,s,event,outcome) {
  const salonId = s.salon_id;
  const polling = event.status === 'accepted';
  // Only a definite non-delivery may move to the backup path. Polls retain
  // the original delivery ID for all unknown/accepted outcomes.
  if (polling && outcome.status === 'failed' && backupReady(s,event) &&
      s.enabled && s.destination_version === event.destination_version) {
    outcome = {status:'pending',route:'backup',reasonCode:'primary_rejected'};
  }
  await c.query(`UPDATE messenger_health_outbox SET status=$3,route=COALESCE($4,route),reason_code=$5,
    delivery_id=CASE WHEN $3='pending' THEN NULL ELSE COALESCE($6,delivery_id) END,attempts=attempts+$7,poll_count=poll_count+$8,
    lease_token=NULL,lease_until=NULL,due_at=now()+$9*interval '1 second',updated_at=now() WHERE salon_id=$1 AND id=$2`,
    [salonId,event.id,outcome.status,outcome.route || null,outcome.reasonCode || null,outcome.deliveryId || null,
      polling || outcome.deferred ? 0 : 1,polling ? 1 : 0,outcome.seconds || 0]);
  if (event.incident_id && ['alert','reminder'].includes(event.kind) &&
      (outcome.status === 'confirmed' || (!polling && outcome.status === 'accepted'))) {
    // A delayed first send or reminder starts a fresh quiet hour at transport
    // acceptance; an old queue deadline must not trigger a burst on recovery.
    await c.query(`UPDATE messenger_health_incidents SET next_reminder_at=GREATEST(next_reminder_at,now()+interval '1 hour')
      WHERE salon_id=$1 AND id=$2 AND closed_at IS NULL`,[salonId,event.incident_id]);
  }
  if (event.kind === 'test' && outcome.status === 'confirmed' && event.destination_version === s.destination_version) {
    const backup = event.route === 'backup';
    const updated = await one(c,`UPDATE messenger_health_settings SET
      test_delivered_at=CASE WHEN $2 THEN test_delivered_at ELSE now() END,
      backup_test_delivered_at=CASE WHEN $2 THEN now() ELSE backup_test_delivered_at END WHERE salon_id=$1 RETURNING *`,[salonId,backup]);
    if (!backup && !s.test_delivered_at && s.enabled) {
      for (const inc of await rows(c,'SELECT id FROM messenger_health_incidents WHERE salon_id=$1 AND closed_at IS NULL',[salonId])) {
        await enqueue(c,updated,inc,'alert');
      }
    }
  }
}
async function processOne(salonId,id) {
  if (!canDeliver()) return false;
  const claimed = await claim(salonId,id);
  if (!claimed) return false;
  const { event,token } = claimed;
  // Durable "sending" precedes the network operation. Serialize destination
  // edits, pause, incident closure and dispatch until the bounded request ends.
  await withTransaction(async c => {
    const s = await lockedSettings(c,salonId);
    const current = await one(c,`SELECT lease_token FROM messenger_health_outbox WHERE salon_id=$1 AND id=$2 FOR UPDATE`,[salonId,event.id]);
    if (current?.lease_token !== token) return;
    const incident = event.incident_id && await one(c,'SELECT * FROM messenger_health_incidents WHERE salon_id=$1 AND id=$2',[salonId,event.incident_id]);
    const outcome = event.status === 'accepted' ? await poll(salonId,event) : await dispatch(c,s,event,incident);
    await settle(c,s,event,outcome);
  });
  return true;
}
async function deliverySalons() {
  return rows(db,`SELECT s.salon_id FROM messenger_health_settings s JOIN salons t ON t.id=s.salon_id WHERE t.is_active AND EXISTS (SELECT 1 FROM messenger_health_outbox o
    WHERE o.salon_id=s.salon_id AND o.status IN ('pending','accepted','sending') AND o.due_at<=now())
    ORDER BY s.salon_id`,[]);
}
module.exports = { test, processOne, deliverySalons, canDeliver };
