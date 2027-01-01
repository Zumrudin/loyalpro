'use strict';

const { db } = require('../../db');
const m = require('../journal/model');
const sessions = require('../journal/sessions');
const payments = require('../journal/payments-local');
const assignments = require('../journal/service-assignments');
const settings = require('../agent-settings');
const serviceFilter = require('./service-filter');
const identity = require('./identity');
const { stableSessionId, logEvent } = require('./booking');
const { wrongServiceHint, shortSlotHint } = require('./slot-evidence');
const { isRecordAlive, isEmptyRecord } = require('./record-liveness');

const FOREIGN = 'Не удалось подтвердить, что запись принадлежит этому пациенту.';
const CHANGED = 'Запись изменилась. Сначала уточни её актуальное состояние.';
const canonicalIds = ids => ids.map(Number).sort((a, b) => a - b).join(',');
const idsOf = record => (record.services || []).map(s => Number(s.id));
const slotFailure = error => ['slot_taken', 'busy', 'RECORD_OVERLAP'].includes(error?.code);

function failure(error, extra = {}) {
  if (!(error instanceof m.JournalError) || error.status >= 500) {
    return { ok: false, review_required: true,
      error: 'Не удалось проверить сохранение в журнале. Передай диалог администратору.' };
  }
  return { ok: false, error: error.message, code: error.code,
    ...(error.code === 'foreign_client' ? { foreign: true } : {}), ...extra };
}

function durationFor(service, staffId) {
  return Number(service.staffDetails?.find(person => Number(person.id) === Number(staffId))?.duration ?? service.duration);
}

function checkActive(record) {
  if (!isRecordAlive(record) || isEmptyRecord(record)) m.fail('Запись отменена, удалена или не содержит услуг.', 409);
  if (Number(record.attendance) === 1) m.fail('Пациент уже отмечен как пришедший.', 409);
  const at = m.moscowParts(record.datetime || record.date);
  if (!at || at.ms <= Date.now()) m.fail('Визит уже начался. Передай запрос администратору.', 409);
  return at;
}

async function ownedSnapshot(salonId, draft) {
  const client = await identity.resolveLocalClient(salonId, draft.clientPhone);
  if (!client) m.fail(FOREIGN, 403, 'foreign_client');
  let id = m.nonZeroId(draft.recordId);
  if (id < 0) {
    const parent = await db.oneOrNone(`SELECT yclients_record_id FROM journal_outbox
      WHERE salon_id=$1 AND id=$2 AND overlay->>'kind'='create' AND status<>'cancelled'`, [salonId, -id]);
    if (parent?.yclients_record_id != null) id = Number(parent.yclients_record_id);
  }
  const { record } = await payments.loadContext(salonId, id);
  if (!identity.ownsRecord(record, client)) m.fail(FOREIGN, 403, 'foreign_client');
  return { record, id, client };
}

function restrictedOperation(salonId, draft, snapshot, operation, change, key) {
  const { id, record, client } = snapshot;
  const phone = identity.phoneKey(draft.clientPhone);
  const dialog = draft.dialogKey || phone;
  const sessionId = stableSessionId(salonId, operation, dialog, phone, draft.commandKey,
    [id, key ?? null]);
  const version = m.revision(record);
  const guard = async (query, before) => {
    const current = (await query(`SELECT id, phone, yclients_client_id FROM clients
      WHERE salon_id=$1 AND id=$2 FOR SHARE`, [salonId, client.id])).rows[0];
    if (!current || identity.phoneKey(current.phone) !== phone || !identity.ownsRecord(before, current)) {
      m.fail(FOREIGN, 403, 'foreign_client');
    }
    if (m.revision(before) !== version) m.fail(CHANGED, 409, 'edit_conflict');
    checkActive(before);
  };
  return { session: sessions.parseSession({ sessionId, recordId: id, ...change }), guard, client };
}

async function verifyAnchor(salonId, clientPhone, expected, nextDatetime) {
  const { record } = await ownedSnapshot(salonId, { clientPhone, recordId: expected.record_id });
  const at = checkActive(record);
  const end = at.ms + (Number(record.seance_length) + (Number(record.technical_break_duration) || 0)) * 1000;
  if (!(end <= m.moscowParts(nextDatetime)?.ms) || at.ms !== m.moscowParts(expected.datetime)?.ms || Number(record.staff_id) !== Number(expected.staff_yc_id)
      || canonicalIds(idsOf(record)) !== canonicalIds(expected.service_yc_ids)
      || Number(record.seance_length) !== Number(expected.seance_length)
      || (Number(record.technical_break_duration) || 0) !== (Number(expected.technical_break_duration) || 0)) {
    m.fail(CHANGED, 409, 'edit_conflict');
  }
}

