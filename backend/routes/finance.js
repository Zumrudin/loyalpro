'use strict';
// /api/finance — финансовые операции салона (таблица finance_operations, спека
// 2026-11-12-finance-operations-design.md, этап 2). Только owner/admin; салон — из JWT
// (req.user.salonId), параметры запроса его не задают. Таблица только читается:
// пишет в неё один модуль services/finance-ops.js.
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { db, withTransaction } = require('../db');
const { isCalendarDate } = require('../utils/period');
const { KINDS, METHODS, STATUSES } = require('../services/finance-ops');
const bonusLedger = require('../services/bonus-ledger');
const read = require('../services/finance-read');
const dayFilters = require('../services/journal/day-filters');
const { FinanceInputError, positiveId, isCustomArticleId } = require('../services/finance-manual');
const cashboxes = require('../services/finance-cashboxes');
const policy = require('../services/finance-access-policy');
const changes = require('../services/finance-operation-changes');
const { createLogger } = require('../logger');
const logger = createLogger('FinanceAPI');

const MAX_PERIOD_DAYS = 366;
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;
const EXPORT_LIMIT = 20000;

class FinanceQueryError extends Error {
  constructor(message) { super(message); this.name = 'FinanceQueryError'; }
}
const bad = msg => { throw new FinanceQueryError(msg); };

const todayMsk = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(now);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000) + 1;

const one = (v, label) => {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string') bad(`Некорректный параметр: ${label}`);
  return v.trim();
};
function enumList(v, allowed, label) {
  const s = one(v, label);
  if (!s) return null;
  const items = s.split(',').map(x => x.trim()).filter(Boolean);
  if (!items.length || items.length > allowed.length || items.some(x => !allowed.includes(x))) bad(`Некорректный параметр: ${label}`);
  return [...new Set(items)];
}
function posInt(v, label) {
  const s = one(v, label);
  if (!s) return null;
  if (!/^\d{1,15}$/.test(s) || Number(s) <= 0) bad(`Некорректный параметр: ${label}`);
  return Number(s);
}
const likeEscape = s => s.replace(/[\\%_]/g, c => '\\' + c);
const articles = () => require('../services/finance-manual').ARTICLES;
const LEGACY_ARTICLES = { visit_payment: 'Оказание услуг', goods_sale: 'Продажа товаров',
  certificate_sale: 'Продажа сертификатов', abonement_sale: 'Продажа абонементов', deposit: 'Пополнение счета', other_income: 'Прочие доходы', other_expense: 'Прочие расходы' };
const shortText = (v, label, max = 100) => { const s = one(v, label); if (s.length > max) bad(`Некорректный параметр: ${label}`); return s; };

