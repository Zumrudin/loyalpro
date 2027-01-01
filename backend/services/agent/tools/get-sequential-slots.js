'use strict';

const { db } = require('../../../db');
const shifts = require('../journal-schedule');
const staffSchedule = require('../staff-schedule');
const settings = require('../../agent-settings');
const svcFilter = require('../service-filter');
const listServices = require('./list-services');
const { moscowParts } = require('../../journal/model');
const eq = require('../equipment');
const eqContext = require('../equipment-context');
const seq = require('../sequential');
const seqOffers = require('../sequential-offers');
const leadTime = require('../lead-time');
const density = require('../slot-density');
const patientTime = require('../patient-time');

// ── Несколько услуг ПОДРЯД одному клиенту («встык»). ────────────────────────
// Отдельный инструмент, а не «сравни слоты двух услуг сама»: стыковка окон —
// интервальная арифметика, на которой модель ошибается (см. get_parallel_slots
// для записи двоих ПАРАЛЛЕЛЬНО). Здесь код сам подбирает исполнителей по
// каталогу, сканирует до HORIZON_DAYS дней и отдаёт готовые варианты по
// приоритетной лестнице: всё у текущего мастера → всё у другого одного
// мастера → разные мастера по очереди. Разбор 26.07: без этого слабые модели
// выдумывали слоты и ходили кругами.

const HORIZON_DAYS = 7;        // дней вперёд после запрошенной даты
const MAX_DATES = 3;           // дат с вариантами в выдаче
const EDGE_STEP = 15;         // шаг на границах непрерывного визита, в минутах
const MAX_STARTS = 4;          // стартов на вариант
const MAX_OTHER_STAFF = 3;     // «универсалов» помимо текущего мастера
const MAX_MIXED_COMBOS = 6;    // потолок комбинаций мастеров в mixed
const MAX_VARIANTS = 6;        // суммарный потолок вариантов в ответе (диета токенов)
const SCHEDULE_HORIZON_DAYS = 30;  // горизонт сверки графика (как у get_available_slots)

const schema = {
  name: 'get_sequential_slots',
  description: 'Подобрать время для НЕСКОЛЬКИХ услуг ПОДРЯД одному пациенту за один визит ' +
    '(«встык», одна за другой; НЕ для двоих гостей одновременно — это get_parallel_slots). ' +
    'Сам находит исполнителей по каталогу, проверяет текущего мастера, других мастеров и ' +
    'ближайшие дни (до 7) и возвращает готовые варианты по приоритету: всё у текущего мастера → ' +
    'всё у другого одного мастера → разные мастера по очереди; вариант с перерывом помечен ' +
    'with_gap/gap_minutes. Вызывай ВМЕСТО ручного сравнения слотов разных услуг. ' +
    'Нужны yc_id услуг из каталога услуг в желаемом порядке выполнения. Дата YYYY-MM-DD. ' +
    'Выбранный пациентом вариант оформляй инструментом book_chain по option_id старта.',
  input_schema: {
    type: 'object',
    properties: {
      services: {
        type: 'array', minItems: 2,
        description: 'Услуги в желаемом порядке выполнения (минимум 2).',
        items: {
          type: 'object',
          properties: { service_yc_id: { type: 'integer', description: 'ID журнала услуги.' } },
          required: ['service_yc_id'],
          additionalProperties: false,
        },
      },
      date: { type: 'string', description: 'С какого дня искать, YYYY-MM-DD.' },
      preferred_staff_yc_id: {
        type: 'integer',
        description: 'Мастер, у которого пациент уже записан или которого предпочитает — приоритет сохранить всё у него.',
      },
      first_booked_datetime: {
        type: 'string',
        description: 'Если ПЕРВАЯ услуга цепочки УЖЕ забронирована и пациент хочет ДОБАВИТЬ следующие ПОСЛЕ неё, НЕ перенося её — её дата и время в формате YYYY-MM-DDTHH:MM. Тогда первая услуга закрепляется как есть (её слот в графике занят собственной записью), а инструмент ищет стыковку ТОЛЬКО последующих услуг в тот же день. Указывай вместе с preferred_staff_yc_id — мастером уже записанной услуги.',
      },
      day_part: { type: 'string', enum: ['morning', 'afternoon', 'evening'],
        description: 'Половина дня, которую назвал пациент — сузить старты цепочки. Не передал — ' +
          'сама выведется из его слов (и «или утро, или вечер» тоже).' },
    },
    required: ['services', 'date'],
    additionalProperties: false,
  },
};

