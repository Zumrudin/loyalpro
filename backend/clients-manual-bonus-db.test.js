'use strict';

jest.mock('./middleware/auth', () => ({
  ...jest.requireActual('./middleware/auth'),
  auth: (_req, _res, next) => next(),
}));
jest.mock('./db', () => ({ pool: { connect: jest.fn() }, db: { query: jest.fn() } }));
jest.mock('./services/client-profile', () => ({}));
jest.mock('./services/loyalty', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('./services/journal/reference-cache', () => ({ getReference: async () => [] }));
jest.mock('./logger', () => ({ createLogger: () => ({ warn: jest.fn() }) }));

const { Pool } = require('pg');
const { pool, db } = require('./db');
const config = require('./config');
const { FINANCE_OPS_DDL } = require('./migrations');
const finance = require('./services/finance-ops');
const clients = require('./routes/clients');

function adjust(amount) {
  return new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/10/bonus', user: { role: 'owner', salonId: 1, userId: 7 }, body: { amount } };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    clients(req, res, err => reject(err || new Error('Missing bonus route')));
  });
}

const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
isolated.each([false, true])('manual bonuses on PostgreSQL, primary=%s', primary => {
  const schema = 'manual_bonus_' + process.pid + '_' + Number(primary) + '_' + Date.now();
  const original = config.BONUS_LEDGER_PRIMARY;
  let pg;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('Isolated /tmp Unix socket required');
    config.BONUS_LEDGER_PRIMARY = primary;
    pg = new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres',
      options: `-c search_path=${schema} -c statement_timeout=4000`, connectionTimeoutMillis: 3000 });
    pool.connect.mockImplementation(() => pg.connect());
    db.query.mockImplementation((sql, args) => pg.query(sql, args));
    await pg.query(`CREATE SCHEMA ${schema};
      CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE clients(id int PRIMARY KEY, salon_id int, bonus_balance int, yclients_client_id bigint,
        yclients_card_id bigint, updated_at timestamptz, yclients_card_balance numeric);
      CREATE TABLE loyalty_card_transactions(id serial PRIMARY KEY, salon_id int, client_id int,
        yclients_card_id bigint, type text, amount numeric, balance_after numeric, title text,
        txn_date timestamptz, created_at timestamptz, record_id bigint, CHECK (amount <> -13));
      CREATE TABLE cashback_operations(salon_id int,client_id int,state text);
      CREATE TABLE journal_outbox(overlay jsonb,id int, salon_id int, steps jsonb, created_at timestamptz, updated_at timestamptz);
      CREATE TABLE journal_financial_transactions(salon_id int, client_id int, state text, created_at timestamptz, updated_at timestamptz);
      CREATE TABLE revenue_operations(id int, salon_id int, operation_at timestamptz, created_at timestamptz);
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO clients VALUES(10,1,30,44,55),(20,2,30,44,55);`);
    await pg.query(FINANCE_OPS_DDL);
  });
  afterAll(async () => {
    config.BONUS_LEDGER_PRIMARY = original;
    if (pg) {
      await pg.query(`DROP SCHEMA ${schema} CASCADE`);
      await pg.end();
    }
  });
  beforeEach(async () => {
    await pg.query(`TRUNCATE loyalty_card_transactions, finance_operations;
      UPDATE clients SET bonus_balance=30 WHERE salon_id=1 AND id=10;
      INSERT INTO finance_operations(salon_id, occurred_at, op_date, kind, method, amount, status, origin, client_id)
      VALUES (1,NOW(),CURRENT_DATE,'bonus_opening','bonus',30,'confirmed','opening',10)`);
  });

  async function check(balance, amounts) {
    const clients = await pg.query('SELECT bonus_balance FROM clients ORDER BY id');
    expect(clients.rows.map(r => r.bonus_balance)).toEqual([balance, 30]);
    const rows = await pg.query(`SELECT t.amount::int, t.balance_after::int, f.amount::int AS mirror,
      f.kind FROM loyalty_card_transactions t
      LEFT JOIN finance_operations f ON f.salon_id=t.salon_id AND f.client_id=t.client_id AND f.loyalty_txn_id=t.id
      WHERE t.client_id=10 AND t.salon_id=1 ORDER BY t.id`);
    expect(rows.rows).toEqual(amounts.map(amount => ({ amount, balance_after: balance, mirror: amount, kind: 'bonus_adjustment' })));
    expect((await pg.query('SELECT id FROM finance_operations')).rowCount).toBe(1 + amounts.length);
  }

  test('two sessions racing for 30 can spend 20 only once', async () => {
    const blocker = await pg.connect();
    let bothStarted;
    const ready = new Promise(resolve => { bothStarted = resolve; });
    const sessions = new Set();
    const connect = async () => {
      const conn = await pg.connect();
      return {
        query(sql, params) {
          const result = conn.query(sql, params);
          if (/FOR UPDATE/.test(sql)) {
            sessions.add(conn.processID);
            if (sessions.size === 2) bothStarted();
          }
          return result;
        },
        release: () => conn.release(),
      };
    };
    pool.connect.mockImplementationOnce(connect).mockImplementationOnce(connect);
    await blocker.query('BEGIN');
    try {
      await blocker.query('SELECT id FROM clients WHERE salon_id=1 AND id=10 FOR UPDATE');
      const both = Promise.all([adjust(-20), adjust(-20)]);
      await Promise.race([ready, both.then(() => { throw new Error('Missing row lock'); })]);
      await blocker.query('COMMIT');
      const results = await both;
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(results.find(r => r.status === 200).body).toMatchObject({ ok: true, newBalance: 10 });
      await check(10, [-20]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  test('loyalty insert failure rolls back the balance', async () => {
    expect((await adjust(-13)).status).toBe(500);
    await check(30, []);
  });

  test('insufficient balance leaves both ledgers untouched, exact debit succeeds', async () => {
    expect(await adjust(-50)).toMatchObject({ status: 409, body: { error: 'Недостаточно бонусов для списания' } });
    await check(30, []);
    expect(await adjust(-30)).toMatchObject({ status: 200, body: { ok: true, newBalance: 0 } });
    await check(0, [-30]);
  });

  test('failed mirror can be recovered twice without a second debit', async () => {
    await pg.query('ALTER TABLE finance_operations ADD CONSTRAINT fail_mirror CHECK (amount <> -10)');
    try {
      expect(await adjust(-10)).toMatchObject({ status: 200, body: { ok: true, newBalance: 20 } });
      expect((await pg.query('SELECT bonus_balance FROM clients WHERE salon_id=1 AND id=10')).rows[0].bonus_balance).toBe(20);
      expect((await pg.query('SELECT id FROM finance_operations WHERE salon_id=1 AND loyalty_txn_id IS NOT NULL')).rowCount).toBe(0);
    } finally {
      await pg.query('ALTER TABLE finance_operations DROP CONSTRAINT fail_mirror');
    }
    for (let i = 0; i < 2; i++) {
      expect(await finance.syncSources(1)).toMatchObject({ loyalty: 1, errors: 0 });
      await check(20, [-10]);
    }
  });

  if (primary) test('a stale primary ledger cannot silently change the effective adjustment', async () => {
    await pg.query("UPDATE finance_operations SET amount=35 WHERE salon_id=1 AND client_id=10 AND kind='bonus_opening'");
    expect((await adjust(-10)).status).toBe(409);
    await check(30, []);
  });
});
