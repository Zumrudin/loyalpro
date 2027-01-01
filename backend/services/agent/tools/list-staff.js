'use strict';

const { db } = require('../../../db');
const { readError } = require('../journal-schedule');

const schema = {
  name: 'list_staff',
  description: 'Список активных мастеров/специалистов салона (имя, специализация, ' +
    'ID в журнале). Использовать, когда клиент спрашивает «кто делает / к кому записаться».',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};

async function run(salonId, _input) {
  try {
    const rows = await db.any(
      `SELECT yclients_staff_id, name, specialization
         FROM staff_members
        WHERE salon_id = $1 AND is_active = true AND show_in_app = true AND yclients_staff_id > 0
        ORDER BY display_order ASC, name ASC`,
      [salonId]);
    return { staff: rows.map(r => ({ yc_id: r.yclients_staff_id, name: r.name, specialization: r.specialization })) };
  } catch (_) {
    return readError();
  }
}

module.exports = { schema, run };
