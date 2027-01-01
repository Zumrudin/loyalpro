'use strict';

const m = require('./model');
const { staffProfile } = require('./index');
const { shiftDate } = require('./mirror');
const { keyOf } = require('./schedule-overlay');
const { canonicalDay, versionOf } = require('./staff-schedule');
const sources = require('./sources');

// Count each active visit once, on its Moscow start date. Never return the
// record, its sync errors or client fields to the schedule screen.
function countsByDay(records) {
  const counts = new Map();
  for (const r of records) {
    if (r.deleted || Number(r.attendance) === -1) continue;
    const at = m.moscowParts(r.datetime || r.date);
    if (!at) continue;
    const key = keyOf(r.staff_id || r.staff?.id, at.date);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

async function load(salonId, query, scope, showStats, editSchedule) {
  const from = m.dateKey(query.from), to = m.dateKey(query.to);
  const length = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (length < 1 || length > 31 || from < '0001-01-02' || to > '9999-12-30') {
    m.fail('Укажите период от 1 до 31 дня.');
  }
  if (query.staffId !== undefined && (typeof query.staffId !== 'string' || !/^[1-9]\d*$/.test(query.staffId))) {
    m.fail('Некорректный идентификатор сотрудника.');
  }
  const staffId = query.staffId === undefined ? null : m.positiveId(query.staffId);
  const src = sources.local({ id: salonId });
  const list = (await src.staff()).filter(s => s && !s.fired && !m.isAdministrator(s)
    && Number.isSafeInteger(Number(s.id)) && Number(s.id) > 0 && scope.staff(s.id)
    && (!staffId || Number(s.id) === staffId));
  if (staffId && !list.length) m.fail('Сотрудник недоступен.', 404);
  if (!list.length) return { from, to, staff: [] };

  const dates = Array.from({ length }, (_, i) => shiftDate(from, i));
  const first = dates.find(scope.date);
  const [lookup, records] = await Promise.all([
    first && src.schedules(list.map(s => Number(s.id)), first, to),
    first && showStats ? src.records(shiftDate(first, -1), shiftDate(to, 1)) : [],
  ]);
  const counts = countsByDay(records);
  const staff = list.map(s => {
    const id = Number(s.id);
    const profile = staffProfile(s);
    const days = dates.map(date => {
      if (!scope.date(date)) return { date, known: false, locked: true, slots: [], records: null };
      const rows = lookup(id, date);
      const day = canonicalDay(id, date, rows);
      const known = rows.length > 0;
      const sync = rows[0]?._sync?.status;
      return { date, known, slots: day.slots, records: showStats ? counts.get(keyOf(id, date)) || 0 : null,
        ...(sync && { sync }), ...(known && editSchedule && { baseVersion: versionOf(day) }) };
    });
    return { id, name: String(s.name || 'Сотрудник'), position: profile.specialization || '', avatar: profile.avatar || null, days };
  });
  return { from, to, staff };
}

module.exports = { load };
