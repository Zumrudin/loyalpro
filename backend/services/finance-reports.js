'use strict';

// Reports read the canonical ledger. No external API or financial mutations.
const {
  db
} = require('../db');
const read = require('./finance-read');
const {
  isCalendarDate,
  todayMsk
} = require('../utils/period');
const LIMIT = 20000;
class ReportInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
function filters(q = {}) {
  const from = q.from === undefined ? todayMsk() : q.from;
  const to = q.to === undefined ? from : q.to;
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to || (Date.parse(to) - Date.parse(from)) / 864e5 >= 366) throw new ReportInputError('Укажите период до 366 дней.');
  const number = (v, fallback, max) => {
    if (v === undefined) return fallback;
    if (typeof v !== 'string' || !/^\d{1,8}$/.test(v) || Number(v) > max) throw new ReportInputError('Некорректная пагинация.');
    return Number(v);
  };
  const group = q.group === undefined ? 'day' : q.group;
  if (!['day', 'month', 'article', 'account', 'method', 'staff', 'position'].includes(group)) throw new ReportInputError('Неизвестная группировка.');
  const key = q.key === undefined ? null : q.key;
  if (key !== null && (typeof key !== 'string' || key.length > 300)) throw new ReportInputError('Некорректная детализация.');
  const limit = number(q.limit, 50, 500);
  if (!limit) throw new ReportInputError('Некорректная пагинация.');
  const ids = name => {
    const v = q[name];
    if (v === undefined || v === '') return [];
    if (typeof v !== 'string' || !/^\d+(,\d+)*$/.test(v) || v.length > 1000) throw new ReportInputError('Некорректный фильтр.');
    const a = v.split(',').map(Number);
    if (a.some(n => !Number.isSafeInteger(n) || n < 1) || a.length > 100) throw new ReportInputError('Некорректный фильтр.');
    return [...new Set(a)];
  };
  const text = (name, allowed) => {
    const v = q[name];
    if (v === undefined || v === '') return null;
    if (typeof v !== 'string' || v.length > 200 || allowed && !allowed.includes(v)) throw new ReportInputError('Некорректный фильтр.');
    return v;
  };
  return {
    from,
    to,
    group,
    key,
    limit,
    offset: number(q.offset, 0, 10000000),
    accounts: ids('accounts'),
    staffIds: ids('staffIds'),
    goodIds: ids('goodIds'),
    serviceIds: ids('serviceIds'),
    method: text('method', ['cash', 'card', 'other', 'bonus']),
    article: text('article'),
    kind: text('kind'),
    documentNumber:text('documentNumber'),
    contents:text('contents'),
    direction: text('direction', ['income', 'expense']),
    month: text('month'),
    category: text('category'),
    goodCategory: text('goodCategory'),
    counterpartyId: ids('counterpartyId')[0] || null
  };
}
const GROUPS = {
  month: "to_char(f.op_date,'YYYY-MM')",
  position: "COALESCE(st.specialization,'Не указана')",
  day: "f.op_date::text",
  article: `COALESCE(d.article_code,CASE
    WHEN NULLIF(x.payload->'expense'->>'id','') IS NOT NULL THEN 'yc-expense:'||(x.payload->'expense'->>'id')
    WHEN rev.expense_id IS NOT NULL THEN 'yc-expense:'||rev.expense_id::text
    ELSE CASE f.kind WHEN 'visit_payment' THEN 'services' WHEN 'goods_sale' THEN 'goods'
      WHEN 'certificate_sale' THEN 'certificate' WHEN 'abonement_sale' THEN 'abonement' ELSE f.kind END END)`,
  account: "COALESCE(f.account_id::text,f.account_title,'Не указана')",
  method: 'f.method',
  staff: "COALESCE(st.id::text,'Не указан')"
};
const likeEscape=value=>value.replace(/[\\%_]/g,c=>'\\'+c);
const restrictedAccess = access => !!access && (access.accounts !== null || access.historyDays !== null);
const money = v => Math.round((Number(v) || 0) * 100) / 100;
function where(salon, f, {
  confirmed = false
} = {}) {
  const params = [salon, f.from, f.to];
  let sql = 'f.salon_id=$1 AND f.op_date BETWEEN $2::date AND $3::date';
  if (confirmed) sql += " AND analytic.amount<>0 AND f.status='confirmed' AND f.method IN ('cash','card','other') AND f.transfer_id IS NULL";
  const add = v => {
    params.push(v);
    return '$' + params.length;
  };
  if (f.key !== null) sql += ' AND ' + GROUPS[f.group] + '=' + add(f.key);
  for (const [ids, col] of [[f.accounts, 'f.account_id'], [f.staffIds, 'st.id']]) if (ids?.length) sql += ' AND ' + col + '=ANY(' + add(ids) + '::bigint[])';
  for (const [v, col] of [[f.method, 'f.method'], [f.article, GROUPS.article], [f.kind, 'f.kind'], [f.counterpartyId, 'd.counterparty_id'], [f.month, GROUPS.month]]) if (v !== null && v !== undefined) sql += ' AND ' + col + '=' + add(v);
  if(f.documentNumber)sql+=' AND '+read.DOCUMENT_SQL+' ILIKE '+add('%'+likeEscape(f.documentNumber)+'%');
  if(f.contents){const term=add('%'+likeEscape(f.contents)+'%');sql+=' AND (EXISTS(SELECT 1 FROM jsonb_array_elements('+read.SERVICES_SQL+') rs WHERE rs->>\'title\' ILIKE '+term+') OR EXISTS(SELECT 1 FROM ('+read.GOODS_SQL+') rg WHERE rg.title ILIKE '+term+'))';}
  if (f.direction) sql += ' AND analytic.amount' + (f.direction === 'income' ? '>0' : '<0');
  if (f.goodIds?.length) sql += ' AND EXISTS (SELECT 1 FROM (' + read.GOODS_SQL + ') rg WHERE rg.id=ANY(' + add(f.goodIds) + '::bigint[]))';
  if (f.serviceIds?.length) sql += ' AND EXISTS (SELECT 1 FROM jsonb_array_elements(' + read.SERVICES_SQL + ') rs WHERE rs->>\'id\'=ANY(' + add(f.serviceIds.map(String)) + '::text[]))';
  if (f.category) sql += ' AND EXISTS (SELECT 1 FROM jsonb_array_elements(' + read.SERVICES_SQL + ') rs JOIN service_catalog cat ON cat.salon_id=f.salon_id AND cat.yclients_id::text=rs->>\'id\' WHERE cat.category_id::text=' + add(f.category) + ')';
  if (f.goodCategory) sql += ' AND EXISTS (SELECT 1 FROM (' + read.GOODS_SQL + ') rg JOIN yclients_goods_catalog cat ON cat.id=rg.id AND cat.salon_id=f.salon_id WHERE cat.category_id::text=' + add(f.goodCategory) + ')';
  if (f.access) {
    const scope = require('./finance-access-policy').sqlScope(f.access, {
      startIndex: params.length + 1
    });
    sql += ' AND (' + scope.where + ')';
    params.push(...scope.params);
  }
  return {
    sql,
    params
  };
}
function mapDocument(r) {
  return {
    id: Number(r.id),
    number: r.document_number,
    date: r.date,
    kind: r.kind,
    method: r.method,
    status: r.status,
    amount: money(r.amount),
    account: r.account_title || '—',
    article: r.article_title || r.kind,
    articleTitle: r.article_title || r.kind,
    recipient: r.recipient_name || '—',
    author: r.user_name || '—',
    comment: r.comment || '',
    visitId: r.yclients_record_id ? Number(r.yclients_record_id) : null,
    staff: r.staff_name || '—',
    items: Array.isArray(r.items) ? r.items : [],
    contents: (Array.isArray(r.items) ? r.items : []).map(i => [i.title, i.quantity == null ? '' : '× ' + i.quantity, i.amount == null ? '' : i.amount + ' ₽'].filter(Boolean).join(' ')).join('; ')
  };
}
async function ledgerDocuments(salon, f, {
  exportAll = false,
  confirmed = false
} = {}) {
  const w = where(salon, f, {
    confirmed
  });
  const [count, rows] = await Promise.all([db.oneOrNone(`SELECT COUNT(*)::int AS total ${read.FROM_SQL} WHERE ${w.sql}`, w.params), db.any(`SELECT f.id,f.op_date::text AS date,f.kind,f.method,f.status,analytic.amount,f.account_title,f.comment,f.yclients_record_id,u.name AS user_name,${read.EXTRA_SELECT}
      ${read.FROM_SQL} WHERE ${w.sql} ORDER BY f.occurred_at DESC,f.id DESC LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`, [...w.params, exportAll ? LIMIT : f.limit, exportAll ? 0 : f.offset])]);
  return {
    rows: rows.map(mapDocument),
    total: Number(count?.total) || 0,
    from: f.from,
    to: f.to
  };
}
async function documents(salon, f, {
  exportAll = false,
  confirmed = false
} = {}) {
  if (confirmed) return ledgerDocuments(salon, f, {
    exportAll,
    confirmed
  });
  // Financial documents and stock documents are distinct records. A paid stock
  // document is represented once, with its own item lines, rather than per tender.
  const w = where(salon, f);
  const params = w.params;
  const add = v => {
    params.push(v);
    return '$' + params.length;
  };
  let stockWhere = "sd.salon_id=$1 AND (sd.doc_date AT TIME ZONE 'Europe/Moscow')::date BETWEEN $2::date AND $3::date";
  if(f.documentNumber)stockWhere+=" AND ('ST-'||sd.id::text) ILIKE "+add('%'+likeEscape(f.documentNumber)+'%');
  if (f.contents) {
    const term = add('%'+likeEscape(f.contents)+'%');
    stockWhere += ` AND (EXISTS(SELECT 1 FROM stock_movements sm JOIN yclients_goods_catalog gc
      ON gc.id=sm.good_row_id AND gc.salon_id=sm.salon_id WHERE sm.salon_id=sd.salon_id
      AND sm.document_id=sd.id AND gc.title ILIKE ${term}) OR EXISTS(SELECT 1 FROM stock_sale_abonements a
      WHERE a.salon_id=sd.salon_id AND a.document_id=sd.id AND a.type_snapshot->>'title' ILIKE ${term}))`;
  }
  if (f.kind==='abonement_sale') stockWhere += " AND sd.kind='sale' AND EXISTS(SELECT 1 FROM stock_sale_abonements a WHERE a.salon_id=sd.salon_id AND a.document_id=sd.id)";
  else if (f.kind==='goods_sale') stockWhere += ` AND sd.kind='sale' AND (
    NOT EXISTS(SELECT 1 FROM stock_sale_abonements a WHERE a.salon_id=sd.salon_id AND a.document_id=sd.id)
    OR EXISTS(SELECT 1 FROM stock_movements sm WHERE sm.salon_id=sd.salon_id AND sm.document_id=sd.id))`;
  else if (f.kind) stockWhere += ' AND sd.kind=' + add(f.kind);
  if (f.staffIds.length) stockWhere += ' AND EXISTS(SELECT 1 FROM staff_members ss WHERE ss.salon_id=sd.salon_id AND ss.yclients_staff_id=sd.master_staff_yc_id AND ss.id=ANY(' + add(f.staffIds) + '::bigint[]))';
  if (f.goodIds.length) stockWhere += ' AND EXISTS(SELECT 1 FROM stock_movements sm WHERE sm.salon_id=sd.salon_id AND sm.document_id=sd.id AND sm.good_row_id=ANY(' + add(f.goodIds) + '::bigint[]))';
  if (restrictedAccess(f.access) || f.accounts.length || f.method || f.article || f.counterpartyId || f.serviceIds.length || f.category) stockWhere += ' AND EXISTS(SELECT 1 ' + read.FROM_SQL + ' WHERE ' + w.sql + ' AND f.stock_document_id=sd.id)';
  if (f.goodCategory) stockWhere += ' AND EXISTS(SELECT 1 FROM stock_movements sm JOIN yclients_goods_catalog gc ON gc.id=sm.good_row_id AND gc.salon_id=sm.salon_id WHERE sm.salon_id=sd.salon_id AND sm.document_id=sd.id AND gc.category_id::text=' + add(f.goodCategory) + ')';
  const ledgerSelect = `SELECT 'OP-'||f.id::text AS row_id,f.id,f.occurred_at AS sort_at,f.op_date::text AS date,f.kind,f.method,f.status,analytic.amount,f.account_title,f.comment,f.yclients_record_id,u.name AS user_name,${read.EXTRA_SELECT}
    ${read.FROM_SQL} WHERE ${w.sql} AND f.stock_document_id IS NULL`;
  const stockSelect = `SELECT 'ST-'||sd.id::text AS row_id,sd.id,sd.doc_date AS sort_at,to_char(sd.doc_date AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS date,sd.kind,NULL::text AS method,sd.status,sd.total_cost AS amount,NULL::text AS account_title,sd.comment,sd.record_id AS yclients_record_id,u.name AS user_name,
    'ST-'||sd.id::text AS document_number,NULL::text AS article_code,sd.kind AS article_title,NULL::text AS recipient_type,sd.client_id AS recipient_id,c.name AS recipient_name,st.id AS staff_id,st.name AS staff_name,NULL::timestamptz AS visit_at,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('type','goods','id',sm.good_row_id,'title',gc.title,'quantity',sm.qty,'amount',sm.cost)) FROM stock_movements sm JOIN yclients_goods_catalog gc ON gc.id=sm.good_row_id AND gc.salon_id=sm.salon_id WHERE sm.salon_id=sd.salon_id AND sm.document_id=sd.id AND sm.deleted_at IS NULL),'[]'::jsonb) || ${read.PASS_ITEMS} AS items
    FROM stock_documents sd LEFT JOIN clients c ON c.salon_id=sd.salon_id AND c.id=sd.client_id LEFT JOIN users u ON u.salon_id=sd.salon_id AND u.id=sd.created_by LEFT JOIN staff_members st ON st.salon_id=sd.salon_id AND st.yclients_staff_id=sd.master_staff_yc_id WHERE ${stockWhere}`;
  const cte = `WITH docs AS (${ledgerSelect} UNION ALL ${stockSelect})`;
  const [count, rows] = await Promise.all([db.oneOrNone(cte + ' SELECT count(*)::int AS total FROM docs', params), db.any(cte + ` SELECT * FROM docs ORDER BY sort_at DESC,row_id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, exportAll ? LIMIT : f.limit, exportAll ? 0 : f.offset])]);
  return {
    rows: rows.map(mapDocument),
    total: Number(count?.total) || 0,
    from: f.from,
    to: f.to
  };
}
async function period(salon, f) {
  const w = where(salon, f, {
    confirmed: true
  });
  const key = GROUPS[f.group];
  const label = f.group === 'staff' ? 'MAX(st.name)' : f.group === 'account' ? 'MAX(f.account_title)' : f.group === 'article' ? `MAX(COALESCE(${read.ARTICLE_SOURCE_SQL},f.title,f.kind))` : key;
  const rows = await db.any(`SELECT ${key} AS key,${label} AS group_title,to_char(f.op_date,'YYYY-MM') AS month,${GROUPS.article} AS article,MAX(COALESCE(${read.ARTICLE_SOURCE_SQL},f.title,f.kind)) AS article_title,COUNT(*)::int AS count,
    COALESCE(SUM(GREATEST(analytic.amount,0)),0) AS income,COALESCE(-SUM(LEAST(analytic.amount,0)),0) AS expense,
    COALESCE(SUM(analytic.amount),0) AS net ${read.FROM_SQL} WHERE ${w.sql} GROUP BY ${key},to_char(f.op_date,'YYYY-MM'),${GROUPS.article} ORDER BY ${key} LIMIT ${LIMIT + 1}`, w.params);
  if (rows.length > LIMIT) throw new ReportInputError('Слишком много строк отчёта. Сократите период или уточните фильтры.', 422);
  const result = rows.map(r => ({
    key: r.key,
    label: r.group_title || r.key,
    month: r.month,
    article: r.article,
    articleTitle: r.article_title || r.article,
    count: Number(r.count),
    income: money(r.income),
    expense: money(r.expense),
    net: money(r.net)
  }));
  const summary = result.reduce((a, r) => ({
    count: a.count + r.count,
    income: money(a.income + r.income),
    expense: money(a.expense + r.expense),
    net: money(a.net + r.net)
  }), {
    count: 0,
    income: 0,
    expense: 0,
    net: 0
  });
  return {
    from: f.from,
    to: f.to,
    group: f.group,
    rows: result,
    summary,
    basis: 'cash',
    note: 'Возврат абонемента уменьшает доход за дату продажи. Остатки касс учитывают выплату в день возврата. Остальные возвраты включены в расход. Бонусы, переводы, очередь и отменённые операции исключены.'
  };
}
async function day(salon, f) {
  const report = await period(salon, f);
  const restricted = restrictedAccess(f.access);
  const records = restricted ? null : await db.oneOrNone(`SELECT COUNT(*)::int AS records,COUNT(DISTINCT NULLIF(raw_payload->'client'->>'id',''))::int AS clients,
    COUNT(*) FILTER(WHERE NULLIF(raw_payload->'client'->>'id','') IS NULL)::int AS anonymous,
    COUNT(*) FILTER(WHERE raw_payload->>'attendance'='1')::int AS completed
    FROM records WHERE salon_id=$1 AND visit_date BETWEEN $2::date AND $3::date AND COALESCE(status,'')<>'deleted' AND COALESCE(raw_payload->>'deleted','false')<>'true'
      AND ($4::bigint[]='{}'::bigint[] OR EXISTS (SELECT 1 FROM staff_members st WHERE st.salon_id=records.salon_id AND st.id=ANY($4::bigint[]) AND st.yclients_staff_id::text=COALESCE(records.raw_payload->>'staff_id',records.staff->>'id')))`, [salon, f.from, f.to, f.staffIds]);
  const w = where(salon, f);
  const payment = await db.oneOrNone(`SELECT
    COUNT(DISTINCT f.client_id) FILTER(WHERE f.status='confirmed' AND analytic.amount<>0)::int AS clients,
    COUNT(DISTINCT f.yclients_record_id) FILTER(WHERE f.status='confirmed')::int AS records,
    COUNT(DISTINCT f.yclients_record_id) FILTER(WHERE f.status='confirmed' AND f.client_id IS NULL)::int AS anonymous,
    COALESCE(SUM(analytic.amount) FILTER(WHERE f.status='confirmed' AND f.method='cash'),0) AS cash,
    COALESCE(SUM(analytic.amount) FILTER(WHERE f.status='confirmed' AND f.method='card'),0) AS card,
    COALESCE(-SUM(analytic.amount) FILTER(WHERE f.status='confirmed' AND f.method='bonus'),0) AS bonus
    ${read.FROM_SQL} WHERE ${w.sql}`, w.params);
  report.metrics = {
    records: Number(records?.records) || 0,
    clients: Number(records?.clients) || 0,
    anonymous: Number(records?.anonymous) || 0,
    completed: Number(records?.completed) || 0,
    cash: money(payment?.cash),
    card: money(payment?.card),
    bonus: money(payment?.bonus)
  };
  if (restricted) {
    report.metrics.clients = Number(payment?.clients) || 0;
    report.metrics.records = Number(payment?.records) || 0;
    report.metrics.anonymous = Number(payment?.anonymous) || 0;
    report.metrics.completed = null;
    report.note += ' Показатели клиентов и записей учитывают только доступные операции; общий остаток филиала скрыт.';
  }
  report.metrics.averagePayment = report.metrics.clients ? money(report.summary.net / report.metrics.clients) : null;
  report.metrics.averageRecord = report.metrics.records ? money(report.summary.net / report.metrics.records) : null;
  report.metrics.openingBalance = null;
  report.metrics.closingBalance = null;
  const bounds = restricted ? null : await db.oneOrNone(`SELECT ${read.branchBalanceSql('$1', "$2::date::timestamp AT TIME ZONE 'Europe/Moscow' - INTERVAL '1 microsecond'", '9223372036854775807::bigint')} AS opening,
    ${read.branchBalanceSql('$1', "($3::date+1)::timestamp AT TIME ZONE 'Europe/Moscow' - INTERVAL '1 microsecond'", '9223372036854775807::bigint')} AS closing`, [salon, f.from, f.to]);
  if (bounds?.opening != null) report.metrics.openingBalance = money(bounds.opening);
  if (bounds?.closing != null) report.metrics.closingBalance = money(bounds.closing);
  const hasSelection = f.accounts.length || f.staffIds.length || f.goodIds.length || f.serviceIds.length || f.method || f.article || f.kind || f.category || f.goodCategory || f.counterpartyId;
  if (!restricted && !hasSelection && f.from === f.to) {
    // Share the journal's overlay-aware calculation, so queued booking edits
    // and unique-client semantics match the journal for an unfiltered day.
    report.journalDaily = await require('./journal/day-summary').load(salon, f.from);
    report.metrics.clients = report.journalDaily.clientCount;
    report.metrics.averagePayment = report.metrics.clients ? money(report.summary.net / report.metrics.clients) : null;
  }
  return report;
}
function csv(rows, columns) {
  const cell = v => {
    let s = String(v ?? '');
    if (/^\s*[=+\-@]/.test(s) && !/^[-+]?\d+(?:\.\d+)?$/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
    return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '\ufeff' + [columns.map(c => cell(c[1])).join(';'), ...rows.map(r => columns.map(c => cell(r[c[0]])).join(';'))].join('\r\n') + '\r\n';
}
async function xlsx(rows, columns, context = {}) {
  const ExcelJS = require('exceljs');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Финансы');
  sheet.columns = columns.map(([key, header]) => ({
    key,
    header,
    width: key === 'article' ? 40 : 23
  }));
  for (const row of rows) sheet.addRow(Object.fromEntries(columns.map(([key]) => [key, row[key] ?? ''])));
  sheet.views = [{
    state: 'frozen',
    ySplit: 1
  }];
  sheet.getRow(1).font = {
    bold: true
  };
  if (context.summary || context.metrics) {
    const totals = book.addWorksheet('Итоги');
    totals.columns = [{
      width: 42
    }, {
      width: 26
    }];
    totals.addRow(['Период', String(context.from || '') + ' — ' + String(context.to || '')]);
    const labels = {
      count: 'Операций',
      income: 'Приход',
      expense: 'Расход',
      net: 'Денежный результат',
      clients: 'Клиентов',
      records: 'Записей',
      anonymous: 'Без клиента',
      completed: 'Состоявшихся записей',
      cash: 'Наличные',
      card: 'Карта',
      bonus: 'Бонусы',
      averagePayment: 'Средняя оплата на клиента',
      averageRecord: 'Средняя оплата на запись',
      openingBalance: 'Остаток на начало (филиал)',
      closingBalance: 'Остаток на конец (филиал)'
    };
    for (const [key, value] of Object.entries({
      ...context.summary,
      ...context.metrics
    })) totals.addRow([labels[key] || key, value == null ? 'Нет данных' : value]);
    if (context.journalDaily) {
      totals.addRow(['Возвраты абонементов', context.journalDaily.abonementRefunds ?? 0]);
      totals.addRow(['Поступили в кассу', context.journalDaily.total ?? 0]);
    }
    if (context.note) totals.addRow(['Примечание', context.note]);
  }
  return book.xlsx.writeBuffer();
}
module.exports = {
  day,
  xlsx,
  filters,
  where,
  documents,
  period,
  csv,
  ReportInputError,
  LIMIT,
  GROUPS
};