const addDays = (dateStr, n) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function verifiedAnchor(input, ctx, preferredId, serviceId) {
  const at = moscowParts(input.first_booked_datetime);
  if (!at || !preferredId) return null;
  const matches = (ctx.liveBookings || []).filter(record => {
    const booked = moscowParts(record.datetime);
    return booked && booked.date === at.date && booked.time === at.time
      && String(record.staff_yc_id) === preferredId
      && (record.service_yc_ids || []).some(id => String(id) === String(serviceId))
      && Number(record.seance_length) > 0;
  });
  if (matches.length !== 1) return null;
  const booked = matches[0];
  return { day: at.date, minutes: eq.toMin(at.time), duration: Number(booked.seance_length) / 60,
    technicalBreak: (Number(booked.technical_break_duration) || 0) / 60 };
}

async function search(salonId, input, ctx = {}) {
  const date = input && input.date;
  const items = (input && Array.isArray(input.services)) ? input.services : [];
  const preferredId = input && input.preferred_staff_yc_id ? String(input.preferred_staff_yc_id) : null;
  const nowMs = ctx.nowMs ?? Date.now();
  if (!shifts.validDate(date) || items.length < 2) {
    return { error: 'Нужны date (YYYY-MM-DD) и минимум две услуги в services.' };
  }
  const anchor = input.first_booked_datetime
    ? verifiedAnchor(input, ctx, preferredId, items[0]?.service_yc_id) : null;
  if (input.first_booked_datetime && !anchor) {
    return { error: 'Время уже записанной услуги нужно подтвердить через list_client_bookings.' };
  }
  // Половина дня — тот же приём, что в get_available_slots (инцидент 2026-09-19,
  // репродукция 19.09: этот инструмент день_part вообще не читал — первые 4
  // хронологических старта дня оставались теми же независимо от параметра).
  // Явный аргумент модели главнее; не передала — читаем из недавних сообщений
  // ПАЦИЕНТА (ctx.patientRecentTexts, текущее последним); строка или массив
  // (дизъюнкция «или утро, или вечер»).
  const recentTexts = (ctx && Array.isArray(ctx.patientRecentTexts))
    ? ctx.patientRecentTexts : [ctx && ctx.patientLastText];
  const inferredDayPart = (input && input.day_part) ? null
    : patientTime.parseDayPartFromRecent(recentTexts);
  const dayPart = (input && input.day_part) || inferredDayPart || undefined;
  const dayParts = density.normalizeDayParts(dayPart).map((k) => density.DAY_PARTS[k]);
  const inDayPart = (startMin) => !dayParts.length
    || dayParts.some((p) => startMin >= p.from && startMin < p.to);

  const salon = await shifts.loadSalon(db.oneOrNone, salonId);
  if (!salon) return shifts.readError();

  const catalog = await listServices.run(salonId);
  const filter = await settings.loadServiceFilter(salonId);
  // Услуги цепочки в порядке выполнения + допустимые исполнители каждой.
  const chainSvcs = [];
  const performersByService = {};
  for (const it of items) {
    const svcId = it && it.service_yc_id;
    const svc = catalog.services.find(s => String(s.yc_id) === String(svcId));
    if (!svc) return { error: `Услуга ${svcId} не найдена в каталоге — возьми верный yc_id из каталога услуг.` };
    const performers = (svc.staff || [])
      .filter(m => m && m.yc_id && svcFilter.isBookable(filter, svcId, m.yc_id));
    if (!performers.length) {
      return {
        variants: [], filtered: true,
        hint: 'Ни один мастер сейчас не доступен для записи на одну из услуг — не подбирай другого мастера ' +
          'для этой связки, предложи другую услугу или отдельные визиты.',
      };
    }
    chainSvcs.push({ yc_id: svcId, title: svc.title, performers });
    performersByService[String(svcId)] = performers.map(m => m.name).filter(Boolean);
  }

  // «Универсалы» — делают ВСЕ услуги цепочки (порядок — как в каталоге).
  const universal = chainSvcs[0].performers.filter(m =>
    chainSvcs.every(s => s.performers.some(p => String(p.yc_id) === String(m.yc_id))));
  const preferredUniversal =
    (preferredId && universal.find(m => String(m.yc_id) === preferredId)) || null;
  const preferredCannot = preferredId
    ? chainSvcs.filter(s => !s.performers.some(p => String(p.yc_id) === preferredId)).map(s => s.title)
    : [];

  // Кандидаты-назначения по приоритетной лестнице: staff[i] ведёт услугу i.
  const assignments = [];
  if (preferredUniversal) {
    assignments.push({ type: 'same_staff', staff: chainSvcs.map(() => preferredUniversal) });
  }
  for (const m of universal.filter(m => String(m.yc_id) !== preferredId).slice(0, MAX_OTHER_STAFF)) {
    assignments.push({ type: 'other_staff', staff: chainSvcs.map(() => m) });
  }
  // Микс: на услугу — preferred, если делает, иначе до 2 исполнителей; комбо капаем.
  const perSvcChoices = chainSvcs.map(s => {
    const pref = s.performers.find(p => String(p.yc_id) === preferredId);
    return pref ? [pref] : s.performers.slice(0, 2);
  });
  let combos = [[]];
  for (const choices of perSvcChoices) {
    const next = [];
    for (const c of combos) for (const ch of choices) next.push([...c, ch]);
    // Обрезка ВНУТРИ накопления порядко-зависима: при 3+ услугах теряются комбо из
    // поздних выборов ранних услуг. Для типичных 2 услуг полный продукт ≤4 — не влияет.
    combos = next.slice(0, MAX_MIXED_COMBOS);
  }
  for (const combo of combos) {
    if (new Set(combo.map(m => String(m.yc_id))).size === 1) continue;  // одиночный мастер уже покрыт выше
    assignments.push({ type: 'mixed', staff: combo });
  }

  const now = leadTime.moscowNow(nowMs);
  const staffDays = new Map();
  const getStaffDay = (staffId, day) => {
    const key = `${staffId}|${day}`;
    if (!staffDays.has(key)) staffDays.set(key, shifts.getStaffDay(salon, staffId, day));
    return staffDays.get(key);
  };
  const serviceIds = chainSvcs.map(s => s.yc_id);

  // Порядок стартов варианта (инцидент 2026-09-22, 79265824264): раньше уходили
  // ПЕРВЫЕ 4 хронологических — у Пери свободно было 13:30…18:00, пациентка
  // просила 18:00, кап срезал его, и модель ответила «не помещается» (ложь), а из
  // оставшихся взяла 14:30/15:00, оставив дыру после блока 11:30–13:30.
  // Теперь: (1) время, названное пациентом в ПОСЛЕДНЕМ сообщении, если цепочка
  // в него помещается, — первым (patient-time.js, тот же приём, что в
  // get_available_slots); (2) затем плотные старты по занятости мастера
  // (slot-density.chooseOffer — один на каждый край занятости, свободный день →
  // ничего, деградация без сетки → ничего); (3) остаток хронологически до
  // MAX_STARTS. Плотность считается ТОЛЬКО у одномастерных вариантов: у mixed
  // мастеров несколько, а занятость — вещь одного кресла.
  // Стоимость слота slot-density читает из seance_length самого слота — сюда
  // кладём ПОЛНЫЙ span цепочки (с перерывами), а не длину первого звена.
  const arrangeStarts = async (v, assignment, day, patientText) => {
    const all = v.starts;
    if (!all.length) return [];
    const spanSec = (st) => {
      const last = st.chain[st.chain.length - 1];
      const startMs = Date.parse(st.chain[0].datetime);
      const endMs = Date.parse(last.datetime) + (Number(last.seance_length) || 0) * 1000;
      return (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs)
        ? Math.round((endMs - startMs) / 1000) : 0;
    };
    const items = all.map(st => ({ time: st.time, seance_length: spanSec(st) }));
    const oneStaff = new Set(assignment.staff.map(m => String(m.yc_id))).size === 1;
    let offer = [];
    if (oneStaff) {
      const { busy, working } = await getStaffDay(assignment.staff[0].yc_id, day);
      offer = density.chooseOffer(items, busy, { busyKnown: working, dayPart }).offer;
    }
    const promoted = patientTime.promotePatientTime({ slots: items, offer, patientText });
    const order = [];
    for (const it of promoted.offer) if (!order.includes(it.time)) order.push(it.time);
    for (const st of all) { if (order.length >= MAX_STARTS) break; if (!order.includes(st.time)) order.push(st.time); }
    const byTime = new Map(all.map(st => [st.time, st]));
    v.starts = order.slice(0, MAX_STARTS).map(t => byTime.get(t));
    const offerTimes = promoted.offer.map(it => it.time);
    if (offerTimes.length) v.offer_times = offerTimes;
    return promoted.matched;   // времена пациента, в которые цепочка поместилась
  };
  const patientNamed = [];   // времена пациента, в которые цепочка помещается (по всем вариантам)

  const entriesFor = async (assignment, day, equipment) => {
    const floor = anchor ? leadTime.minStartMin(now, day) : 0;
    return Promise.all(chainSvcs.map(async (svc, i) => {
      const staff = assignment.staff[i];
      if (anchor && i === 0) return { ranges: [], durationMin: anchor.duration, staff, svc };
      const { ranges } = await getStaffDay(staff.yc_id, day);
      const durationMin = svc.performers.find(p => String(p.yc_id) === String(staff.yc_id))?.duration_min;
      if (!(durationMin > 0 && durationMin <= 1440)) throw new Error('В журнале отсутствует длительность услуги.');
      const pools = eqContext.resourcePools(equipment, [svc.yc_id]);
      const available = start => start >= floor && eqContext.available(equipment, pools, start, durationMin);
      return { ranges, durationMin, available, staff, svc };
    }));
  };

  const buildVariant = (assignment, day, entries, chains, equipment) => {
    const staff = [];
    for (const m of assignment.staff) {
      if (!staff.some(u => String(u.yc_id) === String(m.yc_id))) {
        staff.push({ yc_id: m.yc_id, name: m.name });
      }
    }
    return {
      type: assignment.type, date: day, staff,
      starts: chains.map(c => {
        const chain = c.starts.map((s, i) => ({
          service_yc_id: entries[i].svc.yc_id,
          service_title: entries[i].svc.title,
          staff_yc_id: entries[i].staff.yc_id,
          // Имя мастера уже есть в назначении (пришло из каталога) — кладём в звено,
          // чтобы рендер активных вариантов в промпте называл человека, а не id.
          staff_name: entries[i].staff.name || null,
          datetime: `${day}T${eq.toHHMM(s)}:00+03:00`,
          seance_length: entries[i].durationMin * 60,
        }));
        // Как исполнять этот старт. Одну запись двумя услугами можно оформить ТОЛЬКО
        // когда мастер один И услуги идут без перерыва: modify_booking_services
        // пересчитывает длительность как непрерывную сумму от старта и не умеет
        // выразить зазор — при перерыве такая запись стёрла бы его и могла занять
        // аппарат, забронированный в это время чужой записью. Поэтому разные
        // мастера ИЛИ любой внутренний перерыв → отдельная запись на каждый шаг.
        const oneStaff = new Set(chain.map(l => String(l.staff_yc_id))).size === 1;
        const continuous = !anchor && oneStaff && c.totalGap === 0 && new Set(serviceIds.map(String)).size === serviceIds.length;
        const span = entries.reduce((sum, e) => sum + e.durationMin, 0);
        const single = continuous && eqContext.available(equipment, eqContext.resourcePools(equipment, serviceIds), c.start, span);
        const bookingMode = single ? 'single_record' : 'separate_records';
        return { time: eq.toHHMM(c.start), gap_minutes: c.totalGap, booking_mode: bookingMode, chain };
      }),
    };
  };

  const variants = [];

  if (anchor) {
    // ── Якорный режим: первая услуга УЖЕ забронирована, её НЕ двигаем. ──
    // Закрепляем первую услугу в anchor.minutes (её слот занят собственной
    // записью, поэтому свободных окон под неё нет), ищем стыковку только
    // последующих услуг в тот же день у их исполнителей.
    const day = anchor.day;
    const bookedName = (() => {
      for (const s of catalog.services) {
        const m = (s.staff || []).find(x => String(x.yc_id) === preferredId);
        if (m && m.name) return m.name;
      }
      return null;
    })();
    const bookedFirst = { yc_id: preferredId ? Number(preferredId) : null, name: bookedName };
    const subs = chainSvcs.slice(1);
    const bookedDoesAllSubs = preferredId
      && subs.every(s => s.performers.some(p => String(p.yc_id) === preferredId));

    const anchoredAssignments = [];
    if (bookedDoesAllSubs) {
      anchoredAssignments.push({ type: 'same_staff', staff: chainSvcs.map(() => bookedFirst) });
    }
    // Микс: первую ведёт записанный мастер, на каждую последующую — preferred, если делает, иначе до 2 исполнителей.
    const perSubChoices = subs.map(s => {
      const pref = s.performers.find(p => String(p.yc_id) === preferredId);
      return pref ? [pref] : s.performers.slice(0, 2);
    });
    let combos = [[]];
    for (const choices of perSubChoices) {
      const next = [];
      for (const c of combos) for (const ch of choices) next.push([...c, ch]);
      combos = next.slice(0, MAX_MIXED_COMBOS);
    }
    for (const combo of combos) {
      const staff = [bookedFirst, ...combo];
      if (preferredId && staff.every(m => String(m.yc_id) === preferredId)) continue;  // всё у записанного — уже покрыто same_staff
      anchoredAssignments.push({ type: 'mixed', staff });
    }

    const eqCtx = await eqContext.loadEquipmentContext(salon, day, serviceIds);
    for (const a of anchoredAssignments) {
      const entries = await entriesFor(a, day, eqCtx);
      // Одна цепочка от фиксированного якоря: последующие с ближайшего свободного времени.
      const chain = seq.fitChain(entries, anchor.minutes, { anchorFirst: true, anchorBreak: anchor.technicalBreak, maxLinkGap: Infinity });
      if (!chain) continue;
      // Минимальный срок до визита: якорная (уже записанная) услуга остаётся как
      // есть, но ДОБАВЛЯЕМЫЕ записи подчиняются общему правилу (день в день +2ч,
      // вечером на завтра — с 12:00) — иначе create_booking внутри book_chain
      // отклонит звено и цепочка развалится в partial.
      const anchorFloor = leadTime.minStartMin(now, day);
      if (anchorFloor && chain.starts.slice(1).some(s => s < anchorFloor)) continue;
      const v = buildVariant(a, day, entries,
        [{ start: chain.starts[0], starts: chain.starts, totalGap: chain.totalGap }], eqCtx);
      v.anchored = true;
      if (chain.totalGap > seq.MAX_LINK_GAP) v.with_gap = true;
      // Первую услугу НЕ создаём заново (already_booked); последующие — отдельными записями.
      for (const st of v.starts) {
        st.booking_mode = 'separate_records';
        if (st.chain[0]) st.chain[0].already_booked = true;
      }
      variants.push(v);
    }
  } else {
    const datesWithHits = new Set();
    let foundSameStaff = false;
    for (let d = 0; d <= HORIZON_DAYS; d++) {
      const day = addDays(date, d);
      if (day < now.date) continue;
      const eqCtx = await eqContext.loadEquipmentContext(salon, day, serviceIds);

      // Минимальный срок до визита (день в день +2ч, вечером на завтра — с 12:00)
      // заодно отрезает и прошедшие старты сегодняшнего дня.
      const dayFloor = leadTime.minStartMin(now, day);

      for (const a of assignments) {
        const entries = await entriesFor(a, day, eqCtx);
        const oneStaff = a.type !== 'mixed';
        let chains = seq.chainStarts(entries, { step: oneStaff ? EDGE_STEP : seq.GRID_STEP });
        if (dayFloor) chains = chains.filter(c => c.start >= dayFloor);
        // Половина дня сужает ЭТОТ день — если у него нет старта в нужном окне,
        // ничего не пушим и цикл САМ продолжит смотреть следующие дни горизонта:
        // «совпадающее время, а не найдётся — ближайшая ПОДХОДЯЩАЯ дата», без
        // отдельного механизма (инцидент 2026-09-19).
        if (dayParts.length) chains = chains.filter(c => inDayPart(c.start));
        if (oneStaff) {
          // Граница зависит и от аппарата последующей услуги. Ищем её по
          // полной цепочке после ограничений дня, до плотности и лимита.
          const continuous = chains.filter(c => c.totalGap === 0);
          chains = continuous.length
            ? continuous.filter(({ start }, i) =>
              start % seq.GRID_STEP === 0 ||
              continuous[i - 1]?.start !== start - EDGE_STEP ||
              continuous[i + 1]?.start !== start + EDGE_STEP)
            : chains.filter(c => c.start % seq.GRID_STEP === 0);
        }
        if (!chains.length) continue;
        // Кап применяется ПОСЛЕ продвижения времени пациента и плотных стартов —
        // иначе названное пациентом 18:00 срезалось бы первыми четырьмя (инцидент 22.09).
        const v = buildVariant(a, day, entries, chains, eqCtx);
        if (oneStaff && chains[0].totalGap > 0) v.with_gap = true;
        // Время пациента сверяем ТОЛЬКО на запрошенную дату: 18:00 на другой
        // день с хинтом «помещается, подтверждай» читалось бы как 18:00 на ту.
        const matched = await arrangeStarts(v, a, day, day === date ? (ctx && ctx.patientLastText) : null);
        for (const t of matched) if (!patientNamed.includes(t)) patientNamed.push(t);
        variants.push(v);
        datesWithHits.add(day);
        if (a.type === 'same_staff') foundSameStaff = true;
      }

      // «С перерывом» — только для запрошенного дня и только там, где встык не вышло.
      // Половину дня тут НЕ проверяем: bestGapChain отдаёт ОДИН старт без списка
      // кандидатов, отдельная перепроверка попадания в day_part — расширение вне
      // рамок этой правки; ход с day_part и одновременно допустимым разрывом >15
      // мин — крайний случай, которого нет в инцидентных данных.
      if (d === 0 && !dayParts.length) {
        for (const a of assignments) {
          if (variants.some(v => v.date === day && v.type === a.type)) continue;
          const entries = await entriesFor(a, day, eqCtx);
          let best = seq.bestGapChain(entries);
          if (best && dayFloor && best.start < dayFloor) best = null;
          if (!best || best.totalGap <= seq.MAX_LINK_GAP) continue;  // ≤15 мин нашёл бы chainStarts
          const v = buildVariant(a, day, entries, [best], eqCtx);
          v.with_gap = true;
          variants.push(v);
          datesWithHits.add(day);
          break;  // одного честного варианта «с перерывом» достаточно
        }
      }

      // Ранний стоп: всё у текущего мастера найдено, либо дат уже достаточно.
      if (foundSameStaff || datesWithHits.size >= MAX_DATES) break;
    }
  }

  // same_staff → other_staff → mixed; встык раньше with_gap; внутри — по дате.
  const rank = { same_staff: 0, other_staff: 1, mixed: 2 };
  variants.sort((x, y) =>
    (rank[x.type] - rank[y.type])
    || ((x.with_gap ? 1 : 0) - (y.with_gap ? 1 : 0))
    || x.date.localeCompare(y.date));

  const shortlist = variants.slice(0, MAX_VARIANTS);

  // option_id на каждый старт + кэш цепочек: пациент выбирает вариант →
  // модель зовёт book_chain(option_id), НЕ переписывая chain руками.
  let optN = 0;
  const offerMap = {};
  for (const v of shortlist) {
    for (const st of v.starts) {
      st.option_id = `o${++optN}`;
      offerMap[st.option_id] = {
        chain: st.chain,
        booking_mode: st.booking_mode,
        anchored: !!v.anchored,
      };
    }
  }
  if (ctx && ctx.dialogKey) seqOffers.remember(salonId, ctx.dialogKey, offerMap, { nowMs });

  const out = { requested_date: date, variants: shortlist, performers_by_service: performersByService };
  if (preferredCannot.length) out.preferred_staff_cannot = preferredCannot;
  if (inferredDayPart) out.day_part_inferred = inferredDayPart;

  // Выходной/отпуск у ЗАПИСАННОГО мастера на запрошенную дату (живой прогон
  // 2026-09-19): инструмент молча отдавал варианты на другие даты, и модель
  // читала пустоту на запрошенной как «у Татьяны на понедельник всё занято».
  // Тот же приём, что staff_not_working в get_available_slots: пустая сетка +
  // ЯВНОЕ is_working:0 в management /schedule. Сбой графика → ничего (fail-open:
  // выдуманный отпуск — тот же класс, что «это время только что заняли»).
  let notWorkingHint = null;
  if (!anchor && preferredUniversal && !shortlist.some(v => v.type === 'same_staff' && v.date === date)) {
    const { working } = await getStaffDay(preferredUniversal.yc_id, date);
    if (!working) {
      const rows = await shifts.getStaffSchedule(salon, preferredUniversal.yc_id, date, addDays(date, SCHEDULE_HORIZON_DAYS));
      const sched = staffSchedule.summarizeWorkingDays(rows, { date });
      if (!sched.unknown && !sched.working) {
        out.preferred_staff_not_working = true;
        out.staff_name = preferredUniversal.name || null;
        out.staff_next_working_date = sched.nextWorkingDate || null;
        const who = preferredUniversal.name ? `Мастер ${preferredUniversal.name}` : 'Записанный мастер';
        notWorkingHint = `${who} ${date} НЕ РАБОТАЕТ — его нет в графике (выходной или отпуск). У него не «всё занято»: ` +
          'свободного времени в этот день не существует. Так и скажи пациенту (выходной, а не занятость)' +
          (sched.nextWorkingDate ? ` и предложи его ближайший приёмный день ${sched.nextWorkingDate} — варианты на него ниже.` : '.') +
          ' КАТЕГОРИЧЕСКИ НЕЛЬЗЯ называть любое время этой даты как время этого мастера.';
      }
    }
  }

  if (anchor) {
    out.anchored = true;
    if (!shortlist.length) {
      out.reason = 'no_slot_after_booked';
      out.hint = 'В тот же день ПОСЛЕ уже записанной процедуры свободного времени для следующих услуг не нашлось. ' +
        'НЕ переноси записанную процедуру. Предложи добавляемую услугу отдельным визитом в другой день ' +
        '(get_available_slots) или другой удобный период.';
    } else {
      out.hint = 'Первая услуга каждого chain УЖЕ записана (already_booked) — её НЕ переноси. ' +
        'Пациент выбрал вариант — оформляй ОДНИМ вызовом book_chain с option_id этого старта (уже записанную услугу ' +
        'инструмент не тронет). Время бери ТОЛЬКО из starts. Если gap_minutes>0 — честно назови ' +
        'перерыв. Если preferred_staff_cannot непуст — скажи, что записанный мастер эти услуги не ведёт, и назови ' +
        'исполнителей из performers_by_service.';
    }
    return out;
  }

  if (!shortlist.length) {
    out.reason = 'no_combo_in_horizon';
    out.hint = `За ${HORIZON_DAYS + 1} дней с ${date} собрать эти услуги в один визит не получилось. ` +
      'ЧЕСТНО скажи это пациенту и предложи: процедуры отдельными визитами (get_available_slots по каждой) ' +
      'или другой удобный период. Эскалация — крайняя мера.';
  } else {
    out.hint = 'Предлагай варианты в порядке списка (приоритет — сохранить всё у текущего мастера) и ' +
      'при наличии single_record у выбранного специалиста предлагай услуги подряд одной записью. Для single_record называй дату, начало визита, все услуги и специалиста один раз. ' +
      'Отдельное время каждой услуги называй только при разных специалистах или перерыве. Время предлагай ТОЛЬКО из starts; первым называй время из offer_times ' +
      'варианта (оно подобрано плотно к записям мастера — почему, пациенту не объясняй), остальные старты — ' +
      'когда пациент просит другое время. Пациент выбрал вариант — оформляй ' +
      'ОДНИМ вызовом book_chain с option_id этого старта, НЕ через create_booking вручную. Вариант with_gap подавай честно, ' +
      'сразу называя перерыв gap_minutes. Если preferred_staff_cannot непуст — скажи, что текущий мастер ' +
      'эти процедуры не выполняет, и назови исполнителей из performers_by_service.';
    // Названное пациентом время, в которое цепочка помещается, — ПЕРВЫМ в хинте
    // (инцидент 22.09: модель прочла срезанный капом список как «не помещается»).
    if (patientNamed.length) {
      out.patient_time_free = patientNamed.slice();
      out.hint = `Пациент сам назвал время ${patientNamed.join(', ')} — цепочка в него ПОМЕЩАЕТСЯ ` +
        '(этот старт есть в starts и стоит первым). Подтверждай именно его: НЕ называй его занятым, ' +
        'не говори «не помещается» и не предлагай вместо него другое время. ' + out.hint;
    }

  }
  // Факт выходного — ПЕРВЫМ в хинте (как в get_available_slots): оба факта нужны
  // одновременно, иначе модель склеит их в «у мастера есть окна».
  if (notWorkingHint) out.hint = out.hint ? `${notWorkingHint} ${out.hint}` : notWorkingHint;
  return out;
}

async function run(salonId, input, ctx) {
  try {
    return await search(salonId, input, ctx);
  } catch (_) {
    return shifts.readError();
  }
}

module.exports = { schema, run };
