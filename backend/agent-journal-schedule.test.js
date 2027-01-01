'use strict';

jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/yclients-booking', () => ({
  ycGetStaffSchedule: jest.fn(), ycGetBookTimes: jest.fn(), ycGetStaffSeances: jest.fn(),
}));
jest.mock('./services/agent-settings', () => ({ loadServiceFilterSafe: async () => ({}) }));
jest.mock('./services/agent/service-filter', () => ({ isBookable: () => true }));
jest.mock('./services/service-catalog-policy', () => ({ load: async () => new Map(), pair: () => null }));
jest.mock('./services/agent/equipment-context', () => ({
  loadEquipmentContext: async () => ({ busy: [], resources: [] }),
  durationMin: () => 60, busyForService: () => [], instancesFor: () => [],
}));
jest.mock('./services/agent/tools/list-services', () => ({
  run: async () => ({ services: [
    { yc_id: 1, title: 'A', staff: [{ yc_id: 10, name: 'A' }] },
    { yc_id: 2, title: 'B', staff: [{ yc_id: 20, name: 'B' }] },
  ] }),
}));

const { db } = require('./db');
const yc = require('./services/yclients-booking');
const dates = require('./services/agent/tools/get-available-dates');
const slots = require('./services/agent/tools/get-available-slots');
const parallel = require('./services/agent/tools/get-parallel-slots');
const sequential = require('./services/agent/tools/get-sequential-slots');
const { toHHMM } = require('./services/agent/equipment');
const date = '2027-01-03';
const ctx = { nowMs: Date.parse('2027-01-01T10:00:00+03:00') };
const input = { date, staff_yc_id: 10, service_yc_id: 1 };
const range = (from, to) => ({ from, to });
const change = (slots, id = 1, status = 'queued') => ({
  id, status, schedule_key: '10:' + date, overlay: { kind: 'schedule', staffId: 10, date, slots },
});
function changes(...schedule_changes) {
  const salon = { id: 3, yclients_company_id: 42, schedule_changes };
  db.one.mockResolvedValue(salon);
  db.oneOrNone.mockResolvedValue(salon);
}
beforeEach(() => {
  jest.clearAllMocks();
  changes(change([range('09:00', '11:00'), range('11:30', '14:00')]));
  yc.ycGetStaffSchedule.mockResolvedValue([
    { date, is_working: 1, slots: [range('10:00', '13:00')] },
    { date: '2027-01-04', is_working: 1, slots: [range('12:00', '14:00')] },
  ]);
  yc.ycGetBookTimes.mockResolvedValue([]);
  yc.ycGetStaffSeances.mockImplementation(async (_, id, day) => day === date
    ? Array.from({ length: 36 }, (_, i) => ({ time: toHHMM(600 + i * 5), is_free: true })) : []);
});

test('one tenant-bound snapshot, split shift clipped to confirmed hours and no free times invented', async () => {
  const result = await dates.run(3, { staff_yc_id: 10, date_from: date, date_to: date });
  expect(result).toEqual({ schedule: [{ date, hours: [range('10:00', '11:00'), range('11:30', '13:00')] }], working_days_count: 1 });
  expect(db.one).toHaveBeenCalledWith(expect.stringMatching(/o.salon_id=s.id[\s\S]*WHERE s.id=\$1/), [3, date, '2027-01-17']);
  expect(yc.ycGetStaffSeances).not.toHaveBeenCalled();
});

test('newest local closure wins and nearest working day still comes from confirmed schedule', async () => {
  changes(change([], 2, 'failed'), change([range('11:00', '13:00')]));
  const result = await dates.run(3, { staff_yc_id: 10, date_from: date, date_to: date });
  expect(result).toMatchObject({ schedule: [], next_working_date: '2027-01-04' });
});

test('rejects invalid date before DB and external reads', async () => {
  expect((await dates.run(3, { staff_yc_id: 10, date_from: '2027-02-29' })).error).toBeTruthy();
  expect(db.one).not.toHaveBeenCalled();
  expect(yc.ycGetStaffSchedule).not.toHaveBeenCalled();
});

test('service must fit fully within a single local interval, including fallback and ranked starts', async () => {
  const out = await slots.run(3, input, ctx);
  expect(out.slots.map(s => s.time)).toEqual(['10:00', '11:30', '12:00']);
  expect(out.offer_slots.every(s => out.slots.some(t => t.time === s.time))).toBe(true);
});

test('online times removed by local break cannot reappear via fallback', async () => {
  yc.ycGetBookTimes.mockResolvedValue([{ time: '10:30', seance_length: 3600 }]);
  const out = await slots.run(3, input, ctx);
  expect(out.slots).toEqual([]);
  expect(yc.ycGetStaffSeances).not.toHaveBeenCalled();
});

test('both parallel and sequential results exclude a locally closed day', async () => {
  changes(change([], 1, 'running'));
  const guests = [input, { staff_yc_id: 20, service_yc_id: 2 }];
  expect((await parallel.run(3, { date, guests }, ctx)).starts).toEqual([]);
  expect((await sequential.run(3, { date, services: guests }, ctx)).variants).toEqual([]);
  expect(yc.ycGetStaffSeances).not.toHaveBeenCalledWith(expect.anything(), 10, date);
});
