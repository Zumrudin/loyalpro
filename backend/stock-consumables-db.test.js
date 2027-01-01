'use strict';

// Explicit opt-in with a disposable PostgreSQL Unix socket. The application
// database connection is always mocked.
const { Pool } = require('pg');
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket)) {
  throw new Error('Disposable stock consumables test socket required');
}
const mockSchema = `stock_consumables_test_${process.pid}`;
const mockPool = socket
  ? new Pool({
      host: socket, port: 55437, database: 'postgres', user: 'postgres',
      options: `-c search_path=${mockSchema}`, connectionTimeoutMillis: 3000,
    })
  : null;
jest.mock('./db', () => {
  const query = (...args) => mockPool.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  return { pool: mockPool, db: { query, any, oneOrNone: async (...args) => (await any(...args))[0] ?? null } };
});

const { ABONEMENTS_DDL, STOCK_DDL, STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, STOCK_SALE_ABONEMENTS_DDL,
  STOCK_CONSUMABLE_STATE_DDL, STOCK_CONSUMABLE_MIRROR_DDL } = require('./migrations');
const consumables = require('./services/stock/consumables');
const store = require('./services/stock/store');
const isolated = socket ? describe : describe.skip;

isolated('visit consumables on PostgreSQL', () => {
  beforeAll(async () => {
    await mockPool.query(`CREATE SCHEMA ${mockSchema}`);
    await mockPool.query(`
      CREATE TABLE salons(id INTEGER PRIMARY KEY, yclients_company_id BIGINT);
      CREATE TABLE service_catalog(id BIGINT PRIMARY KEY, salon_id INTEGER, title TEXT, active BOOLEAN DEFAULT TRUE, yclients_id BIGINT, economics_yc_id BIGINT, yclients_company_id BIGINT);
      CREATE TABLE clients(id INTEGER PRIMARY KEY,salon_id INTEGER NOT NULL,UNIQUE(salon_id,id));
      CREATE TABLE records(salon_id INTEGER, yclients_record_id BIGINT, raw_payload JSONB,
        services JSONB, staff JSONB, visit_date DATE, status TEXT, PRIMARY KEY(salon_id,yclients_record_id));
      CREATE TABLE journal_outbox(id BIGINT PRIMARY KEY, salon_id INTEGER, yclients_record_id BIGINT,
        create_outbox_id BIGINT, steps JSONB, overlay JSONB, status TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE yclients_goods_catalog(id BIGINT PRIMARY KEY, salon_id INTEGER, yclients_good_id BIGINT, title TEXT, category_path JSONB, category_title TEXT, local_category TEXT,
        service_unit TEXT, unit_equals NUMERIC, stock_active BOOLEAN DEFAULT TRUE, article TEXT, unit_actual_cost NUMERIC);
      CREATE TABLE tech_cards(id INTEGER PRIMARY KEY, salon_id INTEGER, title TEXT, items JSONB);
      CREATE TABLE service_tech_cards(salon_id INTEGER, service_yc_id BIGINT, staff_yc_id BIGINT,
        tech_card_id INTEGER, source TEXT);
      CREATE TABLE goods_price_overrides(salon_id INTEGER, good_id BIGINT, unit_price NUMERIC);
      INSERT INTO salons VALUES (1,101), (2,102);
      INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,title,service_unit,unit_equals,unit_actual_cost)
        VALUES (11,1,101,'Material A','ml',1,2), (12,1,102,'Material B','pc',1,5), (21,2,101,'Other salon','ml',1,99);
      INSERT INTO tech_cards VALUES
        (1,1,'Card A','[{"good_id":101,"amount":2}]'),
        (2,1,'Card B','[{"good_id":102,"amount":1}]'),
        (3,2,'Other salon','[{"good_id":101,"amount":99}]');
      INSERT INTO service_tech_cards VALUES (1,20,30,1,'manual'), (1,22,NULL,2,'manual'), (2,20,30,3,'manual');
      INSERT INTO records(salon_id,yclients_record_id,raw_payload,services,staff,visit_date) VALUES
        (1,80,'{"staff_id":30,"services":[{"id":20,"amount":2},{"id":20,"quantity":3},{"id":22}]}',NULL,NULL,'2026-11-14'),
        (1,82,'{"staff_id":30,"services":[{"id":20,"amount":2}]}',NULL,NULL,'2026-11-14'),
        (2,80,'{"staff_id":30,"services":[{"id":20}]}',NULL,NULL,'2026-11-14'),
        (2,81,'{"staff_id":30,"services":[{"id":20}]}',NULL,NULL,'2026-11-14');
    `);
    await mockPool.query(STOCK_DDL.join(';\n'));
    await mockPool.query(STOCK_RECEIPT_DDL);
    await mockPool.query(STOCK_TENANT_INTEGRITY_DDL);
    await mockPool.query(ABONEMENTS_DDL);
    await mockPool.query(STOCK_SALE_ABONEMENTS_DDL);
    await mockPool.query(STOCK_CONSUMABLE_MIRROR_DDL);
    await mockPool.query(STOCK_CONSUMABLE_STATE_DDL);
    await mockPool.query(STOCK_CONSUMABLE_STATE_DDL);
    await mockPool.query(`
      INSERT INTO stock_storages(id,salon_id,title,for_service)
        VALUES (101,1,'Supplies A',true), (102,1,'Supplies B',true), (201,2,'Other salon',true);
      INSERT INTO stock_settings(salon_id,enabled,default_service_storage_id) VALUES (1,true,101), (2,true,201);
      INSERT INTO stock_openings(salon_id,good_row_id,storage_id,qty_base,taken_at) VALUES
        (1,11,101,20,'2026-11-01'), (1,11,102,20,'2026-11-01'), (1,12,101,20,'2026-11-01'),
        (2,21,201,20,'2026-11-01');
    `);
  });

  beforeEach(async () => {
    await mockPool.query(`
      TRUNCATE stock_sale_abonements, stock_movements, stock_documents, stock_consumable_service_state, stock_inventory_lines, journal_outbox;
      UPDATE stock_settings SET default_service_storage_id = 101 WHERE salon_id = 1;
    `);
    store.invalidateBalances(1);
    store.invalidateBalances(2);
  });

  afterAll(async () => {
    try { await mockPool.query(`DROP SCHEMA IF EXISTS ${mockSchema} CASCADE`); }
    finally { await mockPool.end(); }
  });

  const visit = () => consumables.forRecord(1, 80);
  const target = ({ id, count, revision, rows }) => ({
    serviceId: id, count, revision, lines: rows.filter(row => row.expected > 0)
      .map(row => ({ goodRowId: row.goodRowId, qtyBase: row.expected })),
  });
  const update = services => consumables.updateBatch(1, 7, 80, { services });
  const balance = async (goodRowId, storageId, salonId = 1) => {
    const [row] = await store.balances(salonId, { goodRowIds: [goodRowId], storageId });
    return Number(row.qty_base);
  };
  const movements = async () => (await mockPool.query(`
    SELECT salon_id, good_row_id::int, storage_id::int, record_id::int, service_yc_id::int, qty_base::float8
    FROM stock_movements ORDER BY id
  `)).rows;

  const arrive = recordId => require('./services/stock/documents').transaction(1,
    q => consumables.applyAttendance(1, 7, recordId, q));
  const reverse = recordId => require('./services/stock/documents').transaction(1,
    q => consumables.reverseAttendance(1, 7, recordId, q));

  test('returns the original quantities and costs on both warehouses after local creation is cancelled', async () => {
    await mockPool.query(`INSERT INTO journal_outbox(id,salon_id,overlay,status) VALUES
      (390,1,'{"kind":"create","localVisit":true,"date":"2026-11-14","time":"10:00","staffId":30,
        "services":[{"id":20,"amount":2}]}','queued')`);
    await arrive(-390);
    await mockPool.query(`UPDATE stock_settings SET default_service_storage_id=102 WHERE salon_id=1;
      INSERT INTO journal_outbox(id,salon_id,create_outbox_id,status,overlay)
        VALUES(391,1,390,'queued','{"localVisit":true,"kind":"patch","patch":{"services":[{"id":20,"amount":2.1667}]}}')`);
    await arrive(-390);
    expect(await balance(11,101)).toBe(16);
    expect(await balance(11,102)).toBe(19.6666);
    await mockPool.query(`UPDATE journal_outbox SET status='cancelled' WHERE salon_id=1 AND id IN (390,391);
      UPDATE tech_cards SET items='[{"good_id":101,"amount":9}]' WHERE salon_id=1 AND id=1;
      INSERT INTO goods_price_overrides VALUES(1,101,17)`);
    try {
      const attempts = await Promise.all([reverse(-390), reverse(-390)]);
      expect(attempts).toEqual(expect.arrayContaining([{ unchanged:true }, { documentIds:[expect.any(String),expect.any(String)] }]));
      expect(await balance(11,101)).toBe(20);
      expect(await balance(11,102)).toBe(20);
      expect((await mockPool.query(`SELECT qty_base, cost FROM stock_movements
        WHERE salon_id=1 AND record_id=-390 ORDER BY id`)).rows).toEqual([
        { qty_base:'-4.0000', cost:'8.00' },
        { qty_base:'-0.3334', cost:'0.67' },
        { qty_base:'4.0000', cost:'-8.00' },
        { qty_base:'0.3334', cost:'-0.67' },
      ]);
      expect(await consumables.forRecord(1,-390)).toMatchObject({
        editable:false,
        services:[{ applied:false, rows:[{ actual:0 }] }],
      });
    } finally {
      await mockPool.query(`UPDATE tech_cards SET items='[{"good_id":101,"amount":2}]' WHERE salon_id=1 AND id=1;
        DELETE FROM goods_price_overrides WHERE salon_id=1 AND good_id=101`);
    }
  });

  test('leaves explicit extra consumption in place and applies the norm once on the next arrival', async () => {
    expect(await reverse(81)).toEqual({ unchanged:true });
    expect(await reverse(80)).toEqual({ unchanged:true });
    await arrive(80);
    const [service] = (await visit()).services;
    await update([{ ...target(service), lines:[{goodRowId:11,qtyBase:12}] }]);
    await reverse(80);
    expect(await reverse(80)).toEqual({ unchanged:true });
    expect(await balance(11,101)).toBe(18);
    expect(await balance(12,101)).toBe(20);
    await arrive(80);
    await arrive(80);
    expect(await balance(11,101)).toBe(8);
    expect(await balance(12,101)).toBe(19);
    await reverse(80);
    expect(await balance(11,101)).toBe(18);
    expect(await balance(12,101)).toBe(20);
  });

  test('blocks ambiguous manual credits and leaves all visit movements intact', async () => {
    await arrive(80);
    const [service] = (await visit()).services;
    await update([{ ...target(service), lines:[{goodRowId:11,qtyBase:8}] }]);
    const before = await movements();
    await expect(reverse(80)).rejects.toMatchObject({ status:409, code:'ambiguous_consumables' });
    expect(await movements()).toEqual(before);
    expect(await balance(11,101)).toBe(12);
    expect(await balance(12,101)).toBe(19);
  });

  test('local arrival takes the linked norm, manual corrections survive a replay, removal returns stock', async () => {
    await mockPool.query(`
      INSERT INTO journal_outbox(id,salon_id,overlay,status) VALUES
        (390,1,'{"kind":"create","localVisit":true,"date":"2026-11-14","time":"10:00","staffId":30,"attendance":1,
          "services":[{"id":20,"amount":2}]}','queued');
      INSERT INTO service_catalog(id,salon_id,yclients_id,economics_yc_id,yclients_company_id,title)
        VALUES(500,1,20,20,101,'Service A');
    `);
    try {
      await arrive(-390);
      await arrive(-390);
      expect(await balance(11,101)).toBe(16);
      const data = await consumables.forRecord(1,-390);
      expect(data).toMatchObject({editable:true,services:[{id:20,rows:[{expected:4,actual:4}]}]});
      await consumables.updateBatch(1,7,-390,{services:[{...target(data.services[0]),lines:[{goodRowId:11,qtyBase:3}]}]});
      await arrive(-390);
      expect(await balance(11,101)).toBe(17);
      await mockPool.query(`INSERT INTO journal_outbox(id,salon_id,create_outbox_id,status,overlay)
        VALUES(391,1,390,'queued','{"localVisit":true,"kind":"patch","patch":{"services":[]}}')`);
      await arrive(-390);
      expect(await balance(11,101)).toBe(20);
    } finally { await mockPool.query('DELETE FROM service_catalog WHERE salon_id=1 AND id=500'); }
  });

  test('shows why a card assigned to another specialist does not post', async () => {
    await mockPool.query(`INSERT INTO journal_outbox(id,salon_id,overlay,status) VALUES
      (398,1,'{"kind":"create","localVisit":true,"date":"2026-11-14","time":"10:00","staffId":31,
        "services":[{"id":20,"stockServiceId":20}]}','queued')`);
    const data = await consumables.forRecord(1,-398);
    expect(data.services[0]).toMatchObject({techCard:null,cardForOtherStaffOnly:true,rows:[]});
    await arrive(-398);
    expect(await balance(11,101)).toBe(20);
  });

  test('disjoint service namespaces when a local catalog ID equals an external service ID', async () => {
    await mockPool.query(`
      INSERT INTO service_catalog(id,salon_id,title) VALUES (20,1,'Local service');
      INSERT INTO service_tech_cards VALUES (1,-20,NULL,2,'manual');
      INSERT INTO journal_outbox(id,salon_id,status,overlay) VALUES (451,1,'queued',
        '{"kind":"create","localVisit":true,"date":"2026-11-14","staffId":30,"services":[
          {"id":-20,"catalogServiceId":20,"stockServiceId":-20,"amount":2},
          {"id":20,"stockServiceId":20,"amount":1}]}');
    `);
    try {
      const catalog = require('./services/economics/store');
      expect(await catalog.listCardBindingServices(1)).toEqual(expect.arrayContaining([
        expect.objectContaining({service_yc_id:'-20',tech_card_id:2}),
      ]));
      expect(await catalog.localCardServiceExists(1,20)).toBe(true);
      expect(await catalog.localCardServiceExists(2,20)).toBe(false);
      const current = await consumables.forRecord(1,-451);
      expect(current.services.map(s => [s.id,s.rows[0].goodRowId,s.rows[0].expected])).toEqual([[-20,12,2],[20,11,2]]);
      await consumables.updateBatch(1,7,-451,{services:current.services.map(target)});
      expect((await movements()).map(r=>[r.record_id,r.service_yc_id,r.good_row_id])).toEqual([[-451,-20,12],[-451,20,11]]);
      const options = await require('./services/stock/operations').listOperationServices(1);
      expect(options).toContainEqual({id:'-20',title:'Local service'});
      await expect(consumables.forRecord(2,-451)).rejects.toMatchObject({status:404});
    } finally {
      await mockPool.query('DELETE FROM service_tech_cards WHERE salon_id=1 AND service_yc_id=-20');
      await mockPool.query('DELETE FROM service_catalog WHERE salon_id=1 AND id=20');
    }
  });

  test('verified create alias reads one ledger before the mirror arrives and after it is populated', async () => {
    await mockPool.query(`INSERT INTO journal_outbox(id,salon_id,status,overlay) VALUES (452,1,'queued',
      '{"kind":"create","localVisit":true,"date":"2026-11-14","staffId":30,"services":[{"id":20,"amount":2}]}')`);
    const created = await consumables.forRecord(1,-452);
    await consumables.updateBatch(1,7,-452,{services:created.services.map(target)});
    await mockPool.query('UPDATE journal_outbox SET yclients_record_id=4520 WHERE salon_id=1 AND id=452');
    expect(await store.consumableRecordIdentity(1,4520)).toEqual({recordId:-452,recordIds:[-452,4520],ycRecordId:4520,localId:452});
    const alias = await consumables.forRecord(1,4520);
    expect(alias.services[0]).toMatchObject({id:20,rows:[{actual:4}],revision:expect.any(String)});
    await consumables.updateBatch(1,7,4520,{services:[{...target(alias.services[0]),lines:[{goodRowId:11,qtyBase:3}]}]});
    await mockPool.query(`INSERT INTO records(salon_id,yclients_record_id,raw_payload,visit_date) VALUES
      (1,4520,'{"staff_id":30,"services":[{"id":20,"amount":2}]}','2026-11-14')`);
    try {
      const byLocal = await consumables.forRecord(1,-452);
      const byExternal = await consumables.forRecord(1,4520);
      const byAlias = await store.listDocuments(1,{record:4520,kind:'consumable'});
      expect(byAlias.documents.map(d => Number(d.record_id))).toEqual([-452,-452]);
      expect(byLocal.services).toEqual(byExternal.services);
      expect(byLocal.services[0].rows[0].actual).toBe(3);
      expect((await movements()).map(r => [r.record_id,r.qty_base])).toEqual([[-452,-4],[-452,1]]);
    } finally {
      await mockPool.query('DELETE FROM records WHERE salon_id=1 AND yclients_record_id=4520');
    }
  });

  test('mirror keeps local-only service and its accounting card until a local edit removes it', async () => {
    await mockPool.query(`
      INSERT INTO service_catalog(id,salon_id,title,economics_yc_id) VALUES(25,1,'Local service',22);
      INSERT INTO records(salon_id,yclients_record_id,raw_payload,visit_date) VALUES
        (1,4550,'{"staff_id":30,"services":[{"id":20}]}','2026-11-14');
      INSERT INTO journal_outbox(id,salon_id,status,yclients_record_id,overlay) VALUES(455,1,'done',4550,
        '{"kind":"create","localVisit":true,"date":"2026-11-14","staffId":30,"services":[
          {"id":20},{"id":-25,"stockServiceId":-25,"catalogServiceId":25,"amount":3}]}');
    `);
    try {
      const current = await consumables.forRecord(1,4550);
      expect(current.services.map(s => [s.id,s.rows[0].expected])).toEqual([[20,2],[-25,3]]);
      await arrive(4550);
      expect(await balance(12,101)).toBe(17);
      await mockPool.query(`INSERT INTO journal_outbox(id,salon_id,yclients_record_id,status,updated_at,overlay)
        VALUES(456,1,4550,'done',now()-interval '1 day',
        '{"kind":"patch","localVisit":true,"patch":{"services":[{"id":20}]}}')`);
      const edited = await consumables.forRecord(1,-455);
      expect(edited.services.map(s => s.id)).toEqual([20]);
      await arrive(-455);
      expect(await balance(12,101)).toBe(20);
    } finally {
      await mockPool.query('DELETE FROM service_catalog WHERE salon_id=1 AND id=25');
      await mockPool.query('DELETE FROM records WHERE salon_id=1 AND yclients_record_id=4550');
    }
  });

  test('old internal creates resolve service provenance while a legacy external overlay keeps its ID', async () => {
    await mockPool.query(`INSERT INTO service_catalog(id,salon_id,title,yclients_id,yclients_company_id) VALUES
      (31,1,'Mapped',20,101), (20,1,'Different service',22,101);
      INSERT INTO journal_outbox(id,salon_id,status,steps,overlay) VALUES
        (453,1,'queued','[{"kind":"create","params":{"serviceSource":"internal","serviceIds":[31]}}]',
         '{"kind":"create","localVisit":true,"date":"2026-11-14","staffId":30,"services":[{"id":20}],"lines":[{"serviceId":31,"quantity":3}]}'),
        (454,1,'queued','[]',
         '{"kind":"create","localVisit":true,"date":"2026-11-14","staffId":30,"services":[{"id":20}]}');`);
    try {
      const internal = await consumables.forRecord(1,-453), external = await consumables.forRecord(1,-454);
      expect(internal.services[0]).toMatchObject({id:20,count:3,rows:[{goodRowId:11,expected:6}]});
      expect(external.services[0]).toMatchObject({id:20,count:1,rows:[{goodRowId:11,expected:2}]});
    } finally {
      await mockPool.query('DELETE FROM service_catalog WHERE salon_id=1 AND id=ANY($1::bigint[])',[[20,31]]);
    }
  });

  test('attendance does not duplicate a mirrored material or suppress other materials in the visit', async () => {
    await mockPool.query(`WITH doc AS (
      INSERT INTO stock_documents(salon_id,kind,origin,status,storage_id,record_id,doc_date)
      VALUES (1,'consumable','yclients','posted',101,80,now()) RETURNING id)
      INSERT INTO stock_movements(salon_id,document_id,good_row_id,storage_id,qty,unit_type,qty_base,
        record_id,service_yc_id,source,occurred_at) SELECT 1,id,11,101,4,2,-4,80,20,'webhook',now() FROM doc`);
    await arrive(80);
    expect((await movements()).map(r => [r.good_row_id,r.qty_base])).toEqual([[11,-4],[12,-1]]);
  });

  test('applies tech-card totals once even with duplicate service entries and simultaneous retries', async () => {
    const initial = await visit();
    expect(initial.defaultStorage).toMatchObject({ title: 'Supplies A' });
    expect(initial.services).toMatchObject([
      { id: 20, count: 5, applied: false, techCard: { id: 1, title: 'Card A' }, rows: [{ expected: 10, actual: 0 }] },
      { id: 22, count: 1, applied: false, rows: [{ expected: 1, actual: 0 }] },
    ]);
    expect(await balance(11, 101)).toBe(20);
    const desired = initial.services.map(target);
    const attempts = await Promise.all([update(desired), update(desired)]);
    expect(attempts.filter(result => result.unchanged)).toHaveLength(1);
    expect(await update(desired)).toEqual({ unchanged: true });
    expect(await balance(11, 101)).toBe(10);
    expect(await balance(12, 101)).toBe(19);
    expect(await balance(21, 201, 2)).toBe(20);
    expect(await movements()).toEqual([
      { salon_id: 1, good_row_id: 11, storage_id: 101, record_id: 80, service_yc_id: 20, qty_base: -10 },
      { salon_id: 1, good_row_id: 12, storage_id: 101, record_id: 80, service_yc_id: 22, qty_base: -1 },
    ]);
    expect(await visit()).toMatchObject({
      services: [{ id: 20, applied: true, rows: [{ actual: 10 }] }, { id: 22, applied: true, rows: [{ actual: 1 }] }],
      summary: { expected: 25, actual: 25 },
    });
  });

  test('writes signed corrections against the warehouses that supplied the material', async () => {
    const [initial] = (await visit()).services;
    await update([target(initial)]);
    await mockPool.query('UPDATE stock_settings SET default_service_storage_id = 102 WHERE salon_id = 1');
    const [current] = (await visit()).services;
    await update([{ ...target(current), lines: [{ goodRowId: 11, qtyBase: 12 }] }]);
    expect(await balance(11, 101)).toBe(10);
    expect(await balance(11, 102)).toBe(18);

    await expect(update([{ ...target(current), lines: [] }])).rejects.toMatchObject({ status: 409 });
    const [increased] = (await visit()).services;
    const cleared = { ...target(increased), lines: [] };
    await update([cleared]);
    expect(await update([cleared])).toEqual({ unchanged: true });
    expect(await balance(11, 101)).toBe(20);
    expect(await balance(11, 102)).toBe(20);
    expect((await movements()).slice(2).map(row => [row.storage_id, row.qty_base]).sort((a, b) => a[0] - b[0]))
      .toEqual([[101, 10], [102, 2]]);
    expect((await visit()).services[0]).toMatchObject({ applied: true, rows: [{ expected: 10, actual: 0 }] });
  });

  test('rejects another salon\'s records, goods and storage before writing', async () => {
    const desired = (await visit()).services.map(target);
    await expect(consumables.updateBatch(1, 7, 81, { services: desired })).rejects.toMatchObject({ status: 404 });
    await expect(update([desired[0], { ...desired[1], lines: [{ goodRowId: 21, qtyBase: 1 }] }]))
      .rejects.toMatchObject({ status: 400 });
    await mockPool.query('UPDATE stock_settings SET default_service_storage_id = 201 WHERE salon_id = 1');
    await expect(update(desired)).rejects.toMatchObject({ status: 409 });
    expect(await movements()).toEqual([]);
    expect((await visit()).services.map(service => service.applied)).toEqual([false, false]);
  });

  test('uses the queued booking quantity while retaining the previously applied count', async () => {
    const read = async () => (await consumables.forRecord(1, 82)).services[0];
    const save = service => consumables.updateBatch(1, 7, 82, { services: [service] });
    const initial = await read();
    await save(target(initial));
    await mockPool.query(`
      INSERT INTO journal_outbox(id,salon_id,yclients_record_id,overlay,status) VALUES
        (1,1,82,'{"kind":"patch","localVisit":true,"patch":{"services":[{"id":20,"amount":3}]}}','queued'),
        (2,2,82,'{"kind":"patch","localVisit":true,"patch":{"services":[{"id":20,"amount":7}]}}','queued')
    `);
    await expect(save(target(initial))).rejects.toMatchObject({ status: 409 });
    const changed = await read();
    expect(changed).toMatchObject({ count: 3, appliedCount: 2, rows: [{ expected: 6, actual: 4 }] });
    await save(target(changed));
    expect(await read()).toMatchObject({ count: 3, appliedCount: 3, rows: [{ expected: 6, actual: 6 }] });
    expect((await movements()).map(row => row.qty_base)).toEqual([-4, -2]);
  });

  test('keeps ledger unchanged while an older uncommitted composition patch is displayed', async () => {
    await mockPool.query(`
      INSERT INTO journal_outbox(id,salon_id,yclients_record_id,overlay,status)
        VALUES(1,1,80,'{"kind":"patch","patch":{"services":[{"id":20,"amount":3}]}}','queued')
    `);
    const pending = await visit();
    expect(pending).toMatchObject({ editable: false, services: [{ id: 20, count: 3 }] });
    await expect(update(pending.services.map(target))).rejects.toMatchObject({ status: 409 });
    expect(await movements()).toEqual([]);
  });

  test('preserves mirrored write-offs and applies local deltas to the current mirror', async () => {
    await mockPool.query(`
      WITH mirror AS (
        INSERT INTO stock_documents(salon_id,kind,origin,status,storage_id,record_id,doc_date)
          VALUES(1,'consumable','yclients','posted',101,80,'2026-11-14')
          RETURNING id
      )
      INSERT INTO stock_movements(salon_id,document_id,good_row_id,storage_id,qty,unit_type,qty_base,
        record_id,service_yc_id,source,occurred_at)
        SELECT 1,id,11,101,4,2,-4,80,20,'webhook','2026-11-14' FROM mirror;
    `);
    const [mirrored] = (await visit()).services;
    expect(mirrored).toMatchObject({ applied: true, rows: [{ expected: 10, actual: 4 }] });
    await mockPool.query("UPDATE stock_movements SET qty=3,qty_base=-3 WHERE source='webhook' AND salon_id=1");
    await expect(update([target(mirrored)])).rejects.toMatchObject({ status: 409 });
    const [refreshed] = (await visit()).services;
    await update([target(refreshed)]);
    expect((await movements()).map(row => row.qty_base)).toEqual([-3, -7]);
    expect((await visit()).services[0]).toMatchObject({ applied: true, rows: [{ expected: 10, actual: 10 }] });
    expect(await balance(11, 101)).toBe(10);
  });

  test('prices the norm and catalog from the latest eligible receipt in the same salon', async () => {
    await mockPool.query(`
      WITH receipts AS (
        INSERT INTO stock_documents(salon_id,kind,origin,status,storage_id,doc_date)
          VALUES (1,'receipt','loyalpro','posted',101,'2026-11-12T10:00:00+03'),
            (1,'receipt','loyalpro','posted',101,'2026-11-14T23:59:00+03'),
            (1,'receipt','loyalpro','posted',101,'2026-11-15T00:01:00+03'),
            (2,'receipt','loyalpro','posted',201,'2026-11-14T23:59:00+03')
          RETURNING id,salon_id,storage_id,doc_date
      )
      INSERT INTO stock_movements(salon_id,document_id,good_row_id,storage_id,qty,unit_type,qty_base,cost,source,occurred_at)
        SELECT salon_id,id,CASE WHEN salon_id=1 THEN 11 ELSE 21 END,storage_id,10,2,10,
          CASE extract(day FROM doc_date AT TIME ZONE 'Europe/Moscow') WHEN 12 THEN 30 WHEN 14 THEN 50 ELSE 80 END,
          'loyalpro',doc_date FROM receipts;
    `);
    const data = await visit();
    expect(data.services[0].rows[0]).toMatchObject({ unitPrice: 5, expectedCost: 50 });
    expect(data.goods.find(good => Number(good.id) === 11)).toMatchObject({ unitPrice: 5 });
  });

  test('rolls back documents, applied state and earlier movements when a later insert fails', async () => {
    const desired = (await visit()).services.map(target);
    await mockPool.query('ALTER TABLE stock_movements ADD CONSTRAINT synthetic_write_failure CHECK (good_row_id <> 12)');
    try {
      await expect(update(desired)).rejects.toMatchObject({ constraint: 'synthetic_write_failure' });
      expect(await movements()).toEqual([]);
      for (const table of ['stock_documents', 'stock_consumable_service_state']) {
        expect((await mockPool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count).toBe(0);
      }
      expect(await balance(11, 101)).toBe(20);
      expect((await visit()).services.map(service => service.applied)).toEqual([false, false]);
    } finally {
      await mockPool.query('ALTER TABLE stock_movements DROP CONSTRAINT synthetic_write_failure');
    }
  });
});
