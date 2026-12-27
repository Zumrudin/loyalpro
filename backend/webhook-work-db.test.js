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
    await worker.recoverSalon(salon);
    expect(await read(job)).toMatchObject({ state: 'review', review: ['notifications'] });
    expect(loyalty.processRecordEvent).not.toHaveBeenCalled();
    expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
    expect(ycGet).not.toHaveBeenCalled();
  });

  test('only fresh client data is applied once, without an open transaction during CRM read', async () => {
    const job = await receive(['client']);
    await expire(job);
    let idle;
    ycGet.mockImplementationOnce(async () => {
      idle = mockPool.totalCount === mockPool.idleCount;
      return { id: 9, name: 'synthetic', visits: 4 };
    });
    await worker.recoverSalon(salon);
    await worker.recoverSalon(salon);
    expect(idle).toBe(true);
    expect(ycGet).toHaveBeenCalledTimes(1);
    expect(await read(job)).toMatchObject({ state: 'done', remaining: [], review: [] });
    expect((await mockPool.query('SELECT visits_count FROM clients WHERE salon_id=1 AND yclients_client_id=9')).rows)
      .toEqual([{ visits_count: 4 }]);
  });

  test('failure after the only automatic CRM read goes to review, queue ages remain observable', async () => {
    const job = await receive(['client'], 17);
    await expire(job);
    ycGet.mockRejectedValueOnce(Error('test-crm'));
    await worker.recoverSalon(salon);
    await worker.recoverSalon(salon);
    expect(ycGet).toHaveBeenCalledTimes(1);
    expect(await read(job)).toMatchObject({ state: 'review', review: ['client'] });
    await mockPool.query("UPDATE webhook_work SET created_at=now()-interval '10 minutes' WHERE salon_id=$1 AND log_id=$2", [1, job.id]);
    const metrics = await work.metrics(1);
    expect(metrics.review).toBeGreaterThan(0);
    expect(metrics.oldest_seconds).toBeGreaterThanOrEqual(600);
    expect((await work.metrics(2)).review).toBe(0);
  });

  test('a failed live refresh is retried once, a second crash goes to review', async () => {
    const job = await receive(['client'], 24);
    await work.finish(job, 'failed', ['client'], [], 'read_failed', 1);
    expect((await work.metrics(1)).failed).toBe(1);
    expect(await work.claim(1)).toBeNull();
    await expire(job);
    expect((await work.claim(1)).recovery_attempted).toBe(false);
    await expire(job);
    await worker.recoverSalon(salon);
    expect(await read(job)).toMatchObject({ state: 'review', review: ['client'] });
    expect(ycGet).not.toHaveBeenCalled();
  });

  test('an expired or reassigned owner cannot save a late CRM response', async () => {
    const job = await receive(['client'], 25);
    job.started = Date.now();
    ycGet.mockImplementationOnce(async () => {
      await expire(job);
      await work.claim(1);
      return { id: 25, name: 'synthetic' };
    });
    await expect(worker.refreshClient(salon, job, 25)).rejects.toMatchObject({ code: 'client_superseded' });
    expect((await mockPool.query('SELECT 1 FROM clients WHERE salon_id=1 AND yclients_client_id=25')).rows).toEqual([]);
    await expect(work.finish(job, 'done', [], [], null, 0)).rejects.toThrow();
    await expire(job);
    await worker.recoverSalon(salon);
    expect((await read(job)).state).toBe('review');
  });

  test('a slower live CRM read cannot overwrite the next delivery', async () => {
    const first = await receive(['client'], 27);
    first.started = Date.now();
    ycGet.mockImplementationOnce(async () => {
      const newer = await receive(['client'], 27);
      newer.started = Date.now();
      ycGet.mockResolvedValueOnce({ id: 27, name: 'synthetic', visits: 4 });
      await worker.refreshClient(salon, newer, 27);
      return { id: 27, name: 'synthetic', visits: 1 };
    });
    await expect(worker.refreshClient(salon, first, 27)).rejects.toMatchObject({ code: 'client_superseded' });
    await work.finish(first, 'review', [], ['client'], 'client_superseded', 1);
    expect((await mockPool.query('SELECT visits_count FROM clients WHERE salon_id=1 AND yclients_client_id=27')).rows)
      .toEqual([{ visits_count: 4 }]);
  });

  test('lost final checkpoint rolls back the client write', async () => {
    const job = await receive(['client'], 28);
    job.started = Date.now();
    ycGet.mockResolvedValueOnce({ id: 28, name: 'synthetic' });
    const finish = jest.spyOn(work, 'finish').mockRejectedValueOnce(Error('checkpoint failed'));
    try {
      await expect(worker.refreshClient(salon, job, 28)).rejects.toThrow('checkpoint failed');
    } finally { finish.mockRestore(); }
    expect((await mockPool.query('SELECT 1 FROM clients WHERE salon_id=1 AND yclients_client_id=28')).rows).toEqual([]);
    expect(await read(job)).toMatchObject({ state: 'running', remaining: ['client'] });
    await work.finish(job, 'review', [], ['client'], 'test', 1);
  });

  test('a later deletion supersedes a pending client refresh', async () => {
    const job = await receive(['client'], 26);
    await expire(job);
    const deletion = await work.receive(salon, { resource: 'client', status: 'delete', data: { id: 26 } }, []);
    await work.finish(deletion, 'done', [], [], null, 0);
    ycGet.mockResolvedValueOnce({ id: 26, name: 'synthetic' });
    await worker.recoverSalon(salon);
    expect((await read(job)).state).toBe('review');
    expect((await mockPool.query('SELECT 1 FROM clients WHERE salon_id=1 AND yclients_client_id=26')).rows).toEqual([]);
  });

  test('mismatched company and interrupted financial work never trigger automatic external calls', async () => {
    const job = await receive(['client'], 31);
    await expire(job);
    const payment = await work.receive(salon, { resource: 'finances_operation', data: { id: 1 } }, ['finance', 'loyalty']);
    await expire(payment);
    await worker.recoverSalon({ ...salon, yclients_company_id: 'changed' });
    expect((await read(job)).review).toEqual(['client']);
    expect((await read(payment)).review).toEqual(['finance', 'loyalty']);
    expect(loyalty.processFinancesOperation).not.toHaveBeenCalled();
    expect(ycGet).not.toHaveBeenCalled();
  });

  test('one tick is bounded even when the backlog is larger', async () => {
    const jobs = [];
    for (let i=0; i<6; i++) {
      const job = await receive(['record', 'notifications']);
      await expire(job);
      jobs.push(job);
    }
    await worker.recoverSalon(salon);
    const rows = await Promise.all(jobs.map(read));
    expect(rows.filter(row => row.state === 'review')).toHaveLength(5);
    expect(rows.filter(row => row.state === 'running')).toHaveLength(1);
    expect(loyalty.processRecordEvent).not.toHaveBeenCalled();
    await worker.recoverSalon(salon);
  });

  test('an invalid work plan rolls back receipt and cross-salon references are rejected', async () => {
    await expect(receive(null, 37)).rejects.toThrow();
    expect((await mockPool.query('SELECT 1 FROM webhook_logs WHERE salon_id=1 AND resource_id=$1', ['37'])).rows).toEqual([]);
    const job = await receive([], 38);
    await expect(mockPool.query(`UPDATE webhook_work SET salon_id=$1 WHERE salon_id=$2 AND log_id=$3`,
      [2, 1, job.id])).rejects.toMatchObject({ code: '23503' });
  });
});
