'use strict';

const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const MM_TO_PT = 72 / 25.4;

const PAPER_FORMATS = {
  a4: { widthMm: 210, heightMm: 297, marginMm: 14, fontSize: 10, titleSize: 14, qrSizeMm: 30 },
  '80mm': { widthMm: 80, heightMm: null, marginMm: 4, fontSize: 10, titleSize: 12, qrSizeMm: 25 },
  '58mm': { widthMm: 58, heightMm: null, marginMm: 3, fontSize: 9, titleSize: 11, qrSizeMm: 20 },
};

const DEFAULT_SETTINGS = {
  format: '80mm',
  currency: '₽',
  locale: 'ru-RU',
  precision: 2,
  lineHeight: 1.3,
  gapMm: 1.2,
  maxRollHeightMm: 1000,
};

function mmToPt(mm) {
  return mm * MM_TO_PT;
}

function roundTo(value, precision = 2) {
  const factor = 10 ** precision;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}

function formatMoney(amount, settings = {}) {
  const {
    locale = DEFAULT_SETTINGS.locale,
    precision = DEFAULT_SETTINGS.precision,
    currency = '',
  } = settings;
  const num = new Intl.NumberFormat(locale, {
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  })
    .format(Number(amount) || 0)
    .replace(/[\u00A0\u202F]/g, ' ');
  return currency ? `${num} ${currency}` : num;
}

function formatQty(qty, locale = DEFAULT_SETTINGS.locale) {
  const value = Number(qty);
  if (Number.isInteger(value)) return String(value);
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);
}

