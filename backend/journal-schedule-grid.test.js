'use strict';

jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
const { db } = require('./db');
const { load } = require('./services/journal/schedule-grid');
const { resolve } = require('./services/journal/scope');
const { defaults } = require('./services/journal-access');

const from = '2030-01-01', to = '2030-01-03';
const scope = resolve(4, defaults('owner'));
const directory = [
  { id: 1, name: 'А', position: { title: 'Врач' }, avatar: 'https://example.org/a.jpg' },
  { id: 2, name: 'Б', fired: true },
  { id: 3, name: 'В', specialization: 'Администратор' },
  { id: 4, name: 'Г', avatar: 'javascript:unsafe' },
];
beforeEach(() => {
  jest.resetAllMocks();
  db.oneOrNone.mockResolvedValue({ payload: directory });
  db.any.mockImplementation(async (sql, args) => {
    expect(sql).toContain('salon_id=$1');
    expect(args[0]).toBe(4);
    if (sql.includes('FROM journal_staff_schedule')) return [
      { staff_id: 1, date: from, is_working: true, slots: [{ from: '09:00:00', to: '16:00:00' }] },
      { staff_id: 1, date: to, is_working: false, slots: [] },
    ];
    if (sql.includes('FROM records r')) return [
      { raw_payload: { id: 1, datetime: '2029-12-31T21:30:00Z', staff_id: 1 } },
      { raw_payload: { id: 2, datetime: from + ' 09:00:00', staff_id: 1, attendance: -1 } },
      { raw_payload: { id: 3, datetime: from + ' 10:00:00', staff_id: 1, deleted: true } },
    ];
    if (sql.includes('FROM journal_outbox')) return [
      { id: 10, status: 'queued', schedule_key: '1:' + from, overlay: { kind: 'schedule', staffId: 1, date: from,
        slots: [{ from: '10:00', to: '12:00' }, { from: '13:00', to: '17:00' }] } },
      { id: 11, status: 'queued', overlay: { kind: 'create', staffId: 1, date: from, time: '10:00', duration: 30 } },
    ];
    throw new Error('Unexpected read');
  });
});

test('one local snapshot, Moscow starts, projected shifts and active record counts only', async () => {
  const grid = await load(4, { from, to }, await scope, true);
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1'), [4, 'staff']);
  expect(db.any).toHaveBeenCalledTimes(3);
  expect(grid.staff.map(s => s.id)).toEqual([1, 4]);
  expect(grid.staff[0]).toEqual({
    id: 1, name: 'А', position: 'Врач', avatar: 'https://example.org/a.jpg',
    days: [
      { date: from, known: true, slots: [{ from: '10:00', to: '12:00' }, { from: '13:00', to: '17:00' }], records: 2 },
      { date: '2030-01-02', known: true, slots: [], records: 0 },
      { date: to, known: true, slots: [], records: 0 },
    ],
  });
  expect(grid.staff[1].avatar).toBeNull();
});
test('limits staff and history, avoids record reads without statistics', async () => {
  db.query = jest.fn().mockResolvedValue({ rows: [{ payload: directory }] });
  const limited = await resolve(4, { ...defaults('owner'), positions: ['Врач'], historyDays: 0 }, Date.parse('2030-01-01T21:00:00Z'));
  const grid = await load(4, { from, to }, limited, false);
  expect(grid.staff.map(s => s.id)).toEqual([1]);
  expect(grid.staff[0].days[0]).toEqual({ date: from, locked: true, known: false, slots: [], records: null });
  expect(grid.staff[0].days[2].records).toBeNull();
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('FROM journal_staff_schedule'), [4, [1], '2030-01-02', to]);
  expect(db.any).toHaveBeenCalledTimes(2);
  await expect(load(4, { from, to, staffId: '4' }, limited, true)).rejects.toMatchObject({ status: 404 });
});
test('accepts 31 inclusive days for a single employee', async () => {
  const grid = await load(4, { from, to: '2030-01-31', staffId: '4' }, await scope, false);
  expect(grid.staff.map(s => s.id)).toEqual([4]);
  expect(grid.staff[0].days).toHaveLength(31);
});
test.each([{ from, to: '2030-02-01' }, { from: to, to: from }, { from, to: '2030-02-30' },
  { from }, { from, to, staffId: ['1'] }, { from, to, staffId: '0' }])('rejects invalid grid query %j before reads', async query => {
  await expect(load(4, query, await scope, true)).rejects.toMatchObject({ status: 400 });
  expect(db.oneOrNone).not.toHaveBeenCalled();
});
test('editors can add shifts on previously blank local days', async () => {
  const { versionOf } = require('./services/journal/staff-schedule');
  const grid = await load(4, { from, to, staffId: '1' }, await scope, false, true);
  const [shift, blank, off] = grid.staff[0].days;
  expect(shift.baseVersion).toBe(versionOf({ staffId: 1, date: from, slots: shift.slots, revision: '10' }));
  expect(off.baseVersion).toBe(versionOf({ staffId: 1, date: to, slots: [] }));
  expect(blank.baseVersion).toBe(versionOf({ staffId: 1, date: blank.date, slots: [] }));
});
