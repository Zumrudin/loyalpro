'use strict';

// Инцидент 2026-11-11 (прод, WhatsApp 70000000000, запись -21 к Пери):
// запись 17.11 12:00 из ТРЁХ услуг (Profhilo + Lumecca + 600 ИМП), длина 75 мин.
// Перенос на 19.11: get_available_slots(service=Profhilo) считал окна под одну
// услугу (30 мин) → «12:00 свободно», пациентка «да», reschedule_booking →
// YClients «Выбранное время недоступно» (в 13:00 у врача чужая запись) → Мила
// перевела диалог на администратора, хотя 15:15–15:45 вся запись помещалась.
// Три слоя: (1) слоты под ВСЮ запись (record_id / автоматически), (2) гейт
// short_slot в booking-modify, (3) свежие старты под запись на отказ YClients.

jest.mock('./db', () => ({
  db: {
    one: jest.fn(async () => ({ id: 1, yclients_company_id: 100 })),
    oneOrNone: jest.fn(async () => ({ id: 1, yclients_company_id: 100 })),
    any: jest.fn(async () => []),
  },
  pool: { query: jest.fn(async (sql) => (/FROM salons/.test(sql)
    ? { rows: [{ id: 1, yclients_company_id: 100, yclients_partner_token: 'p', yclients_user_token: 'u' }] }
    : { rows: [] })) },
}));
jest.mock('./services/agent/journal-schedule', () => ({
  ...jest.requireActual('./services/agent/journal-schedule'),
  ...require('./services/agent/__fixtures__/availability').mockSchedule(jest),
}));
jest.mock('./services/journal/sessions', () => ({ parseSession: data => data, enqueueAgent: jest.fn() }));
jest.mock('./services/journal/payments-local', () => ({ loadContext: jest.fn() }));
jest.mock('./services/agent-settings', () => ({ loadServiceFilterSafe: jest.fn(async () => ({})), loadServiceFilter: jest.fn(async () => ({})) }));
jest.mock('./services/agent/service-filter', () => ({
  isBookable: jest.fn(() => true),
  decideServiceVisible: jest.fn(() => true),
}));
// Каталог исполнителей: Profhilo делают Пери и Боташев, Lumecca и ИМП — только Пери.
const PERFORMERS = {
  9536495: [{ yc_id: 1910274, name: 'Гаджиева Пери' }, { yc_id: 5708379, name: 'Астемир Боташев' }],
  15394152: [{ yc_id: 1910274, name: 'Гаджиева Пери' }],
  26099275: [{ yc_id: 1910274, name: 'Гаджиева Пери' }],
};
jest.mock('./services/agent/staff-service-guard', () => ({
  checkStaffPerformsService: jest.fn(async (_s, sid, staff) => {
    const list = PERFORMERS[Number(sid)] || [];
    return { ok: list.some(m => String(m.yc_id) === String(staff)), unknown: false,
      performers: list.map(m => m.name), staffList: list.map(person => ({ ...person, duration_min: 30 })) };
  }),
}));
jest.mock('./services/agent/equipment-context', () => ({
  loadEquipmentContext: jest.fn(async () => ({})),
  resourcePools: jest.fn(() => []),
  available: jest.fn(() => true),
}));
jest.mock('./services/agent/identity', () => ({
  resolveLocalClient: jest.fn(async () => ({ id: 8, phone: '70000000000' })),
  ownsRecord: jest.fn(() => true),
  phoneKey: value => value,
}));

const { openingFixtures, gridFixtures } = require('./services/agent/journal-schedule');
const { JournalError } = require('./services/journal/model');
const session = require('./services/journal/sessions');
const payments = require('./services/journal/payments-local');
const slotsTool = require('./services/agent/tools/get-available-slots');
const reschedule = require('./services/agent/tools/reschedule-booking');
const { rescheduleBookingRecord } = require('./services/agent/booking-modify');
const { createSlotEvidence } = require('./services/agent/slot-evidence');

function grid(from, to, busy = []) {
  const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const cuts = busy.map(([a, b]) => [toMin(a), toMin(b)]);
  const out = [];
  for (let m = toMin(from); m < toMin(to); m += 5) {
    out.push({ time: toHHMM(m), is_free: !cuts.some(([a, b]) => m >= a && m < b) });
  }
  return out;
}