async function cancelBookingRecord(salonId, draft) {
  try {
    const snapshot = await ownedSnapshot(salonId, draft);
    const { record, id } = snapshot;
    if (!record.deleted && Number(record.attendance) === -1) return { ok: true, already: true, record_id: id };
    checkActive(record);
    const { session, guard } = restrictedOperation(salonId, draft, snapshot, 'cancel', { status: 'cancel' });
    const [saved] = await sessions.enqueueAgent(salonId, [session], guard);
    if (saved.replayed) {
      const current = await ownedSnapshot(salonId, draft);
      if (current.record.deleted || Number(current.record.attendance) !== -1) return { ok: false, error: CHANGED };
    }
    if (!saved.replayed) await logEvent(salonId, draft.dialogKey, 'booking_cancelled', 'cancel_booking', { record_id: id });
    return { ok: true, record_id: id, ...(saved.replayed ? { already: true } : {}) };
  } catch (error) {
    return failure(error);
  }
}

async function prepareMove(salonId, draft) {
  let slot;
  try {
    const snapshot = await ownedSnapshot(salonId, draft);
    const { record, id } = snapshot;
    const sourceTime = checkActive(record);
    const at = m.moscowParts(draft.datetime);
    if (!at) m.fail('Некорректное время переноса.');
    const staffId = m.positiveId(draft.staffYcId ?? record.staff_id ?? record.staff?.id);
    const serviceIds = idsOf(record);
    const seconds = Number(record.seance_length) || null;
    slot = { id, staff_id: staffId, service_ids: serviceIds, seance_length: seconds,
      technical_break_duration: Number(record.technical_break_duration) || 0, resource_instance_ids: m.recordResourceIds(record) };
    if (draft.expectedServiceYcIds && canonicalIds(serviceIds) !== canonicalIds(draft.expectedServiceYcIds)) {
      return { ok: false, wrongService: true, error: CHANGED };
    }
    if (draft.expectedDatetime && m.moscowParts(draft.expectedDatetime)?.ms !== sourceTime.ms
        && (sourceTime.ms !== at.ms || staffId !== Number(record.staff_id))) {
      return { ok: false, error: CHANGED };
    }
    if (draft.slotEvidence) {
      const criteria = { staffYcId: staffId, serviceYcIds: serviceIds };
      if (!draft.slotEvidence.has(draft.datetime, criteria)) {
        return { ok: false, wrongService: true, error: wrongServiceHint(draft.datetime, serviceIds) };
      }
      if (seconds > 0 && !draft.slotEvidence.has(draft.datetime, { ...criteria, minLengthSec: seconds })) {
        return { ok: false, shortSlot: true, error: shortSlotHint(draft.datetime, id, seconds) };
      }
    }
    const change = { move: { date: at.date, time: at.time, staffId } };
    const operation = restrictedOperation(salonId, draft, snapshot, 'move', change, change.move);
    const guard = async (query, before) => {
      await operation.guard(query, before);
      if (staffId !== Number(before.staff_id ?? before.staff?.id)) {
        const assigned = await assignments.requireAssigned(salonId, idsOf(before), staffId, { includeLocal: true });
        const total = assigned.reduce((sum, service, i) => {
          const duration = durationFor(service, staffId);
          if (!(duration > 0)) m.fail('Длительность услуги у выбранного специалиста неизвестна.', 409, 'service_assignment');
          return sum + duration * (Number(before.services[i].amount) || 1);
        }, 0);
        if (total * 60 > Number(before.seance_length)) {
          m.fail('Новому специалисту нужно больше времени на эти услуги. Передай запрос администратору.', 409, 'service_assignment');
        }
      }
    };
    return { ...operation, guard, slot, draft, dialogKey: draft.dialogKey, datetime: draft.datetime,
      already: sourceTime.ms === at.ms && staffId === Number(record.staff_id ?? record.staff?.id) };

  } catch (error) {
    return failure(error, { record: slot });
  }
}

async function saveMoves(salonId, moves) {
  let current = moves[0];
  try {
    const bySession = new Map(moves.map(move => [move.session.sessionId, move]));
    const saved = await sessions.enqueueAgent(salonId, moves.map(move => move.session), (query, before, session) => {
      current = bySession.get(session.sessionId);
      return current.guard(query, before);
    });
    const records = [];
    for (let i = 0; i < saved.length; i++) {
      const { recordId, replayed } = saved[i];
      const move = moves[i];
      if (replayed && !move.already) {
        const { record } = await ownedSnapshot(salonId, move.draft);
        const at = checkActive(record);
        if (at.ms !== m.moscowParts(move.datetime)?.ms || Number(record.staff_id) !== move.slot.staff_id) {
          return { ok: false, error: CHANGED };
        }
      }
      if (!replayed && !move.already) await logEvent(salonId, move.dialogKey, 'booking_rescheduled', 'reschedule_booking',
        { record_id: recordId, datetime: move.datetime });
      records.push({ ok: true, record_id: recordId, datetime: move.datetime, ...(replayed || move.already ? { already: true } : {}) });
    }
    return { records };
  } catch (error) {
    return failure(error, slotFailure(error) ? { record: current?.slot }
      : error?.code === 'service_assignment' ? { staffMismatch: true } : {});
  }
}

