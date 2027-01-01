'use strict';

jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() }, pool: { query: jest.fn() } }));
jest.mock('./services/agent/identity', () => ({
  ...jest.requireActual('./services/agent/identity'),
  resolveLocalClient: jest.fn(),
}));
jest.mock('./services/journal/payments-local', () => ({ loadContext: jest.fn() }));
jest.mock('./services/journal/sessions', () => ({
  ...jest.requireActual('./services/journal/sessions'),
  enqueueAgent: jest.fn(),
}));
jest.mock('./services/service-catalog', () => ({ forJournal: jest.fn() }));
jest.mock('./services/yclients-booking', () => { throw new Error('Внешний модуль записи недоступен'); });
jest.mock('./services/yclients-records', () => { throw new Error('Внешний модуль визитов недоступен'); });

const { db, pool } = require('./db');
const identity = require('./services/agent/identity');
const journal = require('./services/journal/sessions');
const payments = require('./services/journal/payments-local');
const catalog = require('./services/service-catalog');
const model = require('./services/journal/model');
const { createSlotEvidence } = require('./services/agent/slot-evidence');
const { cancelBookingRecord, rescheduleBookingRecord, modifyBookingServices, verifyAnchor } = require('./services/agent/booking-modify');

const phone = String(7 * 10 ** 10);
const client = { id: 8, phone, yclients_client_id: 17 };
const record = {
  id: 555, staff_id: 7, attendance: 0, datetime: '2027-01-05T12:00:00+03:00',
  seance_length: 3600, client: { localId: client.id }, services: [{ id: 10, cost: 123 }],
};
const date = '2027-01-06';
const datetime = date + 'T13:00:00+03:00';
const draft = { recordId: record.id, clientPhone: phone, dialogKey: 'fixture-dialog', commandKey: 10 };
const move = { ...draft, datetime };
const service = { recordServiceId: -21, duration: 30, staffIds: [7],
  staffDetails: [{ id: 7, duration: 45, priceMin: 0 }], priceMin: 50 };

const session = () => journal.enqueueAgent.mock.calls[0][1][0];
const eventKinds = () => pool.query.mock.calls.map(([, params]) => params[2]);
const read = (patch = {}) => payments.loadContext.mockResolvedValue({ record: { ...record, ...patch } });
function offered(serviceId, length) {
  const evidence = createSlotEvidence();
  evidence.add('get_available_slots', { staff_yc_id: 7, service_yc_id: serviceId, date },
    { slots: [{ datetime, seance_length: length }] });
  return evidence;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T10:00:00+03:00'));
  identity.resolveLocalClient.mockResolvedValue(client);
  catalog.forJournal.mockResolvedValue({ services: [service] });
  db.oneOrNone.mockResolvedValue(null);
  journal.enqueueAgent.mockImplementation(async (_salon, [draft], guard) => {
    const { record } = await payments.loadContext(_salon, draft.recordId);
    await guard(async () => ({ rows: [client] }), record, draft);
    return [{ recordId: draft.recordId }];
  });
  read();
});

afterEach(() => jest.restoreAllMocks());

