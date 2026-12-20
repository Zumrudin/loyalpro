'use strict';

const { randomUUID } = require('crypto');
const { db } = require('../db');
const { ARTICLES, isCustomArticleId, FinanceInputError, positiveId } = require('./finance-manual');

const COUNTERPARTY_TYPES = { person: 'Физическое лицо', company: 'Юридическое лицо', entrepreneur: 'ИП' };
const PROFILE_FIELDS = { inn: 12, kpp: 9, contact: 200, phone: 50, email: 254, address: 500, comment: 2000 };
const IMPORT_COLUMNS = {
  'название': 'name', 'наименование': 'name', 'тип': 'type', 'инн': 'inn', 'кпп': 'kpp',
  'контактное лицо': 'contact', 'телефон': 'phone', 'email': 'email', 'e-mail': 'email',
  'адрес': 'address', 'комментарий': 'comment',
};
const fail = (message, status, code) => { throw new FinanceInputError(message, status, code); };

function field(value, max, label, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length > max || (required && !value.trim()))
    fail(`Проверьте поле «${label}» (до ${max} символов).`);
  return value.trim();
}
function active(value) {
  if (typeof value !== 'boolean') fail('Проверьте статус.');
  return value;
}
function duplicate(action) {
  return action.catch(error => {
    if (error.code === '23505') fail('Запись с таким названием уже есть.', 409, 'duplicate');
    throw error;
  });
}
function notFound(row) {
  if (!row) fail('Запись не найдена в этом салоне.', 404, 'not_found');
  return row;
}
async function articles(salonId, includeArchived = false) {
  const local = await db.any(`SELECT code AS id,title,direction,comment,is_active AS active
    FROM finance_payment_articles WHERE salon_id=$1 AND ($2 OR is_active) ORDER BY title,code`, [salonId, includeArchived]);
  return [...ARTICLES.map(a => ({ ...a, active: true, system: true })), ...local.map(a => ({ ...a, system: false }))];
}
async function saveArticle(salonId, id, body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Некорректные данные статьи.');
  if (id && ARTICLES.some(a => a.id === id)) fail('Системную статью нельзя изменить.', 409, 'system_article');
  if (id && !isCustomArticleId(id)) fail('Некорректная статья платежа.');
  const result = 'RETURNING code AS id,title,direction,comment,is_active AS active';
  if (id && Object.hasOwn(body, 'active') && Object.keys(body).length === 1) {
    return notFound(await db.oneOrNone(`UPDATE finance_payment_articles SET is_active=$3
      WHERE salon_id=$1 AND code=$2 ${result}`, [salonId, id, active(body.active)]));
  }
  const title = field(body.title, 200, 'Название', true);
  const direction = body.direction;
  const comment = field(body.comment, 2000, 'Комментарий');
  if (!['income', 'expense'].includes(direction)) fail('Выберите тип статьи.');
  if (ARTICLES.some(a => a.title.toLowerCase() === title.toLowerCase() && a.direction === direction))
    fail('Системная статья с таким названием уже есть.', 409, 'duplicate');
  const args = [salonId, id || `custom-${randomUUID()}`, title, direction, comment];
  const query = id
    ? `UPDATE finance_payment_articles SET title=$3,direction=$4,comment=$5 WHERE salon_id=$1 AND code=$2 ${result}`
    : `INSERT INTO finance_payment_articles(salon_id,code,title,direction,comment) VALUES($1,$2,$3,$4,$5) ${result}`;
  return notFound(await duplicate(db.oneOrNone(query, args)));
}
function counterpartyInput(body) {
  const name = field(body.name, 200, 'Название', true);
  const type = body.type;
  if (typeof type !== 'string' || !Object.hasOwn(COUNTERPARTY_TYPES, type)) fail('Выберите тип контрагента.');
  const profile = { type };
  for (const [label, key] of Object.entries(IMPORT_COLUMNS)) {
    if (Object.hasOwn(PROFILE_FIELDS, key) && !Object.hasOwn(profile, key))
      profile[key] = field(body[key], PROFILE_FIELDS[key], label);
  }
  if (profile.inn && !/^(?:\d{10}|\d{12})$/.test(profile.inn)) fail('ИНН должен состоять из 10 или 12 цифр.');
  if (profile.kpp && !/^\d{9}$/.test(profile.kpp)) fail('КПП должен состоять из 9 цифр.');
  if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) fail('Проверьте email.');
  return { name, profile };
}
function mapCounterparty(row) {
  return { ...row.profile, id: Number(row.id), name: row.name, active: row.is_active };
}
async function counterparties(salonId, query = {}) {
  const search = field(query.q, 100, 'Поиск').replace(/[\\%_]/g, '\\$&');
  const offset = query.offset == null || query.offset === '0' ? 0 : positiveId(query.offset);
  const rows = await db.any(`SELECT id,name,profile,is_active FROM finance_counterparties
    WHERE salon_id=$1 AND ($2 OR is_active) AND name ILIKE $3 ESCAPE '\\'
    ORDER BY name,id LIMIT 51 OFFSET $4`, [salonId, query.includeArchived === '1', `%${search}%`, offset]);
  return { rows: rows.slice(0, 50).map(mapCounterparty), nextOffset: rows.length > 50 ? offset + 50 : null };
}
async function saveCounterparty(salonId, id, body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Некорректные данные контрагента.');
  const result = 'RETURNING id,name,profile,is_active';
  if (id) id = positiveId(id);
  if (id && Object.hasOwn(body, 'active') && Object.keys(body).length === 1) {
    return mapCounterparty(notFound(await db.oneOrNone(`UPDATE finance_counterparties SET is_active=$3
      WHERE salon_id=$1 AND id=$2 ${result}`, [salonId, id, active(body.active)])));
  }
  const { name, profile } = counterpartyInput(body);
  const args = id ? [salonId, name, profile, id] : [salonId, name, profile];
  const query = id ? `UPDATE finance_counterparties SET name=$2,profile=$3 WHERE salon_id=$1 AND id=$4 ${result}`
    : `INSERT INTO finance_counterparties(salon_id,name,profile) VALUES($1,$2,$3) ${result}`;
  return mapCounterparty(notFound(await duplicate(db.oneOrNone(query, args))));
}

