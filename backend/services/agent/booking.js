'use strict';

const { pool } = require('../../db');
const m = require('../journal/model');
const sessions = require('../journal/sessions');
const catalog = require('../service-catalog');
const identity = require('./identity');
const { isRecordAlive, isEmptyRecord } = require('./record-liveness');

// Keep the key separate from patient data and partition it by salon and dialogue.
function stableSessionId(salonId, operation, dialogKey, phone, command, target) {
  const hex = m.fingerprint([salonId, operation, dialogKey, phone, command ?? null, target]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function logEvent(salonId, dialogKey, kind, tool, payload, key = null) {
  try {
    await pool.query(
      `INSERT INTO agent_events (salon_id,dialog_key,kind,tool_name,payload,idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (salon_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
      [salonId, dialogKey, kind, tool, JSON.stringify(payload), key]);
  } catch (_) { /* The journal is authoritative even when telemetry fails. */ }
}

function reviewRequired() {
  return { created: false, review_required: true,
    error: 'Не удалось проверить сохранение в журнале. Передай диалог администратору.' };
}

async function createBookingRecords(salonId, drafts, guard) {
  try {
    const { services } = await catalog.forJournal(salonId, { includeLocal: true });
    const parsed = [];
    const contacts = [];
    for (const draft of drafts) {
      const proposed = m.moscowParts(draft.datetime);
      const phone = identity.phoneKey(draft.clientPhone);
      if (!proposed || !phone || !draft.dialogKey) m.fail('Проверьте время и контакты для записи.');
      const staffId = m.positiveId(draft.staffYcId);
      const ids = (draft.serviceYcIds || [draft.serviceYcId]).map(m.nonZeroId);
      const serviceIds = [...new Set(ids)].map((id, i) => {
        const service = services.find(item => Number(item.recordServiceId ?? item.yclientsId) === id);
        if (!service?.staffIds?.includes(staffId)) m.fail('Услуга недоступна у выбранного специалиста.', 409, 'service_assignment');
        if (draft.expectedLink) {
          const staff = service.staffDetails?.find(row => row.id === staffId);
          const duration = Number(staff?.duration ?? service.duration) * 60;
          const offered = Number(draft.serviceDurations?.[i] ?? draft.seanceLength);
          if (offered > 0 && duration !== offered) m.fail('Длительность услуги изменилась. Проверьте новое время.', 409, 'slot_taken');
        }
        return service.id;
      });
      const contact = await identity.resolveLocalClient(salonId, draft.clientPhone);
      contacts.push(contact);
      const sessionId = stableSessionId(salonId, 'create', draft.dialogKey, phone, draft.commandKey,
        [staffId, serviceIds, proposed.date, proposed.time]);
      parsed.push(sessions.parseSession({ sessionId, create: {
        date: proposed.date, time: proposed.time, staffId, serviceIds, serviceSource: 'internal',
        clientPhone: '+' + phone, clientName: contact?.name || draft.clientName,
        ...(contact ? { selectedClientId: Number(contact.id) } : {}), comment: draft.comment,
      } }));
    }
    const bySession = new Map(parsed.map((session, i) => [session.sessionId, drafts[i]]));
    const saved = await sessions.enqueueAgent(salonId, parsed, async (query, before, session, overlay) => {
      const draft = bySession.get(session.sessionId);
      const phone = identity.phoneKey(draft.clientPhone);
      if (session.create.selectedClientId) {
        const { rows } = await query('SELECT phone FROM clients WHERE salon_id=$1 AND id=$2 FOR SHARE',
          [salonId, session.create.selectedClientId]);
        if (identity.phoneKey(rows[0]?.phone) !== phone) m.fail('Карточка клиента изменилась.', 409, 'edit_conflict');
      }
      const expected = draft.serviceDurations?.reduce((total, seconds) => total + Number(seconds), 0)
        ?? (draft.expectedLink ? draft.seanceLength : draft.validatedLength);
      if (expected > 0 && Number(overlay.duration) * 60 !== Number(expected)) {
        m.fail('Длительность услуги изменилась. Проверьте новое время.', 409, 'slot_taken');
      }
      if (guard) await guard(query, before, session);
    });
    const results = [];
    for (let i = 0; i < saved.length; i++) {
      const { recordId, outboxId, replayed } = saved[i];
      const draft = drafts[i];
      if (replayed) {
        const contact = contacts[i];
        const record = contact && (await identity.clientRecords(salonId, contact)).find(row => Number(row.id) === recordId);
        const originallySelected = (draft.serviceYcIds || [draft.serviceYcId]).map(Number);
        if (!isRecordAlive(record) || isEmptyRecord(record)
            || Number(record.staff_id ?? record.staff?.id) !== Number(draft.staffYcId)
            || m.moscowParts(record.datetime)?.ms !== m.moscowParts(draft.datetime)?.ms
            || JSON.stringify(record.services?.map(line => Number(line.id))) !== JSON.stringify(originallySelected)) {
          m.fail('Сохранённая ранее запись изменилась. Уточните её в журнале.', 409, 'edit_conflict');
        }
      }
      await logEvent(salonId, draft.dialogKey, 'booking_created', 'create_booking', {
        record_id: recordId, staffYcId: draft.staffYcId, serviceYcId: draft.serviceYcId, datetime: draft.datetime,
      }, `journal-create:${outboxId}`);
      results.push(replayed ? { created: false, duplicate: true, record_id: recordId }
        : { created: true, record_id: recordId });
    }
    return { results };
  } catch (error) {
    await logEvent(salonId, drafts[0].dialogKey, 'booking_failed', 'create_booking', {
      reason: error instanceof m.JournalError ? error.code : 'local_booking_error',
    });
    if (error instanceof m.JournalError && error.status < 500) {
      return { created: false, error: error.message, code: error.code };
    }
    return reviewRequired();
  }
}

async function createBookingRecord(salonId, draft, guard) {
  const result = await createBookingRecords(salonId, [draft], guard);
  return result.results ? result.results[0] : result;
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

module.exports = { createBookingRecord, createBookingRecords, stableSessionId, logEvent, countBookingFailuresSinceSuccess };
