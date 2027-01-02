'use strict';
// Explicit opt-in only, using an isolated Unix-socket PostgreSQL cluster.
// Never imports application DB/config or accepts DATABASE_URL.
const { Client } = require('pg');
jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const { db: adapter } = require('./db');
const { adherenceDays } = require('./services/home-care-adherence');
const { HOME_CARE_TENANT_INTEGRITY_DDL: ddl } = require('./migrations');
const socket = process.env.HOME_CARE_AUDIT_PG_SOCKET;
const integration = socket ? describe : describe.skip;

integration('home-care tenant constraints on isolated PostgreSQL', () => {
  let db;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/loyalpro-auth-tenant-pg')) throw new Error('Isolated socket required');
    db = new Client({ host: socket, port: 55439, user: 'postgres', database: 'postgres' });
    await db.connect();
  });
  afterAll(async () => { if (db) await db.end(); });
  beforeEach(async () => {
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA audit_hcp');
    await db.query('SET LOCAL search_path = audit_hcp');
    await db.query(`
      CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE clients(id int PRIMARY KEY, salon_id int REFERENCES salons ON DELETE CASCADE);
      CREATE TABLE records(id int PRIMARY KEY, salon_id int REFERENCES salons ON DELETE CASCADE);
      CREATE TABLE users(id int PRIMARY KEY, salon_id int REFERENCES salons ON DELETE CASCADE);
      CREATE TABLE home_care_prescriptions(id int PRIMARY KEY, salon_id int REFERENCES salons ON DELETE CASCADE,
        client_id int REFERENCES clients ON DELETE SET NULL,
        record_id int REFERENCES records ON DELETE SET NULL,
        specialist_id int REFERENCES users ON DELETE SET NULL);
      INSERT INTO salons VALUES (1),(2);
      INSERT INTO clients VALUES (11,1),(22,2);
      INSERT INTO records VALUES (11,1),(22,2);
      INSERT INTO users VALUES (11,1),(22,2);
    `);
    await db.query(ddl);
  });
  afterEach(async () => { await db.query('ROLLBACK'); });

  test('daily history requires the same salon and recipient, including nullable assignments', async () => {
    await db.query(`
      INSERT INTO home_care_prescriptions VALUES (1,1,11,NULL,NULL),(2,2,22,NULL,NULL),(3,1,NULL,NULL,NULL);
      CREATE TABLE home_care_items(id int, prescription_id int, time_of_day text, days_of_week int[]);
      CREATE TABLE home_care_completions(item_id int, client_id int, completion_date date);
      INSERT INTO home_care_items VALUES (1,1,'morning',NULL),(2,1,'evening','{0}'),(3,2,'morning','{}');
      INSERT INTO home_care_completions VALUES (1,11,'2024-01-01'),(1,22,'2024-01-01'),(3,22,'2024-01-01');
    `);
    adapter.any.mockImplementation(async (sql, args) => (await db.query(sql, args)).rows);
    const sheet = { id: 1, start_date: '2024-01-01', end_date: '2024-01-02' };
    expect(await adherenceDays(sheet, 1, 11)).toMatchObject([
      { expected: 2, completed: 1 }, { expected: 1, completed: 0 },
    ]);
    expect(await adherenceDays(sheet, 2, 11)).toEqual([]);
    expect(await adherenceDays(sheet, 1, 22)).toEqual([]);
    expect(await adherenceDays({ ...sheet, id: 3 }, 1, null)).toHaveLength(2);
  });

  test('DDL is idempotent; valid and nullable links remain writable', async () => {
    await db.query(ddl);
    await db.query('INSERT INTO home_care_prescriptions VALUES (1,1,11,11,11),(2,1,NULL,NULL,NULL)');
    expect((await db.query('SELECT count(*)::int AS n FROM home_care_prescriptions')).rows[0].n).toBe(2);
  });
  test('NOT VALID preserves existing rows without weakening new writes', async () => {
    await db.query('ALTER TABLE home_care_prescriptions DROP CONSTRAINT fk_hcp_salon_client');
    await db.query('INSERT INTO home_care_prescriptions VALUES(1,1,22,NULL,NULL)');
    await db.query(ddl);
    expect((await db.query('SELECT client_id FROM home_care_prescriptions WHERE id=1')).rows[0].client_id).toBe(22);
    await expect(db.query('INSERT INTO home_care_prescriptions VALUES(2,1,22,NULL,NULL)'))
      .rejects.toMatchObject({ code: '23503' });
  });
  test('category sync changes only the requested salon for a shared external good id', async () => {
    await db.query(`CREATE TABLE goods_sales(id int PRIMARY KEY,salon_id int);
      CREATE TABLE goods_sale_items(sale_id int,yclients_goods_id int,yclients_category text);
      INSERT INTO goods_sales VALUES(1,1),(2,2);
      INSERT INTO goods_sale_items VALUES(1,777,'old-A'),(2,777,'old-B');`);
    const exported = { exports: {} };
    require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname,'services/home-care.js'),'utf8'), {
      module: exported, setTimeout,
      require: name => {
        if (name === '../db') return { db };
        if (name === './yclients') return {
          clearTreeCache() {},
          ycGet: async (_salon,url) => url.includes('good_categories') ? [] : [{ good_id:777,category:'new-A' }],
        };
        throw new Error('Unexpected dependency');
      },
    });
    await exported.exports.syncGoodsCategories({ id:1,yclients_company_id:1,yclients_user_token:'synthetic' });
    expect((await db.query('SELECT yclients_category FROM goods_sale_items ORDER BY sale_id')).rows)
      .toEqual([{ yclients_category:'new-A' },{ yclients_category:'old-B' }]);
  });
  test.each(['client_id','record_id','specialist_id'])('rejects foreign %s on insert and update', async column => {
    await db.query('SAVEPOINT invalid_insert');
    await expect(db.query(`INSERT INTO home_care_prescriptions(id,salon_id,${column}) VALUES(1,1,22)`))
      .rejects.toMatchObject({ code: '23503' });
    await db.query('ROLLBACK TO SAVEPOINT invalid_insert');
    await db.query('INSERT INTO home_care_prescriptions VALUES(1,1,11,11,11)');
    await expect(db.query(`UPDATE home_care_prescriptions SET ${column}=22 WHERE id=1`))
      .rejects.toMatchObject({ code: '23503' });
  });
  test.each([['clients','client_id'],['records','record_id'],['users','specialist_id']])(
    'preserves SET NULL when deleting %s', async (table,column) => {
      await db.query('INSERT INTO home_care_prescriptions VALUES(1,1,11,11,11)');
      await db.query(`DELETE FROM ${table} WHERE id=11`);
      const row = (await db.query('SELECT * FROM home_care_prescriptions')).rows[0];
      expect(row[column]).toBeNull(); expect(row.salon_id).toBe(1);
    });
  test('salon cascade remains possible', async () => {
    await db.query('INSERT INTO home_care_prescriptions VALUES(1,1,11,11,11)');
    await db.query('DELETE FROM salons WHERE id=1');
    expect((await db.query('SELECT * FROM home_care_prescriptions')).rows).toEqual([]);
  });
  test.each(['clients','records','users'])('prevents moving linked %s to a different salon', async table => {
    await db.query('INSERT INTO home_care_prescriptions VALUES(1,1,11,11,11)');
    await expect(db.query(`UPDATE ${table} SET salon_id=2 WHERE id=11`)).rejects.toMatchObject({ code:'23503' });
  });
});

