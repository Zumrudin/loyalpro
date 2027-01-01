'use strict';
const { monthBounds, elapsedDaysInMonth, forecastMonthEnd } = require('./services/staff-goals');

jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn(), one: jest.fn() } }));
jest.mock('./services/journal/reference-cache', () => ({ getSchedules: jest.fn() }));
jest.mock('./services/journal/sources', () => ({ openOutbox: jest.fn() }));
const { db } = require('./db');
const reference = require('./services/journal/reference-cache');
const sources = require('./services/journal/sources');

test('forecast counts local shifts, honours local days off, and uses only past historical shifts', async () => {
  const { getGoalForStaff } = require('./services/staff-goals');
  db.oneOrNone.mockResolvedValue({ services_target: 100, goods_target: 0 });
  db.any.mockImplementation(async (sql, args) => {
    expect(args[0]).toBe(3);
    if (!sql.includes('FROM staff_schedule')) return [];
    return [
      { staff_id: 7, date: '2031-02-01', work_minutes: 300 },
      { staff_id: 7, date: '2031-02-02', work_minutes: 300 },
    ];
  });
  reference.getSchedules.mockResolvedValue([{ staff_id: 7, date: '2031-02-02', is_working: false, slots: [] }]);
  const date = '2031-02-20';
  sources.openOutbox.mockResolvedValue([{ id: 8, status: 'done', schedule_key: `7:${date}`, overlay: {
    kind: 'schedule', localSchedule: true, staffId: 7, date, slots: [{ from: '09:00', to: '14:00' }],
  } }]);
  const result = await getGoalForStaff(3, 10, 7, '2031-02', '2031-02-03');
  expect(result).toMatchObject({ plannedDays: 2, workedDays: 1 });
  expect(reference.getSchedules).toHaveBeenCalledWith(3, [7], '2031-02-01', '2031-02-28');
  expect(sources.openOutbox).toHaveBeenCalledWith(3);
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('date < $5::date'), [3, [7], '2031-02-01', '2031-02-28', '2031-02-03']);
});
test('staff utilization uses recorded shift minutes and subtracts local breaks', async () => {
  const { computeStaffMetrics } = require('./services/staff');
  const date = '2026-03-01';
  db.one.mockResolvedValue({ visits: 1, booked_mins: 180, working_days: 1 });
  db.any.mockResolvedValue([]);
  reference.getSchedules.mockResolvedValue([{ staff_id: 7, date, is_working: true,
    slots: [{ from: '09:00', to: '11:00' }, { from: '12:00', to: '16:00' }] }]);
  sources.openOutbox.mockResolvedValue([]);
  await expect(computeStaffMetrics(3, 7, date, date)).resolves.toMatchObject({
    workingDays: 1, availableMins: 360, utilizationRate: 50,
  });
});

describe('monthBounds', () => {
  test('обычный месяц', () => {
    expect(monthBounds('2026-06')).toEqual({ from: '2026-06-01', to: '2026-06-30', daysTotal: 30 });
  });
  test('февраль невисокосный', () => {
    expect(monthBounds('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28', daysTotal: 28 });
  });
  test('февраль високосный', () => {
    expect(monthBounds('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29', daysTotal: 29 });
  });
  test('декабрь — граница года', () => {
    expect(monthBounds('2025-12')).toEqual({ from: '2025-12-01', to: '2025-12-31', daysTotal: 31 });
  });
});

describe('elapsedDaysInMonth', () => {
  test('середина месяца — включая сегодня', () => {
    expect(elapsedDaysInMonth('2026-06', '2026-06-11')).toBe(11);
  });
  test('месяц ещё не начался → 0', () => {
    expect(elapsedDaysInMonth('2026-07', '2026-06-11')).toBe(0);
  });
  test('месяц уже закончился → daysTotal', () => {
    expect(elapsedDaysInMonth('2026-05', '2026-06-11')).toBe(31);
  });
  test('последний день месяца → daysTotal', () => {
    expect(elapsedDaysInMonth('2026-06', '2026-06-30')).toBe(30);
  });
  test('первый день месяца → 1', () => {
    expect(elapsedDaysInMonth('2026-06', '2026-06-01')).toBe(1);
  });
});

describe('forecastMonthEnd', () => {
  test('по рабочим дням: 100к за 10 из 20 раб. дней → 200к', () => {
    expect(forecastMonthEnd(100000, 10, 20, 11, 30)).toBe(200000);
  });
  test('фолбэк на календарь, если расписания нет', () => {
    expect(forecastMonthEnd(100000, 0, 0, 10, 30)).toBe(300000);
  });
  test('месяц закончился (worked=planned) → прогноз = факт', () => {
    expect(forecastMonthEnd(150000, 20, 20, 30, 30)).toBe(150000);
  });
  test('нет данных вовсе → 0', () => {
    expect(forecastMonthEnd(0, 0, 0, 0, 30)).toBe(0);
  });
  test('факт 0 при прошедших днях → 0', () => {
    expect(forecastMonthEnd(0, 5, 20, 11, 30)).toBe(0);
  });
  test('округление до целого рубля', () => {
    expect(forecastMonthEnd(1000, 3, 20, 11, 30)).toBe(6667);
  });
});

describe('computePace', () => {
  const { computePace } = require('./services/staff-goals');

  test('план не задан → null', () => {
    expect(computePace(0, 100, 200, 5, 20)).toBeNull();
  });
  test('факт ровно план → done, overPct 0', () => {
    expect(computePace(100000, 100000, 120000, 10, 20))
      .toEqual({ status: 'done', overPct: 0 });
  });
  test('перевыполнение → done с overPct', () => {
    expect(computePace(100000, 112000, 130000, 10, 20))
      .toEqual({ status: 'done', overPct: 12 });
  });
  test('нет графика → no_schedule с ratio', () => {
    const p = computePace(100000, 40000, 80000, 0, 0);
    expect(p.status).toBe('no_schedule');
    expect(p.ratio).toBeCloseTo(0.8);
  });
  test('прогноз ровно 105% → ahead', () => {
    expect(computePace(100000, 50000, 105000, 10, 20).status).toBe('ahead');
  });
  test('прогноз ровно 95% → tight', () => {
    const p = computePace(100000, 50000, 95000, 10, 20);
    expect(p.status).toBe('tight');
    expect(p.remainingShifts).toBe(10);
    expect(p.perShiftNeeded).toBe(5000); // (100000-50000)/10
  });
  test('прогноз 94.9% → behind', () => {
    expect(computePace(100000, 40000, 94900, 10, 20).status).toBe('behind');
  });
  test('perShiftNeeded округляется вверх', () => {
    const p = computePace(100000, 40000, 80000, 13, 20); // осталось 7 смен, нужно 60000/7
    expect(p.perShiftNeeded).toBe(Math.ceil(60000 / 7)); // 8572
  });
  test('смен не осталось при behind → perShiftNeeded null', () => {
    const p = computePace(100000, 40000, 80000, 20, 20);
    expect(p.status).toBe('behind');
    expect(p.remainingShifts).toBe(0);
    expect(p.perShiftNeeded).toBeNull();
  });
});
