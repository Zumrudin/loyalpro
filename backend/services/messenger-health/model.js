'use strict';

const CHANNELS = ['tdlib', 'whatsapp', 'max'];
const LABEL = { tdlib: 'Telegram', whatsapp: 'WhatsApp', max: 'MAX', gateway: 'Шлюз мессенджеров' };
const AUTH_REQUIRED = ['wait_qr', 'wait_phone', 'wait_code', 'wait_password', 'logged_out'];
const AUTH = [...AUTH_REQUIRED, 'ready', 'starting', 'error', 'unknown'];
const CONNECTIONS = ['connected', 'disconnected', 'connecting', 'unknown'];
const MINUTE = 60000;

function signal(status, reasonCode, source = 'monitor', authState = null, connectionState = null) {
  return { status, reasonCode, source, authState, connectionState };
}

function diagnose(snapshot, now = Date.now()) {
  if (snapshot?.runtimePresent === false && snapshot.source === 'database') {
    return signal('unknown', 'runtime_missing', 'database');
  }
  if (snapshot?.source !== 'runtime' || snapshot.runtimePresent !== true) return signal('unknown', 'diagnostics_unknown');
  const age = now - Date.parse(snapshot.checkedAt);
  if (!Number.isFinite(age) || age > 2 * MINUTE || age < -MINUTE) return signal('unknown', 'diagnostics_unknown');
  const auth = AUTH.includes(snapshot.authState) ? snapshot.authState : 'unknown';
  const conn = CONNECTIONS.includes(snapshot.connectionState) ? snapshot.connectionState : 'unknown';
  if (AUTH_REQUIRED.includes(auth)) return signal('unavailable', 'auth_required', 'runtime', auth, conn);
  if (snapshot.reasonCode === 'transport_stale') return signal('unknown','transport_stale','runtime',auth,'unknown');
  if (conn === 'disconnected' || conn === 'connecting') return signal('unavailable', 'connection_' + conn, 'runtime', auth, conn);
  if (auth === 'ready' && conn === 'connected') return signal('healthy', 'connected', 'runtime', auth, conn);
  return signal('unknown', 'diagnostics_unknown', 'runtime', auth, conn);
}

// A common transport outage contributes to the gateway streak alone. Channel
// counters start fresh after it, preserving any pre-existing open incidents.
function advance(state, sample, now, open) {
  const previous = state?.sample_at && new Date(state.sample_at).getTime();
  const consecutive = previous && now - previous <= 150000 && now > previous;
  const healthy = sample.status === 'healthy';
  const blocked = sample.reasonCode === 'gateway_blocked';
  const failures = healthy || blocked ? 0 : 1 + (consecutive ? state.failures : 0);
  const successes = healthy ? 1 + (consecutive ? state.successes : 0) : 0;
  const since = failures ? (failures > 1 && state.first_failure_at || new Date(now)) : null;
  const openNow = !open && !blocked && (failures >= 3 || sample.reasonCode === 'auth_required');
  return { failures, successes, since, openNow, closeNow: !!open && successes >= 2 };
}

const DESCRIPTION = {
  auth_required: 'Сессия завершена. Откройте подключения мессенджеров и повторите вход.',
  no_account: 'У канала нет активного аккаунта. Проверьте выбранный аккаунт.',
  provider_unsupported: 'Провайдер не поддерживает проверку связи. Проверьте состояние у провайдера.',
  gateway_unreachable: 'Не удалось связаться со шлюзом. Проверьте доступность шлюза.',
  gateway_diagnostics_unavailable: 'Шлюз отвечает, но диагностика недоступна. Проверьте состояние шлюза.',
  transport_stale: 'Нет свежего подтверждения транспорта. Проверьте подключение аккаунта.',
  runtime_missing: 'Живой клиент не обнаружен. Проверьте подключение аккаунта.',
  connection_disconnected: 'Связь отсутствует. Проверьте подключение аккаунта.',
  connection_connecting: 'Переподключение продолжается. Проверьте соединение.',
  diagnostics_unknown: 'Не удалось проверить связь. Откройте раздел подключения мессенджеров.'
};
function message(salonId, event, incident) {
  const heading = 'Мила · связь мессенджеров · филиал №' + salonId;
  if (event.kind === 'test') return heading + '\nПроверка служебных уведомлений.';
  const start = new Date(incident.opened_at);
  const stamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day:'2-digit', month:'2-digit',hour:'2-digit', minute:'2-digit' }).format(start);
  const channels = (incident.affected_channels || []).map(c => LABEL[c]).filter(Boolean);
  const channel = LABEL[incident.channel] + (channels.length ? ' (' + channels.join(', ') + ')' : '');
  const ref = 'Инцидент №' + incident.id + '. Начало ' + stamp + ' МСК.';
  if (incident.closed_at) {
    const minutes = Math.max(1, Math.round((new Date(incident.closed_at) - start) / MINUTE));
    if (event.kind === 'summary') return heading + '\nНаблюдался сбой. ' + channel + ' восстановлен. Длительность ' + minutes + ' мин. ' + ref;
    return heading + '\n✅ ' + channel + ' снова на связи. Две успешные проверки. Длительность ' + minutes + ' мин. ' + ref;
  }
  const minutes = Math.max(1, Math.round((Date.now() - start) / MINUTE));
  return heading + '\n⚠️ ' + channel + '. ' + (DESCRIPTION[incident.reason_code] || DESCRIPTION.diagnostics_unknown) + ' Наблюдается ' + minutes + ' мин. ' + ref;
}

module.exports = { CHANNELS, MINUTE, signal, diagnose, advance, message };
