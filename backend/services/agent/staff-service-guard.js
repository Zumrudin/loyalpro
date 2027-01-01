'use strict';

const listServices = require('./tools/list-services');

async function checkStaffPerformsService(salonId, serviceId, staffId, services) {
  const catalog = services || (await listServices.run(salonId)).services;
  const service = catalog.find(s => String(s.yc_id) === String(serviceId));
  const staffList = service?.staff || [];
  const performer = staffList.find(person => String(person.yc_id) === String(staffId));
  return {
    ok: !!performer,
    unknown: false,
    performers: staffList.map(person => person.name).filter(Boolean),
    staffList,
    performer,
  };
}

module.exports = { checkStaffPerformsService };
