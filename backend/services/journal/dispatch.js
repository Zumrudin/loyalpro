'use strict';
const m = require('./model');

async function disabled() {
  m.fail('Журнал работает в LoyalPro. Отправка отключена.', 410, 'journal_sync_disabled');
}
module.exports = { summary: disabled, preview: disabled, release: disabled, progress: disabled };
