'use strict';

const { normalizePhoneKey } = require('../../agent-gate');

const schema = {
  name: 'get_bonus_balance',
  description: 'Текущий баланс бонусной карты пациента (карта лояльности в LoyalPro). ' +
    'Телефон берётся из системы автоматически — данные ТОЛЬКО самого собеседника, ' +
    'аргументы не нужны. Возвращает карты: программа, номер, баланс в бонусах. ' +
    'Зови, когда пациент спрашивает свой баланс/бонусы. Данные живые — не отвечай по памяти.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

async function run(salonId, _input, ctx = {}) {
  // Телефон — только подтверждённый каналом номер собеседника (ctx.clientPhone).
  // Аргументов у инструмента нет намеренно: «пробить» чужой номер невозможно.
  const phone = normalizePhoneKey(String((ctx && ctx.clientPhone) || ''));
  if (!phone || phone.length < 10) {
    return { found: false, reason: 'no_phone',
      note: 'Номер пациента системе неизвестен — баланс сообщить нельзя.' };
  }
  const loyalty = require('../../local-loyalty');
  try {
    const row = await loyalty.lookup(salonId, phone);
    if (!row) return {found:false, reason:'client_not_found'};
    if (!loyalty.hasCard(row)) return {found:false, reason:'no_card'};
    return {found:true, cards:[{program:'LoyalPro', number:row.yclients_card_number || null, balance:row.bonus_balance}]};
  } catch {
    return {found:false, reason:'unavailable', note:'Баланс требует проверки администратором.'};
  }
}

module.exports = { schema, run };
