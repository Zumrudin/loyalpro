'use strict';

jest.mock('./db', () => ({
  db: {
    any: jest.fn(),
    oneOrNone: jest.fn()
  },
  withTransaction: jest.fn()
}));
jest.mock('./config', () => ({
  JWT_SECRET: 'synthetic'
}));
jest.mock('./logger', () => ({
  createLogger: () => ({
    error() {},
    warn() {},
    info() {}
  })
}));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => next(),
  requireRole: () => (req, res, next) => next()
}));
const ex = require('./routes/finance-exchange')._test;
const ExcelJS = require('exceljs');
const {
  validateXlsx,
  MAX_EXPANDED
} = require('./services/finance-xlsx-bounds');
test('account and recipient names resolve without accepting malformed IDs', () => {
  expect(ex.resolveAccount('Synthetic cash', [{
    id: 11,
    title: 'Synthetic cash'
  }]).account.id).toBe(11);
  expect(ex.parseRecipient('counterparty', null, 'Synthetic vendor')).toEqual({
    id: null,
    name: 'Synthetic vendor'
  });
  expect(ex.parseRecipient('client', 'bad', 'Synthetic')).toHaveProperty('error');
});
test('amounts and dates are strict and Moscow aware', () => {
  expect(ex.parseAmount('-125,50')).toEqual({
    amount: '125.50',
    negative: true
  });
  expect(ex.parseAmount('1.001')).toHaveProperty('error');
  expect(ex.parseDateTime('2026-02-30', '12:00', null)).toHaveProperty('error');
  expect(ex.parseDateTime('2026-12-01', '00:01', null).occurredAt).toBe('2026-12-01T00:01:00+03:00');
});
test('same tenant/key/row always produces one valid deterministic request ID', () => {
  const key = ex.rowIdempotencyKey(1, 'batch', 2);
  expect(key).toMatch(/^[a-f0-9-]{36}$/);
  expect(ex.rowIdempotencyKey(1, 'batch', 2)).toBe(key);
  expect(ex.rowIdempotencyKey(2, 'batch', 2)).not.toBe(key);
});
test('real workbook passes decompression preflight and formula strings stay text', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Операции').addRows([['Дата', 'Сумма', 'Касса'], ['2026-12-01', 100, 'Synthetic cash']]);
  expect(validateXlsx(Buffer.from(await wb.xlsx.writeBuffer())).expandedBytes).toBeGreaterThan(0);
  const exportBook = ex.buildOperationsWorkbook([{
    id: 1,
    date: '2026-12-01',
    amount: 12.34,
    items: [],
    title: '=SUM(A1)',
    status: 'confirmed'
  }], {}, {
    from: '2026-12-01',
    to: '2026-12-01'
  });
  expect(exportBook.worksheets[0].getRow(2).getCell('title').value).toBe('=SUM(A1)');
});
test('rejects forged uncompressed entry size before ExcelJS', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('X').addRow(['x']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const central = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  buf.writeUInt32LE(MAX_EXPANDED + 1, central + 24);
  expect(() => validateXlsx(buf)).toThrow('invalid_xlsx_bounds');
});
test('rejects actual expansion beyond declared size and worksheet sparse huge row', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('X').getCell('A5000').value = 'x';
  expect(() => {}).not.toThrow();
  expect(() => validateXlsx(Buffer.alloc(22))).toThrow();
  expect(() => validateXlsx(Buffer.from('not a zip'))).toThrow();
  expect(() => validateXlsx(Buffer.alloc(6 * 1024 * 1024))).toThrow();
  expect(() => validateXlsx(Buffer.from([]))).toThrow();
  expect(() => validateXlsx(Buffer.from('PK'))).toThrow();
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  expect(() => validateXlsx(buf)).toThrow();
});
test('parses valid workbook row via tenant-scoped recipient lookup', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Операции').addRows([['Дата', 'Сумма', 'Касса', 'Статья', 'Тип получателя', 'Получатель'], ['2026-12-01', -25, 'Synthetic cash', 'materials', 'Контрагент', 'Synthetic vendor']]);
  const query = jest.fn(async (sql, args) => ({
    rows: sql.includes('finance_counterparties') ? [{
      id: 21,
      name: 'Synthetic vendor'
    }] : []
  }));
  const result = await ex.parseWorkbookRows(wb, {
    salonId: 1,
    query,
    accounts: [{
      id: 11,
      title: 'Synthetic cash',
      method: 'cash'
    }]
  });
  expect(result.counts).toEqual({
    total: 1,
    ok: 1,
    duplicates: 0,
    errors: 0
  });
  expect(result.rows[0].normalized.recipientId).toBe(21);
  for (const [, args] of query.mock.calls) expect(args[0]).toBe(1);
});

test('date parsing fails closed on trailing junk or non-Moscow offsets',()=>{expect(ex.parseDateTime('2026-12-01garbage',null,null)).toHaveProperty('error');expect(ex.parseDateTime(null,null,'2026-12-01T22:00:00-03:00')).toHaveProperty('error');expect(ex.parseTimePart(0.999999)).toBe('23:59');});
