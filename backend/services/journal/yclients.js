'use strict';
// Journal integration boundary: no raw upstream errors / payloads in logs or responses.
const { ycGet } = require('../yclients');
const { fail } = require('./model');
async function localVisitOnly() {
  fail('Записи и оплаты сохраняются только в LoyalPro.', 410, 'local_sessions_only');
}
async function getSale(salon, documentId) {
  const data = await ycGet(salon, `/company/${salon.yclients_company_id}/sale/${documentId}`);
  if (!data?.state || !Array.isArray(data.state.items) || !Array.isArray(data.state.payment_transactions) || !Array.isArray(data.state.loyalty_transactions) || !Array.isArray(data.payment_methods)) fail('Не удалось проверить состояние оплаты визита.',502);
  return data;
}
async function localScheduleOnly() {
  fail('График и справочники ведутся в LoyalPro.', 410, 'journal_sync_disabled');
}
module.exports = {
  list: localScheduleOnly, getSale, records: localVisitOnly, getRecord: localVisitOnly,
  getStaffSchedule: localScheduleOnly, setStaffSchedule: localScheduleOnly,
  write: localVisitOnly, remove: localVisitOnly, pay: localVisitOnly,
  removePayment: localVisitOnly, markArrived: localVisitOnly,
};