// Разбор и проверка фильтров. Бросает FinanceQueryError (-> 400).
function parseFilters(query, { now = new Date() } = {}) {
  const q = query || {};
  const summaryKey = one(q.summaryKey, 'summaryKey');
  if (q.summaryKey !== undefined && (!Object.hasOwn(dayFilters.operations, summaryKey) ||
      !isCalendarDate(q.from) || q.from !== q.to || Object.keys(q).some(k => !['from','to','summaryKey','limit','offset'].includes(k)))) {
    bad('Выберите один день и показатель сводки без дополнительных фильтров.');
  }
  let from = one(q.from, 'from'), to = one(q.to, 'to');
  const today = todayMsk(now);
  if (!from && !to) { to = today; from = today.slice(0, 8) + '01'; }
  else if (!from) from = addDays(to, -29);
  else if (!to) to = today > from ? today : from;
  if (!isCalendarDate(from) || !isCalendarDate(to)) bad('Даты периода — в формате ГГГГ-ММ-ДД.');
  if (from > to) bad('Начало периода позже конца.');
  if (daysBetween(from, to) > MAX_PERIOD_DAYS) bad(`Период не больше ${MAX_PERIOD_DAYS} дней.`);
  const search = one(q.q, 'q');
  if (search.length > 100) bad('Слишком длинный запрос поиска.');
  const account = one(q.account, 'account');
  if (account.length > 100) bad('Некорректный параметр: account');
  let limit = DEFAULT_LIMIT, offset = 0;
  if (q.limit !== undefined && q.limit !== '') {
    const s = one(q.limit, 'limit');
    if (!/^\d{1,6}$/.test(s) || Number(s) < 1) bad('Некорректный параметр: limit');
    limit = Math.min(Number(s), MAX_LIMIT);
  }
  if (q.offset !== undefined && q.offset !== '') {
    const s = one(q.offset, 'offset');
    if (!/^\d{1,9}$/.test(s)) bad('Некорректный параметр: offset');
    offset = Number(s);
  }
  const articleId = shortText(q.articleId, 'articleId');
  if (articleId && !isCustomArticleId?.(articleId) && !articles().some(a => a.id === articleId)) bad('Некорректная статья платежа.');
  const flow = one(q.flow, 'flow');
  if (flow && !['income','expense','transfer'].includes(flow)) bad('Некорректный вид платежа.');
  const cancellation = one(q.cancellation, 'cancellation') || 'all';
  if (!['all', 'active', 'cancelled'].includes(cancellation)) bad('Некорректный фильтр отмены.');
  return {
    ...(summaryKey ? {summaryKey} : {}), from, to, kind: enumList(q.kind, KINDS, 'kind'), method: enumList(q.method, METHODS, 'method'),
    status: enumList(q.status, STATUSES, 'status'), clientId: posInt(q.clientId, 'clientId'),
    account, q: search, limit, offset, articleId, cancellation, flow,
    documentNumber: shortText(q.documentNumber, 'documentNumber'), clientSearch: shortText(q.clientSearch, 'clientSearch'),
    counterpartyId: posInt(q.counterpartyId, 'counterpartyId'), staffId: posInt(q.staffId, 'staffId'),
    goodId: posInt(q.goodId, 'goodId'), serviceId: posInt(q.serviceId, 'serviceId'),
  };
}

