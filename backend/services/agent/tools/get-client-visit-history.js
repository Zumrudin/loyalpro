'use strict';

const identity = require('../identity');
const { isRecordAlive, isEmptyRecord } = require('../record-liveness');
const { moscowParts } = require('../../journal/model');

const schema = {
  name: 'get_client_visit_history',
  description: 'Показать ПРОШЛЫЕ (уже состоявшиеся) визиты текущего пациента — какие ' +
    'услуги он делал раньше. Помогает понять, что человек имеет в виду под бытовым/' +
    'сокращённым словом (напр. «лазер»), и подобрать нужную услугу. Телефон берётся ' +
    'из системы автоматически, аргументы не нужны. Возвращает список визитов: дата/' +
    'время, услуга(и), мастер. Зови ТОЛЬКО при реальной неоднозначности и только для ' +
    'идентифицированного пациента — лишний вызов приближает ход к лимиту инструментов.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

async function run(salonId, _input, ctx = {}) {
  const phone = String((ctx && ctx.clientPhone) || '').trim();
  if (!phone) {
    return { visits: [], reason: 'no_phone',
      note: 'Телефон пациента неизвестен — историю визитов посмотреть нельзя.' };
  }
  try {
    const client = await identity.resolveLocalClient(salonId, phone);
    if (!client) return { visits: [], reason: 'client_not_found' };
    const now = ctx.nowMs ?? Date.now();
    const visits = (await identity.clientRecords(salonId, client))
      .filter(record => isRecordAlive(record) && !isEmptyRecord(record) && Number(record.attendance) === 1)
      .map(record => ({ record, at: moscowParts(record.datetime || record.date) }))
      .filter(({ at }) => at && at.ms < now)
      .sort((a, b) => b.at.ms - a.at.ms)
      .slice(0, 10)
      .map(({ record: r, at }) => ({
        datetime: `${at.date}T${at.time}:00+03:00`,
        services: (r.services || []).map(s => s.title).filter(Boolean),
        staff_name: Number(r.staff_id ?? r.staff?.id) === Number(r.staff?.id) ? r.staff.name || null : null,
      }));
    return { visits };
  } catch (_) {
    return { visits: [], review_required: true,
      error: 'Не удалось прочитать историю визитов в журнале. Передай диалог администратору.' };
  }
}

module.exports = { schema, run };
