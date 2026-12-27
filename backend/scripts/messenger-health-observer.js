'use strict';
// Run once per minute on an independent host using a single systemd service.
// No database, JWT, gateway or application-config dependency. Never logs URLs.
const fs = require('fs');
const { createFallback } = require('../services/messenger-health-fallback');

async function observe({ readHeartbeat, send, readState, writeState, now = Date.now, deliveryEnabled = false }) {
  const at = now();
  let state = await readState();
  let result;
  try { result = await readHeartbeat(); } catch (_) { result = null; }
  const stamp = Date.parse(result?.checkedAt);
  const disabled = result?.enabled === false;
  const healthy = result?.enabled === true && Number.isFinite(stamp) && stamp <= at + 30000 && at - stamp <= 300000;
  if (!state) state = { phase: 'healthy', since: null, lastSentAt: null };
  // Explicit disable is maintenance; do not call it a recovered connection.
  if (disabled) { await writeState({ phase: 'healthy', since: null, lastSentAt: null }); return { status: 'disabled' }; }
  if (['sending', 'unknown'].includes(state.phase) && state.event === 'recovery') {
    if (healthy) return { status: 'delivery_unknown' };
    // A subsequent outage is a new incident, not a retry of the lost recovery.
    state = { phase: 'suspect', since: at, lastSentAt: null };
  }
  const recovered = healthy && ['outage', 'unknown', 'sending'].includes(state.phase);
  if (healthy && !recovered && state.phase !== 'healthy') {
    await writeState({ phase: 'healthy', since: null, lastSentAt: null });
  }
  if (healthy && !recovered) return { status: 'healthy' };
  if (!healthy && !state.since) state.since = at;
  const knownStale = result?.enabled === true && Number.isFinite(stamp) && at - stamp > 300000;
  if (!healthy && !knownStale && at - state.since < 300000 && !state.lastSentAt) {
    await writeState({ ...state, phase: 'suspect' });
    return { status: 'confirming' };
  }
  // Unknown outcome (including crash after persisting 'sending') must not be
  // replayed blindly. A recovery produces one new, distinct summary event.
  if (!recovered && ['sending', 'unknown'].includes(state.phase)) return { status: 'delivery_unknown' };
  if (!recovered && state.lastSentAt && at - state.lastSentAt < 3600000) return { status: 'cooldown' };
  if (state.retryAt && at < state.retryAt) return { status: 'cooldown' };
  if (!deliveryEnabled) {
    await writeState({ ...state, phase: healthy ? 'healthy' : 'observing' });
    return { status: 'observation_only', healthy };
  }
  const next = { ...state, phase: 'sending', event: recovered ? 'recovery' : 'alert' };
  await writeState(next); // reserve the event before its irreversible effect
  try {
    await send(recovered
      ? '✅ Цикл контроля связи LoyalPro снова выполняется. Состояние самих мессенджеров проверяется отдельно.'
      : '⚠️ Нет свежего результата контроля связи LoyalPro более 5 минут либо backend недоступен. Проверьте сервер и планировщик. Это резервный монитор.');
    await writeState({ phase: recovered ? 'healthy' : 'outage', since: recovered ? null : state.since,
      lastSentAt: recovered ? null : at });
    return { status: recovered ? 'recovered' : 'alerted' };
  } catch (e) {
    await writeState({ ...next, phase: e?.definite === true ? 'outage' : 'unknown',
      // Definite failure retries on the next timer tick. Unknown waits for recovery.
      lastSentAt: e?.definite === true ? null : at,
      retryAt: e?.definite === true ? at + Math.max(60000,
        (e.code === 'fallback_forbidden' ? 3600 : e.retryAfterSeconds || 60) * 1000) : null });
    return { status: e?.definite === true ? 'delivery_failed' : 'delivery_unknown' };
  }
}

async function main(env = process.env) {
  const axios = require('axios');
  const url = new URL(env.MESSENGER_HEALTH_OBSERVER_URL || '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/internal/messenger-health/heartbeat') throw new Error('observer_config');
  const secret = env.MESSENGER_HEALTH_HEARTBEAT_SECRET || '';
  const statePath = env.MESSENGER_HEALTH_OBSERVER_STATE;
  if (secret.length < 32 || !statePath?.startsWith('/') || !env.TELEGRAM_API_BASE) throw new Error('observer_config');
  const settings = { salonId: Number(env.MESSENGER_HEALTH_FALLBACK_SALON_ID),
    groupId: env.MESSENGER_HEALTH_FALLBACK_GROUP_ID, topicId: env.MESSENGER_HEALTH_FALLBACK_TOPIC_ID || null,
    token: env.MESSENGER_HEALTH_FALLBACK_BOT_TOKEN };
  const fallback = createFallback({ settings, apiBase: env.TELEGRAM_API_BASE, post: axios.post });
  if (!fallback.isConfigured(settings.salonId, settings.groupId, settings.topicId)) throw new Error('observer_config');
  const result = await observe({
    deliveryEnabled: env.MESSENGER_HEALTH_OBSERVER_DELIVERY_ENABLED === 'true',
    readHeartbeat: async () => (await axios.get(url.href, { headers: { 'X-Monitor-Secret': secret }, timeout: 10000, maxRedirects: 0 })).data,
    send: text => fallback.send(settings.salonId, settings.groupId, text, settings.topicId),
    readState: async () => {
      try { return JSON.parse(await fs.promises.readFile(statePath, 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') return null; throw new Error('observer_state'); }
    },
    writeState: async state => {
      await fs.promises.writeFile(`${statePath}.next`, JSON.stringify(state), { mode: 0o600 });
      await fs.promises.rename(`${statePath}.next`, statePath);
    },
  });
  process.stdout.write(`messenger-health-observer: ${result.status}\n`);
}
if (require.main === module) main().catch(() => { process.stderr.write('messenger-health-observer: failed\n'); process.exitCode = 1; });
module.exports = { observe, main };
