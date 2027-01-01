'use strict';

const bookingModify = require('../booking-modify');
const { phoneKey } = require('../identity');

const schema = {
  name: 'cancel_booking',
  description: 'ОТМЕНИТЬ запись пациента. Вызывать ТОЛЬКО после того, как пациент подтвердил ' +
    'отмену И отказался от переноса (сначала всегда предлагай перенос — см. сценарий отмены/переноса ' +
    'в промпте). record_id бери из list_client_bookings — НИКОГДА не придумывай.',
  input_schema: {
    type: 'object',
    properties: {
      record_id: { type: 'integer', description: 'Идентификатор записи из list_client_bookings.' },
    },
    required: ['record_id'],
    additionalProperties: false,
  },
};

async function run(salonId, input, ctx = {}) {
  const recordId = input && input.record_id;
  if (!Number.isSafeInteger(recordId) || !recordId) return { invalid_args: true, error: 'Нужен record_id из list_client_bookings.' };

  if (!phoneKey(ctx.clientPhone)) {
    return { unverified: true,
      error: 'Не удалось подтвердить, что запись принадлежит этому пациенту. ' +
        'Уточни номер телефона или переведи диалог на администратора.' };
  }

  const res = await bookingModify.cancelBookingRecord(salonId, {
    dialogKey: ctx.dialogKey || ctx.clientPhone,
    recordId,
    clientPhone: ctx.clientPhone,
    commandKey: ctx.patientWatermark,
  });
  if (!res.ok) return { error: res.error, foreign: res.foreign, review_required: res.review_required };
  return {
    cancelled: true,
    record_id: res.record_id,
    already: !!res.already,
  };
}

module.exports = { schema, run };
