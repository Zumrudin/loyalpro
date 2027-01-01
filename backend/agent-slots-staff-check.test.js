'use strict';

// Регресс на баг: агент предлагал свободное время мастера, который НЕ выполняет
// запрошенную услугу (клиент назвал мастера по имени → модель брала его yc_id из
// list_staff, минуя поле staff услуги; график/кресло мастера слепы к тому, делает
// ли он процедуру). Предпроверка должна отсекать такую пару ещё на этапе слотов,
// а не только в create_booking (где уже потрачено время клиента и остаётся эскалация).

jest.mock('./db', () => ({
  db: {
    one: jest.fn(async () => ({ id: 1 })),
    oneOrNone: jest.fn(async () => ({ id: 1 })),
  },
}));
jest.mock('./services/agent/journal-schedule', () => ({
  ...jest.requireActual('./services/agent/journal-schedule'),
  ...require('./services/agent/__fixtures__/availability').mockSchedule(jest),
}));
jest.mock('./services/agent-settings', () => ({ loadServiceFilter: jest.fn(async () => ({})) }));
jest.mock('./services/agent/service-filter', () => ({ isBookable: jest.fn(() => true) }));
jest.mock('./services/agent/equipment-context', () => ({
  loadEquipmentContext: jest.fn(async () => ({ busy: new Map(), resources: [] })),
  resourcePools: jest.fn(() => []),
  available: jest.fn(() => true),
}));
jest.mock('./services/agent/tools/list-services', () => ({ run: jest.fn() }));

const { openingFixtures, gridFixtures } = require('./services/agent/journal-schedule');
const listServices = require('./services/agent/tools/list-services');
const { withDuration } = require('./services/agent/__fixtures__/availability');
const mockCatalog = data => listServices.run.mockResolvedValue(withDuration(data, 60));
const slots = require('./services/agent/tools/get-available-slots');
const parallel = require('./services/agent/tools/get-parallel-slots');

const CATALOG = {
  services: [
    { yc_id: 900, title: 'Лазерная эпиляция ног', staff: [{ yc_id: 11, name: 'Мила' }, { yc_id: 12, name: 'Пери' }] },
    { yc_id: 901, title: 'Ботулинотерапия', staff: [{ yc_id: 21, name: 'Астемир' }] },
  ],
};
const NOON = Date.parse('2026-07-23T09:00:00+03:00');

beforeEach(() => {
  jest.clearAllMocks();
  mockCatalog(CATALOG);
  openingFixtures.mockResolvedValue([]);
  gridFixtures.mockResolvedValue([]);
});

describe('get_available_slots — предпроверка «мастер выполняет услугу»', () => {
  test('мастер НЕ выполняет услугу → staff_mismatch, слоты пусты, график не читается', async () => {
    const out = await slots.run(1, { staff_yc_id: 99, service_yc_id: 900, date: '2026-07-23' }, { nowMs: NOON });
    expect(out.staff_mismatch).toBe(true);
    expect(out.slots).toEqual([]);
    expect(openingFixtures).not.toHaveBeenCalled();
    expect(gridFixtures).not.toHaveBeenCalled();
  });

  test('в ошибке перечислены мастера, которые услугу выполняют (для редиректа)', async () => {
    const out = await slots.run(1, { staff_yc_id: 99, service_yc_id: 900, date: '2026-07-23' }, { nowMs: NOON });
    expect(out.error).toMatch(/Мила/);
    expect(out.error).toMatch(/Пери/);
  });

  test('мастер выполняет услугу → проходит к получению слотов', async () => {
    openingFixtures.mockResolvedValue([{ time: '16:00', datetime: '2026-07-23T16:00:00+03:00', seance_length: 3600 }]);
    const out = await slots.run(1, { staff_yc_id: 11, service_yc_id: 900, date: '2026-07-23' }, { nowMs: NOON });
    expect(out.staff_mismatch).toBeUndefined();
    expect(out.slots.length).toBeGreaterThan(0);
    expect(openingFixtures).toHaveBeenCalled();
  });

  test('ошибка локального каталога требует передачи администратору', async () => {
    listServices.run.mockRejectedValue(new Error('synthetic catalog failure'));
    const out = await slots.run(1, { staff_yc_id: 99, service_yc_id: 900, date: '2026-07-23' }, { nowMs: NOON });
    expect(out.schedule_unavailable).toBe(true);
    expect(openingFixtures).not.toHaveBeenCalled();
  });

  test('без service_yc_id проверки нет — отдаём график мастера как есть', async () => {
    gridFixtures.mockResolvedValue([{ time: '16:00', is_free: true }]);
    const out = await slots.run(1, { staff_yc_id: 99, date: '2026-07-23' }, { nowMs: NOON });
    expect(out.staff_mismatch).toBeUndefined();
    expect(listServices.run).not.toHaveBeenCalled();
  });
});

describe('get_parallel_slots — предпроверка по каждому гостю', () => {
  test('один из гостей у мастера, который услугу не делает → staff_mismatch', async () => {
    const out = await parallel.run(1, {
      date: '2026-07-23',
      guests: [
        { service_yc_id: 900, staff_yc_id: 11 },  // ок
        { service_yc_id: 900, staff_yc_id: 21 },  // Астемир лазер не делает
      ],
    }, { nowMs: NOON });
    expect(out.staff_mismatch).toBe(true);
    expect(out.starts).toEqual([]);
    expect(gridFixtures).not.toHaveBeenCalled();
  });

  test('оба гостя у профильных мастеров → предпроверка пропускает', async () => {
    gridFixtures.mockResolvedValue([]);
    const out = await parallel.run(1, {
      date: '2026-07-23',
      guests: [
        { service_yc_id: 900, staff_yc_id: 11 },
        { service_yc_id: 901, staff_yc_id: 21 },
      ],
    }, { nowMs: NOON });
    expect(out.staff_mismatch).toBeUndefined();
  });
});

describe('managed staff duration and removal', () => {
  test('45 минут из назначения должны целиком помещаться в смене', async () => {
    mockCatalog({ services: [{ yc_id: 900, staff: [{ yc_id: 11, duration_min: 45 }] }] });
    gridFixtures.mockResolvedValue(Array.from({length:12},(_,i)=>({time:`16:${String(i*5).padStart(2,'0')}`,is_free:true})));
    const out = await slots.run(1, {staff_yc_id:11,service_yc_id:900,date:'2026-07-23'}, {nowMs:NOON});
    expect(out.slots.length).toBeGreaterThan(0);
    expect(out.slots.every(s => s.seance_length === 2700)).toBe(true);
    expect(out.slots.some(s => s.time === '16:30')).toBe(false);
  });
  test('удалённое назначение закрывает подбор у специалиста', async () => {
    mockCatalog({ services: [{ yc_id: 900, staff: [] }] });
    const out = await slots.run(1, {staff_yc_id:11,service_yc_id:900,date:'2026-07-23'}, {nowMs:NOON});
    expect(out.staff_mismatch).toBe(true);
    expect(openingFixtures).not.toHaveBeenCalled();
    expect(gridFixtures).not.toHaveBeenCalled();
  });
});
