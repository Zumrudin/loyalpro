'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const { db } = require('./db');
const month = require('./services/journal/month');
beforeEach(() => jest.clearAllMocks());
test('monthRange validates YYYY-MM and knows the month length', () => {
  expect(month.monthRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29', days: 29 });
  expect(month.monthRange('2026-11')).toEqual({ from: '2026-11-01', to: '2026-11-30', days: 30 });
  for (const bad of ['2026-13', '2026-1', '26-11', undefined, '2026-11-01']) expect(() => month.monthRange(bad)).toThrow();
});
test('density: 0 without records, by share of workingStaff × 8, 3 when nobody works', () => {
  expect(month.density(0, 4)).toBe(0);
  expect(month.density(5, 4)).toBe(1);
  expect(month.density(12, 4)).toBe(2);
  expect(month.density(25, 4)).toBe(3);
  expect(month.density(2, 0)).toBe(1);
  expect(month.density(5, 0)).toBe(2);
});
test('monthDays fills every day of the month', () => {
  const days = month.monthDays('2026-11', [{ date: '2026-11-02', n: 12 }], [{ date: '2026-11-02', n: 4, total: 5 }, { date: '2026-11-03', n: 2, total: 2 }]);
  expect(days).toHaveLength(30);
  expect(days[1]).toEqual({ date: '2026-11-02', records: 12, workingStaff: 4, density: 2 });
  expect(days[2]).toEqual({ date: '2026-11-03', records: 0, workingStaff: 2, density: 0 });
});
test('no schedule rows → density null; rows but nobody working → ordinary formula', () => {
  const days = month.monthDays('2026-11', [{ date: '2026-11-01', n: 9 }, { date: '2026-11-02', n: 9 }],
    [{ date: '2026-11-02', n: 0, total: 3 }]);
  expect(days[0]).toEqual({ date: '2026-11-01', records: 9, workingStaff: 0, density: null });
  expect(days[1]).toEqual({ date: '2026-11-02', records: 9, workingStaff: 0, density: 3 });
  expect(days[2]).toEqual({ date: '2026-11-03', records: 0, workingStaff: 0, density: null });
});
test('month reads the mirror and schedules of THIS salon only, without deleted records', async () => {
  db.any.mockResolvedValueOnce([{ date: '2026-11-02', n: 3 }]).mockResolvedValueOnce([{ date: '2026-11-02', n: 1, total: 1 }]);
  const out = await month.month(7, '2026-11');
  expect(out.month).toBe('2026-11');
  expect(out.days[1]).toMatchObject({ records: 3, workingStaff: 1, density: 2 });
  const [recSql, recArgs] = db.any.mock.calls[0];
  expect(recSql).toMatch(/FROM records/); expect(recSql).toMatch(/salon_id=\$1/); expect(recSql).toMatch(/'deleted'/);
  expect(recArgs).toEqual([7, '2026-11-01', '2026-11-30']);
  const [staffSql, staffArgs] = db.any.mock.calls[1];
  expect(staffSql).toMatch(/FROM journal_staff_schedule/); expect(staffSql).toMatch(/FILTER \(WHERE is_working\)/); expect(staffSql).toMatch(/count\(\*\)::int AS total/);
  expect(staffArgs).toEqual([7, '2026-11-01', '2026-11-30']);
});

test('month reflects locally removed and newly added working days', async () => {
  const date='2030-04-01';
  db.any.mockImplementation(async sql => {
    if(sql.includes('FROM records')) return [];
    if(sql.includes('FROM journal_outbox')) return [
      {id:1,status:'queued',schedule_key:`5:${date}`,overlay:{kind:'schedule',staffId:5,date,slots:[]}},
      {id:2,status:'queued',schedule_key:'6:2030-04-02',overlay:{kind:'schedule',staffId:6,date:'2030-04-02',slots:[{from:'09:00',to:'18:00'}]}}
    ];
    if(sql.includes('FILTER')) return [{date,n:1,total:1}];
    return [{staff_id:5,date,is_working:true,slots:[{from:'09:00',to:'18:00'}]}];
  });
  const result=await month.month(3,'2030-04');
  expect(result.days[0].workingStaff).toBe(0); expect(result.days[1].workingStaff).toBe(1);
  expect(db.any.mock.calls.every(c=>c[1][0]===3)).toBe(true);
});

test('no statistics means no monthly counts or density queries', async () => {
  const monthData = await month.month(7, '2030-04', undefined, false);
  expect(monthData.days[0]).toEqual({ date: '2030-04-01', density: null });
  expect(db.any).not.toHaveBeenCalled();
});
test('month restricts aggregate counts and local shifts by date and employee', async () => {
  const date = '2030-04-02';
  db.any.mockImplementation(async sql => {
    if (sql.includes('FROM records')) return [{date,n:2}];
    if (sql.includes('FROM journal_outbox')) return [];
    return [1,2].map(staff_id => ({date,staff_id,is_working:true}));
  });
  const result = await month.month(7,'2030-04',{ids:[2],staff:id=>id===2,earliest:date,date:d=>d>=date});
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('ANY($4::text[])'),[7,date,'2030-04-30',['2']]);
  expect(result.days[0]).toEqual({date:'2030-04-01',density:null});
  expect(result.days[1]).toMatchObject({records:2,workingStaff:1});
});
