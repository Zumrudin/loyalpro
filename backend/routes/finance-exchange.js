'use strict';

const {
  createHash
} = require('crypto');
const path = require('path');
const express = require('express');
const ExcelJS = require('exceljs');
const {
  auth
} = require('../middleware/auth');
const {
  db,
  withTransaction
} = require('../db');
const {
  isCalendarDate
} = require('../utils/period');
const {
  createLogger
} = require('../logger');
const financeOps = require('../services/finance-ops');
const financeQuery = () => require('./finance')._test;
const manual = (() => {
  const local = require('./finance-manual');
  return typeof local.normalize === 'function' ? local : require('../services/finance-manual');
})();
const {
  ARTICLES,
  FinanceInputError,
  positiveId,
  normalize,
  accounts
} = manual;
const logger = createLogger('FinanceExchangeAPI');
const router = express.Router();
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 1000;
const MAX_IMPORT_COLUMNS = 30;
const HEADER_SCAN_ROWS = 10;
const PREVIEW_TTL_HOURS = 24;
const EXPORT_LIMIT = 20000;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 200;
const MAX_CELL_TEXT = 32767;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KIND_RU = {
  visit_payment: 'Оплата визита',
  payment_reversal: 'Отмена оплаты',
  bonus_redemption: 'Списание бонусов',
  bonus_accrual: 'Начисление бонусов',
  bonus_adjustment: 'Корректировка бонусов',
  bonus_opening: 'Входящий остаток бонусов',
  goods_sale: 'Продажа товаров',
  certificate_sale: 'Продажа сертификата',
  abonement_sale: 'Продажа абонемента',
  deposit: 'Депозит',
  other_income: 'Прочий приход',
  other_expense: 'Прочий расход',
  manual_income: 'Ручной приход',
  manual_expense: 'Ручной расход'
};
const METHOD_RU = {
  cash: 'Наличные',
  card: 'Карта',
  bonus: 'Бонусы',
  other: 'Другое'
};
const STATUS_RU = {
  queued: 'В очереди',
  sending: 'Передаётся',
  confirmed: 'Проведено',
  cancelled: 'Отменено',
  failed: 'Ошибка'
};
const ORIGIN_RU = {
  journal: 'Журнал',
  yclients: 'YClients',
  loyalpro: 'LoyalPro',
  staff: 'Вручную',
  backfill: 'Перенос истории',
  opening: 'Входящий остаток'
};
const RECIPIENT_SOURCES = Object.freeze({
  counterparty: {
    table: 'finance_counterparties',
    active: ' AND is_active=TRUE',
    column: 'counterparty_id',
    label: 'Контрагент'
  },
  client: {
    table: 'clients',
    active: '',
    column: 'client_id',
    label: 'Клиент'
  },
  staff: {
    table: 'staff_members',
    active: ' AND is_active=TRUE',
    column: 'staff_member_id',
    label: 'Сотрудник'
  }
});
const HEADER_ALIASES = Object.freeze({
  date: ['дата', 'дата операции', 'date', 'op_date'],
  time: ['время', 'время операции', 'time'],
  occurredAt: ['дата и время', 'дата/время', 'дата время', 'datetime', 'occurred_at', 'occurredat'],
  amount: ['сумма', 'сумма операции', 'amount'],
  method: ['способ', 'способ оплаты', 'method'],
  article: ['статья платежа', 'статья', 'article', 'article_id', 'статья платежа id'],
  account: ['касса', 'счет', 'касса id', 'счет id', 'account', 'account_id'],
  recipientType: ['тип получателя', 'тип плательщика', 'recipient_type', 'recipienttype'],
  recipient: ['получатель/плательщик', 'получатель', 'плательщик', 'контрагент', 'recipient', 'recipient_name'],
  recipientId: ['id получателя', 'id контрагента', 'id клиента', 'id сотрудника', 'recipient_id', 'recipientid'],
  externalKey: ['внешний ключ', 'внешний id', 'ключ строки', 'id внешней операции', '№ документа', 'номер документа', 'external_key', 'external_id', 'externalkey'],
  comment: ['комментарий', 'описание', 'назначение платежа', 'comment'],
  clientHint: ['клиент', 'client']
});
const HEADER_PRIORITY = Object.freeze({
  'получатель/плательщик': 2,
  'внешний ключ': 2
});
const IMPORT_COLUMNS = Object.freeze([{
  header: 'Дата',
  key: 'date',
  width: 14
}, {
  header: 'Время',
  key: 'time',
  width: 10
}, {
  header: 'Сумма',
  key: 'amount',
  width: 16
}, {
  header: 'Статья платежа',
  key: 'article',
  width: 28
}, {
  header: 'Касса',
  key: 'account',
  width: 24
}, {
  header: 'Тип получателя',
  key: 'recipientType',
  width: 18
}, {
  header: 'ID получателя',
  key: 'recipientId',
  width: 15
}, {
  header: 'Получатель/Плательщик',
  key: 'recipient',
  width: 30
}, {
  header: 'Внешний ключ',
  key: 'externalKey',
  width: 22
}, {
  header: 'Комментарий',
  key: 'comment',
  width: 36
}]);
class FinanceExchangeError extends Error {
  constructor(message, status = 400, code = 'validation', details = null) {
    super(message);
    this.name = 'FinanceExchangeError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
const fail = (message, status = 400, code = 'validation', details = null) => {
  throw new FinanceExchangeError(message, status, code, details);
};
const sha256 = value => createHash('sha256').update(value).digest('hex');
function rowIdempotencyKey(salonId, batchKey, rowNumber) {
  const hex = sha256(`finance-exchange-row:${salonId}:${batchKey}:${rowNumber}`).slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = (parseInt(hex[16], 16) & 0x3 | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
function sanitizeFilename(name, fallback = 'finance.xlsx') {
  const raw = typeof name === 'string' ? name : '';
  const base = path.basename(raw.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f"']/g, '').trim();
  const cleaned = base.slice(0, 200);
  return cleaned || fallback;
}
function cleanXmlText(value) {
  if (value == null) return '';
  return String(value).replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD]/g, '').slice(0, MAX_CELL_TEXT);
}
function cellValue(cell) {
  if (!cell) return null;
  const v = cell.value;
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(p => p?.text || '').join('');
    if (Object.hasOwn(v, 'result')) return v.result instanceof Date ? v.result : v.result ?? null;
    if (Object.hasOwn(v, 'text')) return v.text;
    return null;
  }
  return v;
}
const isBlank = v => v == null || typeof v === 'string' && v.trim() === '';
const displayText = (v, max = 500) => isBlank(v) ? '' : cleanXmlText(v instanceof Date ? v.toISOString() : String(v)).trim().slice(0, max);
const normalizeHeader = v => displayText(v, 200).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').replace(/\*+$/, '').trim();
function mapHeaders(values) {
  const found = new Map();
  const seen = new Map();
  for (let col = 1; col <= Math.min(values.length, MAX_IMPORT_COLUMNS + 5); col++) {
    const raw = values[col];
    if (isBlank(raw)) continue;
    const norm = normalizeHeader(raw);
    let field = null;
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(norm)) {
        field = key;
        break;
      }
    }
    if (!field) continue;
    const priority = HEADER_PRIORITY[norm] || 1;
    if (seen.has(field)) {
      if (seen.get(field).priority >= priority) {
        if (seen.get(field).priority === priority) fail(`Дублируется колонка «${norm}» в заголовке файла.`);
        continue;
      }
    }
    seen.set(field, {
      col,
      priority
    });
    found.set(field, col);
  }
  const missing = [];
  if (!found.has('date') && !found.has('occurredAt')) missing.push('Дата');
  if (!found.has('amount')) missing.push('Сумма');
  if (!found.has('account')) missing.push('Касса');
  return {
    columns: Object.fromEntries(found),
    missing
  };
}
function pad2(n) {
  return String(n).padStart(2, '0');
}
function excelSerialToDate(serial, date1904 = false) {
  if (!Number.isFinite(serial)) return null;
  const wholeDays = Math.floor(serial);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(epoch + wholeDays * 86400000);
  return Number.isNaN(d.getTime()) ? null : d;
}
function parseTimePart(value) {
  if (isBlank(value)) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${pad2(value.getUTCHours())}:${pad2(value.getUTCMinutes())}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value >= 1) return null;
    const mins = Math.min(1439, Math.floor(value * 1440 + 1e-8));
    return `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`;
  }
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || m[3] != null && Number(m[3]) > 59) return null;
  return `${pad2(Number(m[1]))}:${m[2]}`;
}
function parseDatePart(value, date1904 = false) {
  if (isBlank(value)) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const iso = `${value.getUTCFullYear()}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())}`;
    return isCalendarDate(iso) ? {
      date: iso,
      time: null,
      hasTime: false
    } : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < (date1904 ? 0 : 1) || value > 2958465) return null;
    const d = excelSerialToDate(value, date1904);
    if (!d) return null;
    const iso = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    return isCalendarDate(iso) ? {
      date: iso,
      time: null,
      hasTime: false
    } : null;
  }
  const s = String(value).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{1,2}:\d{2}(?::\d{2})?)(?:\+03:00)?)?$/);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}`;
    if (!isCalendarDate(iso)) return null;
    return {
      date: iso,
      time: m[4] ? parseTimePart(m[4]) : null,
      hasTime: Boolean(m[4])
    };
  }
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?$/);
  if (m) {
    const iso = `${m[3]}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
    if (!isCalendarDate(iso)) return null;
    return {
      date: iso,
      time: m[4] ? parseTimePart(m[4]) : null,
      hasTime: Boolean(m[4])
    };
  }
  return null;
}
function parseDateTime(dateRaw, timeRaw, combinedRaw, date1904 = false) {
  let date = null;
  let time = null;
  if (!isBlank(combinedRaw)) {
    if (combinedRaw instanceof Date) {
      date = parseDatePart(combinedRaw, date1904)?.date || null;
      time = parseTimePart(combinedRaw);
    } else if (typeof combinedRaw === 'number') {
      date = parseDatePart(combinedRaw, date1904)?.date || null;
      const frac = combinedRaw - Math.floor(combinedRaw);
      if (frac > 1e-9) time = parseTimePart(Math.min(frac, 0.999999999));
    } else {
      const parsed = parseDatePart(combinedRaw, date1904);
      if (parsed) {
        date = parsed.date;
        if (parsed.hasTime && !parsed.time) return {
          error: 'Некорректное время в колонке «Дата и время».'
        };
        time = parsed.time;
      }
    }
  } else {
    const parsed = parseDatePart(dateRaw, date1904);
    if (parsed) {
      date = parsed.date;
      if (parsed.hasTime && !parsed.time) return {
        error: 'Некорректное время в колонке «Дата».'
      };
      time = parsed.time;
    }
    if (!isBlank(timeRaw)) {
      const t = parseTimePart(timeRaw);
      if (!t) return {
        error: 'Время должно быть в формате ЧЧ:ММ (например, 14:30).'
      };
      time = t;
    }
  }
  if (!date) return {
    error: 'Укажите дату в формате ГГГГ-ММ-ДД или ДД.ММ.ГГГГ (или датой Excel).'
  };
  if (!time) time = '12:00';
  const occurredAt = `${date}T${time}:00+03:00`;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+03:00$/.test(occurredAt) || !isCalendarDate(date) || Number(time.slice(0, 2)) > 23 || Number(time.slice(3, 5)) > 59) {
    return {
      error: 'Некорректные дата или время по Москве.'
    };
  }
  if (date.slice(0, 4) < '2000' || date.slice(0, 4) > '2100') return {
    error: 'Дата операции должна быть между 2000 и 2100 годом.'
  };
  return {
    date,
    time,
    occurredAt
  };
}
function parseAmount(value) {
  if (isBlank(value)) return {
    error: 'Укажите сумму операции.'
  };
  let raw = value;
  if (typeof value === 'string') {
    let s = value.trim().replace(/\u00a0/g, ' ');
    s = s.replace(/\s*(?:₽|руб\.?|RUB)\s*$/i, '').trim();
    if (/^[+-]?\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(s)) s = s.replace(/ /g, '');
    if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(s)) return {
      error: `Сумма «${displayText(value, 60)}» не является числом.`
    };
    raw = s;
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') return {
    error: 'Некорректный формат суммы.'
  };
  const n = Number(String(raw).replace(',', '.'));
  if (!Number.isFinite(n) || n === 0) return {
    error: 'Сумма должна быть отлична от нуля.'
  };
  const abs = Math.abs(n);
  const kop = Math.round(abs * 100);
  if (Math.abs(abs - kop / 100) > 1e-9) return {
    error: 'Сумма: не больше двух знаков после запятой.'
  };
  try {
    return {
      amount: manual.amountDecimal((kop / 100).toFixed(2)),
      negative: n < 0
    };
  } catch (e) {
    return {
      error: e instanceof FinanceInputError ? e.message : 'Сумма вне допустимого диапазона.'
    };
  }
}
function parseArticle(value, negative) {
  const text = displayText(value, 200);
  if (!text) {
    const article = ARTICLES.find(a => a.id === (negative ? 'other_expense' : 'other_income'));
    return {
      article,
      inferred: true
    };
  }
  const norm = text.toLowerCase().replace(/ё/g, 'е');
  const matches = ARTICLES.filter(a => a.id.toLowerCase() === norm || a.title.toLowerCase().replace(/ё/g, 'е') === norm);
  if (!matches.length) return {
    error: `Статья платежа «${text}» не найдена. Скачайте шаблон со списком статей.`
  };
  if (negative && matches[0].direction === 'income') {
    return {
      error: `Отрицательная сумма не подходит к приходной статье «${matches[0].title}». Укажите расходную статью или положительную сумму.`
    };
  }
  return {
    article: matches[0],
    inferred: false
  };
}
function parseRecipientType(value) {
  const s = displayText(value, 60).toLowerCase().replace(/ё/g, 'е');
  if (!s) return {
    type: null
  };
  if (['counterparty', 'контрагент', 'поставщик'].includes(s)) return {
    type: 'counterparty'
  };
  if (['client', 'клиент'].includes(s)) return {
    type: 'client'
  };
  if (['staff', 'сотрудник', 'мастер'].includes(s)) return {
    type: 'staff'
  };
  return {
    error: 'Тип получателя: укажите «Контрагент», «Клиент» или «Сотрудник».'
  };
}
function parsePositiveId(value) {
  if (isBlank(value)) return null;
  const s = String(value).trim().replace(/^id\s*:\s*/i, '');
  if (!/^[1-9]\d{0,14}$/.test(s) || !Number.isSafeInteger(Number(s))) return undefined;
  return Number(s);
}
function parseRecipient(type, idRaw, nameRaw) {
  const explicitId = parsePositiveId(idRaw);
  if (explicitId === undefined) return {
    error: 'ID получателя должен быть положительным целым числом.'
  };
  const name = displayText(nameRaw, 200);
  const embeddedId = /^(?:id\s*:\s*)?\d+$/i.test(name) ? parsePositiveId(name) : null;
  if (embeddedId === undefined) return {
    error: 'Некорректный ID получателя.'
  };
  const id = explicitId || embeddedId;
  if (!id && !name) return {
    error: 'Укажите получателя/плательщика (ID или название) или оставьте тип получателя пустым для автопоиска.'
  };
  if (!type && id) return {
    error: 'При указании ID получателя выберите его тип: Контрагент, Клиент или Сотрудник.'
  };
  return {
    id,
    name: id ? '' : name
  };
}
function resolveAccount(raw, salonAccounts) {
  if (isBlank(raw)) return {
    error: 'Укажите кассу (название или ID).'
  };
  const text = displayText(raw, 200);
  const id = /^(?:id\s*:\s*)?\d+$/i.test(text) ? parsePositiveId(text) : null;
  if (id === undefined) return {
    error: 'Некорректный ID кассы.'
  };
  if (id) {
    const byId = salonAccounts.find(a => a.id === id);
    return byId ? {
      account: byId
    } : {
      error: `Касса с ID ${id} недоступна в этом салоне.`
    };
  }
  const norm = text.toLowerCase().replace(/ё/g, 'е');
  const matches = salonAccounts.filter(a => a.title.trim().toLowerCase().replace(/ё/g, 'е') === norm);
  if (!matches.length) return {
    error: `Касса «${text}» не найдена в этом салоне.`
  };
  if (matches.length > 1) return {
    error: `Несколько касс с названием «${text}». Укажите ID кассы из листа «Справочники».`
  };
  return {
    account: matches[0]
  };
}
function computeRowHash(normalized, externalKey, source = {}) {
  const identity = externalKey ? ['ext', externalKey] : ['file-row', source.fileHash, source.rowNumber];
  return sha256(JSON.stringify(identity));
}
async function parseWorkbookRows(workbook, context) {
  const sheets = Array.isArray(workbook.worksheets) ? workbook.worksheets : [];
  if (!sheets.length) fail('В книге Excel нет ни одного листа.');
  const ws = sheets.find(s => s.name === 'Операции') || sheets[0];
  const date1904 = workbook.properties?.date1904 === true || workbook.date1904 === true;
  let headerRowNumber = 0;
  let headerMap = null;
  for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, ws.rowCount); r++) {
    const row = ws.getRow(r);
    if (!row) continue;
    const values = [];
    for (let c = 1; c <= Math.min(ws.columnCount || MAX_IMPORT_COLUMNS, MAX_IMPORT_COLUMNS + 5); c++) values[c] = cellValue(row.getCell(c));
    const mapped = mapHeaders(values);
    if (!mapped.missing.length) {
      if (Object.values(mapped.columns).some(col => col > MAX_IMPORT_COLUMNS)) {
        fail(`Слишком много колонок: максимум ${MAX_IMPORT_COLUMNS}.`);
      }
      headerRowNumber = r;
      headerMap = mapped.columns;
      break;
    }
  }
  if (!headerRowNumber) {
    fail('Не найдена строка заголовков с колонками «Дата», «Сумма», «Касса» в первых 10 строках. Скачайте шаблон импорта.');
  }
  const rawRows = [];
  ws.eachRow({
    includeEmpty: false
  }, (row, rowNumber) => {
    if (rowNumber <= headerRowNumber) return;
    const cells = {};
    let hasData = false;
    for (const [field, col] of Object.entries(headerMap)) {
      const v = cellValue(row.getCell(col));
      cells[field] = v;
      if (!isBlank(v)) hasData = true;
    }
    if (!hasData) return;
    if (rawRows.length >= MAX_IMPORT_ROWS) fail(`В одном файле допускается не больше ${MAX_IMPORT_ROWS} строк операций.`, 422, 'too_many_rows');
    rawRows.push({
      rowNumber,
      cells
    });
  });
  if (!rawRows.length) fail('В файле нет ни одной строки с операциями.', 422, 'empty_file');
  const salonAccounts = context.accounts;
  const accountMap = new Map(salonAccounts.map(a => [a.id, a]));
  const parsed = rawRows.map(({
    rowNumber,
    cells
  }) => {
    const errors = [];
    const warnings = [];
    const methodText = displayText(cells.method, 40).toLowerCase();
    if (methodText === 'бонусы' || methodText === 'bonus') {
      errors.push('Бонусные операции нельзя импортировать как денежный платёж.');
    }
    const dt = parseDateTime(cells.date, cells.time, cells.occurredAt, date1904);
    if (dt.error) errors.push(dt.error);
    const amt = parseAmount(cells.amount);
    if (amt.error) errors.push(amt.error);
    const art = amt.error ? {} : parseArticle(cells.article, amt.negative);
    if (art.error) errors.push(art.error);else if (art.inferred) warnings.push(`Статья не указана — выбрана «${art.article.title}».`);
    const acc = resolveAccount(cells.account, salonAccounts);
    if (acc.error) errors.push(acc.error);
    const rt = parseRecipientType(cells.recipientType);
    if (rt.error) errors.push(rt.error);
    let recipientType = rt.type;
    if (!recipientType && !isBlank(cells.clientHint) && displayText(cells.clientHint) === displayText(cells.recipient)) {
      recipientType = 'client';
    }
    const rec = parseRecipient(recipientType, cells.recipientId, cells.recipient);
    if (rec.error) errors.push(rec.error);
    const comment = displayText(cells.comment, 2100);
    if (comment.length > 2000) errors.push('Комментарий: не больше 2000 символов.');
    const externalKey = displayText(cells.externalKey, 220) || null;
    if (externalKey && externalKey.length > 200) errors.push('Внешний ключ: не больше 200 символов.');
    const input = {
      date: dt.date || displayText(cells.date || cells.occurredAt, 40),
      time: dt.time || displayText(cells.time, 20),
      amount: displayText(cells.amount, 40),
      article: art.article?.title || displayText(cells.article, 120),
      account: acc.account?.title || displayText(cells.account, 120),
      recipientType: recipientType || '',
      recipient: rec.name || displayText(cells.recipient, 200),
      recipientId: rec.id || null,
      externalKey,
      comment: comment.slice(0, 2000)
    };
    return {
      rowNumber,
      errors,
      warnings,
      input,
      externalKey,
      recipientType,
      recipientRef: rec.error ? null : rec,
      draft: !errors.length ? {
        occurredAt: dt.occurredAt,
        amount: amt.amount,
        accountId: acc.account.id,
        articleId: art.article.id,
        comment: input.comment
      } : null
    };
  });
  const recipientLookups = await loadRecipientLookups(context.query, context.salonId, parsed);
  for (const item of parsed) {
    if (item.errors.length || !item.draft) continue;
    const rec = resolveRecipientLookup(item.recipientType, item.recipientRef, recipientLookups);
    if (rec.error) {
      item.errors.push(rec.error);
      item.draft = null;
      continue;
    }
    const resolvedType = item.recipientType || rec.type;
    item.recipientType = resolvedType;
    item.input.recipientType = resolvedType;
    item.input.recipient = rec.name;
    item.input.recipientId = rec.id;
    try {
      const check = normalize({
        idempotencyKey: rowIdempotencyKey(context.salonId, '00000000-0000-4000-8000-000000000000', item.rowNumber),
        articleId: item.draft.articleId,
        accountId: item.draft.accountId,
        recipientType: resolvedType,
        recipientId: rec.id,
        occurredAt: `${item.input.date}T${item.input.time}:00+03:00`,
        amount: item.draft.amount,
        comment: item.draft.comment
      });
      const article = ARTICLES.find(a => a.id === check.articleId);
      item.normalized = {
        occurredAt: check.occurredAt,
        date: item.input.date,
        time: item.input.time,
        amount: check.amount,
        accountId: check.accountId,
        accountTitle: accountMap.get(check.accountId)?.title || item.input.account,
        articleId: article.id,
        articleTitle: article.title,
        direction: article.direction,
        recipientType: check.recipientType,
        recipientId: check.recipientId,
        recipientName: rec.name,
        comment: check.comment
      };
      item.rowHash = computeRowHash(item.normalized, item.externalKey, {
        fileHash: context.fileHash,
        rowNumber: item.rowNumber
      });
    } catch (e) {
      if (!(e instanceof FinanceInputError)) throw e;
      item.errors.push(e.message);
      item.draft = null;
    }
  }
  const refs = await collectExistingReferences(context.query, context.salonId, parsed);
  const seenHashes = new Map();
  const rows = parsed.map(item => {
    const {
      rowNumber,
      errors,
      warnings,
      input,
      externalKey,
      normalized = null,
      rowHash = null
    } = item;
    let status = errors.length ? 'error' : 'ok';
    let duplicateOf = null;
    if (!errors.length && rowHash) {
      if (seenHashes.has(rowHash)) {
        status = 'duplicate';
        duplicateOf = `строка ${seenHashes.get(rowHash)} этого файла`;
      } else {
        seenHashes.set(rowHash, rowNumber);
        const prior = refs.existingRows.get(rowHash) || (externalKey ? refs.existingExternalKeys.get(externalKey) : null);
        if (prior) {
          status = 'duplicate';
          duplicateOf = `импорт №${prior.importId}, строка ${prior.rowNumber}`;
        } else {
          const existingDoc = matchExistingDocument(externalKey, refs.existingDocIds, refs.existingOpIds);
          if (existingDoc) {
            status = 'duplicate';
            duplicateOf = existingDoc;
          }
        }
      }
    }
    return {
      rowNumber,
      status,
      errors,
      warnings,
      duplicateOf,
      rowHash,
      externalKey,
      input,
      recipientType: item.recipientType || null,
      normalized
    };
  });
  const counts = {
    total: rows.length,
    ok: rows.filter(r => r.status === 'ok').length,
    duplicates: rows.filter(r => r.status === 'duplicate').length,
    errors: rows.filter(r => r.status === 'error').length
  };
  const rowsHash = sha256(JSON.stringify(rows.filter(r => r.status === 'ok').map(r => [r.rowNumber, r.rowHash, r.normalized])));
  return {
    sheetName: ws.name,
    headerRow: headerRowNumber,
    rows,
    counts,
    rowsHash
  };
}
function matchExistingDocument(externalKey, docIds, opIds) {
  if (!externalKey) return null;
  let m = externalKey.trim().match(/^LP-(\d{1,15})$/i);
  if (m && docIds.has(Number(m[1]))) return `документ LP-${Number(m[1])} уже в журнале`;
  m = externalKey.trim().match(/^OP-(\d{1,15})$/i);
  if (m && opIds.has(Number(m[1]))) return `операция OP-${Number(m[1])} уже в журнале`;
  return null;
}
async function loadRecipientLookups(q, salonId, parsed) {
  const ids = {
    counterparty: new Set(),
    client: new Set(),
    staff: new Set()
  };
  const names = {
    counterparty: new Set(),
    client: new Set(),
    staff: new Set()
  };
  for (const item of parsed) {
    if (item.errors.length || !item.recipientRef) continue;
    if (item.recipientType) {
      if (item.recipientRef.id) ids[item.recipientType].add(item.recipientRef.id);else names[item.recipientType].add(item.recipientRef.name.trim().toLowerCase());
    } else if (item.recipientRef.name) {
      const n = item.recipientRef.name.trim().toLowerCase();
      for (const type of Object.keys(RECIPIENT_SOURCES)) names[type].add(n);
    }
  }
  const byId = new Map();
  const byName = new Map();
  await Promise.all(Object.entries(RECIPIENT_SOURCES).map(async ([type, def]) => {
    const typeIds = [...ids[type]];
    const typeNames = [...names[type]];
    if (!typeIds.length && !typeNames.length) return;
    const params = [salonId];
    const conds = [];
    if (typeIds.length) {
      params.push(typeIds);
      conds.push(`id = ANY($${params.length}::bigint[])`);
    }
    if (typeNames.length) {
      params.push(typeNames);
      conds.push(`lower(btrim(name)) = ANY($${params.length}::text[])`);
    }
    const rows = (await q(`SELECT id, name FROM ${def.table} WHERE salon_id=$1${def.active} AND (${conds.join(' OR ')}) LIMIT 5000`, params)).rows;
    for (const r of rows) {
      const id = Number(r.id);
      const name = String(r.name || 'Без имени');
      byId.set(`${type}:${id}`, {
        id,
        name
      });
      const key = `${type}:${name.trim().toLowerCase()}`;
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push({
        id,
        name
      });
    }
  }));
  return {
    byId,
    byName
  };
}
function resolveRecipientLookup(type, ref, lookups) {
  if (type) {
    if (ref.id) {
      const found = lookups.byId.get(`${type}:${ref.id}`);
      return found ? {
        id: found.id,
        name: found.name
      } : {
        error: `${RECIPIENT_SOURCES[type].label} с ID ${ref.id} не найден или архивирован в этом салоне.`
      };
    }
    const list = lookups.byName.get(`${type}:${ref.name.trim().toLowerCase()}`) || [];
    if (!list.length) return {
      error: `${RECIPIENT_SOURCES[type].label} «${ref.name}» не найден в этом салоне.`
    };
    if (list.length > 1) return {
      error: `Несколько записей «${ref.name}» (${RECIPIENT_SOURCES[type].label}). Укажите ID получателя.`
    };
    return {
      id: list[0].id,
      name: list[0].name
    };
  }
  const matches = [];
  for (const t of Object.keys(RECIPIENT_SOURCES)) {
    const list = lookups.byName.get(`${t}:${ref.name.trim().toLowerCase()}`) || [];
    for (const m of list) matches.push({
      ...m,
      type: t
    });
  }
  if (!matches.length) return {
    error: `Получатель «${ref.name}» не найден среди контрагентов, клиентов и сотрудников салона.`
  };
  if (matches.length > 1) return {
    error: `Получатель «${ref.name}» найден в нескольких справочниках. Укажите тип получателя или ID.`
  };
  return {
    id: matches[0].id,
    name: matches[0].name,
    type: matches[0].type
  };
}
async function collectExistingReferences(q, salonId, parsed) {
  const externalKeys = new Set();
  const hashes = new Set();
  const docIds = new Set();
  const opIds = new Set();
  for (const item of parsed) {
    if (!item.normalized || !item.rowHash) continue;
    hashes.add(item.rowHash);
    if (item.externalKey) {
      externalKeys.add(item.externalKey);
      const m = item.externalKey.trim().match(/^(LP|OP)-(\d{1,15})$/i);
      if (m) (m[1].toUpperCase() === 'LP' ? docIds : opIds).add(Number(m[2]));
    }
  }
  const existingRows = new Map();
  const existingExternalKeys = new Map();
  const keys = [...externalKeys];
  const hashList = [...hashes];
  const [byExt, byHash, docs, ops] = await Promise.all([keys.length ? q(`SELECT external_key, import_id, row_number FROM finance_exchange_rows
      WHERE salon_id=$1 AND external_key = ANY($2::text[])`, [salonId, keys]) : {
    rows: []
  }, hashList.length ? q(`SELECT row_hash, import_id, row_number FROM finance_exchange_rows
      WHERE salon_id=$1 AND row_hash = ANY($2::text[])`, [salonId, hashList]) : {
    rows: []
  }, docIds.size ? q('SELECT id FROM finance_manual_documents WHERE salon_id=$1 AND id = ANY($2::bigint[])', [salonId, [...docIds]]) : {
    rows: []
  }, opIds.size ? q('SELECT id FROM finance_operations WHERE salon_id=$1 AND id = ANY($2::bigint[])', [salonId, [...opIds]]) : {
    rows: []
  }]);
  for (const r of byExt.rows) {
    if (r.external_key) existingExternalKeys.set(r.external_key, {
      importId: Number(r.import_id),
      rowNumber: Number(r.row_number)
    });
  }
  for (const r of byHash.rows) existingRows.set(r.row_hash, {
    importId: Number(r.import_id),
    rowNumber: Number(r.row_number)
  });
  const existingDocIds = new Set(docs.rows.map(r => Number(r.id)));
  const existingOpIds = new Set(ops.rows.map(r => Number(r.id)));
  return {
    existingRows,
    existingExternalKeys,
    existingDocIds,
    existingOpIds
  };
}
async function previewImport({
  salonId,
  userId,
  filename,
  buffer
}) {
  positiveId(salonId);
  positiveId(userId);
  if (!Buffer.isBuffer(buffer) || !buffer.length) fail('Загрузите непустой файл Excel (.xlsx).');
  if (buffer.length > MAX_FILE_BYTES) fail(`Файл больше ${MAX_FILE_BYTES / 1024 / 1024} МБ.`, 413, 'file_too_large');
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    fail('Файл не является книгой Excel (.xlsx). Сохраните таблицу в формате XLSX.', 400, 'invalid_xlsx');
  }
  const workbook = new ExcelJS.Workbook();
  try {
    require('../services/finance-xlsx-bounds').validateXlsx(buffer);
    await workbook.xlsx.load(buffer);
  } catch (_) {
    fail('Не удалось прочитать книгу Excel: файл повреждён или защищён паролем.', 400, 'invalid_xlsx');
  }
  const salonAccounts = await require('../services/finance-cashboxes').available(salonId);
  if (!salonAccounts.length) fail('В салоне нет доступных касс. Сначала синхронизируйте справочник касс.', 409, 'no_accounts');
  const context = {
    salonId,
    fileHash: sha256(buffer),
    query: (text, params) => db.any(text, params).then(rows => ({
      rows
    })),
    accounts: salonAccounts
  };
  const parsed = await parseWorkbookRows(workbook, context);
  const safeName = sanitizeFilename(filename, 'import.xlsx');
  const fileHash = sha256(buffer);
  const saved = await db.oneOrNone(`INSERT INTO finance_exchange_files
    (salon_id, user_id, direction, kind, filename, mime_type, size_bytes, sha256, status,
     filters, row_count, ok_count, duplicate_count, error_count, preview_rows, content, expires_at)
    VALUES ($1,$2,'import','operations',$3,$4,$5,$6,'previewed',$7,$8,$9,$10,$11,$12,$13,NOW() + ($14::int * INTERVAL '1 hour'))
    RETURNING id, created_at, expires_at`, [salonId, userId, safeName, XLSX_MIME, buffer.length, fileHash, {
    sheetName: parsed.sheetName,
    headerRow: parsed.headerRow,
    rowsHash: parsed.rowsHash
  }, parsed.counts.total, parsed.counts.ok, parsed.counts.duplicates, parsed.counts.errors, JSON.stringify(parsed.rows), buffer, PREVIEW_TTL_HOURS]);
  return {
    fileId: Number(saved.id),
    filename: safeName,
    sha256: fileHash,
    sheetName: parsed.sheetName,
    createdAt: saved.created_at,
    expiresAt: saved.expires_at,
    ...parsed.counts,
    canCommit: parsed.counts.ok > 0 && parsed.counts.errors === 0,
    rows: parsed.rows
  };
}
function mapExchangeRow(row, index) {
  const key = rowIdempotencyKey(row.salonId, row.batchKey, row.rowNumber);
  return {
    idempotencyKey: key,
    requestHash: sha256(JSON.stringify({
      batchKey: row.batchKey,
      rowNumber: row.rowNumber,
      normalized: row.normalized
    })),
    article: ARTICLES.find(a => a.id === row.normalized.articleId),
    normalized: row.normalized,
    rowNumber: row.rowNumber,
    rowHash: row.rowHash,
    externalKey: row.externalKey,
    index
  };
}
async function commitImport({
  salonId,
  userId,
  fileId,
  idempotencyKey,
  access
}) {
  positiveId(salonId);
  positiveId(userId);
  positiveId(fileId);
  if (typeof idempotencyKey !== 'string' || !UUID_RE.test(idempotencyKey)) fail('Некорректный ключ сохранения.');
  const batchKey = idempotencyKey.toLowerCase();
  try {
    return await withTransaction(async client => {
      const q = client.query.bind(client);
      await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`finance-exchange:${salonId}:${batchKey}`]);
      const file = (await q(`SELECT * FROM finance_exchange_files
        WHERE id=$1 AND salon_id=$2 AND user_id=$3 AND direction='import' AND deleted_at IS NULL FOR UPDATE`, [fileId, salonId, userId])).rows[0];
      if (!file) fail('Файл не найден в вашей истории.', 404, 'not_found');
      const requestHash = sha256(JSON.stringify({
        fileId: Number(file.id),
        sha256: file.sha256
      }));
      const prior = (await q('SELECT request_hash, result FROM finance_exchange_imports WHERE salon_id=$1 AND idempotency_key=$2', [salonId, batchKey])).rows[0];
      if (prior) {
        if (prior.request_hash !== requestHash) fail('Этот ключ уже использован для другого импорта.', 409, 'idempotency_conflict');
        return {
          ...prior.result,
          replayed: true
        };
      }
      if (file.status === 'committed') {
        const existing = (await q('SELECT id, committed_at FROM finance_exchange_imports WHERE salon_id=$1 AND file_id=$2', [salonId, file.id])).rows[0];
        fail('Этот файл уже импортирован ранее.', 409, 'already_committed', {
          importId: existing ? Number(existing.id) : null
        });
      }
      if (file.status !== 'previewed') fail('Предпросмотр недействителен. Загрузите файл заново.', 409, 'invalid_state');
      if (file.expires_at && new Date(file.expires_at).getTime() <= Date.now()) {
        await q("UPDATE finance_exchange_files SET status='expired', preview_rows=NULL WHERE id=$1 AND salon_id=$2", [file.id, salonId]);
        fail('Срок предпросмотра истёк. Загрузите файл заново.', 410, 'preview_expired');
      }
      if (Number(file.error_count) > 0 || Number(file.ok_count) < 1) {
        fail('Исправьте ошибки в строках файла и загрузите его заново.', 422, 'rows_invalid');
      }
      await require('../services/finance-cashboxes').actor(q, salonId, userId, access, 'import');
      const previewRows = Array.isArray(file.preview_rows) ? file.preview_rows : [];
      const candidates = previewRows.filter(r => r && r.status === 'ok' && r.normalized && r.rowHash);
      if (!candidates.length) fail('В файле нет строк для импорта.', 422, 'nothing_to_import');
      const hashes = [...new Set(candidates.map(r => r.rowHash))];
      const already = (await q('SELECT row_hash FROM finance_exchange_rows WHERE salon_id=$1 AND row_hash = ANY($2::text[])', [salonId, hashes])).rows;
      const alreadySet = new Set(already.map(r => r.row_hash));
      const seen = new Set();
      const fresh = [];
      let skipped = 0;
      for (const r of candidates) {
        if (alreadySet.has(r.rowHash) || seen.has(r.rowHash)) {
          skipped += 1;
          continue;
        }
        seen.add(r.rowHash);
        fresh.push(r);
      }
      const cashboxes = require('../services/finance-cashboxes');
      await cashboxes.lockTenant(q, salonId);
      const salonAccounts = await cashboxes.available(salonId, q);
      const accountMap = new Map(salonAccounts.map(a => [a.id, a]));
      const prepared = fresh.map((r, idx) => {
        const normalized = r.normalized;
        const account = accountMap.get(Number(normalized.accountId));
        const article = ARTICLES.find(a => a.id === normalized.articleId);
        if (!account || !article) fail(`Строка ${r.rowNumber}: касса или статья больше недоступны. Обновите предпросмотр.`, 409, 'state_changed');
        return mapExchangeRow({
          salonId,
          batchKey,
          rowNumber: r.rowNumber,
          normalized: {
            ...normalized,
            accountTitle: account.title
          },
          rowHash: r.rowHash,
          externalKey: r.externalKey || null
        }, idx);
      });
      const batchId = (await q(`INSERT INTO finance_exchange_imports
        (salon_id, user_id, file_id, idempotency_key, request_hash, total_rows, created_count, skipped_count, result)
        VALUES ($1,$2,$3,$4,$5,$6,0,$7,'{}'::jsonb) RETURNING id`, [salonId, userId, file.id, batchKey, requestHash, candidates.length, skipped])).rows[0].id;
      const operations = [];
      for (const item of prepared) {
        const n = item.normalized;
        const def = RECIPIENT_SOURCES[n.recipientType];
        const recipient = (await q(`SELECT id, name FROM ${def.table} WHERE salon_id=$1 AND id=$2${def.active} FOR SHARE`, [salonId, n.recipientId])).rows[0];
        if (!recipient) fail(`Строка ${item.rowNumber}: получатель больше недоступен в этом салоне. Обновите предпросмотр.`, 409, 'state_changed');
        const account = accountMap.get(n.accountId);
        await cashboxes.assertCanPostAt(q, salonId, account.id, n.occurredAt);
        const signedAmount = item.article.direction === 'expense' ? `-${n.amount}` : n.amount;
        const doc = (await q(`INSERT INTO finance_manual_documents
          (salon_id,idempotency_key,request_hash,article_code,account_id,account_title,method,recipient_type,
           ${def.column},recipient_name,occurred_at,amount,comment,user_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`, [salonId, item.idempotencyKey, item.requestHash, item.article.id, account.id, account.title, account.method, n.recipientType, recipient.id, recipient.name || 'Без имени', n.occurredAt, signedAmount, n.comment, userId])).rows[0];
        const op = await financeOps.recordManualPayment(q, doc, item.article.title);
        await q(`INSERT INTO finance_exchange_rows
          (salon_id, import_id, file_id, row_number, external_key, row_hash, manual_document_id, operation_id, amount, occurred_at, payload)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [salonId, batchId, file.id, item.rowNumber, item.externalKey, item.rowHash, doc.id, op.id, n.amount, n.occurredAt, {
          ...n,
          accountTitle: account.title,
          recipientName: recipient.name || 'Без имени',
          documentNumber: `LP-${doc.id}`,
          operationId: Number(op.id)
        }]);
        operations.push({
          rowNumber: item.rowNumber,
          documentId: Number(doc.id),
          documentNumber: `LP-${doc.id}`,
          operationId: Number(op.id)
        });
      }
      const result = {
        importId: Number(batchId),
        fileId: Number(file.id),
        total: candidates.length,
        created: operations.length,
        skipped,
        committedAt: new Date().toISOString(),
        operations
      };
      await q('UPDATE finance_exchange_imports SET created_count=$1, result=$2 WHERE id=$3 AND salon_id=$4', [operations.length, JSON.stringify(result), batchId, salonId]);
      await q(`UPDATE finance_exchange_files
        SET status='committed', idempotency_key=$1, request_hash=$2, result=$3, committed_at=NOW(), preview_rows=NULL
        WHERE id=$4 AND salon_id=$5`, [batchKey, requestHash, JSON.stringify(result), file.id, salonId]);
      return {
        ...result,
        replayed: false
      };
    });
  } catch (e) {
    if (e && e.code === '23505' && /finance_exchange_(rows|imports)/.test(e.constraint || '')) {
      fail('Часть строк уже импортирована параллельной операцией. Загрузите файл заново для актуального предпросмотра.', 409, 'concurrent_import');
    }
    throw e;
  }
}
function moscowTime(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  return t.toLocaleTimeString('ru-RU', {
    timeZone: 'Europe/Moscow',
    hour: '2-digit',
    minute: '2-digit'
  });
}
function excelDateOnly(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return cleanXmlText(isoDate);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
}
function styleHeader(ws, columnCount) {
  ws.views = [{
    state: 'frozen',
    ySplit: 1
  }];
  ws.autoFilter = {
    from: {
      row: 1,
      column: 1
    },
    to: {
      row: 1,
      column: columnCount
    }
  };
  const header = ws.getRow(1);
  header.height = 24;
  header.font = {
    bold: true,
    color: {
      argb: 'FFFFFFFF'
    }
  };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: {
      argb: 'FF1F2937'
    }
  };
  header.alignment = {
    vertical: 'middle',
    wrapText: true
  };
}
function buildOperationsWorkbook(rows, summary, meta) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Finance Exchange';
  wb.created = new Date();
  wb.properties.date1904 = false;
  const ws = wb.addWorksheet('Операции', {
    properties: {
      defaultRowHeight: 18
    }
  });
  ws.columns = [{
    header: 'ID',
    key: 'id',
    width: 10
  }, {
    header: 'Дата',
    key: 'date',
    width: 13
  }, {
    header: 'Время',
    key: 'time',
    width: 9
  }, {
    header: 'Тип',
    key: 'kind',
    width: 22
  }, {
    header: 'Способ',
    key: 'method',
    width: 12
  }, {
    header: 'Касса',
    key: 'account',
    width: 22
  }, {
    header: 'Клиент',
    key: 'client',
    width: 24
  }, {
    header: 'Телефон',
    key: 'phone',
    width: 18
  }, {
    header: 'Визит YClients',
    key: 'visit',
    width: 15
  }, {
    header: 'Сумма',
    key: 'amount',
    width: 16
  }, {
    header: 'Статус',
    key: 'status',
    width: 14
  }, {
    header: 'Источник',
    key: 'origin',
    width: 16
  }, {
    header: 'Кто',
    key: 'user',
    width: 20
  }, {
    header: 'Описание',
    key: 'title',
    width: 30
  }, {
    header: '№ документа',
    key: 'document',
    width: 16
  }, {
    header: 'Получатель/Плательщик',
    key: 'recipient',
    width: 28
  }, {
    header: 'Статья платежа',
    key: 'article',
    width: 26
  }, {
    header: 'Комментарий',
    key: 'comment',
    width: 32
  }, {
    header: 'Сотрудник',
    key: 'staff',
    width: 22
  }, {
    header: 'Услуга/Товар',
    key: 'items',
    width: 30
  }, {
    header: 'Остаток в кассе',
    key: 'balance',
    width: 17
  }];
  styleHeader(ws, ws.columns.length);
  ws.getColumn('date').numFmt = 'yyyy-mm-dd';
  ws.getColumn('amount').numFmt = '#,##0.00;[Red]-#,##0.00';
  ws.getColumn('balance').numFmt = '#,##0.00;[Red]-#,##0.00';
  for (const r of rows) {
    ws.addRow({
      id: r.id,
      date: excelDateOnly(r.date),
      time: moscowTime(r.occurredAt),
      kind: cleanXmlText(KIND_RU[r.kind] || r.kind),
      method: cleanXmlText(METHOD_RU[r.method] || r.method || ''),
      account: cleanXmlText(r.accountTitle),
      client: cleanXmlText(r.clientName),
      phone: cleanXmlText(r.clientPhone),
      visit: r.yclientsRecordId || '',
      amount: Number(r.amount) || 0,
      status: cleanXmlText(STATUS_RU[r.status] || r.status),
      origin: cleanXmlText(ORIGIN_RU[r.origin] || r.origin),
      user: cleanXmlText(r.userName),
      title: cleanXmlText(r.title),
      document: cleanXmlText(r.documentNumber),
      recipient: cleanXmlText(r.recipientName),
      article: cleanXmlText(r.articleTitle),
      comment: cleanXmlText(r.passRefund
        ? [r.comment, 'Возврат абонемента '+r.passRefund+' ₽ (справочно)'].filter(Boolean).join(' · ')
        : r.comment),
      staff: cleanXmlText(r.staffName),
      items: cleanXmlText((r.items || []).map(i => i.title).join(', ')),
      balance: r.balanceComplete ? Number(r.balance) : 'Нет данных'
    });
  }
  const sum = wb.addWorksheet('Итоги');
  sum.columns = [{
    width: 28
  }, {
    width: 22
  }];
  sum.addRows([['Период', `${meta.from} — ${meta.to}`], ['Сформировано (МСК)', new Date().toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow'
  })], ['Операций в выгрузке', rows.length], ['Приход', Number(summary.income) || 0], ['Расход', Number(summary.expense) || 0], ['Бонусы начислено', Number(summary.bonusAccrued) || 0], ['Бонусы списано', Number(summary.bonusRedeemed) || 0], ['В очереди', Number(summary.queued) || 0], ['Остаток по кассам филиала', summary.branchBalance == null ? 'Нет данных' : Number(summary.branchBalance)]]);
  sum.getRow(1).font = {
    bold: true
  };
  for (let r = 4; r <= 9; r++) sum.getCell(r, 2).numFmt = '#,##0.00;[Red]-#,##0.00';
  return wb;
}
function buildTemplateWorkbook(salonAccounts) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Finance Exchange';
  wb.created = new Date();
  wb.properties.date1904 = false;
  const ws = wb.addWorksheet('Операции');
  ws.columns = IMPORT_COLUMNS.map(c => ({
    header: c.header,
    key: c.key,
    width: c.width
  }));
  styleHeader(ws, IMPORT_COLUMNS.length);
  ws.getColumn('date').numFmt = 'yyyy-mm-dd';
  ws.getColumn('amount').numFmt = '#,##0.00';
  const ref = wb.addWorksheet('Справочники');
  ref.columns = [{
    width: 20
  }, {
    width: 30
  }, {
    width: 14
  }, {
    width: 4
  }, {
    width: 14
  }, {
    width: 28
  }, {
    width: 14
  }, {
    width: 4
  }, {
    width: 22
  }];
  ref.addRow(['ID статьи', 'Статья платежа', 'Направление', '', 'ID кассы', 'Касса', 'Способ', '', 'Тип получателя']);
  styleHeader(ref, 9);
  ARTICLES.forEach((a, i) => {
    const acc = salonAccounts[i];
    ref.addRow([a.id, a.title, a.direction === 'income' ? 'Приход' : 'Расход', '', acc ? acc.id : '', acc ? acc.title : '', acc ? METHOD_RU[acc.method] || acc.method : '', '', ['counterparty — Контрагент', 'client — Клиент', 'staff — Сотрудник'][i] || '']);
  });
  ws.dataValidations.add(`D2:D${MAX_IMPORT_ROWS + 1}`, {
    type: 'list',
    allowBlank: true,
    formulae: [`'Справочники'!$B$2:$B$${ARTICLES.length + 1}`],
    showErrorMessage: true,
    errorTitle: 'Неизвестная статья',
    error: 'Выберите статью из списка на листе «Справочники».'
  });
  ws.dataValidations.add(`E2:E${MAX_IMPORT_ROWS + 1}`, {
    type: 'list',
    allowBlank: false,
    formulae: [`'Справочники'!$F$2:$F$${Math.max(2, salonAccounts.length + 1)}`],
    showErrorMessage: true,
    errorTitle: 'Неизвестная касса',
    error: 'Выберите кассу салона или укажите её ID.'
  });
  ws.dataValidations.add(`F2:F${MAX_IMPORT_ROWS + 1}`, {
    type: 'list',
    allowBlank: true,
    formulae: ['"Контрагент,Клиент,Сотрудник"'],
    showErrorMessage: true,
    errorTitle: 'Тип получателя',
    error: 'Допустимо: Контрагент, Клиент или Сотрудник.'
  });
  const example = wb.addWorksheet('Пример');
  example.columns = IMPORT_COLUMNS.map(c => ({
    header: c.header,
    key: c.key,
    width: c.width
  }));
  styleHeader(example, IMPORT_COLUMNS.length);
  example.addRow([new Date(Date.UTC(2026, 11, 18, 12)), '14:30', 4500, 'Закупка материалов', salonAccounts[0]?.title || 'Основная касса', 'Контрагент', salonAccounts[0] ? '' : '', 'ООО «Поставщик»', 'BANK-2026-001', 'Пример строки (не копируйте лист «Пример» для импорта)']);
  example.getCell('A2').numFmt = 'yyyy-mm-dd';
  example.getCell('C2').numFmt = '#,##0.00';
  const help = wb.addWorksheet('Инструкция');
  help.getColumn(1).width = 110;
  ['Импорт финансовых операций из Excel (.xlsx)', '1. Заполняйте только лист «Операции», начиная со строки 2. Строку заголовков не переименовывайте и не удаляйте.', '2. Дата: ГГГГ-ММ-ДД, ДД.ММ.ГГГГ или ячейка-дата Excel. Время: ЧЧ:ММ по Москве (если пусто — 12:00).', '3. Сумма: положительное число до 2 знаков после запятой. Направление (приход/расход) определяется статьёй платежа.', '4. Если статья пуста, положительная сумма станет «Прочие доходы», отрицательная — «Прочие расходы».', '5. Касса: точное название или ID кассы вашего салона (см. лист «Справочники»).', '6. Получатель: укажите тип и либо ID получателя, либо точное название контрагента/клиента/сотрудника. Если тип пуст — выполняется автопоиск по уникальному названию.', '7. Внешний ключ: необязательный ID операции во внешней системе (банк, CRM). Защищает от повторного импорта той же операции.', '8. Повторный импорт уже загруженных строк безопасен: дубли подсвечиваются в предпросмотре и пропускаются при подтверждении.', `9. Максимум ${MAX_IMPORT_ROWS} строк и ${MAX_FILE_BYTES / 1024 / 1024} МБ на файл. Предпросмотр действует ${PREVIEW_TTL_HOURS} часа и виден только автору загрузки.`].forEach((text, i) => {
    const cell = help.getCell(i + 1, 1);
    cell.value = text;
    cell.alignment = {
      wrapText: true,
      vertical: 'top'
    };
    if (i === 0) cell.font = {
      bold: true,
      size: 13
    };
  });
  return wb;
}
async function sendWorkbook(res, workbook, filename, extraHeaders = {}) {
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  res.set('Content-Type', XLSX_MIME);
  res.set('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.set('X-Content-Type-Options', 'nosniff');
  for (const [k, v] of Object.entries(extraHeaders)) res.set(k, String(v));
  res.send(buffer);
  return buffer;
}
async function exportOperations({
  salonId,
  userId,
  query,
  access
}) {
  positiveId(salonId);
  positiveId(userId);
  const f = {
    ...financeQuery().parseFilters(query),
    limit: EXPORT_LIMIT,
    offset: 0,
    access
  };
  const {
    where,
    params
  } = financeQuery().buildWhere(salonId, f);
  const [sum, rawRows] = await Promise.all([db.oneOrNone(`${financeQuery().SUMMARY_SQL} WHERE ${where}`, params), db.any(`${financeQuery().ROW_SQL} WHERE ${where} ORDER BY f.occurred_at DESC, f.id DESC LIMIT ${EXPORT_LIMIT} OFFSET 0`, params)]);
  const total = Number(sum?.total) || 0;
  if (total > EXPORT_LIMIT) {
    fail(`Для выгрузки выберите не более ${EXPORT_LIMIT} операций. Сократите период или уточните фильтры.`, 422, 'export_limit', {
      limit: EXPORT_LIMIT,
      total
    });
  }
  const restricted = !!access && (access.accounts !== null || access.historyDays !== null);
  const rows = rawRows.map(financeQuery().mapRow).map(row => restricted ? {
    ...row,
    balance: null,
    balanceComplete: false
  } : row);
  const summary = {
    branchBalance: restricted || sum?.branch_balance == null ? null : Number(sum.branch_balance),
    income: Number(sum?.income) || 0,
    expense: Number(sum?.expense) || 0,
    bonusAccrued: Number(sum?.bonus_accrued) || 0,
    bonusRedeemed: Number(sum?.bonus_redeemed) || 0,
    queued: Number(sum?.queued) || 0
  };
  const workbook = buildOperationsWorkbook(rows, summary, f);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const filename = `finance-${f.from}_${f.to}.xlsx`;
  const saved = await db.oneOrNone(`INSERT INTO finance_exchange_files
    (salon_id, user_id, direction, kind, filename, mime_type, size_bytes, sha256, status, filters, row_count, ok_count, content)
    VALUES ($1,$2,'export','operations',$3,$4,$5,$6,'exported',$7,$8,$8,$9)
    RETURNING id`, [salonId, userId, filename, XLSX_MIME, buffer.length, sha256(buffer), JSON.stringify(f), rows.length, buffer.length <= MAX_FILE_BYTES ? buffer : null]);
  return {
    buffer,
    filename,
    fileId: Number(saved.id),
    total: rows.length
  };
}
function mapFileMeta(r, {
  detail = false
} = {}) {
  const out = {
    id: Number(r.id),
    direction: r.direction,
    kind: r.kind,
    filename: r.filename,
    sizeBytes: Number(r.size_bytes) || 0,
    sha256: r.sha256,
    status: r.status,
    rowCount: Number(r.row_count) || 0,
    okCount: Number(r.ok_count) || 0,
    duplicateCount: Number(r.duplicate_count) || 0,
    errorCount: Number(r.error_count) || 0,
    hasContent: Boolean(r.has_content),
    expiresAt: r.expires_at || null,
    createdAt: r.created_at,
    committedAt: r.committed_at || null,
    result: r.result || null
  };
  if (detail) {
    out.filters = r.filters || {};
    out.idempotencyKey = r.idempotency_key || null;
    out.errorMessage = r.error_message || null;
  }
  return out;
}
async function listFiles({
  salonId,
  userId,
  query
}) {
  positiveId(salonId);
  positiveId(userId);
  const direction = query?.direction == null || query.direction === '' ? 'all' : String(query.direction);
  if (!['all', 'import', 'export'].includes(direction)) fail('Некорректный фильтр direction.');
  const limitRaw = query?.limit == null || query.limit === '' ? '' : String(query.limit);
  const offsetRaw = query?.offset == null || query.offset === '' ? '' : String(query.offset);
  if (limitRaw && !/^\d{1,4}$/.test(limitRaw)) fail('Некорректный параметр: limit');
  if (offsetRaw && !/^\d{1,9}$/.test(offsetRaw)) fail('Некорректный параметр: offset');
  const limit = Math.min(Math.max(1, Number(limitRaw) || DEFAULT_HISTORY_LIMIT), MAX_HISTORY_LIMIT);
  const offset = Number(offsetRaw) || 0;
  const params = [salonId, userId, direction];
  const where = `salon_id=$1 AND user_id=$2 AND deleted_at IS NULL AND ($3::text='all' OR direction=$3)`;
  const [countRow, rows] = await Promise.all([db.oneOrNone(`SELECT COUNT(*)::int AS total FROM finance_exchange_files WHERE ${where}`, params), db.any(`SELECT id, direction, kind, filename, mime_type, size_bytes, sha256, status, row_count, ok_count, duplicate_count, error_count,
      (content IS NOT NULL) AS has_content, expires_at, created_at, committed_at, result - 'operations' AS result
      FROM finance_exchange_files WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`, [...params, limit, offset])]);
  return {
    rows: rows.map(r => mapFileMeta(r)),
    total: Number(countRow?.total) || 0,
    limit,
    offset
  };
}
async function getFile({
  salonId,
  userId,
  id
}) {
  positiveId(salonId);
  positiveId(userId);
  positiveId(id);
  const r = await db.oneOrNone(`SELECT id, salon_id, user_id, direction, kind, filename, mime_type, size_bytes, sha256, status,
    idempotency_key, filters, row_count, ok_count, duplicate_count, error_count, preview_rows, result, error_message,
    (content IS NOT NULL) AS has_content, expires_at, created_at, committed_at
    FROM finance_exchange_files WHERE id=$1 AND salon_id=$2 AND user_id=$3 AND deleted_at IS NULL`, [id, salonId, userId]);
  if (!r) fail('Файл не найден в вашей истории.', 404, 'not_found');
  let rows = null;
  if (r.direction === 'import') {
    if (r.status === 'committed') {
      const committed = await db.any(`SELECT row_number, external_key, row_hash, manual_document_id, operation_id, payload
        FROM finance_exchange_rows WHERE salon_id=$1 AND file_id=$2 ORDER BY row_number`, [salonId, r.id]);
      rows = committed.map(x => ({
        rowNumber: Number(x.row_number),
        status: 'committed',
        externalKey: x.external_key,
        rowHash: x.row_hash,
        documentId: Number(x.manual_document_id),
        operationId: Number(x.operation_id),
        normalized: x.payload,
        errors: [],
        warnings: []
      }));
    } else if (r.status === 'previewed' && (!r.expires_at || new Date(r.expires_at).getTime() > Date.now())) {
      rows = Array.isArray(r.preview_rows) ? r.preview_rows : [];
    }
  }
  const expired = r.status === 'previewed' && r.expires_at && new Date(r.expires_at).getTime() <= Date.now();
  return {
    ...mapFileMeta(r, {
      detail: true
    }),
    status: expired ? 'expired' : r.status,
    canCommit: !expired && r.status === 'previewed' && Number(r.error_count) === 0 && Number(r.ok_count) > 0,
    rows
  };
}
async function getFileContent({
  salonId,
  userId,
  id
}) {
  positiveId(salonId);
  positiveId(userId);
  positiveId(id);
  const r = await db.oneOrNone(`SELECT filename, mime_type, content FROM finance_exchange_files
    WHERE id=$1 AND salon_id=$2 AND user_id=$3 AND deleted_at IS NULL`, [id, salonId, userId]);
  if (!r) fail('Файл не найден в вашей истории.', 404, 'not_found');
  if (!r.content) fail('Содержимое файла не сохранено или уже удалено.', 410, 'content_unavailable');
  return {
    filename: r.filename,
    mimeType: r.mime_type || XLSX_MIME,
    content: r.content
  };
}
let multipartMiddleware = null;
function optionalMultipart(req, res, next) {
  if (!req.is('multipart/form-data') || req.file && Buffer.isBuffer(req.file.buffer)) return next();
  if (!multipartMiddleware) {
    let multer;
    try {
      multer = require('multer');
    } catch (_) {
      return next(new FinanceExchangeError('Для multipart/form-data установите multer или отправьте файл как XLSX-бинарь / base64 JSON.', 415, 'multipart_unavailable'));
    }
    multipartMiddleware = multer({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: MAX_FILE_BYTES,
        files: 1
      }
    }).single('file');
  }
  multipartMiddleware(req, res, next);
}
function readUpload(req) {
  if (req.file && Buffer.isBuffer(req.file.buffer)) {
    return {
      buffer: req.file.buffer,
      filename: req.file.originalname
    };
  }
  if (Buffer.isBuffer(req.body)) {
    return {
      buffer: req.body,
      filename: req.query?.filename || req.get('x-filename')
    };
  }
  if (req.body && typeof req.body === 'object' && typeof req.body.contentBase64 === 'string') {
    const b64 = req.body.contentBase64.replace(/^data:[^;]+;base64,/, '').trim();
    if (!b64 || b64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 8 || !/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) {
      fail('Некорректный contentBase64.', 400, 'bad_base64');
    }
    return {
      buffer: Buffer.from(b64, 'base64'),
      filename: req.body.filename
    };
  }
  fail('Передайте XLSX-файл (бинарное тело, multipart/form-data поле file или JSON contentBase64).', 400, 'file_required');
}
router.use(auth, (req, res, next) => {
  if (['owner', 'admin'].includes(req.user.role) || req.financeAccess?.granted) return next();
  res.status(403).json({
    error: 'Нет доступа к обмену файлами.'
  });
});
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use((req, res, next) => {
  const a = req.financeAccess;
  if (!a) return next();
  const p = require('../services/finance-access-policy');
  const path = (req.path || req.url).split('?')[0];
  const isExport = /^\/(?:operations\/)?export\.xlsx$/.test(path);
  const isDownload = /^\/files\/[1-9]\d*\/download$/.test(path);
  const action = path.startsWith('/import') ? 'import' : isExport || isDownload ? 'export' : 'view';
  if (!p.can(a, action) || !isExport && (a.accounts !== null || a.historyDays !== null)) return res.status(403).json({
    error: 'Недостаточно прав для обмена файлами.'
  });
  next();
});
router.use(express.json({
  limit: '8mb'
}));
router.use(express.raw({
  type: [XLSX_MIME, 'application/octet-stream'],
  limit: MAX_FILE_BYTES
}));
const handle = fn => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (e) {
    if (res.headersSent) return next(e);
    if (e instanceof FinanceExchangeError || e instanceof FinanceInputError) {
      const body = {
        error: e.message,
        code: e.code || 'validation'
      };
      if (e.details && typeof e.details === 'object') Object.assign(body, e.details);
      return res.status(e.status || 400).json(body);
    }
    if (e && e.name === 'FinanceQueryError') return res.status(400).json({
      error: e.message,
      code: 'bad_filter'
    });
    if (e && e.name === 'MulterError') {
      return res.status(e.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        error: 'Файл слишком большой или передан некорректно.',
        code: e.code
      });
    }
    if (e && e.type === 'entity.too.large') return res.status(413).json({
      error: `Файл больше ${MAX_FILE_BYTES / 1024 / 1024} МБ.`,
      code: 'file_too_large'
    });
    if (e && e.type === 'entity.parse.failed') return res.status(400).json({
      error: 'Не удалось разобрать тело запроса.',
      code: 'bad_body'
    });
    if (e && e.code === '42P01') return res.status(503).json({
      error: 'Таблицы обмена ещё не созданы.',
      code: 'migration_required'
    });
    logger.error('finance exchange api failed', {
      code: /^[A-Z0-9_]{1,40}$/.test(e?.code || '') ? e.code : 'UNKNOWN'
    });
    res.status(500).json({
      error: 'Не удалось выполнить операцию обмена.',
      code: 'internal'
    });
  }
};
router.get('/import/template.xlsx', handle(async (req, res) => {
  const salonAccounts = await accounts(req.user.salonId);
  await sendWorkbook(res, buildTemplateWorkbook(salonAccounts), 'finance-import-template.xlsx');
}));
router.post('/import/preview', optionalMultipart, handle(async (req, res) => {
  const {
    buffer,
    filename
  } = readUpload(req);
  res.status(201).json(await previewImport({
    salonId: req.user.salonId,
    userId: req.user.userId,
    filename,
    buffer
  }));
}));
router.post('/import/commit', handle(async (req, res) => {
  const b = req.body || {};
  const result = await commitImport({
    salonId: req.user.salonId,
    userId: req.user.userId,
    fileId: b.fileId,
    idempotencyKey: b.idempotencyKey,
    access: req.financeAccess
  });
  res.status(result.replayed ? 200 : 201).json(result);
}));
const exportHandler = handle(async (req, res) => {
  const {
    buffer,
    filename,
    fileId
  } = await exportOperations({
    salonId: req.user.salonId,
    userId: req.user.userId,
    query: req.query,
    access: req.financeAccess
  });
  res.set('Content-Type', XLSX_MIME);
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Exchange-File-Id', String(fileId));
  res.send(buffer);
});
router.get('/export.xlsx', exportHandler);
router.get('/operations/export.xlsx', exportHandler);
router.get('/files', handle(async (req, res) => {
  res.json(await listFiles({
    salonId: req.user.salonId,
    userId: req.user.userId,
    query: req.query
  }));
}));
router.get('/files/:id', handle(async (req, res) => {
  res.json(await getFile({
    salonId: req.user.salonId,
    userId: req.user.userId,
    id: req.params.id
  }));
}));
router.get('/files/:id/download', handle(async (req, res) => {
  const file = await getFileContent({
    salonId: req.user.salonId,
    userId: req.user.userId,
    id: req.params.id
  });
  const safe = sanitizeFilename(file.filename, 'finance-exchange.xlsx');
  res.set('Content-Type', file.mimeType);
  res.set('Content-Length', String(file.content.length));
  res.set('Content-Disposition', `attachment; filename="finance-exchange-${req.params.id}.xlsx"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(file.content);
}));
module.exports = router;
module.exports._test = {
  FinanceExchangeError,
  MAX_FILE_BYTES,
  MAX_IMPORT_ROWS,
  EXPORT_LIMIT,
  PREVIEW_TTL_HOURS,
  sha256,
  rowIdempotencyKey,
  sanitizeFilename,
  cleanXmlText,
  cellValue,
  normalizeHeader,
  mapHeaders,
  excelSerialToDate,
  parseTimePart,
  parseDatePart,
  parseDateTime,
  parseAmount,
  parseArticle,
  parseRecipientType,
  parseRecipient,
  resolveAccount,
  computeRowHash,
  resolveRecipientLookup,
  previewImport,
  commitImport,
  exportOperations,
  listFiles,
  getFile,
  getFileContent,
  parseWorkbookRows,
  buildOperationsWorkbook,
  buildTemplateWorkbook,
  IMPORT_COLUMNS
};