// Боевой день Пери 19.11: смена 12:00–18:00, занято 13:00–15:15 и 17:00–18:00.
const DAY_19 = grid('12:00', '18:00', [['13:00', '14:00'], ['14:00', '15:15'], ['17:00', '18:00']]);
const NOW = Date.parse('2026-11-11T09:10:30+03:00');
const PERI = 1910274;
const PROFHILO = 9536495;
const RECORD = {
  record_id: -21, datetime: '2026-11-17T12:00:00+03:00', staff_yc_id: PERI, staff_name: 'Гаджиева Пери',
  services: ['Profhilo 2 ml ( 60 минут )', 'Фотоомоложение Lumeca - лицо', '600 ИМП Лицо лечение'],
  service_yc_ids: [PROFHILO, 15394152, 26099275], seance_length: 4500,
};
const CTX = { nowMs: NOW, liveBookings: [RECORD] };
const ARGS = { staff_yc_id: PERI, service_yc_id: PROFHILO, date: '2026-11-19' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  session.enqueueAgent.mockReset();
  session.enqueueAgent.mockResolvedValue([{ recordId: -21, outboxId: 99 }]);
  openingFixtures.mockResolvedValue([]);
  gridFixtures.mockResolvedValue(DAY_19);
});

afterEach(() => jest.restoreAllMocks());

describe('get_available_slots: окна под ВСЮ переносимую запись', () => {
  test('до фикса (новый визит): под одну услугу 12:00 «свободно»', async () => {
    const res = await slotsTool.run(1, { ...ARGS, new_visit: true }, CTX);
    expect(res.slots.map(s => s.time)).toContain('12:00');
    expect(res.record_length_applied).toBeUndefined();
  });

  test('боевой вызов БЕЗ record_id: многоуслужная запись подхвачена автоматически, 12:00 нет', async () => {
    const res = await slotsTool.run(1, ARGS, CTX);
    const times = res.slots.map(s => s.time);
    expect(times).not.toContain('12:00');
    expect(times).not.toContain('12:30');
    expect(times).toEqual(['15:15', '15:30', '15:45']);   // 15:15 сразу после занятости, 15:45 + 75 = 17:00 вплотную
    expect(res.slots[0].seance_length).toBe(4500);
    expect(res.record_length_applied).toEqual({ record_id: -21, minutes: 75 });
    expect(res.hint).toMatch(/new_visit:true/);
  });

  test('явный record_id — то же, без оговорки про new_visit', async () => {
    const res = await slotsTool.run(1, { ...ARGS, record_id: -21 }, CTX);
    expect(res.slots.map(s => s.time)).toEqual(['15:15', '15:30', '15:45']);
    expect(res.hint).not.toMatch(/new_visit/);
  });

  test('явный ID оставляет весь интервал в расчёте', async () => {
    const res = await slotsTool.run(1, { ...ARGS, record_id: -21 }, CTX);
    expect(res.slots.map(s => s.time)).toEqual(['15:15', '15:30', '15:45']);
  });

  test('односервисная запись автоматически НЕ применяется (повторная запись на ту же услугу обычна)', () => {
    const single = { ...RECORD, service_yc_ids: [PROFHILO] };
    expect(slotsTool.resolveRecordContext(ARGS, { liveBookings: [single] }, PROFHILO)).toBeNull();
    expect(slotsTool.resolveRecordContext({ ...ARGS, record_id: RECORD.record_id }, { liveBookings: [single] }, PROFHILO))
      .toMatchObject({ lenMin: 75, auto: false });
  });

  test('чужой record_id (нет среди записей пациента) — ничего не применяет', () => {
    expect(slotsTool.resolveRecordContext({ ...ARGS, record_id: 1 }, CTX, PROFHILO)).toBeNull();
  });

  test('две подходящие многоуслужные записи — автоматом не выбираем', () => {
    const two = [RECORD, { ...RECORD, record_id: 2 }];
    expect(slotsTool.resolveRecordContext(ARGS, { liveBookings: two }, PROFHILO)).toBeNull();
  });
});

describe('slot-evidence: длительность слота', () => {
  test('слот под одну услугу не подтверждает перенос записи на 75 мин; под всю запись — подтверждает', () => {
    const ev = createSlotEvidence();
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T12:00:00+03:00', seance_length: 1800 }] });
    expect(ev.has('2026-11-19T12:00:00+03:00', { staffYcId: PERI, serviceYcIds: RECORD.service_yc_ids })).toBe(true);
    expect(ev.has('2026-11-19T12:00:00+03:00', { staffYcId: PERI, serviceYcIds: RECORD.service_yc_ids, minLengthSec: 4500 })).toBe(false);
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T15:30:00+03:00', seance_length: 4500 }] });
    expect(ev.has('2026-11-19T15:30:00+03:00', { staffYcId: PERI, serviceYcIds: RECORD.service_yc_ids, minLengthSec: 4500 })).toBe(true);
  });

  test('строка без длительности (стыковка/старый журнал) — fail-open', () => {
    const ev = createSlotEvidence();
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T12:00:00+03:00' }] });
    expect(ev.has('2026-11-19T12:00:00+03:00', { staffYcId: PERI, minLengthSec: 4500 })).toBe(true);
  });

  test('свежие старты из отказа reschedule_booking попадают в evidence', () => {
    const ev = createSlotEvidence();
    ev.add('reschedule_booking', { record_id: 5, datetime: '2026-11-19T12:00:00+03:00' }, {
      error: 'x', slot_unavailable: true, staff_yc_id: PERI, service_yc_id: PROFHILO,
      available_slots: [{ datetime: '2026-11-19T15:30:00+03:00', seance_length: 4500 }],
    });
    expect(ev.has('2026-11-19T15:30:00+03:00', { staffYcId: PERI, serviceYcIds: [PROFHILO], minLengthSec: 4500 })).toBe(true);
    expect(ev.has('2026-11-19T12:00:00+03:00')).toBe(false);
  });
});

