'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic', JOURNAL_LOCAL_FIRST: true }));
jest.mock('./db', () => ({ withTransaction: jest.fn() }));
jest.mock('./services/journal/yclients', () => ({ list: jest.fn(), records: jest.fn(), getStaffSchedule: jest.fn(), setStaffSchedule: jest.fn() }));
jest.mock('./services/journal/sources', () => ({ local: jest.fn() }));
jest.mock('./services/journal/sessions', () => ({ lockSalon: jest.fn() }));
const { withTransaction } = require('./db');
const yc = require('./services/journal/yclients');
const sources = require('./services/journal/sources');
const m = require('./services/journal/model');
const svc = require('./services/journal/staff-schedule');
const overlay = require('./services/journal/schedule-overlay');
const sessions = require('./services/journal/sessions');
const date = '2030-04-01', staffId = 5, id = '12345678-1234-4123-8123-123456789012';
const slots = [{ from: '09:00', to: '18:00' }];
const day = [{ staff_id: staffId, date, slots, is_working: 1, busy_intervals: [] }];
const request = { sessionId: id, staffId, date, action: 'break', start: '12:00', end: '13:00' };
const target = [{ from: '09:00', to: '12:00' }, { from: '13:00', to: '18:00' }];
const draft = { operationId: id, staffId, date, slots: target, baseVersion: svc.versionOf({ staffId, date, slots }) };
let conn, src;
beforeEach(() => {
  jest.resetAllMocks();
  conn = { query: jest.fn(async sql => ({ rows: sql.includes('INSERT INTO journal_outbox') ? [{ id: 21 }] : [] })) };
  withTransaction.mockImplementation(fn => fn(conn));
  src = { kind: 'local', staff: jest.fn(async () => [{ id: staffId }]), schedule: jest.fn(async () => day), records: jest.fn(async () => []) };
  sources.local.mockReturnValue(src);
});
test.each([{ date: '2030-02-30' }, { start: '25:00' }, { end: '11:00' }, { staffId: -1 }, { sessionId: 'bad' }, { action: 'edit' }])('invalid input %j', patch => expect(() => svc.parse({ ...request, ...patch })).toThrow());
test('parse strips client tenant; break splits, add/remove target the whole day', () => {
  expect(svc.parse({ ...request, salonId: 99 })).toEqual(request);
  expect(svc.applyAction(request, day).slots).toEqual(target);
  expect(svc.applyAction({ ...request, action: 'remove' }, day).slots).toEqual([]);
  expect(svc.applyAction({ ...request, action: 'add' }, [{ date, is_working: 0, slots: [] }]).slots).toEqual([{ from: '12:00', to: '13:00' }]);
  expect(() => svc.applyAction({ ...request, start: '09:00' }, day)).toThrow();
  expect(() => svc.applyAction({ ...request, start: '11:30', end: '13:30' }, [{ ...day[0], slots: target }])).toThrow();
});
test('add accepts multiple breaks as one canonical full-day snapshot', () => {
  const add = svc.parse({
    ...request, action: 'add', start: '10:00', end: '22:00',
    breaks: [{ start: '17:00', end: '17:30' }, { start: '13:00', end: '14:00' }],
  });
  expect(add.breaks).toEqual([{ start: '13:00', end: '14:00' }, { start: '17:00', end: '17:30' }]);
  expect(svc.applyAction(add, [{ date, is_working: 0, slots: [] }]).slots).toEqual([
    { from: '10:00', to: '13:00' }, { from: '14:00', to: '17:00' }, { from: '17:30', to: '22:00' },
  ]);
  // Old callers that omit `breaks` retain the old parsed shape and one slot.
  const legacy = svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00' });
  expect(legacy).not.toHaveProperty('breaks');
  expect(svc.applyAction(legacy, [{ date, is_working: 0, slots: [] }]).slots).toEqual([{ from: '10:00', to: '22:00' }]);
});
test.each([
  { breaks: {} },
  { breaks: [null] },
  { breaks: [{ start: '12:00', end: '12:00' }] },
  { breaks: [{ start: '09:30', end: '11:00' }] },
  { breaks: [{ start: '21:00', end: '22:00' }] },
  { breaks: [{ start: '12:00', end: '14:00' }, { start: '13:00', end: '15:00' }] },
  { breaks: Array.from({ length: 21 }, () => ({ start: '12:00', end: '12:05' })) },
])('add rejects invalid breaks %#', patch => {
  expect(() => svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00', ...patch })).toThrow();
});
test('adjacent add breaks are valid and collapse without an artificial work gap', () => {
  const add = svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00', breaks: [
    { start: '12:00', end: '13:00' }, { start: '13:00', end: '14:00' },
  ] });
  expect(svc.applyAction(add, [{ date, is_working: 0, slots: [] }]).slots).toEqual([
    { from: '10:00', to: '12:00' }, { from: '14:00', to: '22:00' },
  ]);
});
const record = (time, seconds = 3600) => ({ id: 7, staff_id: staffId, datetime: `${date}T${time}:00+03:00`, seance_length: seconds });
test('conflicts include technical breaks, adjacent intervals remain allowed', () => {
  expect(() => svc.assertNoConflicts([record('11:00')], staffId, date, slots, target)).not.toThrow();
  expect(() => svc.assertNoConflicts([{ ...record('11:00'), technical_break_duration: 300 }], staffId, date, slots, target)).toThrow();
  expect(() => svc.assertNoConflicts([record('12:00')], staffId, date, slots, target)).toThrow();
  expect(() => svc.assertNoConflicts([{ ...record('12:00'), staff_id: 99 }], staffId, date, slots, target)).not.toThrow();
  expect(() => svc.assertNoConflicts([], staffId, date, slots, target, [{ from: '12:00', to: '12:30' }])).toThrow();
});
test('cross-midnight record is checked in Moscow time', () => {
  const r = { ...record('00:00', 7200), datetime: '2030-03-31T23:30:00+03:00' };
  expect(() => svc.assertNoConflicts([r], staffId, date, [{ from: '00:00', to: '02:00' }], [])).toThrow();
});
test('local save is final and stores a permanent full day under the salon lock', async () => {
  await expect(svc.enqueue(3, 4, request)).resolves.toMatchObject({ outboxId: 21, status: 'saved' });
  const call = conn.query.mock.calls.find(c => c[0].includes('INSERT INTO journal_outbox'));
  expect(sessions.lockSalon).toHaveBeenCalledWith(conn, 3);
  expect(call[1].slice(0, 3)).toEqual([3, id, 4]);
  expect(call[1][6]).toBe('5:2030-04-01');
  expect(JSON.parse(call[1][5])).toMatchObject({ localSchedule: true, slots: target });
  expect(call[0]).toContain("'done'");
  expect(call[0]).not.toContain('released_at');
  expect(yc.setStaffSchedule).not.toHaveBeenCalled();
});
test('duplicate save returns same result, changed body with same key is refused', async () => {
  conn.query.mockResolvedValue({ rows: [{ id: 21, request_hash: m.fingerprint(request) }] });
  expect(await svc.enqueue(3, 4, request)).toMatchObject({ duplicate: true, outboxId: 21 });
  await expect(svc.enqueue(3, 4, { ...request, end: '14:00' })).rejects.toMatchObject({ code: 'session_used' });
  expect(sources.local).not.toHaveBeenCalled();
});
test('break order is canonical for idempotent add replay', async () => {
  const first = svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00', breaks: [
    { start: '17:00', end: '18:00' }, { start: '12:00', end: '13:00' },
  ] });
  const replay = svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00', breaks: [
    { start: '12:00', end: '13:00' }, { start: '17:00', end: '18:00' },
  ] });
  conn.query.mockResolvedValue({ rows: [{ id: 21, request_hash: m.fingerprint(first) }] });
  await expect(svc.enqueue(3, 4, replay)).resolves.toMatchObject({ duplicate: true, outboxId: 21 });
  expect(sources.local).not.toHaveBeenCalled();
});
test('foreign employee and local appointment block enqueue', async () => {
  src.staff.mockResolvedValue([]);
  await expect(svc.enqueue(3, 4, request)).rejects.toMatchObject({ status: 404 });
  src.staff.mockResolvedValue([{ id: staffId }]); src.records.mockResolvedValue([record('12:00')]);
  await expect(svc.enqueue(3, 4, request)).rejects.toMatchObject({ code: 'schedule_conflict' });
});
test('appointments inside new add breaks are protected', async () => {
  const add = svc.parse({ ...request, action: 'add', start: '10:00', end: '22:00', breaks: [{ start: '13:00', end: '14:00' }] });
  src.schedule.mockResolvedValue([]);
  src.records.mockResolvedValue([record('13:15', 1800)]);
  await expect(svc.enqueue(3, 4, add)).rejects.toMatchObject({ code: 'schedule_conflict' });
  expect(yc.setStaffSchedule).not.toHaveBeenCalled();
});
test('a later local edit preserves and supersedes a legacy failed snapshot', async () => {
  const pending = [{ id: 21, schedule_key: `5:${date}`, status: 'failed', overlay: { kind: 'schedule', staffId, date, slots: [] } }];
  const current = overlay.applyOne(day, pending, staffId, date);
  expect(current[0].is_working).toBe(0);
  expect(current[0]).not.toHaveProperty('_sync');
  src.schedule.mockResolvedValue(current);
  await expect(svc.enqueue(3, 4, { ...request, action: 'add' })).resolves.toMatchObject({ status: 'saved' });
});
test('local schedule remains visible when an old done row times out', () => {
  const stored = { id: 21, schedule_key: `5:${date}`, status: 'done', updated_at: '2029-01-01',
    overlay: { kind: 'schedule', localSchedule: true, staffId, date, slots: target } };
  expect(overlay.applyOne(day, [stored], staffId, date, Date.parse('2030-04-01'))[0].slots).toEqual(target);
  expect(overlay.applyOne(day, [{ ...stored, overlay: { ...stored.overlay, localSchedule: false } }], staffId, date, Date.parse('2030-04-01'))[0].slots).toEqual(slots);
});
test('cancelled appointments do not block changes to hours', async () => {
  src.records.mockResolvedValue([{ ...record('12:00', 1800), attendance: -1 }]);
  await expect(svc.enqueue(3, 4, request)).resolves.toMatchObject({ status: 'saved' });
});

