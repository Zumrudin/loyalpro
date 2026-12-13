'use strict';
const { db } = require('../db');
const { ycGet } = require('./yclients');
const { buildClientFio } = require('../utils/client-name');

const NAME_FIELDS = ['name', 'surname', 'patronymic', 'display_name'];
const hasName = client => NAME_FIELDS.some(k => typeof client?.[k] === 'string' && client[k].trim());

// Webhook snapshots can omit separate name fields, even when the live card
// already has them. Never persist that snapshot over an authoritative card.
async function currentClient(salon, id) {
  if (!/^\d+$/.test(String(id)) || Number(id) <= 0) throw new Error('invalid_client_id');
  const client = await ycGet(salon, `/client/${salon.yclients_company_id}/${id}`);
  if (!client || String(client.id) !== String(id) || !hasName(client)) {
    throw new Error('invalid_client_response');
  }
  return client;
}

async function refreshNameFromRecord(salon, stored, embedded) {
  if (!hasName(embedded) || buildClientFio(embedded) === stored.name) return stored;
  const live = await currentClient(salon, embedded.id);
  const identity = Object.fromEntries(NAME_FIELDS.map(k => [k, typeof live[k] === 'string' ? live[k] : '']));
  // A record is not a full client snapshot: update identity only, preserving
  // visits, spend, contact details and every loyalty balance.
  return await db.one(
    `UPDATE clients SET name=$3,
       yclients_data=COALESCE(yclients_data,'{}'::jsonb) || $4::jsonb, updated_at=NOW()
     WHERE salon_id=$1 AND yclients_client_id=$2 RETURNING *`,
    [salon.id, embedded.id, buildClientFio(live), JSON.stringify(identity)]
  ) || stored;
}

module.exports = { currentClient, refreshNameFromRecord };
