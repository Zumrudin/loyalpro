'use strict';

const { Pool } = require('pg');
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket))
  throw new Error('Disposable stock consumables test socket required');
const mockSchema = 'material_mirror_test_' + process.pid;
const mockPool = socket && new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres',
  options: '-c search_path=' + mockSchema, connectionTimeoutMillis: 3000 });
jest.mock('./db', () => {
  const query = (...args) => mockPool.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  return { pool: mockPool, db: { query, any, oneOrNone: async (...args) => (await any(...args))[0] ?? null } };
});
const { STOCK_DDL, STOCK_RECEIPT_DDL, STOCK_CONSUMABLE_MIRROR_DDL, STOCK_CONSUMABLE_STATE_DDL } = require('./migrations');
const { reverseAttendance } = require('./services/stock/consumables');
const { transaction } = require('./services/stock/documents');
const ledger = require('./services/stock/ledger');
const store = require('./services/stock/store');
const suite = socket ? describe : describe.skip;
suite('automatic visit consumption and YClients mirror', () => {
  const q = (...args) => mockPool.query(...args);
  beforeAll(async () => {
    await q('CREATE SCHEMA ' + mockSchema);
    await q(`CREATE TABLE salons(id INTEGER PRIMARY KEY);
      CREATE TABLE clients(id INTEGER PRIMARY KEY,salon_id INTEGER,yclients_client_id BIGINT);
      CREATE TABLE yclients_goods_catalog(id BIGINT PRIMARY KEY,salon_id INTEGER,yclients_good_id BIGINT,unit_equals NUMERIC);
      CREATE TABLE journal_outbox(id BIGINT PRIMARY KEY,salon_id INTEGER,yclients_record_id BIGINT,overlay JSONB);
      CREATE TABLE goods_transactions(salon_id INTEGER,yclients_txn_id BIGINT,type_id INTEGER DEFAULT 2,good_id BIGINT DEFAULT 71,
        record_id BIGINT DEFAULT 55,service_id BIGINT DEFAULT 44,document_id BIGINT DEFAULT 667,storage_id BIGINT DEFAULT 52,
        operation_unit_type INTEGER DEFAULT 2,amount NUMERIC DEFAULT 4,cost_per_unit NUMERIC,cost NUMERIC,discount NUMERIC,
        master_id BIGINT,create_date TIMESTAMPTZ DEFAULT now(),deleted_at TIMESTAMPTZ,source TEXT DEFAULT 'webhook',
        raw JSONB DEFAULT '{}', PRIMARY KEY(salon_id,yclients_txn_id));
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO yclients_goods_catalog VALUES(7,1,71,1),(8,1,72,1),(9,2,71,1)`);
    await q(STOCK_DDL.join(';\n'));
    await q(STOCK_RECEIPT_DDL);
    await q(STOCK_CONSUMABLE_STATE_DDL);
    await q(STOCK_CONSUMABLE_MIRROR_DDL);
    await q(STOCK_CONSUMABLE_MIRROR_DDL);
    await q(`INSERT INTO stock_storages(id,salon_id,yclients_storage_id,title) VALUES(5,1,51,'A'),(6,1,52,'B'),(7,2,51,'C')`);
  });
  beforeEach(async () => {
    await q('TRUNCATE stock_movements,stock_documents,stock_consumable_mirror_keys,goods_transactions,journal_outbox,stock_ingest_pending,stock_inventory_lines');
    await q('INSERT INTO goods_transactions(salon_id,yclients_txn_id) VALUES(1,99)');
  });
  afterAll(async () => {
    try { await q('DROP SCHEMA ' + mockSchema + ' CASCADE'); } finally { await mockPool.end(); }
  });
  const ingest = () => ledger.ingestMirrored(1, { yclients_txn_id:99, good_id:71 }, {source:'webhook',status:'update'});
  async function local(recordId, qtyBase, auto = false, service = 44, salonId = 1) {
    const storageId = salonId === 1 ? 5 : 7;
    const doc = await store.insertDocument(q,salonId,{kind:'consumable',status:'posted',docDate:new Date(),storageId,recordId});
    await store.insertMovement(q,salonId,{documentId:doc.id,goodRowId:salonId===1?7:9,storageId,
      qty:Math.abs(qtyBase),unitType:2,qtyBase,occurredAt:new Date(),source:'loyalpro',recordId,serviceYcId:service,consumableAuto:auto});
  }
  async function perWarehouse(salonId=1) {
    return (await q(`SELECT storage_id::int AS storage,SUM(qty_base)::float8 AS qty FROM stock_movements
      WHERE salon_id=$1 AND deleted_at IS NULL GROUP BY storage_id HAVING SUM(qty_base)<>0 ORDER BY storage_id`,[salonId])).rows;
  }
  test('late mirror replaces both sides of a reversed local debit across visit aliases', async () => {
    await q(`INSERT INTO journal_outbox VALUES(16,1,55,'{"kind":"create"}')`);
    await local(-16,-4,true);
    await local(55,-4,true,44,2);
    const reverse = id => transaction(1, query => reverseAttendance(1, 7, id, query));
    await Promise.all([reverse(55), reverse(-16)]);
    expect(await perWarehouse()).toEqual([]);
    expect((await q('SELECT count(*)::int AS n FROM stock_movements WHERE salon_id=1 AND consumable_auto')).rows[0].n).toBe(2);
    await ingest();
    await reverse(-16);
    expect(await perWarehouse()).toEqual([{storage:6,qty:-4}]);
    await q('UPDATE goods_transactions SET deleted_at=now() WHERE salon_id=1 AND yclients_txn_id=99');
    await ingest();
    expect(await perWarehouse()).toEqual([]);
    expect(await perWarehouse(2)).toEqual([{storage:7,qty:-4}]);
  });
  test('local debit and manual return move to the actual warehouse; delete caps credit and restore reapplies it', async () => {
    await local(55,-4,true);
    await local(55,1);
    await local(55,-4,true,44,2);
    await Promise.all([ingest(), ingest()]);
    expect(await perWarehouse()).toEqual([{storage:6,qty:-3}]);
    expect(await perWarehouse(2)).toEqual([{storage:7,qty:-4}]);
    const count = async () => Number((await q('SELECT count(*) FROM stock_movements')).rows[0].count);
    const before = await count();
    await ingest();
    expect(await count()).toBe(before);
    await q('UPDATE goods_transactions SET deleted_at=now() WHERE salon_id=1');
    await ingest();
    expect(await perWarehouse()).toEqual([]);
    expect(await store.consumableMirrorKeys(q,1,[55])).toEqual([{service_yc_id:'44',good_row_id:'7'}]);
    await q('UPDATE goods_transactions SET deleted_at=NULL,amount=3 WHERE salon_id=1');
    await ingest();
    expect(await perWarehouse()).toEqual([{storage:6,qty:-2}]);
  });
  test('the alias can arrive after both the mirror and the provisional movement', async () => {
    await local(-16,-4,true);
    await local(-16,1);
    await ingest();
    await q("INSERT INTO journal_outbox VALUES(16,1,NULL,'{\"kind\":\"create\"}')");
    await q('UPDATE journal_outbox SET yclients_record_id=55 WHERE salon_id=1 AND id=16');
    expect(await perWarehouse()).toEqual([{storage:6,qty:-3}]);
    await ingest();
    expect(await perWarehouse()).toEqual([{storage:6,qty:-3}]);
  });
  test('several external transactions split one good, and a reassignment and delete preserve both ownership keys', async () => {
    await local(55,-6,true);
    await q('INSERT INTO goods_transactions(salon_id,yclients_txn_id,amount) VALUES(1,100,2)');
    const second = () => ledger.ingestMirrored(1,{yclients_txn_id:100,good_id:71},{source:'webhook'});
    await Promise.all([ingest(),second()]);
    expect(await perWarehouse()).toEqual([{storage:6,qty:-6}]);
    await q('UPDATE goods_transactions SET service_id=45,document_id=668,amount=1 WHERE yclients_txn_id=100');
    await second();
    await q('UPDATE goods_transactions SET deleted_at=now() WHERE yclients_txn_id=99');
    await ingest();
    expect(await perWarehouse()).toEqual([{storage:6,qty:-1}]);
    expect((await store.consumableMirrorKeys(q,1,[55])).map(k=>Number(k.service_yc_id)).sort()).toEqual([44,45]);
  });
  test('a new explicit target supersedes an old suspended return on replay', async () => {
    await local(55,-4,true);
    await local(55,1);
    await ingest();
    await q('UPDATE goods_transactions SET deleted_at=now() WHERE salon_id=1');
    await ingest();
    expect(await perWarehouse()).toEqual([]);
    await store.acceptConsumableCompensation(q,1,[55],44,7);
    await local(55,-2);
    await ingest();
    expect(await perWarehouse()).toEqual([{storage:5,qty:-2}]);
  });
  test('unassigned material prevents double debits across services without assigning an external service', async () => {
    await local(55,-4,true);
    await local(55,-2,true,45);
    await q('UPDATE goods_transactions SET service_id=NULL WHERE salon_id=1');
    await ingest();
    expect(await perWarehouse()).toEqual([{storage:6,qty:-4}]);
    expect(await store.consumableMirrorKeys(q,1,[55])).toEqual([{service_yc_id:null,good_row_id:'7'}]);
  });
  test('a deferred backfill remains historical when its source economics row was last refreshed by a webhook', async () => {
    await q('UPDATE goods_transactions SET good_id=73 WHERE salon_id=1');
    await expect(ledger.ingestMirrored(1,{yclients_txn_id:99,good_id:73},{source:'backfill'}))
      .resolves.toEqual({pending:true});
    await q('INSERT INTO yclients_goods_catalog VALUES(10,1,73,1)');
    await ledger.drainIngestPending(1);
    expect((await q('SELECT source FROM stock_movements WHERE salon_id=1')).rows).toEqual([{source:'backfill'}]);
  });
  test('a rolled-back mirror is queued, then reads the latest canonical warehouse and quantity', async () => {
    await local(55,-4,true);
    await q("ALTER TABLE stock_movements ADD CONSTRAINT synthetic_failure CHECK(source<>'webhook')");
    try {
      await expect(ingest()).rejects.toMatchObject({constraint:'synthetic_failure'});
      expect(await perWarehouse()).toEqual([{storage:5,qty:-4}]);
      expect(await store.pendingCount(1)).toBe(1);
    } finally { await q('ALTER TABLE stock_movements DROP CONSTRAINT synthetic_failure'); }
    await q('UPDATE goods_transactions SET amount=3,storage_id=51 WHERE salon_id=1');
    expect(await ledger.drainIngestPending(1)).toEqual({drained:1,failed:0,pending:0});
    expect(await perWarehouse()).toEqual([{storage:5,qty:-3}]);
  });
});
