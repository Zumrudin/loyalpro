'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() } }));
jest.mock('./services/stock/documents', () => ({ detail: jest.fn() }));
const { db } = require('./db');
const stock = require('./services/stock/documents');
const fiscal = require('./services/finance-fiscal');
const { fiscalReceipt } = require('./services/finance-fiscal-receipt');
const user = { salonId: 4, userId: 2 },
  key = '2cf18943-8fc9-4558-9224-003ed94ecdaf';
const cfg = {
  url: 'https://example.test',
  number: 1,
  receiptsFrom: '2026-01-01',
  taxVariant: 1,
  goodsVat: { 9: 0 },
};
beforeEach(() => {
  jest.resetAllMocks();
  process.env.FINANCE_KKM_DEVICES = JSON.stringify({ 4: cfg });
});
afterAll(() => {
  delete process.env.FINANCE_KKM_DEVICES;
});
test('cashboxes are server-configured and individually assigned', () => {
  expect(fiscal.device(8)).toBeNull();
  expect(() => fiscal.device(4, JSON.stringify({ 4: cfg, 5: cfg }))).toThrow();
  expect(() => fiscal.device(4, JSON.stringify({ 4: { ...cfg, url: 'http://example.test' } }))).toThrow();
});
test('unrelated or inconclusive replies cannot settle a command', () => {
  expect(fiscal.outcome({ IdCommand: key, Status: 0 }, key)).toBe('completed');
  expect(
    fiscal.outcome({ Command: 'GetRezult', Status: 0, Rezult: { IdCommand: key, Status: 0 } }, key, true),
  ).toBe('completed');
  expect(fiscal.outcome({ Status: 0, IdCommand: 'other' }, key)).toBe('unknown');
  expect(fiscal.outcome({ Status: 3, IdCommand: key }, key, true)).toBe('unknown');
});
test('provider timeout records unknown; the retry never resubmits', async () => {
  const send = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('timeout'));
  let fingerprint;
  db.oneOrNone.mockImplementation(async (sql, args) => {
    if (sql.includes('SELECT name')) return { name: 'Тест' };
    if (sql.includes('INSERT INTO')) {
      if (fingerprint) return null;
      fingerprint = args[4];
      return { command_id: key };
    }
    return { state: 'unknown', request_hash: fingerprint };
  });
  try {
    expect((await fiscal.submit(user, { action: 'open', key })).state).toBe('unknown');
    expect((await fiscal.submit(user, { action: 'open', key })).state).toBe('unknown');
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    send.mockRestore();
  }
});
test('receipt uses authenticated salon, paid document and configured VAT; rejects incomplete tax setup', async () => {
  stock.detail.mockResolvedValue({
    origin: 'loyalpro',
    status: 'posted',
    kind: 'sale',
    paymentStatus: 'paid',
    doc_date: '2026-09-10',
    total_cost: 25,
    lines: [{ qty: 1, cost_per_unit: 25, cost: 25, title: 'Товар', good_row_id: 9 }],
    payments: [{ status: 'confirmed', method: 'cash', amount: 25 }],
  });
  const result = await fiscalReceipt(user, 'sale', { documentId: 2 }, cfg);
  expect(stock.detail).toHaveBeenCalledWith(4, 2);
  expect(result.payload).toMatchObject({
    Cash: 25,
    TypeCheck: 0,
    CheckStrings: [{ Register: { Tax: 0, Amount: 25 } }],
  });
  await expect(fiscalReceipt(user, 'sale', { documentId: 2 }, { ...cfg, goodsVat: {} })).rejects.toThrow();
});
test('pass lines cannot use goods taxation by accident',async()=>{
  stock.detail.mockResolvedValue({origin:'loyalpro',status:'posted',kind:'sale',paymentStatus:'paid',
    doc_date:'2026-09-10',lines:[],abonements:[{title:'Курс',cost:10}]});
  await expect(fiscalReceipt(user,'sale',{documentId:2},cfg)).rejects.toThrow(/абонемент/i);
});
