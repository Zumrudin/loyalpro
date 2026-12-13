'use strict';
require('dotenv').config({ quiet:true });
const { db, pool } = require('../db');
const { importClient } = require('../services/journal/card-comments');
async function run() {
  const salonId = Number(process.argv[2]);
  let cursor = Number(process.argv[3] || 0);
  if (!Number.isSafeInteger(salonId) || salonId<=0 || !Number.isSafeInteger(cursor) || cursor<0) throw new Error();
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [salonId]);
  if (!salon?.yclients_company_id) throw new Error();
  let clients = 0, comments = 0, unavailable = 0;
  while (true) {
    const batch = await db.any('SELECT id,yclients_client_id FROM clients WHERE salon_id=$1 AND id>$2 AND yclients_client_id>0 ORDER BY id LIMIT 50',[salonId,cursor]);
    if (!batch.length) break;
    for (const row of batch) {
      const count = await importClient(salon,row);
      if (count === null) unavailable++;
      else comments += count;
      clients++;
      cursor = row.id;
      await new Promise(resolve => setTimeout(resolve,250));
    }
    console.log(JSON.stringify({ clients,comments,unavailable,cursor }));
  }
  console.log(JSON.stringify({ complete:true, clients,comments,unavailable,cursor }));
}
run().catch(() => { console.error('Import stopped. Resume from the last completed batch.'); process.exitCode=1; }).finally(()=>pool.end());
