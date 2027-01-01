'use strict';

jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), any: jest.fn() } }));
jest.mock('./services/yclients-booking', () => new Proxy({}, {
  get: () => { throw new Error('Внешняя интеграция недоступна'); },
}));
jest.mock('./services/journal/sources', () => ({ local: jest.fn() }));
jest.mock('./services/agent-settings', () => ({ loadServiceFilter: async () => ({ mode: 'all', denyServices: new Set(), denyPairs: new Set() }) }));
jest.mock('./services/agent/tools/list-services', () => ({ run: jest.fn() }));

const { db } = require('./db');
const sources = require('./services/journal/sources');
const listServices = require('./services/agent/tools/list-services');
const dates = require('./services/agent/tools/get-available-dates');
const slots = require('./services/agent/tools/get-available-slots');
const parallel = require('./services/agent/tools/get-parallel-slots');
const sequential = require('./services/agent/tools/get-sequential-slots');

const date = '2027-01-03';
const ctx = { nowMs: Date.parse('2027-01-01T10:00:00+03:00') };
const input = { date, staff_yc_id: 10, service_yc_id: -1 };
const guests = [input, { staff_yc_id: 20, service_yc_id: -2 }];
const hours = (from, to) => ({ from, to });
const days = new Map();
const source = {
  staff: jest.fn(),
  schedules: jest.fn(async () => (staffId, day) => days.get(`${staffId}:${day}`) || []),
  schedule: jest.fn(async (staffId, day) => days.get(`${staffId}:${day}`) || []),
  records: jest.fn(),
  services: jest.fn(),
  resources: jest.fn(),
};
function shift(staffId, date, slots) {
  days.set(`${staffId}:${date}`, [{ date, is_working: slots.length > 0, slots }]);
}

beforeEach(() => {
  jest.clearAllMocks();
  days.clear();
  db.one.mockResolvedValue({ id: 3 });
  db.oneOrNone.mockResolvedValue({ id: 3 });
  sources.local.mockReturnValue(source);
  source.staff.mockResolvedValue([{ id: 10 }, { id: 20 }]);
  listServices.run.mockResolvedValue({ services: [
    { yc_id: -1, title: 'Услуга А', staff: [{ yc_id: 10, name: 'Специалист А', duration_min: 60 }] },
    { yc_id: -2, title: 'Услуга Б', staff: [{ yc_id: 20, name: 'Специалист Б', duration_min: 45 }] },
  ] });
  source.services.mockResolvedValue([{ id: -1 }, { id: -2 }]);
  source.resources.mockResolvedValue([{ id: 7, instances: [{ id: 71 }] }]);
  source.records.mockResolvedValue([]);
  shift(10, date, [hours('09:00', '11:00'), hours('11:30', '14:00')]);
  shift(20, date, [hours('09:00', '14:00')]);
});

test('локальные часы видны сразу и считываются для переданного салона', async () => {
  const result = await dates.run(3, { staff_yc_id: 10, date_from: date, date_to: date });
  expect(result).toEqual({ schedule: [{ date, hours: [hours('09:00', '11:00'), hours('11:30', '14:00')] }], working_days_count: 1 });
  expect(sources.local).toHaveBeenCalledWith({ id: 3 });
  expect(source.schedules).toHaveBeenCalledWith([10], date, '2027-01-17');
});

test('пустая смена и успешное отсутствие строки отличаются от ошибки чтения', async () => {
  shift(10, date, []);
  shift(10, '2027-01-05', [hours('12:00', '14:00')]);
  const request = { staff_yc_id: 10, date_from: date, date_to: date };
  expect(await dates.run(3, request)).toMatchObject({ schedule: [], next_working_date: '2027-01-05' });
  source.schedules.mockRejectedValueOnce(new Error('read failed'));
  expect(await dates.run(3, request)).toMatchObject({ error: expect.any(String), schedule_unavailable: true });
});

test('некорректная дата отсекается до обращения к журналу', async () => {
  expect((await dates.run(3, { staff_yc_id: 10, date_from: '2027-02-29' })).error).toBeTruthy();
  expect(sources.local).not.toHaveBeenCalled();
});

test('одиночное окно учитывает перерыв, длительность и технический интервал записи', async () => {
  source.records.mockResolvedValueOnce([{
    id: 4, staff_id: 10, datetime: date + 'T09:00:00+03:00', seance_length: 1800, technical_break_duration: 1800,
  }]);
  const out = await slots.run(3, input, ctx);
  expect(out.slots.map(s => s.time)).toEqual(['10:00', '11:30', '12:00', '12:30', '13:00']);
  expect(out.slots.every(s => s.seance_length === 3600)).toBe(true);
});