// WHERE + параметры (салон — первым параметром, всегда).
function buildWhere(salonId, f) {
  const params = [salonId, f.from, f.to];
  const w = ['f.salon_id=$1', 'f.op_date BETWEEN $2::date AND $3::date'];
  if (f.summaryKey) w.push(dayFilters.daily, dayFilters.operations[f.summaryKey]);
  // Keep historical audit rows in storage, but show the canonical external
  // operation once. Manual documents and journal operations retain their history.
  w.push(`NOT EXISTS (SELECT 1 FROM finance_operations canonical
    JOIN finance_external_operations canonical_source ON canonical_source.id=canonical.external_operation_id
      AND canonical_source.salon_id=canonical.salon_id
    WHERE f.status='cancelled' AND f.external_operation_id IS NULL AND f.origin IN ('yclients','backfill')
      AND canonical.salon_id=f.salon_id AND canonical.id<>f.id
      AND canonical_source.yclients_operation_id=f.yclients_operation_id)`);

  const add = v => { params.push(v); return '$' + params.length; };
  if (f.flow === 'transfer') w.push('f.transfer_id IS NOT NULL');
  if (f.flow === 'income') w.push("f.transfer_id IS NULL AND f.method IN ('cash','card','other') AND analytic.amount>0");
  if (f.flow === 'expense') w.push("f.transfer_id IS NULL AND f.method IN ('cash','card','other') AND analytic.amount<0");
  if (f.kind) w.push(`f.kind = ANY(${add(f.kind)}::text[])`);
  if (f.method) w.push(`f.method = ANY(${add(f.method)}::text[])`);
  if (f.status) w.push(`f.status = ANY(${add(f.status)}::text[])`);
  if (f.clientId) w.push(`f.client_id=${add(f.clientId)}`);
  if (f.cancellation === 'active') w.push("f.status<>'cancelled'");
  if (f.cancellation === 'cancelled') w.push("f.status='cancelled'");
  if (f.documentNumber) w.push(`${read.DOCUMENT_SQL} ILIKE ${add('%' + likeEscape(f.documentNumber) + '%')}`);
  if (f.counterpartyId) {
    const id = add(f.counterpartyId);
    w.push(`(d.counterparty_id=${id} OR f.acquiring_counterparty_id=${id})`);
  }
  if (f.staffId) w.push(`st.id=${add(f.staffId)}`);
  if (f.articleId && isCustomArticleId?.(f.articleId)) w.push(`d.article_code=${add(f.articleId)}`);
  else if (f.articleId) {
    const article = articles().find(a => a.id === f.articleId);
    const code = add(f.articleId), title = add(article.title);
    const kinds = Object.keys(LEGACY_ARTICLES).filter(k => LEGACY_ARTICLES[k] === article.title);
    w.push(`(d.article_code=${code} OR (d.id IS NULL AND (${read.ARTICLE_SOURCE_SQL}=${title} OR
      (${read.ARTICLE_SOURCE_SQL} IS NULL AND (f.title=${title} OR f.kind=ANY(${add(kinds)}::text[]))))))`);
  }
  if (f.goodId) w.push(`EXISTS (SELECT 1 FROM (${read.GOODS_SQL}) goods WHERE goods.id=${add(f.goodId)})`);
  if (f.serviceId) w.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(${read.SERVICES_SQL}) svc WHERE svc->>'id'=${add(String(f.serviceId))})`);
  if (f.clientSearch) {
    const like = add('%' + likeEscape(f.clientSearch) + '%');
    const parts = [`c.name ILIKE ${like}`, `c.phone ILIKE ${like}`];
    const digits = f.clientSearch.replace(/\D/g, '');
    if (digits.length >= 4) parts.push(`regexp_replace(COALESCE(c.phone,''),'\\D','','g') LIKE ${add('%' + digits + '%')}`);
    w.push('(' + parts.join(' OR ') + ')');
  }
  if (f.account) {
    if (/^-?\d{1,15}$/.test(f.account)) w.push(`f.account_id=${add(Number(f.account))}`);
    else w.push(`f.account_title ILIKE ${add('%' + likeEscape(f.account) + '%')}`);
  }
  if (f.q) {
    const like = add('%' + likeEscape(f.q) + '%');
    const parts = [`c.name ILIKE ${like}`, `c.phone ILIKE ${like}`, `f.title ILIKE ${like}`];
    const dg = f.q.replace(/\D/g, '');
    if (dg.length >= 4) parts.push(`regexp_replace(COALESCE(c.phone,''),'\\D','','g') LIKE ${add('%' + dg + '%')}`);
    if (/^\d{6,15}$/.test(f.q)) parts.push(`f.yclients_record_id=${add(Number(f.q))}`);
    w.push('(' + parts.join(' OR ') + ')');
  }
  if (f.access) {
    const scope = require('../services/finance-access-policy').sqlScope(f.access, {startIndex:params.length+1});
    w.push(scope.where);
    params.push(...scope.params);
  }
  return { where: w.join(' AND '), params };
}

const FROM_SQL = read.FROM_SQL;
const LIVE = `'queued','sending','confirmed'`;
const summarySql = contribution => `SELECT
  ${contribution ? `COALESCE(SUM(${contribution}),0) AS contribution_total,` : ''}
  ${read.branchBalanceSql('$1', 'NOW()', '9223372036854775807::bigint')} AS branch_balance,
  COALESCE(SUM(CASE WHEN f.transfer_id IS NULL AND f.method<>'bonus' AND f.status='confirmed' AND analytic.amount>0 THEN analytic.amount END),0) AS income,
  COALESCE(-SUM(CASE WHEN f.transfer_id IS NULL AND f.method<>'bonus' AND f.status='confirmed' AND analytic.amount<0 THEN analytic.amount END),0) AS expense,
  COALESCE(-SUM(CASE WHEN f.method='bonus' AND f.kind IN ('bonus_redemption','payment_reversal') AND f.status IN (${LIVE}) THEN f.amount END),0) AS bonus_redeemed,
  COALESCE(SUM(CASE WHEN f.method='bonus' AND f.amount>0 AND f.kind<>'payment_reversal' AND f.status IN (${LIVE}) THEN f.amount END),0) AS bonus_accrued,
  COUNT(*) FILTER (WHERE f.status IN ('queued','sending'))::int AS queued,
  COUNT(*)::int AS total
  ${FROM_SQL}`;
const ROW_SQL = `SELECT ${read.accountBalanceSql('f.salon_id','f.account_id','f.occurred_at','f.id')} AS account_balance,
  x.localized_at, f.transfer_id, f.manual_document_id, f.revision, ${read.branchBalanceSql('f.salon_id', 'f.occurred_at', 'f.id')} AS branch_balance, f.id, f.occurred_at, f.op_date, f.kind, f.method, analytic.amount, f.amount AS original_amount, f.status, f.origin,
  f.account_id, f.account_title, f.client_id, c.name AS client_name, c.phone AS client_phone,
  f.yclients_record_id, f.outbox_id, f.user_id, u.name AS user_name, f.title, f.comment, ${read.EXTRA_SELECT}
  ${FROM_SQL}`;

const money = v => Math.round((Number(v) || 0) * 100) / 100;
const dateOnly = v => (v instanceof Date ? v.toLocaleDateString('sv', { timeZone: 'Europe/Moscow' }) : String(v || '').slice(0, 10));
function mapRow(r) {
  const canChange = r.status === 'confirmed' && (
    (r.origin === 'staff' && (r.manual_document_id != null || r.transfer_id != null)) ||
    (r.localized_at != null && ['yclients','backfill'].includes(r.origin)));
  const article = articles().find(a => r.article_code ? a.id === r.article_code : a.title === (r.article_title || LEGACY_ARTICLES[r.kind]));
  return {
    id: Number(r.id), occurredAt: r.occurred_at, date: dateOnly(r.op_date), kind: r.kind, method: r.method,
    ...(r.original_amount != null && money(r.original_amount)!==money(r.amount)
      ? {originalAmount:money(r.original_amount), passRefund:money(Math.abs(r.original_amount-r.amount))} : {}),
    amount: money(r.amount), status: r.status, origin: r.origin,
    accountId: r.account_id != null ? Number(r.account_id) : null, accountTitle: r.account_title || null,
    clientId: r.client_id != null ? Number(r.client_id) : null, clientName: r.client_name || null, clientPhone: r.client_phone || null,
    yclientsRecordId: r.yclients_record_id != null ? Number(r.yclients_record_id) : null,
    outboxId: r.outbox_id != null ? Number(r.outbox_id) : null,
    userId: r.user_id != null ? Number(r.user_id) : null, userName: r.user_name || null,
    title: r.title || null, comment: r.comment || null,
    documentNumber: r.document_number || 'OP-' + r.id,
    articleId: article?.id || r.article_code || null, articleTitle: article?.title || r.article_title || null,
    recipientType: r.recipient_type || (r.client_id != null ? 'client' : null),
    recipientId: r.recipient_id != null ? Number(r.recipient_id) : r.client_id != null ? Number(r.client_id) : null,
    recipientName: r.recipient_name || r.client_name || null,
    staffId: r.staff_id != null ? Number(r.staff_id) : null, staffName: r.staff_name || null,
    items: Array.isArray(r.items) ? r.items.map(i => ({ type: i.type, id: i.id != null && /^\d+$/.test(String(i.id)) ? Number(i.id) : null, title: String(i.title || '') })) : [],
    balance: r.account_balance == null || r.method === 'bonus' ? null : money(r.account_balance),
    balanceComplete: r.account_balance != null && r.method !== 'bonus', visitAt: r.visit_at || null,
    branchBalance: r.branch_balance == null ? null : money(r.branch_balance),
    transferId: r.transfer_id != null ? Number(r.transfer_id) : null,
    revision: Number(r.revision) || 0,
    editable: canChange, cancellable: canChange,
  };
}
function mapSummary(s) {
  return { branchBalance: s.branch_balance == null ? null : money(s.branch_balance), income: money(s.income), expense: money(s.expense), bonusRedeemed: money(s.bonus_redeemed),
    bonusAccrued: money(s.bonus_accrued), queued: Number(s.queued) || 0 };
}

async function list(salonId, f) {
  const { where, params } = buildWhere(salonId, f);
  const sign = f.summaryKey === 'abonementRefunds' ? -1 : 1;
  const contribution = f.summaryKey ? (sign === -1 ? '-f.amount' : 'f.amount') : null;
  const [sum, rows] = await Promise.all([
    db.oneOrNone(`${summarySql(contribution)} WHERE ${where}`, params),
    db.any(`${ROW_SQL} WHERE ${where} ORDER BY f.occurred_at DESC, f.id DESC LIMIT ${f.limit} OFFSET ${f.offset}`, params),
  ]);
  const result = { rows: rows.map(mapRow), total: Number(sum?.total) || 0, summary: mapSummary(sum || {}) };
  if (f.summaryKey) {
    result.contributionTotal = money(sum?.contribution_total);
    result.scoped = policy.scoped(f.access);
    result.rows.forEach((row,i) => { row.contribution = sign * money(rows[i].original_amount); });
  }
  if (f.access && (f.access.accounts !== null || f.access.historyDays !== null)) {
    result.summary.branchBalance = null;
    for (const row of result.rows) {
      row.branchBalance = null;
      if (f.access.historyDays !== null) { row.balance = null; row.balanceComplete = false; }
    }
  }
  return result;
}

// ── CSV ────────────────────────────────────────────────────────────────

const KIND_RU = {
  visit_payment: 'Оплата визита', payment_reversal: 'Отмена оплаты', bonus_redemption: 'Списание бонусов',
  bonus_accrual: 'Начисление бонусов', bonus_adjustment: 'Корректировка бонусов', bonus_opening: 'Входящий остаток бонусов',
  goods_sale: 'Продажа товаров', certificate_sale: 'Продажа сертификата', abonement_sale: 'Продажа абонемента',
  deposit: 'Депозит', other_income: 'Прочий приход', other_expense: 'Прочий расход', manual_income: 'Ручной приход', manual_expense: 'Ручной расход',
};
const METHOD_RU = { cash: 'Наличные', card: 'Карта', bonus: 'Бонусы', other: 'Другое' };
const STATUS_RU = { queued: 'В очереди', sending: 'Передаётся', confirmed: 'Проведено', cancelled: 'Отменено', failed: 'Ошибка' };
const ORIGIN_RU = { journal: 'Журнал', yclients: 'YClients', loyalpro: 'LoyalPro', staff: 'Вручную', backfill: 'Перенос истории', opening: 'Входящий остаток' };

// Текст из данных клиентов/названий не должен исполняться как формула в Excel.
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if ((/^\s*[=+\-@]/.test(s) || /^[\t\r\n]/.test(s)) && !/^[+-]?\d+(?:[.,]\d+)?$/.test(s)) s = "'" + s;
  return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows, detail = false) {
  const head = ['Дата', 'Время', 'Тип', 'Способ', 'Касса', 'Клиент', 'Телефон', 'Визит YClients', 'Сумма', 'Статус', 'Источник', 'Кто', 'Описание',
    '№ документа', 'Получатель/Плательщик', 'Статья платежа', 'Комментарий', 'Сотрудник', 'Услуга/Товар', 'Остаток в кассе'];
  if (detail) head.push('Вклад в сводку');
  const lines = [head.map(csvCell).join(';')];
  for (const r of rows) {
    const t = r.occurredAt ? new Date(r.occurredAt) : null;
    const time = t && !Number.isNaN(t.getTime()) ? t.toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }) : '';
    lines.push([r.date, time, r.transferId ? 'Перевод между кассами' : KIND_RU[r.kind] || r.kind, METHOD_RU[r.method] || r.method || '', r.accountTitle || '',
      r.clientName || '', r.clientPhone || '', r.yclientsRecordId || '', String(r.amount).replace('.', ','),
      STATUS_RU[r.status] || r.status, ORIGIN_RU[r.origin] || r.origin, r.userName || '', r.title || '',
      r.documentNumber || '', r.recipientName || '', r.articleTitle || '', [r.comment, r.passRefund ? 'Возврат абонемента '+r.passRefund+' ₽ (справочно)' : ''].filter(Boolean).join(' · '), r.staffName || '',
      (r.items || []).map(i => i.title).join(', '), r.balanceComplete ? r.balance : 'Нет данных', ...(detail ? [String(r.contribution).replace('.', ',')] : [])].map((v, i) => (i === 8 ? String(v) : csvCell(v))).join(';'));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// ── роуты ──────────────────────────────────────────────────────────────

router.use(auth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(require('./finance-access').guard);
router.use(require('./finance-access').router);
router.use(require('./finance-reports'));
router.use(require('./finance-receipts'));
router.use(require('./finance-export-mail'));
router.use('/exchange',require('./finance-exchange'));
router.use(require('./finance-manual'));

const handle = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e instanceof FinanceQueryError) return res.status(400).json({ error: e.message });
    if (e instanceof FinanceInputError || e instanceof require('../services/stock/model').StockError) return res.status(e.status).json({ error: e.message, code: e.code });
    if (e && ['42P01','42703'].includes(e.code)) return res.status(503).json({ error: 'Таблица финансовых операций ещё не создана: нужна миграция базы.' });
    logger.error('finance api failed', { code: /^[A-Z0-9_]{1,40}$/.test(e?.code || '') ? e.code : 'UNKNOWN' });
    res.status(500).json({ error: 'Не удалось загрузить финансовые операции.' });
  }
};

router.use(require('./finance-cashboxes')(handle));
router.use(require('./finance-fiscal')(handle));
router.use(require('./finance-refunds')(handle));

router.post('/branch-opening', requireRole('owner'), handle(async (req, res) => {
  const { date, amount } = req.body || {};
  if (typeof date !== 'string' || !isCalendarDate(date) || date > todayMsk() ||
      typeof amount !== 'string' || !/^-?\d{1,12}(?:\.\d{1,2})?$/.test(amount))
    bad('Укажите подтверждённый остаток и дату начала учёта.');
  const saved = await withTransaction(async client => {
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q, req.user.salonId);
    return (await q(`INSERT INTO finance_branch_openings(salon_id,starts_at,amount,created_by)
      VALUES($1,$2::date::timestamp AT TIME ZONE 'Europe/Moscow',$3,$4)
      ON CONFLICT(salon_id) DO NOTHING RETURNING salon_id`, [req.user.salonId,date,amount,req.user.userId])).rows[0];
  });
  if (!saved) return res.status(409).json({ error: 'Начальный остаток уже задан.' });
  res.status(201).json({ ok: true });
}));

router.get('/operations', handle(async (req, res) => {
  res.json(await list(req.user.salonId, {...parseFilters(req.query),access:req.financeAccess}));
}));

router.get('/operations/export.csv', handle(async (req, res) => {
  const f = { ...parseFilters(req.query), limit: EXPORT_LIMIT, offset: 0, access:req.financeAccess };
  if (f.summaryKey && f.access && !policy.can(f.access, 'view')) return res.status(403).json({error:'Нет доступа к операциям.'});
  const { rows, total } = await list(req.user.salonId, f);
  if (total > EXPORT_LIMIT) return res.status(422).json({ error: `Для выгрузки выберите не более ${EXPORT_LIMIT} операций. Сократите период или уточните фильтры.`, code: 'export_limit', limit: EXPORT_LIMIT, total });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="finance-${f.from}_${f.to}.csv"`);
  res.send(toCsv(rows, !!f.summaryKey));
}));

