'use strict';
// Pure file decoding/matching: callers supply only the authenticated salon's catalog.
const ExcelJS = require('exceljs');
const { Readable } = require('stream');
const { fail, validateDocument } = require('./model');
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 1000;
const invalid = message => fail(message, 400, 'validation');
const norm = v => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const numeric = v => Number(String(v ?? '').replace(/\s/g, '').replace(',', '.'));
async function parseFile(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) invalid('Выберите файл XLSX или CSV.');
  if (buffer.length > MAX_BYTES) invalid('Размер файла не более 2 МБ.');
  const book = new ExcelJS.Workbook();
  let sheet;
  try {
    if (buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))) {
      // Bound expanded ZIP size before ExcelJS allocates worksheet objects.
      const zip = new (require('pizzip'))(buffer);
      if (!zip.file('xl/workbook.xml') || !zip.file('[Content_Types].xml')) invalid('Ожидается XLSX.');
      const expanded = Object.values(zip.files).reduce((n, f) => n + (f._data?.uncompressedSize || 0), 0);
      if (expanded > 20 * 1024 * 1024) invalid('Слишком большой распакованный файл.');
      await book.xlsx.load(buffer); sheet = book.worksheets[0];
    } else {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, '');
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) invalid('Ожидается XLSX или CSV.');
      const head = text.split(/\r?\n/, 1)[0];
      const delimiter = head.includes(';') ? ';' : ',';
      if (!head.includes(delimiter)) invalid('Ожидается CSV с заголовками.');
      sheet = await book.csv.read(Readable.from([text]), { parserOptions: { delimiter }, map: v => v });
    }
  } catch (e) {
    if (e.code === 'validation') throw e;
    invalid('Не удалось прочитать XLSX или CSV.');
  }
  if (!sheet || sheet.rowCount > MAX_ROWS + 1) invalid('Не более 1000 строк данных.');
  const rows = [];
  for (let n = 1; n <= sheet.rowCount; n++) {
    rows.push(sheet.getRow(n).values.slice(1).map(v => typeof v === 'object' && v !== null ? '' : v));
  }
  return rows;
}
function matchRows(rows, goods) {
  if (rows.length > MAX_ROWS + 1) invalid('Не более 1000 строк данных.');
  const headers = (rows[0] || []).map(norm);
  const col = names => headers.findIndex(h => names.includes(h));
  const cols = { article: col(['артикул']), barcode: col(['штрихкод']), title: col(['наименование', 'товар', 'наименование/товар']),
    price: col(['цена']), qty: col(['количество']), unit: col(['единица']), discount: col(['скидка']) };
  if (cols.price < 0 || cols.qty < 0 || [cols.article, cols.barcode, cols.title].every(i => i < 0)) invalid('Нужны заголовки товара, цены и количества.');
  const indexes = {};
  for (const field of ['article', 'barcode', 'title']) {
    indexes[field] = new Map();
    for (const g of goods) {
      const key = norm(g[field]); if (!key) continue;
      indexes[field].set(key, [...(indexes[field].get(key) || []), g]);
    }
  }
  const lines = [], unmatched = [];
  rows.slice(1).forEach((row, i) => {
    if (!row.some(v => norm(v))) return;
    let matches = [];
    for (const field of ['article', 'barcode', 'title']) {
      matches = indexes[field].get(norm(row[cols[field]])) || [];
      if (matches.length) break;
    }
    const value = String(row[cols.article] || row[cols.barcode] || row[cols.title] || '').slice(0, 255);
    const reject = reason => unmatched.push({ row: i + 2, value, reason });
    if (matches.length !== 1) return reject(matches.length ? 'Найдено несколько товаров.' : 'Товар не найден.');
    const g = matches[0];
    const line = { goodRowId: Number(g.id), title: g.title, unit: g.unit, service_unit: g.service_unit, costPerUnit: numeric(row[cols.price]), qty: numeric(row[cols.qty]),
      unitType: norm(row[cols.unit]) && norm(row[cols.unit]) === norm(g.service_unit) ? 2 : 1,
      discount: cols.discount < 0 ? 0 : numeric(row[cols.discount]) };
    const check = validateDocument({ kind: 'receipt', storageId: 1, docDate: '2000-01-01', lines: [line] }, {
      storages: [{ id: 1 }], goods: new Map([[line.goodRowId, { stockActive: g.stock_active, unitEquals: g.unit_equals }]]) });
    if (check.errors.length || !norm(row[cols.price])) return reject('Некорректная цена, количество, скидка или неактивный товар.');
    lines.push(line);
  });
  return { lines, unmatched };
}
module.exports = { parseFile, matchRows, MAX_BYTES, MAX_ROWS };
