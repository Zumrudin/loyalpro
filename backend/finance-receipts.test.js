'use strict';
const fs = require('node:fs');
const { PDFDocument } = require('pdf-lib');
const { renderReceiptPdf } = require('./services/finance-receipt-pdf');
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() } }));
jest.mock('./services/journal/payments-local', () => ({ localPaymentOptions: jest.fn() }));
jest.mock('./services/stock/documents', () => ({ detail: jest.fn() }));
const visits = require('./services/journal/payments-local');
const stock = require('./services/stock/documents');
const { settings, receiptData } = require('./routes/finance-receipts')._test;
const cfg = settings({ format: 'a4', client: false, organization: '', additional: '' });
test.each([
  ['a4', 210],
  ['58mm', 58],
  ['80mm', 80],
])('PDF %s uses requested page width and a readable document', async (format, width) => {
  const font = fs.readFileSync(require.resolve('./assets/fonts/PTSans-Regular.ttf'));
  const bytes = await renderReceiptPdf(
    { title: 'Чек', items: [{ name: 'Услуга', qty: 2, price: 5, lineTotal: 10 }] },
    font,
    { format },
  );
  const pdf = await PDFDocument.load(bytes);
  expect((pdf.getPages()[0].getWidth() * 25.4) / 72).toBeCloseTo(width);
  expect(pdf.getTitle()).toBe('Чек');
});
test('refuses unpaid sale and queued visit', async () => {
  stock.detail.mockResolvedValue({ kind: 'sale', status: 'posted', paymentStatus: 'partial' });
  await expect(receiptData(8, 'sale', 2, cfg)).rejects.toMatchObject({ receiptStatus: 409 });
  visits.localPaymentOptions.mockResolvedValue({ due: 0, summary: { paidConfirmed: 2, paidQueued: 5 } });
  await expect(receiptData(8, 'visit', 3, cfg)).rejects.toMatchObject({ receiptStatus: 409 });
});
test('paid visit uses tenant-specific items and suppresses client label by default', async () => {
  visits.localPaymentOptions.mockResolvedValue({
    due: 0,
    summary: { paidConfirmed: 14, total: 14 },
    clientName: 'Synthetic',
    items: [{ title: 'Услуга', quantity: 2, unitPrice: 8, discount: 2, total: 14 }],
  });
  const result = await receiptData(8, 'visit', 3, cfg);
  expect(visits.localPaymentOptions).toHaveBeenCalledWith(8, 3);
  expect(result.items[0]).toMatchObject({ qty: 2, lineTotal: 14 });
  expect(result.meta).toHaveLength(1);
});
test('mixed sale receipt includes each sold pass at its snapshot price', async()=>{
  stock.detail.mockResolvedValue({kind:'sale',status:'posted',paymentStatus:'paid',total_cost:110,
    lines:[{title:'Товар',cost:10,qty:1,cost_per_unit:10}],abonements:[{title:'Курс',cost:100}]});
  const result=await receiptData(8,'sale',2,cfg);
  expect(result.items.map(x=>[x.name,x.lineTotal])).toEqual([['Товар',10],['Курс',100]]);
});
