'use strict';

jest.mock('./middleware/auth', () => ({
  ...jest.requireActual('./middleware/auth'),
  auth: (_req, _res, next) => next(),
}));
jest.mock('./db', () => ({ pool: { connect: jest.fn() }, db: { query: jest.fn() } }));
jest.mock('./services/client-profile', () => ({}));
jest.mock('./services/loyalty', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('./logger', () => ({ createLogger: () => ({ warn: jest.fn() }) }));

const { pool, db } = require('./db');
const { apiAuthGuard } = require('./routes/index');
const clients = require('./routes/clients');

// Exercise the API guard, route middleware and actual finance writer together.
async function adjust(amount, { balance = 30, delta = 0, unresolved = false, role = 'owner', salonId = 1 } = {}) {
  const writes = { balances: [], loyalty: [], finance: [] };
  const query = jest.fn(async (sql, args) => {
    if (/SELECT .* FROM clients .*FOR UPDATE/i.test(sql)) {
      if (!/salon_id\s*=\s*\$2/i.test(sql) || Number(args[0]) !== 10 || args[1] !== 1) return { rows: [] };
      return { rows: [{ id: 10, salon_id: 1, bonus_balance: balance, yclients_card_id: 44 }] };
    }
    if (/AS local_bonus_delta/.test(sql)) return {rows:[{bonus_balance:balance,local_bonus_delta:delta,unresolved}]};
    if (/SELECT yclients_client_id FROM clients/.test(sql)) return { rows: [{ yclients_client_id: 7 }] };
    if (/UPDATE clients SET bonus_balance/i.test(sql)) writes.balances.push(args[0]);
    if (/SELECT bonus_balance FROM clients WHERE id=\$1 AND salon_id=\$2/i.test(sql)) {
      return { rows: [{ bonus_balance: writes.balances.at(-1) }] };
    }
    if (/INSERT INTO loyalty_card_transactions/i.test(sql)) {
      const [salon_id, client_id, yclients_card_id, type, amount, balance_after] = args;
      const row = { id: 71, salon_id, client_id, yclients_card_id, type, amount, balance_after };
      writes.loyalty.push(row);
      return { rows: [row] };
    }
    if (/INSERT INTO finance_operations/i.test(sql)) {
      const columns = sql.match(/finance_operations\(([^)]+)\)/)[1].split(',');
      const row = Object.fromEntries(columns.map((key, i) => [key, args[i]]));
      writes.finance.push(row);
      return { rows: [row] };
    }
    return { rows: [] };
  });
  db.query.mockImplementation(query);
  pool.connect.mockResolvedValue({ query, release: jest.fn() });
  const req = {
    method: 'POST', path: '/clients/10/bonus', url: '/10/bonus',
    user: { role, salonId, userId: 7 }, body: { amount, salon_id: 1 },
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body, writes, query }); },
    };
    apiAuthGuard(req, res, () => clients(req, res, err => reject(err || new Error('Missing bonus route'))));
  });
}

beforeEach(() => jest.clearAllMocks());

test.each([-30, -10, 10])('manual adjustment %i matches both ledgers and the response', async amount => {
  const { status, body, writes, query } = await adjust(amount);
  expect(status).toBe(200);
  expect(body).toMatchObject({ ok: true, newBalance: 30 + amount });
  expect(writes.balances).toEqual([body.newBalance]);
  const delta = body.newBalance - 30;
  expect(writes.loyalty).toEqual([expect.objectContaining({
    salon_id: 1, client_id: 10, yclients_card_id: 44, amount: delta, balance_after: body.newBalance,
  })]);
  expect(db.query).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/SELECT yclients_client_id FROM clients WHERE id=\$1 AND salon_id=\$2/), [10, 1, 71, amount, null]);
  expect(writes.finance).toEqual([expect.objectContaining({
    salon_id: 1, client_id: 10, amount: delta, loyalty_txn_id: writes.loyalty[0].id,
    kind: 'bonus_adjustment', origin: 'staff', method: 'bonus', user_id: 7,
  })]);
});

test.each([[30, -50], [0, -1], [30, 0], [30, 1.5], [30, '10'], [30, true], [30, 2147483648], [30, 2147483647]])(
  'balance %i, invalid adjustment %p leaves every register untouched', async (balance, amount) => {
    const { status, writes } = await adjust(amount, { balance });
    expect(writes).toEqual({ balances: [], loyalty: [], finance: [] });
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  },
);

test.each(['specialist', 'admin_cashier'])('%s cannot make adjustments', async role => {
  expect((await adjust(-10, { role })).status).toBe(403);
  expect(pool.connect).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});

test('salon supplied in the body cannot grant access to another salon', async () => {
  const { status, writes } = await adjust(-10, { salonId: 2 });
  expect(status).toBe(404);
  expect(writes).toEqual({ balances: [], loyalty: [], finance: [] });
});

test('manual debit checks confirmed local movements and outstanding operations', async () => {
  for (const opts of [{delta:-25},{unresolved:true}]) {
    const result = await adjust(-10,opts);
    expect(result.status).toBe(409);
    expect(result.writes.balances).toEqual([]);
  }
  expect((await adjust(-5,{delta:-25})).body.newBalance).toBe(0);
});
