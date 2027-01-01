'use strict';

const { db } = require('../../../db');
const shifts = require('../journal-schedule');
const staffSchedule = require('../staff-schedule');

const { addDays, moscowIsoDate } = require('../staff-schedule-preflight');

// Look ahead even when asked about a single day so the nearest shift can be named.
const FLOOR_DAYS = 14;
const MAX_DAYS = 366;

const schema = {
  name: 'get_available_dates',
  description: 'График работы мастера: в какие дни и часы он работает (подтверждённые рабочие часы с учётом графика журнала, ' +
    'не зависит от онлайн-записи). Отвечай по этому на вопросы «когда работает / какой график / ' +
    'в какие дни принимает мастер». По умолчанию — ближайшие 14 дней; можно указать date_from/date_to ' +
    '(YYYY-MM-DD). Сначала узнай yc_id мастера через list_staff. ' +
    'Для конкретного свободного времени на выбранную дату используй get_available_slots.',
  input_schema: {
    type: 'object',
    properties: {
      staff_yc_id: { type: 'integer', description: 'ID специалиста (из list_staff).' },
      date_from:   { type: 'string',  description: 'Начало периода YYYY-MM-DD. По умолчанию сегодня.' },
      date_to:     { type: 'string',  description: 'Конец периода YYYY-MM-DD. По умолчанию +14 дней.' },
    },
    required: ['staff_yc_id'],
    additionalProperties: false,
  },
};

async function run(salonId, input) {
  const staffId = Number(input && input.staff_yc_id);
  if (!Number.isSafeInteger(staffId) || staffId <= 0) return { error: 'Нужен staff_yc_id (из list_staff).' };
  const from = (input && input.date_from) || moscowIsoDate();
  if (!shifts.validDate(from)) return { error: 'Нужна корректная дата YYYY-MM-DD.' };
  const floorTo = addDays(from, FLOOR_DAYS);
  const to = (input && input.date_to) || floorTo;
  if (!shifts.validDate(to) || to < from) return { error: 'Нужен корректный период YYYY-MM-DD.' };
  if (to > addDays(from, MAX_DAYS)) return { error: 'Укажи период не более года.' };
  const queryTo = to > floorTo ? to : floorTo;
  try {
    const salon = await shifts.loadSalon(db.one, salonId);
    if (!salon) return shifts.readError();
    const allRows = await shifts.getStaffSchedule(salon, staffId, from, queryTo);
    const schedule = allRows
      .filter(r => r && r.is_working && Array.isArray(r.slots) && r.slots.length && r.date >= from && r.date <= to)
      .map(r => ({
        date: r.date,
        hours: r.slots.map(s => ({ from: s.from, to: s.to })),
      }));
    const result = { schedule, working_days_count: schedule.length };
    // Запрошенный (возможно узкий) период целиком пуст — используем уже проверенный
    // ЗАПАС (queryTo ≥ floorTo) и называем реальный ближайший рабочий день сразу,
    // вместо того чтобы Мила гадала по одному дню за раз следующими вызовами.
    if (!schedule.length) {
      const sched = staffSchedule.summarizeWorkingDays(allRows, { date: from });
      if (!sched.unknown) {
        result.next_working_date = sched.nextWorkingDate || null;
        if (!sched.nextWorkingDate) result.schedule_checked_until = sched.checkedUntil;
        result.hint = sched.nextWorkingDate
          ? `В запрошенном периоде (${from}${to !== from ? `–${to}` : ''}) у мастера рабочих дней нет. ` +
            `Не предлагай пациенту непроверенные дни по одной догадке — график уже проверен дальше, и ближайший ` +
            `реальный рабочий день известен: ${sched.nextWorkingDate}. Называй его сразу (часы на него запроси отдельным вызовом).`
          : `В запрошенном периоде и до ${sched.checkedUntil} у мастера рабочих дней нет вовсе. ` +
            'Не перебирай даты вслепую — честно скажи пациенту, что рабочих дней в проверенном периоде не нашлось, ' +
            'и предложи другого специалиста или связь с администратором.';
      }
    }
    return result;
  } catch (_) {
    return shifts.readError();
  }
}

module.exports = { schema, run };
