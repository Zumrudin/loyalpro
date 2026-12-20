'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() }, withTransaction: jest.fn() }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn() }));
const manual = require('./services/finance-manual');
const { db, withTransaction } = require('./db');
const refs = require('./services/journal/reference-cache');
const input = () => ({ idempotencyKey: '00000000-0000-4000-8000-000000000001', articleId: 'materials',
  accountId: 11, recipientType: 'counterparty', recipientId: 21, occurredAt: '2026-11-27T00:15:00+03:00', amount: '125.50', comment: '' });
beforeEach(() => jest.clearAllMocks());
test('server normalizes a decimal without losing cents and dates across Moscow midnight', () => {
  expect(manual.normalize(input())).toMatchObject({ amount: '125.50', occurredAt: '2026-11-26T21:15:00.000Z' });
  expect(manual.amountDecimal('0,01')).toBe('0.01');
  expect(manual.amountDecimal('9999999999.99')).toBe('9999999999.99');
});
test.each(['0', '-1', '1.001', '1e3', 'Infinity', '', '10000000000', {}, null])('rejects invalid money %p', value => {
  expect(() => manual.normalize({ ...input(), amount: value })).toThrow();
});
test.each(['2026-02-30T11:00:00+03:00', '2026-11-27T24:00:00+03:00', '2026-11-27T11:60:00+03:00',
  '2026-11-27T11:00:00Z', '1999-01-01T11:00:00+03:00'])('rejects invalid or implicit timezone %s', occurredAt => {
  expect(() => manual.normalize({ ...input(), occurredAt })).toThrow();
});
test.each([{ recipientType: '__proto__' }, { recipientType: 'constructor' }, { articleId: 'unknown' },
  { recipientId: 0 }, { accountId: {} }, { idempotencyKey: 'arbitrary' }, { comment: 'x'.repeat(2001) }])('rejects invalid document %p', patch => {
  expect(() => manual.normalize({ ...input(), ...patch })).toThrow();
  expect(withTransaction).not.toHaveBeenCalled();
});
test('client cannot set sign, author, tenant or status', () => {
  const n = manual.normalize({ ...input(), salonId: 99, userId: 99, status: 'failed', direction: 'income' });
  expect(n).not.toHaveProperty('salonId'); expect(n).not.toHaveProperty('userId');
  expect(n).not.toHaveProperty('status'); expect(n).not.toHaveProperty('direction');
  expect(manual.ARTICLES.find(a => a.id === n.articleId).direction).toBe('expense');
});
test.each(['__proto__', 'constructor', [], 'bogus'])('lookup rejects unowned dictionary key %p', async type => {
  await expect(manual.recipients(1, type, '')).rejects.toThrow(); expect(db.any).not.toHaveBeenCalled();
});
test('lookup parameterizes text, scopes tenant, escapes wildcards and limits disclosure', async () => {
  db.any.mockResolvedValue([{ id: 1, name: 'Synthetic' }]);
  expect(await manual.recipients(3, 'client', '%_')).toEqual([{ id: 1, name: 'Synthetic' }]);
  expect(db.any.mock.calls[0][0]).toContain('salon_id=$1');
  expect(db.any.mock.calls[0][0]).toContain('LIMIT 50');
  expect(db.any.mock.calls[0][1]).toEqual([3, '%\\%\\_%']);
});
test('selectable accounts are tenant reference IDs, not historical title guesses', async () => {
  refs.getReference.mockResolvedValue([{ id: 1, title: 'Cash', type_slug: 'cash' }, { id: 2, title: 'Cash', type_slug: 'cashless' }, { title: 'Unknown' }]);
  expect(await manual.accounts(3)).toEqual([{ id: 1, title: 'Cash', method: 'cash' }, { id: 2, title: 'Cash', method: 'card' }]);
  expect(refs.getReference).toHaveBeenCalledWith(3, 'accounts');
});
