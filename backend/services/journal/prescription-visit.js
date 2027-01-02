'use strict';

const { applyOverlay } = require('./overlay');

function createId(value) {
  if (value == null) return null;
  if (!['number', 'string'].includes(typeof value) || !/^-[1-9]\d*$/.test(String(value))) return undefined;
  const id = -Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

function fail(status, message) {
  throw Object.assign(new Error(message), { prescriptionStatus: status });
}
const missing = () => fail(404, 'Запись не найдена.');
const conflict = () => fail(409, 'Проверьте клиента записи и откройте лист назначения заново.');

async function localVisit(read, salonId, id, expectedClient, allowMapped = false, scope) {
  const params = [salonId, id];
  const row = await read.oneOrNone(
    `SELECT id, status, overlay, yclients_record_id FROM journal_outbox
      WHERE salon_id=$1 AND id=$2 AND overlay->>'kind'='create'
        AND (status<>'cancelled' OR yclients_record_id IS NOT NULL)`, params);
  if (!row) missing();
  if (row.yclients_record_id != null && allowMapped) return { mapped: row.yclients_record_id };
  if (row.yclients_record_id != null || row.overlay?.localVisit !== true) conflict();
  const children = await read.any(
    `SELECT id, status, overlay, create_outbox_id FROM journal_outbox
      WHERE salon_id=$1 AND create_outbox_id=$2 AND status IN ('queued','running','failed') ORDER BY id`, params);
  const [record] = applyOverlay([], [row, ...children]);
  if (!record || record.deleted) missing();
  if (scope?.limited) scope.check(require('./model').normalizeRecord(record));
  const clientId = Number(record.client?.localId);
  if (!Number.isSafeInteger(clientId) || clientId <= 0 || (expectedClient !== undefined && expectedClient !== clientId)) conflict();
  const client = await read.oneOrNone('SELECT id,name FROM clients WHERE salon_id=$1 AND id=$2', [salonId, clientId]);
  if (!client) missing();
  return { journal_record_id: -id, client_id: clientId, client_name: client.name };
}

// The journal identifies imported visits by their historical key, prescriptions by records.id.
async function historical(read, salonId, id, {expectedClient, mapped = false, scope}) {
  const byRecord = expectedClient !== undefined;
  const row = await read.oneOrNone(
    `SELECT r.id AS record_id, r.yclients_record_id, c.id AS client_id, c.name AS client_name,
            c.yclients_client_id AS client_yclients_id,
            CASE WHEN r.raw_payload IS NULL THEN r.yclients_client_id::text
                 ELSE r.raw_payload#>>'{client,id}' END AS record_yclients_client_id,
            COALESCE(r.raw_payload->>'staff_id',r.raw_payload#>>'{staff,id}') AS staff_id,
            COALESCE(r.raw_payload->>'datetime',r.raw_payload->>'date') AS datetime,
            r.raw_payload->>'last_change_date' AS last_change_date
       FROM records r LEFT JOIN clients c ON c.id=r.client_id AND c.salon_id=r.salon_id
      WHERE r.salon_id=$1 AND ${byRecord ? 'r.id' : 'r.yclients_record_id'}=$2
        AND r.status IS DISTINCT FROM 'deleted'`, [salonId, id]);
  if (!row && mapped) conflict();
  if (!row) missing();
  const key = row.yclients_record_id ?? id;
  const base = {id:key, staff_id:row.staff_id, datetime:row.datetime, client:{id:row.record_yclients_client_id}, last_change_date:row.last_change_date};
  const changes = await read.any(
    `SELECT id, status, yclients_record_id, overlay, created_at, updated_at FROM journal_outbox
      WHERE salon_id=$1 AND yclients_record_id=$2 AND overlay->>'kind'='patch'
        AND overlay->'patch' ?| ARRAY['client','deleted','staff_id','datetime']
        AND (status IN ('queued','running','failed') OR (status='done' AND updated_at>NOW()-interval '5 minutes')) ORDER BY id`,
    [salonId, key]);
  const [current] = applyOverlay([base], changes);
  if (current.deleted) missing();
  if (scope?.limited) scope.check(require('./model').normalizeRecord(current));
  let client = {id:row.client_id, name:row.client_name};
  if (current.client !== base.client && current.client?.localId) {
    client = await read.oneOrNone('SELECT id,name FROM clients WHERE salon_id=$1 AND id=$2',
      [salonId,current.client.localId]);
  } else {
    if (!client.id || (row.client_yclients_id != null && !Number(base.client.id))) missing();
    if ((current.client !== base.client && !current.client?.id)
        || String(current.client?.id) !== String(row.client_yclients_id)
        || String(base.client.id) !== String(row.client_yclients_id)) conflict();
  }
  if (!client || (byRecord && client.id !== expectedClient)) missing();
  return {record_id:row.record_id, client_id:client.id, client_name:client.name};
}

async function checkWrite(tx, salonId, {recordId, createId, scope}, clientId) {
  const { lockSalon } = require('./sessions');
  try { await lockSalon(tx, salonId); }
  catch (err) {
    if (err.code === 'busy') fail(409, 'Запись изменяется. Повторите сохранение.');
    throw err;
  }
  const read = {
    oneOrNone: async (...args) => (await tx.query(...args)).rows[0],
    any: async (...args) => (await tx.query(...args)).rows,
  };
  if (createId) await localVisit(read, salonId, Number(createId), clientId, false, scope);
  else await historical(read, salonId, recordId, {expectedClient:clientId, scope});
}

module.exports = { createId, localVisit, historical, checkWrite };
