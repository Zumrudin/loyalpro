'use strict';

jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/journal/yclients', () => ({ list: jest.fn(), records: jest.fn() }));
jest.mock('./services/journal/mirror', () => ({ freshness: async () => ({}) }));
jest.mock('./services/journal/dispatch', () => ({ summary: async () => null }));
jest.mock('./services/service-catalog', () => ({ forJournal: async () => ({ services: [], categories: [] }) }));

const { Client } = require('pg');
const { db } = require('./db');
const yc = require('./services/journal/yclients');
const service = require('./services/journal');
const sources = require('./services/journal/sources');
const reference = require('./services/journal/reference-cache');

const socket = process.env.FINANCE_TEST_SOCKET;
(socket ? describe : describe.skip)('local schedule range on isolated PostgreSQL', () => {
  const monday = '2030-04-29', sunday = '2030-05-05';
  let pg, staff, pending, reads;

  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('Temporary Unix socket required');
    pg = new Client({ host: socket, port: 55437, database: 'postgres', user: 'postgres' });
    await pg.connect();
    await pg.query(`CREATE TEMP TABLE journal_staff_schedule (
      salon_id integer, staff_id bigint, date date, is_working boolean, slots jsonb,
      PRIMARY KEY (salon_id,staff_id,date))`);
    jest.spyOn(reference, 'getReference').mockImplementation(async (_, kind) => kind === 'staff' ? staff : []);
    const query = async (sql, args) => {
      if (sql.includes('FROM salons')) return [{ id: 3 }];
      if (sql.includes('FROM records')) return [];
      if (sql.includes('FROM journal_outbox')) return pending;
      if (!sql.includes('FROM journal_staff_schedule')) throw new Error('Unexpected query');
      reads++;
      return (await pg.query(sql, args)).rows;
    };
    db.any.mockImplementation(query);
    db.oneOrNone.mockImplementation(async (...args) => (await query(...args))[0] || null);
  });
  afterAll(async () => { if (pg) await pg.end(); });
  beforeEach(() => {
    reads = 0;
    pending = [];
    staff = [{ id: 1 }, { id: 2 }];
  });
  afterEach(() => {
    expect(yc.list).not.toHaveBeenCalled();
    expect(yc.records).not.toHaveBeenCalled();
  });

  test.each([1, 20, 50])('empty week and day for %i staff', async count => {
    staff = Array.from({ length: count }, (_, n) => ({ id: n + 1 }));
    const src = sources.local({ id: 3 });
    const batch = jest.spyOn(src, 'schedules');
    const week = await service.week(3, monday, null, src);
    expect(week.staff.id).toBe(1);
    expect(week.days.map(day => day.working)).toEqual(Array(7).fill(false));
    expect(batch).toHaveBeenCalledTimes(1);
    expect(reads).toBe(1);
    const day = await service.day(3, monday);
    expect(day.staff).toHaveLength(count);
    expect(day.staff.every(s => !s.working)).toBe(true);
    expect(reads).toBe(2);
  });

  test('Sunday across a month boundary, selected specialist and local overrides', async () => {
    const slots = [{ from: '09:00', to: '12:00' }];
    await pg.query(`INSERT INTO journal_staff_schedule VALUES
      (4,1,$1,true,$3), (3,2,$2,true,$3), (3,1,$2::date + 1,true,$3)`, [monday, sunday, JSON.stringify(slots)]);
    const week = await service.week(3, sunday);
    expect(week).toMatchObject({ from: monday, to: sunday, staff: { id: 2 } });
    expect(week.days[6].workRanges).toEqual([{ start: 540, end: 720 }]);
    const src = sources.local({ id: 3 });
    const batch = jest.spyOn(src, 'schedules');
    const selected = await service.week(3, sunday, 1, src);
    expect(batch).toHaveBeenCalledWith([1], monday, sunday);
    expect(selected.days.every(day => !day.working)).toBe(true);
    pending = [1, 2].map(id => ({ id, status: 'queued', schedule_key: id + ':' + sunday,
      overlay: { kind: 'schedule', staffId: id, date: sunday, slots: id === 1 ? slots : [] } }));
    const edited = await service.week(3, sunday);
    expect(edited.staff.id).toBe(1);
    expect(edited.days[6]).toMatchObject({ working: true, scheduleSync: { outboxId: 1 } });
    const day = await service.day(3, sunday);
    expect(day.staff.map(s => s.working)).toEqual([true, false]);
    expect(day.staff[1].scheduleSync.outboxId).toBe(2);
    expect(reads).toBe(4);
  });
});
