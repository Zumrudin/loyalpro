'use strict';

jest.mock('./db', () => ({ pool: { query: jest.fn() }, db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/journal/sessions', () => ({ parseSession: jest.fn(x => x), enqueueAgent: jest.fn() }));
jest.mock('./services/journal/payments-local', () => ({ loadContext: jest.fn() }));
jest.mock('./services/service-catalog', () => ({ forJournal: jest.fn() }));
jest.mock('./services/agent/identity', () => ({
  resolveLocalClient: jest.fn(),
  clientRecords: jest.fn(),
  ownsRecord: jest.fn(),
  phoneKey: jest.fn(value => value),
}));
jest.mock('./services/yclients-booking', () => { throw new Error('Remote booking module loaded'); });
jest.mock('./services/yclients-records', () => { throw new Error('Remote records module loaded'); });

const journal = require('./services/journal/sessions');
const payments = require('./services/journal/payments-local');
const catalog = require('./services/service-catalog');
const identity = require('./services/agent/identity');
const booking = require('./services/agent/booking');
const modify = require('./services/agent/booking-modify');

const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const datetime = date + 'T13:00:00+03:00';
const draft = { dialogKey: 'fixture-dialog', staffYcId: 7, serviceYcId: -21, datetime,
  clientPhone: 'fixture-contact', clientName: 'Fixture', commandKey: 10 };
const client = { id: 8, name: 'Fixture', phone: 'fixture-contact' };

beforeEach(() => {
  jest.clearAllMocks();
  identity.resolveLocalClient.mockResolvedValue(client);
  identity.ownsRecord.mockReturnValue(true);
  catalog.forJournal.mockResolvedValue({ services: [{ id: 21, recordServiceId: -21, staffIds: [7] }] });
});

test('saves a local create with a stable journal session and a signed record ID', async () => {
  identity.clientRecords.mockResolvedValue([{ id: -11, staff_id: draft.staffYcId, datetime,
    services: [{ id: draft.serviceYcId }] }]);
  journal.enqueueAgent.mockResolvedValueOnce([{ recordId: -11, outboxId: 11 }])
    .mockResolvedValueOnce([{ recordId: -11, outboxId: 11, replayed: true }]);
  expect(await booking.createBookingRecord(1, draft)).toEqual({ created: true, record_id: -11 });
  expect(await booking.createBookingRecord(1, draft)).toEqual({ created: false, duplicate: true, record_id: -11 });
  const session = journal.enqueueAgent.mock.calls[0][1][0];
  expect(session).toMatchObject({ create: { date, time: '13:00', staffId: 7, serviceIds: [21],
    serviceSource: 'internal', selectedClientId: 8 } });
  expect(journal.enqueueAgent.mock.calls[1][1][0].sessionId).toBe(session.sessionId);
});

test('checks current ownership under the journal transaction lock before moving a signed record', async () => {
  const record = { id: -11, staff_id: 7, attendance: 0, datetime, services: [{ id: -21 }], seance_length: 1800 };
  const query = jest.fn(async () => ({ rows: [client] }));
  payments.loadContext.mockResolvedValue({ record });
  journal.enqueueAgent.mockImplementation(async (_salon, [session], guard) => {
    await guard(query, { ...record, client: { localId: 9 } }, session);
    return [{ recordId: -11 }];
  });
  identity.ownsRecord.mockReturnValueOnce(true).mockReturnValueOnce(false);
  const out = await modify.rescheduleBookingRecord(1, { dialogKey: 'fixture-dialog', recordId: -11,
    clientPhone: client.phone, datetime: date + 'T14:00:00+03:00' });
  expect(out).toMatchObject({ ok: false, foreign: true });
});

test('does not modify service lines or time when cancelling a signed visit', async () => {
  payments.loadContext.mockResolvedValue({ record: { id: -11, staff_id: 7, attendance: 0, datetime, services: [{ id: -21 }] } });
  journal.enqueueAgent.mockResolvedValue([{ recordId: -11, outboxId: 42 }]);
  expect(await modify.cancelBookingRecord(1, { recordId: -11, clientPhone: client.phone })).toMatchObject({ ok: true, record_id: -11 });
  expect(journal.enqueueAgent.mock.calls[0][1]).toEqual([{ sessionId: expect.any(String), recordId: -11, status: 'cancel' }]);
});
