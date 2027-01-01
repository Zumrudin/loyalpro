'use strict';

jest.mock('./services/agent/booking', () => ({ createBookingRecord: jest.fn(async () => ({ created: true, record_id: 900 })) }));
jest.mock('./services/agent/booking-modify', () => ({ rescheduleBookingRecord: jest.fn(async (_s, a) => ({ ok: true, record_id: a.recordId, datetime: a.datetime })),
  prepareMove: jest.fn(async (_s, a) => ({ session: { recordId: a.recordId } })),
  saveMoves: jest.fn(async (_s, moves) => ({ records: moves.map(({ session }) => ({ record_id: session.recordId })) })) }));
jest.mock('./services/agent/identity', () => ({ phoneKey: value => value }));
jest.mock('./services/agent/tools/list-services', () => ({ run: jest.fn(async () => ({ services: [] })) }));
jest.mock('./services/agent/tools/list-client-bookings', () => ({ run: jest.fn(async () => ({ bookings: [] })) }));
jest.mock('./services/agent-settings', () => ({ loadServiceFilterSafe: jest.fn(async () => null) }));
jest.mock('./services/agent/service-filter', () => ({ isBookable: () => true }));
const create = require('./services/agent/tools/create-booking');
const move = require('./services/agent/tools/reschedule-booking');
const booking = require('./services/agent/booking');
const modify = require('./services/agent/booking-modify');
const list = require('./services/agent/tools/list-client-bookings');
const guard = require('./services/agent/booking-write-guard');
const chainTool = require('./services/agent/tools/book-chain');
const offers = require('./services/agent/sequential-offers');
const NOW = Date.parse('2026-09-27T09:00:00Z');
const DT = '2026-10-02T15:00:00+03:00';
const input = { service_yc_id: 101, staff_yc_id: 7, datetime: DT };
const source = { record_id: 501, service_yc_ids: [101], datetime: '2026-10-01T15:00:00+03:00' };
const ctx = () => ({ dialogKey: 'guards-test', clientPhone: '70000000000', nowMs: NOW,
  liveBookings: [source], slotEvidence: { has: () => true }, patientLastText: 'Да',
  previousAssistantText: 'Перенести запись на 2 октября в 15:00?',
  recentDialogText: 'Перенести запись на 2 октября в 15:00? Да', rescheduleRequested: true });
beforeEach(() => { jest.clearAllMocks(); offers._reset(); });

