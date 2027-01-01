'use strict';

jest.mock('./db', () => ({ pool: { query: jest.fn() } }));
jest.mock('./services/journal/sessions', () => ({ parseSession: data => data, enqueueAgent: jest.fn() }));
jest.mock('./services/service-catalog', () => ({ forJournal: jest.fn() }));
jest.mock('./services/agent/identity', () => ({ resolveLocalClient: jest.fn(), phoneKey: value => value }));

const { pool } = require('./db');
const sessions = require('./services/journal/sessions');
const catalog = require('./services/service-catalog');
const identity = require('./services/agent/identity');
const booking = require('./services/agent/booking');

const draft = { dialogKey: 'fixture-dialog', staffYcId: 7, serviceYcId: -21, datetime: '2099-12-01T14:00:00+03:00',
  clientPhone: '70000000000', clientName: 'Private fixture name', comment: 'Private fixture comment', commandKey: 10 };

beforeEach(() => {
  jest.resetAllMocks();
  identity.resolveLocalClient.mockResolvedValue(null);
  catalog.forJournal.mockResolvedValue({ services: [{ id: 21, recordServiceId: -21, staffIds: [7] }] });
});

test.each([true, false])('booking events avoid contacts and diagnostic text, save succeeds=%s', async saved => {
  if (saved) sessions.enqueueAgent.mockResolvedValue([{ recordId: -1, outboxId: 1 }]);
  else sessions.enqueueAgent.mockRejectedValue(new Error('Private fixture SQL parameter'));
  const out = await booking.createBookingRecord(5, draft);
  const event = pool.query.mock.calls[0][1];
  expect(event[0]).toBe(5);
  expect(event[2]).toBe(saved ? 'booking_created' : 'booking_failed');
  const publicData = JSON.stringify([out, event]);
  for (const data of [draft.clientPhone, draft.clientName, draft.comment, 'Private fixture SQL parameter']) {
    expect(publicData).not.toContain(data);
  }
  expect(out).toMatchObject({ created: saved });
});
