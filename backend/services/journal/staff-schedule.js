'use strict';
const { db, withTransaction } = require('../../db');
const m = require('./model');
const sources = require('./sources');
const { applyMany, keyOf } = require('./schedule-overlay');
const { getSchedules } = require('./reference-cache');
const { mergeRanges, subtractRanges } = require('../agent/equipment');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIONS = new Set(['break', 'add', 'edit', 'remove']);
const MAX_BREAKS = 20;
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const mins = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
const hhmm = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
const shiftDate = (date, days) => new Date(Date.parse(date + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);

function time(value, label) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) m.fail(`Укажите ${label} в формате ЧЧ:ММ.`);
  return value;
}
function addBreaks(value, shiftStart, shiftEnd) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_BREAKS) m.fail(`Укажите не больше ${MAX_BREAKS} перерывов.`);
  const breaks = value.map((item, index) => {
    if (!isObject(item)) m.fail(`Некорректный перерыв №${index + 1}.`);
    const start = time(item.start, `начало перерыва №${index + 1}`);
    const end = time(item.end, `окончание перерыва №${index + 1}`);
    if (mins(start) >= mins(end)) m.fail(`Окончание перерыва №${index + 1} должно быть позже начала.`);
    if (mins(start) <= mins(shiftStart) || mins(end) >= mins(shiftEnd)) {
      m.fail(`Перерыв №${index + 1} должен быть строго внутри рабочего времени.`);
    }
    return { start, end };
  }).sort((a, b) => mins(a.start) - mins(b.start) || mins(a.end) - mins(b.end));
  for (let i = 1; i < breaks.length; i++) {
    if (mins(breaks[i].start) < mins(breaks[i - 1].end)) m.fail('Перерывы не должны пересекаться.');
  }
  return breaks;
}
function parse(body) {
  if (!isObject(body) || !UUID.test(body.sessionId || '')) m.fail('Некорректный ключ формы.');
  if (!ACTIONS.has(body.action)) m.fail('Неизвестное изменение графика.');
  const out = { sessionId: body.sessionId, action: body.action, staffId: m.positiveId(body.staffId), date: m.dateKey(body.date) };
  if (body.action === 'edit' || body.baseVersion !== undefined) {
    if (typeof body.baseVersion !== 'string' || !/^[a-f0-9]{64}$/.test(body.baseVersion)) m.fail('Обновите график перед изменением.');
    out.baseVersion = body.baseVersion;
  }
  if (body.action !== 'remove') {
    out.start = time(body.start, 'начало');
    out.end = time(body.end, 'окончание');
    if (mins(out.start) >= mins(out.end)) m.fail('Окончание должно быть позже начала.');
  }
  if (['add', 'edit'].includes(body.action) && body.breaks !== undefined) out.breaks = addBreaks(body.breaks, out.start, out.end);
  else if (body.breaks !== undefined) m.fail('Перерывы можно задать при добавлении или изменении рабочего дня.');
  return out;
}
function rangesOf(schedule, date) {
  const list = Array.isArray(schedule) ? schedule : [];
  const day = list.find(d => String(d.date).slice(0, 10) === date);
  // The current /company/staff/schedule schema has slots and no is_working.
  // The legacy/cache representation has is_working and goes through the same
  // validator as the rest of the journal.
  if (day && day.is_working === undefined) {
    if (!Array.isArray(day.slots)) m.fail('Не удалось проверить график.', 502);
    return mergeRanges(day.slots.map(s => {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.from || '') || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.to || '') || mins(s.from) >= mins(s.to)) {
        m.fail('Некорректный график.', 502);
      }
      return { start: mins(s.from), end: mins(s.to) };
    }));
  }
  return m.staffSchedule(list, date).workRanges;
}
function workingOf(schedule, date) {
  const list = Array.isArray(schedule) ? schedule : [];
  const day = list.find(d => String(d.date).slice(0, 10) === date);
  return day?.is_working === undefined ? rangesOf(list, date).length > 0 : m.staffSchedule(list, date).working;
}
function slotsOf(ranges) {
  return mergeRanges(ranges).map(r => ({ from: hhmm(r.start), to: hhmm(r.end) }));
}
function canonicalDay(staffId, date, schedule) {
  const revision = schedule?.find(d => String(d.date).slice(0, 10) === date)?._scheduleRevision;
  return { staffId: Number(staffId), date, slots: slotsOf(rangesOf(schedule, date)), ...(revision && { revision }) };
}
function versionOf(day) {
  return m.fingerprint({ staffId: Number(day.staffId), date: day.date, slots: day.slots,
    ...(day.revision && { revision: day.revision }) });
}
// Also protect a proposed break in the newly extended part of a shift.
// The span covers the gaps between target slots, even outside the old hours.
function conflictBase(baseSlots, targetSlots) {
  if (targetSlots.length < 2) return baseSlots;
  return [...baseSlots, { from: targetSlots[0].from, to: targetSlots[targetSlots.length - 1].to }];
}
function applyAction(session, schedule) {
  const ranges = rangesOf(schedule, session.date);
  const working = workingOf(schedule, session.date);
  const base = canonicalDay(session.staffId, session.date, schedule);
  const baseVersion = versionOf(base);
  if (session.baseVersion && session.baseVersion !== baseVersion) {
    m.fail('График изменился. Обновите его и проверьте часы.', 409, 'schedule_stale');
  }
  let target;
  if (session.action === 'remove') {
    if (!working) m.fail('Сотрудник уже не работает в этот день.', 409, 'schedule_stale');
    target = [];
  } else if (session.action === 'add' || session.action === 'edit') {
    if (session.action === 'edit' && !working) m.fail('Рабочий день уже снят.', 409, 'schedule_stale');
    if (session.action === 'add' && working) m.fail('Рабочий день уже добавлен. Обновите журнал.', 409, 'schedule_stale');
    const shift = [{ start: mins(session.start), end: mins(session.end) }];
    const breaks = addBreaks(session.breaks, session.start, session.end).map(r => ({ start: mins(r.start), end: mins(r.end) }));
    target = subtractRanges(shift, breaks);
  } else {
    const start = mins(session.start), end = mins(session.end);
    // A break is strictly inside one work interval; it cannot erase a shift or
    // silently span an existing break. Adjacent work intervals are merged first.
    if (!ranges.some(r => start > r.start && end < r.end)) m.fail('Перерыв должен быть строго внутри одного рабочего интервала.', 409);
    target = subtractRanges(ranges, [{ start, end }]);
  }
  const slots = slotsOf(target);
  if (session.action === 'edit' && versionOf({ ...base, slots }) === baseVersion) {
    m.fail('Часы и перерывы не изменились.');
  }
  return { baseVersion, baseSlots: base.slots, slots };
}
function busyMinutes(value) {
  const match = /^(\d\d):(\d\d)(?::(\d\d))?$/.exec(String(value || ''));
  if (!match) return null;
  const h = Number(match[1]), min = Number(match[2]), sec = Number(match[3] || 0);
  if (h > 23 || min > 59 || sec > 59) return null;
  return h * 60 + min + sec / 60;
}
function overlapsRemoved(start, end, removed, date) {
  const dayStart = Date.parse(date + 'T00:00:00+03:00');
  const from = (start - dayStart) / 60000, to = (end - dayStart) / 60000;
  return removed.some(r => from < r.end && to > r.start);
}
function assertNoConflicts(records, staffId, date, baseSlots, targetSlots, busyIntervals = []) {
  const base = baseSlots.map(s => ({ start: mins(s.from), end: mins(s.to) }));
  const target = targetSlots.map(s => ({ start: mins(s.from), end: mins(s.to) }));
  const removed = subtractRanges(base, target);
  if (!removed.length) return;
  const dayStart = Date.parse(date + 'T00:00:00+03:00'), dayEnd = dayStart + 86400000;
  for (const r of records || []) {
    if (!r || r.deleted || Number(r.attendance) === -1 || Number(r.staff_id || r.staff?.id) !== Number(staffId)) continue;
    const at = m.moscowParts(r.datetime || r.date);
    const length = Number(r.seance_length) / 60;
    if (!at || !(length > 0)) m.fail('Не удалось проверить записи сотрудника. График не изменён.', 502, 'schedule_conflict');
    const end = at.ms + (length + m.nonNegSeconds(r.technical_break_duration) / 60) * 60000;
    if (end <= dayStart || at.ms >= dayEnd) continue;
    if (overlapsRemoved(at.ms, end, removed, date)) m.fail('Новый график пересекается с записью или её техническим перерывом. Запись не изменена.', 409, 'schedule_conflict');
  }
  // Preserve any busy intervals stored with the local schedule.
  for (const interval of busyIntervals || []) {
    const from = busyMinutes(interval.from), to = busyMinutes(interval.to);
    if (from == null || to == null || to <= from) m.fail('Не удалось проверить занятость сотрудника. График не изменён.', 502, 'schedule_conflict');
    if (overlapsRemoved(dayStart + from * 60000, dayStart + to * 60000, removed, date)) {
      m.fail('Новый график пересекается с активной записью или событием сотрудника.', 409, 'schedule_conflict');
    }
  }
}
const BY_SESSION = 'SELECT id, request_hash FROM journal_outbox WHERE salon_id=$1 AND session_id=$2';
function result(row, session) {
  return { outboxId: Number(row.id), staffId: session.staffId, date: session.date, status: 'saved' };
}
function replay(row, session, hash) {
  if (row.request_hash !== hash) m.fail('Ключ формы уже использован.', 409, 'session_used');
  return { ...result(row, session), duplicate: true };
}
async function enqueue(salonId, userId, session) {
  const hash = m.fingerprint(session);
  try {
    return await withTransaction(async client => {
      await require('./sessions').lockSalon(client, salonId);
      const prior = (await client.query(BY_SESSION, [salonId, session.sessionId])).rows[0];
      if (prior) return replay(prior, session, hash);
      const src = sources.local({ id: salonId }, client.query.bind(client));
      const staff = await src.staff();
      if (!staff.some(s => s && Number(s.id) === session.staffId && !s.fired && !m.isAdministrator(s))) {
        m.fail('Сотрудник недоступен.', 404);
      }
      const [schedule, records] = await Promise.all([
        src.schedule(session.staffId, session.date),
        src.records(shiftDate(session.date, -1), shiftDate(session.date, 1)),
      ]);
      const change = applyAction(session, schedule);
      const busy = schedule.filter(d => String(d.date).slice(0, 10) === session.date && Array.isArray(d.busy_intervals))
        .flatMap(d => d.busy_intervals);
      assertNoConflicts(records, session.staffId, session.date, conflictBase(change.baseSlots, change.slots), change.slots, busy);
      const overlay = { kind: 'schedule', localSchedule: true, staffId: session.staffId, date: session.date,
        slots: change.slots, baseVersion: change.baseVersion };
      const steps = [{ kind: 'schedule', state: 'done', params: { action: session.action } }];
      const uid = Number(userId), owner = Number.isSafeInteger(uid) && uid > 0 ? uid : null;
      const params = [salonId, session.sessionId, owner, hash, JSON.stringify(steps), JSON.stringify(overlay),
        keyOf(session.staffId, session.date)];
      const { rows } = await client.query(`INSERT INTO journal_outbox(
        salon_id,session_id,user_id,request_hash,status,steps,overlay,schedule_key)
        VALUES($1,$2,$3,$4,'done',$5,$6,$7) ON CONFLICT (salon_id,session_id) DO NOTHING RETURNING id`, params);
      if (rows[0]) return result(rows[0], session);
      const raced = (await client.query(BY_SESSION, [salonId, session.sessionId])).rows[0];
      if (!raced) m.fail('Не удалось сохранить изменения. Повторите.', 409);
      return replay(raced, session, hash);
    });
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') m.fail('Журнал ещё не подготовлен: требуется миграция базы.', 503);
    throw e;
  }
}
// Analytics keeps old days when the journal has no snapshot for that day.
async function totals(salonId, staffIds, from, to, today) {
  const ids = [...new Set(staffIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length || from > to) return new Map();
  const [history, base, outbox] = await Promise.all([
    db.any(`SELECT yclients_staff_id AS staff_id, to_char(date,'YYYY-MM-DD') AS date, work_minutes
      FROM staff_schedule WHERE salon_id=$1 AND yclients_staff_id=ANY($2::int[])
      AND date BETWEEN $3::date AND $4::date AND date < $5::date`, [salonId, ids, from, to, today]),
    getSchedules(salonId, ids, from, to),
    sources.openOutbox(salonId),
  ]);
  const days = new Map(history.map(day => [keyOf(day.staff_id, day.date), { ...day, minutes: Number(day.work_minutes) || 0 }]));
  const allowed = new Set(ids);
  for (const day of applyMany(base, outbox)) {
    if (!allowed.has(day.staff_id) || day.date < from || day.date > to) continue;
    const minutes = rangesOf([day], day.date).reduce((sum, range) => sum + range.end - range.start, 0);
    days.set(keyOf(day.staff_id, day.date), { ...day, minutes });
  }
  const totalsByStaff = new Map();
  for (const day of days.values()) {
    if (!totalsByStaff.has(day.staff_id)) totalsByStaff.set(day.staff_id, { planned: 0, worked: 0, minutes: 0 });
    if (day.minutes <= 0) continue;
    const total = totalsByStaff.get(day.staff_id);
    total.planned++;
    if (day.date <= today) total.worked++;
    total.minutes += day.minutes;
  }
  return totalsByStaff;
}
module.exports = { parse, applyAction, canonicalDay, versionOf, assertNoConflicts, enqueue, rangesOf, slotsOf, totals };