describe('additional consent is independent of preserving the old visit', () => {
  const preserved = [
    'Запись на 1 октября сохраняем.',
    'Запись на 1 октября не переносим.',
    'Запись на 1 октября не трогаем.',
    'Без переноса записи на 1 октября.',
  ];
  test.each(preserved)('accepts consent after proposal: %s', async keep => {
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false,
      patientRecentTexts: ['Хочу дополнительную запись'],
      previousAssistantText: `${keep} Дополнительный визит 2 октября в 15:00. Записать?`,
    });
    expect(result.created).toBe(true);
    expect(booking.createBookingRecord).toHaveBeenCalledTimes(1);
    expect(modify.rescheduleBookingRecord).not.toHaveBeenCalled();
  });
  test.each(preserved)('accepts patient preserving the old visit: %s', async keep => {
    const patientLastText = `Да, дополнительный визит 2 октября в 15:00. ${keep}`;
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false, patientLastText,
      patientRecentTexts: [patientLastText],
      previousAssistantText: 'Дополнительный визит 2 октября в 15:00, прежнюю запись сохраняем. Записать?',
    });
    expect(result.created).toBe(true);
    expect(booking.createBookingRecord).toHaveBeenCalledTimes(1);
  });
  test.each([
    [{ patient_confirmed: false }, {}, 'confirmation_flag_missing'],
    [{}, { previousAssistantText: 'Дополнительный визит 3 октября в 15:00. Записать?' }, 'date_not_offered'],
    [{}, { previousAssistantText: 'Дополнительный визит 2 октября в 16:00. Записать?' }, 'time_not_offered'],
    [{}, { patientLastText: 'Да, дополнительный визит 3 октября в 15:00' }, 'date_conflict'],
    [{}, { patientLastText: 'Да, дополнительный визит 2 октября в 16:00' }, 'time_conflict'],
    [{}, { previousAssistantText: 'Старую запись не переносим. Дополнительную запись на 2 октября в 15:00 не оформляем.' }, 'negative_proposal'],
  ])('reports a specific consent rejection (%s, %s)', async (patch, context, reason) => {
    const result = await create.run(1, { ...input, patient_confirmed: true, ...patch }, {
      ...ctx(), rescheduleRequested: false,
      patientRecentTexts: ['Хочу дополнительную запись'],
      previousAssistantText: 'Дополнительный визит 2 октября в 15:00. Записать?', ...context,
    });
    expect(result).toMatchObject({ needs_confirmation: true, confirmation_reason: reason });
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  });
  test.each([
    'Прежнюю запись не переносим, дополнительная запись не нужна',
    'Нет, дополнительный визит не нужен',
    'Отмените дополнительный визит',
    'Дополнительный визит в это время неудобен',
    'Перенесите вместо дополнительной записи',
  ])('does not treat a refusal or change as consent: %s', async patientLastText => {
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false, patientLastText,
      patientRecentTexts: ['Хочу дополнительную запись', patientLastText],
      previousAssistantText: 'Запись на 1 октября сохраняем. Дополнительная запись 2 октября в 15:00?',
    });
    expect(result.error).toBeTruthy();
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  });
  test.each([
    'Да, дополнительный визит 2 октября в 15:00. Запись на 3 октября не переносим.',
    'Да, дополнительный визит 2 октября в 15:00. Запись на 1 октября в 16:00 не переносим.',
    'Да, дополнительный визит 3 октября в 15:00. Запись на 1 октября не переносим.',
  ])('does not discard an unverified retained visit or a changed target: %s', async patientLastText => {
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false, patientLastText,
      patientRecentTexts: [patientLastText],
      previousAssistantText: 'Дополнительный визит 2 октября в 15:00. Записать?',
    });
    expect(result.error).toBeTruthy();
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  });
  test('old time does not become an offered time for the new visit', async () => {
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false, patientRecentTexts: ['Хочу дополнительную запись'],
      previousAssistantText: 'Запись на 1 октября в 15:00 не переносим. Дополнительный визит 2 октября в 16:00. Записать?',
    });
    expect(result).toMatchObject({ needs_confirmation: true, confirmation_reason: 'time_not_offered' });
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  });
  test('short consent cannot choose one of two offered dates', async () => {
    const result = await create.run(1, { ...input, patient_confirmed: true }, {
      ...ctx(), rescheduleRequested: false, patientRecentTexts: ['Хочу дополнительную запись'],
      previousAssistantText: 'Дополнительный визит 2 октября в 15:00 или 3 октября в 16:00. Записать?',
    });
    expect(result).toMatchObject({ needs_confirmation: true, confirmation_reason: 'ambiguous_proposal' });
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  });
});