async function rescheduleBookingRecord(salonId, draft) {
  const move = await prepareMove(salonId, draft);
  if (!move.session) return move;
  if (move.already) return { ok: true, already: true, record_id: move.session.recordId, datetime: draft.datetime };
  const saved = await saveMoves(salonId, [move]);
  return saved.records?.[0] ?? saved;
}

function keptLine(service) {
  const quantity = Number(service.amount) || 1;
  const total = Number(service.cost) || 0;
  const snapshotUnit = Number(service.cost_per_unit ?? (Number(service.first_cost ?? total) / quantity));
  const unitPrice = Math.round(snapshotUnit * 100) / 100;
  return { serviceId: Number(service.id), quantity, unitPrice, mode: 'total', total };
}

async function modifyBookingServices(salonId, draft) {
  try {
    const snapshot = await ownedSnapshot(salonId, draft);
    const { record, id } = snapshot;
    checkActive(record);
    const remove = new Set((draft.removeServiceYcIds || []).map(m.nonZeroId));
    const retained = (record.services || []).filter(service => !remove.has(Number(service.id)));
    const retainedIds = new Set(retained.map(service => Number(service.id)));
    const added = [...new Set((draft.addServiceYcIds || []).map(m.nonZeroId))].filter(id => !retainedIds.has(id));
    if (!retained.length && !added.length) return { ok: false, removed_all: true };
    if (!added.length && retained.length === record.services.length) {
      return { ok: true, record_id: id, services_count: retained.length, seance_length: Number(record.seance_length) };
    }
    const filter = added.length ? await settings.loadServiceFilterSafe(salonId) : null;
    if (added.some(id => !serviceFilter.isBookable(filter, id, record.staff_id))) {
      m.fail('Услуга недоступна для записи у специалиста.', 409, 'service_assignment');
    }
    const assigned = await assignments.requireAssigned(salonId, added, record.staff_id, { includeLocal: true });
    const lines = retained.map(keptLine);
    // Keep the reserved interval for historical lines without a duration snapshot.
    let seconds = retained.length ? Number(record.seance_length) : 0;
    for (const service of record.services) {
      const removedLength = Number(service.seance_length);
      if (retained.length && remove.has(Number(service.id)) && removedLength > 0 && removedLength < seconds) seconds -= removedLength;
    }
    for (const service of assigned) {
      const staff = service.staffDetails?.find(item => Number(item.id) === Number(record.staff_id));
      const minutes = durationFor(service, record.staff_id);
      if (!(minutes > 0)) m.fail('Не удалось определить длительность услуги.', 409, 'service_assignment');
      seconds += minutes * 60;
      const unitPrice = staff?.priceMin ?? service.priceMin;
      if (unitPrice == null) m.fail('Не удалось определить цену услуги.', 409, 'service_assignment');
      lines.push({ serviceId: service.recordServiceId ?? service.yclientsId, quantity: 1, unitPrice });
    }
    const duration = Math.ceil(seconds / 300) * 5;
    const change = { edit: { lines, servicesVersion: m.servicesRevision(record), seanceLength: duration } };
    const { session, guard } = restrictedOperation(salonId, draft, snapshot, 'services', change,
      [added, [...remove].sort((a, b) => a - b)]);
    const [saved] = await sessions.enqueueAgent(salonId, [session], async (query, before) => {
      await guard(query, before);
      if (added.length) {
        const current = await assignments.requireAssigned(salonId, added, before.staff_id, { includeLocal: true });
        const durationOf = service => durationFor(service, before.staff_id);
        if (current.some((item, i) => durationOf(item) !== durationOf(assigned[i]))) {
          m.fail('Длительность услуги изменилась. Уточните условия визита.', 409, 'edit_conflict');
        }
      }
    });
    if (saved.replayed) return { ok: false, error: CHANGED };
    await logEvent(salonId, draft.dialogKey, 'booking_services_modified', 'modify_booking_services',
      { record_id: id, services: lines.map(line => line.serviceId), seance_length: duration * 60 });
    return { ok: true, record_id: id, services_count: lines.length, seance_length: duration * 60 };
  } catch (error) {
    return failure(error, { ...(slotFailure(error) ? { overlaps: true } : {}),
      ...(error?.code === 'service_assignment' ? { invalid_service: true } : {}) });
  }
}

module.exports = { cancelBookingRecord, rescheduleBookingRecord, prepareMove, saveMoves, modifyBookingServices, verifyAnchor };
