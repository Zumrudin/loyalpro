'use strict';

// Explicit Unix socket of a disposable local cluster only; never reads app DB config.
const {
  Pool
} = require('pg');
const socket = process.env.FINANCE_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-finance-pg\.[A-Za-z0-9]+$/.test(socket)) throw new Error('Disposable finance test socket required');
const mockSchema = `finance_exchange_test_${process.pid}`;
const mockPool = socket ? new Pool({
  host: socket,
  port: 55437,
  database: 'postgres',
  user: 'postgres',
  options: `-c search_path=${mockSchema}`,
  max: 2,
  connectionTimeoutMillis: 3000
}) : null;
jest.mock('./db', () => ({
  db: {
    query: (...args) => mockPool.query(...args),
    any: async (...args) => (await mockPool.query(...args)).rows,
    oneOrNone: async (...args) => (await mockPool.query(...args)).rows[0]
  },
  withTransaction: async fn => {
    const c = await mockPool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
}));
jest.mock('./services/journal/reference-cache', () => ({
  getReference: jest.fn(async () => [{
    id: 11,
    title: 'Synthetic cash',
    type_slug: 'cash'
  }])
}));
jest.mock('./services/bonus-ledger', () => ({
  recompute: jest.fn()
}));
jest.mock('./logger', () => ({
  createLogger: () => ({
    warn() {},
    error() {},
    info() {}
  })
}));
const {
  FINANCE_OPS_DDL,
  FINANCE_MANUAL_DDL,
  FINANCE_CASHBOX_DDL,
  FINANCE_EXCHANGE_DDL
} = require('./migrations');
const manual = require('./services/finance-manual');
const directory = require('./services/finance-directory');
const {
  randomUUID
} = require('crypto');
jest.mock('./config', () => ({
  JWT_SECRET: 'synthetic'
}));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => next(),
  requireRole: () => (req, res, next) => next()
}));
const ex = require('./routes/finance-exchange')._test;
const ExcelJS = require('exceljs');
const suite = socket ? describe : describe.skip;
suite('finance exchange isolated PostgreSQL', () => {
  beforeAll(async () => {
    await mockPool.query(`CREATE SCHEMA ${mockSchema}`);
    await mockPool.query(`CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE clients(id int PRIMARY KEY,salon_id int NOT NULL,name text,phone text);
      CREATE TABLE users(id int PRIMARY KEY,salon_id int NOT NULL,is_active boolean,role text);
      CREATE TABLE staff_members(id int PRIMARY KEY,salon_id int NOT NULL,name text,is_active boolean);
      CREATE TABLE journal_reference_cache(salon_id int,kind text,payload jsonb);
      INSERT INTO journal_reference_cache VALUES(1,'accounts','[{"id":11,"title":"Synthetic cash","type_slug":"cash"}]'),
       (2,'accounts','[{"id":11,"title":"Other cash","type_slug":"cash"}]');
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO users VALUES(1,1,true,'owner'),(2,2,true,'owner'),(3,1,true,'admin_cashier');
      INSERT INTO clients VALUES(31,1,'Synthetic client',NULL),(32,2,'Other synthetic client',NULL);
      INSERT INTO staff_members VALUES(41,1,'Synthetic staff',true),(42,2,'Other synthetic staff',true);`);
    await mockPool.query(FINANCE_OPS_DDL);
    await mockPool.query(FINANCE_MANUAL_DDL);
    await mockPool.query(FINANCE_MANUAL_DDL);
    await mockPool.query(FINANCE_CASHBOX_DDL);
    await mockPool.query(FINANCE_EXCHANGE_DDL);
    await mockPool.query(FINANCE_CASHBOX_DDL);
    await mockPool.query(FINANCE_EXCHANGE_DDL);
    await mockPool.query("INSERT INTO finance_counterparties(id,salon_id,name) VALUES(21,1,'Synthetic vendor'),(22,2,'Other synthetic vendor')");
  });
  afterAll(async () => {
    try {
      await mockPool.query(`DROP SCHEMA ${mockSchema} CASCADE`);
    } finally {
      await mockPool.end();
    }
  });
  async function preview(rows, filename = 'synthetic.xlsx') {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Операции').addRows([['Дата', 'Сумма', 'Касса', 'Статья', 'Тип получателя', 'Получатель'], ...rows]);
    const buffer=Buffer.from(await wb.xlsx.writeBuffer());
    return {...await ex.previewImport({salonId:1,userId:1,filename,buffer}),buffer};
  }
  const row = (amount = -25) => ['2026-12-01', amount, 'Synthetic cash', 'materials', 'Контрагент', 'Synthetic vendor'];
  test('preview creates no financial effects; exact same amounts can be legitimate separate rows', async () => {
    const p = await preview([row(), row()]);
    expect(p.ok).toBe(2);
    expect(p.duplicates).toBe(0);
    expect((await mockPool.query('SELECT count(*)::int AS n FROM finance_operations')).rows[0].n).toBe(0);
  });
  test('whole-file errors prevent all writes', async () => {
    const p = await preview([row(), row('bad')]);
    expect(p.errors).toBe(1);
    await expect(ex.commitImport({
      salonId: 1,
      userId: 1,
      fileId: p.fileId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({
      code: 'rows_invalid'
    });
    expect((await mockPool.query('SELECT count(*)::int AS n FROM finance_operations')).rows[0].n).toBe(0);
  });
  test('commit is atomic and repeat key does not create duplicates', async () => {
    const p = await preview([row(-26), row(-26)]);
    const key = randomUUID();
    const c = await ex.commitImport({
      salonId: 1,
      userId: 1,
      fileId: p.fileId,
      idempotencyKey: key
    });
    expect(c.created).toBe(2);
    expect((await ex.commitImport({
      salonId: 1,
      userId: 1,
      fileId: p.fileId,
      idempotencyKey: key
    })).replayed).toBe(true);
    expect((await mockPool.query('SELECT amount FROM finance_operations')).rows.map(r => r.amount)).toEqual(['-26.00', '-26.00']);
    const again=await ex.previewImport({salonId:1,userId:1,filename:'same-file.xlsx',buffer:p.buffer});expect(again.duplicates).toBe(2);expect(again.canCommit).toBe(false);
  });
  test('ledger rejection rolls back batch and manual documents', async () => {
    await mockPool.query('ALTER TABLE finance_operations ADD CONSTRAINT synthetic_reject_amount CHECK(amount<>-13.37)');
    const p = await preview([row(-28), row(-13.37)]);
    const before = (await mockPool.query('SELECT count(*)::int AS n FROM finance_manual_documents')).rows[0].n;
    await expect(ex.commitImport({
      salonId: 1,
      userId: 1,
      fileId: p.fileId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({
      code: '23514'
    });
    expect((await mockPool.query('SELECT count(*)::int AS n FROM finance_manual_documents')).rows[0].n).toBe(before);
    await mockPool.query('ALTER TABLE finance_operations DROP CONSTRAINT synthetic_reject_amount');
  });
  test('cross-tenant or other-author file read and commit are forbidden', async () => {
    const p = await preview([row(-29)]);
    await expect(ex.getFile({
      salonId: 2,
      userId: 2,
      id: p.fileId
    })).rejects.toMatchObject({
      status: 404
    });
    await expect(ex.getFile({
      salonId: 1,
      userId: 2,
      id: p.fileId
    })).rejects.toMatchObject({
      status: 404
    });
    await expect(ex.commitImport({
      salonId: 2,
      userId: 2,
      fileId: p.fileId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({
      status: 404
    });
  });
  test('cashbox opening fence is preserved for imported entries', async () => {
    await mockPool.query("INSERT INTO finance_cashboxes(salon_id,account_id,title,method,starts_at,opening_amount)VALUES(1,11,'Synthetic cash','cash','2026-12-02',100)");
    const p = await preview([row(-30)]);
    await expect(ex.commitImport({
      salonId: 1,
      userId: 1,
      fileId: p.fileId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({
      code: 'before_opening'
    });
  });
});
