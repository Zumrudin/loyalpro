'use strict';

// The opt-in suite uses the disposable PostgreSQL socket, with all YClients reads mocked.
jest.mock('./db', () => ({ db: { any: jest.fn() }, withTransaction: jest.fn() }));
const { Pool } = require('pg');
const { db, withTransaction } = require('./db');
const { PAYROLL_ABONEMENT_DDL } = require('./migrations');
const { enrichRecords, syncPeriod } = require('./services/economics/abonements');

const service = (id, amount = 1) => ({ id, amount, cost_to_pay: 0, cost: 0, cost_per_unit: 2000, discount: 0 });
const document = (id, fields = {}) => ({ id, type_id: 7, ...fields });
const item = (id, serviceId, amount = 1, recordId = 710) => ({ id, type: 'service', record_id: recordId, service_id: serviceId, amount });
const use = (id, itemId, amount, fields = {}) => ({ id, sale_item_id: itemId, sale_item_type: 'service', status_id: 1,
  type_id: 9, loyalty_abonement_id: 555, amount, ...fields });
const sale = (items, loyalty_transactions = []) => ({ state: { items, loyalty_transactions } });
const salon = (id = 1) => ({ id, yclients_company_id: id + 100 });
const day = '2026-08-15';
const record = (services = [service(21)], record_id = 710) => ({ record_id, visit_date: day, services });
const opts = (getSale, config = {}) => ({ getSale, sleep: async () => {}, ...config });

test('deployment before migration serves missing data without masking other database failures', async () => {
  db.any.mockRejectedValueOnce(Object.assign(new Error('relation payroll_abonement_checks does not exist'), { code: '42P01' }));
  await expect(enrichRecords(1, [record()])).resolves.toEqual([
    { ...record(), abonement_status: 'missing', abonement_by_service: {} },
  ]);
  db.any.mockRejectedValueOnce(new Error('database unavailable'));
  await expect(enrichRecords(1, [record()])).rejects.toThrow('database unavailable');
  expect(withTransaction).not.toHaveBeenCalled();
});

test.each(['2026-02-30T10:00:00Z', '2026-08-15T10:00:00', new Date(NaN), '2026-08-16T10:00:00Z'])
  ('rejects an invalid or future refresh cutoff %s', async refreshBefore => {
    const getSale = jest.fn();
    const now = new Date('2026-08-15T10:00:00Z');
    await expect(syncPeriod(salon(), day, day, opts(getSale, { now, refreshBefore })))
      .rejects.toMatchObject({ code: 'BAD_PERIOD' });
    expect(getSale).not.toHaveBeenCalled();
  });

