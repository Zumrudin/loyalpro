'use strict';
// Month calendar of the journal (spec 2026-11-12 §3.1): records per day from
// the mirror and working staff from the cached schedules — no YClients.
// A day with NO schedule rows at all (cache does not cover the date) has
// density null: the frontend draws it neutrally instead of «full».
const { db } = require('../../db');
const m = require('./model');
const sources = require('./sources');
const scheduleOverlay = require('./schedule-overlay');

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// A day is «full» at 8 visits per working master (owner's rule of thumb).
const VISITS_PER_MASTER = 8;

function monthRange(month) {
  if (typeof month !== 'string' || !MONTH.test(month)) m.fail('Укажите месяц в формате ГГГГ-ММ.');
  const [y, mo] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(days).padStart(2, '0')}`, days };
}
function density(records, workingStaff) {
  const n = Number(records) || 0, staff = Number(workingStaff) || 0;
  if (n <= 0) return 0;
  // Nobody on the schedule but records exist: count as one master, not as «full».
  const share = n / (Math.max(staff, 1) * VISITS_PER_MASTER);
  return share < 1 / 3 ? 1 : share < 2 / 3 ? 2 : 3;
}
function monthDays(month, recordRows, staffRows) {
  const { days } = monthRange(month);
  const rec = new Map((recordRows || []).map(r => [String(r.date), Number(r.n) || 0]));
  const st = new Map((staffRows || []).map(r => [String(r.date), { working: Number(r.n) || 0, total: r.total == null ? Number(r.n) || 0 : Number(r.total) || 0 }]));
  return Array.from({ length: days }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, '0')}`;
    const records = rec.get(date) || 0, row = st.get(date);
    const workingStaff = row ? row.working : 0;
    return { date, records, workingStaff, density: row && row.total > 0 ? density(records, workingStaff) : null };
  });
}
const recordsSql = scoped => `SELECT to_char(visit_date,'YYYY-MM-DD') AS date, count(*)::int AS n FROM records
  WHERE salon_id=$1 AND visit_date BETWEEN $2::date AND $3::date AND status<>'deleted'
    AND COALESCE(raw_payload->>'deleted','false') NOT IN ('true','1')
    ${scoped ? "AND COALESCE(NULLIF(raw_payload->>'staff_id',''),raw_payload->'staff'->>'id') = ANY($4::text[])" : ''}
  GROUP BY 1`;
const RECORDS_SQL = recordsSql(false);
const STAFF_SQL = `SELECT to_char(date,'YYYY-MM-DD') AS date, count(*) FILTER (WHERE is_working)::int AS n, count(*)::int AS total FROM journal_staff_schedule
  WHERE salon_id=$1 AND date BETWEEN $2::date AND $3::date
  GROUP BY 1`;
const STAFF_ROWS_SQL = `SELECT staff_id,to_char(date,'YYYY-MM-DD') AS date,is_working,slots FROM journal_staff_schedule
  WHERE salon_id=$1 AND date BETWEEN $2::date AND $3::date`;
function staffTotals(days) {
  const byDate = new Map();
  for (const day of days || []) {
    const row = byDate.get(day.date) || { date: day.date, n: 0, total: 0 };
    row.total++; if (day.is_working) row.n++;
    byDate.set(day.date, row);
  }
  return [...byDate.values()];
}
async function month(salonId, monthKey, scope, showStats = true, includeHistory = false) {
  const r = monthRange(monthKey);
  const neutral = ({ date }) => ({ date, density: null });
  if (!showStats || (scope && !scope.date(r.to))) {
    return { month: monthKey, days: monthDays(monthKey, [], []).map(neutral) };
  }
  const ids = scope?.ids;
  const args = [salonId, scope?.earliest > r.from ? scope.earliest : r.from, r.to];
  const [records, staff, pending, staffRows] = await Promise.all([
    ids ? db.any(recordsSql(true), [...args, ids.map(String)]) : db.any(RECORDS_SQL, args),
    ids ? [] : db.any(STAFF_SQL, args),
    sources.openOutbox(salonId),
    db.any(STAFF_ROWS_SQL, args),
  ]);
  const hasScheduleChanges = (pending || []).some(row => row.overlay?.kind === 'schedule');
  const effectiveStaff = ids || hasScheduleChanges
    ? staffTotals(scheduleOverlay.applyMany(staffRows, pending).filter(s => !ids || scope.staff(s.staff_id))) : staff;
  if (includeHistory) {
    const counts = await require('./calendar-archive').load(salonId, r.from, r.to, scope, true);
    for (const row of counts) {
      const current = records.find(d => d.date === row.date);
      if (current) current.n = Number(current.n) + Number(row.n);
      else records.push(row);
    }
  }
  const days = monthDays(monthKey, records, effectiveStaff);
  return { month: monthKey, days: days.map(d => scope && !scope.date(d.date) ? neutral(d) : d) };
}
module.exports = { monthRange, density, monthDays, month, staffTotals, RECORDS_SQL, STAFF_SQL, STAFF_ROWS_SQL, VISITS_PER_MASTER };
