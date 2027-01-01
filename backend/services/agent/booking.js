'use strict';

const crypto = require('crypto');
const { pool } = require('../../db');
const { allowsVisit } = require('./journal-schedule');
const { ycCreateRecord } = require('../yclients-booking');
const { withRateLimitRetry } = require('../yclients-retry');
const { ycGetRecord } = require('../yclients-records');
const { isRecordAlive } = require('./record-liveness');
const { createLogger } = require('../../logger');

const logger = createLogger('AgentBooking');

// ── Исполнитель создания записи. Единственное необратимое действие агента. ──
// Короткая транзакция фиксирует booking_pending до вызова CRM. При потере
// ответа ключ остаётся занят до сверки сотрудником.
// Спека: docs/superpowers/specs/2026-07-18-ai-booking-agent-design.md (гейт create_booking).

// Стабильный ключ идемпотентности одной брони.
// Мастер и телефон входят в ключ намеренно: параллельная запись двух гостей
// идёт из ОДНОГО диалога, и без них вторая бронь (та же услуга, то же время,
// другой мастер/гость) схлопнулась бы в «дубликат» — человек остался бы
// незаписанным, а агент отчитался бы об успехе. Ретрай одной и той же брони
// по-прежнему даёт тот же ключ, так что защита от дубль-вебхука сохраняется.
function buildIdempotencyKey(draft = {}) {
  const { dialogKey, serviceYcId, staffYcId, datetime, clientPhone } = draft;
  return crypto.createHash('sha256')
    .update(`${dialogKey}|${serviceYcId}|${staffYcId}|${datetime}|${clientPhone || ''}`, 'utf8')
    .digest('hex');
}

// 32-битный ключ для advisory-lock из строки (диалога).
function lockKey(str) {
  const h = crypto.createHash('sha256').update(String(str), 'utf8').digest();
  return h.readInt32BE(0);
}

// Best-effort лог НЕУДАЧНОЙ попытки записи. Без него провал create_booking не
// оставляет следа — инцидент 2026-07-21: агент написал «запись оформлена», а
// записи нет и в agent_events пусто. Пишем отдельным соединением (транзакция
// резервирования уже завершена) и глушим ошибки — лог не должен ломать ответ агенту.
async function logBookingFailure(salonId, dialogKey, intentKey, reason) {
  try {
    await pool.query(
      `INSERT INTO agent_events (salon_id, dialog_key, kind, tool_name, payload)
       VALUES ($1,$2,'booking_failed','create_booking',$3)`,
      [salonId, dialogKey, JSON.stringify({ reason, intent_key: intentKey })]);
  } catch (_) { /* лог не должен ломать ответ агенту */ }
}

function reviewRequired() {
  return { created: false, review_required: true,
    error: 'Результат записи не подтверждён. Не повторяй создание, передай проверку администратору.' };
}

function validId(id) {
  return (typeof id === 'number' || typeof id === 'string' && /^[1-9]\d*$/.test(id))
    && Number.isSafeInteger(Number(id)) && Number(id) > 0;
}

// Только ответ о том же визите или явный 404 позволяет принять решение.
async function priorBookingAlive(salon, recordId) {
  if (!validId(recordId)) return null;
  try {
    const record = await ycGetRecord(salon, recordId);
    if (!validId(record?.id) || Number(record.id) !== Number(recordId)) return null;
    return isRecordAlive(record);
  } catch (e) {
    if (e?.status === 404) return false;
    logger.warn('booking_prior_check_unavailable');
    return null;
  }
}

// При отмене между проверкой CRM и повторным захватом блокировки ключ мог
// перейти другому намерению. Освобождаем только проверенную строку.
async function reserve(salonId, draft, idem, cancelledId = null) {
  const { dialogKey } = draft;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [salonId, lockKey(dialogKey)]);
    const salon = (await client.query('SELECT * FROM salons WHERE id=$1', [salonId])).rows[0];
    if (!salon?.yclients_company_id) {
      await client.query('COMMIT');
      return { result: { created: false, error: 'YClients не подключён для салона.' } };
    }
    if (cancelledId !== null) {
      const released = await client.query(
        `UPDATE agent_events SET idempotency_key = NULL
          WHERE id = $1 AND salon_id = $2 AND idempotency_key = $3 AND kind = 'booking_created'`,
        [cancelledId, salonId, idem]);
      if (released.rowCount !== 1) {
        await client.query('ROLLBACK');
        return { result: reviewRequired() };
      }
    } else {
      const prior = (await client.query(
        'SELECT id, kind, payload FROM agent_events WHERE salon_id = $1 AND idempotency_key = $2 LIMIT 1',
        [salonId, idem])).rows[0];
      if (prior) {
        await client.query('COMMIT');
        return { salon, prior };
      }
    }
    if (!await allowsVisit(client, salonId, draft)) {
      await client.query('ROLLBACK');
      return { result: { created: false, error: 'Выбранное время недоступно' } };
    }
    const pending = (await client.query(
      `INSERT INTO agent_events (salon_id, dialog_key, kind, tool_name, idempotency_key)
       VALUES ($1,$2,'booking_pending','create_booking',$3)
       ON CONFLICT (salon_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`, [salonId, dialogKey, idem])).rows[0];
    await client.query('COMMIT');
    if (!pending) return { result: reviewRequired() };
    if (cancelledId !== null) logger.info('booking_prior_key_released');
    return { salon, pending };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* соединение потеряно */ }
    throw e;
  } finally {
    client.release();
  }
}

