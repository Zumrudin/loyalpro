'use strict';
// Opt-in isolated Unix-socket PostgreSQL. No application DB/configuration imported.
jest.mock('./db', () => ({ db: { query: jest.fn() } }));
jest.mock('./config', () => ({ STOCK_LEDGER: 'false' }));
jest.mock('./logger', () => ({ createLogger: () => ({ warn() {}, info() {}, error() {} }) }));
const { Pool } = require('pg');
const { db } = require('./db');
const { upsertGoodsTransaction } = require('./services/economics/store');
const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
isolated('goods tombstones on isolated PostgreSQL', () => {
  let pool, client;
  const schema = `goods_tombstones_${process.pid}_${Date.now()}`;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('Only an isolated /tmp Unix socket is allowed');
    pool = new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres', max: 1, connectionTimeoutMillis: 5000 });
    client = await pool.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE goods_transactions (
      salon_id int NOT NULL, yclients_txn_id bigint NOT NULL, document_id bigint, type_id smallint,
      type_title text, good_id bigint, good_title text, storage_id bigint, unit_title text, operation_unit_type smallint,
      amount numeric(14,4) NOT NULL DEFAULT 0, cost_per_unit numeric, cost numeric, discount numeric, record_id bigint,
      service_id bigint, service_title text, master_id bigint, supplier_title text, create_date timestamptz,
      last_change_date timestamptz, raw jsonb, source text NOT NULL, deleted_at timestamptz, updated_at timestamptz DEFAULT NOW(),
      UNIQUE(salon_id, yclients_txn_id))`);
    db.query.mockImplementation((sql, params) => client.query(sql, params));
  });
  beforeEach(async () => client.query('BEGIN'));
  afterEach(async () => client.query('ROLLBACK'));
  afterAll(async () => {
    if (client) { await client.query(`DROP SCHEMA ${schema} CASCADE`); client.release(); }
    if (pool) await pool.end();
  });
  const options = status => ({ status, source: 'webhook' });
  const row = (time, id = 77) => ({ yclients_txn_id: id, amount: 2, good_id: 8, good_title: 'Synthetic goods',
    cost: 40, type_id: 3, last_change_date: time, raw: { id, amount: 2 } });
  const stored = async (salon = 1, id = 77) => (await client.query('SELECT * FROM goods_transactions WHERE salon_id=$1 AND yclients_txn_id=$2', [salon, id])).rows[0];
  test('unknown delete blocks older/undated create and permits a strictly newer restoration', async () => {
    const time = '2026-11-27T10:00:00Z';
    await upsertGoodsTransaction(1, { yclients_txn_id: 77, last_change_date: time }, options('delete'));
    let saved = await stored();
    expect(Number(saved.amount)).toBe(0); expect(saved.raw).toEqual({ _tombstone: true });
    expect(saved.deleted_at.toISOString()).toBe('2026-11-27T10:00:00.000Z');
    await upsertGoodsTransaction(1, row('2026-11-27T09:00:00Z'), options('create'));
    expect((await stored()).raw).toEqual({ _tombstone: true });
    await upsertGoodsTransaction(1, row(null), options('create'));
    saved = await stored(); expect(saved.deleted_at).not.toBeNull(); expect(saved.last_change_date.toISOString()).toBe('2026-11-27T10:00:00.000Z');
    await upsertGoodsTransaction(1, row(time), options('update'));
    expect((await stored()).deleted_at).not.toBeNull();
    await upsertGoodsTransaction(1, row('2026-11-27T11:00:00Z'), options('update'));
    saved = await stored(); expect(saved.deleted_at).toBeNull(); expect(Number(saved.amount)).toBe(2);
  });
  test('existing data and other tenant remain intact; older delete is rejected and repeated delete keeps timestamp', async () => {
    await upsertGoodsTransaction(1, row('2026-11-27T10:00:00Z'), options('create'));
    await upsertGoodsTransaction(2, row('2026-11-27T10:00:00Z'), options('create'));
    const old = await upsertGoodsTransaction(1, { yclients_txn_id: 77, last_change_date: '2026-11-27T09:00:00Z' }, options('delete'));
    expect(old.deleted).toBe(false); expect((await stored()).deleted_at).toBeNull();
    await upsertGoodsTransaction(1, { yclients_txn_id: 77, last_change_date: '2026-11-27T12:00:00Z' }, options('delete'));
    const once = await stored();
    await upsertGoodsTransaction(1, { yclients_txn_id: 77 }, options('delete'));
    const twice = await stored();
    expect(twice.deleted_at).toEqual(once.deleted_at); expect(twice.raw).toEqual({ id: 77, amount: 2 });
    expect(Number(twice.amount)).toBe(2); expect(Number(twice.cost)).toBe(40); expect(twice.good_title).toBe('Synthetic goods');
    expect((await stored(2)).deleted_at).toBeNull();
  });
  test('undated update cannot erase the newer repeated-deletion barrier', async () => {
    await upsertGoodsTransaction(1, { yclients_txn_id: 77, last_change_date: '2026-11-27T10:00:00Z' }, options('delete'));
    await upsertGoodsTransaction(1, { yclients_txn_id: 77, last_change_date: '2026-11-27T12:00:00Z' }, options('delete'));
    await upsertGoodsTransaction(1, row(null), options('update'));
    await upsertGoodsTransaction(1, row('2026-11-27T11:00:00Z'), options('create'));
    expect((await stored()).deleted_at).not.toBeNull();
    expect((await stored()).last_change_date.toISOString()).toBe('2026-11-27T12:00:00.000Z');
  });
});
