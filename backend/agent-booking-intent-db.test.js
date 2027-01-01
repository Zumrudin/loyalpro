'use strict';

jest.mock('./config', () => ({ CHATPUSH: {} }));
jest.mock('./db', () => ({ pool: {} }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/yclients-booking', () => ({ ycCreateRecord: jest.fn() }));
jest.mock('./services/yclients-records', () => ({ ycGetRecord: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
const { Pool } = require('pg');
const { pool: bookingPool } = require('./db');
const { ycCreateRecord } = require('./services/yclients-booking');
const { ycGetRecord } = require('./services/yclients-records');
const { createBookingRecord, buildIdempotencyKey } = require('./services/agent/booking');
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

  const draft = dialogKey => ({ dialogKey, serviceYcId: 7, staffYcId: 8,
    datetime: '2027-01-05T13:00:00+03:00', clientPhone: 'synthetic' });

  test('a local day off blocks only its salon before any pending intent', async () => {
    const input = { ...draft('closed'), datetime: '2027-01-06T13:00:00+03:00' };
    await pool.query(`INSERT INTO journal_outbox VALUES (1, 2, '8:2027-01-06', 'queued', now(), $1)`,
      [{ kind: 'schedule', staffId: 8, date: '2027-01-06', slots: [] }]);
    const { loadSalon } = require('./services/agent/journal-schedule');
    const read = async (sql, params) => (await pool.query(sql, params)).rows[0];
    const local = await loadSalon(read, 2, '2027-01-06', '2027-01-06');
    expect(local.shifts.get('8:2027-01-06')).toEqual([]);
    expect((await loadSalon(read, 1, '2027-01-06', '2027-01-06')).shifts).toBeUndefined();
    expect((await loadSalon(read, 2, '2027-01-07', '2027-01-07')).shifts).toBeUndefined();
    expect(await createBookingRecord(2, input)).toMatchObject({ created: false, error: expect.stringMatching(/недоступно/) });
    expect(ycCreateRecord).not.toHaveBeenCalled();
    expect((await pool.query('SELECT id FROM agent_events WHERE salon_id=$1', [2])).rows).toEqual([]);
    ycCreateRecord.mockResolvedValueOnce({ id: 330 });
    expect(await createBookingRecord(1, input)).toMatchObject({ created: true });
  });

  test('the intent is durable while CRM is in flight, with no checked-out transaction', async () => {
    const input = draft('race');
    let duringCall;
    ycCreateRecord.mockImplementationOnce(async () => {
      const idle = pool.totalCount === pool.idleCount;
      const saved = await pool.query(
        'SELECT kind FROM agent_events WHERE salon_id=$1 AND idempotency_key=$2', [1, buildIdempotencyKey(input)]);
      duringCall = { idle, saved: saved.rows };
      if (idle) duringCall.repeat = await createBookingRecord(1, input);
      return { id: 501 };
    });
    expect(await createBookingRecord(1, input)).toMatchObject({ created: true, record_id: 501 });
    expect(duringCall).toMatchObject({ idle: true, saved: [{ kind: 'booking_pending' }],
      repeat: { created: false, review_required: true } });
    ycGetRecord.mockResolvedValueOnce({ id: 501, attendance: 0 });
    expect(await createBookingRecord(1, input)).toMatchObject({ duplicate: true, record_id: 501 });
    expect(ycCreateRecord).toHaveBeenCalledTimes(1);
    ycCreateRecord.mockResolvedValueOnce({ id: 502 });
    const { loadSalon } = require('./services/agent/journal-schedule');
    const read = async (sql, params) => (await pool.query(sql, params)).rows[0];
    const local = await loadSalon(read, 2, '2027-01-06', '2027-01-06');
    expect(local.shifts.get('8:2027-01-06')).toEqual([]);
    expect((await loadSalon(read, 1, '2027-01-06', '2027-01-06')).shifts).toBeUndefined();
    expect((await loadSalon(read, 2, '2027-01-07', '2027-01-07')).shifts).toBeUndefined();
    expect(await createBookingRecord(2, input)).toMatchObject({ created: true, record_id: 502 });
    ycGetRecord.mockResolvedValueOnce({ id: 501, deleted: true });
    ycCreateRecord.mockResolvedValueOnce({ id: 503 });
    expect(await createBookingRecord(1, input)).toMatchObject({ created: true, record_id: 503 });
    expect(ycCreateRecord).toHaveBeenCalledTimes(3);
  });

  test.each(['lost-response', 'failed-write'])('%s leaves the intent reserved across retries', async fault => {
    const input = draft(fault);
    if (fault === 'failed-write') {
      await pool.query(`ALTER TABLE agent_events ADD CONSTRAINT simulated_failure
        CHECK (dialog_key <> 'failed-write' OR kind <> 'booking_created')`);
      ycCreateRecord.mockResolvedValueOnce({ id: 504 });
    } else {
      ycCreateRecord.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }
    for (let i = 0; i < 2; i++) {
      expect(await createBookingRecord(1, input)).toMatchObject({ created: false, review_required: true });
    }
    expect(ycCreateRecord).toHaveBeenCalledTimes(1);
    const reserved = await pool.query(
      'SELECT kind FROM agent_events WHERE salon_id=$1 AND idempotency_key=$2', [1, buildIdempotencyKey(input)]);
    expect(reserved.rows).toHaveLength(1);
    expect(reserved.rows[0].kind).not.toBe('booking_created');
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
