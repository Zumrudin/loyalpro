'use strict';

jest.mock('./db', () => ({ db: {} }));

const { recordSale, recordRefund } = require('./services/certificate-finance');

const soldAt = new Date('2026-12-27T21:15:00Z');
const now = new Date('2026-12-28T11:00:00Z');
const sale = { id: 8, price: 2500, method: 'cash' };
const refund = { ...sale, requestId: '01234567-89ab-4cde-8f00-0123456789ab', reason: ' Ошибка продажи ' };
const source = { id: '77', kind: 'certificate_sale', origin: 'loyalpro', status: 'confirmed',
  amount: '2500.00', method: 'cash', account_id: '-9', occurred_at: soldAt, client_id: null };
const cash = { account_id: '-9', title: 'Cash', method: 'cash', is_active: true };
const card = { account_id: '-10', title: 'Card', method: 'card', is_active: true };

function client({ actor = { role: 'owner' }, settings = {}, reference = [], accounts = [cash, card], certificate = { sold_at: soldAt },
  startsAt = null, writeError, original = source, alreadyRefunded = false, refundWriteError } = {}) {
  const operation = { id: 77, salon_id: 3, gift_certificate_id: 8, kind: 'certificate_sale', origin: 'loyalpro', status: 'confirmed', amount: sale.price };
  const query = jest.fn(async (sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM users u')) return { rows: actor && sql.includes(`'${actor.role}'`) ? [actor] : [] };
    if (sql.includes('FROM gift_certificates')) return { rows: certificate ? [certificate] : [] };
    if (sql.includes('FROM finance_payment_defaults')) return { rows: [{ settings }] };
    if (sql.includes('FROM finance_cashboxes b')) return { rows: accounts };
    if (sql.includes('FROM journal_reference_cache')) return { rows: [{ payload: reference }] };
    if (sql.includes('SELECT GREATEST')) return { rows: [{ starts_at: startsAt }] };
    if (sql.startsWith('SELECT * FROM finance_operations')) return { rows: original ? [original] : [] };
    if (sql.startsWith('SELECT id FROM finance_refunds')) return { rows: alreadyRefunded ? [{ id: '33' }] : [] };
    if (sql === 'SELECT NOW() AS now') return { rows: [{ now }] };
    if (sql.startsWith('INSERT INTO finance_operations')) {
      if (writeError) throw writeError;
      if (sql.includes("'payment_reversal'")) return { rows: [{ id: '78' }] };
      return { rows: [{ ...operation, method: params[3], account_id: params[5] }] };
    }
    if (sql.startsWith('INSERT INTO finance_refunds')) {
      if (refundWriteError) throw refundWriteError;
      return { rows: [{ id: '33' }] };
    }
    if (sql.startsWith('INSERT INTO finance_acquiring_snapshots')) return { rows: [] };
    if (sql.includes('WITH expected AS')) return { rows: [{ eligible: true }] };
    throw new Error('Unexpected query');
  });
  return { query };
}

test('posts certificate price and Moscow ledger date to the unique active cash account without editable links', async () => {
  const c = client({ accounts: [cash, { ...cash, account_id: '-2', is_active: false }, card] });
  await expect(recordSale(c, 3, 5, sale)).resolves.toMatchObject({ account_id: -9 });
  expect(c.query).toHaveBeenNthCalledWith(1, expect.stringContaining('pg_advisory_xact_lock'), ['finance-cashboxes:3']);
  expect(c.query).toHaveBeenCalledWith(expect.stringContaining('WHERE salon_id=$1 AND id=$2 AND method=$3'), [3, 8, 'cash']);
  const [sql, params] = c.query.mock.calls.at(-1);
  expect(sql).toContain("AT TIME ZONE 'Europe/Moscow'");
  expect(sql).toContain("'certificate_sale',$4,$5,'confirmed','loyalpro'");
  expect(sql).not.toMatch(/manual_document_id|transfer_id/);
  expect(params).toEqual([3,8,soldAt,'cash',2500,-9,'Cash',5,'Продажа сертификата #8',null,null]);
});

const bank = { id: 21, title: 'Bank', type_slug: 'cashless', is_acquiring: false };
const acquiring = { ...bank, id: 22, title: 'Acquiring', is_acquiring: true };

test('auto-selects the only card account excluding the YClients acquiring account', async () => {
  const c = client({ accounts: [cash], reference: [acquiring, bank] });
  await expect(recordSale(c, 3, 5, { ...sale, method: 'card' })).resolves.toMatchObject({ account_id: 21 });
});

