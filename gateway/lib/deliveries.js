'use strict';
// Строки gateway_deliveries: id → наружу как 'g<id>' (не пересекается с
// числовыми id Chatpush; влезает в agent_reply_deliveries.delivery_id VARCHAR(40)).
// БД инжектится (makeDeliveries(db)) ради тестов без Postgres; дефолтный
// экземпляр — на ../db.
const STATUS = {
  ACCEPTED: [1, 'Принято'],                 // DEFAULT в схеме; частичный индекс pending — по status_id=1
  SENT:     [2, 'Отправлено'],
  DELIVERED: [3, 'Доставлено'],             // WhatsApp: квитанция устройства получателя (DELIVERY_ACK)
  READ:     [4, 'Прочитано'],               // WhatsApp: READ/PLAYED
  FAILED:   [5, 'Невозможно доставить'],    // ровно 5: его проверяет backend/routes/chat.js
};

const STALE_REASON = 'шлюз перезапущен, исход неизвестен';
const ALERT_DELIVERY_KIND = 'health_alert';
const ALERT_SEND_FAILED = 'alert_send_failed';
const ALERT_SEND_UNKNOWN = 'alert_send_unknown';
// Префикс error у доставки, на которую телефон получателя запросил повтор
// (не смог расшифровать): по нему такие строки отличаются от прочих сбоев.
const RETRY_ERROR_PREFIX = 'получатель не расшифровал';

