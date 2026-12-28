'use strict';

const { createHash } = require('crypto');
const { db, withTransaction } = require('../db');
const { isCalendarDate } = require('../utils/period');
const { FinanceInputError, positiveId, accountId, amountDecimal, operationTime, paymentKey, paymentComment, accounts } = require('./finance-manual');
const policy = require('./finance-access-policy');
const { accountBalanceSql, ANALYTICS_JOIN } = require('./finance-read');

const fail = (message, status, code) => { throw new FinanceInputError(message, status, code); };
const missing = () => fail('Касса не найдена.', 404, 'not_found');
const METHODS = ['cash', 'card', 'other'];
const MAX_ID = '9223372036854775807::bigint';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());

async function lockTenant(q, salonId) {
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`finance-cashboxes:${salonId}`]);
}
async function available(salonId, q, { archived = false } = {}) {
  const select = `SELECT b.account_id,b.title,b.method,b.is_active,b.sort_order,b.starts_at,b.opening_amount,
      b.acquiring_percent,b.acquiring_bank,c.id AS acquiring_counterparty_id,c.name AS acquiring_counterparty_name,c.is_active AS acquiring_counterparty_active
    FROM finance_cashboxes b LEFT JOIN finance_counterparties c ON c.salon_id=b.salon_id AND c.id=b.acquiring_counterparty_id
    WHERE b.salon_id=$1`;
  const configured = q ? (await q(select, [salonId])).rows : await db.any(select, [salonId]);
  const existing = await accounts(salonId, q);
  const merged = new Map(existing.map(row => [row.id, { ...row, active: true, order: 0 }]));
  for (const row of configured) {
    const id = Number(row.account_id);
    merged.set(id, { id, title: row.title, method: row.method, active: row.is_active, order: row.sort_order,
      startsAt: row.starts_at, openingAmount: row.opening_amount,
      acquiringPercent: row.acquiring_percent, acquiringBank: row.acquiring_bank,
      acquiringCounterparty: row.acquiring_counterparty_id == null ? null : {
        id: Number(row.acquiring_counterparty_id), name: row.acquiring_counterparty_name, active: row.acquiring_counterparty_active,
      } });
  }
  return [...merged.values()].filter(row => archived || row.active)
    .sort((a,b) => a.order - b.order || a.title.localeCompare(b.title, 'ru') || a.id - b.id);
}
async function find(salonId, id, q) {
  const cashbox = (await available(salonId, q)).find(row => row.id === id);
  if (!cashbox) fail('Касса недоступна в этом салоне.');
  return cashbox;
}
async function assertCanPostAt(q, salonId, id, occurredAt) {
  const { rows: [opening] } = await q(`SELECT GREATEST(
    (SELECT starts_at FROM finance_branch_openings WHERE salon_id=$1),
    (SELECT starts_at FROM finance_cashboxes WHERE salon_id=$1 AND account_id=$2)
  ) AS starts_at`, [salonId,id]);
  if (opening.starts_at && new Date(occurredAt) < new Date(opening.starts_at))
    fail('Дата операции раньше подтверждённого начального остатка.', 409, 'before_opening');
}
function patch(body) {
  const b = body || {};
  if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 200) fail('Название кассы должно содержать от 1 до 200 символов.');
  if (!METHODS.includes(b.method)) fail('Выберите вид кассы.');
  if (b.order != null && (!Number.isInteger(b.order) || Math.abs(b.order) > 999999)) fail('Некорректный порядок кассы.');
  const rate = b.acquiringPercent == null ? null : String(b.acquiringPercent).trim().replace(',', '.') || '0';
  const bank = b.acquiringBank ?? null;
  const bankProvided = Object.hasOwn(b,'acquiringCounterpartyId');
  const bankId = b.acquiringCounterpartyId == null || b.acquiringCounterpartyId === '' ? null : positiveId(b.acquiringCounterpartyId);
  if (rate !== null && (!/^\d{1,3}(?:\.\d{1,4})?$/.test(rate) || Number(rate) > 100)) fail('Ставка эквайринга: от 0 до 100%, до четырёх знаков после запятой.');
  if (bank !== null && (typeof bank !== 'string' || bank.includes('\0') || bank.trim().length > 200)) fail('Название банка: до 200 символов.');
  if (b.method !== 'card' && (Number(rate) > 0 || bank?.trim() || bankId)) fail('Эквайринг можно настроить только для безналичной кассы.');
  return { title: b.title.trim(), method: b.method, order: b.order ?? 0, rate, bank: bank?.trim() ?? null, bankProvided, bankId };
}
async function save(salonId, id, body) {
  const input = patch(body);
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await lockTenant(q, salonId);
    if (id != null && !(await available(salonId, q, { archived: true })).some(row => row.id === id)) missing();
    if (input.bankId != null) {
      const { rows } = await q('SELECT id FROM finance_counterparties WHERE salon_id=$1 AND id=$2 AND is_active FOR SHARE', [salonId,input.bankId]);
      if (!rows.length) fail('Контрагент недоступен для этой кассы.', 409, 'acquiring_counterparty_unavailable');
    }
    const { rows: [saved] } = await q(`INSERT INTO finance_cashboxes(salon_id,account_id,title,method,sort_order,acquiring_percent,acquiring_bank,acquiring_counterparty_id)
      VALUES($1,COALESCE($2::bigint,-nextval('finance_local_cashbox_ids')),$3,$4,$5,COALESCE($6::numeric,0),COALESCE($7,''),$8)
      ON CONFLICT(salon_id,account_id) DO UPDATE SET title=EXCLUDED.title,method=EXCLUDED.method,sort_order=EXCLUDED.sort_order,
        acquiring_percent=CASE WHEN EXCLUDED.method='card' THEN COALESCE($6,finance_cashboxes.acquiring_percent) ELSE 0 END,
        acquiring_bank=CASE WHEN EXCLUDED.method='card' THEN COALESCE($7,finance_cashboxes.acquiring_bank) ELSE '' END,
        acquiring_counterparty_id=CASE WHEN EXCLUDED.method<>'card' THEN NULL
          WHEN $9 THEN EXCLUDED.acquiring_counterparty_id ELSE finance_cashboxes.acquiring_counterparty_id END
      RETURNING account_id`, [salonId,id,input.title,input.method,input.order,input.rate,input.bank,input.bankId,input.bankProvided]);
    return { id: Number(saved.account_id) };
  });
}
async function setActive(salonId, id, active) {
  if (typeof active !== 'boolean') fail('Укажите статус кассы.');
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await lockTenant(q, salonId);
    const current = (await available(salonId, q, { archived: true })).find(row => row.id === id);
    if (!current) missing();
    await q(`INSERT INTO finance_cashboxes(salon_id,account_id,title,method,is_active)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(salon_id,account_id) DO UPDATE SET is_active=EXCLUDED.is_active`,
    [salonId,id,current.title,current.method,active]);
    return { id, active };
  });
}
async function open(salonId, id, body) {
  const { date, amount } = body || {};
  if (typeof date !== 'string' || !isCalendarDate(date) || date < '2000-01-01' || date > today() ||
      typeof amount !== 'string' || !/^-?\d{1,12}(?:\.\d{1,2})?$/.test(amount)) fail('Укажите подтверждённый остаток и дату начала учёта.');
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await lockTenant(q, salonId);
    const cashbox = await find(salonId, id, q);
    const { rowCount } = await q(`INSERT INTO finance_cashboxes(salon_id,account_id,title,method,starts_at,opening_amount)
      VALUES($1,$2,$3,$4,$5::date::timestamp AT TIME ZONE 'Europe/Moscow',$6)
      ON CONFLICT(salon_id,account_id) DO UPDATE SET starts_at=EXCLUDED.starts_at,opening_amount=EXCLUDED.opening_amount
      WHERE finance_cashboxes.starts_at IS NULL`, [salonId,id,cashbox.title,cashbox.method,date,amount]);
    if (!rowCount) fail('Начальный остаток кассы уже задан.', 409, 'opening_exists');
    return { id, date };
  });
}
async function dashboard(salonId, access) {
  const boxes = (await available(salonId, null, { archived: true })).filter(box => !access || policy.canAccessAccount(access,box.id));
  if (access?.historyDays != null) return boxes.map(({ startsAt,openingAmount,...box }) => ({ ...box,balance:null }));
  const balances = await db.any(`SELECT box.account_id,${accountBalanceSql('box.salon_id','box.account_id','NOW()',MAX_ID)} AS balance
    FROM finance_cashboxes box WHERE box.salon_id=$1 AND box.starts_at IS NOT NULL`, [salonId]);
  const byId = new Map(balances.map(row => [Number(row.account_id), row.balance]));
  return boxes.map(box => ({ ...box, balance: byId.get(box.id) ?? null }));
}
async function activity(salonId, id, access) {
  if (access && !policy.canAccessAccount(access,id)) missing();
  if (!(await available(salonId,null,{ archived: true })).some(row => row.id === id)) missing();
  const base = `salon_id=$1 AND account_id=$2 AND method IN ('cash','card','other') AND ($3::date IS NULL OR op_date >= $3::date)`;
  const params = [salonId,id,policy.historyCutoff(access)];
  const [recent, days, articles] = await Promise.all([
    db.any(`SELECT id,occurred_at,title,amount,status FROM finance_operations WHERE ${base}
      ORDER BY occurred_at DESC,id DESC LIMIT 10`, params),
    db.any(`SELECT op_date::text AS date, SUM(amount) FILTER(WHERE amount>0) AS income,
      -SUM(amount) FILTER(WHERE amount<0) AS expense FROM finance_operations WHERE ${base}
      AND status='confirmed' AND op_date BETWEEN (NOW() AT TIME ZONE 'Europe/Moscow')::date - 29
        AND (NOW() AT TIME ZONE 'Europe/Moscow')::date AND occurred_at<=NOW()
      GROUP BY op_date ORDER BY op_date`, params),
    db.any(`SELECT title, SUM(amount) FILTER(WHERE amount>0) AS income,
      -SUM(amount) FILTER(WHERE amount<0) AS expense FROM (
      SELECT COALESCE(NULLIF(x.payload->'expense'->>'title',''),NULLIF(r.expense_title,''),
        CASE f.kind WHEN 'goods_sale' THEN 'Продажа товаров' WHEN 'certificate_sale' THEN 'Продажа сертификатов'
          WHEN 'abonement_sale' THEN 'Продажа абонементов' WHEN 'visit_payment' THEN 'Оказание услуг' ELSE f.title END) AS title,
        analytic.amount FROM finance_operations f ${ANALYTICS_JOIN}
      LEFT JOIN finance_external_operations x ON x.salon_id=f.salon_id AND x.id=f.external_operation_id
      LEFT JOIN revenue_operations r ON r.salon_id=f.salon_id AND r.id=f.revenue_operation_id
      WHERE f.salon_id=$1 AND f.account_id=$2 AND f.method IN ('cash','card','other')
      AND ($3::date IS NULL OR f.op_date >= $3::date)
      AND f.status='confirmed' AND analytic.amount<>0 AND f.transfer_id IS NULL AND f.op_date BETWEEN (NOW() AT TIME ZONE 'Europe/Moscow')::date - 29
        AND (NOW() AT TIME ZONE 'Europe/Moscow')::date AND f.occurred_at<=NOW()
      ) facts GROUP BY title ORDER BY SUM(abs(amount)) DESC, title LIMIT 30`, params),
  ]);
  return { recent, days, articles };
}
function assertScope(access, id, at) {
  const date = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date(at));
  if (!policy.allowsOperation(access,id,date)) fail('Операция недоступна с текущими правами.',403,'forbidden');
}
async function actor(q, salonId, userId, access, action) {
  const roles = policy.can(access,action) ? ['owner',...policy.GRANTABLE_ROLES] : policy.DEFAULT_ROLES;
  const { rowCount } = await q(`SELECT id FROM users WHERE salon_id=$1 AND id=$2
    AND is_active=TRUE AND role=ANY($3::text[]) FOR SHARE`, [salonId,userId,roles]);
  if (!rowCount) fail('Недостаточно прав для операции.', 403, 'forbidden');
}
function transferFields(body) {
  const b = body || {};
  const data = { from: accountId(b.from), to: accountId(b.to), amount: amountDecimal(b.amount),
    occurredAt: operationTime(b.occurredAt), comment: paymentComment(b.comment) };
  if (data.from === data.to) fail('Выберите две разные кассы.');
  return data;
}
async function transfer(salonId, userId, body, access) {
  const data = { ...transferFields(body), idempotencyKey: paymentKey(body?.idempotencyKey) };
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await lockTenant(q, salonId);
    await actor(q, salonId, userId, access, 'transfer');
    for (const id of [data.from,data.to]) assertScope(access,id,data.occurredAt);
    const { rows: [old] } = await q('SELECT id,request_hash FROM finance_transfers WHERE salon_id=$1 AND idempotency_key=$2', [salonId,data.idempotencyKey]);
    if (old) {
      if (old.request_hash !== hash) fail('Этот ключ уже использован для другого перевода.', 409, 'idempotency_conflict');
      return { id: Number(old.id), replayed: true };
    }
    const from = await find(salonId, data.from, q);
    const to = await find(salonId, data.to, q);
    await assertCanPostAt(q,salonId,from.id,data.occurredAt);
    await assertCanPostAt(q,salonId,to.id,data.occurredAt);
    const { rows: [saved] } = await q(`INSERT INTO finance_transfers(salon_id,idempotency_key,request_hash,from_account_id,to_account_id,user_id)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [salonId,data.idempotencyKey,hash,from.id,to.id,userId]);
    await require('./finance-ops').recordCashboxTransfer(q, { salonId, userId, transferId: saved.id, ...data, from, to });
    return { id: Number(saved.id), replayed: false };
  });
}
module.exports = { available, find, lockTenant, assertCanPostAt, save, setActive, open, dashboard, activity, assertScope, actor, transfer, transferFields, accountId, positiveId };
