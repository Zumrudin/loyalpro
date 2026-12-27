'use strict';

const store = require('./store');
const probes = require('./probe');
const delivery = require('./delivery');

// Limit simultaneous tenant batches. Probe failure in one salon must not prevent
// the remaining salons from recording their heartbeat or consuming their queue.
async function across(salons, work) {
  let cursor = 0, failed = false, completed = 0;
  const run = async () => {
    while (cursor < salons.length) {
      const { salon_id: id } = salons[cursor++];
      try { if (await work(id)) completed++; }
      catch { failed = true; }
    }
  };
  await Promise.all([run(),run()]);
  return { failed,completed };
}
async function tick() {
  if (!store.limits().enabled) return {completed:false,checkedSalons:0};
  const checks = await across(await probes.scheduledSalons(),id => probes.check(id));
  const sends = delivery.canDeliver() && await across(await delivery.deliverySalons(),async id => {
    for (let n = 0; n < 6; n++) {
      if (!await delivery.processOne(id)) break;
    }
    return true;
  });
  if (checks.failed || sends?.failed) throw new Error('messenger_health_cycle_incomplete');
  return {completed:true,checkedSalons:checks.completed};
}
module.exports = { snapshot:store.snapshot, save:store.save, pause:store.pause, getHeartbeat:store.getHeartbeat,
  check:salonId => probes.check(salonId,true), test:delivery.test, tick, HealthError:store.HealthError };
