'use strict';

const model = require('../journal/model');
const shifts = require('./journal-schedule');

async function loadEquipmentContext(salon, date, serviceIds, record) {
  salon.services ||= salon.source.services();
  const services = await salon.services;
  const byService = new Map(services.map(service => [String(service.id), service]));
  const requiredByService = new Map(serviceIds.map(id => {
    const service = byService.get(String(id));
    if (!service) throw new Error('В журнале отсутствует услуга.');
    return [String(id), (service.resources || []).map(String)];
  }));
  const assignedIds = record ? model.recordResourceIds(record) : [];
  if (![...requiredByService.values()].some(ids => ids.length) && !assignedIds.length) {
    return { requiredByService, byGroup: new Map(), busy: new Map(), resources: [], assignedIds };
  }
  salon.resources ||= salon.source.resources();
  const [resources, rawRecords] = await Promise.all([salon.resources, shifts.dayRecords(salon, date)]);
  const records = model.withResourceGroups(rawRecords, services);
  const windows = model.occupiedWindows(date, records, record?.id);
  const { byGroup, busyByInstance } = model.resourceOccupancy(windows, resources);
  return { requiredByService, byGroup, busy: new Map([...busyByInstance].map(([id, windows]) => [String(id), windows])), resources, assignedIds };
}

// Each required resource group needs an available instance for the full visit.
function resourcePools(ctx, serviceIds) {
  const required = new Set(serviceIds.flatMap(id => ctx.requiredByService.get(String(id)) || []));
  const pools = [...required].map(group => {
    const instances = ctx.byGroup.get(group);
    if (!instances?.length) throw new Error('В журнале отсутствует экземпляр оборудования.');
    return instances.map(String);
  });
  const known = new Set([...ctx.byGroup.values()].flat());
  for (const id of ctx.assignedIds) {
    if (!known.has(id)) throw new Error('В журнале отсутствует назначенное оборудование.');
    pools.push([String(id)]);
  }
  return pools;
}

function available(ctx, pools, start, duration) {
  return pools.every(pool => pool.some(id =>
    !(ctx.busy.get(id) || []).some(w => start < w.end && start + duration > w.start)));
}

module.exports = { loadEquipmentContext, resourcePools, available };