const LOCAL_REC = {
  id: -21, attendance: 0, staff_id: PERI, datetime: '2026-11-17T12:00:00+03:00', seance_length: 4500,
  comment: '', client: { localId: 8 },
  services: [{ id: PROFHILO }, { id: 15394152 }, { id: 26099275 }],
};

describe('booking-modify: гейт short_slot и сохранение длительности', () => {
  test('боевой случай: слот 12:00 под одну услугу → shortSlot, PUT не идёт', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    const ev = createSlotEvidence();
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T12:00:00+03:00', seance_length: 1800 }] });
    const res = await rescheduleBookingRecord(1, { recordId: LOCAL_REC.id, clientPhone: '70000000000',
      datetime: '2026-11-19T12:00:00+03:00', slotEvidence: ev });
    expect(res.ok).toBe(false);
    expect(res.shortSlot).toBe(true);
    expect(res.error).toMatch(/record_id=-21/);
    expect(session.enqueueAgent).not.toHaveBeenCalled();
  });

  test('слот под всю запись → PUT, длительность записи сохраняется (не 1800 из аргумента)', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
        const ev = createSlotEvidence();
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T15:30:00+03:00', seance_length: 4500 }] });
    const res = await rescheduleBookingRecord(1, { recordId: LOCAL_REC.id, clientPhone: '70000000000',
      datetime: '2026-11-19T15:30:00+03:00', seanceLength: 1800, slotEvidence: ev });
    expect(res.ok).toBe(true);
    expect(session.enqueueAgent.mock.calls[0][1][0]).toMatchObject({ move: { date: '2026-11-19', time: '15:30' }, recordId: -21 });
    expect(session.enqueueAgent.mock.calls[0][1][0]).not.toHaveProperty('edit');
  });
});

describe('reschedule_booking: инструмент', () => {
  const consent = {
    clientPhone: '70000000000', nowMs: NOW, liveBookings: [RECORD],
    previousAssistantText: 'В четверг, 19 ноября, 12:00 — переносим?', patientLastText: 'да',
    recentDialogText: 'В четверг, 19 ноября, 12:00 — переносим?\nда',
  };

  test('short_slot — hint, не провал переноса', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    const ev = createSlotEvidence();
    ev.add('get_available_slots', ARGS, { slots: [{ datetime: '2026-11-19T12:00:00+03:00', seance_length: 1800 }] });
    const res = await reschedule.run(1, { record_id: LOCAL_REC.id, datetime: '2026-11-19T12:00:00+03:00', patient_confirmed: true },
      { ...consent, slotEvidence: ev });
    expect(res.short_slot).toBe(true);
    expect(reschedule.isHintResult(res)).toBe(true);
  });

  test('YClients «время недоступно» → свежие старты ПОД ВСЮ запись, а не голая ошибка', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    session.enqueueAgent.mockRejectedValue(new JournalError(409, 'Время уже занято. Выберите другое.', 'slot_taken'));
    const res = await reschedule.run(1, { record_id: LOCAL_REC.id, datetime: '2026-11-19T12:00:00+03:00', patient_confirmed: true },
      consent);   // без slotEvidence — гейты fail-open, доходим до YClients
    expect(res.slot_unavailable).toBe(true);
    expect(res.available_slots.map(s => s.time)).toEqual(['15:15', '15:30', '15:45']);
    expect(res.available_slots[0].seance_length).toBe(4500);
    expect(res.staff_yc_id).toBe(PERI);
    expect(res.error).toMatch(/не повод передавать диалог администратору/);
    expect(reschedule.isHintResult(res)).toBe(false);   // настоящий отказ YClients
  });

  test('прочие ошибки YClients — как раньше, без перезапроса слотов', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    session.enqueueAgent.mockRejectedValue(new Error('fixture error'));
    const res = await reschedule.run(1, { record_id: LOCAL_REC.id, datetime: '2026-11-19T12:00:00+03:00', patient_confirmed: true },
      consent);
    expect(res.review_required).toBe(true);
    expect(res.slot_unavailable).toBeUndefined();
    expect(gridFixtures).not.toHaveBeenCalled();
  });
});

