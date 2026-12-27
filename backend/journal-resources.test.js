'use strict';

jest.mock('./config', () => ({ JWT_SECRET: 'synthetic' }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn() }, withTransaction: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./services/journal/yclients', () => ({ getRecord: jest.fn(), write: jest.fn() }));
jest.mock('./services/journal/mirror', () => ({
  ...jest.requireActual('./services/journal/mirror'), freshness: jest.fn(async () => null),
}));
jest.mock('./services/service-catalog', () => ({ forJournal: jest.fn(async () => ({ services: [], categories: [] })) }));
jest.mock('./services/journal/dispatch', () => ({ summary: jest.fn(async () => null) }));

const journal = require('./services/journal');
const sessions = require('./services/journal/sessions');
const sources = require('./services/journal/sources');
const payments = require('./services/journal/payments-local');
const model = require('./services/journal/model');
const edits = require('./services/journal/record-edit');
const { applyOverlay } = require('./services/journal/overlay');
const { db, withTransaction } = require('./db');
const yc = require('./services/journal/yclients');

const salon = { id: 2 };
const date = '2030-04-01';
const record = {
  id: 21, staff_id: 3, datetime: date + 'T09:00:00+03:00', seance_length: 1800,
  services: [{ id: 11 }], attendance: 0, resource_instance_ids: ['71'],
};
const groups = [{ id: 7, title: 'Группа', instances: [{ id: '71', title: '1' }, { id: 72, title: 'Второй' }] }];
const fixture = (records = []) => ({
  kind: 'local', staff: async () => [{ id: 3 }], services: async () => [{ id: 11, staff: [{ id: 3 }] }],
  resources: jest.fn(async () => groups), records: jest.fn(async () => records),
  schedule: async () => [{ date, is_working: 1, slots: [{ from: '08:00', to: '16:00' }] }],
});
const peer = (patch = {}) => ({ ...record, id: 23, staff_id: 4, ...patch });
const edit = (ids, src, base = record) => edits.patch(salon, base, { resourceInstanceIds: ids }, src, journal.availability);
const session = (fields) => sessions.parseSession({
  sessionId: '00000000-0000-4000-8000-000000000001', recordId: record.id, ...fields,
});

beforeEach(() => {
  db.oneOrNone.mockResolvedValue(salon);
  db.any.mockResolvedValue([]);
});
afterEach(() => {
  expect(yc.write).not.toHaveBeenCalled();
  expect(yc.getRecord).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

test('both calendars expose equipment instances and assigned ids', async () => {
  const src = fixture([record]);
  const resources = [{ id: 71, title: 'Группа · 1' }, { id: 72, title: 'Второй' }];
  const day = await journal.day(salon.id, date, src);
  const week = await journal.week(salon.id, date, 3, src);
  expect(day.resources).toEqual(resources);
  expect(week.resources).toEqual(resources);
  expect(day.records[0].resourceInstanceIds).toEqual([71]);
  expect(week.days[0].records[0].resourceInstanceIds).toEqual([71]);
  expect(model.normalizeRecord({ ...record, resource_instance_ids: undefined }).resourceInstanceIds).toEqual([]);
});

test('cold resource cache keeps the calendar usable and refuses a new assignment', async () => {
  const src = fixture([record]);
  src.resources.mockRejectedValue(new model.JournalError(503, 'Справочник недоступен.', 'cache_cold'));
  expect((await journal.day(salon.id, date, src)).resources).toEqual([]);
  await expect(edit([72], src)).rejects.toMatchObject({ code: 'cache_cold' });
});

test('ids are positive integers and belong to this salon instance list', async () => {
  expect(edits.parse({ resourceInstanceIds: [72, 72] })).toEqual({ resourceInstanceIds: [72] });
  for (const invalid of [null, {}, false, ['72'], [0], [1.01], [true], Array(101).fill(72)]) {
    expect(() => edits.parse({ resourceInstanceIds: invalid })).toThrow();
  }
  for (const unknown of [7, 85]) {
    await expect(edit([unknown], fixture())).rejects.toMatchObject({ status: 409 });
  }
});

test('assignment checks exact instances across staff and survives a reload or explicit removal', async () => {
  const src = fixture([record, peer()]);
  await expect(edit([71], src)).rejects.toMatchObject({ code: 'slot_taken' });
  const patch = await edit([72], src);
  expect(patch).toEqual({ resource_instance_ids: [72] });
  const row = { id: 8, yclients_record_id: record.id, status: 'queued', overlay: { kind: 'patch', patch, localVisit: true } };
  const reread = applyOverlay([record], [row])[0];
  expect(model.normalizeRecord(reread).resourceInstanceIds).toEqual([72]);
  const clear = await edit([], src, reread);
  expect(model.normalizeRecord(applyOverlay([record], [row, { ...row, id: 9, overlay: { ...row.overlay, patch: clear } }])[0]).resourceInstanceIds).toEqual([]);
  expect(record.resource_instance_ids).toEqual(['71']);
});

test('the previous date and technical breaks occupy resources until the exact boundary', async () => {
  const atMidnight = { ...record, datetime: date + 'T00:00:00+03:00' };
  const previous = peer({ datetime: '2030-03-31T23:30:00+03:00', technical_break_duration: 300 });
  const src = fixture([previous]);
  await expect(edit([71], src, atMidnight)).rejects.toMatchObject({ code: 'slot_taken' });
  expect(src.records).toHaveBeenCalledWith('2030-03-31', '2030-04-02');
  await expect(edit([71], src, { ...atMidnight, datetime: date + 'T00:05:00+03:00' })).resolves.toMatchObject({ resource_instance_ids: [71] });
});

test('missing equipment instance on a legacy visit conservatively occupies its required group', async () => {
  const src = fixture([peer({ resource_instance_ids: [], services: [{ id: 14 }] })]);
  src.services = async () => [{ id: 14, resources: [7] }];
  await expect(edit([72], src)).rejects.toMatchObject({ code: 'slot_taken' });
  for (const patch of [{ attendance: -1 }, { deleted: true }]) {
    await expect(edit([71], fixture([peer(patch)]))).resolves.toMatchObject({ resource_instance_ids: [71] });
  }
});

test('combined move and reassignment checks the new instance at the new time', async () => {
  const src = fixture([peer({ datetime: date + 'T11:00:00+03:00' })]);
  jest.spyOn(sources, 'forSalon').mockResolvedValue(src);
  jest.spyOn(payments, 'loadContext').mockResolvedValue({ record, queued: [], accounts: [] });
  jest.spyOn(payments, 'localOptions').mockReturnValue({ paid: [] });
  const move = { date, time: '11:00', staffId: 3 };
  await expect(sessions.validate(salon.id, session({ move }))).rejects.toMatchObject({ code: 'slot_taken' });
  const saved = await sessions.validate(salon.id, session({ move, edit: { resourceInstanceIds: [72] } }));
  expect(saved.overlay.patch).toMatchObject({ datetime: date + 'T11:00:00+03:00', resource_instance_ids: [72] });
  expect(sources.forSalon).toHaveBeenCalledWith(salon);
});

test('paid edits remain blocked and the legacy upstream path cannot prepare a resource write', async () => {
  await expect(edit([72], fixture(), { ...record, paid_full: true })).rejects.toMatchObject({ status: 409 });
  await expect(journal.prepare(salon, { action: 'edit', edit: { resourceInstanceIds: [72] } })).rejects.toMatchObject({ status: 409 });
});

test('session save holds the salon lock and persists an already completed local assignment', async () => {
  db.oneOrNone.mockImplementation(async sql => sql.includes('FROM salons') ? salon : null);
  jest.spyOn(sources, 'forSalon').mockResolvedValue(fixture([record]));
  jest.spyOn(payments, 'loadContext').mockResolvedValue({ record, queued: [], accounts: [] });
  jest.spyOn(payments, 'localOptions').mockReturnValue({ paid: [] });
  const query = jest.fn(async sql => {
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('INSERT INTO journal_outbox')) return { rows: [{ id: 8, status: 'queued' }] };
    return { rows: [] };
  });
  withTransaction.mockImplementation(run => run({ query }));
  const draft = session({ edit: { resourceInstanceIds: [72] } });
  const saved = await sessions.enqueue(salon.id, 4, draft);
  expect(saved).toMatchObject({ outboxId: 8, recordId: record.id });
  expect(query.mock.calls[0][1]).toEqual([31841, salon.id]);
  const [, args] = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO journal_outbox'));
  expect(args[0]).toBe(salon.id);
  expect(args[4]).toBe(record.id);
  expect(JSON.parse(args[6])).toEqual([expect.objectContaining({ kind: 'edit', state: 'done' })]);
  expect(JSON.parse(args[7])).toMatchObject({ kind: 'patch', patch: { resource_instance_ids: [72] }, localVisit: true });
});
