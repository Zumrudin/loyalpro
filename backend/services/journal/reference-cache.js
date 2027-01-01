'use strict';
// Persistent salon directories and staff schedules.
const { db } = require('../../db');
const logger = require('../../logger').createLogger('JournalReference');

// Appointment labels are a local salon directory. Never overwrite them on warm-up or cron.
const KINDS = ['staff', 'services', 'resources', 'accounts', 'history_users'];
const UPSERT_REF = `INSERT INTO journal_reference_cache(salon_id,kind,payload,fetched_at) VALUES($1,$2,$3,NOW())
  ON CONFLICT (salon_id,kind) DO UPDATE SET payload=EXCLUDED.payload, fetched_at=NOW()`;
const UPSERT_DAY = `INSERT INTO journal_staff_schedule(salon_id,staff_id,date,is_working,slots,fetched_at) VALUES($1,$2,$3,$4,$5,NOW())
  ON CONFLICT (salon_id,staff_id,date) DO UPDATE SET is_working=EXCLUDED.is_working, slots=EXCLUDED.slots, fetched_at=NOW()`;

async function getReference(salonId, kind) {
  const row = await db.oneOrNone('SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind=$2', [salonId, kind]);
  if (kind === 'services') {
    // The local catalog owns duration, assignments and prices. Preserve the
    // stored equipment mapping and historical rows for pre-existing visits.
    const data = await require('../service-catalog').list(salonId);
    const byId = new Map((row?.payload || []).map(service => [Number(service.id), service]));
    for (const service of data.services) {
      if (service.yclients_id != null && !service.linked) continue;
      const id = Number(service.yclients_id) || -Number(service.id);
      byId.set(id, { ...byId.get(id), id, title: service.title, staff: service.staff,
        duration: service.duration * 60, price_min: service.price_min, archive: !service.active });
    }
    return [...byId.values()];
  }
  return row ? row.payload : null;
}

async function getSchedule(salonId, staffId, date) {
  const row = await db.oneOrNone(
    `SELECT to_char(date,'YYYY-MM-DD') AS date, is_working, slots FROM journal_staff_schedule
     WHERE salon_id=$1 AND staff_id=$2 AND date=$3`, [salonId, staffId, date]);
  if (!row) return null;
  return [{ date: row.date, is_working: row.is_working ? 1 : 0, slots: row.slots }];
}

async function getSchedules(salonId, staffIds, from, to) {
  if (!staffIds.length) return [];
  return db.any(
    `SELECT staff_id, to_char(date,'YYYY-MM-DD') AS date, is_working, slots
       FROM journal_staff_schedule
      WHERE salon_id=$1 AND staff_id=ANY($2::bigint[]) AND date BETWEEN $3 AND $4`,
    [salonId, staffIds, from, to]);
}

async function storeSchedule(salonId, schedule) {
  await db.query(UPSERT_DAY, [salonId, schedule.staffId, schedule.date, schedule.slots.length > 0, JSON.stringify(schedule.slots)]);
}

async function getBonusPercent(salonId) {
  return (await getReference(salonId, 'bonus_rule'))?.percent ?? null;
}

async function learnBonusPercent(salonId, sale) {
  try {
    const m = (sale?.payment_methods || []).find(x => x.slug === 'loyalty_card');
    const applicable = Number(m?.applicable_amount);
    if (!(applicable > 0) || !(Number(m?.loyalty_card?.balance) > applicable)) return;
    const total = (sale?.state?.items || []).reduce((a, i) => a + (Number(i.cost_to_pay_total) || 0), 0);
    if (!(total > 0)) return;
    const percent = Math.round(applicable * 100 / total);
    if (percent < 1 || percent > 100) return;
    await db.query(UPSERT_REF, [salonId, 'bonus_rule', JSON.stringify({ percent })]);
  } catch (e) {
    logger.warn(`salon ${salonId} bonus rule learning failed: ${e?.code || 'error'}`);
  }
}

module.exports = { KINDS, getReference, getSchedule, getSchedules, storeSchedule, getBonusPercent, learnBonusPercent };
