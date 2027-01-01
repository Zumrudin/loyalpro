'use strict';

const { mergeRanges, toMin } = require('../equipment');
const { addDays } = require('../staff-schedule-preflight');

function mockSchedule(jest) {
  const openingFixtures = jest.fn(async () => []);
  const gridFixtures = jest.fn(async () => []);
  const shiftFixtures = jest.fn(async () => []);
  return {
    openingFixtures, gridFixtures, shiftFixtures,
    dayRecords: async () => [],
    getStaffDay: async (...args) => {
      const starts = await openingFixtures(...args);
      const grid = await gridFixtures(...args);
      const ranges = starts.length ? starts.map(s => ({
        start: toMin(s.time), end: toMin(s.time) + s.seance_length / 60,
      })) : mergeRanges(grid.filter(s => s.is_free).map(s => ({ start: toMin(s.time), end: toMin(s.time) + 5 })));
      const busy = grid.length
        ? mergeRanges(grid.filter(s => !s.is_free).map(s => ({ start: toMin(s.time), end: toMin(s.time) + 5 })))
        : ranges.length ? [{ start: ranges[0].start - 5, end: ranges[0].start }] : [];
      return { ranges, busy, working: ranges.length > 0 || grid.length > 0 };
    },
    getStaffSchedule: async (salon, staffId, from, to) => {
      const rows = new Map((await shiftFixtures(salon, staffId, from, to)).map(row => [row.date, row]));
      const schedule = [];
      for (let date = from; date <= to; date = addDays(date, 1)) {
        schedule.push(rows.get(date) || { date, is_working: false, slots: [] });
      }
      return schedule;
    },
  };
}

function withDuration(catalog, duration) {
  return { services: catalog.services.map(service => ({
    ...service,
    staff: service.staff.map(person => ({
      ...person,
      duration_min: person.duration_min ?? (typeof duration === 'function' ? duration(service.yc_id) : duration),
    })),
  })) };
}

module.exports = { mockSchedule, withDuration };
