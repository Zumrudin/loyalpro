'use strict';

const { CHANNELS } = require('./model');
const config = require('../../config');
const fallback = require('../messenger-health-fallback');
const { db, withTransaction } = require('../../db');
const gw = require('../messaging/gateway-client');

class HealthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = () => new HealthError(400, 'invalid_input', 'Проверьте параметры контроля связи.');
const changed = () => new HealthError(409, 'settings_changed', 'Настройки изменились. Обновите страницу.');
const limits = () => config.MESSENGER_HEALTH || {};
const rows = async (client, sql, args) => (await client.query(sql, args)).rows;
const one = async (client, sql, args) => (await rows(client, sql, args))[0];

async function lockedSettings(client, salonId) {
  await client.query('INSERT INTO messenger_health_settings(salon_id) VALUES($1) ON CONFLICT DO NOTHING', [salonId]);
  return one(client, 'SELECT * FROM messenger_health_settings WHERE salon_id=$1 FOR UPDATE', [salonId]);
}
async function accounts(client, salonId, lock = false) {
  return rows(client, `SELECT id,channel,provider FROM messenger_accounts WHERE salon_id=$1
    AND status='active' AND channel=ANY($2::text[]) ORDER BY channel` + (lock ? ' FOR SHARE' : ''), [salonId, CHANNELS]);
}
function asSettings(s = {}) {
  return { enabled: !!s.enabled, channels: s.channels || CHANNELS, destinationVersion: String(s.destination_version || 1), senderAccountId: s.sender_account_id ?? null,
    groupId: s.group_id ?? null, topicId: s.topic_id ?? null, backupEnabled: !!s.backup_enabled,
    verifiedAt: s.verified_at || null, testDeliveredAt: s.test_delivered_at || null, backupTestDeliveredAt: s.backup_test_delivered_at || null };
}
async function snapshot(salonId, role = 'owner') {
  const [s, active, states, incidents, deliveries, latest] = await Promise.all([
    one(db, 'SELECT * FROM messenger_health_settings WHERE salon_id=$1', [salonId]),
    accounts(db, salonId), rows(db, 'SELECT * FROM messenger_health_states WHERE salon_id=$1', [salonId]),
    rows(db, `SELECT id,channel,reason_code AS "reasonCode",affected_channels AS "affectedChannels",opened_at AS "openedAt",closed_at AS "closedAt"
      FROM messenger_health_incidents WHERE salon_id=$1 ORDER BY (closed_at IS NULL) DESC,id DESC LIMIT 30`, [salonId]),
    rows(db, `SELECT id,kind,status,reason_code AS "reasonCode",updated_at AS "updatedAt",route,destination_version
      FROM messenger_health_outbox WHERE salon_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 20`, [salonId]),
    one(db, "SELECT max(updated_at) AS at FROM messenger_health_outbox WHERE salon_id=$1 AND status='confirmed'", [salonId])
  ]);
  const settings = asSettings(s);
  const channels = states.some(r => r.channel === 'gateway') ? [...CHANNELS, 'gateway'] : CHANNELS;
  const visible = role === 'owner' ? settings : { enabled:settings.enabled,channels:settings.channels,backupEnabled:settings.backupEnabled,testDeliveredAt:settings.testDeliveredAt,backupTestDeliveredAt:settings.backupTestDeliveredAt };
  return { settings:visible, system: { enabled: !!limits().enabled, deliveryEnabled: !!limits().deliveryEnabled, topicSupported: true,
    backupAvailable: fallback.isConfigured(salonId, settings.groupId, settings.topicId),
    heartbeatAt: s?.heartbeat_at || null, lastDeliveredAt: latest?.at || null },
  senders: role === 'owner' ? active.filter(a => a.channel === 'tdlib' && a.provider === 'gateway') : [],
  states: channels.map(channel => {
    const account = active.find(a => a.channel === channel);
    const state = states.find(r => r.channel === channel);
    const stale = channel !== 'gateway' && ((account?.id ?? null) !== (state?.account_id ?? null) || (account?.provider ?? null) !== (state?.provider ?? null));
    const sample = stale ? {} : state || {};
    const expired = sample.checked_at && Date.now() - sample.checked_at > 150000;
    return { channel, accountId: account?.id || null, provider: account?.provider || null, status: expired ? 'unknown' : sample.status || 'unknown',
      reasonCode: expired ? 'stale_check' : sample.reason_code || (!account && channel !== 'gateway' ? 'no_account' : 'diagnostics_unknown'),
      source: sample.source || null, authState: sample.auth_state || null, connectionState: sample.connection_state || null,
      checkedAt: sample.checked_at || null, lastSuccessAt: sample.last_success_at || null, pausedUntil: state?.paused_until || null };
  }), incidents, deliveries:deliveries.map(({destination_version,...event}) => ({...event,currentDestination:destination_version === s?.destination_version})) };
}

