'use strict';

jest.mock('./db', () => ({
  db: {
    any: jest.fn(),
    oneOrNone: jest.fn()
  }
}));
const {
  db
} = require('./db');
const r = require('./services/finance-reports');
beforeEach(() => jest.clearAllMocks());
const f = (extra = {}) => r.filters({
  from: '2026-12-01',
  to: '2026-12-18',
  ...extra
});
test.each([{
  from: '2026-02-30'
}, {
  from: ['2026-12-01']
}, {
  to: '2028-01-01'
}, {
  group: 'injection'
}, {
  accounts: '1,x'
}, {
  method: 'oops'
}, {
  limit: '0'
}, {
  offset: '-1'
}])('rejects invalid report input %p', q => expect(() => f(q)).toThrow(r.ReportInputError));
test('all predicates are tenant scoped, parameterized and reject client tenant', () => {
  const filter = f({
    accounts: '1,2',
    serviceIds: '8',
    article: "' OR TRUE --",
    group: 'month',
    key: '2026-12'
  });
  const w = r.where(7, filter, {
    confirmed: true
  });
  expect(w.params[0]).toBe(7);
  expect(w.sql).toContain('f.salon_id=$1');
  expect(w.sql).toContain("f.status='confirmed'");
  expect(w.sql).toContain("('cash','card','other')");
  expect(w.sql).not.toContain('OR TRUE');
  expect(w.params).toContain("' OR TRUE --");
  expect(w.sql).toContain('ANY(');
});
test('period totals sum signed money without bonus and queued rows', async () => {
  db.any.mockResolvedValue([{
    key: '2026-12-01',
    article: 'services',
    month: '2026-12',
    count: 2,
    income: '100.10',
    expense: '15.05',
    net: '85.05'
  }]);
  const data = await r.period(7, f());
  expect(data.summary).toEqual({
    count: 2,
    income: 100.1,
    expense: 15.05,
    net: 85.05
  });
  expect(data.basis).toBe('cash');
  expect(db.any.mock.calls[0][1][0]).toBe(7);
  expect(db.any.mock.calls[0][0]).toContain("f.status='confirmed'");
});
test('document register includes unpaid stock documents, contents and pagination', async () => {
  db.oneOrNone.mockResolvedValue({
    total: 1
  });
  db.any.mockResolvedValue([{
    id: 9,
    date: '2026-12-01',
    document_number: 'ST-9',
    amount: '25',
    items: [{
      title: 'Synthetic consumable',
      quantity: 1
    }]
  }]);
  const d = await r.documents(7, f({
    kind: 'consumable'
  }));
  expect(d.rows[0].number).toBe('ST-9');
  expect(d.rows[0].items).toHaveLength(1);
  const [sql, args] = db.any.mock.calls[0];
  expect(sql).toContain('UNION ALL');
  expect(sql).toContain('f.stock_document_id IS NULL');
  expect(sql).toContain('sm.salon_id=sd.salon_id');
  expect(args[0]).toBe(7);
  expect(args.slice(-2)).toEqual([50, 0]);
});
test('drilldown uses same confirmed-money predicates as totals', async () => {
  db.oneOrNone.mockResolvedValue({
    total: 0
  });
  db.any.mockResolvedValue([]);
  await r.documents(7, f({
    group: 'article',
    key: 'services'
  }), {
    confirmed: true
  });
  expect(db.any.mock.calls[0][0]).toContain("f.status='confirmed'");
  expect(db.any.mock.calls[0][1]).toContain('services');
});
test('Excel output preserves numeric cells and stores untrusted text as strings', async () => {
  const ExcelJS = require('exceljs');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await r.xlsx([{
    title: '=SUM(A1)',
    amount: 12.34
  }], [['title', 'Title'], ['amount', 'Amount']], {summary:{},journalDaily:{abonementRefunds:37500}}));
  expect(book.getWorksheet('Итоги').getRow(2).values.slice(1)).toEqual(['Возвраты абонементов',37500]);
  const sh = book.worksheets[0];
  expect(sh.getCell('A2').value).toBe('=SUM(A1)');
  expect(sh.getCell('B2').value).toBe(12.34);
});
test('CSV protects formula injection and quoting', () => {
  expect(r.csv([{
    v: '=SUM(A1)'
  }, {
    v: 'a;b'
  }], [['v', 'Title']])).toContain("'=SUM(A1)");
  expect(r.csv([{
    v: 'a;b'
  }], [['v', 'Title']])).toContain('"a;b"');
});
test('restricted report scope is applied after every user filter with distinct parameters', () => {
  const access = {
    granted: true,
    accounts: [11],
    historyDays: 7,
    actions: ['reports']
  };
  const w = r.where(7, {
    ...f({
      accounts: '22',
      article: 'services'
    }),
    access
  }, {
    confirmed: true
  });
  expect(w.sql).toContain('f.account_id = ANY(');
  expect(w.sql).toContain('f.op_date >= ');
  expect(w.params).toContainEqual([11]);
  expect(w.params).toContainEqual([22]);
});
