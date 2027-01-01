'use strict';

jest.mock('./services/journal/sources', () => ({ local: jest.fn() }));

const sources = require('./services/journal/sources');
const { loadSalon } = require('./services/agent/journal-schedule');
const equipment = require('./services/agent/equipment-context');
const date = '2027-01-03';
const source = {
  services: jest.fn(),
  resources: jest.fn(),
  records: jest.fn(),
};
const salon = (id = 1) => loadSalon(async (_sql, [salonId]) => ({ id: salonId }), id);

beforeEach(() => {
  jest.clearAllMocks();
  sources.local.mockReturnValue(source);
  source.services.mockResolvedValue([{ id: -1, resources: [7] }]);
  source.resources.mockResolvedValue([{ id: 7, instances: [{ id: 71 }, { id: 72 }] }]);
  source.records.mockResolvedValue([]);
});

test('one tool invocation reads resources and visits once for several specialists', async () => {
  const local = await salon();
  const data = await Promise.all([
    equipment.loadEquipmentContext(local, date, [-1]),
    equipment.loadEquipmentContext(local, date, [-1]),
  ]);
  expect(source.services).toHaveBeenCalledTimes(1);
  expect(source.resources).toHaveBeenCalledTimes(1);
  expect(source.records).toHaveBeenCalledTimes(1);
  expect(source.records).toHaveBeenCalledWith('2027-01-02', '2027-01-04');
  expect(equipment.resourcePools(data[0], [-1])).toEqual([['71', '72']]);
});

test('a later invocation reads the new state even for the same salon and date', async () => {
  await equipment.loadEquipmentContext(await salon(), date, [-1]);
  await equipment.loadEquipmentContext(await salon(), date, [-1]);
  expect(source.records).toHaveBeenCalledTimes(2);
});

test('two salons maintain separate reads for the same date', async () => {
  const left = await salon(1);
  const right = await salon(2);
  await Promise.all([
    equipment.loadEquipmentContext(left, date, [-1]),
    equipment.loadEquipmentContext(right, date, [-1]),
  ]);
  expect(sources.local.mock.calls).toEqual([[{ id: 1 }], [{ id: 2 }]]);
  expect(source.records).toHaveBeenCalledTimes(2);
});

test('a record without an allocated instance occupies its known group', async () => {
  source.records.mockResolvedValue([{
    id: -11, datetime: date + 'T09:00:00+03:00', seance_length: 1800, technical_break_duration: 1800,
    services: [{ id: -1 }],
  }]);
  const context = await equipment.loadEquipmentContext(await salon(), date, [-1]);
  const pools = equipment.resourcePools(context, [-1]);
  expect(equipment.available(context, pools, 570, 30)).toBe(false);
  expect(equipment.available(context, pools, 600, 30)).toBe(true);
});

test('one continuous procedure cannot alternate between two busy instances', async () => {
  source.records.mockResolvedValue([
    { id: -10, datetime: date + 'T09:00:00+03:00', seance_length: 1800, resource_instance_ids: [71] },
    { id: -11, datetime: date + 'T09:30:00+03:00', seance_length: 1800, resource_instance_ids: [72] },
  ]);
  const context = await equipment.loadEquipmentContext(await salon(), date, [-1]);
  const pools = equipment.resourcePools(context, [-1]);
  expect(equipment.available(context, pools, 540, 60)).toBe(false);
  expect(equipment.available(context, pools, 540, 30)).toBe(true);
});

test('a failed source read is surfaced and the next invocation retries', async () => {
  source.records.mockRejectedValueOnce(new Error('synthetic read failure'));
  await expect(equipment.loadEquipmentContext(await salon(), date, [-1])).rejects.toThrow('synthetic read failure');
  await expect(equipment.loadEquipmentContext(await salon(), date, [-1])).resolves.toMatchObject({ busy: new Map() });
  expect(source.records).toHaveBeenCalledTimes(2);
});
