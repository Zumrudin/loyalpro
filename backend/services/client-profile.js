'use strict';

const { withTransaction } = require('../db');
const { getAppointmentAccess } = require('./appointment-access');
const { fail } = require('./journal/model');
const { parsePhoneNumberFromString } = require('../../frontend/vendor/libphonenumber-1.13.19.js');

async function permissions(user) {
  const access = await getAppointmentAccess(user);
  return {
    viewPrescription: access.viewPrescription,
    addHistoryComment: access.addHistoryComment,
    deleteOwnHistoryComment: access.deleteOwnHistoryComment,
    name: ['owner','admin','admin_cashier'].includes(user.role) && access.editClientName,
    phone: ['owner','admin'].includes(user.role) && access.viewPhone && access.editClientPhone,
  };
}

async function update(user, id, fields) {
  const allowed = await permissions(user);
  const keys = Object.keys(fields || {});
  if (!keys.length || keys.some(k => !['name','phone'].includes(k))) fail('Укажите ФИО или телефон.');
  if (keys.some(k => !allowed[k])) fail('Нет права изменять это поле.', 403);
  const changes = {};
  for (const key of keys) {
    const field = fields[key];
    if (typeof field?.value !== 'string' || typeof field.previous !== 'string') fail('Проверьте данные клиента.');
    const value = field.value.trim();
    if (key === 'name') {
      if (!value || value.length > 120 || /[\u0000-\u001f]/u.test(value)) fail('Проверьте ФИО клиента.');
      changes.name = value;
    } else {
      const parsed = parsePhoneNumberFromString(value, { defaultCountry: 'RU', extract: false });
      if (!parsed?.isValid() || parsed.ext) fail('Проверьте телефон и код страны.');
      changes.phone = parsed.number.slice(1);
    }
  }
  return withTransaction(async conn => {
    if (changes.phone) await conn.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [user.salonId, changes.phone]);
    const params = [user.salonId, id];
    const { rows: [client] } = await conn.query('SELECT name, phone, local_profile FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE', params);
    if (!client) fail('Клиент не найден.', 404);
    if (keys.some(k => fields[k].previous !== (client[k] || ''))) fail('Карточка изменилась. Откройте её заново.', 409);
    if (changes.phone) {
      const collision = await conn.query(`SELECT 1 FROM clients WHERE salon_id=$1 AND id<>$2
        AND (regexp_replace(phone,'[^0-9]','','g') = ANY($3::text[]) OR
          regexp_replace(local_profile#>>'{phone,source}','[^0-9]','','g') = ANY($3::text[])) LIMIT 1`,
        [...params, /^7\d{10}$/.test(changes.phone) ? [changes.phone,'8'+changes.phone.slice(1),changes.phone.slice(1)] : [changes.phone]]);
      if (collision.rowCount) fail('Этот телефон уже указан у другого клиента.', 409);
    }
    const patch = {};
    for (const key of keys) {
      patch[key] = {value:changes[key], source:client.local_profile?.[key] ? client.local_profile[key].source : client[key]};
    }
    await conn.query(`UPDATE clients SET local_profile=COALESCE(local_profile,'{}'::jsonb) || $3::jsonb,
      updated_at=NOW() WHERE salon_id=$1 AND id=$2`, [...params, JSON.stringify(patch)]);
    return changes;
  });
}
module.exports = {permissions, update};