router.patch('/operations/:id/sale', handle(async (req,res) => {
  const document = await require('../services/stock/sale-edit').save(req.user,req.financeAccess,positiveId(req.params.id),req.body || {});
  res.json({document});
}));

router.get(['/operations/:id', '/operations/:id/sale'], handle(async (req,res) => {
  const salonId = req.user.salonId, id = positiveId(req.params.id);
  const scope = req.financeAccess ? require('../services/finance-access-policy').sqlScope(req.financeAccess,{startIndex:3}) : {where:'TRUE',params:[]};
  if (req.query.sale === '1' || /\/sale\/?$/i.test(req.path)) {
    const lines = await db.any(read.saleLinesSql(scope.where), [salonId, id, ...scope.params]);
    if (req.query.editor === '1') {
      const editor = await require('../services/stock/sale-edit').editor(req.user,req.financeAccess,id);
      return res.json({lines,editor});
    }
    return res.json({ lines });
  }
  const row = await db.oneOrNone(`${ROW_SQL} WHERE f.salon_id=$1 AND f.id=$2 AND ${scope.where}`, [salonId,id,...scope.params]);
  if (!row) return res.status(404).json({ error: 'Операция не найдена.', code: 'not_found' });
  const history = await db.any(`SELECT h.action,h.created_at AS "createdAt",u.name AS "userName" FROM finance_operation_changes h
    LEFT JOIN users u ON u.salon_id=h.salon_id AND u.id=h.user_id
    WHERE h.salon_id=$1 AND h.operation_id=$2 AND ($3::date IS NULL OR (h.created_at AT TIME ZONE 'Europe/Moscow')::date >= $3::date)
    ORDER BY h.id DESC LIMIT 50`, [salonId,id,policy.historyCutoff(req.financeAccess)]);
  const access = req.financeAccess;
  const restricted = policy.scoped(access);
  const legs = row.transfer_id ? await db.any(`SELECT f.id,f.account_id AS "accountId",f.account_title AS "accountTitle",f.amount FROM finance_operations f
    WHERE f.salon_id=$1 AND f.transfer_id=$2 AND ${scope.where} ORDER BY f.amount`, [salonId,row.transfer_id,...scope.params]) : [];
  const [acquiring, returns] = restricted ? [{}, {}] : await Promise.all([
    require('../services/finance-acquiring').links(salonId,id),
    require('../services/finance-refunds').links(salonId,id),
  ]);
  const op = mapRow(row);
  const may = action => !access || policy.can(access,action);
  const refundable = !restricted && row.kind !== 'certificate_sale' && may('refund') &&
    row.status === 'confirmed' && Number(row.amount) > 0 && ['cash','card'].includes(row.method);
  const immutable = !!returns.refunds?.length || (row.transfer_id && legs.length !== 2);
  res.json({ ...op, ...(restricted ? { branchBalance:null } : {}), ...(access?.historyDays != null ? { balance:null,balanceComplete:false } : {}),
    editable: op.editable && !immutable && may('edit'), cancellable: op.cancellable && !immutable && may('cancel'),
    ...acquiring, ...returns, refundable, history, legs });
}));
router.patch('/operations/:id', handle(async (req,res) => {
  res.json(await changes.change(req.user.salonId,req.user.userId,positiveId(req.params.id),'edit',req.body,req.financeAccess));
}));
router.post('/operations/:id/cancel', handle(async (req,res) => {
  res.json(await changes.change(req.user.salonId,req.user.userId,positiveId(req.params.id),'cancel',req.body,req.financeAccess));
}));