function makeDeliveries(db) {
  async function create({ accountId, chatId, phone, kind, text, salonId }) {
    if (kind === ALERT_DELIVERY_KIND) {
      const row = await db.oneOrNone(
        `INSERT INTO gateway_deliveries (account_id, chat_id, kind, status_id, description)
         SELECT id,$3,$4,$5,$6 FROM messenger_accounts
         WHERE id=$1 AND salon_id=$2 AND provider='gateway' AND channel='tdlib' AND status='active' RETURNING id`,
        [accountId, salonId, chatId, kind, STATUS.ACCEPTED[0], STATUS.ACCEPTED[1]]);
      if (!row) throw Object.assign(new Error('sender_unavailable'), { code: 'sender_unavailable' });
      return row.id;
    }
    const row = await db.oneOrNone(
      `INSERT INTO gateway_deliveries (account_id, chat_id, phone, kind, text, status_id, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [accountId, chatId, phone, kind, text, STATUS.ACCEPTED[0], STATUS.ACCEPTED[1]]);
    if (!row) throw new Error('gateway_deliveries: INSERT не вернул id');
    return row.id;
  }

  async function setStatus(id, [statusId, description], { tdlibMessageId = null, error = null } = {}) {
    await db.query(
      `UPDATE gateway_deliveries SET status_id=$2, description=$3, tdlib_message_id=COALESCE($4, tdlib_message_id), error=$5, updated_at=NOW() WHERE id=$1`,
      [id, statusId, description, tdlibMessageId, error]);
  }

  // Условный переход: только если строка ещё в fromStatusId. WhatsApp ставит
  // «Отправлено» по возврату sendMessage, а отказ сервера (bad ack → FAILED)
  // может прийти раньше — безусловный UPDATE перетёр бы FAILED. → true, если обновлено.
  async function setStatusIf(id, fromStatusId, [statusId, description], { error = null } = {}) {
    const r = await db.query(
      `UPDATE gateway_deliveries SET status_id=$3, description=$4, error=$5, updated_at=NOW() WHERE id=$1 AND status_id=$2`,
      [id, fromStatusId, statusId, description, error]);
    return !!(r && r.rowCount);
  }

  async function get(accountId, id) {
    return db.oneOrNone(`SELECT * FROM gateway_deliveries WHERE id=$1 AND account_id=$2`, [id, accountId]);
  }

  async function getAlert(accountId, salonId, id) {
    return db.oneOrNone(`SELECT d.status_id, d.error FROM gateway_deliveries d
      JOIN messenger_accounts a ON a.id=d.account_id
      WHERE d.id=$1 AND d.account_id=$2 AND a.salon_id=$3 AND a.provider='gateway' AND d.kind=$4`,
    [id, accountId, salonId, ALERT_DELIVERY_KIND]);
  }

  // Доставки, зависшие в «Принято» дольше minutes минут: связка «временный id
  // сообщения → доставка» живёт в памяти процесса, после рестарта шлюза исход
  // таких строк уже не узнать — закрываем как «Невозможно доставить», чтобы
  // сторож бэкенда (agent_reply_deliveries) не ждал их вечно. Частичный индекс
  // gateway_deliveries_pending_idx (status_id=1) — ровно под этот запрос.
  async function failStale(accountId, minutes = 10, reason = STALE_REASON) {
    const r = await db.query(
      `UPDATE gateway_deliveries SET status_id=$2, description=$3, error=$4, updated_at=NOW()
        WHERE account_id=$1 AND status_id=$5 AND created_at < NOW() - ($6 || ' minutes')::interval`,
      [accountId, STATUS.FAILED[0], STATUS.FAILED[1], reason, STATUS.ACCEPTED[0], String(minutes)]);
    return r && r.rowCount != null ? r.rowCount : 0;
  }

  // Временный id сообщения TDLib (ответ sendMessage) → в строку доставки: после
  // рестарта шлюза in-memory связка теряется, а updateMessageSendSucceeded по
  // досланному сообщению приходит с этим id — доставка находится по колонке.
  async function setTempId(id, tempId) {
    await db.query(`UPDATE gateway_deliveries SET tdlib_temp_id=$2, updated_at=NOW() WHERE id=$1`, [id, tempId]);
  }

  // Ищем «Принято» И строки, закрытые failStale (их реальный исход пришёл позже
  // рестарта): иначе досланное TDLib сообщение осталось бы «Невозможно
  // доставить» в журнале при реально ушедшем тексте.
  async function findByTempId(accountId, tempId, { includeKind = false } = {}) {
    const r = await db.oneOrNone(
      `SELECT id, kind FROM gateway_deliveries
        WHERE account_id=$1 AND tdlib_temp_id=$2
          AND (status_id=$3 OR (status_id=$4 AND error=$5))
        ORDER BY id DESC LIMIT 1`,
      [accountId, tempId, STATUS.ACCEPTED[0], STATUS.FAILED[0], STALE_REASON]);
    if (!r) return null;
    return includeKind ? { id: Number(r.id), kind: r.kind } : Number(r.id);
  }

  // WhatsApp: id сообщения строковый (key.id) — та же роль, что у tdlib_temp_id.
  async function setProviderMessageId(id, providerMessageId) {
    await db.query(`UPDATE gateway_deliveries SET provider_message_id=$2, updated_at=NOW() WHERE id=$1`, [id, providerMessageId]);
  }
  async function findByProviderMessageId(accountId, providerMessageId) {
    const r = await db.oneOrNone(
      `SELECT id FROM gateway_deliveries
        WHERE account_id=$1 AND provider_message_id=$2
          AND (status_id=$3 OR (status_id=$4 AND error=$5))
        ORDER BY id DESC LIMIT 1`,
      [accountId, providerMessageId, STATUS.ACCEPTED[0], STATUS.FAILED[0], STALE_REASON]);
    return r ? Number(r.id) : null;
  }

  // Квитанция доставки/прочтения может прийти через часы и после рестарта —
  // ищем по id сообщения в любом статусе (в отличие от findByProviderMessageId).
  async function findAnyByProviderMessageId(accountId, providerMessageId) {
    const r = await db.oneOrNone(
      `SELECT id FROM gateway_deliveries WHERE account_id=$1 AND provider_message_id=$2 ORDER BY id DESC LIMIT 1`,
      [accountId, providerMessageId]);
    return r ? Number(r.id) : null;
  }

  // Статус только растёт: «Отправлено» → «Доставлено» → «Прочитано»;
  // «Невозможно доставить» (5) квитанцией не перекрывается.
  async function raiseStatus(id, [statusId, description]) {
    const r = await db.query(
      `UPDATE gateway_deliveries SET status_id=$2, description=$3, updated_at=NOW() WHERE id=$1 AND status_id < $2`,
      [id, statusId, description]);
    return !!(r && r.rowCount);
  }

  // Получатель прислал receipt type=retry: сообщение до него дошло, но не
  // расшифровалось. Статус не меняем, только пишем причину; квитанция
  // «Доставлено» (3) и выше означает, что расшифровали, — такую строку не трогаем.
  async function markRetryRequested(id, count) {
    const r = await db.query(
      `UPDATE gateway_deliveries SET error=$2, updated_at=NOW() WHERE id=$1 AND status_id < 3`,
      [id, `${RETRY_ERROR_PREFIX}: запрос повтора ${count || '?'}`]);
    return !!(r && r.rowCount);
  }

  return { create, setStatus, setStatusIf, get, getAlert, failStale, setTempId, findByTempId, setProviderMessageId, findByProviderMessageId, findAnyByProviderMessageId, raiseStatus, markRetryRequested };
}

function parseId(s) {
  const mm = /^g(\d{1,15})$/.exec(String(s || ''));
  const n = mm ? Number(mm[1]) : 0;
  return n > 0 ? n : null;
}

let defaultInstance = null;
function getDefault() {
  if (!defaultInstance) defaultInstance = makeDeliveries(require('../db').db);
  return defaultInstance;
}

module.exports = {
  makeDeliveries, parseId, STATUS, STALE_REASON, RETRY_ERROR_PREFIX, ALERT_DELIVERY_KIND, ALERT_SEND_FAILED, ALERT_SEND_UNKNOWN,
  create: (...a) => getDefault().create(...a),
  setStatus: (...a) => getDefault().setStatus(...a),
  setStatusIf: (...a) => getDefault().setStatusIf(...a),
  get: (...a) => getDefault().get(...a),
  getAlert: (...a) => getDefault().getAlert(...a),
  failStale: (...a) => getDefault().failStale(...a),
  setTempId: (...a) => getDefault().setTempId(...a),
  findByTempId: (...a) => getDefault().findByTempId(...a),
  setProviderMessageId: (...a) => getDefault().setProviderMessageId(...a),
  findByProviderMessageId: (...a) => getDefault().findByProviderMessageId(...a),
  findAnyByProviderMessageId: (...a) => getDefault().findAnyByProviderMessageId(...a),
  raiseStatus: (...a) => getDefault().raiseStatus(...a),
  markRetryRequested: (...a) => getDefault().markRetryRequested(...a),
};
