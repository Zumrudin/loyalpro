'use strict';

// Physical counts, not a reconstruction of the effective calendar. An edit
// can move a base visit across midnight without changing its original row.
async function inventory(query, salonId) {
  const { rows } = await query(`WITH boundary AS (
    SELECT (now() AT TIME ZONE 'Europe/Moscow')::date AS today
  ) SELECT
    (SELECT count(*) FROM records WHERE salon_id=$1 AND visit_date < today) AS past_base,
    (SELECT count(*) FROM records WHERE salon_id=$1 AND visit_date >= today) AS today_future_base,
    (SELECT count(*) FROM clients WHERE salon_id=$1) AS clients,
    (SELECT count(*) FROM staff_members WHERE salon_id=$1 AND is_active) AS staff,
    (SELECT count(*) FROM service_catalog WHERE salon_id=$1 AND active) AS services,
    (SELECT count(*) FROM service_staff_assignments WHERE salon_id=$1) AS assignments,
    (SELECT jsonb_array_length(payload) FROM journal_reference_cache WHERE salon_id=$1 AND kind='resources') AS resource_groups,
    (SELECT count(*) FROM journal_staff_schedule WHERE salon_id=$1) AS base_days,
    (SELECT count(*) FROM journal_outbox WHERE salon_id=$1 AND schedule_key IS NOT NULL) AS schedule_changes,
    (SELECT count(*) FROM journal_outbox WHERE salon_id=$1 AND schedule_key IS NULL AND status IN ('queued','running','failed')) AS visit_changes,
    (SELECT count(*) FROM journal_outbox WHERE salon_id=$1 AND status IN ('running','failed')) AS review,
    (SELECT count(*) FROM paper_folders WHERE salon_id=$1) AS folders,
    (SELECT count(*) FROM paper_folders f WHERE f.salon_id=$1 AND (
      (f.client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clients c WHERE c.salon_id=f.salon_id AND c.id=f.client_id))
      OR (f.outbox_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_outbox o WHERE o.salon_id=f.salon_id AND o.id=f.outbox_id))
    )) AS broken_folder_links,
    (SELECT event_source='loyalpro' FROM notification_settings WHERE salon_id=$1) AS local_notifications
    FROM salons CROSS JOIN boundary WHERE salons.id=$1`, [salonId]);
  if (!rows.length) throw new Error('unknown salon');
  return rows[0];
}

async function main(pool) {
  const args = process.argv.slice(2);
  const id = Number(args[0]?.slice(8));
  if (args.length !== 1 || !/^--salon=[1-9]\d*$/.test(args[0]) || !Number.isSafeInteger(id)) throw new Error('usage');
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN READ ONLY');
    await conn.query("SET LOCAL statement_timeout='15s'");
    console.log(JSON.stringify(await inventory(conn.query.bind(conn), id), null, 2));
  } finally {
    try { await conn.query('ROLLBACK'); } finally { conn.release(); }
  }
}

if (require.main === module) {
  const { pool } = require('../db');
  main(pool).catch(() => {
    console.error('Inventory failed. Usage: node scripts/service-catalog-inventory.js --salon=<id>');
    process.exitCode = 1;
  }).finally(() => pool.end());
}
module.exports = { inventory };