// Справочник для фильтра «Касса»: кассы из кэша журнала + встречавшиеся в операциях.
router.get('/accounts', handle(async (req, res) => {
  const salonId = req.user.salonId;
  const seen = await db.any(`SELECT DISTINCT account_id, account_title FROM finance_operations
    WHERE salon_id=$1 AND account_title IS NOT NULL`, [salonId]);
  const map = new Map();
  try {
    const cached = await require('../services/journal/reference-cache').getReference(salonId, 'accounts');
    for (const a of Array.isArray(cached) ? cached : []) if (a && a.id && a.title) map.set('id:' + String(a.id), { id: Number(a.id), title: String(a.title) });
  } catch (_) { /* справочник необязателен */ }
  for (const r of seen) {
    const key = r.account_id != null ? 'id:' + String(r.account_id) : 'title:' + r.account_title;
    if (!map.has(key)) map.set(key, { id: r.account_id != null ? Number(r.account_id) : null, title: r.account_title });
  }
  const configured = await db.any('SELECT account_id,title FROM finance_cashboxes WHERE salon_id=$1', [salonId]);
  for (const row of configured) if (row.title) map.set('id:' + row.account_id, { id: Number(row.account_id), title: row.title });
  res.json({ accounts: [...map.values()].filter(a => !req.financeAccess || require('../services/finance-access-policy').canAccessAccount(req.financeAccess,a.id)) });
}));

