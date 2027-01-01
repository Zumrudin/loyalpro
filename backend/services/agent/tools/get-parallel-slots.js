'use strict';

const { db } = require('../../../db');
const shifts = require('../journal-schedule');
const settings = require('../../agent-settings');
const svcFilter = require('../service-filter');
const staffGuard = require('../staff-service-guard');
const eq = require('../equipment');
const eqContext = require('../equipment-context');
const leadTime = require('../lead-time');

// ── Общее время для НЕСКОЛЬКИХ гостей одновременно. ─────────────────────────
// Отдельный инструмент, а не «позови get_available_slots дважды и пересеки»:
// пересечение окон и распределение аппаратов — интервальная арифметика, на
// которой модель ошибается тем чаще, чем больше окон. Здесь она считается в
// коде и один вызов заменяет 2–4 вызова слотов.

const STEP_MIN = 30;

const schema = {
  name: 'get_parallel_slots',
  description: 'Подобрать время, когда НЕСКОЛЬКО гостей смогут пройти процедуры ОДНОВРЕМЕННО ' +
    '(например, клиент и его подруга/дочь). Учитывает графики всех мастеров И занятость ' +
    'аппаратов. Вызывать, когда просят записать двоих «параллельно», «вместе», «в одно время». ' +
    'Нужны yc_id услуги и мастера для каждого гостя (из каталога услуг). Дата YYYY-MM-DD.',
  input_schema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Дата YYYY-MM-DD.' },
      guests: {
        type: 'array',
        description: 'По одному элементу на гостя (минимум 2).',
        items: {
          type: 'object',
          properties: {
            service_yc_id: { type: 'integer', description: 'ID журнала услуги.' },
            staff_yc_id:   { type: 'integer', description: 'ID журнала мастера.' },
          },
          required: ['service_yc_id', 'staff_yc_id'],
          additionalProperties: false,
        },
      },
    },
    required: ['date', 'guests'],
    additionalProperties: false,
  },
};

async function search(salonId, input, ctx = {}) {
  const date = input && input.date;
  const guests = (input && Array.isArray(input.guests)) ? input.guests : [];
  const nowMs = (ctx && ctx.nowMs) || Date.now();
  if (!shifts.validDate(date) || guests.length < 2) {
    return { error: 'Нужны date (YYYY-MM-DD) и минимум два гостя в guests.' };
  }

  // Скрытые услуги/пары не подбираем — так же, как в одиночных слотах.
  const filter = await settings.loadServiceFilter(salonId);
  for (const g of guests) {
    if (!svcFilter.isBookable(filter, g.service_yc_id, g.staff_yc_id)) {
      return { starts: [], filtered: true };
    }
  }

  // Один мастер не ведёт двоих одновременно. Без этой проверки окна мастера
  // пересеклись бы сами с собой и инструмент бодро предложил бы время.
  const staffIds = guests.map(g => String(g.staff_yc_id));
  if (new Set(staffIds).size !== staffIds.length) {
    return {
      starts: [], impossible: true, reason: 'same_staff',
      hint: 'Гостям назначен один и тот же мастер — одновременно он их не примет. ' +
        'Подбери разных мастеров на эти услуги и вызови инструмент заново.',
    };
  }

  // Предпроверка по каждому гостю: назначенный мастер должен реально выполнять свою
  // услугу (график/кресло к этому слепы). Иначе подберём общее окно у мастера,
  // который процедуру не делает, и упрёмся уже в create_booking.
  const catalog = (await require('./list-services').run(salonId)).services;
  const durations = [];
  for (let i = 0; i < guests.length; i++) {
    const g = guests[i];
    const chk = await staffGuard.checkStaffPerformsService(salonId, g.service_yc_id, g.staff_yc_id, catalog);
    if (!chk.unknown && !chk.ok) {
      const who = chk.performers.length ? ` Эту услугу выполняют: ${chk.performers.join(', ')}.` : '';
      return {
        starts: [], staff_mismatch: true, guest_index: i,
        hint: 'Одному из гостей назначен мастер, который его услугу не выполняет. ' +
          'Подбери профильного мастера из каталога услуг и вызови инструмент заново.' + who,
      };
    }
    durations.push(chk.performer.duration_min);
  }

  const salon = await shifts.loadSalon(db.oneOrNone, salonId);
  if (!salon) return shifts.readError();
  const eqCtx = await eqContext.loadEquipmentContext(salon, date, guests.map(g => g.service_yc_id));
  const entries = await Promise.all(guests.map(async (guest, index) => {
    const { ranges } = await shifts.getStaffDay(salon, guest.staff_yc_id, date);
    return {
      ranges,
      durationMin: durations[index],
      resourcePools: eqContext.resourcePools(eqCtx, [guest.service_yc_id]),
      service_yc_id: guest.service_yc_id,
      staff_yc_id: guest.staff_yc_id,
    };
  }));

  // Один аппарат на двоих — время подбирать бессмысленно, параллель невозможна
  // в принципе. Отдаём явную причину, чтобы агент предложил ПОСЛЕДОВАТЕЛЬНО, а
  // не эскалировал и не выдумывал время.
  const conflict = eq.hardResourceConflict(entries);
  if (conflict) {
    const titles = (eqCtx.resources || [])
      .filter(r => (r.instances || []).some(i => conflict.includes(String(i.id))))
      .map(r => r.title);
    return {
      starts: [],
      impossible: true,
      reason: 'shared_equipment',
      equipment: titles,
      hint: 'Эти процедуры делаются на одном аппарате, параллельно их провести нельзя. ' +
        'Предложи гостям пройти процедуры одну за другой и подбери последовательное время.',
    };
  }

  const now = leadTime.moscowNow(nowMs);
  let starts = date < now.date ? [] : eq.parallelStarts(entries, { step: STEP_MIN, busy: eqCtx.busy });
  // Минимальный срок до визита (день в день +2ч, вечером на завтра — с 12:00):
  // параллельные старты подчиняются тому же правилу, что и одиночные слоты.
  const floor = leadTime.minStartMin(now, date);
  if (floor) starts = starts.filter(t => t >= floor);

  if (!starts.length) {
    return {
      starts: [], impossible: true, reason: 'no_common_window',
      hint: 'Общего окна в этот день нет. Предложи другой день или последовательную запись.',
    };
  }

  return {
    date,
    starts: starts.map(t => ({
      time: eq.toHHMM(t),
      guests: entries.map(e => ({
        service_yc_id: e.service_yc_id,
        staff_yc_id: e.staff_yc_id,
        datetime: `${date}T${eq.toHHMM(t)}:00+03:00`,
        seance_length: e.durationMin * 60,
      })),
    })),
  };
}

async function run(salonId, input, ctx) {
  try {
    return await search(salonId, input, ctx);
  } catch (_) {
    return shifts.readError();
  }
}

module.exports = { schema, run };