describe('сетка 15 минут у краёв занятости', () => {
  test('rangesToSlots: края окна на сетке 15 мин, середина — на сетке 30 мин', () => {
    // окно 15:15–17:00, визит 75 мин: 15:15 (сразу после), 15:30 (сетка), 15:45 (вплотную к 17:00)
    const r = slotsTool.rangesToSlots([{ start: 915, end: 1020 }], '2026-11-19', 30, 75, { edgeStep: 15 });
    expect(r.map(x => x.time)).toEqual(['15:15', '15:30', '15:45']);
    // без edgeStep — прежнее поведение
    expect(slotsTool.rangesToSlots([{ start: 915, end: 1020 }], '2026-11-19', 30, 75).map(x => x.time)).toEqual(['15:30']);
  });

  test('длинное окно: внутренние старты не мельчат, добавляются только два края', () => {
    // 12:15–15:00, услуга 30 мин
    const r = slotsTool.rangesToSlots([{ start: 735, end: 900 }], '2026-11-19', 30, 30, { edgeStep: 15 });
    expect(r.map(x => x.time)).toEqual(['12:15', '12:30', '13:00', '13:30', '14:00', '14:30']);
  });

  test('плотная запись предлагает время вплотную к занятости (15:15 или 15:45), а не 15:30', async () => {
    const res = await slotsTool.run(1, { ...ARGS, record_id: -21 }, CTX);
    const offer = res.offer_slots.map(s => s.time);
    expect(offer.length).toBeGreaterThan(0);
    expect(offer).not.toContain('15:30');
    expect(offer.every(t => t === '15:15' || t === '15:45')).toBe(true);
  });
});

describe('перенос к другому мастеру: он обязан делать ВСЕ услуги записи', () => {
  const BOTASHEV = 5708379;

  test('get_available_slots: мастер делает только Profhilo → staff_mismatch, слоты не отдаются', async () => {
    const res = await slotsTool.run(1, { ...ARGS, staff_yc_id: BOTASHEV, record_id: -21 }, CTX);
    expect(res.staff_mismatch).toBe(true);
    expect(res.record_staff_mismatch).toBe(true);
    expect(res.slots).toEqual([]);
    expect(res.error).toMatch(/Гаджиева Пери/);
    expect(gridFixtures).not.toHaveBeenCalled();
  });

  test('новый визит той же услуги к нему же (new_visit) — разрешён как раньше', async () => {
    const res = await slotsTool.run(1, { ...ARGS, staff_yc_id: BOTASHEV, new_visit: true }, CTX);
    expect(res.staff_mismatch).toBeUndefined();
  });

  test('без мастера: в выбор попадают только те, кто делает все услуги записи', async () => {
    const res = await slotsTool.run(1, { service_yc_id: PROFHILO, date: '2026-11-19', record_id: -21 }, CTX);
    expect((res.staff_options || []).map(o => o.staff_yc_id)).toEqual([PERI]);
  });

  test('booking-modify: перенос к мастеру, делающему не все услуги → staffMismatch, PUT не идёт', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    session.enqueueAgent.mockRejectedValue(new JournalError(409, 'Услуга недоступна у сотрудника.', 'service_assignment'));
    const res = await rescheduleBookingRecord(1, { recordId: LOCAL_REC.id, clientPhone: '70000000000',
      datetime: '2026-11-19T15:30:00+03:00', staffYcId: BOTASHEV });
    expect(res.ok).toBe(false);
    expect(res.staffMismatch).toBe(true);
    expect(session.enqueueAgent).toHaveBeenCalledTimes(1);
  });

  test('reschedule_booking: staff_mismatch — hint, не провал', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
    session.enqueueAgent.mockRejectedValue(new JournalError(409, 'Услуга недоступна у сотрудника.', 'service_assignment'));
    const res = await reschedule.run(1, { record_id: LOCAL_REC.id, datetime: '2026-11-19T15:30:00+03:00',
      staff_yc_id: BOTASHEV, patient_confirmed: true }, {
      clientPhone: '70000000000', nowMs: NOW, liveBookings: [RECORD],
      previousAssistantText: '19 ноября в 15:30 — переносим?', patientLastText: 'да',
      recentDialogText: '19 ноября в 15:30 — переносим?\nда',
    });
    expect(res.staff_mismatch).toBe(true);
    expect(reschedule.isHintResult(res)).toBe(true);
  });

  test('тот же мастер записи — проверки исполнителей нет, PUT идёт', async () => {
    payments.loadContext.mockResolvedValue({ record: LOCAL_REC });
        const res = await rescheduleBookingRecord(1, { recordId: LOCAL_REC.id, clientPhone: '70000000000',
      datetime: '2026-11-19T15:30:00+03:00', staffYcId: PERI });
    expect(res.ok).toBe(true);
  });
});