describe('отмена визита', () => {
  test('передаёт в журнал только статус отмены и пишет одно событие', async () => {
    expect(await cancelBookingRecord(1, draft)).toEqual({ ok: true, record_id: record.id });
    expect(session()).toMatchObject({ recordId: record.id, status: 'cancel' });
    expect(session()).not.toHaveProperty('move');
    expect(session()).not.toHaveProperty('edit');
    expect(eventKinds()).toEqual(['booking_cancelled']);
  });

  test('после отмены повтор команды не сохраняет вторую сессию', async () => {
    await cancelBookingRecord(1, draft);
    read({ attendance: -1 });
    expect(await cancelBookingRecord(1, draft)).toEqual({ ok: true, record_id: record.id, already: true });
    expect(journal.enqueueAgent).toHaveBeenCalledTimes(1);
    expect(eventKinds()).toEqual(['booking_cancelled']);
  });

  test('чужая запись не отменяется', async () => {
    read({ client: { localId: 99 } });
    expect(await cancelBookingRecord(1, draft)).toMatchObject({ ok: false, foreign: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('сохранённый отрицательный ID разрешается внутри того же салона', async () => {
    db.oneOrNone.mockResolvedValueOnce({ yclients_record_id: record.id });
    expect(await cancelBookingRecord(1, { ...draft, recordId: -42 })).toMatchObject({ ok: true, record_id: record.id });
    expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1'), [1, 42]);
    expect(payments.loadContext).toHaveBeenCalledWith(1, record.id);
  });
});

describe('перенос визита', () => {
  test('сохраняет только целевое время и специалиста, ведёт учёт по Москве', async () => {
    const result = await rescheduleBookingRecord(1, { ...move, datetime: date + 'T10:00:00Z' });
    expect(result).toMatchObject({ ok: true, record_id: record.id });
    expect(session()).toMatchObject({ recordId: record.id, move: { date, time: '13:00', staffId: 7 } });
    expect(session()).not.toHaveProperty('edit');
    expect(eventKinds()).toEqual(['booking_rescheduled']);
  });

  test('сокращение смены приводит к конфликту для полной длительности, без события', async () => {
    const resource = { id: 71 };
    read({ technical_break_duration: 900, resource_instance_ids: [resource.id] });
    journal.enqueueAgent.mockRejectedValueOnce(new model.JournalError(409, 'Окно занято.', 'slot_taken'));
    const result = await rescheduleBookingRecord(1, { ...move, seanceLength: 900 });
    expect(result).toMatchObject({ ok: false, code: 'slot_taken', record: {
      seance_length: 3600, technical_break_duration: 900, resource_instance_ids: [71],
    } });
    expect(eventKinds()).toEqual([]);
  });

  test.each([
    { services: [{ id: 99 }] }, { services: [] }, { deleted: true },
    { attendance: -1 }, { attendance: 1 }, { client: null }, { client: { localId: 99 } },
  ])('не сохраняет перенос при изменившихся услугах или недействительной записи (%j)', async change => {
    read(change);
    expect(await rescheduleBookingRecord(1, { ...move, expectedServiceYcIds: [10] })).toMatchObject({ ok: false });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('повтор уже выполненного переноса не сохраняет новую сессию', async () => {
    read({ datetime });
    expect(await rescheduleBookingRecord(1, move)).toMatchObject({ ok: true, already: true, record_id: record.id });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
    expect(eventKinds()).toEqual([]);
  });

  test('устаревшее время исходного визита блокирует ещё не выполненный перенос', async () => {
    expect(await rescheduleBookingRecord(1, { ...move, expectedDatetime: '2027-01-05T11:00:00+03:00' }))
      .toMatchObject({ ok: false });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('проверяет услугу, для которой было предложено время', async () => {
    expect(await rescheduleBookingRecord(1, { ...move, slotEvidence: offered(999, 3600) }))
      .toMatchObject({ ok: false, wrongService: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('слот на меньшую длительность не разрешает перенос всего визита', async () => {
    expect(await rescheduleBookingRecord(1, { ...move, slotEvidence: offered(10, 1800) }))
      .toMatchObject({ ok: false, shortSlot: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('подтверждённое подходящее окно доходит до локальной сессии', async () => {
    expect(await rescheduleBookingRecord(1, { ...move, slotEvidence: offered(10, 3600) }))
      .toMatchObject({ ok: true });
    expect(journal.enqueueAgent).toHaveBeenCalledTimes(1);
  });

  test('проверяет владельца под блокировкой салона перед фиксацией', async () => {
    const query = jest.fn(async () => ({ rows: [client] }));
    journal.enqueueAgent.mockImplementation(async (_salon, [s], guard) => {
      await guard(query, { ...record, client: { localId: 99 } }, s);
    });
    expect(await rescheduleBookingRecord(1, move)).toMatchObject({ ok: false, foreign: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND id=$2 FOR SHARE'), [1, client.id]);
    expect(eventKinds()).toEqual([]);
  });

  test('изменение версии под блокировкой блокирует устаревший перенос', async () => {
    journal.enqueueAgent.mockImplementation(async (_salon, [s], guard) => {
      await guard(async () => ({ rows: [client] }), { ...record, seance_length: 4500 }, s);
    });
    expect(await rescheduleBookingRecord(1, move)).toMatchObject({ ok: false, code: 'edit_conflict' });
    expect(eventKinds()).toEqual([]);
  });

  test('ошибка чтения требует ручной проверки, повторного сохранения нет', async () => {
    journal.enqueueAgent.mockRejectedValueOnce(new Error('synthetic read failure'));
    expect(await rescheduleBookingRecord(1, move)).toMatchObject({ ok: false, review_required: true });
    expect(journal.enqueueAgent).toHaveBeenCalledTimes(1);
    expect(eventKinds()).toEqual([]);
  });

  test('проверенный якорь сверяет техперерыв исходного визита', async () => {
    const expected = { record_id: record.id, datetime: record.datetime, staff_yc_id: record.staff_id,
      service_yc_ids: [10], seance_length: 3600, technical_break_duration: 300 };
    read({ technical_break_duration: 300 });
    await expect(verifyAnchor(1, phone, expected, '2027-01-05T13:05:00+03:00')).resolves.toBeUndefined();
    await expect(verifyAnchor(1, phone, expected, '2027-01-05T13:00:00+03:00')).rejects.toMatchObject({ code: 'edit_conflict' });
    read({ technical_break_duration: 600 });
    await expect(verifyAnchor(1, phone, expected, datetime)).rejects.toMatchObject({ code: 'edit_conflict' });
  });
});

describe('изменение набора услуг', () => {
  test('локальная услуга добавляется по длительности и цене специалиста, историческая цена сохранена', async () => {
    const result = await modifyBookingServices(1, { ...draft, addServiceYcIds: [-21] });
    expect(result).toMatchObject({ ok: true, services_count: 2, seance_length: 6300 });
    expect(session()).toMatchObject({ edit: { seanceLength: 105, servicesVersion: model.servicesRevision(record),
      lines: [{ serviceId: 10, total: 123 }, { serviceId: -21, total: 0 }],
    } });
    expect(catalog.forJournal).toHaveBeenCalledWith(1, { includeLocal: true });
    expect(eventKinds()).toEqual(['booking_services_modified']);
  });

  test('последнюю услугу нельзя удалить', async () => {
    expect(await modifyBookingServices(1, { ...draft, removeServiceYcIds: [10] }))
      .toMatchObject({ ok: false, removed_all: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('перекрытие существующей записи останавливает сохранение и не создаёт событие', async () => {
    journal.enqueueAgent.mockRejectedValueOnce(new model.JournalError(409, 'Окно занято.', 'slot_taken'));
    expect(await modifyBookingServices(1, { ...draft, addServiceYcIds: [-21] }))
      .toMatchObject({ ok: false, overlaps: true });
    expect(eventKinds()).toEqual([]);
  });

  test('снятие назначения услуги у специалиста закрывает редактирование', async () => {
    catalog.forJournal.mockResolvedValueOnce({ services: [{ ...service, staffIds: [9] }] });
    expect(await modifyBookingServices(1, { ...draft, addServiceYcIds: [-21] }))
      .toMatchObject({ ok: false, invalid_service: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test('чужая запись не редактируется', async () => {
    read({ client: { localId: 99 } });
    expect(await modifyBookingServices(1, { ...draft, addServiceYcIds: [-21] }))
      .toMatchObject({ ok: false, foreign: true });
    expect(journal.enqueueAgent).not.toHaveBeenCalled();
  });

  test.each([
    { add: [], remove: [10], snapshot: undefined, duration: 120 },
    { add: [-21], remove: [10], snapshot: undefined, duration: 165 },
    { add: [-21], remove: [10], snapshot: 1800, duration: 135 },
    { add: [-21], remove: [10, 20], snapshot: undefined, duration: 45 },
  ])('сохраняет историческую длительность при изменении услуг (%j)', async ({ add, remove, snapshot, duration }) => {
    read({ seance_length: 7200, services: [{ id: 10, cost: 100, seance_length: snapshot }, { id: 20, cost: 222 }] });
    const result = await modifyBookingServices(1, { ...draft, addServiceYcIds: add, removeServiceYcIds: remove });
    expect(result).toMatchObject({ ok: true, seance_length: duration * 60 });
    expect(session().edit.seanceLength).toBe(duration);
    if (!remove.includes(20)) expect(session().edit.lines).toContainEqual(expect.objectContaining({ serviceId: 20, total: 222 }));
  });
});
