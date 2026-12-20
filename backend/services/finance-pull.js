'use strict';
// Fetch a complete external snapshot before any consumer decides what to write.
// This module has no database, loyalty, logger or external mutation dependencies.
const { ycGet } = require('./yclients');
const { isCalendarDate } = require('../utils/period');
const { createHash } = require('node:crypto');
const PAGE_SIZE = 200;
const MAX_PAGES = 500;
const MAX_RETRIES = 3;
class FinancePullError extends Error {
  constructor(code, message) { super(message); this.name = 'FinancePullError'; this.code = code; }
}
const fail = (code, message) => { throw new FinancePullError(code, message); };
const addDay = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const moscowDate = date => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(date));
function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
function normalizeTransaction(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('invalid_transaction', 'Некорректная финансовая операция в ответе.');
  const id = String(row.id ?? '');
  if (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id))) fail('invalid_transaction', 'Некорректный идентификатор финансовой операции.');
  // Never interpret an offset-free provider date using the host timezone.
  const match = typeof row.date === 'string' && /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/.exec(row.date);
  if (!match || !isCalendarDate(match[1]) || +match[2] > 23 || +match[3] > 59 || +(match[4] || 0) > 59)
    fail('invalid_date', 'Некорректная дата финансовой операции.');
  if (match[5] !== 'Z') {
    const offset = match[5].replace(':', '');
    if (+offset.slice(1, 3) > 14 || +offset.slice(3) > 59 || (+offset.slice(1, 3) === 14 && +offset.slice(3) !== 0))
      fail('invalid_date', 'Некорректный часовой пояс финансовой операции.');
  }
  const date = new Date(row.date.replace(' ', 'T'));
  if (!Number.isFinite(date.getTime())) fail('invalid_date', 'Некорректная дата финансовой операции.');
  if (!['string', 'number'].includes(typeof row.amount) || !/^[+-]?\d+(?:\.\d+)?$/.test(String(row.amount)) || !Number.isFinite(Number(row.amount)))
    fail('invalid_transaction', 'Некорректная сумма финансовой операции.');
  // Preserve expenses, zero amounts, unknown categories and every source field.
  return { ...row, id: Number(id), date: date.toISOString() };
}
function createPuller({ get = ycGet, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = () => new Date(), maxPages = MAX_PAGES } = {}) {
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) throw new TypeError('Invalid finance pull page limit');
  return async function fetchRange(salon, { from, to, rateMs = 400, onProgress, deleted = false } = {}) {
    const observedAt = new Date(now()).toISOString();
    if (!isCalendarDate(from) || !isCalendarDate(to) || from > to || from < '2000-01-01' || to > '2100-12-31' ||
        (Date.parse(to) - Date.parse(from)) / 86400000 >= 366) fail('invalid_period', 'Укажите период до 366 дней в формате ГГГГ-ММ-ДД.');
    if (!salon || !/^[1-9]\d{0,14}$/.test(String(salon.yclients_company_id ?? '')) || !Number.isSafeInteger(Number(salon.yclients_company_id)))
      fail('invalid_company', 'Не настроена компания финансовой выгрузки.');
    if (typeof deleted !== 'boolean') fail('invalid_deleted', 'Некорректный фильтр отменённых операций.');
    if (!Number.isFinite(rateMs) || rateMs < 0 || rateMs > 60000) fail('invalid_rate', 'Некорректная задержка выгрузки.');
    if (onProgress != null && typeof onProgress !== 'function') fail('invalid_progress', 'Некорректный обработчик прогресса.');
    const firstDay = addDay(from, -1), lastDay = addDay(to, 1);
    const seen = new Map();
    let duplicates = 0, retries = 0, totalPages = 0, completedDays = 0;
    // Broad-window pagination in YClients can repeat boundary rows and omit
    // others. Small daily windows avoid those unstable cross-day boundaries.
    for (let day = firstDay; day <= lastDay; day = addDay(day, 1)) {
      const pageHashes = new Set(), dayIds = new Set();
      for (let page = 1; ; page++) {
        if (totalPages >= maxPages) fail('page_limit', 'Достигнут предел финансовой выгрузки без подтверждения её завершения.');
        if (totalPages > 0 && rateMs) await sleep(rateMs);
        let rows;
        for (let attempt = 0; ; attempt++) {
          try {
            rows = await get(salon, `/transactions/${salon.yclients_company_id}`, { start_date: day, end_date: day, count: PAGE_SIZE, page, ...(deleted ? { deleted: 1 } : {}) });
            break;
          } catch (e) {
            const status = Number(e?.status ?? e?.response?.status);
            if ((status === 429 || status >= 500 && status <= 599) && attempt < MAX_RETRIES) {
              retries++; await sleep(Math.max(1000, rateMs) * 2 ** attempt); continue;
            }
            // Never forward provider errors/body/URL: they may contain secrets or PII.
            fail('fetch_failed', 'Не удалось получить полный снимок финансовых операций.');
          }
        }
        totalPages++;
        if (!Array.isArray(rows) || rows.length > PAGE_SIZE) fail('invalid_page', 'Некорректная страница финансовой выгрузки.');
        if (rows.length === 0) {
          completedDays++;
          if (onProgress) await onProgress({ pages: totalPages, days: completedDays, received: seen.size, duplicates, retries });
          break;
        }
        const normalized = rows.map(normalizeTransaction);
        const hash = createHash('sha256').update(normalized.map(r => r.id).sort((a, b) => a - b).join(',')).digest('hex');
        if (pageHashes.has(hash)) fail('repeated_page', 'Финансовая выгрузка повторяет уже полученную страницу.');
        pageHashes.add(hash);
        for (const row of normalized) {
          const serialized = stableJson(row), existing = seen.get(row.id);
          if (existing && existing.serialized !== serialized) fail('conflicting_transaction', 'Операция изменилась во время выгрузки. Повторите получение снимка.');
          // Even an identical overlap within one day means pagination might
          // have skipped another row: never label that snapshot complete.
          if (dayIds.has(row.id)) fail('duplicate_in_window', 'Однодневная финансовая выгрузка содержит повторные операции.');
          dayIds.add(row.id);
          if (existing) duplicates++;
          else seen.set(row.id, { row, serialized });
        }
        if (onProgress) await onProgress({ pages: totalPages, days: completedDays, received: seen.size, duplicates, retries });
      }
    }
    const allTransactions = Array.from(seen.values(), entry => entry.row);
    const transactions = [], outsideTransactions = [];
    for (const row of allTransactions) {
      const date = moscowDate(row.date);
      (date >= from && date <= to ? transactions : outsideTransactions).push(row);
    }
    return { from, to, observedAt, complete: true, deleted, transactions, allTransactions, outsideTransactions };

  };
}
const fetchRange = createPuller();
module.exports = { fetchRange, createPuller, FinancePullError, normalizeTransaction, moscowDate, PAGE_SIZE, MAX_PAGES };