async function createBookingRecord(salonId, draft) {
  const { dialogKey, staffYcId, serviceYcId, datetime, seanceLength, clientPhone, clientName, comment } = draft;
  const idem = buildIdempotencyKey(draft);
  try {
    let claim = await reserve(salonId, draft, idem);
    if (claim.prior) {
      const { prior, salon } = claim;
      if (prior.kind !== 'booking_created') return reviewRequired();
      const id = prior.payload?.record_id;
      const alive = await priorBookingAlive(salon, id);
      if (alive === null) return reviewRequired();
      if (alive) return { created: false, duplicate: true, record_id: id };
      claim = await reserve(salonId, draft, idem, prior.id);
    }
    if (claim.result) return claim.result;
    const { salon, pending } = claim;
    let record;
    try {
      // Для создания повторяем только подтверждённый HTTP 429. Текст
      // сетевой ошибки сам по себе не доказывает отказ провайдера.
      const response = await withRateLimitRetry(async () => {
        try {
          return { record: await ycCreateRecord(salon, {
            staffYcId, serviceYcIds: [serviceYcId], datetime, seanceLength, clientPhone, clientName, comment,
          }) };
        } catch (error) {
          if (error?.status === 429) throw error;
          return { error };
        }
      });
      if (response.error) throw response.error;
      record = response.record;
    } catch (e) {
      if (![400, 401, 403, 422, 429].includes(e?.status)) {
        await logBookingFailure(salonId, dialogKey, idem, 'crm_create_error');
        return reviewRequired();
      }
      const failed = await pool.query(
        `UPDATE agent_events SET kind = 'booking_failed', idempotency_key = NULL, payload = $4, created_at = NOW()
          WHERE id = $1 AND salon_id = $2 AND idempotency_key = $3 AND kind = 'booking_pending'`,
        [pending.id, salonId, idem, JSON.stringify({ reason: 'crm_rejected', intent_key: idem })]);
      if (failed.rowCount !== 1) return reviewRequired();
      const busy = /недоступн|занят|пересек|overlap|busy/i.test(String(e.message || ''));
      return { created: false, error: busy ? 'Выбранное время недоступно' : 'YClients отклонил запись.' };
    }
    if (!validId(record?.id) || !isRecordAlive(record)) {
      await logBookingFailure(salonId, dialogKey, idem, 'crm_invalid_response');
      return reviewRequired();
    }
    const saved = await pool.query(
      `UPDATE agent_events SET kind = 'booking_created', payload = $4, created_at = NOW()
        WHERE id = $1 AND salon_id = $2 AND idempotency_key = $3 AND kind = 'booking_pending'`,
      [pending.id, salonId, idem, JSON.stringify({ record_id: record.id, staffYcId, serviceYcId, datetime })]);
    if (saved.rowCount !== 1) return reviewRequired();
    const folders = require('../paper-folders');
    await folders.safely(() => folders.bookingCreated(salonId, record.client?.id, datetime));
    return { created: true, record_id: record.id };
  } catch (_) {
    await logBookingFailure(salonId, dialogKey, idem, 'local_booking_error');
    return reviewRequired();
  }
}

// Сколько провалов записи (booking_failed) уже было в этом диалоге ПОСЛЕ последнего
// успеха (booking_created) — чтобы ограничить «переигровку» после провала одной
// попыткой на серию. Текущий провал уже залогирован logBookingFailure, поэтому
// значение >1 означает наличие ПРЕДЫДУЩЕГО провала → пора переводить на человека,
// а не давать модели бесконечно предлагать неудачные слоты. Fail-open (0 при сбое):
// сбой лога не должен запирать легитимную переигровку.
async function countBookingFailuresSinceSuccess(salonId, dialogKey) {
  try {
    const row = (await pool.query(
      `SELECT count(*)::int AS n FROM agent_events
        WHERE salon_id = $1 AND dialog_key = $2 AND kind = 'booking_failed'
          AND created_at > COALESCE(
            (SELECT max(created_at) FROM agent_events
              WHERE salon_id = $1 AND dialog_key = $2 AND kind = 'booking_created'),
            'epoch'::timestamptz)`,
      [salonId, dialogKey])).rows[0];
    return (row && row.n) || 0;
  } catch (_) { return 0; }
}

module.exports = { buildIdempotencyKey, lockKey, createBookingRecord, countBookingFailuresSinceSuccess };