integration('local prescription migration', () => {
  test('repeatable, preserves old sheets and rejects duplicate or cross-salon links', async () => {
    if (!socket.startsWith('/tmp/loyalpro-auth-tenant-pg')) throw new Error('Isolated socket required');
    const pg = new Client({ host: socket, port: 55439, user: 'postgres', database: 'postgres' });
    await pg.connect();
    try {
      await pg.query(`CREATE TEMP TABLE journal_outbox(id bigint PRIMARY KEY, salon_id int);
        CREATE TEMP TABLE home_care_prescriptions(salon_id int, record_id int);
        INSERT INTO journal_outbox VALUES (7,1),(8,2);
        INSERT INTO home_care_prescriptions VALUES (1,7)`);
      const sql = require('./migrations').HOME_CARE_JOURNAL_DDL;
      await pg.query(sql);
      await pg.query(sql);
      await pg.query('INSERT INTO home_care_prescriptions VALUES (1,NULL,7)');
      await expect(pg.query('INSERT INTO home_care_prescriptions VALUES (1,NULL,8)')).rejects.toMatchObject({code:'23503'});
      await expect(pg.query('INSERT INTO home_care_prescriptions VALUES (1,7,7)')).rejects.toMatchObject({code:'23514'});
      expect((await pg.query('SELECT record_id FROM home_care_prescriptions WHERE salon_id=1 AND journal_create_id IS NULL')).rows).toEqual([{record_id:7}]);
    } finally { await pg.end(); }
  });
});