function validateSettings(b) {
  if (!b || typeof b.enabled !== 'boolean' || typeof b.backupEnabled !== 'boolean' ||
      !Array.isArray(b.channels) || b.channels.length > 3 || !b.channels.every(c => CHANNELS.includes(c)) ||
      (b.enabled && !b.channels.length)) throw bad();
  const numericId = v => ['string','number'].includes(typeof v) && /^[1-9]\d{0,9}$/.test(String(v));
  if ((b.senderAccountId != null && !numericId(b.senderAccountId)) || (b.topicId != null && !numericId(b.topicId))) throw bad();
  const sender = b.senderAccountId == null ? null : Number(b.senderAccountId);
  const group = b.groupId ?? null;
  const topic = b.topicId == null ? null : Number(b.topicId);
  if ((sender !== null && (!Number.isSafeInteger(sender) || sender < 1 || sender > 2147483647)) ||
      (group !== null && (typeof group !== 'string' || !/^-[1-9]\d{0,15}$/.test(group) || !Number.isSafeInteger(Number(group)))) ||
      (sender === null) !== (group === null) ||
      (topic !== null && (!group || !Number.isInteger(topic) || topic <= 0 || topic > 2147483647)) ||
      (b.backupEnabled && !group)) throw bad();
  return { sender, group, topic, channels: CHANNELS.filter(c => b.channels.includes(c)), enabled:b.enabled, backup:b.backupEnabled };
}
function matches(s, b) {
  return s.sender_account_id === b.sender && s.group_id === b.group && s.topic_id === b.topic;
}
async function enqueue(client, s, incident, kind, number = 0, route = 'mila') {
  if (!s.sender_account_id || !s.group_id || (kind !== 'test' && (!s.enabled || !s.test_delivered_at || !limits().deliveryEnabled))) return;
  return one(client, `INSERT INTO messenger_health_outbox
    (salon_id,incident_id,kind,reminder_number,destination_version,sender_account_id,group_id,topic_id,route)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
    [s.salon_id, incident?.id || null, kind, number, s.destination_version, s.sender_account_id, s.group_id, s.topic_id, route]);
}
async function cancelPending(client, salonId, incidentId) {
  await client.query(`UPDATE messenger_health_outbox SET status='cancelled',updated_at=now()
    WHERE salon_id=$1 AND incident_id=$2 AND status='pending'`, [salonId, incidentId]);
}
async function closeSilently(client, salonId, channel) {
  const incident = await one(client, `UPDATE messenger_health_incidents SET closed_at=now()
    WHERE salon_id=$1 AND channel=$2 AND closed_at IS NULL RETURNING id`, [salonId, channel]);
  if (incident) await cancelPending(client, salonId, incident.id);
}
async function save(salonId, body) {
  const b = validateSettings(body);
  const old = await withTransaction(c => lockedSettings(c,salonId));
  const rebinding = !matches(old,b);
  const needsVerify = b.sender && (rebinding || !old.verified_at || (b.enabled && !old.enabled));
  if (needsVerify) {
    if (!(await accounts(db,salonId)).some(a => a.id === b.sender && a.channel === 'tdlib' && a.provider === 'gateway')) throw bad();
    let verified;
    try { verified = await gw.verifyGroup(b.sender,b.group,b.topic,salonId); } catch { /* safe response below */ }
    if (verified?.verified !== true) {
      if (verified?.reasonCode === 'topic_required') throw new HealthError(422,'topic_required','Укажите номер темы этой группы.');
      if (verified?.reasonCode === 'topic_unavailable') throw new HealthError(422,'topic_unavailable','Тема недоступна. Проверьте номер темы и права отправителя.');
      throw new HealthError(422,'group_unverified','Не подтверждён доступ отправителя к группе или теме.');
    }
  }
  if (b.backup && (rebinding || !old.backup_enabled || (b.enabled && !old.enabled))) {
    let verified;
    try { verified = await fallback.verifyDestination(salonId,b.group,b.topic); } catch { /* safe response below */ }
    if (!verified?.ok) throw new HealthError(422,'backup_unverified','Не подтверждён доступ резервного бота к назначению.');
  }
  await withTransaction(async c => {
    const s = await lockedSettings(c,salonId);
    if (s.version !== old.version) throw changed();
    if (needsVerify && !(await accounts(c,salonId,true)).some(a => a.id === b.sender && a.channel === 'tdlib' && a.provider === 'gateway')) throw changed();
    if (b.enabled && !s.enabled && limits().deliveryEnabled && (rebinding || !s.test_delivered_at)) {
      throw new HealthError(409,'test_required','Сначала сохраните назначение и подтвердите доставку теста.');
    }
    await c.query(`UPDATE messenger_health_settings SET enabled=$2,channels=$3,sender_account_id=$4,
      group_id=$5,topic_id=$6,backup_enabled=$7,version=version+1,
      destination_version=destination_version+(CASE WHEN $8 THEN 1 ELSE 0 END), verified_at=CASE WHEN $9 THEN now() WHEN $8 THEN NULL ELSE verified_at END,
      test_delivered_at=CASE WHEN $8 THEN NULL ELSE test_delivered_at END,
      backup_test_delivered_at=CASE WHEN $8 OR NOT $7 THEN NULL ELSE backup_test_delivered_at END,
      lease_token=NULL,lease_until=NULL,next_check_at=CASE WHEN enabled IS DISTINCT FROM $2 THEN NULL ELSE next_check_at END WHERE salon_id=$1 RETURNING *`,
      [salonId,b.enabled,b.channels,b.sender,b.group,b.topic,b.backup,rebinding,!!needsVerify]);
    if (rebinding || !b.enabled) await c.query(`UPDATE messenger_health_outbox SET status='cancelled',updated_at=now()
      WHERE salon_id=$1 AND status='pending' AND ($2 OR kind <> 'test')`,[salonId,rebinding]);
    for (const channel of [...CHANNELS, 'gateway']) {
      if (!b.enabled || (channel !== 'gateway' && !b.channels.includes(channel))) {
        await closeSilently(c,salonId,channel);
        await c.query('UPDATE messenger_health_states SET successes=0,failures=0,first_failure_at=NULL,sample_at=NULL WHERE salon_id=$1 AND channel=$2', [salonId,channel]);
      }
    }
  });
}
async function pause(salonId, actor, body) {
  const channel = body?.channel, minutes = body?.minutes ?? 30;
  if (![...CHANNELS,'gateway'].includes(channel) || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw bad();
  await withTransaction(async c => {
    await lockedSettings(c,salonId);
    const s = await one(c,`INSERT INTO messenger_health_states(salon_id,channel,paused_until)
      VALUES($1,$2,CASE WHEN $3::integer>0 THEN now()+$3*interval '1 minute' END)
      ON CONFLICT(salon_id,channel) DO UPDATE SET paused_until=excluded.paused_until RETURNING paused_until`,[salonId,channel,minutes]);
    // Re-evaluate deferred events when a pause is shortened or lifted.
    await c.query(`UPDATE messenger_health_outbox o SET due_at=now() FROM messenger_health_incidents i
      WHERE o.salon_id=$1 AND i.salon_id=$1 AND o.incident_id=i.id AND (i.channel=$2 OR i.channel='gateway')
        AND o.status='pending' AND o.reason_code='paused'`,[salonId,channel]);
    await c.query('INSERT INTO messenger_health_pause_audit(salon_id,channel,actor_id,paused_until) VALUES($1,$2,$3,$4)',[salonId,channel,actor,s.paused_until]);
  });
}
async function getHeartbeat(salonId) {
  const s = await one(db,'SELECT (h.enabled AND s.is_active) AS enabled,h.heartbeat_at FROM messenger_health_settings h JOIN salons s ON s.id=h.salon_id WHERE h.salon_id=$1',[salonId]);
  return { enabled: !!s?.enabled, checkedAt: s?.heartbeat_at || null };
}
module.exports = { HealthError, bad, limits, one, rows, lockedSettings, accounts, snapshot, save, enqueue, cancelPending, closeSilently, pause, getHeartbeat };