test.each([[acquiring], [bank, { ...bank, id: 23 }, acquiring]])('rejects missing or ambiguous card accounts %#', async (...reference) => {
  const c = client({ accounts: [cash], reference });
  await expect(recordSale(c, 3, 5, { ...sale, method: 'card' })).rejects.toMatchObject({ code: 'payment_account_unavailable' });
  expect(c.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});

test('posts card acquiring through the same transaction on the configured account', async () => {
  const c = client({ accounts: [card, { ...card, account_id: '-11' }],
    settings: { sale: { card: { accountId: -11 } } } });
  await recordSale(c, 3, 5, { ...sale, method: 'card' });
  expect(c.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO finance_acquiring_snapshots'), [3,77,-11]);
  expect(c.query.mock.calls.at(-1)[0]).toContain("account_title,user_id,$3,bank,counterparty_id FROM expected");
});

test.each([
  [{ actor: null }, 'forbidden'],
  [{ actor: { role: 'specialist' } }, 'forbidden'],
  [{ actor: { role: 'admin', policy: { actions: ['view'] } } }, 'forbidden'],
  [{ actor: { role: 'admin', policy: { accounts: [-10] } } }, 'forbidden'],
  [{ accounts: [card] }, 'payment_account_unavailable'],
  [{ accounts: [cash, { ...cash, account_id: '-2' }] }, 'payment_account_unavailable'],
  [{ certificate: null }, 'certificate_sale_unavailable'],
  [{ settings: { sale: { cash: { enabled: false } } } }, 'payment_method_disabled'],
  [{ startsAt: '2026-12-29' }, 'before_opening'],
])('rejects invalid sale context %# before recording money', async (options, code) => {
  const c = client(options);
  await expect(recordSale(c, 3, 5, sale)).rejects.toMatchObject({ code });
  expect(c.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});

test('propagates the ledger write error to the caller for rollback', async () => {
  const writeError = new Error('write failed');
  const c = client({ writeError });
  await expect(recordSale(c, 3, 5, sale)).rejects.toBe(writeError);
});

test('a cashier with no financial permission cannot record a sale', async () => {
  await expect(recordSale(client({ actor: { role: 'admin_cashier' } }), 3, 5, sale)).rejects.toMatchObject({ status: 403 });
});

test('refunds the price on the original cashbox even after the default changed', async () => {
  const c = client({ actor: { role: 'admin_cashier', policy: { actions: ['refund'], accounts: [-9] } },
    settings: { sale: { cash: { accountId: -11 } } }, accounts: [cash, { ...cash, account_id: '-11' }] });
  await expect(recordRefund(c, 3, 5, refund)).resolves.toEqual({ refundId: '33', operationId: '78' });
  expect(c.query).toHaveBeenCalledWith(expect.stringMatching(/WHERE salon_id=\$1 AND gift_certificate_id=\$2.*FOR UPDATE/s), [3, 8]);
  expect(c.query).toHaveBeenCalledWith(expect.stringContaining("'payment_reversal',$3,-$4::numeric"),
    [3, now, 'cash', '2500.00', '-9', 'Cash', null, null, 5, 'Ошибка продажи']);
  expect(c.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO finance_refunds'),
    [3, '77', '78', null, null, expect.any(String), expect.stringMatching(/^[0-9a-f]{64}$/), '2500.00']);
});

test.each([
  [{ actor: null }, 'forbidden'],
  [{ actor: { role: 'admin_cashier', policy: { actions: ['manual'] } } }, 'forbidden'],
  [{ actor: { role: 'admin_cashier', policy: { accounts: [-10] } } }, 'forbidden'],
  [{ actor: { role: 'admin', policy: { historyDays: 1 } }, original: { ...source, occurred_at: new Date('2020-12-27T21:15:00Z') } }, 'forbidden'],
  [{ original: null }, 'certificate_sale_unavailable'],
  [{ original: { ...source, status: 'cancelled' } }, 'certificate_sale_unavailable'],
  [{ original: { ...source, amount: '2499.99' } }, 'certificate_sale_unavailable'],
  [{ original: { ...source, method: 'card' } }, 'certificate_sale_unavailable'],
  [{ alreadyRefunded: true }, 'refund_unavailable'],
  [{ accounts: [{ ...cash, is_active: false }] }, 'validation'],
  [{ accounts: [{ ...cash, method: 'card' }] }, 'refund_unavailable'],
  [{ startsAt: '2026-12-29' }, 'before_opening'],
])('rejects invalid refund context %# before recording money', async (options, code) => {
  const c = client(options);
  await expect(recordRefund(c, 3, 5, refund)).rejects.toMatchObject({ code });
  expect(c.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});

test('reports a reused financial refund key and lets the caller roll back the reversal', async () => {
  const c = client({ refundWriteError: { code: '23505', constraint: 'finance_refunds_salon_id_request_key_key' } });
  await expect(recordRefund(c, 3, 5, refund)).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
});
