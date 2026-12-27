'use strict';

jest.mock('./config', () => ({ CHATPUSH: {} }));
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { runMigrations, CASHBACK_OPERATIONS_DDL } = require('./migrations');

const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
const bootstrap = () => fs.readFileSync(path.join(__dirname, 'scripts/bootstrap-base-schema.sql'), 'utf8');

isolated('cashback operation migration on isolated PostgreSQL', () => {
  let db;
  const query = (sql, params) => db.query(sql, params);
  const oldClaim = (salon, client) => query(`INSERT INTO finances_log
    (salon_id, yclients_record_id, client_id, event_status, cashback_amount, processed)
    VALUES ($1, 701, $2, 'create', -1, false)
    ON CONFLICT (yclients_record_id) DO NOTHING RETURNING salon_id`, [salon, client]);

  async function seed() {
    await query(`INSERT INTO salons(id,name) VALUES (1,'A'),(2,'B');
      INSERT INTO clients(id,salon_id) VALUES (11,1),(12,1),(22,2);
      INSERT INTO loyalty_card_transactions(id,salon_id,client_id,amount) VALUES
        (101,1,11,30),(102,1,11,-30),(103,1,12,30),(201,2,22,30);`);
  }

  beforeAll(async () => {
    if (!/^\/tmp\/[\w./-]+$/.test(socket) || socket.includes('..')) throw new Error('Temporary Unix socket required');
    // The full legacy runner looks up enum names database-wide in pg_type.
    // Use a fresh database in the disposable test cluster, not a shared schema.
    const options = { host: socket, port: 55437, user: 'postgres', options: '-c statement_timeout=5000' };
    const database = `cashback_test_${process.pid}_${Date.now()}`;
    const admin = new Client({ ...options, database: 'postgres' });
    await admin.connect();
    try { await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`); }
    finally { await admin.end(); }
    db = new Client({ ...options, database });
    await db.connect();
    await query(bootstrap());
  });

  afterAll(async () => { if (db) await db.end(); });

  test('clean bootstrap and full rerun preserve the legacy claim and global index', async () => {
    // Simulate the old writer just before applying the new table DDL.
    let oldRows = 0;
    await runMigrations({ query: async (sql, params) => {
      if (sql === CASHBACK_OPERATIONS_DDL) {
        await seed();
        oldRows = (await oldClaim(1, 11)).rowCount;
      }
      return query(sql, params);
    } });
    expect(oldRows).toBe(1);
    await runMigrations(db);
    const trigger = await query(`SELECT 1 FROM pg_trigger WHERE tgrelid='users'::regclass
      AND tgname='staff_permission_role_changed' AND tgenabled='O'`);
    expect(trigger.rowCount).toBe(1);
    expect((await oldClaim(2, 22)).rowCount).toBe(0);
    expect((await query('SELECT client_id FROM finances_log WHERE salon_id=1 AND yclients_record_id=701')).rows)
      .toEqual([{ client_id: 11 }]);
    expect((await query('SELECT 1 FROM cashback_operations WHERE salon_id IN (1,2)')).rowCount).toBe(0);
  }, 20000);

  describe('new table on a clean bootstrap', () => {
    beforeAll(async () => {
      const schema = `cashback_clean_${process.pid}_${Date.now()}`;
      await query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
      await query(bootstrap());
      await seed();
      await query(CASHBACK_OPERATIONS_DDL);
    });
    beforeEach(async () => { await query('BEGIN'); });
    afterEach(async () => { await query('ROLLBACK'); });

    function insert({ salon = 1, record = 701, cycle = 1, kind = 'accrual', client = 11, amount = 30,
      state = 'pending', txn = null, sourceClient = null, source = null, sourceAmount = null } = {}) {
      return query(`INSERT INTO cashback_operations
        (salon_id,yclients_record_id,cycle,kind,client_id,amount,state,loyalty_txn_id,source_client_id,source_loyalty_txn_id,source_amount)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [salon, record, cycle, kind, client, amount, state, txn, sourceClient, source, sourceAmount]);
    }
    const accrual = { state: 'confirmed', txn: 101 };
    const reversal = { kind: 'reversal', amount: -30, sourceClient: 11, source: 101, sourceAmount: 30 };
    const next = { cycle: 2, client: 12, sourceClient: 11, source: 102, sourceAmount: -30 };

    test('same external ID works across salons, unknown result blocks a repeated claim', async () => {
      await insert({ state: 'unknown' });
      await insert({ salon: 2, client: 22 });
      await query(CASHBACK_OPERATIONS_DDL);
      await expect(insert({ client: 12 })).rejects.toMatchObject({ code: '23505' });
    });

    test('confirmed reversal enables a new cycle, including a different recipient', async () => {
      await insert(accrual);
      await insert({ ...reversal, state: 'confirmed', txn: 102 });
      await insert({ ...next, state: 'confirmed', txn: 103 });
      await expect(insert(reversal)).rejects.toMatchObject({ code: '23505' });
    });

    test.each([
      ['foreign client', { client: 22 }, '23503'],
      ['foreign transaction', { ...accrual, txn: 201 }, '23503'],
      ['another recipient’s transaction', { ...accrual, txn: 103 }, '23503'],
      ['amount disagrees with posting', { ...accrual, amount: 25 }, '23503'],
      ['unknown state value', { state: 'other' }, '23514'],
      ['missing confirmed posting', { state: 'confirmed' }, '23514'],
      ['unconfirmed posting', { state: 'unknown', txn: 101 }, '23514'],
      ['missing reversal reference', { kind: 'reversal', amount: -30 }, '23514'],
      ['cycle without confirmed reversal', next, '23503'],
      ['skipped cycle', { cycle: 3 }, '23514'],
    ])('rejects %s', async (_label, values, code) => {
      await expect(insert(values)).rejects.toMatchObject({ code });
    });

    test('partial reversal can be reserved without exceeding the accrual', async () => {
      await insert(accrual);
      await insert({ ...reversal, amount: -20 });
    });

    test.each([
      ['falsified accrual amount', { ...reversal, amount: -50, sourceAmount: 50 }, '23503'],
      ['over-reversal', { ...reversal, amount: -50 }, '23514'],
      ['recipient changed', { ...reversal, client: 12 }, '23514'],
      ['another record', { ...reversal, record: 702 }, '23503'],
      ['another salon', { ...reversal, salon: 2, client: 22, sourceClient: 22 }, '23503'],
      ['another cycle', { ...reversal, cycle: 2 }, '23503'],
      ['reusing an existing posting', { ...accrual, record: 702 }, '23505'],
    ])('rejects invalid link — %s', async (_label, values, code) => {
      await insert(accrual);
      await expect(insert(values)).rejects.toMatchObject({ code });
    });
  });
});
