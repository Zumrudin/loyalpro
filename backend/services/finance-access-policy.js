'use strict';
// Доступ к /api/finance. По умолчанию — полный доступ у owner/admin; дальше
// действует пер-user политика: ограничение по кассам (accounts), граница
// истории (historyDays) и набор разрешённых действий (actions). SQL-хелпер
// sqlScope() выдаёт WHERE-фрагмент только с плейсхолдерами $n — значения
// всегда в params, чтобы фрагмент можно было подставить в buildWhere() из
// finance.js (там салон — $1, алиас таблицы операций — f).

const DEFAULT_ROLES = Object.freeze(['owner', 'admin']);
const EMPLOYEE_ROLES = Object.freeze(['admin_cashier','specialist']);
const GRANTABLE_ROLES = Object.freeze(['admin',...EMPLOYEE_ROLES]);
const ALL_ACTIONS = Object.freeze(['view', 'export', 'branch-opening', 'manual', 'edit', 'edit-sale', 'cancel', 'transfer', 'accounts', 'directory', 'reports', 'receipts', 'refund', 'import', 'kkm']);

class PolicyError extends Error {
  constructor(message) { super(message); this.name = 'PolicyError'; }
}
class AccessDeniedError extends Error {
  constructor(action) { super(`Действие не разрешено: ${action}`); this.name = 'AccessDeniedError'; this.action = action; }
}
const bad = msg => { throw new PolicyError(msg); };

const todayMsk = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(now);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

const DENIED = Object.freeze({ granted: false, actions: Object.freeze([]), accounts: Object.freeze([]), historyDays: 0 });

// Нормализация одной политики. Неуказанное = без ограничения; пустой массив
// accounts = доступа ни к одной кассе нет.
function normalizePolicy(raw) {
  if (!raw || typeof raw !== 'object') bad('Политика доступа — объект.');
  let accounts = null;
  if (raw.accounts !== undefined && raw.accounts !== null) {
    if (!Array.isArray(raw.accounts)) bad('accounts — массив идентификаторов касс.');
    for (const a of raw.accounts) {
      const n = Number(a);
      if (!Number.isSafeInteger(n) || n === 0 || !/^-?[1-9]\d{0,14}$/.test(String(a))) bad('accounts: некорректный идентификатор кассы.');
    }
    accounts = [...new Set(raw.accounts.map(Number))];
  }
  let historyDays = null;
  if (raw.historyDays !== undefined && raw.historyDays !== null) {
    const n = Number(raw.historyDays);
    if (!Number.isInteger(n) || n < 1 || n > 36500) bad('historyDays — целое число дней от 1 до 36500.');
    historyDays = n;
  }
  let actions = null;
  if (raw.actions !== undefined && raw.actions !== null) {
    if (!Array.isArray(raw.actions)) bad('actions — массив действий.');
    const list = [...new Set(raw.actions.map(String))];
    if (list.some(a => !ALL_ACTIONS.includes(a))) bad(`actions: известные действия — ${ALL_ACTIONS.join(', ')}.`);
    actions = list;
  }
  if (raw.cashboxView !== undefined && typeof raw.cashboxView !== 'boolean') bad('cashboxView — логическое значение.');
  return { granted: true, actions, accounts, historyDays,
    ...(raw.cashboxView === undefined ? {} : { cashboxView: raw.cashboxView }) };
}

// Итоговый доступ пользователя: роль owner/admin даёт полный доступ, политика
// пользователя (по userId) лишь сужает его. Без роли и без политики — отказ.
function resolveAccess(user, policies = []) {
  const roleOk = DEFAULT_ROLES.includes(user && user.role);
  const raw = Array.isArray(policies) ? policies.find(p => p && p.userId != null && p.userId === (user && user.userId)) : null;
  if (!roleOk && (!EMPLOYEE_ROLES.includes(user?.role) || !Array.isArray(raw?.actions) ||
      (!raw.actions.length && raw.cashboxView !== true))) return DENIED;
  const p = normalizePolicy(raw || {});
  return {
    granted: true,
    actions: p.actions === null ? [...ALL_ACTIONS] : p.actions,
    accounts: p.accounts,
    historyDays: p.historyDays,
    cashboxView: p.cashboxView ?? (p.actions === null || p.actions.includes('accounts')),
  };
}

const can = (access, action) => !!(access && access.granted && access.actions.includes(action));

function assertCan(access, action) {
  if (!can(access, action)) throw new AccessDeniedError(action);
}

// Доступ к конкретной кассе; accountId null = операция без кассы.
function canAccessAccount(access, accountId) {
  if (!access || !access.granted) return false;
  if (access.accounts === null) return true;
  if (accountId == null) return access.accounts.includes(null) || false;
  return access.accounts.includes(Number(accountId));
}

// Дата, раньше которой операции недоступны (по Москве, включительно).
function historyCutoff(access, { now = new Date() } = {}) {
  if (!access || !access.granted || !access.historyDays) return null;
  return addDays(todayMsk(now), -(access.historyDays - 1));
}

// WHERE-фрагмент с плейсхолдерами; startIndex — номер следующего параметра,
// если фрагмент дописывается к существующему params (в buildWhere салон — $1).
function sqlScope(access, { now = new Date(), startIndex = 1 } = {}) {
  const base = Number.isInteger(startIndex) && startIndex >= 1 ? startIndex : bad('startIndex — целое >= 1.');
  if (!access || !access.granted) return { where: 'FALSE', params: [], nextIndex: base };
  if (access.accounts !== null && access.accounts.length === 0) return { where: 'FALSE', params: [], nextIndex: base };
  const clauses = [];
  const params = [];
  let n = base;
  if (access.accounts !== null) {
    params.push(access.accounts);
    clauses.push(`f.account_id = ANY($${n++}::bigint[])`);
  }
  const cutoff = historyCutoff(access, { now });
  if (cutoff) {
    params.push(cutoff);
    clauses.push(`f.op_date >= $${n++}::date`);
  }
  return { where: clauses.length ? clauses.join(' AND ') : 'TRUE', params, nextIndex: n };
}

function allowsOperation(access, accountId, date) {
  return !access || (canAccessAccount(access,accountId) && (!access.historyDays || date >= historyCutoff(access)));
}
function scoped(access) {
  return !!access && (access.accounts !== null || access.historyDays !== null);
}
module.exports = { DEFAULT_ROLES, GRANTABLE_ROLES, EMPLOYEE_ROLES, allowsOperation, scoped, ALL_ACTIONS, PolicyError, AccessDeniedError, normalizePolicy, resolveAccess, can, assertCan, canAccessAccount, historyCutoff, sqlScope };
module.exports._test = { todayMsk, addDays };