test('edit replaces hours and breaks as one versioned shift, rejecting stale forms', () => {
  const edit = svc.parse({ ...request, action: 'edit', start: '10:00', end: '19:00',
    baseVersion: draft.baseVersion, breaks: [{ start: '13:00', end: '14:00' }] });
  expect(svc.applyAction(edit, day).slots).toEqual([{ from: '10:00', to: '13:00' }, { from: '14:00', to: '19:00' }]);
  expect(() => svc.applyAction(edit, [{ ...day[0], slots: target }])).toThrow(expect.objectContaining({ code: 'schedule_stale' }));
  expect(() => svc.applyAction(edit, [])).toThrow();
  expect(() => svc.applyAction({ ...edit, action: 'remove' }, [{ ...day[0], slots: target }])).toThrow();
});
test('editing hours cannot remove time occupied by an appointment', async () => {
  src.records.mockResolvedValue([{ staff_id: staffId, datetime: date + 'T09:30:00+03:00', seance_length: 3600 }]);
  const edit = svc.parse({ ...request, action: 'edit', baseVersion: draft.baseVersion });
  await expect(svc.enqueue(3, 4, edit)).rejects.toMatchObject({ code: 'schedule_conflict' });
  expect(yc.setStaffSchedule).not.toHaveBeenCalled();
});
test('edit protects breaks in newly extended hours and rejects unchanged shifts', async () => {
  const edit = { ...request, action: 'edit', start: '09:00', end: '18:00', baseVersion: draft.baseVersion };
  expect(() => svc.applyAction(svc.parse(edit), day)).toThrow('не изменились');
  src.records.mockResolvedValue([{ staff_id: staffId, datetime: date + 'T19:00:00+03:00', seance_length: 1800 }]);
  const extended = svc.parse({ ...edit, end: '21:00', breaks: [{ start: '19:00', end: '20:00' }] });
  await expect(svc.enqueue(3, 4, extended)).rejects.toMatchObject({ code: 'schedule_conflict' });
});

test('the same salon lock used by bookings stops a concurrent shift save before reading data', async () => {
  sessions.lockSalon.mockImplementation(() => m.fail('Занято', 409, 'busy'));
  await expect(svc.enqueue(3, 4, request)).rejects.toMatchObject({ code: 'busy' });
  expect(conn.query).not.toHaveBeenCalled();
  expect(sources.local).not.toHaveBeenCalled();
});
test('a later snapshot with identical hours invalidates the first snapshot version', () => {
  const prior = svc.canonicalDay(staffId, date, [{ ...day[0], _scheduleRevision: '20' }]);
  const sameHours = [{ ...day[0], _scheduleRevision: '22' }];
  expect(() => svc.applyAction({ ...request, baseVersion: svc.versionOf(prior) }, sameHours))
    .toThrow(expect.objectContaining({ code: 'schedule_stale' }));
});
