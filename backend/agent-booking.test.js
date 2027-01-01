'use strict';

jest.mock('./db', () => ({ pool: { query: jest.fn() } }));
jest.mock('./services/journal/sessions', () => ({ parseSession: jest.fn(x => x), enqueueAgent: jest.fn() }));
jest.mock('./services/service-catalog', () => ({ forJournal: jest.fn() }));
jest.mock('./services/agent/identity', () => ({ resolveLocalClient: jest.fn(), clientRecords: jest.fn(), phoneKey: jest.fn(value => value) }));
jest.mock('./services/yclients-booking', () => { throw new Error('Remote booking module loaded'); });
jest.mock('./services/yclients-records', () => { throw new Error('Remote records module loaded'); });

const { pool } = require('./db');
const { JournalError } = require('./services/journal/model');
const sessions = require('./services/journal/sessions');
const catalog = require('./services/service-catalog');
const identity = require('./services/agent/identity');
const booking = require('./services/agent/booking');

const draft = { dialogKey: 'fixture-dialog', staffYcId: 7, serviceYcId: -21, datetime: '2099-12-01T14:00:00+03:00',
  clientPhone: '70000000000', clientName: 'Fixture', commandKey: 10, seanceLength: 1800 };
const client = { id: 9, phone: draft.clientPhone, name: draft.clientName };

beforeEach(() => {
  jest.resetAllMocks();
  sessions.parseSession.mockImplementation(value => value);
  identity.phoneKey.mockImplementation(value => value);
  identity.resolveLocalClient.mockResolvedValue(client);
  catalog.forJournal.mockResolvedValue({ services: [
    { id: 21, recordServiceId: -21, staffIds: [7], duration: 30 }, { id: 22, yclientsId: 102, staffIds: [8], duration: 30 },
  ] });
});

test('idempotency keys distinguish salons, dialog, contact and separate patient messages', () => {
  const values = [
    [1, 'create', 'dialog-a', 'contact-a', 10, [21]],
    [2, 'create', 'dialog-a', 'contact-a', 10, [21]],
    [1, 'create', 'dialog-b', 'contact-a', 10, [21]],
    [1, 'create', 'dialog-a', 'contact-b', 10, [21]],
    [1, 'create', 'dialog-a', 'contact-a', 11, [21]],
    [1, 'create', 'dialog-a', 'contact-a', 10, [22]],
  ];
  const ids = values.map(args => booking.stableSessionId(...args));
  expect(booking.stableSessionId(...values[0])).toBe(ids[0]);
  expect(new Set(ids).size).toBe(values.length);
  expect(ids[0]).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-8[a-f\d]{3}-[a-f\d]{12}$/);
});

test('blocks a catalog service missing its staff assignment', async () => {
  expect(await booking.createBookingRecord(1, { ...draft, staffYcId: 8 })).toMatchObject({ created: false, code: 'service_assignment' });
  expect(sessions.enqueueAgent).not.toHaveBeenCalled();
});

test('selected local client is checked in the salon at save time', async () => {
  const query = jest.fn(async () => ({ rows: [{ phone: '70000000001' }] }));
  sessions.enqueueAgent.mockImplementation(async (_salon, [session], guard) => guard(query, null, session, { duration: 30 }));
  expect(await booking.createBookingRecord(1, draft)).toMatchObject({ created: false, code: 'edit_conflict' });
  expect(query).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND id=$2 FOR SHARE'), [1, 9]);
});

test('separate parts reach the journal as one atomic batch', async () => {
  sessions.enqueueAgent.mockResolvedValue([{ recordId: -1, outboxId: 1 }, { recordId: -2, outboxId: 2 }]);
  const out = await booking.createBookingRecords(2, [draft, {
    ...draft, serviceYcId: 102, staffYcId: 8, datetime: '2099-12-01T14:30:00+03:00',
  }]);
  expect(out.results).toEqual([{ created: true, record_id: -1 }, { created: true, record_id: -2 }]);
  expect(sessions.enqueueAgent).toHaveBeenCalledTimes(1);
  expect(sessions.enqueueAgent.mock.calls[0][1]).toMatchObject([
    { create: { serviceIds: [21], time: '14:00' } }, { create: { serviceIds: [22], time: '14:30' } },
  ]);
});

test('a late conflict produces no claimed successes', async () => {
  sessions.enqueueAgent.mockRejectedValue(new JournalError(409, 'Время уже занято.', 'slot_taken'));
  expect(await booking.createBookingRecords(2, [draft, { ...draft, datetime: '2099-12-01T14:30:00+03:00' }]))
    .toMatchObject({ created: false, code: 'slot_taken' });
  expect(pool.query.mock.calls.every(([, args]) => args[2] !== 'booking_created')).toBe(true);
});

test('unexpected storage failures require review and their details stay private', async () => {
  sessions.enqueueAgent.mockRejectedValue(new Error('fixture-private-db-value'));
  const out = await booking.createBookingRecord(2, draft);
  expect(out).toMatchObject({ created: false, review_required: true });
  expect(JSON.stringify([out, pool.query.mock.calls])).not.toContain('fixture-private-db-value');
});

test('a retry acknowledges a saved negative record even if event logging is unavailable', async () => {
  pool.query.mockRejectedValue(new Error('fixture-write-outage'));
  identity.clientRecords.mockResolvedValue([{ id: -4, staff_id: draft.staffYcId, datetime: draft.datetime,
    services: [{ id: draft.serviceYcId }] }]);
  sessions.enqueueAgent.mockResolvedValue([{ recordId: -4, outboxId: 4, replayed: true }]);
  expect(await booking.createBookingRecord(1, draft)).toEqual({ created: false, duplicate: true, record_id: -4 });
});

test('read-only history search is scoped and reads failure count after the last success', async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ n: 2 }] });
  expect(await booking.countBookingFailuresSinceSuccess(7, 'fixture-dialog')).toBe(2);
  expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("kind = 'booking_created'"), [7, 'fixture-dialog']);
});
