'use strict';

jest.mock('./config', () => ({ CHATPUSH: {} }));
jest.mock('./db', () => ({ pool: {} }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/yclients-booking', () => ({ ycCreateRecord: jest.fn() }));
jest.mock('./services/yclients-records', () => ({ ycGetRecord: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
const { Pool } = require('pg');
const { pool: bookingPool } = require('./db');
const { runMigrations } = require('./migrations');

const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;

// T13 checks the storage contract independently of CRM and the booking tool.
isolated('booking intent storage on isolated PostgreSQL', () => {
  const schema = `booking_intent_${process.pid}_${Date.now()}`;
  let pool;
  beforeAll(async () => {
    if (!/^\/tmp\/[\w./-]+$/.test(socket) || socket.includes('..')) throw new Error('Temporary Unix socket required');
    pool = new Pool({ host: socket, port: 55437, user: 'postgres', database: 'postgres',
      options: `-c search_path=${schema} -c statement_timeout=3000`, max: 2 });
    await pool.query(`CREATE SCHEMA ${schema}`);
    bookingPool.query = pool.query.bind(pool);
    bookingPool.connect = pool.connect.bind(pool);
    await pool.query('CREATE TABLE salons (id int PRIMARY KEY, yclients_company_id int, yclients_partner_token text, yclients_user_token text); INSERT INTO salons (id, yclients_company_id) VALUES (1, 11), (2, 22)');
    await pool.query(`CREATE TABLE journal_outbox (id bigint, salon_id integer, schedule_key text,
      status text, updated_at timestamptz, overlay jsonb)`);
    // Collect only the deployed event DDL. Other migrations never touch the fixture.
    const ddl = [];
    await runMigrations({ query: async sql => {
      if (/CREATE (?:TABLE|UNIQUE INDEX|INDEX) IF NOT EXISTS agent_events\b|ON agent_events\s*\(/i.test(sql)) ddl.push(sql);
      return { rows: /pg_advisory_unlock/.test(sql) ? [{ unlocked: true }] : [] };
    } });
    for (const sql of ddl) await pool.query(sql);
  });
  afterAll(async () => { await pool?.end(); });
  beforeEach(() => jest.clearAllMocks());

  test('Mila and the staff journal serialize a salon but leave another salon free', async () => {
    const {lockSalon} = require('./services/journal/sessions');
    const first = await pool.connect(), second = await pool.connect();
    try {
      await first.query('BEGIN');
      await lockSalon(first, 1);
      await expect(lockSalon(second, 1)).rejects.toMatchObject({code:'busy'});
      await lockSalon(second, 2);
      await first.query('COMMIT');
      await lockSalon(second, 1);
    } finally {
      first.release(true);
      second.release(true);
    }
  });

  test('only one writer reserves the intent, while another salon can reuse the key', async () => {
    const reserve = (client, salon) => client.query(
      `INSERT INTO agent_events (salon_id,dialog_key,kind,tool_name,idempotency_key)
       VALUES ($1,'synthetic','booking_pending','create_booking',$2)
       ON CONFLICT (salon_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`, [salon, 'same-intent']);
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('BEGIN');
      expect((await reserve(first, 1)).rowCount).toBe(1);
      expect((await reserve(second, 2)).rowCount).toBe(1);
      const { rows: [{ pid }] } = await second.query('SELECT pg_backend_pid() AS pid');
      const competing = reserve(second, 1);
      // Observe the actual lock wait before committing, even on a slow runner.
      const deadline = Date.now() + 1500;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        const check = await first.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid]);
        blocked = check.rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await first.query('COMMIT');
      expect((await competing).rowCount).toBe(0);
      expect(blocked).toBe(true);
      expect((await reserve(second, 1)).rowCount).toBe(0);
      const existing = await second.query(
        'SELECT kind FROM agent_events WHERE salon_id=$1 AND idempotency_key=$2', [1, 'same-intent']);
      expect(existing.rows).toEqual([{ kind: 'booking_pending' }]);
    } finally {
      first.release(true);
      second.release(true);
    }
  });
});
