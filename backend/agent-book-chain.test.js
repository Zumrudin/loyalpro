'use strict';

const bookChain = require('./services/agent/tools/book-chain');
const offers = require('./services/agent/sequential-offers');

const nowMs = Date.parse('2026-07-30T09:00:00+03:00');
const CTX = { dialogKey: 'fixture-dialog', clientPhone: '+70000000000', clientName: 'Анна', nowMs };
const link = (id, staff, time, name = 'Анна') => ({
  service_yc_id: id, service_title: 'Услуга ' + id, staff_yc_id: staff, staff_name: name,
  datetime: '2026-07-30T' + time + ':00+03:00', seance_length: 3600,
});
const first = link(101, 7, '14:00');
const second = link(-21, 7, '15:00');
const remember = (...pairs) => offers.remember(1, CTX.dialogKey,
  Object.fromEntries(pairs), { nowMs });

function deps() {
  return {
    prepareCreate: jest.fn(async (_salon, input) => ({ draft: {
      dialogKey: CTX.dialogKey, staffYcId: input.staff_yc_id, serviceYcId: input.service_yc_id,
      datetime: input.datetime, seanceLength: input.seance_length, clientPhone: input.client_phone ?? CTX.clientPhone,
      clientName: input.client_name ?? CTX.clientName, comment: input.comment,
    } })),
    saveCreates: jest.fn(async (_salon, drafts) => ({ results: drafts.map((_draft, i) => ({ created: true, record_id: -555 - i })) })),
  };
}

beforeEach(() => offers._reset());

test('an expired or cross-tenant option cannot reach persistence', async () => {
  remember(['local', { booking_mode: 'separate_records', chain: [first] }]);
  const d = deps();
  expect(await bookChain.run(2, { option_id: 'local' }, CTX, d)).toMatchObject({ option_expired: true });
  expect(d.prepareCreate).not.toHaveBeenCalled();
  expect(d.saveCreates).not.toHaveBeenCalled();
});

test('a continuous single-record chain saves all services in one create', async () => {
  remember(['local', { booking_mode: 'single_record', chain: [first, second] }]);
  const d = deps();
  const result = await bookChain.run(1, { option_id: 'local', patient_confirmed: true, comment: 'Контекст' }, {
    ...CTX, previousAssistantText: '30 июля в 14:00 у Анны, обе услуги подряд. Записать?',
    patientLastText: 'Отлично, оформляйте, спасибо',
  }, d);
  expect(result).toMatchObject({ booked_all: true, records: [{ record_id: -555, service_yc_ids: [101, -21], services_count: 2 }] });
  expect(d.prepareCreate).toHaveBeenCalledTimes(2);
  expect(d.saveCreates).toHaveBeenCalledTimes(1);
  expect(d.saveCreates.mock.calls[0][1]).toEqual([expect.objectContaining({
    serviceYcIds: [101, -21], serviceDurations: [3600, 3600], datetime: first.datetime, comment: 'Контекст',
  })]);
});

test.each(['gap', 'duplicate', 'different specialist'])('rejects nonrepresentable single visit (%s)', async kind => {
  const item = kind === 'gap' ? { ...second, datetime: second.datetime.replace('15:00', '15:15') }
    : kind === 'duplicate' ? { ...second, service_yc_id: first.service_yc_id } : { ...second, staff_yc_id: 99 };
  remember(['local', { booking_mode: 'single_record', chain: [first, item] }]);
  const d = deps();
  expect(await bookChain.run(1, { option_id: 'local' }, CTX, d)).toMatchObject({ option_expired: true });
  expect(d.saveCreates).not.toHaveBeenCalled();
});