function wrapText(text, measure, maxWidth) {
  const lines = [];
  for (const rawLine of String(text == null ? '' : text).split('\n')) {
    let line = '';
    for (const word of rawLine.split(' ')) {
      if (!word) continue;
      const candidate = line ? `${line} ${word}` : word;
      if (measure(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (measure(word) <= maxWidth) {
        if (line) lines.push(line);
        line = word;
        continue;
      }
      if (line) {
        lines.push(line);
        line = '';
      }
      let chunk = '';
      for (const ch of word) {
        if (chunk && measure(chunk + ch) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      line = chunk;
    }
    lines.push(line);
  }
  return lines;
}

function toMillimeters(value, name) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new TypeError(`${name} должен быть положительным числом (мм)`);
  }
  return num;
}

function normalizeSettings(settings = {}) {
  if (!settings || typeof settings !== 'object') {
    throw new TypeError('settings должен быть объектом');
  }
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  let preset;
  if (typeof merged.format === 'string') {
    preset = PAPER_FORMATS[merged.format.trim().toLowerCase()];
    if (!preset) {
      throw new RangeError(
        `Неизвестный формат бумаги "${merged.format}". Допустимо: ${Object.keys(PAPER_FORMATS).join(', ')}`,
      );
    }
  } else if (merged.format && typeof merged.format === 'object') {
    preset = {
      widthMm: toMillimeters(merged.format.widthMm ?? merged.format.width, 'format.widthMm'),
      heightMm:
        merged.format.heightMm != null || merged.format.height != null
          ? toMillimeters(merged.format.heightMm ?? merged.format.height, 'format.heightMm')
          : null,
      marginMm: merged.format.marginMm ?? 4,
      fontSize: 10,
      titleSize: 12,
      qrSizeMm: 25,
    };
  } else {
    throw new TypeError('settings.format обязателен: "a4" | "80mm" | "58mm" | { widthMm, heightMm? }');
  }
  const marginMm = toMillimeters(merged.marginMm ?? preset.marginMm, 'marginMm');
  const widthMm = preset.widthMm;
  const heightMm = preset.heightMm;
  const marginPt = mmToPt(marginMm);
  return Object.freeze({
    format: merged.format,
    widthMm,
    heightMm,
    marginMm,
    fontSize: Number(merged.fontSize ?? preset.fontSize),
    titleSize: Number(merged.titleSize ?? preset.titleSize),
    qrSizeMm: Number(merged.qrSizeMm ?? preset.qrSizeMm),
    currency: merged.currency,
    locale: merged.locale,
    precision: Number(merged.precision),
    lineHeight: Number(merged.lineHeight),
    gapMm: Number(merged.gapMm),
    maxRollHeightMm: Number(merged.maxRollHeightMm),
    table: Boolean(merged.table ?? (heightMm != null && widthMm >= 150)),
    widthPt: mmToPt(widthMm),
    heightPt: heightMm == null ? null : mmToPt(heightMm),
    marginPt,
    innerWidthPt: mmToPt(widthMm) - 2 * marginPt,
    gapPt: mmToPt(Number(merged.gapMm)),
  });
}

class LayoutBuilder {
  constructor(font, settings) {
    this.font = font;
    this.s = settings;
    this.ops = [];
    this.y = 0;
  }

  measure(text, size) {
    return this.font.widthOfTextAtSize(text, size);
  }

  lineAdvance(size) {
    return size * this.s.lineHeight;
  }

  space(heightPt) {
    this.y += heightPt;
  }

  text(text, { size = this.s.fontSize, align = 'left', maxWidth = this.s.innerWidthPt } = {}) {
    const lines = wrapText(text, (t) => this.measure(t, size), maxWidth);
    for (const line of lines) {
      let x = this.s.marginPt;
      const width = this.measure(line, size);
      if (align === 'center') x = this.s.marginPt + (this.s.innerWidthPt - width) / 2;
      if (align === 'right') x = this.s.marginPt + this.s.innerWidthPt - width;
      this.ops.push({ kind: 'text', x, y: this.y, size, text: line });
      this.y += this.lineAdvance(size);
    }
    return lines.length;
  }

  pair(left, right, { size = this.s.fontSize } = {}) {
    const rightWidth = this.measure(right, size);
    const leftMax = this.s.innerWidthPt - rightWidth - this.measure(' ', size);
    const lines = wrapText(left, (t) => this.measure(t, size), leftMax);
    lines.forEach((line, index) => {
      this.ops.push({ kind: 'text', x: this.s.marginPt, y: this.y, size, text: line });
      if (index === lines.length - 1) {
        this.ops.push({
          kind: 'text',
          x: this.s.widthPt - this.s.marginPt - rightWidth,
          y: this.y,
          size,
          text: right,
        });
      }
      this.y += this.lineAdvance(size);
    });
  }

  row(cells, { size = this.s.fontSize } = {}) {
    const wrapped = cells.map((cell) => wrapText(cell.text, (t) => this.measure(t, size), cell.width));
    const lineCount = Math.max(...wrapped.map((w) => w.length));
    for (let i = 0; i < lineCount; i += 1) {
      let x = this.s.marginPt;
      cells.forEach((cell, cellIndex) => {
        const line = wrapped[cellIndex][i] ?? '';
        if (line) {
          const width = this.measure(line, size);
          let tx = x;
          if (cell.align === 'right') tx = x + cell.width - width;
          if (cell.align === 'center') tx = x + (cell.width - width) / 2;
          this.ops.push({ kind: 'text', x: tx, y: this.y, size, text: line });
        }
        x += cell.width;
      });
      this.y += this.lineAdvance(size);
    }
  }

  separator() {
    this.ops.push({
      kind: 'line',
      x1: this.s.marginPt,
      y: this.y + 1,
      x2: this.s.widthPt - this.s.marginPt,
      y2: this.y + 1,
      dash: [2, 2],
    });
    this.y += this.s.gapPt + 2;
  }

  image(pngBytes, sizePt) {
    const x = this.s.marginPt + (this.s.innerWidthPt - sizePt) / 2;
    this.ops.push({ kind: 'image', x, y: this.y, width: sizePt, height: sizePt, png: pngBytes });
    this.y += sizePt + this.s.gapPt;
  }

  get height() {
    return this.y + this.s.fontSize * 0.35;
  }
}

function opBlockHeight(op, settings) {
  if (op.kind === 'text') return op.size * settings.lineHeight;
  if (op.kind === 'image') return op.height + settings.gapPt;
  return 2;
}

function computeItems(items, precision) {
  let total = 0;
  let discountTotal = 0;
  const vatByRate = new Map();
  const rows = items.map((item) => {
    const qty = Number(item.qty ?? 1);
    const price = Number(item.price ?? 0);
    const discount = Number(item.discount ?? 0);
    const gross = roundTo(qty * price, precision);
    const amount = roundTo(item.lineTotal ?? gross - discount, precision);
    total = roundTo(total + amount, precision);
    discountTotal = roundTo(discountTotal + discount, precision);
    const vat = item.vat == null ? null : Number(item.vat);
    if (vat != null && vat > 0) {
      const vatAmount = roundTo(amount - amount / (1 + vat / 100), precision);
      vatByRate.set(vat, roundTo((vatByRate.get(vat) || 0) + vatAmount, precision));
    }
    return { item, qty, price, discount, gross, amount, vat };
  });
  return { rows, total, discountTotal, vatByRate };
}

function layoutReceipt(receipt, font, settings) {
  if (!receipt || typeof receipt !== 'object') {
    throw new TypeError('receipt должен быть объектом');
  }
  const items = Array.isArray(receipt.items) ? receipt.items : [];
  if (!items.length) {
    throw new TypeError('receipt.items должен содержать хотя бы одну позицию');
  }
  const s = settings;
  const b = new LayoutBuilder(font, s);
  const money = (value) => formatMoney(value, s);
  const qtyText = (value) => formatQty(value, s.locale);

  b.text(receipt.title || 'НЕФИСКАЛЬНЫЙ ЧЕК', { size: s.titleSize, align: 'center' });
  b.space(b.lineAdvance(s.fontSize) * 0.4);

  for (const line of receipt.header || []) {
    b.text(line, { align: 'center' });
  }
  if ((receipt.header || []).length) b.separator();

  for (const [key, value] of receipt.meta || []) {
    b.pair(String(key), String(value));
  }
  if ((receipt.meta || []).length) b.separator();

  const { rows, total, discountTotal, vatByRate } = computeItems(items, s.precision);

  if (s.table) {
    const sumW = s.innerWidthPt * 0.22;
    const priceW = s.innerWidthPt * 0.2;
    const qtyW = s.innerWidthPt * 0.1;
    const nameW = s.innerWidthPt - sumW - priceW - qtyW;
    const columns = [
      { text: 'Товар', width: nameW },
      { text: 'Кол-во', width: qtyW, align: 'right' },
      { text: 'Цена', width: priceW, align: 'right' },
      { text: 'Сумма', width: sumW, align: 'right' },
    ];
    b.row(columns);
    b.separator();
    for (const row of rows) {
      b.row([
        { text: String(row.item.name), width: nameW },
        { text: qtyText(row.qty), width: qtyW, align: 'right' },
        { text: money(row.price), width: priceW, align: 'right' },
        { text: money(row.amount), width: sumW, align: 'right' },
      ]);
      if (row.discount > 0) {
        b.text(`скидка: ${money(row.discount)}`, { size: s.fontSize - 1, maxWidth: nameW });
      }
    }
  } else {
    rows.forEach((row, index) => {
      if (index > 0) b.space(b.lineAdvance(s.fontSize) * 0.3);
      b.text(String(row.item.name));
      b.pair(`  ${qtyText(row.qty)} × ${money(row.price)}`, money(row.amount));
      if (row.discount > 0) {
        b.text(`  скидка: ${money(row.discount)}`, { size: s.fontSize - 1 });
      }
    });
  }

  b.separator();
  b.pair('ИТОГО', money(total), { size: s.fontSize + 1 });
  if (discountTotal > 0) {
    b.pair('Скидка по чеку', `-${money(discountTotal)}`);
  }
  for (const [rate, vatAmount] of [...vatByRate.entries()].sort((a, b2) => a[0] - b2[0])) {
    b.pair(`В том числе НДС ${rate}%`, money(vatAmount));
  }

  const payments = Array.isArray(receipt.payments) ? receipt.payments : [];
  if (payments.length) {
    b.separator();
    let paid = 0;
    for (const payment of payments) {
      const amount = Number(payment.amount ?? 0);
      paid = roundTo(paid + amount, s.precision);
      b.pair(String(payment.name || 'Оплата'), money(amount));
    }
    const change = roundTo(paid - total, s.precision);
    if (change > 0) {
      b.pair('Сдача', money(change));
    }
  }

  for (const [key, value] of receipt.loyalty || []) {
    b.pair(String(key), String(value));
  }

  if (receipt.qrPng) {
    b.space(s.gapPt);
    b.image(receipt.qrPng, mmToPt(s.qrSizeMm));
  }

  if ((receipt.footer || []).length) {
    b.separator();
    for (const line of receipt.footer || []) {
      b.text(line, { align: 'center' });
    }
  }

  return { ops: b.ops, height: b.height };
}

function paginate(ops, pageContentHeight, settings) {
  const pages = [];
  let current = [];
  let startY = 0;
  for (const op of ops) {
    const blockHeight = opBlockHeight(op, settings);
    if (current.length && op.y - startY + blockHeight > pageContentHeight) {
      pages.push({ ops: current, startY });
      startY = op.y;
      current = [];
    }
    current.push(op);
  }
  if (current.length) pages.push({ ops: current, startY });
  for (const page of pages) {
    page.bottomRel = Math.max(...page.ops.map((op) => op.y - page.startY + opBlockHeight(op, settings)));
  }
  return pages;
}

function toBytes(fontBytes) {
  if (fontBytes instanceof Uint8Array) return fontBytes;
  if (fontBytes instanceof ArrayBuffer) return new Uint8Array(fontBytes);
  throw new TypeError('fontBytes должен быть Uint8Array | Buffer | ArrayBuffer с TTF/OTF шрифтом');
}

async function renderReceiptPdf(receipt, fontBytes, settings) {
  const bytes = toBytes(fontBytes);
  const s = normalizeSettings(settings);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(bytes, { subset: true });
  const { ops, height } = layoutReceipt(receipt, font, s);

  const pageContentHeight = s.heightPt
    ? s.heightPt - 2 * s.marginPt
    : Math.min(height, mmToPt(s.maxRollHeightMm));
  const pages = paginate(ops, pageContentHeight, s);
  const black = rgb(0, 0, 0);

  for (const pageOps of pages) {
    const pageHeight = s.heightPt ?? 2 * s.marginPt + pageOps.bottomRel;
    const page = doc.addPage([s.widthPt, pageHeight]);
    const baseY = pageHeight - s.marginPt;
    for (const op of pageOps.ops) {
      const y = baseY - (op.y - pageOps.startY);
      if (op.kind === 'text') {
        page.drawText(op.text, { x: op.x, y, size: op.size, font, color: black });
      } else if (op.kind === 'line') {
        page.drawLine({
          start: { x: op.x1, y },
          end: { x: op.x2, y },
          thickness: 0.6,
          color: black,
          dashArray: op.dash,
        });
      } else if (op.kind === 'image') {
        const image = await doc.embedPng(op.png);
        page.drawImage(image, { x: op.x, y: y - op.height, width: op.width, height: op.height });
      }
    }
  }

  if (typeof receipt.title === 'string' && receipt.title) {
    doc.setTitle(receipt.title);
  }
  return doc.save();
}

module.exports = {
  PAPER_FORMATS,
  DEFAULT_SETTINGS,
  MM_TO_PT,
  mmToPt,
  roundTo,
  formatMoney,
  formatQty,
  wrapText,
  normalizeSettings,
  LayoutBuilder,
  layoutReceipt,
  paginate,
  renderReceiptPdf,
};