// Excel puts tabs between cells and quotes cells containing tabs, quotes or line breaks.
function readRange(text) {
  if (typeof text !== 'string' || text.length > 600000) fail('Размер таблицы превышает допустимый.');
  const rows = [];
  let row = [], value = '', quoted = false, closed = false;
  function endCell() {
    row.push(value); value = ''; closed = false;
    if (row.length > 20) fail('В таблице должно быть не больше 20 столбцов.');
  }
  function endRow() {
    endCell();
    rows.push(row); row = [];
    if (rows.length > 501) fail('За один раз можно импортировать до 500 контрагентов.');
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { value += '"'; i++; }
      else if (char === '"') { quoted = false; closed = true; }
      else value += char;
    } else if (char === '\t') endCell();
    else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else if (closed) fail('Проверьте кавычки в ячейках таблицы.');
    else if (char === '"' && !value) quoted = true;
    else value += char;
  }
  if (quoted) fail('Проверьте кавычки в ячейках таблицы.');
  if (row.length || value || closed) endRow();
  return rows;
}
function parseCounterpartyImport(text) {
  const [header = [], ...rows] = readRange(text);
  const columns = header.map(name => {
    const key = name.trim().toLowerCase();
    return Object.hasOwn(IMPORT_COLUMNS, key) ? IMPORT_COLUMNS[key] : null;
  });
  const mappedColumns = columns.filter(Boolean);
  if (!mappedColumns.includes('name') || !mappedColumns.includes('type') || new Set(mappedColumns).size !== mappedColumns.length)
    fail('Первая строка должна содержать уникальные заголовки «Название» и «Тип».');
  const types = Object.fromEntries(Object.entries(COUNTERPARTY_TYPES).map(([id, name]) => [name.toLowerCase(), id]));
  const result = [];
  for (const [index, row] of rows.entries()) {
    if (row.every(value => !value.trim())) continue;
    if (row.length > columns.length) fail(`Строка ${index + 2}. Проверьте число столбцов.`);
    const data = Object.fromEntries(mappedColumns.map(key => [key, row[columns.indexOf(key)] || '']));
    data.type = types[data.type.trim().toLowerCase()] || data.type.trim().toLowerCase();
    try { result.push(counterpartyInput(data)); }
    catch (error) {
      if (error instanceof FinanceInputError) fail(`Строка ${index + 2}. ${error.message}`);
      throw error;
    }
  }
  if (!result.length) fail('Добавьте хотя бы одну строку с данными.');
  return result;
}
async function importCounterparties(salonId, text, preview) {
  const rows = parseCounterpartyImport(text);
  const byName = new Map();
  for (const row of rows) {
    if (!byName.has(row.name)) byName.set(row.name, row);
  }
  const unique = [...byName.values()];
  if (preview === true) return { count: unique.length, duplicates: rows.length - unique.length };
  if (preview !== false) fail('Подтвердите импорт.');
  const inserted = await db.any(`INSERT INTO finance_counterparties(salon_id,name,profile)
    SELECT $1,name,profile FROM jsonb_to_recordset($2::jsonb) AS source(name TEXT,profile JSONB) ORDER BY name
    ON CONFLICT(salon_id,name) DO NOTHING RETURNING id`, [salonId, JSON.stringify(unique)]);
  return { inserted: inserted.length, skipped: rows.length - inserted.length };
}

module.exports = { articles, saveArticle, counterparties, saveCounterparty, parseCounterpartyImport, importCounterparties };