test('a second specialist and a retained gap are saved in one batch', async () => {
  const later = link(-21, 8, '15:30', 'Мария');
  remember(['local', { booking_mode: 'separate_records', chain: [first, later] }]);
  const d = deps();
  const result = await bookChain.run(1, { option_id: 'local', patient_confirmed: true }, {
    ...CTX, previousAssistantText: '30 июля 14:00 у Анны, затем 15:30 у Марии. Записать?',
    patientLastText: 'Да', slotEvidence: { has: () => false }, patientText: 'fixtures',
  }, d);
  expect(result).toMatchObject({ booked_all: true, records: [{ record_id: -555 }, { record_id: -556 }] });
  expect(d.saveCreates).toHaveBeenCalledTimes(1);
  expect(d.saveCreates.mock.calls[0][1]).toMatchObject([
    { staffYcId: 7, datetime: first.datetime }, { staffYcId: 8, datetime: later.datetime },
  ]);
  expect(d.prepareCreate.mock.calls[0][2]).not.toHaveProperty('slotEvidence');
  expect(d.prepareCreate.mock.calls[0][2]).not.toHaveProperty('patientText');
});

test('an anchored existing visit is checked under lock and only the new visit is saved', async () => {
  remember(['local', { booking_mode: 'separate_records', anchored: true, chain: [{ ...first, already_booked: true }, second] }]);
  const d = deps();
  const result = await bookChain.run(1, { option_id: 'local' }, {
    ...CTX, liveBookings: [{ record_id: -1, datetime: first.datetime, staff_yc_id: 7, service_yc_ids: [101], seance_length: 3600 }],
  }, d);
  expect(result).toMatchObject({ booked_all: true, records: [{ service_yc_id: -21 }] });
  expect(d.saveCreates.mock.calls[0][1]).toHaveLength(1);
  expect(d.saveCreates.mock.calls[0][2]).toEqual(expect.any(Function));
});

test('invalidating a later stage during preparation causes no writes', async () => {
  remember(['local', { booking_mode: 'separate_records', chain: [first, second] }]);
  const d = deps();
  d.prepareCreate.mockResolvedValueOnce({ draft: {} }).mockResolvedValueOnce({ error: 'Действие недоступно.' });
  const result = await bookChain.run(1, { option_id: 'local' }, CTX, d);
  expect(result).toMatchObject({ booked_all: false, partial: false, records: [], failed_at: second.service_title });
  expect(d.saveCreates).not.toHaveBeenCalled();
});

test('reports no partial success on conflict in a batch', async () => {
  remember(['local', { booking_mode: 'separate_records', chain: [first, second] }]);
  const d = deps();
  d.saveCreates.mockResolvedValue({ error: 'Время недоступно.' });
  expect(await bookChain.run(1, { option_id: 'local' }, CTX, d))
    .toMatchObject({ booked_all: false, partial: false, records: [], hint: expect.stringContaining('get_sequential_slots') });
  expect(offers.peek(1, CTX.dialogKey, { nowMs }).local.booked).toBeUndefined();
});

test('the replay still returns both stored IDs and keeps the option off the active list', async () => {
  remember(['local', { booking_mode: 'separate_records', chain: [first, second] }]);
  const d = deps();
  d.saveCreates.mockResolvedValue({ results: [{ duplicate: true, record_id: -555 }, { duplicate: true, record_id: -556 }] });
  const firstResult = await bookChain.run(1, { option_id: 'local' }, CTX, d);
  expect(firstResult).toMatchObject({ booked_all: true, records: [{ record_id: -555 }, { record_id: -556 }] });
  expect(offers.renderOffers(offers.peek(1, CTX.dialogKey, { nowMs }), { nowMs })).toEqual([]);
  expect(offers.take(1, CTX.dialogKey, 'local', { nowMs })).toBeTruthy();
  expect(await bookChain.run(1, { option_id: 'local' }, CTX, d)).toEqual(firstResult);
});

test('a chain still requests missing contacts before saving a guest or patient', async () => {
  remember(['local', { booking_mode: 'single_record', chain: [first, second] }]);
  const d = deps();
  d.prepareCreate.mockResolvedValue({ needs_phone: true, error: 'Нет контакта' });
  expect(await bookChain.run(1, { option_id: 'local' }, CTX, d)).toMatchObject({
    needs_phone: true, booked_all: false, partial: false, records: [], contact_facts: expect.any(Array),
  });
  expect(d.saveCreates).not.toHaveBeenCalled();
});
