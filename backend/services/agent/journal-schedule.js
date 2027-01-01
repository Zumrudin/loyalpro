'use strict';

const yc = require('../yclients-booking');
const overlay = require('../journal/schedule-overlay');
const { intersectRanges, fitsIn, toMin, toHHMM } = require('./equipment');

// One snapshot per tool call, including searches across several staff/days.
// Only schedule packages, never booking overlays, staff notes or sync errors.
const SALON_SQL = `SELECT s.id, s.yclients_company_id, s.yclients_partner_token, s.yclients_user_token,
  (SELECT jsonb_agg(jsonb_build_object('id',o.id,'status',o.status,'updated_at',o.updated_at,
           'schedule_key',o.schedule_key,'overlay',o.overlay))
     FROM journal_outbox o WHERE o.salon_id=s.id AND o.schedule_key IS NOT NULL
       AND o.overlay->>'kind'='schedule' AND o.overlay->>'date' BETWEEN $2 AND $3
       AND (o.status IN ('queued','running','failed')
         OR (o.status='done' AND o.updated_at > NOW()-interval '5 minutes'))) AS schedule_changes
  FROM salons s WHERE s.id=$1`;

async function loadSalon(read, salonId, from, to) {
  const row = await read(SALON_SQL, [salonId, from, to]);
  if (!row) return null;
  const { schedule_changes, ...salon } = row;
  if (schedule_changes?.length) {
    salon.shifts = new Map(overlay.applyMany([], schedule_changes).map(day =>
      [overlay.keyOf(day.staff_id, day.date), ranges(day.slots)]));
  }
  return salon;
}

const ranges = slots => slots.map(slot => ({ start: toMin(slot.from), end: toMin(slot.to) }));
const shift = (salon, staffId, date) => salon.shifts?.get(overlay.keyOf(staffId, date));

// Local edits can narrow confirmed hours, never create availability. An explicit
// local day off is authoritative. A missing upstream row remains unknown.
async function getStaffSchedule(salon, staffId, from, to) {
  const days = await yc.ycGetStaffSchedule(salon, staffId, from, to);
  if (!salon.shifts || !Array.isArray(days)) return days;
  return days.map(day => {
    const local = day && shift(salon, staffId, day.date);
    if (!local) return day;
    const confirmed = day.is_working && Array.isArray(day.slots) ? ranges(day.slots) : [];
    const slots = intersectRanges(confirmed, local).map(r => ({ from: toHHMM(r.start), to: toHHMM(r.end) }));
    return { date: day.date, is_working: slots.length ? 1 : 0, slots };
  });
}

// Filter the five-minute grid before joining adjacent steps or assigning
// equipment. No procedure, including a multi-service visit, can cross a break.
async function getStaffSeances(salon, staffId, date) {
  const local = shift(salon, staffId, date);
  if (local?.length === 0) return [];
  const grid = await yc.ycGetStaffSeances(salon, staffId, date);
  if (!local || !Array.isArray(grid)) return grid;
  return grid.filter(s => s && fitsIn(local, toMin(s.time), 5));
}

function filterBookTimes(salon, staffId, date, times) {
  const local = shift(salon, staffId, date);
  if (local?.length === 0) return [];
  if (!local || !Array.isArray(times)) return times;
  // An unverified duration cannot establish that the visit fits.
  return times.filter(t => t && Number(t.seance_length) > 0 &&
    fitsIn(local, toMin(t.time), Math.ceil(t.seance_length / 60)));
}

// An offer can outlive a shift. Recheck only its employee/day immediately
// before reserving the intent or moving the visit, using the full visit length.
async function allowsVisit(connection, salonId, { staffYcId, datetime, seanceLength }) {
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(datetime) ? datetime : datetime + '+03:00';
  const instant = Date.parse(zoned);
  if (!Number.isFinite(instant)) return false;
  const { date, minutes } = require('./lead-time').moscowNow(instant);
  const key = overlay.keyOf(staffYcId, date);
  const { rows } = await connection.query(
    `SELECT id, schedule_key, status, updated_at, overlay FROM journal_outbox
     WHERE salon_id=$1 AND schedule_key=$2 AND overlay->>'kind'='schedule'
       AND (status IN ('queued','running','failed')
         OR (status='done' AND updated_at > NOW()-interval '5 minutes'))`, [salonId, key]);
  const [day] = overlay.applyMany([], rows);
  if (!day) return true;
  return Number(seanceLength) > 0 && fitsIn(ranges(day.slots), minutes,
    Math.ceil((Number(seanceLength) + (instant % 60000) / 1000) / 60));
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

module.exports = { allowsVisit, validDate, loadSalon, getStaffSchedule, getStaffSeances, filterBookTimes };
