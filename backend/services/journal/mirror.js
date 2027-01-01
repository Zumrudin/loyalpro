'use strict';
// Compatibility for old maintenance commands. No remote reads or writes.
async function disabled() {
  throw Object.assign(new Error('Импорт записей отключён.'), { code: 'local_journal' });
}
const shiftDate = (date, days) => new Date(Date.parse(date + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
module.exports = { shiftDate, syncWindow: disabled, storeLive: disabled, markDeleted: disabled };
