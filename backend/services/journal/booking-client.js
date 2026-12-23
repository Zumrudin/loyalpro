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
async function matches(salonId, phone, selectedId = null) {
  const [digits,...aliases] = phoneForms(phone);
  return db.any(`SELECT id, name, phone, email, yclients_client_id, local_profile FROM clients
    WHERE salon_id=$1 AND (${exactPhone('phone')} OR ${exactPhone("local_profile#>>'{phone,source}'")}
      OR (id=$4 AND coalesce(phone,'')=''))
    ORDER BY id`, [salonId, digits, aliases, selectedId]);
}

async function lookup(salonId, phone) {
  const rows = await matches(salonId, phone);
  return { clients: rows.map(({id,name,phone,email,yclients_client_id}) => ({id,name,phone,email,yclients_client_id})) };
}

async function verify(salonId, draft, allowQueuedMatch = false) {
  const rows = await matches(salonId, draft.clientPhone, draft.selectedClientId);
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

// A booking may be dispatched separately. Local profile edits are never a
// request to update the upstream client as a side effect of creating a visit.
async function forDispatch(salon, draft, allowQueuedMatch = false) {
  const client = await verify(salon.id, draft, allowQueuedMatch);
  const local = client?.local_profile;
  if (local && client.yclients_client_id) {
    const live = await require('../yclients').ycGet(salon, `/client/${salon.yclients_company_id}/${client.yclients_client_id}`);
    if (String(live?.id) !== String(client.yclients_client_id) || !live?.name) m.fail('Не удалось подтвердить карточку в YClients.',409);
    if (!live.phone) m.fail('В карточке YClients отсутствует телефон.',409);
    return {id:live.id, name:live.name, phone:live.phone};
  }
  if (local?.phone && !local.phone.source) m.fail('Нет исходного телефона для отправки записи.',409);
  return { name: local?.name?.source ?? draft.clientName, phone: local?.phone?.source ?? draft.clientPhone };
}

module.exports = {lookup, verify, forDispatch};