const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
isolated('payroll subscription mirror on isolated PostgreSQL', () => {
  let pool;
  let client;
  const schema = `payroll_abonements_${process.pid}_${Date.now()}`;

  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('Only an isolated /tmp Unix socket is allowed');
    pool = new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres', max: 1, connectionTimeoutMillis: 5000 });
    client = await pool.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE salons (id int PRIMARY KEY, yclients_company_id bigint NOT NULL);
      CREATE TABLE records (salon_id int NOT NULL REFERENCES salons(id), yclients_record_id bigint NOT NULL,
        visit_date date, status text, services jsonb, raw_payload jsonb, PRIMARY KEY(salon_id, yclients_record_id));`);
    await client.query(PAYROLL_ABONEMENT_DDL);
    await client.query(PAYROLL_ABONEMENT_DDL);
    db.any.mockImplementation(async (...args) => (await client.query(...args)).rows);
    withTransaction.mockImplementation(async fn => {
      await client.query('BEGIN');
      try {
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  });

  beforeEach(async () => {
    await client.query('TRUNCATE salons CASCADE');
    await client.query('INSERT INTO salons (id, yclients_company_id) VALUES (1,101), (2,102)');
  });

  afterAll(async () => {
    if (client) {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
      client.release();
    }
    if (pool) await pool.end();
  });

  async function seed({ salonId = 1, rec = record(), docs = [document(1001)], changed = '2026-08-15T12:00:00+03:00' } = {}) {
    await client.query(`INSERT INTO records (salon_id,yclients_record_id,visit_date,status,services,raw_payload)
      VALUES ($1,$2,$3,'arrived',$4::jsonb,$5::jsonb)
      ON CONFLICT (salon_id,yclients_record_id) DO UPDATE SET services=EXCLUDED.services, raw_payload=EXCLUDED.raw_payload`,
    [salonId, rec.record_id, rec.visit_date, JSON.stringify(rec.services), JSON.stringify({
      company_id: salon(salonId).yclients_company_id, attendance: 1, visit_id: 920, documents: docs, last_change_date: changed,
    })]);
  }

  async function expectStatus(status, amounts = {}, salonId = 1, rec = record()) {
    const [row] = await enrichRecords(salonId, [rec]);
    expect(row.abonement_status).toBe(status);
    expect(row.abonement_by_service).toEqual(amounts);
  }

  test('document-sized batches resume and count aggregated usage without multiplying it', async () => {
    const rec = record([service(21, 2), service(22)]);
    const docs = [document(1001), document(1002), document(9000, { type_id: 8 })];
    await seed({ rec, docs });
    const getSale = jest.fn().mockImplementation(async (_, docId) => docId === 1001
      ? sale([item(501, 21, 2)], [use(801, 501, '9000'), use(803, 501, 700, { type_id: 10 })])
      : sale([item(502, 22)], [use(802, 502, 250.55)]));

    const run = () => syncPeriod(salon(), day, day, opts(getSale, { limit: 1 }));
    await expect(run()).resolves.toEqual({ complete: false, processed: 1, pending: 1, failed: 0 });
    await expectStatus('missing', {}, 1, rec);
    await expect(run()).resolves.toEqual({ complete: true, processed: 1, pending: 0, failed: 0 });
    await expectStatus('complete', { 21: 9000, 22: 250.55 }, 1, rec);
    await seed({ rec: record([...rec.services].reverse()), docs: [...docs].reverse() });
    await expect(run()).resolves.toEqual({ complete: true, processed: 0, pending: 0, failed: 0 });
    expect(getSale.mock.calls.map(([, docId]) => docId)).toEqual([1001, 1002]);
    const { rows } = await client.query('SELECT * FROM payroll_abonement_usage ORDER BY document_id');
    expect(rows[0]).toEqual({ salon_id: 1, record_id: '710', document_id: '1001', yclients_txn_id: '801',
      sale_item_id: '501', service_id: '21', status_id: 1, amount: '9000.00' });
    expect(rows).toHaveLength(2);
  });

  test('source edits and expiry hide old usage, and a complete empty ledger removes vanished debits', async () => {
    await seed();
    const getSale = jest.fn().mockResolvedValueOnce(sale([item(501, 21)], [use(801, 501, 4500)]))
      .mockResolvedValue(sale([item(501, 21)]));
    const run = () => syncPeriod(salon(), day, day, opts(getSale));
    await expect(run()).resolves.toMatchObject({ complete: true });
    await expectStatus('complete', { 21: 4500 });
    await seed({ changed: '2026-08-15T13:00:00+03:00' });
    await expectStatus('stale');
    await expect(run()).resolves.toMatchObject({ complete: true, processed: 1 });
    await expectStatus('complete');
    const removed = await client.query('SELECT COUNT(*) FROM payroll_abonement_usage');
    expect(removed.rows[0].count).toBe('0');
    await client.query("UPDATE payroll_abonement_checks SET checked_at=NOW()-INTERVAL '31 days'");
    await expectStatus('stale');
    await expect(run()).resolves.toMatchObject({ complete: true, processed: 1 });
    await expectStatus('complete');
  });

  test('a fixed refresh cutoff detects a cancellation and skips documents already refreshed in earlier batches', async () => {
    const rec = record([service(21), service(22)]);
    await seed({ rec, docs: [document(1001), document(1002)] });
    const cutoff = new Date();
    const before = new Date(cutoff.getTime() - 1000);
    const getSale = jest.fn().mockResolvedValueOnce(sale([item(501, 21)], [use(801, 501, 4500)]))
      .mockResolvedValueOnce(sale([item(502, 22)], [use(802, 502, 6000)]))
      .mockResolvedValueOnce(sale([item(501, 21)]))
      .mockResolvedValueOnce(sale([item(502, 22)], [use(802, 502, 6000)]));
    const run = config => syncPeriod(salon(), day, day, opts(getSale, config));

    await expect(run({ now: before })).resolves.toMatchObject({ complete: true, processed: 2 });
    await expectStatus('complete', { 21: 4500, 22: 6000 }, 1, rec);
    await expect(run({ now: cutoff })).resolves.toMatchObject({ complete: true, processed: 0 });
    await expect(run({ now: cutoff, refreshBefore: cutoff, limit: 1 }))
      .resolves.toEqual({ complete: false, processed: 1, pending: 1, failed: 0 });
    await expectStatus('complete', { 22: 6000 }, 1, rec);

    const continuation = { now: new Date(cutoff.getTime() + 1000), refreshBefore: cutoff.toISOString(), limit: 1 };
    await expect(run(continuation)).resolves.toEqual({ complete: true, processed: 1, pending: 0, failed: 0 });
    await expect(run(continuation)).resolves.toEqual({ complete: true, processed: 0, pending: 0, failed: 0 });
    expect(getSale.mock.calls.map(([, docId]) => docId)).toEqual([1001, 1002, 1001, 1002]);
    const { rows } = await client.query('SELECT yclients_txn_id FROM payroll_abonement_usage');
    expect(rows).toEqual([{ yclients_txn_id: '802' }]);
  });

  test('unknown statuses and ambiguous links never become confirmed zero amounts', async () => {
    await seed();
    const getSale = jest.fn().mockResolvedValueOnce(sale([item(501, 21)], [use(801, 501, 4500, { status_id: 2 })]))
      .mockResolvedValueOnce(sale([item(501, 21)], [use(801, 21, 4500)]))
      .mockResolvedValueOnce(sale([item(501, 21, 1, 999)], [use(801, 501, 4500)]));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(syncPeriod(salon(), day, day, opts(getSale))).resolves.toEqual({ complete: false, processed: 0, pending: 1, failed: 1 });
      await expectStatus('unsupported');
    }
    await seed({ docs: [document(1001, { company_id: 102 })] });
    await expect(syncPeriod(salon(), day, day, opts(getSale))).resolves.toMatchObject({ complete: false, pending: 1 });
    expect(getSale).toHaveBeenCalledTimes(3);
    await expectStatus('unsupported');
  });

  test('missing documents and incomplete service composition remain pending', async () => {
    const rec = record([service(21), service(22)]);
    await seed({ rec, docs: [document(9000, { type_id: 8 })] });
    const getSale = jest.fn().mockResolvedValue(sale([item(501, 21)]));
    const run = () => syncPeriod(salon(), day, day, opts(getSale));
    await expect(run()).resolves.toEqual({ complete: false, processed: 0, pending: 1, failed: 0 });
    await expectStatus('missing', {}, 1, rec);
    expect(getSale).not.toHaveBeenCalled();

    await seed({ rec });
    await expect(run()).resolves.toEqual({ complete: false, processed: 1, pending: 1, failed: 0 });
    await expectStatus('unsupported', {}, 1, rec);
    getSale.mockResolvedValue(sale([item(501, 21), item(502, 22)]));
    await expect(run()).resolves.toEqual({ complete: true, processed: 1, pending: 0, failed: 0 });
    await expectStatus('complete', {}, 1, rec);
  });

  test('a retry consumes the same budget and the next batch prioritizes unattempted documents', async () => {
    await seed({ docs: [document(1001), document(1002)] });
    const limited = Object.assign(new Error('private upstream text'), { status: 429 });
    const getSale = jest.fn().mockRejectedValueOnce(limited).mockRejectedValueOnce(limited)
      .mockResolvedValue(sale([item(501, 21)]));
    await expect(syncPeriod(salon(), day, day, opts(getSale, { limit: 2 })))
      .resolves.toEqual({ complete: false, processed: 0, pending: 1, failed: 1 });
    await expect(syncPeriod(salon(), day, day, opts(getSale, { limit: 1 })))
      .resolves.toEqual({ complete: false, processed: 1, pending: 1, failed: 0 });
    await expect(syncPeriod(salon(), day, day, opts(getSale, { limit: 1 })))
      .resolves.toEqual({ complete: true, processed: 1, pending: 0, failed: 0 });
    expect(getSale.mock.calls.map(([, docId]) => docId)).toEqual([1001, 1001, 1002, 1001]);
  });

  test('identical external IDs across tenants are isolated and double claims within one tenant roll back', async () => {
    await seed({ docs: [document(1001), document(1002)] });
    await seed({ salonId: 2 });
    const getSale = jest.fn(async s => sale([item(501, 21)], [use(801, 501, s.id * 1000)]));
    await expect(syncPeriod(salon(), day, day, opts(getSale))).resolves.toEqual({ complete: false, processed: 1, pending: 1, failed: 1 });
    await expectStatus('unsupported');
    await expect(syncPeriod(salon(2), day, day, opts(getSale))).resolves.toEqual({ complete: true, processed: 1, pending: 0, failed: 0 });
    await expectStatus('complete', { 21: 2000 }, 2);

    await seed({ docs: [document(1002)] });
    await expectStatus('stale');
    await expect(syncPeriod(salon(), day, day, opts(getSale))).resolves.toMatchObject({ complete: true, processed: 1 });
    await expectStatus('complete', { 21: 1000 });
    const { rows } = await client.query('SELECT salon_id, document_id FROM payroll_abonement_usage ORDER BY salon_id');
    expect(rows).toEqual([{ salon_id: 1, document_id: '1002' }, { salon_id: 2, document_id: '1001' }]);
  });

  test('a source change in flight prevents committing an obsolete snapshot', async () => {
    await seed();
    const getSale = jest.fn(async () => {
      await seed({ docs: [document(1002)] });
      return sale([item(501, 21)], [use(801, 501, 1000)]);
    });
    await expect(syncPeriod(salon(), day, day, opts(getSale))).resolves.toEqual({ complete: false, processed: 0, pending: 1, failed: 1 });
    await expectStatus('missing');
    const { rows } = await client.query('SELECT document_id FROM payroll_abonement_checks');
    expect(rows).toEqual([]);
  });
});
