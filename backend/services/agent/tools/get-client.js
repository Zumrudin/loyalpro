'use strict';

const { resolveLocalClient, phoneKey } = require('../identity');

const schema = {
  name: 'get_client',
  description: 'Проверить по номеру телефона, есть ли карта клиента в клинике. ' +
    'Имя и данные карты возвращаются ТОЛЬКО для номера самого собеседника ' +
    '(подтверждённого каналом); по любым другим номерам — только факт наличия карты, ' +
    'без личных данных. НЕ использовать, чтобы узнать имя владельца чужого номера.',
  input_schema: {
    type: 'object',
    properties: { phone: { type: 'string', description: 'Телефон клиента.' } },
    required: ['phone'],
    additionalProperties: false,
  },
};

async function run(salonId, input, ctx = {}) {
  const phone = phoneKey(input?.phone);
  if (!phone) return { found: false };
  const row = await resolveLocalClient(salonId, input?.phone);
  if (!row) return { found: false };
  // PII-гейт: имя и телефон из карточки отдаём модели только когда запрошен номер
  // самого собеседника (ctx.clientPhone пришёл из вебхука канала). Иначе собеседник
  // мог бы «пробить» произвольный номер и узнать имя чужого клиента.
  const own = ctx && ctx.clientPhone
    && phoneKey(ctx.clientPhone) === phone;
  if (!own) return { found: true };
  return { found: true, client: { id: row.id, name: row.name, phone: row.phone } };
}

module.exports = { schema, run };
