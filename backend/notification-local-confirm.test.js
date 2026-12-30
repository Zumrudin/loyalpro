'use strict';

jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() } }));
jest.mock('./services/journal/sessions', () => ({ parseSession: data => data, enqueue: jest.fn() }));
const { db } = require('./db');
const sessions = require('./services/journal/sessions');
const { confirm } = require('./services/notifications/local-confirm');

// Canonical placeholder number from the Russian national numbering format.
const phone = String(7 * 10 ** 10);
const record = { id: 501, attendance: 0, datetime: '2099-12-30T12:00:00+03:00', client: {id: 20} };
const job = { yclients_record_id: 501, visit_datetime: record.datetime, phone, client_id: 11 };
let current;
let cfg;

beforeEach(() => {
  jest.clearAllMocks();
  current = record;
  cfg = { mode: 'live' };
  const query = jest.fn(async sql => {
    if (sql.includes('notification_settings')) return { rows: cfg ? [cfg] : [] };
    if (sql.includes('FROM clients')) return { rows: [{ id: 11, yclients_client_id: 20, phone }] };
    return { rows: [] };
  });
  // The actual journal invokes the guard under its salon transaction lock and
  // aborts the save if the guard throws.
  sessions.enqueue.mockImplementation(async (salonId, userId, session, permissions, guard) => guard(query, current));
});

test('accepts a legacy reminder for a still waiting visit after the source switches', async () => {
  expect(await confirm(2, job)).toEqual({ ok: true });
  expect(sessions.enqueue.mock.calls[0][2]).toMatchObject({ recordId: 501, status: 'confirm' });
});

test('an unsent visit that gained a YC alias is confirmed using the current record', async () => {
  db.oneOrNone.mockResolvedValueOnce({yclients_record_id: 501});
  expect(await confirm(2, {...job, yclients_record_id: -90})).toEqual({ ok: true });
  expect(db.oneOrNone.mock.calls[0][1]).toEqual([2, 90]);
  expect(sessions.enqueue.mock.calls[0][2].recordId).toBe(501);
});

test.each([
  {datetime: '2099-12-30T13:00:00+03:00'}, {attendance: -1}, {attendance: 2}, {deleted: true},
])('rejects a reminder when the visit has changed', async patch => {
  current = {...record, ...patch};
  expect(await confirm(2, job)).toEqual({ ok: false });
});

test('does not confirm when the source has switched back before the save', async () => {
  cfg = null;
  expect(await confirm(2, job)).toEqual({ ok: false });
});

test('rejects an obsolete client link', async () => {
  expect(await confirm(2, {...job, client_id: 12})).toEqual({ ok: false });
});
