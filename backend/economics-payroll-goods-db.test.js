'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const { Pool } = require('pg');
const { db } = require('./db');
const { loadSales, loadIssues } = require('./services/economics/payroll-goods');
const socket = process.env.FINANCE_TEST_SOCKET;
const suite = socket ? describe : describe.skip;

suite('payroll sold lines, isolated PostgreSQL only', () => {
  let pool, client;
  const schema = `payroll_goods_${process.pid}_${Date.now()}`;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('Isolated /tmp socket required');
    pool = new Pool({host:socket,port:55437,database:'postgres',user:'postgres',max:1});
    client = await pool.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`
      CREATE TABLE goods_transactions(salon_id int,yclients_txn_id bigint,good_id bigint,good_title text,
        master_id bigint,create_date timestamptz,amount numeric,operation_unit_type int,cost numeric,type_id int,deleted_at timestamptz,raw jsonb);
      CREATE TABLE yclients_goods_catalog(id bigint,salon_id int,yclients_good_id bigint,category_id int,category_title text,
        title text,unit_equals numeric,loyalty_abonement_type_id bigint,loyalty_certificate_type_id bigint);
      CREATE TABLE finance_external_operations(salon_id int,status text,payload jsonb,id bigint);
      CREATE TABLE finance_operations(salon_id int,stock_document_id bigint,status text,amount numeric,op_date date,external_operation_id bigint);
      CREATE TABLE revenue_operations(salon_id int,category text,raw_payload jsonb);
      CREATE TABLE stock_documents(id bigint,salon_id int,origin text,kind text,status text,
        master_staff_yc_id bigint,doc_date timestamptz,yclients_document_id bigint,total_cost numeric);
      CREATE TABLE stock_movements(id bigint,salon_id int,document_id bigint,good_row_id bigint,
        master_staff_yc_id bigint,qty numeric,unit_type int,cost numeric,deleted_at timestamptz,yclients_txn_id bigint);
    `);
    db.any.mockImplementation(async (sql, args) => (await client.query(sql,args)).rows);
  });
  beforeEach(async () => {
    await client.query('BEGIN');
    await client.query(`INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,category_id,title,unit_equals)
      VALUES (11,1,101,5,'Synthetic cosmetic',1),(12,2,101,6,'Other tenant',1);
      INSERT INTO goods_transactions VALUES
      (1,1,101,'Synthetic cosmetic',31,'2026-10-31 21:00Z',-2,1,900,1,NULL),
      (1,2,101,'Synthetic cosmetic',31,'2026-11-29 21:00Z',-1,1,500,1,NULL),
      (2,1,101,'Other tenant',41,'2026-11-10 12:00Z',-1,1,700,1,NULL);`);
  });
  afterEach(async () => client.query('ROLLBACK'));
  afterAll(async () => {
    if(client){await client.query(`DROP SCHEMA ${schema} CASCADE`);client.release();}
    if(pool)await pool.end();
  });
  test('Moscow inclusive boundaries, tenant catalog and external IDs cannot multiply sales', async () => {
    const rows = await loadSales(1,'2026-11-01','2026-11-29');
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({source_key:'yc:1',good_id:'11',staff_yc_id:'31',sale_date:'2026-11-01'});
    expect((await loadSales(2,'2026-11-01','2026-11-29'))[0].good_id).toBe('12');
  });
  test('deleted sales, consumables and catalog or financial abonement/certificate sales excluded', async () => {
    await client.query(`INSERT INTO goods_transactions VALUES
      (1,3,101,'Deleted',31,'2026-11-10 12:00Z',-1,1,500,1,now()),
      (1,4,101,'Consumable',31,'2026-11-10 12:00Z',-1,1,500,2,NULL),
      (1,5,102,'Abonement',31,'2026-11-10 12:00Z',-1,1,500,1,NULL),
      (1,6,103,'Certificate',31,'2026-11-10 12:00Z',-1,1,500,1,NULL);
      INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,title,loyalty_abonement_type_id)
      VALUES(13,1,102,'Abonement',55);
      INSERT INTO revenue_operations VALUES(1,'certificate','{"sold_item_type":"goods_transaction","sold_item_id":6}');`);
    expect((await loadSales(1,'2026-11-01','2026-11-29')).map(x=>x.source_key)).toEqual(['yc:1']);
  });
  test('local sale outside visit belongs to line seller; mirrors, cancelled docs and other tenant rows excluded', async () => {
    await client.query(`INSERT INTO stock_documents VALUES
      (10,1,'loyalpro','sale','posted',31,'2026-11-10 12:00Z',NULL),
      (11,1,'yclients','sale','posted',31,'2026-11-10 12:00Z',99),
      (12,1,'loyalpro','sale','cancelled',31,'2026-11-10 12:00Z',NULL),
      (13,2,'loyalpro','sale','posted',31,'2026-11-10 12:00Z',NULL);
      INSERT INTO stock_movements VALUES
      (1,1,10,11,32,2,1,900,NULL,NULL),
      (2,1,11,11,31,-2,1,900,NULL,1),
      (3,1,12,11,31,2,1,900,NULL,NULL),
      (4,1,13,11,31,2,1,900,NULL,NULL),
      (5,1,10,12,31,2,1,900,NULL,NULL);`);
    const rows = await loadSales(1,'2026-11-01','2026-11-29');
    expect(rows.map(x=>x.source_key)).toEqual(['yc:1','lp:1']);
    expect(rows[1].staff_yc_id).toBe('32');
    expect(rows[1].pending_sale).toBe(true);
    await client.query(`UPDATE stock_documents SET total_cost=900 WHERE salon_id=1 AND id=10;
      INSERT INTO finance_operations(salon_id,stock_document_id,status,amount) VALUES(1,10,'confirmed',900);`);
    expect((await loadSales(1,'2026-11-01','2026-11-29'))[1].pending_sale).toBe(false);
  });
  test('refund month remains incomplete when original sale lies in previous month; supplier purchase is not a payroll refund', async () => {
    await client.query(`INSERT INTO goods_transactions VALUES
      (1,8,101,'Original sale',31,'2026-10-01 12:00Z',-1,1,500,1,NULL),
      (1,9,101,'Purchase',31,'2026-11-10 12:00Z',1,1,500,3,NULL);
      INSERT INTO finance_external_operations VALUES
      (1,'active','{"amount":-500,"sold_item_type":"goods_transaction","sold_item_id":8}',70),
      (1,'active','{"amount":-500,"sold_item_type":"goods_transaction","sold_item_id":9}',71);
      INSERT INTO finance_operations VALUES
      (1,NULL,'confirmed',-500,'2026-11-20',70),(1,NULL,'confirmed',-500,'2026-11-20',71);`);
    expect(await loadIssues(1,'2026-11-01','2026-11-29')).toEqual({unresolved_goods_refunds:1});
    expect(await loadIssues(2,'2026-11-01','2026-11-29')).toEqual({unresolved_goods_refunds:0});
  });
  test('unit conversion comes from transaction snapshot, never from mutable catalog', async () => {
    await client.query(`UPDATE yclients_goods_catalog SET unit_equals=999 WHERE salon_id=1;
      UPDATE goods_transactions SET operation_unit_type=2,raw='{"sale_amount":2,"good":{"unit_equals":250}}' WHERE salon_id=1 AND yclients_txn_id=1;`);
    const [row]=await loadSales(1,'2026-11-01','2026-11-29');
    expect(Number(row.sale_quantity)).toBe(2);expect(Number(row.unit_equals)).toBe(250);
  });
  test('refund marker needs same tenant, active state and exact sold transaction', async () => {
    await client.query(`INSERT INTO finance_external_operations VALUES
      (2,'active','{"amount":-50,"sold_item_type":"goods_transaction","sold_item_id":1}'),
      (1,'cancelled','{"amount":-50,"sold_item_type":"goods_transaction","sold_item_id":1}');`);
    expect((await loadSales(1,'2026-11-01','2026-11-29'))[0].has_refund).toBe(false);
    await client.query(`INSERT INTO finance_external_operations VALUES
      (1,'active','{"amount":-50,"sold_item_type":"goods_transaction","sold_item_id":1}');`);
    expect((await loadSales(1,'2026-11-01','2026-11-29'))[0].has_refund).toBe(true);
  });
});
