'use strict';

const { db } = require('../../db');
const m = require('./model');

function phoneForms(phone) {
  if (typeof phone !== 'string' || !/^\+?[1-9]\d{5,14}$/.test(phone)) m.fail('Некорректный телефон.');
  const digits = phone.replace(/^\+/, '');
  return /^7\d{10}$/.test(digits) ? [digits, '8' + digits.slice(1), digits.slice(1)] : [digits];
}

// Keep an explicitly international number distinct from a Russian national
// alias of the same length. Never compare only the last digits.
function exactPhone(column) {
  return `(regexp_replace(${column},'[^0-9]','','g')=$2 OR
    (ltrim(${column}) NOT LIKE '+%' AND regexp_replace(${column},'[^0-9]','','g')=ANY($3::text[])))`;
}
async function matches(salonId, phone, selectedId = null, query) {
  const [digits,...aliases] = phoneForms(phone);
  const read = query ? async (...args) => (await query(...args)).rows : db.any.bind(db);
  return read(`SELECT id, name, phone, email, yclients_client_id, local_profile FROM clients
    WHERE salon_id=$1 AND (${exactPhone('phone')} OR ${exactPhone("local_profile#>>'{phone,source}'")}
      OR (id=$4 AND coalesce(phone,'')=''))
    ORDER BY id`, [salonId, digits, aliases, selectedId]);
}

async function lookup(salonId, phone) {
  const rows = await matches(salonId, phone);
  return { clients: rows.map(({id,name,phone,email,yclients_client_id}) => ({id,name,phone,email,yclients_client_id})) };
}

async function verify(salonId, draft, allowQueuedMatch = false, query) {
  const rows = await matches(salonId, draft.clientPhone, draft.selectedClientId, query);
  if (!rows.length && draft.selectedClientId == null) return null;
  const client = allowQueuedMatch && draft.selectedClientId == null && rows.length === 1
    ? rows[0] : rows.find(row => Number(row.id) === draft.selectedClientId);
  if (!client || client.name !== draft.clientName || (client.phone &&
      !phoneForms(draft.clientPhone).includes(client.phone.replace(/\D/g,'')))) {
    m.fail('Выберите карточку клиента с этим номером телефона.', 409, 'select_existing_client');
  }
  if (!client.phone && rows.some(row => row.id !== client.id)) m.fail('Выберите клиента с указанным телефоном.',409,'select_existing_client');
  return client;
}

async function forDispatch(salon, draft, allowQueuedMatch = false) {
  const client = await verify(salon.id, draft, allowQueuedMatch);
  return { name: draft.clientName, phone: draft.clientPhone, ...(client ? { localId: Number(client.id) } : {}) };
}

module.exports = {lookup, matches, verify, forDispatch};
