'use strict';

// Independent Bot API transport. No app DB or gateway dependency; can also run
// on the observer host. Never propagate Axios errors (they contain bot URLs).
function failure(code, definite = true, retryAfterSeconds) {
  const e = new Error(code);
  e.code = code; e.definite = definite;
  if (retryAfterSeconds) e.retryAfterSeconds = retryAfterSeconds;
  return e;
}

function createFallback({ settings = {}, apiBase, post } = {}) {
  const isConfigured = (salonId, groupId, topicId = null) => Number.isSafeInteger(Number(salonId)) && Number(salonId) > 0
    && Number(settings.salonId) === Number(salonId)
    && /^-[1-9]\d{0,18}$/.test(String(groupId)) && String(settings.groupId) === String(groupId)
    && String(settings.topicId || '') === String(topicId || '')
    && (!topicId || (Number.isSafeInteger(Number(topicId)) && Number(topicId) > 0))
    && typeof settings.token === 'string' && settings.token.length > 0
    && typeof apiBase === 'string' && apiBase.length > 0;

  async function call(method, payload, sending = false) {
    let response;
    try {
      response = await post(`${apiBase.replace(/\/+$/, '')}/bot${settings.token}/${method}`, payload,
        { timeout: 8000, maxRedirects: 0 });
    } catch (e) {
      const status = Number(e?.response?.status);
      const errorBody = e?.response?.data;
      const botRejected = errorBody?.ok === false && [400, 401, 403, 404, 429].includes(errorBody.error_code);
      if (botRejected && errorBody.error_code === 429) throw failure('fallback_rate_limited', true,
        Math.min(86400, Math.max(1, Number(e?.response?.data?.parameters?.retry_after) || 60)));
      if (botRejected || (!sending && status >= 400 && status < 500)) throw failure('fallback_forbidden');
      throw failure(sending ? 'fallback_unknown' : 'fallback_unavailable', !sending);
    }
    const body = response?.data;
    if (!body?.ok) {
      if (body?.ok === false && body.error_code === 429) throw failure('fallback_rate_limited', true,
        Math.min(86400, Math.max(1, Number(body.parameters?.retry_after) || 60)));
      if (body?.ok === false && [400, 401, 403, 404].includes(body.error_code)) throw failure('fallback_forbidden');
      throw failure(sending ? 'fallback_unknown' : 'fallback_unavailable', !sending);
    }
    return body.result;
  }

  async function verifyDestination(salonId, groupId, topicId = null) {
    if (!isConfigured(salonId, groupId, topicId)) throw failure('fallback_unavailable');
    const me = await call('getMe', {});
    if (!me?.id || me.is_bot !== true) throw failure('fallback_forbidden');
    const chat = await call('getChat', { chat_id: String(groupId) });
    if (!['group', 'supergroup'].includes(chat?.type) || String(chat.id) !== String(groupId)) throw failure('fallback_forbidden');
    if (topicId && !chat.is_forum) throw failure('fallback_forbidden');
    const member = await call('getChatMember', { chat_id: String(groupId), user_id: me.id });
    const privileged = ['creator', 'administrator'].includes(member?.status);
    const allowedMember = member?.status === 'member' && chat.permissions?.can_send_messages === true;
    const allowedRestricted = member?.status === 'restricted' && member.is_member === true && member.can_send_messages === true;
    if (!privileged && !allowedMember && !allowedRestricted) throw failure('fallback_forbidden');
    return { ok: true };
  }

  async function send(salonId, groupId, text, topicId = null) {
    if (typeof text !== 'string' || !text.trim() || text.length > 3500) throw failure('fallback_invalid_text');
    await verifyDestination(salonId, groupId, topicId);
    const result = await call('sendMessage', { chat_id: String(groupId),
      text: `Резервное служебное уведомление LoyalPro\n${text}`, link_preview_options: { is_disabled: true },
      ...(topicId ? { message_thread_id: Number(topicId) } : {}) }, true);
    if (!result?.message_id || String(result.chat?.id) !== String(groupId)) throw failure('fallback_unknown', false);
    return { status: 'confirmed', id: String(result.message_id) };
  }
  return { isConfigured, verifyDestination, send };
}

let singleton;
function instance() {
  if (!singleton) {
    const config = require('../config');
    singleton = createFallback({ settings: config.MESSENGER_HEALTH_FALLBACK,
      apiBase: config.TELEGRAM_API_BASE, post: require('axios').post });
  }
  return singleton;
}
module.exports = { createFallback,
  isConfigured: (...args) => instance().isConfigured(...args),
  verifyDestination: (...args) => instance().verifyDestination(...args),
  send: (...args) => instance().send(...args) };
