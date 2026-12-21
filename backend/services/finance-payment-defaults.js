'use strict';

const { db, withTransaction } = require('../db');
const { FinanceInputError, accountId } = require('./finance-manual');
const cashboxes = require('./finance-cashboxes');

const METHODS = { visit: ['cash','card','other'], sale: ['cash','card'] };
const fail = message => { throw new FinanceInputError(message); };

async function get(salonId, q) {
  const sql = 'SELECT settings FROM finance_payment_defaults WHERE salon_id=$1';
  const row = q ? (await q(sql,[salonId])).rows?.[0] : await db.oneOrNone(sql,[salonId]);
  return row?.settings || {};
}
async function getVisit(salonId,q) {
  const sql = `SELECT (SELECT settings FROM finance_payment_defaults WHERE salon_id=$1) AS settings,
    ARRAY(SELECT account_id FROM finance_cashboxes WHERE salon_id=$1 AND account_id>0 AND NOT is_active) AS archived`;
  const row = q ? (await q(sql,[salonId])).rows?.[0] : await db.oneOrNone(sql,[salonId]);
  return { ...row?.settings, archived: (row?.archived || []).map(Number) };
}
function methodFor(account) {
  if (account.type_slug === 'cash' || account.is_cash === true) return 'cash';
  if (['cashless','bank','card'].includes(account.type_slug) || (!account.type_slug && account.is_cash === false)) return 'card';
  return 'other';
}
function visitRules(accounts, settings) {
  return (accounts || []).map(account => {
    const rule = settings?.visit?.[methodFor(account)];
    return { ...account, financeDisabled: rule?.enabled === false || settings?.archived?.includes(Number(account.id)) === true, financeDefault: Number(rule?.accountId) === Number(account.id) };
  });
}
async function set(salonId, body) {
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q,salonId);
    const available = await cashboxes.available(salonId,q);
    const reference = (await q('SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind=$2', [salonId,'accounts'])).rows[0]?.payload;
    const visit = new Map((Array.isArray(reference) ? reference : []).filter(a => a && !a.is_acquiring && !a.is_deleted)
      .map(a => [Number(a.id),methodFor(a)]));
    const settings = {};
    for (const [type,methods] of Object.entries(METHODS)) {
      settings[type] = {};
      for (const method of methods) {
        const rule = body?.[type]?.[method];
        if (!rule || typeof rule.enabled !== 'boolean') fail('Проверьте параметры способов оплаты.');
        const id = rule.accountId == null || rule.accountId === '' ? null : accountId(rule.accountId);
        if (id !== null && (!available.some(a => a.id === id && (type === 'visit' || a.method === method)) ||
            (type === 'visit' && visit.get(id) !== method))) fail('Указанная касса недоступна для этого способа оплаты.');
        settings[type][method] = { enabled: rule.enabled, accountId: id };
      }
    }
    await q(`INSERT INTO finance_payment_defaults(salon_id,settings) VALUES($1,$2)
      ON CONFLICT(salon_id) DO UPDATE SET settings=EXCLUDED.settings`,[salonId,settings]);
    return settings;
  });
}
async function saleAccount(salonId, method, q) {
  const rule = (await get(salonId,q)).sale?.[method];
  if (rule?.enabled === false) throw new FinanceInputError('Этот способ оплаты продаж отключён.',409,'payment_method_disabled');
  if (rule?.accountId == null) return null;
  const account = (await cashboxes.available(salonId,q)).find(a => a.id === rule.accountId && a.method === method);
  if (!account) throw new FinanceInputError('Касса по умолчанию недоступна. Обновите настройки оплаты.',409,'payment_account_unavailable');
  return account;
}
module.exports = { METHODS, get, getVisit, set, visitRules, methodFor, saleAccount };