// Searchable, bounded local dictionaries. No external calls, no personal
// contact fields; the operation filter uses these exact local/YC identifiers.
router.get('/filter-options', handle(async (req, res) => {
  const q = shortText(req.query?.q, 'q');
  const params = [req.user.salonId, '%' + likeEscape(q) + '%'];
  const [staff, goods, services, counterparties] = await Promise.all([
    db.any(`SELECT id,name FROM staff_members WHERE salon_id=$1 AND name ILIKE $2 ORDER BY name,id LIMIT 501`, params),
    db.any(`SELECT id,title AS name FROM yclients_goods_catalog WHERE salon_id=$1 AND title ILIKE $2 ORDER BY title,id LIMIT 501`, params),
    db.any(`SELECT DISTINCT ON (yclients_id) yclients_id AS id,title AS name FROM service_catalog
      WHERE salon_id=$1 AND yclients_id IS NOT NULL AND title ILIKE $2 ORDER BY yclients_id,title LIMIT 501`, params),
    db.any(`SELECT id,name FROM finance_counterparties WHERE salon_id=$1 AND name ILIKE $2 ORDER BY name,id LIMIT 501`, params),
  ]);
  const map = rows => rows.slice(0, 500).map(r => ({ id: Number(r.id), name: String(r.name || '') }));
  res.json({ staff: map(staff), goods: map(goods), services: map(services), counterparties: map(counterparties), limit: 500,
    truncated: { staff: staff.length > 500, goods: goods.length > 500, services: services.length > 500, counterparties: counterparties.length > 500 } });
}));

// Расхождения баланса бонусов с картой YClients (этап 3). Без флага — пусто, в БД не ходим.
router.get('/bonus-discrepancies', handle(async (req, res) => {
  if (!bonusLedger.isPrimary()) return res.json({ enabled: false, rows: [] });
  const s = one(req.query && req.query.limit, 'limit');
  if (s && (!/^\d{1,5}$/.test(s) || Number(s) < 1)) bad('Некорректный параметр: limit');
  res.json({ enabled: true, rows: await bonusLedger.discrepancies(req.user.salonId, { limit: s ? Number(s) : 200 }) });
}));

module.exports = router;
module.exports._test = { parseFilters, buildWhere, toCsv, csvCell, mapRow, list, SUMMARY_SQL: summarySql(null), ROW_SQL, MAX_LIMIT, MAX_PERIOD_DAYS };
