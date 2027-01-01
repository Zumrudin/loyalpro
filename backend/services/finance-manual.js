'use strict';

const { createHash } = require('crypto');
const { db, withTransaction } = require('../db');
const { isCalendarDate } = require('../utils/period');
const references = require('./journal/reference-cache');

// Financial articles describe cash movement only, not a stock receipt or a sale.
const ARTICLES = [
  ['materials', 'Закупка материалов', 'expense'], ['goods_purchase', 'Закупка товаров', 'expense'],
  ['salary', 'Зарплата персонала', 'expense'], ['acquiring', 'Комиссия за эквайринг', 'expense'],
  ['taxes', 'Налоги и сборы', 'expense'], ['services', 'Оказание услуг', 'income'],
  ['deposit', 'Пополнение счета', 'income'], ['abonement', 'Продажа абонементов', 'income'],
  ['certificate', 'Продажа сертификатов', 'income'], ['goods', 'Продажа товаров', 'income'],
  ['other_income', 'Прочие доходы', 'income'], ['other_expense', 'Прочие расходы', 'expense'],
  ['consumables', 'Расходники и Сервис', 'expense'],
].map(([id, title, direction]) => Object.freeze({ id, title, direction }));
const isCustomArticleId = id => typeof id === 'string' &&
  /^custom-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

