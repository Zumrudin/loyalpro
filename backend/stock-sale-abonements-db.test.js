'use strict';

const { Pool } = require('pg');
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket))
  throw new Error('Disposable Unix socket required');
const schema = `stock_sale_abonements_test_${process.pid}`;
const mockPool = socket ? new Pool({ host: socket, port: 55437, database: 'postgres',
  user: 'postgres', options: `-c search_path=${schema}`, connectionTimeoutMillis: 3000 }) : null;
jest.mock('./db', () => {
  const query = (...args) => mockPool.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  return { pool: mockPool, db: { query, any, oneOrNone: async (...args) => (await any(...args))[0] ?? null } };
});

const { ABONEMENTS_DDL, ABONEMENT_VISIT_DDL, STOCK_DDL, STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, STOCK_SALE_ABONEMENTS_DDL,
  FINANCE_OPS_DDL, FINANCE_REFUND_DDL, APPOINTMENT_GOODS_DDL } = require('./migrations');
const passes = require('./services/abonements/store');
const sales = require('./services/stock/sales');
const docs = require('./services/stock/documents');
const stock = require('./services/stock/store');
const { listOperations } = require('./services/stock/operations');

const isolated = socket ? describe : describe.skip;
isolated('stock abonement sales on disposable PostgreSQL', () => {
  const { randomUUID } = require('crypto');
  const phone = ['+7', '000', '000', '00', '00'].join('');
  const type = { title: 'Test pass', price: 250, mode: 'shared', limit: 3,
    services: [{ id: 8, title: 'Test service' }], duration: 30, unit: 'day', activation: 'sale', freezeDays: 0 };
  const draft = (extra = {}) => ({ phone, clientId: 7, masterStaffYcId: 14, requestId: randomUUID(),
    abonements: [{ typeId: 9, qty: 1, expectedPrice: 250 }], docDate: '2026-12-27T00:00:00+03:00',
    payments: [{ method: 'cash', amount: 250 }], ...extra });

  beforeAll(async () => {
    await mockPool.query(`CREATE SCHEMA ${schema}`);
    await mockPool.query(`
      CREATE TABLE finance_branch_openings(salon_id int,starts_at timestamptz);
      CREATE TABLE finance_cashboxes(salon_id int,account_id bigint,starts_at timestamptz);
      CREATE TABLE salons(id INTEGER PRIMARY KEY,yclients_company_id varchar);
      CREATE TABLE users(id INTEGER PRIMARY KEY,salon_id INTEGER,UNIQUE(salon_id,id));
      CREATE TABLE clients(id INTEGER PRIMARY KEY,salon_id INTEGER,name TEXT,phone TEXT,yclients_client_id BIGINT,UNIQUE(salon_id,id));
      CREATE TABLE service_categories(id INTEGER,salon_id INTEGER,title TEXT);
      CREATE TABLE service_catalog(id INTEGER,salon_id INTEGER,title TEXT,category_id INTEGER,active BOOLEAN DEFAULT TRUE,yclients_id bigint,yclients_company_id bigint);
      CREATE TABLE records(salon_id INTEGER,yclients_record_id BIGINT,visit_datetime TIMESTAMPTZ,client_id INTEGER,yclients_client_id BIGINT);
      CREATE TABLE journal_reference_cache(salon_id INTEGER,kind TEXT,payload JSONB);
      CREATE TABLE finance_payment_defaults(salon_id INTEGER,settings JSONB);
      CREATE TABLE yclients_goods_catalog(id BIGINT PRIMARY KEY,salon_id INTEGER NOT NULL,yclients_good_id BIGINT,title TEXT,
        unit TEXT,service_unit TEXT,unit_equals NUMERIC,stock_active BOOLEAN,source TEXT,local_sale_price NUMERIC,sale_price NUMERIC,
        category_path JSONB,local_category TEXT,category_title TEXT,unit_id INTEGER,service_unit_id INTEGER,critical_amount NUMERIC,
        barcode TEXT,article TEXT,comment TEXT,local_note TEXT,actual_cost NUMERIC,unit_actual_cost NUMERIC,
        loyalty_abonement_type_id INTEGER,loyalty_certificate_type_id INTEGER);
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO users VALUES(4,1),(5,2);
      ALTER TABLE users ADD role text DEFAULT 'admin', ADD is_active boolean DEFAULT true;
      ALTER TABLE service_catalog ADD price_min numeric DEFAULT 80, ADD price_max numeric;
      INSERT INTO service_catalog(id,salon_id,title) VALUES(8,1,'Test service'),(8,2,'Other tenant service');
      INSERT INTO journal_reference_cache VALUES(1,'staff','[{"id":14}]'),(2,'staff','[{"id":15}]');
      INSERT INTO yclients_goods_catalog(id,salon_id,title,unit,service_unit,unit_equals,stock_active,source)
        VALUES(3,1,'Test goods','pc','pc',1,true,'loyalpro');`);
    await mockPool.query('INSERT INTO clients VALUES(7,1,$1,$2,70),(17,2,$3,$2,170)',
      ['Synthetic client', phone, 'Other tenant']);
    await mockPool.query(STOCK_DDL.join(';\n'));
    await mockPool.query(STOCK_RECEIPT_DDL);
    await mockPool.query(STOCK_TENANT_INTEGRITY_DDL);
    await mockPool.query(ABONEMENTS_DDL);
    await mockPool.query(ABONEMENT_VISIT_DDL);
    await mockPool.query(STOCK_SALE_ABONEMENTS_DDL);
    await mockPool.query(STOCK_SALE_ABONEMENTS_DDL);
    await mockPool.query(FINANCE_OPS_DDL);
    await mockPool.query(`ALTER TABLE finance_operations ADD UNIQUE(salon_id,id),
      ADD stock_document_id BIGINT, ADD acquiring_source_id BIGINT`);
    await mockPool.query(FINANCE_REFUND_DDL);
    await mockPool.query(`ALTER TABLE finance_operations ADD revision integer DEFAULT 0;
      CREATE TABLE finance_operation_changes(salon_id int,operation_id bigint,user_id int,action text,previous jsonb);
      CREATE TABLE finance_fiscal_commands(salon_id int,document_id bigint);`);
    await mockPool.query(APPOINTMENT_GOODS_DDL.join(';\n'));
    await mockPool.query('INSERT INTO stock_storages(id,salon_id,title,for_sale) VALUES(2,1,$1,true)', ['Test storage']);
    await mockPool.query('INSERT INTO abonement_types(salon_id,id,definition) VALUES(1,9,$1),(2,9,$1)', [type]);
  });

  afterAll(async () => {
    try { await mockPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await mockPool.end(); }
  });

  test('mixed sale retries concurrently and appears in journal and purchases with both line totals', async () => {
    const request = draft({ docDate:new Date(Date.now()-60000).toISOString(), storageId: 2, lines: [{ goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 15 }],
      payments: [{ method: 'cash', amount: 265 }] });
    const [first, retry] = await Promise.all([sales.create(1, 4, request), sales.create(1, 4, request)]);
    expect(retry.id).toBe(first.id);
    expect(retry.abonements).toEqual(first.abonements);
    expect(first).toMatchObject({ master_staff_yc_id: '14', paymentStatus: 'paid',
      abonements: [{ passId: expect.any(Number), number: expect.stringMatching(/^[1-9]\d{5}$/) }] });
    expect((await stock.listPurchasesByClient(1, 7)).find(row => row.id === first.id)).toMatchObject({
      lines: [{ title: 'Test goods', cost: 15 }, { title: 'Test pass', cost: 250 }],
    });
    expect((await stock.listDocuments(1, { kind: 'sale' })).documents.find(row => row.id === first.id).lines_count).toBe(2);
    const { operations } = await listOperations(1, { documentNumber: first.id });
    expect(operations.filter(row => row.document_id === first.id)).toEqual([
      expect.objectContaining({ good_title: 'Test goods', cost: '15.00', abonement_type_id: null }),
      expect.objectContaining({ good_title: 'Test pass', cost: '250.00', abonement_type_id: 9, payment_status: 'paid' }),
    ]);
    expect((await listOperations(1, { search: 'Test pass', documentNumber: first.id })).total).toBe(1);
    await expect(docs.detail(2, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(mockPool.query(`INSERT INTO stock_sale_abonements(salon_id,document_id,line_no,type_id,type_snapshot,cost)
      VALUES(2,$1,1,9,$2,250)`, [first.id, type])).rejects.toMatchObject({ code: '23503' });
    const payments = (await mockPool.query('SELECT kind,amount FROM finance_operations WHERE salon_id=1 AND stock_document_id=$1', [first.id])).rows;
    expect(payments).toEqual([{ kind: 'abonement_sale', amount: '265.00' }]);
    const refund = body=>docs.transaction(1,query=>require('./services/abonements/refund')
      .processRefund({query},1,4,first.abonements[0].passId,body));
    const {version} = await refund();
    await refund({version,requestId:randomUUID()});
    const {ANALYTICS_JOIN} = require('./services/finance-read');
    const {rows:[result]} = await mockPool.query(`SELECT analytic.amount,f.amount AS paid
      FROM finance_operations f ${ANALYTICS_JOIN} WHERE f.salon_id=1 AND f.stock_document_id=$1`,[first.id]);
    expect(result).toEqual({amount:'15.00',paid:'265.00'});
  });

  test('pending sale survives catalog changes, and only the final concurrent payment issues passes', async () => {
    const codes = ['LP-TEST-1', 'LP-TEST-2'];
    const request = draft({ abonements: [{ typeId: 9, qty: 2, expectedPrice: 250, codes }], payments: [], unpaid: true });
    const doc = await sales.create(1, 4, request);
    expect(doc).toMatchObject({ outstandingAmount: 500, storage_id: null,
      abonements: [{ passId: null, number: null }, { passId: null, number: null }] });
    await expect(sales.create(1,4,draft({abonements:[{typeId:9,qty:1,codes:[codes[0]]}]}))).rejects.toMatchObject({status:409});
    await expect(passes.mutate(mockPool,1,4,null,{clientId:7,typeId:9,number:codes[0],requestId:randomUUID()})).rejects.toMatchObject({status:409});
    await mockPool.query('UPDATE abonement_types SET archived=true,definition=$1 WHERE salon_id=1 AND id=9',
      [{ ...type, title: 'Changed description', price: 300 }]);
    try {
      await expect(sales.create(1, 4, request)).resolves.toMatchObject({ id: doc.id, outstandingAmount: 500 });
      await expect(sales.addPayment(1, 4, doc.id, { paymentId: randomUUID(), method: 'cash', amount: 100 }))
        .resolves.toMatchObject({ outstandingAmount: 400, abonements: [{ passId: null }, { passId: null }] });
      const last = { paymentId: randomUUID(), method: 'card', amount: 400 };
      const [paid, replay] = await Promise.all([sales.addPayment(1, 4, doc.id, last), sales.addPayment(1, 4, doc.id, last)]);
      expect(paid.abonements).toEqual(replay.abonements);
      expect(paid.abonements.map(a => a.number)).toEqual(codes);
      expect(paid.abonements).toEqual(Array(2).fill(expect.objectContaining({ title: 'Test pass', cost: 250, passId: expect.any(Number) })));
      const cancelled = await docs.cancel(1, 4, doc.id, 'Test cancellation');
      expect(cancelled.status).toBe('cancelled');
      const stored = await mockPool.query('SELECT state FROM abonement_passes WHERE salon_id=1 AND id=ANY($1)', [paid.abonements.map(a => a.passId)]);
      expect(stored.rows.map(row => row.state.cancelled)).toEqual([true, true]);
      expect((await mockPool.query('SELECT status FROM finance_operations WHERE salon_id=1 AND stock_document_id=$1', [doc.id])).rows)
        .toEqual([{ status: 'cancelled' }, { status: 'cancelled' }]);
    } finally {
      await mockPool.query('UPDATE abonement_types SET archived=false,definition=$1 WHERE salon_id=1 AND id=9', [type]);
    }
  });

  test('concurrent code reservations have one winner and cancellation releases an unissued code', async () => {
    const make = () => draft({abonements:[{typeId:9,qty:1,codes:['LP-REUSE']}],unpaid:true,payments:[]});
    const result = await Promise.allSettled([sales.create(1,4,make()),sales.create(1,4,make())]);
    expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(result.find(r=>r.status==='rejected').reason.status).toBe(409);
    await docs.cancel(1,4,result.find(r=>r.status==='fulfilled').value.id,'Test');
    const req = draft({abonements:make().abonements});
    expect((await sales.create(1,4,req)).abonements[0].number).toBe('LP-REUSE');
    await expect(sales.create(1,4,{...req,requestId:randomUUID()})).rejects.toMatchObject({status:409});
  });

  test('a consumed pass prevents cancellation and mismatched tenant client never receives a pass', async () => {
    await expect(sales.create(1, 4, draft({ clientId: 17 }))).rejects.toMatchObject({ code: 'client_phone_mismatch' });
    const doc = await sales.create(1, 4, draft());
    await passes.mutate(mockPool, 1, 4, doc.abonements[0].passId, {
      kind: 'use', serviceId: 8, quantity: 1, requestId: randomUUID(),
    });
    await expect(docs.cancel(1, 4, doc.id, 'Test cancellation')).rejects.toMatchObject({ code: 'abonement_already_used' });
    await expect(docs.detail(1, doc.id)).resolves.toMatchObject({ status: 'posted', paymentStatus: 'paid' });
  });

  test('a formatted phone resolves inside the tenant and an unpaid mixed sale rolls back a failed issue', async () => {
    const doc = await sales.create(1, 4, draft({ clientId: null, phone: ['8', '(000)', '000', '00', '00'].join(' '),
      storageId: 2, lines: [{ goodRowId: 3, qty: 1, unitType: 1, costPerUnit: 15 }], payments: [], unpaid: true }));
    expect(doc).toMatchObject({ client_id: 7, outstandingAmount: 265, abonements: [{ passId: null }] });
    const finalPayment = { paymentId: randomUUID(), method: 'cash', amount: 265 };
    await mockPool.query(`ALTER TABLE abonement_events ADD CONSTRAINT test_issue_rollback
      CHECK(actor_id <> 99) NOT VALID`);
    try {
      await expect(sales.addPayment(1, 99, doc.id, finalPayment)).rejects.toMatchObject({ code: '23514' });
      await expect(docs.detail(1, doc.id)).resolves.toMatchObject({
        outstandingAmount: 265, payments: [], abonements: [{ passId: null, number: null }],
      });
    } finally {
      await mockPool.query('ALTER TABLE abonement_events DROP CONSTRAINT test_issue_rollback');
    }
    await expect(sales.addPayment(1, 4, doc.id, finalPayment)).resolves.toMatchObject({
      outstandingAmount: 0, abonements: [{ passId: expect.any(Number) }],
    });
  });

  test('a concurrent visit use commits before a waiting cancellation inspects history', async () => {
    const doc = await sales.create(1, 4, draft());
    const client = await mockPool.connect();
    try {
      await client.query('BEGIN');
      await passes.mutate(client, 1, 4, doc.abonements[0].passId, {
        kind: 'use', serviceId: 8, quantity: 1, requestId: randomUUID(),
      });
      const cancellation = docs.cancel(1, 4, doc.id, 'Test cancellation').catch(error => error);
      let blocked;
      for (let attempt = 0; attempt < 50 && !blocked; attempt++) {
        const { rows } = await mockPool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock'
          AND query LIKE '%FOR UPDATE OF p%' AND $1::int=ANY(pg_blocking_pids(pid))`, [client.processID]);
        blocked = rows.length > 0;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await client.query('COMMIT');
      expect(blocked).toBe(true);
      expect(await cancellation).toMatchObject({ code: 'abonement_already_used' });
      await expect(docs.detail(1, doc.id)).resolves.toMatchObject({ status: 'posted', paymentStatus: 'paid' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  test('a paid sale supplies an eligible pass for its owner and service, redeeming creates no new revenue', async()=>{
    const visit = require('./services/abonements/visit');
    const past = new Date(Date.now()-60000).toISOString();
    const doc = await sales.create(1,4,draft({docDate:past}));
    const ctx = {recordId:-10,record:{client:{localId:7},datetime:past,staff_id:14,
      services:[{id:-8,title:'Test service',amount:2,cost:130,first_cost:150}]}};
    const options = await visit.preview(1,ctx,[],130);
    const choice = options.available.find(a=>a.passId===doc.abonements[0].passId);
    expect(choice).toMatchObject({serviceId:8,amount:130,quantity:2,remaining:3,number:doc.abonements[0].number});
    const plan = await visit.preview(1,ctx,[choice],130);
    const client = await mockPool.connect();
    try {
      await client.query('BEGIN');
      await visit.commit(client,1,4,-10,11,plan);
      await client.query('COMMIT');
    } catch(e) {await client.query('ROLLBACK');throw e;}
    finally {client.release();}
    const {rows:[result]} = await mockPool.query(`SELECT p.state->'remaining'->'shared' AS remaining, a.amount,
      (SELECT sum(f.amount) FROM finance_operations f WHERE f.salon_id=p.salon_id AND f.stock_document_id=$3) AS revenue
      FROM abonement_passes p JOIN abonement_visit_uses a ON a.salon_id=p.salon_id AND a.pass_id=p.id
      WHERE p.salon_id=$1 AND p.id=$2`,[1,choice.passId,doc.id]);
    expect(result).toEqual({remaining:1,amount:'130.00',revenue:'250.00'});
    await expect(docs.cancel(1,4,doc.id,'Test')).rejects.toMatchObject({code:'abonement_already_used'});
    const reversal = require('./services/abonements/reversal');
    const quote = ()=>docs.transaction(1,query=>require('./services/abonements/refund').processRefund({query},1,4,choice.passId));
    expect((await quote()).amount).toBe(90);
    // A pass applied before price snapshots were introduced still has the original line total.
    await mockPool.query(`UPDATE abonement_events SET payload=payload-'originalPrice'-'lineId'
      WHERE salon_id=1 AND pass_id=$1 AND payload->>'kind'='use'`,[choice.passId]);
    const paid = {...ctx,record:{...ctx.record,services:plan.services}};
    const {saved} = await reversal.preview(1,paid);
    const undo = await reversal.preview(1,paid,saved);
    expect(undo.services[0]).toMatchObject({cost:130,amount:2,first_cost:150});
    await docs.transaction(1,query=>reversal.commit({query},1,4,-10,undo));
    expect((await quote()).amount).toBe(250);
  });

  test('cashier sells by local client id, refund scope is rechecked on preview, save and replay', async () => {
    await mockPool.query("INSERT INTO users(id,salon_id,role) VALUES(6,1,'admin_cashier')");
    const options={paidAbonementsOnly:true,authorizeAbonement:jest.fn()};
    const sale=draft({phone:undefined,docDate:new Date(Date.now()-60000).toISOString()});
    const result=await sales.abonementClients(1,'Synthetic',false);
    expect(result.clients).toEqual([{id:7,name:'Synthetic client'}]);
    expect((await sales.abonementClients(1,phone,false)).clients).toEqual([]);
    await expect(sales.create(1,6,{...sale,clientId:17},options)).rejects.toMatchObject({status:404});
    const doc=await sales.create(1,6,sale,options);
    expect(options.authorizeAbonement).toHaveBeenCalled();
    const id=doc.abonements[0].passId;
    const run=(body,access)=>docs.transaction(1,query=>require('./services/abonements/refund')
      .processRefund({query},1,6,id,body,access));
    const denied={granted:true,accounts:[],historyDays:null,actions:[]};
    await expect(run(null,denied)).rejects.toMatchObject({status:403});
    const {version}=await run();
    const body={version,requestId:randomUUID()};
    await expect(run(body,denied)).rejects.toMatchObject({status:403});
    await expect(run(body)).resolves.toMatchObject({amount:250});
    await expect(run(body,denied)).rejects.toMatchObject({status:403});
    await expect(run(body)).resolves.toMatchObject({replayed:true});
  });

  test('refund prices every use at full price, protects other lines and concurrent retries', async () => {
    const {processRefund,calculate} = require('./services/abonements/refund');
    expect(calculate(54000,[{quantity:3,price_min:5500}]).amount).toBe(37500);
    expect(()=>calculate(54000,[{quantity:10,price_min:5500}])).toThrow(/Суммы/);
    expect(()=>calculate(54000,[{quantity:1,price_min:null}])).toThrow(/цены/);
    const doc = await sales.create(1,4,draft({docDate:new Date(Date.now()-60000).toISOString(),
      abonements:[{typeId:9,qty:2,expectedPrice:250}],payments:[{method:'cash',amount:450},{method:'card',amount:50}]}));
    const id = doc.abonements[0].passId;
    const run = (body,salon=1,user=4) => docs.transaction(salon,query=>processRefund({query},salon,user,id,body));
    await expect(run(null,2,5)).rejects.toMatchObject({status:409});
    await expect(run(null,1,5)).rejects.toMatchObject({status:403});
    const old = await run();
    expect(old.amount).toBe(250);
    await docs.transaction(1,query=>passes.mutate({query},1,4,id,{kind:'use',quantity:2,serviceId:8,requestId:randomUUID()}));
    await expect(run({version:old.version,requestId:randomUUID()})).rejects.toThrow(/изменился/);
    const quote = await run();
    expect(quote.amount).toBe(90);
    expect(quote.tenders.map(t=>t.amount)).toEqual([50,40]);
    const body = {version:quote.version,requestId:randomUUID()};
    await mockPool.query('UPDATE service_catalog SET price_min=90 WHERE salon_id=1 AND id=8');
    await expect(run(body)).rejects.toThrow(/изменился/);
    await mockPool.query('UPDATE service_catalog SET price_min=80 WHERE salon_id=1 AND id=8');
    await mockPool.query("INSERT INTO finance_branch_openings VALUES(1,now()+interval '1 day')");
    await expect(run(body)).rejects.toMatchObject({code:'before_opening'});
    expect((await run()).amount).toBe(90);
    await mockPool.query("UPDATE finance_branch_openings SET starts_at=now()-interval '1 day' WHERE salon_id=1");
    const results = await Promise.all([run(body),run(body)]);
    expect(results.filter(r=>r.replayed)).toHaveLength(1);
    await expect(run({...body,requestId:randomUUID()})).rejects.toThrow(/аннулирован/);
    const {rows} = await mockPool.query('SELECT state FROM abonement_passes WHERE salon_id=1 AND id=ANY($1) ORDER BY id',[doc.abonements.map(a=>a.passId)]);
    expect(rows[0].state).toMatchObject({cancelled:true,remaining:{shared:0}});
    expect(rows[1].state.cancelled).toBe(false);
    const money = await mockPool.query('SELECT SUM(amount) AS total FROM finance_refunds WHERE salon_id=1 AND source_document_id=$1',[doc.id]);
    expect(Number(money.rows[0].total)).toBe(90);
    const {operations} = await listOperations(1,{documentNumber:doc.id});
    expect(operations.map(r=>r.payment_status).sort()).toEqual(['cancelled','paid']);
    await expect(docs.cancel(1,4,doc.id,'Test')).rejects.toThrow(/возврат/);
    const second = doc.abonements[1].passId;
    const full = await docs.transaction(1,query=>processRefund({query},1,4,second));
    expect(full.amount).toBe(250);
    await docs.transaction(1,query=>processRefund({query},1,4,second,{version:full.version,requestId:randomUUID()}));
    const net = await mockPool.query(`SELECT SUM(amount) AS total FROM finance_operations WHERE salon_id=1 AND status='confirmed'
      AND (stock_document_id=$1 OR id IN (SELECT operation_id FROM finance_refunds WHERE salon_id=1 AND source_document_id=$1))`,[doc.id]);
    expect(Number(net.rows[0].total)).toBe(160);
    await expect(docs.detail(1,doc.id)).resolves.toMatchObject({status:'cancelled',paymentStatus:'cancelled'});
  });

  test('linked services match only the salon’s own YClients company', async () => {
    const visit = require('./services/abonements/visit');
    const doc = await sales.create(1,4,draft());
    await mockPool.query("UPDATE salons SET yclients_company_id='17' WHERE id=1");
    await mockPool.query('UPDATE service_catalog SET yclients_id=80, yclients_company_id=17 WHERE salon_id=1 AND id=8');
    const ctx = {recordId:-10,record:{client:{localId:7},services:[{id:80,cost:130}]}};
    const eligible = async () => (await visit.preview(1,ctx,[],130)).available
      .some(item => item.passId === doc.abonements[0].passId);
    expect(await eligible()).toBe(true);
    await mockPool.query("UPDATE salons SET yclients_company_id='18' WHERE id=1");
    expect(await eligible()).toBe(false);
  });

  test('one checkout issues certificates, goods and passes exactly once, rolling back a partial failure', async () => {
    const { CERTIFICATES_DDL } = require('./migrations');
    await mockPool.query(`
      ALTER TABLE finance_cashboxes ADD title text, ADD method text, ADD is_active boolean DEFAULT true,
        ADD sort_order int DEFAULT 0, ADD opening_amount numeric, ADD acquiring_bank text, ADD acquiring_percent numeric, ADD acquiring_counterparty_id bigint;
      CREATE TABLE finance_counterparties(salon_id int,id bigint,name text,is_active boolean);
      INSERT INTO finance_cashboxes(salon_id,account_id,title,method) VALUES(1,-1,'Cash','cash');
      CREATE TABLE finance_user_permissions(salon_id int,user_id int,policy jsonb);
      UPDATE users SET role='owner' WHERE salon_id=1 AND id=4;
      ${CERTIFICATES_DDL}
      INSERT INTO gift_certificate_types(salon_id,id,title,price,nominal,theme,description,single_use)
        VALUES(1,6,'Synthetic',100,125,'rose','',false),(2,8,'Other',100,125,'rose','',false);`);
    const options = {authorizeCertificate: async () => ({viewCertificates:true,sellCertificate:true,canBackdate:true,revealCertificateCode:true})};
    const request = draft({docDate:new Date(Date.now()-60000).toISOString(),storageId:2,
      lines:[{goodRowId:3,qty:1,unitType:1,costPerUnit:15}],
      certificates:['TEST01','TEST02'].map(code=>({typeId:6,code,expectedPrice:100})),
      payments:[{method:'cash',amount:465}]});
    const post = body => sales.create(1,4,body,options);
    const totals = async () => (await mockPool.query(`SELECT
      (SELECT count(*)::int FROM gift_certificates WHERE salon_id=1) AS gifts,
      (SELECT count(*)::int FROM stock_documents WHERE salon_id=1) AS docs,
      (SELECT count(*)::int FROM stock_movements WHERE salon_id=1) AS movements,
      (SELECT count(*)::int FROM stock_sale_abonements WHERE salon_id=1) AS passes,
      (SELECT sum(amount)::int FROM finance_operations WHERE salon_id=1 AND status='confirmed') AS paid`)).rows[0];
    const before = await totals();
    await expect(sales.create(1,4,request)).rejects.toMatchObject({status:403});
    const [a,b] = await Promise.all([post(request),post(request)]);
    expect(a.certificates).toEqual(b.certificates);
    expect(a.certificates.map(c=>c.code)).toEqual(['TEST01','TEST02']);
    expect(a.abonements).toHaveLength(1);
    expect(a.paymentStatus).toBe('paid');
    const after = await totals();
    expect(after).toEqual({gifts:2,docs:before.docs+3,movements:before.movements+1,passes:before.passes+1,paid:before.paid+465});
    const changed = {...request,certificates:[{...request.certificates[0],code:'TEST03'},request.certificates[1]]};
    await expect(post(changed)).rejects.toMatchObject({status:409});
    await expect(post({...changed,requestId:randomUUID()})).rejects.toMatchObject({status:409});
    await expect(post({...changed,requestId:randomUUID(),certificates:[{...changed.certificates[0],typeId:8},request.certificates[1]]})).rejects.toMatchObject({status:404});
    expect(await totals()).toEqual(after);
    const single = {...request, requestId:randomUUID(),lines:[],abonements:[],clientId:null,certificates:[changed.certificates[0]],payments:[{method:'cash',amount:100}]};
    await expect(post(single)).resolves.toMatchObject({paymentStatus:'paid',certificates:[{code:'TEST03'}]});
    await expect(post({...single,requestId:randomUUID(),certificates:[{typeId:6,code:'TEST04',expectedPrice:1}],payments:[{method:'cash',amount:1}]})).rejects.toMatchObject({status:409});
    expect((await totals()).paid).toBe(after.paid+100);
    const edits = require('./services/stock/sale-edit');
    const user = {salonId:1,userId:4,role:'owner'};
    const {rows:[op]} = await mockPool.query('SELECT id,stock_document_id FROM finance_operations WHERE salon_id=1 AND gift_certificate_id=$1',[a.certificates[0].id]);
    const id = Number(op.id);
    const original = await edits.editor(user,null,id);
    expect(original.fixed).toEqual([{title:'Synthetic',qty:1,costPerUnit:100,certificateId:a.certificates[0].id}]);
    const body = {...original,docDate:original.docDate+':00+03:00',masterStaffYcId:14,comment:'Test'};
    await expect(edits.save(user,null,id,{...body,unpaid:true,payments:[]})).rejects.toMatchObject({status:400});
    const restricted = {granted:true,actions:['view','edit-sale'],accounts:[-99]};
    expect(await edits.editor(user,restricted,id)).toBeNull();
    await expect(edits.save(user,restricted,id,body)).rejects.toMatchObject({status:403});
    await expect(edits.save(user,null,id,{...body,payments:[{method:'card',amount:100}]})).rejects.toMatchObject({status:409});
    expect(await edits.editor(user,null,id)).toEqual(original);
    expect(await edits.save(user,null,id,body)).toMatchObject({id:op.stock_document_id,paidAmount:100});
    expect((await mockPool.query('SELECT staff_yc_id FROM gift_certificates WHERE salon_id=1 AND id=$1',[a.certificates[0].id])).rows).toEqual([{staff_yc_id:'14'}]);
    const plain = await post({...single,requestId:randomUUID(),storageId:null,certificates:[{typeId:6,code:'TEST05',expectedPrice:100}]});
    const {rows:[payment]} = await mockPool.query('SELECT id FROM finance_operations WHERE salon_id=1 AND gift_certificate_id=$1',[plain.certificates[0].id]);
    const noStock = await edits.editor(user,null,Number(payment.id));
    expect(noStock.withoutWarehouse).toBe(true);
    await expect(edits.save(user,null,Number(payment.id),{...noStock,masterStaffYcId:14,
      docDate:noStock.docDate+':00+03:00',comment:'Synthetic'})).resolves.toMatchObject({paidAmount:100});

  });

  test('finance changes the original sale once, preserving issued passes and replacing movements and tenders', async () => {
    const edits = require('./services/stock/sale-edit');
    const user = {salonId:1,userId:4,role:'owner'};
    await mockPool.query("UPDATE finance_branch_openings SET starts_at='2026-01-01' WHERE salon_id=1");
    const sale = await sales.create(1,4,draft({storageId:2,lines:[{goodRowId:3,qty:1,unitType:1,costPerUnit:15}],
      payments:[{method:'cash',amount:265}]}));
    const id = Number(sale.payments[0].id);
    const original = await edits.editor(user,null,id);
    expect(original).toMatchObject({docDate:'2026-12-27T00:00',fixed:[{costPerUnit:250}],lines:[{qty:1}]});
    expect(await edits.editor({...user,salonId:2},null,id)).toBeNull();
    const denied = {granted:true,actions:['view','edit'],accounts:null};
    await expect(edits.save({...user,role:'admin'},denied,id,{})).rejects.toMatchObject({status:403});
    const body = {...original,docDate:'2026-12-27T10:30:00+03:00',masterStaffYcId:14,
      lines:[{...original.lines[0],qty:2,discount:10}],payments:[{method:'cash',amount:200},{method:'card',amount:77}]};
    await expect(edits.save(user,null,id,{...body,payments:original.payments})).rejects.toMatchObject({status:400});
    const attempts = await Promise.allSettled([edits.save(user,null,id,body),edits.save(user,null,id,body)]);
    expect(attempts.find(a=>a.status==='rejected').reason.status).toBe(409);
    expect(attempts.find(a=>a.status==='fulfilled').value).toMatchObject({id:sale.id,paidAmount:277,outstandingAmount:0});
    const saved = await edits.editor(user,null,id);
    expect(saved).toMatchObject({payments:body.payments,lines:[{qty:2,discount:10}]});
    expect((await docs.detail(1,sale.id)).lines).toHaveLength(1);
    const journal = await listOperations(1,{documentNumber:sale.id});
    expect(journal.operations.filter(o=>o.document_id===sale.id)).toHaveLength(2);
    expect((await require('./services/stock/sale-abonements').read(1,sale.id))[0].pass_id).toBe(sale.abonements[0].passId);
    expect((await mockPool.query('SELECT count(*)::int n FROM finance_operation_changes WHERE salon_id=1 AND operation_id=$1',[id])).rows[0].n).toBe(1);
    await mockPool.query('INSERT INTO finance_fiscal_commands VALUES(1,$1)',[sale.id]);
    expect(await edits.editor(user,null,id)).toBeNull();
  });

  test('goods sale can become unpaid without cancelling the document or retaining the old movement', async () => {
    const edits = require('./services/stock/sale-edit');
    const user = {salonId:1,userId:4,role:'owner'};
    const sale = await sales.create(1,4,{clientId:7,storageId:2,lines:[{goodRowId:3,qty:1,unitType:1,costPerUnit:15}],
      payments:[{method:'cash',amount:15}]});
    const id = Number(sale.payments[0].id);
    const draft = await edits.editor(user,null,id);
    const change = {...draft,docDate:draft.docDate+':00+03:00',unpaid:true,payments:[],lines:[{...draft.lines[0],qty:3}]};
    await expect(edits.save(user,null,id,change)).resolves.toMatchObject({id:sale.id,paymentStatus:'unpaid',outstandingAmount:45});
    const saved = await docs.detail(1,sale.id);
    expect(saved).toMatchObject({status:'posted',paymentStatus:'unpaid',paidAmount:0});
    expect(saved.lines).toHaveLength(1);
    expect(Number(saved.lines[0].qty_base)).toBe(-3);
    await expect(edits.save(user,null,id,change)).rejects.toMatchObject({status:409});
  });
});
