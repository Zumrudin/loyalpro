'use strict';
// Внутренний API шлюза (gateway/server.js, /internal/*). Секрет — заголовок
// X-Gateway-Secret. Контракт:
//   POST /internal/accounts/:id/start  → {authState}
//   POST /internal/accounts/:id/auth   body {phone}|{code}|{password} → {authState, error}
//   GET  /internal/accounts/:id/status → {authState, phone, displayName, error}
//   POST /internal/accounts/:id/logout → {ok:true}
// authState: starting|wait_phone|wait_code|wait_password|ready|logged_out|error
// Мониторинг передаёт X-Gateway-Salon-Id из авторизованной настройки филиала.
const axios = require('axios');
const config = require('../../config');

const DIAGNOSTIC_TIMEOUT_MS = 10000;
const INTERNAL_ERROR_CODES = new Set([
  'invalid_scope', 'invalid_destination', 'account_not_found', 'health_unavailable',
  'sender_unavailable', 'group_forbidden', 'uncertain', 'destination_unknown', 'delivery_not_found', 'delivery_unknown',
]);

function base() {
  const url = (config.MESSAGING_GATEWAY && config.MESSAGING_GATEWAY.url) || '';
  if (!url) { const e = new Error('шлюз мессенджеров не настроен (MESSAGING_GATEWAY_URL)'); e.status = 503; throw e; }
  return url.replace(/\/+$/, '');
}
function headers() { return { 'X-Gateway-Secret': config.MESSAGING_GATEWAY.secret || '' }; }

async function call(method, path, body) {
  const url = `${base()}${path}`;     // base() бросает 503 ДО запроса
  try {
    const { data } = await axios({ method, url, data: body, headers: headers(), timeout: 20000 });
    return data;
  } catch (e) {
    const st = e.response && e.response.status;
    const msg = (e.response && e.response.data && e.response.data.error) || e.message;
    const err = new Error(`шлюз: ${msg}`); err.status = st || 502; throw err;
  }
}

async function callHealthApi(method, id, endpoint, salonId, { body, params } = {}) {
  try {
    const url = `${base()}/internal/accounts/${encodeURIComponent(id)}/${endpoint}`;
    const { data } = await axios({
      method, url, data: body, params, headers: { ...headers(), 'X-Gateway-Salon-Id': String(salonId) },
      timeout: DIAGNOSTIC_TIMEOUT_MS, maxRedirects: 0,
    });
    return data;
  } catch (e) {
    const responseCode = e.response?.data?.error;
    const code = INTERNAL_ERROR_CODES.has(responseCode) ? responseCode : 'uncertain';
    throw Object.assign(new Error(code), { status: e.response?.status || e.status || 502, code });
  }
}

function verifyGroup(id, chatId, topicId, salonId) {
  return callHealthApi('get', id, 'alert-destination', salonId, { params: { chatId, topicId } });
}

module.exports = {
  start:  (id) => call('post', `/internal/accounts/${id}/start`),
  auth:   (id, step) => call('post', `/internal/accounts/${id}/auth`, step),
  status: (id) => call('get',  `/internal/accounts/${id}/status`),
  logout: (id) => call('post', `/internal/accounts/${id}/logout`),
  health: (id, salonId) => callHealthApi('get', id, 'health', salonId),
  alertDestination: (id, chatId, salonId) => verifyGroup(id, chatId, null, salonId),
  verifyGroup,
  sendGroup: (id, chatId, topicId, text, salonId) => callHealthApi('post', id, 'alert-deliveries', salonId, { body: { chatId, topicId, text } }),
  groupDeliveryStatus: (id, deliveryId, salonId) => callHealthApi('get', id, `alert-deliveries/${encodeURIComponent(deliveryId)}`, salonId),
};