class FinanceInputError extends Error {
  constructor(message, status = 400, code = 'validation') { super(message); this.status = status; this.code = code; }
}
const fail = (message, status, code) => { throw new FinanceInputError(message, status, code); };
function positiveId(v) {
  if (!['number', 'string'].includes(typeof v) || !/^[1-9]\d{0,14}$/.test(String(v)) || !Number.isSafeInteger(Number(v)))
    fail('Некорректный идентификатор.');
  return Number(v);
}
function amountDecimal(value) {
  if (!['string', 'number'].includes(typeof value)) fail('Укажите положительную сумму.');
  const s = String(value).trim().replace(',', '.');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) fail('Сумма: до двух знаков после запятой.');
  const [rub, cents = ''] = s.split('.');
  const kop = Number(rub) * 100 + Number(cents.padEnd(2, '0'));
  if (!Number.isSafeInteger(kop) || kop < 1 || kop > 999999999999) fail('Сумма вне допустимого диапазона.');
  return `${Math.floor(kop / 100)}.${String(kop % 100).padStart(2, '0')}`;
}
function accountId(value) {
  if (!['number', 'string'].includes(typeof value) || !/^-?[1-9]\d{0,14}$/.test(String(value)))
    fail('Некорректный идентификатор кассы.');
  return Number(value);
}
function paymentKey(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    fail('Некорректный ключ сохранения.');
  return value.toLowerCase();
}
function operationTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:00)?\+03:00$/.test(value) ||
      !isCalendarDate(value.slice(0, 10)) || Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59)
    fail('Укажите корректные дату и время по Москве.');
  if (value.slice(0, 4) < '2000' || value.slice(0, 4) > '2100') fail('Дата вне допустимого диапазона.');
  return new Date(value).toISOString();
}
function paymentComment(value) {
  if (value != null && (typeof value !== 'string' || value.length > 2000)) fail('Комментарий: не больше 2000 символов.');
  return (value || '').trim();
}
function normalize(body) {
  const b = body || {};
  const idempotencyKey = paymentKey(b.idempotencyKey);
  if (!ARTICLES.some(a => a.id === b.articleId) && !isCustomArticleId(b.articleId)) fail('Выберите статью платежа.');
  if (!['counterparty', 'client', 'staff'].includes(b.recipientType)) fail('Выберите тип получателя.');
  return { idempotencyKey, articleId: b.articleId,
    accountId: accountId(b.accountId), recipientType: b.recipientType, recipientId: positiveId(b.recipientId),
    occurredAt: operationTime(b.occurredAt), amount: amountDecimal(b.amount), comment: paymentComment(b.comment) };
}
async function accounts(salonId, q) {
  // A transaction must never borrow a second pool connection for its lookup.
  const rows = q ? (await q('SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind=$2', [salonId, 'accounts'])).rows[0]?.payload
    : await references.getReference(salonId, 'accounts');
  return (Array.isArray(rows) ? rows : []).filter(a => a && Number.isSafeInteger(Number(a.id)) && Number(a.id) > 0 && a.title && a.is_deleted !== true)
    .map(a => ({ id: Number(a.id), title: String(a.title), method: a.type_slug === 'cash' ? 'cash' : ['cashless', 'bank', 'card'].includes(a.type_slug) ? 'card' : 'other' }));
}
const RECIPIENTS = {
  client: { table: 'clients', active: '', column: 'client_id' },
  staff: { table: 'staff_members', active: ' AND is_active=TRUE', column: 'staff_member_id' },
  counterparty: { table: 'finance_counterparties', active: ' AND is_active=TRUE', column: 'counterparty_id' },
};
async function recipients(salonId, type, query = '') {
  const def = typeof type === 'string' && Object.hasOwn(RECIPIENTS, type) ? RECIPIENTS[type] : null;
  if (!def || typeof query !== 'string' || query.length > 100) fail('Некорректный поиск получателя.');
  const text = query.trim().replace(/[\\%_]/g, '\\$&');
  const phone = type === 'client' ? " OR phone ILIKE $2 ESCAPE '\\'" : '';
  const rows = await db.any(`SELECT id,name FROM ${def.table} WHERE salon_id=$1${def.active}
    AND (name ILIKE $2 ESCAPE '\\'${phone}) ORDER BY name,id LIMIT 50`, [salonId, `%${text}%`]);
  return rows.map(r => ({ id: Number(r.id), name: r.name || 'Без имени' }));
}
async function createCounterparty(salonId, name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 200) fail('Название контрагента: от 1 до 200 символов.');
  const r = await db.oneOrNone(`INSERT INTO finance_counterparties(salon_id,name) VALUES($1,$2)
    ON CONFLICT (salon_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id,name,is_active`, [salonId, name.trim()]);
  if (!r?.is_active) fail('Контрагент с таким названием архивирован.', 409, 'archived');
  return { id: Number(r.id), name: r.name };
}
function result(d, operationId, replayed) {
  return { id: Number(d.id), documentNumber: `LP-${d.id}`, operationId: Number(operationId), replayed };
}
async function resolveArticle(salonId, articleId, q, includeArchived = false) {
  const system = ARTICLES.find(article => article.id === articleId);
  if (system) return system;
  if (!isCustomArticleId(articleId)) return null;
  const { rows } = await q(`SELECT code AS id,title,direction FROM finance_payment_articles
    WHERE salon_id=$1 AND code=$2 AND ($3 OR is_active) FOR SHARE`, [salonId, articleId, includeArchived]);
  return rows[0] || null;
}
async function insertDocument(q, salonId, userId, input, account, article, recipient, signedAmount, requestHash) {
  const def = RECIPIENTS[input.recipientType];
  requestHash ||= createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return (await q(`INSERT INTO finance_manual_documents
      (salon_id,idempotency_key,request_hash,article_code,account_id,account_title,method,recipient_type,
       ${def.column},recipient_name,occurred_at,amount,comment,user_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [salonId,input.idempotencyKey,requestHash,article.id,account.id,account.title,account.method,input.recipientType,
      recipient.id,recipient.name || 'Без имени',input.occurredAt,signedAmount,input.comment,userId])).rows[0];
}
async function create(salonId, userId, body, access) {
  positiveId(salonId); positiveId(userId);
  const input = normalize(body);
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return withTransaction(async client => {
    const q = client.query.bind(client);
    // Serialize only the same tenant/request key. The UNIQUE constraint is the final guard.
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`finance:${salonId}:${input.idempotencyKey}`]);
    const cashboxes = require('./finance-cashboxes');
    await cashboxes.lockTenant(q, salonId);
    await cashboxes.actor(q,salonId,userId,access,'manual');
    cashboxes.assertScope(access,input.accountId,input.occurredAt);
    const existing = (await q('SELECT * FROM finance_manual_documents WHERE salon_id=$1 AND idempotency_key=$2', [salonId, input.idempotencyKey])).rows[0];
    if (existing) {
      if (existing.request_hash !== requestHash) fail('Этот ключ уже использован для другого платежа.', 409, 'idempotency_conflict');
      const op = (await q('SELECT id FROM finance_operations WHERE salon_id=$1 AND manual_document_id=$2', [salonId, existing.id])).rows[0];
      if (!op) fail('Платёж требует проверки целостности.', 409, 'incomplete_document');
      return result(existing, op.id, true);
    }
    const account = await cashboxes.find(salonId, input.accountId, q);
    await cashboxes.assertCanPostAt(q,salonId,account.id,input.occurredAt);
    const def = RECIPIENTS[input.recipientType];
    const recipient = (await q(`SELECT id,name FROM ${def.table} WHERE salon_id=$1 AND id=$2${def.active} FOR SHARE`, [salonId, input.recipientId])).rows[0];
    if (!recipient) fail('Получатель не найден в этом салоне.');
    const article = await resolveArticle(salonId, input.articleId, q);
    if (!article) fail('Статья платежа недоступна в этом салоне.');
    const signedAmount = article.direction === 'expense' ? `-${input.amount}` : input.amount;
    const d = await insertDocument(q, salonId, userId, input, account, article, recipient, signedAmount, requestHash);
    const op = await require('./finance-ops').recordManualPayment(q, d, article.title);
    return result(d, op.id, false);
  });
}
module.exports = { insertDocument, ARTICLES, isCustomArticleId, resolveArticle, FinanceInputError, positiveId, accountId, amountDecimal, operationTime, paymentKey, paymentComment, RECIPIENTS, normalize, accounts, recipients, createCounterparty, create };
