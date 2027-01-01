'use strict';

const identity = require('../identity');
const { moscowParts, recordResourceIds } = require('../../journal/model');
const { isRecordAlive, isEmptyRecord } = require('../record-liveness');

const schema = {
  name: 'list_client_bookings',
  description: 'Показать БУДУЩИЕ записи текущего пациента — для отмены или переноса. ' +
    'Телефон берётся из системы автоматически, аргументы не нужны. Возвращает список ' +
    'записей: record_id, дата/время, услуга(и), мастер. record_id из этого списка ' +
    'передавай в cancel_booking / reschedule_booking — НИКОГДА не придумывай его.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

async function run(salonId, _input, ctx = {}) {
  const phone = String((ctx && ctx.clientPhone) || '').trim();
  if (!phone) {
    return { bookings: [], reason: 'no_phone',
      note: 'Телефон пациента неизвестен — вежливо попроси номер, чтобы найти его записи.' };
  }
  try {
    const client = await identity.resolveLocalClient(salonId, phone, { rejectAmbiguous: true });
    if (!client) return { bookings: [], reason: 'client_not_found' };
    const now = ctx.nowMs ?? Date.now();
    const bookings = (await identity.clientRecords(salonId, client))
      .filter(record => isRecordAlive(record) && !isEmptyRecord(record))
      .map(record => ({ record, at: moscowParts(record.datetime || record.date) }))
      .filter(({ at }) => at && at.ms >= now)
      .sort((a, b) => a.at.ms - b.at.ms)
      .map(({ record: r, at }) => ({
        record_id: Number(r.id),
        datetime: `${at.date}T${at.time}:00+03:00`,
        services: (r.services || []).map(s => s.title).filter(Boolean),
        service_yc_ids: (r.services || []).map(s => Number(s.id)).filter(Boolean),
        staff_yc_id: Number(r.staff_id ?? r.staff?.id) || null,
        staff_name: Number(r.staff_id ?? r.staff?.id) === Number(r.staff?.id) ? r.staff.name || null : null,
        seance_length: Number(r.seance_length) || null,
        technical_break_duration: Number(r.technical_break_duration) || 0,
        resource_instance_ids: recordResourceIds(r),
      }));
    return { bookings };
  } catch (_) {
    return { bookings: [], review_required: true,
      error: 'Не удалось прочитать записи в журнале. Передай диалог администратору.' };
  }
}

module.exports = { schema, run };
