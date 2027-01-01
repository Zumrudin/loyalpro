'use strict';

const sources = require('../journal/sources');
const model = require('../journal/model');
const { subtractRanges, toHHMM } = require('./equipment');
const { addDays } = require('./staff-schedule-preflight');

const READ_ERROR = 'Не удалось прочитать расписание или занятость в журнале. Передай вопрос администратору через escalate_to_operator.';

function readError() {
  return { error: READ_ERROR, schedule_unavailable: true };
}

async function loadSalon(read, salonId) {
  const salon = await read('SELECT id FROM salons WHERE id=$1', [salonId]);
  return salon ? { id: salon.id, source: sources.local(salon), days: new Map() } : null;
}

async function staffAvailable(salon, staffId) {
  salon.staff ||= salon.source.staff();
  const staff = await salon.staff;
  return staff.some(person => Number(person.id) === Number(staffId) && !person.fired && !model.isAdministrator(person));
}

async function getStaffSchedule(salon, staffId, from, to) {
  const lookup = await staffAvailable(salon, staffId)
    ? await salon.source.schedules([Number(staffId)], from, to) : () => [];
  const rows = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const { working, workRanges } = model.staffSchedule(lookup(staffId, date), date);
    rows.push({ date, is_working: working && workRanges.length > 0,
      slots: workRanges.map(r => ({ from: toHHMM(r.start), to: toHHMM(r.end) })) });
  }
  return rows;
}


function dayRecords(salon, date) {
  if (!salon.days.has(date)) {
    salon.days.set(date, salon.source.records(addDays(date, -1), addDays(date, 1)));
  }
  return salon.days.get(date);
}

async function getStaffDay(salon, staffId, date, excludeId) {
  if (!await staffAvailable(salon, staffId)) return { ranges: [], busy: [], working: false };
  const schedule = await salon.source.schedule(Number(staffId), date);
  const { workRanges } = model.staffSchedule(schedule, date);
  if (!workRanges.length) return { ranges: [], busy: [], working: false };
  const records = (await dayRecords(salon, date))
    .filter(r => Number(r.staff_id || r.staff?.id) === Number(staffId));
  const busy = model.occupiedWindows(date, records, excludeId)
    .filter(w => workRanges.some(r => w.start < r.end && w.end > r.start))
    .map(({ start, end }) => ({ start, end }));
  return { ranges: subtractRanges(workRanges, busy), busy, working: true };
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

module.exports = { validDate, loadSalon, getStaffSchedule, getStaffDay, dayRecords, readError };
