'use strict';

const createBk = require('./create-booking');
const booking = require('../booking');
const offers = require('../sequential-offers');
const confirmation = require('../chain-confirmation');
const phoneRequest = require('../phone-request');
const chainReschedule = require('../chain-reschedule');
const writeGuard = require('../booking-write-guard');
const { verifyAnchor } = require('../booking-modify');

const schema = {
  name: 'book_chain',
  description: 'ОФОРМИТЬ выбранный пациентом вариант из get_sequential_slots одним вызовом. ' +
    'Передай option_id выбранного старта — инструмент сам создаст все записи цепочки правильным ' +
    'способом (одной записью или отдельными, уже записанную услугу не тронет). Вызывать ТОЛЬКО ' +
    'после явного согласия пациента на конкретный вариант. НЕ оформляй цепочку вручную через ' +
    'create_booking. Если вернул option_expired — вызови get_sequential_slots заново и предложи ' +
    'свежие варианты.',
  input_schema: {
    type: 'object',
    properties: {
      patient_confirmed: { type: 'boolean', description: 'true только после согласия пациента по смыслу на выбранные услуги, специалиста, дату и время. Отказ, вопрос или изменение условий не являются согласием.' },
      option_id: { type: 'string', description: 'option_id выбранного старта из последнего ответа get_sequential_slots.' },
      comment: { type: 'string', description: 'ОБЯЗАТЕЛЬНО: краткий контекст обращения для администратора (как в create_booking).' },
      client_phone: { type: 'string', description: 'Номер, сообщённый пациентом при сборе контактов, либо номер другого человека. Если номер основного пациента уже известен системе, не передавай.' },
      client_name: { type: 'string', description: 'Имя пациента, если известно.' },
    },
    required: ['option_id', 'patient_confirmed'],
    additionalProperties: false,
  },
};

async function run(salonId, input, ctx = {}, deps = {}) {
  const offer = offers.take(salonId, ctx.dialogKey, input?.option_id, { nowMs: ctx.nowMs });
  if (!offer) {
    return { option_expired: true,
      error: 'Этот вариант устарел. Вызови get_sequential_slots заново и предложи свежие варианты.' };
  }
  const rejected = confirmation.validateChoice(offers.peek(salonId, ctx.dialogKey, { nowMs: ctx.nowMs }), input.option_id, ctx, input);
  if (rejected) return rejected;
  const consentCtx = { ...ctx, patientConfirmed: input.patient_confirmed, bookingMode: offer.booking_mode };
  const transfer = chainReschedule.plan(offer, input, consentCtx);
  if (transfer) {
    if (transfer.error) return transfer;
    const result = await chainReschedule.execute(salonId, transfer, consentCtx, deps);
    if (result.booked_all) offers.markBooked(salonId, ctx.dialogKey, input.option_id, { nowMs: ctx.nowMs });
    return result;
  }

  const items = (offer.chain || []).filter(link => !link.already_booked);
  if (!items.length) return { error: 'В выбранном варианте нет услуг для оформления.' };
  const single = offer.booking_mode === 'single_record';
  if (single && (!confirmation.isContinuousVisit(offer) || items.length !== offer.chain.length
      || new Set(items.map(item => item.service_yc_id)).size !== items.length)) {
    return { option_expired: true, error: 'Условия цепочки нужно перепроверить. Вызови get_sequential_slots заново.' };
  }

  // The chosen cached option supplies evidence. Prepare every service using the
  // ordinary consent, catalog, contact and lead-time checks before any save.
  const { patientText, slotEvidence, ...linkCtx } = ctx;
  const prepared = [];
  for (const link of items) {
    const linkInput = {
      staff_yc_id: link.staff_yc_id, service_yc_id: link.service_yc_id, datetime: link.datetime,
      seance_length: link.seance_length, comment: input.comment, client_phone: input.client_phone, client_name: input.client_name,
      ...(input.patient_confirmed === true ? { patient_confirmed: true } : {}),
    };
    const prepare = deps.prepareCreate || createBk.prepare;
    const one = await prepare(salonId, linkInput,
      Object.prototype.hasOwnProperty.call(ctx, 'liveBookings') ? writeGuard.withNewChainLink(linkCtx, link) : linkCtx);
    if (phoneRequest.isNeedsContact(one)) {
      return { ...one, contact_facts: confirmation.formatOffer(offer), booked_all: false, partial: false, records: [] };
    }
    if (!one.draft) return { ...one, booked_all: false, partial: false, records: [], failed_at: link.service_title };
    prepared.push(one);
  }

  const draftFor = one => ({ ...one.draft, commandKey: ['chain', input.option_id], expectedLink: true });
  const drafts = single ? [{ ...draftFor(prepared[0]), serviceYcIds: items.map(link => link.service_yc_id),
    serviceDurations: items.map(link => link.seance_length) }] : prepared.map(draftFor);
  let guard;
  if (offer.anchored) {
    const [anchor] = (offer.chain || []).filter(link => link.already_booked);
    const candidates = (ctx.liveBookings || []).filter(record => record.datetime === anchor?.datetime
      && Number(record.staff_yc_id) === Number(anchor?.staff_yc_id)
      && record.service_yc_ids?.map(Number).includes(Number(anchor?.service_yc_id)));
    if (candidates.length !== 1) return { option_expired: true,
      error: 'Исходная запись изменилась. Вызови get_sequential_slots заново.' };
    guard = () => verifyAnchor(salonId, ctx.clientPhone, candidates[0], items[0].datetime);
  }
  const save = deps.saveCreates || booking.createBookingRecords;
  const saved = await save(salonId, drafts, guard);
  if (!saved.results) return { ...saved, booked_all: false, partial: false, records: [],
    ...(saved.review_required ? {} : { hint: 'Вызови get_sequential_slots заново, чтобы предложить актуальные окна.' }) };
  const records = saved.results.map((result, i) => {
    createBk.noteGuest(salonId, prepared[i], result);
    return confirmation.recordFact(items[i], result.record_id);
  });
  if (single && items.length > 1) {
    records[0].services_count = items.length;
    records[0].services = items.map(link => link.service_title);
    records[0].service_yc_ids = items.map(link => link.service_yc_id);
  }
  offers.markBooked(salonId, ctx.dialogKey, input.option_id, { nowMs: ctx.nowMs });
  return { booked_all: true, records };
}

module.exports = { schema, run };
