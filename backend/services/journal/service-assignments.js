'use strict';
const catalog = require('../service-catalog');
const m = require('./model');

// External IDs identify persisted visit lines, but eligibility always comes
// from the same local settings catalog exposed to the journal picker.
async function requireAssigned(salonId, serviceIds, staffId, { includeLocal = false } = {}) {
  if (!serviceIds.length) return [];
  const { services } = includeLocal ? await catalog.forJournal(salonId, { includeLocal }) : await catalog.forJournal(salonId);
  return serviceIds.map(id => {
    const service = services.find(s => Number(s.recordServiceId ?? s.yclientsId) === Number(id));
    if (!service || !service.staffIds?.some(staff => Number(staff) === Number(staffId))) {
      m.fail('Услуга не назначена выбранному специалисту в настройках услуг.', 409, 'service_assignment');
    }
    return service;
  });
}
module.exports = { requireAssigned };