test('direct create cannot turn a transfer into a new visit', async () => {
  const result = await create.run(1, input, ctx());
  expect(result.requires_reschedule).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test('same-service future visit also blocks creation when intent was lost', async () => {
  const c = { ...ctx(), rescheduleRequested: false, previousAssistantText: '2 октября в 15:00. Записать?' };
  const result = await create.run(1, input, c);
  expect(result.requires_reschedule).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test.each([null, [{ record_id: 501 }]])('unavailable source data cannot be treated as no visits: %j', liveBookings =>
  create.run(1, input, { ...ctx(), liveBookings, rescheduleRequested: false, previousAssistantText: '' }).then(result => {
    expect(result.error).toBeTruthy();
    expect(booking.createBookingRecord).not.toHaveBeenCalled();
  }));
test('a genuinely new visit remains available', async () => {
  const result = await create.run(1, input, { ...ctx(), liveBookings: [], rescheduleRequested: false,
    previousAssistantText: '2 октября в 15:00. Записать?' });
  expect(result.created).toBe(true);
});
test('a new unrelated request supersedes old transfer intent', async () => {
  const result = await create.run(1, input, { ...ctx(), liveBookings: [{ ...source, service_yc_ids: [202] }],
    previousAssistantText: '2 октября в 15:00. Записать?',
    patientRecentTexts: ['Перенесите прежнюю запись', 'Хочу записаться на другую услугу', 'Да'] });
  expect(result.created).toBe(true);
});
test('explicit additional visit may coexist with the old visit', async () => {
  const result = await create.run(1, input, { ...ctx(), rescheduleRequested: false,
    previousAssistantText: 'Дополнительная запись на 2 октября в 15:00, прежнюю оставляем. Записать?',
    patientRecentTexts: ['Хочу ещё одну запись, прежнюю оставьте', 'Да'] });
  expect(result.created).toBe(true);
});
test('explicitly changing the target phone cannot bypass transfer intent', async () => {
  const result = await create.run(1, { ...input, client_phone: 'test-guest' }, ctx());
  expect(result.requires_reschedule).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});

test.each([
  'Да, запишите на отдельный новый визит 2 октября в 15:00. Визит 1 октября остаётся.',
  'Да, нужна ещё одна отдельная запись на 2 октября в 15:00.',
])('additional visit wording preserves the existing booking: %s', async patientLastText => {
  const result = await create.run(1, { ...input, patient_confirmed: true }, {
    ...ctx(), rescheduleRequested: false, patientLastText,
    patientRecentTexts: ['Мне нужна дополнительная запись', patientLastText],
    previousAssistantText: 'Дополнительный визит 2 октября в 15:00, прежнюю запись сохраняем. Записать?',
  });
  expect(result.created).toBe(true);
  expect(booking.createBookingRecord).toHaveBeenCalledTimes(1);
  expect(modify.rescheduleBookingRecord).not.toHaveBeenCalled();
});

test.each(['Нет, отдельный новый визит не нужен', 'Можно ещё одну отдельную запись?',
  'Перенесите запись вместо дополнительного визита'])('additional wording does not bypass refusal or transfer: %s', async patientLastText => {
  const result = await create.run(1, { ...input, patient_confirmed: true }, {
    ...ctx(), rescheduleRequested: false, patientLastText,
    patientRecentTexts: ['Мне нужна дополнительная запись', patientLastText],
    previousAssistantText: 'Дополнительный визит 2 октября в 15:00, прежнюю запись сохраняем. Записать?',
  });
  expect(result.error).toBeTruthy();
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});

test.each([
  'Да, отдельный новый визит 2 октября в 15:00. Визит 3 октября остаётся.',
  'Да, отдельный новый визит 3 октября в 15:00. Визит 1 октября остаётся.',
  'Да, отдельный новый визит 2 октября в 15:00 или 3 октября в 15:00.',
])('preserving a visit cannot hide unknown or conflicting target dates: %s', async patientLastText => {
  const result = await create.run(1, { ...input, patient_confirmed: true }, {
    ...ctx(), rescheduleRequested: false, patientLastText,
    previousAssistantText: 'Дополнительный визит 2 октября в 15:00, прежнюю запись сохраняем. Записать?',
  });
  expect(result.needs_confirmation).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});

test('a later refusal cannot reuse an older additional-booking request', async () => {
  const result = await create.run(1, input, { ...ctx(), rescheduleRequested: false,
    previousAssistantText: 'Дополнительная запись на 2 октября в 15:00?', patientLastText: 'Нет',
    patientRecentTexts: ['Хочу ещё одну запись', 'Нет'] });
  expect(result.requires_reschedule).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test('extra visit requires a matching proposal and fresh consent', async () => {
  const result = await create.run(1, input, { ...ctx(), rescheduleRequested: false,
    previousAssistantText: 'Дополнительная запись на 3 октября в 15:00?',
    patientRecentTexts: ['Хочу ещё одну запись', 'Да'] });
  expect(result.needs_confirmation).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test('retry for an already existing identical slot does not create another record', async () => {
  const result = await create.run(1, input, { ...ctx(), rescheduleRequested: false,
    previousAssistantText: '2 октября в 15:00. Записать?', liveBookings: [{ ...source, datetime: DT, staff_yc_id: 7 }] });
  expect(result).toMatchObject({ duplicate: true, record_id: 501 });
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test('guest history is read within the current salon, not replaced by owner history', async () => {
  const guest = String(10 ** 10);
  list.run.mockResolvedValueOnce({ bookings: [source] });
  const result = await create.run(9, { ...input, client_phone: guest }, { ...ctx(),
    liveBookings: [], rescheduleRequested: false, previousAssistantText: 'Записать на 2 октября в 15:00?' });
  expect(list.run).toHaveBeenCalledWith(9, {}, { clientPhone: guest, nowMs: NOW });
  expect(result.requires_reschedule).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});

test.each([
  { patientLastText: 'Нет, это время не подходит' },
  { patientLastText: 'Да, но на другой день' },
  { patientLastText: 'Да?' },
  { patientLastText: '' },
  { previousAssistantText: 'Перенести на 1 октября в 15:00?' },
  { previousAssistantText: 'Перенести на 2 октября в 16:00?' },
  { previousAssistantText: 'Перенести на 2 октября в 15:00 или 16:00?' },
  { previousAssistantText: 'Перенести 2 или 3 октября в 15:00?' },
  { previousAssistantText: 'Перенести на 2 октября 2027 года в 15:00?' },
  { previousAssistantText: 'Перенести на 15:00?' },
  { previousAssistantText: 'Не будем переносить существующую запись. 2 октября в 15:00?' },
  { previousAssistantText: 'Перенос на 2 октября в 15:00 вам не подходит?' },
])('strict text check (chain transfers, telemetry) rejects unconfirmed terms: %j', patch => {
  // С 2026-09-30 обычный перенос идёт по флагу модели patient_confirmed; строгий
  // разбор текста остался у цепочек/доп. визита и телеметрией (strictMismatch).
  const c = { ...ctx(), ...patch };
  expect(guard.transferConfirmed([{ record_id: 501, datetime: DT }], c)).toBe(false);
  expect(guard.strictMismatch({ record_id: 501, datetime: DT }, c)).toBe(true);
});
test('single transfer without patient_confirmed is rejected', async () => {
  const result = await move.run(1, { record_id: 501, datetime: DT }, ctx());
  expect(result.needs_confirmation).toBe(true);
  expect(modify.rescheduleBookingRecord).not.toHaveBeenCalled();
});
test('missing consent context fails closed', async () => {
  const result = await move.run(1, { record_id: 501, datetime: DT }, { clientPhone: '70000000000', nowMs: NOW });
  expect(result.needs_confirmation).toBe(true);
  expect(modify.rescheduleBookingRecord).not.toHaveBeenCalled();
});
test.each(['Да', 'Да, пожалуйста', 'Подтверждаю', '15:00', 'Давайте на 15.00'])('confirmed transfer: %s', async patientLastText => {
  const c = { ...ctx(), patientLastText };
  expect(guard.transferConfirmed([{ record_id: 501, datetime: DT }], c)).toBe(true);
  expect(guard.strictMismatch({ record_id: 501, datetime: DT }, c)).toBe(false);
  const result = await move.run(1, { record_id: 501, datetime: DT, patient_confirmed: true }, c);
  expect(result.rescheduled).toBe(true);
});
test('explicit time selects one of several times on a single offered date', async () => {
  const c = { ...ctx(), patientLastText: '15:00',
    previousAssistantText: '2 октября есть 15:00 или 16:00. На какое время перенести?' };
  expect(guard.transferConfirmed([{ record_id: 501, datetime: DT }], c)).toBe(true);
});
test('equivalent UTC timestamp uses the Moscow date and time', async () => {
  const result = await move.run(1, { record_id: 501, datetime: '2026-10-02T12:00:00Z', patient_confirmed: true }, ctx());
  expect(result.rescheduled).toBe(true);
});

test('chain transfer passes through the real single-transfer guard with exact bound targets', async () => {
  const links = [
    { service_yc_id: 101, staff_yc_id: 7, staff_name: 'Анна', service_title: 'Услуга А', datetime: DT, seance_length: 1800 },
    { service_yc_id: 102, staff_yc_id: 8, staff_name: 'Мария', service_title: 'Услуга Б', datetime: DT.replace('15:00', '15:30'), seance_length: 1800 },
  ];
  const c = { ...ctx(), previousAssistantText: 'Перенести на 2 октября: 15:00 у Анны, затем 15:30 у Марии?',
    liveBookings: [source, { ...source, record_id: 502, service_yc_ids: [102] }] };
  offers.remember(1, c.dialogKey, { o1: { chain: links, booking_mode: 'separate_records' } }, { nowMs: NOW });
  const result = await chainTool.run(1, { option_id: 'o1' }, c);
  expect(result).toMatchObject({ booked_all: true, rescheduled: true });
  expect(modify.prepareMove.mock.calls.map(c => c[1].recordId)).toEqual([501, 502]);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
  const bound = guard.withChainTransfer(c, links.map((l, i) => ({ ...l, record_id: 501 + i })));
  expect(guard.rescheduleRejection({ record_id: 999, datetime: DT, staff_yc_id: 7 }, bound).needs_confirmation).toBe(true);
  expect(guard.rescheduleRejection({ record_id: 501, datetime: DT.replace('15:00', '16:00'), staff_yc_id: 7 }, bound).needs_confirmation).toBe(true);
});

test('model arguments cannot fabricate chain consent', async () => {
  const result = await move.run(1, { record_id: 501, datetime: DT, confirmed: true, confirmedChainTransfer: true }, {
    ...ctx(), patientLastText: 'Нет', confirmedChainTransfer: true,
  });
  expect(result.needs_confirmation).toBe(true);
  expect(modify.rescheduleBookingRecord).not.toHaveBeenCalled();
});


test.each(['new', 'additional', 'guest'])('semantic consent creates a %s visit without a word whitelist', async kind => {
  const c = { ...ctx(), rescheduleRequested: false, patientLastText: 'Отлично, оформляйте, спасибо',
    liveBookings: kind === 'additional' ? [source] : [],
    previousAssistantText: kind === 'additional'
      ? 'Дополнительная запись на 2 октября в 15:00, прежнюю оставляем. Записать?'
      : '2 октября в 15:00. Записать?',
    patientRecentTexts: kind === 'additional' ? ['Хочу ещё одну запись, прежнюю оставьте'] : [],
  };
  const result = await create.run(1, { ...input, patient_confirmed: true,
    ...(kind === 'guest' ? { client_phone: 'test-guest', client_name: 'Гость' } : {}) }, c);
  expect(result.created).toBe(true);
  expect(booking.createBookingRecord).toHaveBeenCalledTimes(1);
});
test.each([false, 'true', null])('new booking rejects invalid confirmation flag %p', async patient_confirmed => {
  const result = await create.run(1, { ...input, patient_confirmed }, { ...ctx(),
    liveBookings: [], rescheduleRequested: false, previousAssistantText: '2 октября в 15:00. Записать?' });
  expect(result.needs_confirmation).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test('semantic consent cannot invent an unmentioned start', async () => {
  const result = await create.run(1, { ...input, patient_confirmed: true, datetime: DT.replace('15:00', '16:00') },
    { ...ctx(), liveBookings: [], rescheduleRequested: false, previousAssistantText: '2 октября в 15:00. Записать?' });
  expect(result.needs_confirmation).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});


test.each(['separate_records', 'single_record'])('semantic chain transfer reaches journal guard (%s)', async booking_mode => {
  const links = [
    { service_yc_id: 101, staff_yc_id: 7, staff_name: 'Анна', service_title: 'Услуга А', datetime: DT, seance_length: 1800 },
    { service_yc_id: 102, staff_yc_id: booking_mode === 'single_record' ? 7 : 8,
      staff_name: booking_mode === 'single_record' ? 'Анна' : 'Мария', service_title: 'Услуга Б',
      datetime: DT.replace('15:00', '15:30'), seance_length: 1800 },
  ];
  const c = { ...ctx(), patientLastText: 'Переносим, благодарю',
    previousAssistantText: booking_mode === 'single_record'
      ? 'Перенести с 1 октября на 2 октября к Анне в 15:00, обе услуги подряд?'
      : 'Перенести с 1 октября на 2 октября: 15:00 у Анны, затем 15:30 у Марии?',
    liveBookings: [source, { ...source, record_id: 502, service_yc_ids: [102] }],
  };
  offers.remember(1, c.dialogKey, { o1: { chain: links, booking_mode } }, { nowMs: NOW });
  const result = await chainTool.run(1, { option_id: 'o1', patient_confirmed: true }, c);
  expect(result).toMatchObject({ booked_all: true, rescheduled: true });
  expect(modify.prepareMove.mock.calls.map(call => call[1].recordId)).toEqual([501, 502]);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});
test.each([false, 'true'])('additional visit rejects invalid semantic consent %p', async patient_confirmed => {
  const result = await create.run(1, { ...input, patient_confirmed }, { ...ctx(), rescheduleRequested: false,
    previousAssistantText: 'Дополнительная запись на 2 октября в 15:00, прежнюю оставляем. Записать?',
    patientRecentTexts: ['Хочу ещё одну запись, прежнюю оставьте'] });
  expect(result.needs_confirmation).toBe(true);
  expect(booking.createBookingRecord).not.toHaveBeenCalled();
});

// Инцидент 2026-10-27 (79299778510): автоуведомление YClients «Ваша запись …
// перенесена» от 31.08 лежало в окне транскрипта и взводило rescheduleRequested,
// book_chain отказал новой записи как «переносу» → перевод на администратора.
describe('rescheduleMentioned — только сообщения пациента текущей переписки', () => {
  const ts = iso => Math.floor(Date.parse(iso) / 1000);
  // Хронология реального диалога (тексты сокращены, ключевые слова дословно).
  const incident = [
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-08-31T13:04:00+03:00'), text: 'Здравствуйте, да буду! А подскажите пожалуйста на всякий случай , может быть есть время на попозже ?' },
    { direction: 'outgoing', authored_by: 'operator', msg_ts: ts('2026-08-31T13:05:00+03:00'), text: 'Добрый день!🤍\nБудет окошко на 12:00, как вам?☺️' },
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-08-31T13:05:10+03:00'), text: 'Давайте на 12' },
    { direction: 'outgoing', authored_by: 'system', msg_ts: ts('2026-08-31T13:05:50+03:00'), text: 'Ваша запись в «PERI CLINIC» перенесена.\nНовое время записи 01.09.2026 в 12:00' },
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-09-30T11:23:00+03:00'), text: 'Здравствуйте, да' },
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-10-27T08:33:52+03:00'), text: 'Добрый день , можно записать на лазер ? 7 ноября' },
    { direction: 'outgoing', authored_by: 'agent', msg_ts: ts('2026-10-27T08:34:14+03:00'), text: 'Здравствуйте, Елизавета! Я Мила…' },
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-10-27T08:50:44+03:00'), text: 'Да' },
    { direction: 'outgoing', authored_by: 'agent', msg_ts: ts('2026-10-27T08:51:04+03:00'), text: 'Есть время на **13:00** или **15:30** — какое Вам удобнее?' },
    { direction: 'incoming', authored_by: null, msg_ts: ts('2026-10-27T08:51:13+03:00'), text: '13:00' },
  ];

  test('автоуведомление «запись перенесена» двухмесячной давности — не просьба о переносе', () => {
    expect(guard.rescheduleMentioned({ conversation: incident })).toBe(false);
  });

  test('сообщение клиники о переносе В ТЕКУЩЕЙ переписке — тоже не просьба пациента', () => {
    const rows = [
      { direction: 'outgoing', authored_by: 'agent', msg_ts: 1000, text: 'Могу перенести вашу запись на пятницу?' },
      { direction: 'incoming', msg_ts: 1060, text: 'А в 15 есть?' },
    ];
    expect(guard.rescheduleMentioned({ conversation: rows })).toBe(false);
  });

  test('«перенесите» пациента, за которым шёл вопрос, — признак есть (ради этого запасной путь)', () => {
    const rows = [
      { direction: 'incoming', msg_ts: 1000, text: 'Можно перенести мою запись на пятницу' },
      { direction: 'outgoing', authored_by: 'agent', msg_ts: 1030, text: 'На пятницу есть 12:00 и 15:00' },
      { direction: 'incoming', msg_ts: 1060, text: 'А в 16 есть?' },
    ];
    expect(guard.patientIntent(['Можно перенести мою запись на пятницу', 'А в 16 есть?'])).toBeNull();
    expect(guard.rescheduleMentioned({ conversation: rows })).toBe(true);
  });

  test('«перенесите» пациента из ПРОШЛОЙ переписки (разрыв ≥ 6 ч) не считается', () => {
    const rows = [
      { direction: 'incoming', msg_ts: 1000, text: 'Перенесите, пожалуйста, на завтра' },
      { direction: 'outgoing', msg_ts: 1100, text: 'Перенесла' },
      { direction: 'incoming', msg_ts: 1100 + 6 * 3600, text: 'Можно записаться на лазер?' },
    ];
    expect(guard.rescheduleMentioned({ conversation: rows })).toBe(false);
    // Разрыв короче границы — та же переписка.
    rows[2].msg_ts = 1100 + 6 * 3600 - 1;
    expect(guard.rescheduleMentioned({ conversation: rows })).toBe(true);
  });

  test('битый msg_ts не рвёт и не сдвигает границу', () => {
    const rows = [
      { direction: 'incoming', msg_ts: 1000, text: 'Перенесите на пятницу' },
      { direction: 'incoming', msg_ts: null, text: 'вот' },
      { direction: 'incoming', msg_ts: 1200, text: 'а в 15?' },
    ];
    expect(guard.rescheduleMentioned({ conversation: rows })).toBe(true);
  });

  test('без conversation — только роль user из messages, метки времени срезаны', () => {
    const messages = [
      { role: 'assistant', content: '[31.08 13:05] Ваша запись в «PERI CLINIC» перенесена.' },
      { role: 'user', content: '[27.10 08:51] 13:00' },
    ];
    expect(guard.rescheduleMentioned({ messages })).toBe(false);
    messages.push({ role: 'user', content: '[27.10 08:52] а перенести потом можно будет?' });
    expect(guard.rescheduleMentioned({ messages })).toBe(true);
    expect(guard.rescheduleMentioned()).toBe(false);
  });
});