test('смена администратора не становится окном для записи', async () => {
  source.staff.mockResolvedValue([{ id: 10, position: { title: 'Администратор' } }, { id: 20 }]);
  const out = await slots.run(3, input, ctx);
  expect(out).toMatchObject({ slots: [], staff_not_working: true });
  expect(source.schedule).not.toHaveBeenCalled();
});

test('переносимый визит исключён из занятости, технический перерыв сохранён', async () => {
  const recorded = {
    id: -10, staff_id: 10, datetime: date + 'T09:00:00+03:00', seance_length: 3600, technical_break_duration: 1800,
    services: [{ id: -1 }],
  };
  source.records.mockResolvedValueOnce([recorded]);
  const result = await slots.run(3, { ...input, record_id: -10 }, {
    ...ctx, liveBookings: [{ record_id: -10, staff_yc_id: 10, service_yc_ids: [-1], seance_length: 3600 }],
  });
  expect(result.slots.map(s => s.time)).toEqual(['09:00', '09:30', '11:30', '12:00', '12:30']);
  expect(result.slots.every(s => s.seance_length === 3600)).toBe(true);
});

test('аппарат занят записью другого сотрудника с предыдущих суток по Москве', async () => {
  shift(10, date, [hours('00:00', '03:30')]);
  source.services.mockResolvedValueOnce([{ id: -1, resources: [7] }, { id: -2, resources: [7] }]);
  source.records.mockResolvedValueOnce([{
    id: 4, staff_id: 20, datetime: '2027-01-02T20:30:00Z', seance_length: 7200,
    technical_break_duration: 1800, services: [{ id: -2 }],
  }]);
  const out = await slots.run(3, input, ctx);
  expect(source.records).toHaveBeenCalledWith('2027-01-02', '2027-01-04');
  expect(out.slots.map(s => s.time)).toEqual(['02:00', '02:30']);
});

test('занятость обоих гостей и общий аппарат проверяются перед параллельным предложением', async () => {
  source.services.mockResolvedValue([{ id: -1, resources: [7] }, { id: -2, resources: [7] }]);
  expect(await parallel.run(3, { date, guests }, ctx)).toMatchObject({ starts: [], reason: 'shared_equipment' });
  source.resources.mockResolvedValueOnce([{ id: 7, instances: [{ id: 71 }, { id: 72 }] }]);
  const out = await parallel.run(3, { date, guests }, ctx);
  expect(out.starts[0]).toMatchObject({ time: '09:00', guests: [{ seance_length: 3600 }, { seance_length: 2700 }] });
});

test('один аппарат доступен для последовательно выполняемых процедур', async () => {
  source.services.mockResolvedValue([{ id: -1, resources: [7] }, { id: -2, resources: [7] }]);
  const out = await sequential.run(3, { date, services: guests }, ctx);
  expect(out.variants[0].starts[0].chain).toMatchObject([
    { datetime: date + 'T09:00:00+03:00', seance_length: 3600 },
    { datetime: date + 'T10:00:00+03:00', seance_length: 2700 },
  ]);
});

test('якорь использует сохранённую длительность и технический перерыв', async () => {
  const request = { date, services: guests, preferred_staff_yc_id: 10, first_booked_datetime: date + 'T09:00' };
  expect(await sequential.run(3, request, ctx)).toMatchObject({ error: expect.any(String) });
  const booked = {
    record_id: -10, datetime: date + 'T09:00:00+03:00', staff_yc_id: 10,
    service_yc_ids: [-1], seance_length: 4500, technical_break_duration: 900,
  };
  const out = await sequential.run(3, request, { ...ctx, liveBookings: [booked] });
  expect(out.variants[0].starts[0]).toMatchObject({
    gap_minutes: 15,
    chain: [
      { already_booked: true, seance_length: 4500 },
      { datetime: date + 'T10:30:00+03:00', seance_length: 2700 },
    ],
  });
});

test('ошибка данных об аппаратах требует передачи администратору', async () => {
  source.services.mockResolvedValue([{ id: -1, resources: [7] }, { id: -2 }]);
  source.resources.mockRejectedValueOnce(new Error('read failed'));
  expect(await slots.run(3, input, ctx)).toMatchObject({ error: expect.any(String), schedule_unavailable: true });
});
