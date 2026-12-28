'use strict';

const { db } = require('../../../db');
const { normalizePhoneKey } = require('../../agent-gate');
const passes = require('../../abonements/journal');
const { todayMsk } = require('../../../utils/period');

const MAX_ABONEMENTS = 10;

const schema = {
  name: 'get_client_abonements',
  description: 'Активные абонементы пациента из LoyalPro: название, остаток посещений, ' +
    'срок действия, статус (заморожен/не активирован). Телефон берётся из системы ' +
    'автоматически — данные ТОЛЬКО самого собеседника, аргументы не нужны. Зови, когда ' +
    'пациент спрашивает про свой абонемент или сколько посещений осталось. ' +
    'Данные живые — не отвечай по памяти.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

async function run(salonId, _input, ctx = {}) {
  // Телефон — только подтверждённый каналом номер собеседника (см. get-bonus-balance).
  const phone = normalizePhoneKey(String((ctx && ctx.clientPhone) || ''));
  if (!phone || phone.length < 10) {
    return { abonements: [], reason: 'no_phone',
      note: 'Номер пациента системе неизвестен — абонементы посмотреть нельзя.' };
  }
  try {
    const aliases = /^7\d{10}$/.test(phone) ? ['8' + phone.slice(1), phone.slice(1)] : [];
    const clients = await db.any(`SELECT id FROM clients WHERE salon_id=$1 AND
      (regexp_replace(phone,'[^0-9]','','g')=$2 OR
       (ltrim(phone) NOT LIKE '+%' AND regexp_replace(phone,'[^0-9]','','g')=ANY($3::text[])))
      LIMIT 2`, [salonId, phone, aliases]);
    if (clients.length !== 1) return { abonements: [], reason: 'client_unresolved' };

    const day = todayMsk(new Date(ctx?.nowMs ?? Date.now()));
    const list = await passes.current(salonId, clients[0].id, day);
    const abonements = list.slice(0, MAX_ABONEMENTS).map(a => ({
      title: a.title, status: a.status, is_frozen: a.frozen, expires: a.expires ?? null,
      visits_left: a.balance, services: a.services.map(s => s.service),
    }));
    return abonements.length ? { abonements } : { abonements, note: 'Активных абонементов не найдено.' };
  } catch {
    return { abonements: [], error: 'Не удалось получить абонементы.' };
  }
}

module.exports = { schema, run };
