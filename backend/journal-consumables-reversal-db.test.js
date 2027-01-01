'use strict';

const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

// Match the stock suite's opt-in to a disposable PostgreSQL Unix socket.
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket)) {
  throw new Error('Disposable stock consumables test socket required');
}
const mockSchema = `journal_consumables_reversal_test_${process.pid}`;
const mockPool = socket
  ? new Pool({
      host: socket, port: 55437, database: 'postgres', user: 'postgres',
      options: `-c search_path=${mockSchema}`, connectionTimeoutMillis: 3000,
    })
  : null;

jest.mock('./config', () => ({ JOURNAL_ACCOUNT_PAYMENTS_ENABLED: false, JWT_SECRET: require('node:crypto').randomUUID() }));
jest.mock('./db', () => {
  const query = (...args) => mockPool.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  const withTransaction = async fn => {
    const client = await mockPool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  return { pool: mockPool, withTransaction, db: { query, any, oneOrNone: async (...args) => (await any(...args))[0] ?? null } };
});
jest.mock('./services/journal/yclients', () => new Proxy({}, {
  get: (_, key) => key === '__esModule' ? false : () => { throw new Error('Unexpected YClients call'); },
}));
jest.mock('./services/notifications/local-events', () => ({ enqueue: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./services/certificate-visit', () => ({
  ...jest.requireActual('./services/certificate-visit'),
  active: async () => [],
}));

const {
  ABONEMENTS_DDL, FINANCE_OPS_DDL, JOURNAL_FINANCE_DDL, JOURNAL_LOCAL_DDL, SERVICE_CATALOG_DDL,
  STOCK_DDL, STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, STOCK_SALE_ABONEMENTS_DDL,
  STOCK_CONSUMABLE_STATE_DDL, STOCK_CONSUMABLE_MIRROR_DDL,
} = require('./migrations');
const sessions = require('./services/journal/sessions');
const payments = require('./services/journal/payments-local');
const store = require('./services/stock/store');
const { buildOperationsSql } = require('./services/stock/operations');

const salonId = 1;
const userId = 7;
const storageId = 101;
const serviceId = 20;
const staffId = 30;
const visitDate = '2030-04-01';
const mirroredVisitId = 80;
const goods = [11, 12, 13, 14, 15, 16, 17, 18];
const services = [{ id: serviceId, amount: 1, cost: 21000 }];
const query = (...args) => mockPool.query(...args);
const session = (recordId, change) => sessions.parseSession({ sessionId: randomUUID(), recordId, ...change });
const save = parsed => sessions.enqueue(salonId, userId, parsed);
const attendance = (recordId, value) => session(recordId, { edit: { attendance: value } });

async function createLocalVisit() {
  const overlay = { kind: 'create', localVisit: true, date: visitDate, time: '10:00',
    staffId, duration: 60, attendance: 0, services };
  const { rows: [row] } = await query(`INSERT INTO journal_outbox(salon_id,session_id,user_id,request_hash,status,steps,overlay)
    VALUES ($1,$2,$3,'fixture','queued','[]',$4) RETURNING id`, [salonId, randomUUID(), userId, overlay]);
  return -Number(row.id);
}

async function createMirroredVisit() {
  await query(`INSERT INTO records(salon_id,yclients_record_id,raw_payload,visit_date,visit_datetime,status)
    VALUES ($1,$2,$3,$4,$5,'waiting')`, [salonId, mirroredVisitId, {
    staff_id: staffId, attendance: 0, datetime: `${visitDate}T10:00:00+03:00`, services,
  }, visitDate, `${visitDate}T10:00:00+03:00`]);
  return mirroredVisitId;
}

async function saveLegacyWaitingPatch(recordId) {
  // The old release could save this patch while leaving the arrival's stock movements intact.
  await query(`INSERT INTO journal_outbox(salon_id,session_id,user_id,request_hash,status,steps,overlay,yclients_record_id,create_outbox_id)
    VALUES ($1,$2,$3,'fixture','queued','[]','{"kind":"patch","localVisit":true,"patch":{"attendance":0}}',$4,$5)`,
  [salonId, randomUUID(), userId, recordId > 0 ? recordId : null, recordId < 0 ? -recordId : null]);
}

async function expectStock(quantity, ...movementsPerGood) {
  const expectedBalances = goods.map(id => [id, quantity]);
  const formatBalances = rows => rows.map(row => [Number(row.good_row_id), Number(row.qty_base)])
    .sort(([a], [b]) => a - b);
  expect(formatBalances(await store.balances(salonId, { storageId }, query))).toEqual(expectedBalances);
  expect(formatBalances(await store.balances(salonId, { storageId }))).toEqual(expectedBalances);

  const { sql, params } = buildOperationsSql({ salonId, kind: 'consumable', limit: 100 });
  const { rows } = await query(sql, params);
  expect(rows).toHaveLength(goods.length * movementsPerGood.length);
  for (const id of goods) {
    const lines = rows.filter(row => Number(row.good_row_id) === id);
    expect(lines.map(row => Number(row.qty_base)).sort((a, b) => a - b)).toEqual(movementsPerGood);
    for (const row of lines) {
      expect(row).toMatchObject({ storage_id: String(storageId), service_yc_id: String(serviceId),
        origin: 'loyalpro', status: 'posted', deleted_at: null });
    }
  }
}

const isolated = socket ? describe : describe.skip;
isolated('journal visit consumable reversal on PostgreSQL', () => {
  beforeAll(async () => {
    await query(`CREATE SCHEMA ${mockSchema}`);
    await query(`
      CREATE TABLE salons(id INTEGER PRIMARY KEY, yclients_company_id BIGINT);
      CREATE TABLE users(id INTEGER PRIMARY KEY, salon_id INTEGER, name TEXT);
      CREATE TABLE clients(id INTEGER PRIMARY KEY, salon_id INTEGER, name TEXT, yclients_client_id BIGINT, UNIQUE(salon_id,id));
      CREATE TABLE records(id SERIAL PRIMARY KEY, salon_id INTEGER, yclients_record_id BIGINT, client_id INTEGER,
        yclients_client_id BIGINT, raw_payload JSONB, services JSONB, staff JSONB, visit_date DATE,
        visit_datetime TIMESTAMPTZ, status TEXT, UNIQUE(salon_id,yclients_record_id));
      CREATE TABLE loyalty_card_transactions(id INTEGER PRIMARY KEY);
      CREATE TABLE yclients_goods_catalog(id BIGINT PRIMARY KEY, salon_id INTEGER, yclients_good_id BIGINT, title TEXT,
        category_path JSONB, category_title TEXT, local_category TEXT, unit TEXT, service_unit TEXT, unit_equals NUMERIC,
        stock_active BOOLEAN DEFAULT TRUE, article TEXT, unit_actual_cost NUMERIC);
      CREATE TABLE tech_cards(id INTEGER PRIMARY KEY, salon_id INTEGER, title TEXT, items JSONB);
      CREATE TABLE service_tech_cards(salon_id INTEGER, service_yc_id BIGINT, staff_yc_id BIGINT, tech_card_id INTEGER, source TEXT);
      CREATE TABLE goods_price_overrides(salon_id INTEGER, good_id BIGINT, unit_price NUMERIC);
      CREATE TABLE finance_payment_defaults(salon_id INTEGER, settings JSONB);
      CREATE TABLE finance_cashboxes(salon_id INTEGER, account_id BIGINT, is_active BOOLEAN);
      INSERT INTO salons VALUES (1,101);
      INSERT INTO users VALUES (7,1,'Test staff');
    `);
    await query(JOURNAL_LOCAL_DDL);
    await query(JOURNAL_FINANCE_DDL);
    await query(SERVICE_CATALOG_DDL);
    await query(FINANCE_OPS_DDL);
    await query('ALTER TABLE finance_operations ADD COLUMN stock_document_id BIGINT');
    await query(STOCK_DDL.join(';\n'));
    await query(STOCK_RECEIPT_DDL);
    await query(STOCK_TENANT_INTEGRITY_DDL);
    await query(ABONEMENTS_DDL);
    await query(STOCK_SALE_ABONEMENTS_DDL);
    await query(STOCK_CONSUMABLE_STATE_DDL);
    await query(STOCK_CONSUMABLE_MIRROR_DDL);
    await query(`
      INSERT INTO journal_reference_cache(salon_id,kind,payload)
        VALUES (1,'accounts','[{"id":10,"title":"Test till","type_slug":"cash"}]');
      INSERT INTO stock_storages(id,salon_id,title,for_service) VALUES (101,1,'Test storage',true);
      INSERT INTO stock_settings(salon_id,enabled,default_service_storage_id) VALUES (1,true,101);
      INSERT INTO service_catalog(salon_id,yclients_id,yclients_company_id,title) VALUES (1,20,101,'Test service');
      INSERT INTO service_tech_cards VALUES (1,20,30,1,'manual');
    `);
    await query(`INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,title,service_unit,unit_equals,unit_actual_cost)
      SELECT id,1,id+90,'Test material ' || id,'pc',1,1 FROM unnest($1::bigint[]) AS goods(id)`, [goods]);
    await query(`
      INSERT INTO tech_cards
        SELECT 1,1,'Test tech card',jsonb_agg(jsonb_build_object('good_id',yclients_good_id,'amount',1) ORDER BY id)
        FROM yclients_goods_catalog WHERE salon_id=1;
      INSERT INTO stock_openings(salon_id,good_row_id,storage_id,qty_base,taken_at)
        SELECT salon_id,id,101,71,'2026-11-01' FROM yclients_goods_catalog WHERE salon_id=1;
    `);
  });

  beforeEach(async () => {
    await query(`TRUNCATE stock_sale_abonements, stock_movements, stock_documents, stock_inventory_lines,
      stock_consumable_service_state, stock_consumable_mirror_keys, journal_financial_transactions,
      journal_outbox, finance_operations, records`);
    store.invalidateBalances(salonId);
  });

  afterAll(async () => {
    try { await query(`DROP SCHEMA IF EXISTS ${mockSchema} CASCADE`); }
    finally { await mockPool.end(); }
  });

  test('arrival, return to waiting, and local deletion leave eight balanced pairs in the stock history', async () => {
    const recordId = await createLocalVisit();
    await expectStock(71);
    const arrival = attendance(recordId, 1);
    const first = await save(arrival);
    await expect(save(arrival)).resolves.toMatchObject({ duplicate: true, outboxId: first.outboxId });
    await save(attendance(recordId, 1));
    await expectStock(70, -1);

    const payment = session(recordId, { payments: [{ method: 'account', methodId: 10, amount: 21000 }] });
    await expect(save(payment)).rejects.toMatchObject({ status: 409, code: 'payment_disabled' });
    const options = await payments.localPaymentOptions(salonId, recordId);
    expect(options.due).toBe(21000);
    expect(options.methods).toContainEqual(expect.objectContaining({ method: 'account', available: false }));
    expect((await query('SELECT 1 FROM finance_operations WHERE salon_id=$1', [salonId])).rows).toEqual([]);
    await expectStock(70, -1);

    const waiting = attendance(recordId, 0);
    const returned = await save(waiting);
    await expectStock(71, -1, 1);
    await expect(save(waiting)).resolves.toMatchObject({ duplicate: true, outboxId: returned.outboxId });
    await save(attendance(recordId, 0));
    await expectStock(71, -1, 1);

    const deletion = session(recordId, { status: 'delete' });
    const deleted = await save(deletion);
    expect(deleted).toMatchObject({ status: 'cancelled' });
    await expect(save(deletion)).resolves.toMatchObject({ duplicate: true, outboxId: deleted.outboxId });
    await expect(save(session(recordId, { status: 'delete' }))).rejects.toMatchObject({ status: 404 });
    await expectStock(71, -1, 1);
  });

  test('a second arrival after returning to waiting consumes the eight positions once', async () => {
    const recordId = await createLocalVisit();
    await save(attendance(recordId, 1));
    await save(attendance(recordId, 0));
    await expectStock(71, -1, 1);

    const arrival = attendance(recordId, 1);
    await save(arrival);
    await save(arrival);
    await save(attendance(recordId, 1));
    await expectStock(70, -1, -1, 1);
    await save(attendance(recordId, 0));
    await expectStock(71, -1, -1, 1, 1);
  });

  test.each([
    ['unsent local creation', createLocalVisit, 'cancelled'],
    ['positive record ID', createMirroredVisit, 'queued'],
  ])('deletion of %s returns stock left by an older waiting edit', async (_, createVisit, status) => {
    const recordId = await createVisit();
    await save(attendance(recordId, 1));
    await saveLegacyWaitingPatch(recordId);
    expect((await payments.loadContext(salonId, recordId)).record.attendance).toBe(0);
    await expectStock(70, -1);

    const deletion = session(recordId, { status: 'delete' });
    const saved = await save(deletion);
    expect(saved).toMatchObject({ recordId, status });
    await expect(save(deletion)).resolves.toMatchObject({ duplicate: true, outboxId: saved.outboxId });
    if (recordId < 0) {
      const { rows: [parent] } = await query('SELECT status FROM journal_outbox WHERE salon_id=$1 AND id=$2',
        [salonId, -recordId]);
      expect(parent.status).toBe('cancelled');
    } else {
      expect((await payments.loadContext(salonId, recordId)).record.deleted).toBe(true);
    }
    await expectStock(71, -1, 1);
  });

  test('concurrent local deletion requests return stock once', async () => {
    const recordId = await createLocalVisit();
    await save(attendance(recordId, 1));
    await saveLegacyWaitingPatch(recordId);
    await expectStock(70, -1);

    const results = await Promise.allSettled([
      save(session(recordId, { status: 'delete' })),
      save(session(recordId, { status: 'delete' })),
    ]);
    const successes = results.filter(result => result.status === 'fulfilled');
    const failures = results.filter(result => result.status === 'rejected');
    expect(successes).toEqual([{ status: 'fulfilled', value: expect.objectContaining({ status: 'cancelled', recordId }) }]);
    expect(failures).toHaveLength(1);
    expect([404, 409]).toContain(failures[0].reason.status);
    await expectStock(71, -1, 1);
  });

  test.each([
    ['unsent local creation', createLocalVisit],
    ['positive record ID', createMirroredVisit],
  ])('deletion of a paid %s leaves the visit and stock untouched', async (_, createVisit) => {
    const recordId = await createVisit();
    await save(attendance(recordId, 1));
    await saveLegacyWaitingPatch(recordId);
    await query(`INSERT INTO finance_operations(salon_id,occurred_at,op_date,kind,method,amount,status,origin,yclients_record_id,outbox_id)
      VALUES ($1,$2,$3,'visit_payment','cash',21000,'confirmed','journal',$4,$5)`,
    [salonId, `${visitDate}T10:00:00+03:00`, visitDate, recordId > 0 ? recordId : null, recordId < 0 ? -recordId : null]);

    await expect(save(session(recordId, { status: 'delete' }))).rejects.toMatchObject({
      status: 409, message: 'Сначала удалите оплаты визита.',
    });
    const { record } = await payments.loadContext(salonId, recordId);
    expect(record.attendance).toBe(0);
    expect(record.deleted).toBeFalsy();
    await expectStock(70, -1);
  });

  test.each([
    ['waiting edit', { edit: { attendance: 0 } }, 1, 'queued'],
    ['local deletion', { status: 'delete' }, 0, 'cancelled'],
  ])('a PostgreSQL error on the return rolls back the %s and permits retry', async (_, change, before, status) => {
    const recordId = await createLocalVisit();
    await save(attendance(recordId, 1));
    if (change.status === 'delete') await saveLegacyWaitingPatch(recordId);
    await expectStock(70, -1);

    const changeSession = session(recordId, change);
    const documents = () => query('SELECT id FROM stock_documents WHERE salon_id=$1 ORDER BY id', [salonId]);
    const visitPackages = () => query(`SELECT id, status FROM journal_outbox
      WHERE salon_id=$1 AND (id=$2 OR create_outbox_id=$2) ORDER BY id`, [salonId, -recordId]);
    const { rows: beforeDocuments } = await documents();
    const { rows: beforePackages } = await visitPackages();
    await query(`ALTER TABLE stock_movements ADD CONSTRAINT test_reject_return
      CHECK (qty_base <= 0 OR good_row_id <> 18)`);
    try {
      await expect(save(changeSession)).rejects.toMatchObject({ code: '23514', constraint: 'test_reject_return' });
      expect((await payments.loadContext(salonId, recordId)).record.attendance).toBe(before);
      const saved = await query('SELECT 1 FROM journal_outbox WHERE salon_id=$1 AND session_id=$2',
        [salonId, changeSession.sessionId]);
      expect(saved.rows).toEqual([]);
      expect((await visitPackages()).rows).toEqual(beforePackages);
      expect((await documents()).rows).toEqual(beforeDocuments);
      await expectStock(70, -1);
    } finally {
      await query('ALTER TABLE stock_movements DROP CONSTRAINT test_reject_return');
    }
    await expect(save(changeSession)).resolves.toMatchObject({ status });
    await expectStock(71, -1, 1);
  });
});
