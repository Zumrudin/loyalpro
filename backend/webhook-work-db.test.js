'use strict';

jest.mock('./config', () => ({ CHATPUSH: {} }));
jest.mock('./db', () => {
  const query = (...args) => mockPool.query(...args);
  const one = async (...args) => (await query(...args)).rows[0] || null;
  return { db: { one, oneOrNone: one, query, any: async (...args) => (await query(...args)).rows },
    withTransaction: async run => {
      const conn = await mockPool.connect();
      try {
        await conn.query('BEGIN');
        const result = await run(conn);
        await conn.query('COMMIT');
        return result;
      } catch (e) { await conn.query('ROLLBACK'); throw e; }
      finally { conn.release(); }
    } };
});
jest.mock('./logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));
jest.mock('./services/loyalty', () => ({ getLoyaltySettings: jest.fn(async () => ({})),
  processRecordEvent: jest.fn(), processFinancesOperation: jest.fn() }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
const { Pool } = require('pg');
const { runMigrations } = require('./migrations');
const { ycGet } = require('./services/yclients');
const loyalty = require('./services/loyalty');
const work = require('./services/webhook-work');
const worker = require('./services/webhook-recovery');

const socket = process.env.FINANCE_TEST_SOCKET;
let mockPool;
const isolated = socket ? describe : describe.skip;
isolated('webhook recovery on isolated PostgreSQL', () => {
  beforeAll(async () => {
    if (!/^\/tmp\/[\w./-]+$/.test(socket) || socket.includes('..')) throw Error('Temporary Unix socket required');
    const schema = 'wh_' + process.pid + '_' + Date.now();
    mockPool = new Pool({ host: socket, user: 'postgres', database: 'postgres', port: 55437,
      options: '-c search_path=' + schema + ' -c statement_timeout=3000' });
    await mockPool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE salons(id integer PRIMARY KEY, yclients_company_id text, is_active boolean DEFAULT true);
      INSERT INTO salons(id, yclients_company_id) VALUES (1,'11'),(2,'22');
      CREATE TABLE webhook_logs(id serial PRIMARY KEY, salon_id integer, event_type text, resource_id text,
        payload jsonb, processed boolean DEFAULT false, processing_ms int, error_message text, created_at timestamptz DEFAULT now());
      INSERT INTO webhook_logs (salon_id, event_type, resource_id) VALUES (1,'client','1');
      CREATE TABLE clients(salon_id int, yclients_client_id int, name text, phone text, email text, birthday date,
        total_spent numeric, visits_count int, loyalty_level text, yclients_data jsonb, synced_at timestamptz,
        updated_at timestamptz, PRIMARY KEY(salon_id, yclients_client_id))`);
    const ddl = [];
    await runMigrations({ query: async sql => {
      if (/CREATE TABLE IF NOT EXISTS webhook_work/.test(sql)) ddl.push(sql);
      return { rows: /pg_advisory_unlock/.test(sql) ? [{ unlocked: true }] : [] };
    } });
    expect(ddl).toHaveLength(1);
    await mockPool.query(ddl[0]);
    await mockPool.query(ddl[0]);
  });
  afterAll(async () => { await mockPool?.end(); });
  beforeEach(() => jest.clearAllMocks());
  const salon = { id: 1, yclients_company_id: '11' };
  const receive = (steps, id = 9) => work.receive(salon, { resource: steps?.[0] === 'client' ? 'client' : 'record',
    status: 'update', data: { id } }, steps);
  const expire = job => mockPool.query("UPDATE webhook_work SET lease_until=now()-interval '1 second' WHERE salon_id=$1 AND log_id=$2", [1, job.id]);
  const read = async job => (await mockPool.query('SELECT * FROM webhook_work WHERE salon_id=$1 AND log_id=$2', [1, job.id])).rows[0];

  test('legacy rows are not queued, competing workers and other salons cannot take a live lease', async () => {
    expect(await work.claim(1)).toBeNull();
    const job = await receive(['record', 'notifications']);
    expect(await work.claim(1)).toBeNull();
    await work.checkpoint(job, ['notifications'], []);
    await expire(job);
    expect(await work.claim(2)).toBeNull();
    const claims = (await Promise.all([work.claim(1), work.claim(1)])).filter(Boolean);
    expect(claims).toHaveLength(1);
    expect(claims[0].remaining).toEqual(['notifications']);
    await expect(work.checkpoint(job, [], [])).rejects.toThrow();
    await expect(work.checkpoint({ ...claims[0], salonId: 2 }, [], [])).rejects.toThrow();
    await expire(job);
    const before = await read(job);
    await expect(worker.recoverSalon(salon)).rejects.toMatchObject({status:410});
    expect(await read(job)).toEqual(before);
  });

  test.each([['client'],['finance','loyalty'],['record','notifications']])(
    'retirement preserves expired %s work without replay', async (...args) => {
      const job = await receive(args);
      await expire(job);
      const before = await read(job);
      await expect(worker.tick()).rejects.toMatchObject({status:410});
      await expect(worker.recoverSalon(salon)).rejects.toMatchObject({status:410});
      await expect(worker.refreshClient(salon,job,9)).rejects.toMatchObject({status:410});
      expect(await read(job)).toEqual(before);
      expect((await mockPool.query('SELECT 1 FROM clients WHERE salon_id=1')).rows).toEqual([]);
      expect(loyalty.processRecordEvent).not.toHaveBeenCalled();
      expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
      expect(ycGet).not.toHaveBeenCalled();
    });

  test('an invalid work plan rolls back receipt and cross-salon references are rejected', async () => {
    await expect(receive(null, 37)).rejects.toThrow();
    expect((await mockPool.query('SELECT 1 FROM webhook_logs WHERE salon_id=1 AND resource_id=$1', ['37'])).rows).toEqual([]);
    const job = await receive([], 38);
    await expect(mockPool.query(`UPDATE webhook_work SET salon_id=$1 WHERE salon_id=$2 AND log_id=$3`,
      [2, 1, job.id])).rejects.toMatchObject({ code: '23503' });
  });
});
