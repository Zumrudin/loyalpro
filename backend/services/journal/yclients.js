'use strict';
// Journal integration boundary: no raw upstream errors / payloads in logs or responses.
const axios = require('axios');
const config = require('../../config');
const { ycGet, ycHeaders } = require('../yclients');
const { fail } = require('./model');
async function list(salon, path, params = {}) {
  const value = await ycGet(salon, path, params);
  if (!Array.isArray(value)) fail('YClients вернул неполные данные.', 502);
  return value;
}
async function records(salon, dateFrom, dateTo = dateFrom) {
  const out = [], seen = new Set();
  for (let page = 1; page <= 50; page++) {
    const batch = await list(salon, `/records/${salon.yclients_company_id}`, {
      start_date: dateFrom, end_date: dateTo, page, count: 200,
    });
    for (const r of batch) {
      if (!r?.id || (r.company_id && Number(r.company_id) !== Number(salon.yclients_company_id)) || seen.has(r.id)) fail('Не удалось загрузить все записи. Обновите журнал.', 502);
      seen.add(r.id); out.push(r);
    }
    if (batch.length < 200) return out;
  }
  fail('Слишком много записей для одного дня.', 502);
}
async function getRecord(salon, id, options = {}) {
  const path = `/record/${salon.yclients_company_id}/${id}`;
  // Payment replacement needs a complete stock snapshot. Ordinary booking
  // reads retain their existing shape, including the service payload for moves.
  const r = await (options.includeConsumables === true
    ? ycGet(salon, path, { include_consumables: 1 }) : ycGet(salon, path));
  if (!r || Number(r.id) !== id || (r.company_id && Number(r.company_id) !== Number(salon.yclients_company_id))) fail('Запись не найдена.', 404);
  return r;
}
async function localVisitOnly() {
  fail('Записи и оплаты сохраняются только в LoyalPro.', 410, 'local_sessions_only');
}
async function getSale(salon, documentId) {
  const data = await ycGet(salon, `/company/${salon.yclients_company_id}/sale/${documentId}`);
  if (!data?.state || !Array.isArray(data.state.items) || !Array.isArray(data.state.payment_transactions) || !Array.isArray(data.state.loyalty_transactions) || !Array.isArray(data.payment_methods)) fail('Не удалось проверить состояние оплаты визита.',502);
  return data;
}
// Current staff-schedule contract (official OpenAPI, operation
// api.location.staff.schedule.read/set). The array query keys are explicit:
// ycGet uses URLSearchParams, not axios's array serializer.
async function getStaffSchedule(salon, staffId, date) {
  const value = await ycGet(salon, `/company/${salon.yclients_company_id}/staff/schedule`, {
    start_date: date, end_date: date, 'staff_ids[]': staffId, 'include[]': 'busy_intervals',
  });
  if (!Array.isArray(value)) fail('YClients вернул неполные данные графика.', 502);
  return value.filter(d => Number(d.staff_id) === Number(staffId) && String(d.date).slice(0, 10) === date);
}
async function setStaffSchedule(salon, schedule) {
  const authSalon = config.YCLIENTS_INTEGRATION_USER_TOKEN
    ? { ...salon, yclients_user_token: config.YCLIENTS_INTEGRATION_USER_TOKEN } : salon;
  const item = { staff_id: schedule.staffId, dates: [schedule.date] };
  const body = schedule.slots.length
    ? { schedules_to_set: [{ ...item, slots: schedule.slots }] }
    : { schedules_to_delete: [item] };
  const response = await axios({ method: 'put',
    url: `${config.YC}/company/${salon.yclients_company_id}/staff/schedule`,
    headers: ycHeaders(authSalon), timeout: 30000, data: body,
  });
  if (!response.data?.success || !Array.isArray(response.data.data)) throw new Error('schedule_write_unconfirmed');
  return response.data.data;
}
module.exports = {
  list, records, getRecord, getSale, getStaffSchedule, setStaffSchedule,
  write: localVisitOnly, remove: localVisitOnly, pay: localVisitOnly,
  removePayment: localVisitOnly, markArrived: localVisitOnly,
};
