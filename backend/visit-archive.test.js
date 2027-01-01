const { enrich, months, run } = require('./scripts/visit-archive');
const salon = { id: 2, yclients_company_id: 3 };
const doc = { id: 7, type_id: 7, company_id: 3, record_id: 4 };
const row = { id: 4, company_id: 3, documents: [doc, doc] };
const request = fn => fn();
test('leap year and inclusive final month', () => {
  expect(months('2024-02','2024-03')).toEqual([['2024-02-01','2024-02-29'],['2024-03-01','2024-03-31']]);
  expect(() => months('2025-01','2024-12')).toThrow();
});
test('one sale per document preserves equal payments and loyalty entries', async () => {
  const state = { payment_transactions: [1,2].map(id => ({ id, amount: 10, document_id: 7, attendance_document_id: id === 1 ? 8 : 7 })), loyalty_transactions: [{ id: 5 }] };
  const yc = { getRecord: async () => row, getSale: jest.fn(async () => ({ state })) };
  expect((await enrich(salon,row,yc,request)).sales).toEqual([{ id: 7, state }]);
  expect(yc.getSale).toHaveBeenCalledTimes(1);
});
test.each([{ company_id: 5 }, { id: 9 }, { documents: [{ ...doc, company_id: 6 }] }, { last_change_date: 'changed' }])('reject inconsistent detail %j', async patch => {
  const yc = { getRecord: async () => ({ ...row, ...patch }), getSale: jest.fn() };
  await expect(enrich(salon,row,yc,request)).rejects.toThrow('archive_validation');
  expect(yc.getSale).not.toHaveBeenCalled();
});
test('reject payment for another document', async () => {
  const yc = { getRecord: async () => row, getSale: async () => ({ state: { payment_transactions: [{ document_id: 8 }] } }) };
  await expect(enrich(salon,row,yc,request)).rejects.toThrow('archive_validation');
});
test('reject shared output directory before database access', async () => {
  await expect(run(null,null,['2','2021-11','2021-12','/tmp'])).rejects.toThrow('archive_validation');
});
test('a writable database is rejected before loading the salon', async () => {
  const stat = jest.spyOn(require('node:fs'), 'lstatSync').mockReturnValue({
    uid: process.getuid(), mode: 0o700, isDirectory: () => true,
  });
  const db = { one: jest.fn(async () => ({ transaction_read_only: 'off' })) };
  try {
    await expect(run(db,null,['2','2021-11','2021-12','/private'])).rejects.toThrow('archive_validation');
    expect(db.one).toHaveBeenCalledTimes(1);
  } finally { stat.mockRestore(); }
});
test('shared visit document retains both references', async () => {
  const detail = { ...row, visit_id: 12, documents: [{ ...doc, record_id: 8, visit_id: 12 }] };
  const state = { payment_transactions: [{ document_id: 10, attendance_document_id: 7 }] };
  const yc = { getRecord: async () => detail, getSale: async () => ({ state }) };
  const result = await enrich(salon,detail,yc,request);
  expect(result.detail.documents[0].record_id).toBe(8);
  expect(result.sales[0].state).toEqual(state);
});
