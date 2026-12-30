'use strict';

const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { STOCK_DDL, STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, ABONEMENTS_DDL, STOCK_SALE_ABONEMENTS_DDL,
  CERTIFICATE_VISIT_DDL, CERTIFICATES_DDL, FINANCE_OPS_DDL, FINANCE_CASHBOX_DDL, FINANCE_REFUND_DDL } = require('./migrations');
const store = require('./services/certificates');

jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.user ? next() : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({}),
}));
jest.mock('./services/resource-limits', () => ({ consumeRate: jest.fn(async () => true) }));
jest.mock('./db', () => ({ db: {}, withTransaction: jest.fn() }));
const { withTransaction } = require('./db');
const router = require('./routes/certificates');
function call(method, url, role, body) {
  return new Promise(resolve => {
    const user = role ? { role, salonId: 1, userId: 3 } : null;
    const res = { statusCode: 200, set: jest.fn(), status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); } };
    router.handle({ method, url, user, body, headers: {} }, res, () => resolve({status:404}));
  });
}

test.each([[null,401], ['specialist',403]])('denies %s before DB access', async (role,status) => {
  for (const [method,url] of [['GET','/types'],['POST','/search'],['POST','/passes'],['GET','/passes/1'],['POST','/passes/1/redeem']])
    expect(await call(method,url,role,{})).toMatchObject({status});
  expect(withTransaction).not.toHaveBeenCalled();
});
test('code rate limit blocks attempts before the money transaction', async () => {
  require('./services/resource-limits').consumeRate.mockResolvedValueOnce(false);
  expect((await call('POST','/passes/5/redeem','admin',{})).status).toBe(429);
  expect(withTransaction).not.toHaveBeenCalled();
});
test('uses session tenant and route id, hides unexpected errors', async () => {
  const query = jest.fn().mockRejectedValue(new Error('internal detail'));
  withTransaction.mockImplementationOnce(fn => fn({query}));
  const result = await call('GET','/passes/5','owner',{id:4,salonId:2});
  expect(query).toHaveBeenCalledWith(expect.any(String),[1,5]);
  expect(result.status).toBe(500);
  expect(result.data.error).not.toContain('internal');
});
test.each([{price:0},{validDays:0},{theme:'invalid'},{nominal:1.5},{singleUse:'false'}])('invalid type %j', async patch => {
  await expect(store.createType(null,1,3,{title:'Test',price:1,nominal:1,...patch})).rejects.toMatchObject({status:400});
});

const socket = process.env.CERTIFICATES_TEST_SOCKET;
if (socket && !/^\/tmp\/lpgift\.[a-zA-Z0-9]+$/.test(socket)) throw Error('Disposable Unix socket required');
(socket ? describe : describe.skip)('disposable PostgreSQL', () => {
  const schema = 'gift_test_' + process.pid;
  let pool;
  beforeAll(async () => {
    pool = new Pool({ host: socket, user:'postgres', database:'postgres', port:5432, options:'-c search_path='+schema });
    await pool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE salons(id int primary key);
      INSERT INTO salons VALUES(1),(2);
      CREATE TABLE clients(id int primary key,salon_id int,name text,yclients_client_id bigint,phone text,unique(salon_id,id));
      INSERT INTO clients VALUES(101,1,'Alpha',11,NULL),(102,1,'Beta',12,NULL),(103,2,'Foreign',13,NULL);
      CREATE TABLE yclients_goods_catalog(id bigint primary key,salon_id int,title text,unit text,service_unit text,unit_equals numeric,article text);
      CREATE TABLE records(salon_id int,yclients_record_id bigint,visit_datetime timestamptz);
      CREATE TABLE users(salon_id int,id int,role text,is_active boolean,primary key(salon_id,id));
      INSERT INTO users VALUES(1,3,'owner',true),(2,4,'admin',true);
      CREATE TABLE finance_user_permissions(salon_id int,user_id int,policy jsonb);
      CREATE TABLE finance_counterparties(salon_id int,id bigint,name text,is_active boolean,primary key(salon_id,id));
      CREATE TABLE finance_manual_documents(account_id bigint);
      CREATE TABLE journal_reference_cache(salon_id int,kind text,payload jsonb);
      CREATE TABLE finance_branch_openings(salon_id int,starts_at timestamptz);
      ${FINANCE_OPS_DDL}
      ${FINANCE_CASHBOX_DDL}
      ${STOCK_DDL.join(';\n')};
      ${STOCK_RECEIPT_DDL}
      ${STOCK_TENANT_INTEGRITY_DDL}
      ${ABONEMENTS_DDL}
      ${STOCK_SALE_ABONEMENTS_DDL}
      INSERT INTO stock_storages(id,salon_id,title,for_sale) VALUES(7,1,'Desk',true),(8,2,'Other',true);
      INSERT INTO journal_reference_cache VALUES(1,'staff','[{"id":91,"name":"Staff"},{"id":92,"fired":true}]');
      ALTER TABLE finance_operations ADD COLUMN stock_document_id bigint;
      CREATE TABLE staff_permission_assignments(salon_id int,user_id int,certificate_actions text[],baseline jsonb,primary key(salon_id,user_id));
      CREATE TABLE staff_permission_audit(salon_id int,subject_type text,subject_id int,event text);
      ${FINANCE_REFUND_DDL}
      ${CERTIFICATES_DDL}
      ${CERTIFICATES_DDL}
      ${CERTIFICATE_VISIT_DDL}
      ${CERTIFICATE_VISIT_DDL}
      INSERT INTO finance_cashboxes(salon_id,account_id,title,method) VALUES (1,-1,'Cash','cash'),(1,-2,'Card','card');`);
    const { db } = require('./db');
    db.query = (...args) => pool.query(...args);
    db.any = async (...args) => (await pool.query(...args)).rows;
    db.oneOrNone = async (...args) => (await db.any(...args))[0] || null;
    withTransaction.mockImplementation(async fn => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally { c.release(); }
    });
  });
  afterAll(async () => { await pool.end(); });
  const run = (fn, body, salon = 1) => withTransaction(c => fn(c,salon,salon===1?3:4,body));
  const type = async (extra={}, salon) => (await run(store.createType,{title:'Test',nominal:1000,price:850,...extra},salon)).type.id;
  const sale = typeId => ({typeId,allowReveal:true,method:'cash',requestId:randomUUID()});
  test('duplicate sale, Moscow date, masked search, tenant isolation, concurrent redemption', async () => {
    const body = {...sale(await type({validDays:1})),method:'card',code:'testgift',price:1,salonId:2};
    const [a,b] = await Promise.all([run(store.sell,body),run(store.sell,body)]);
    expect(a).toEqual(b);
    const {id,soldAt} = a.item;
    expect(a.item).toMatchObject({price:850,balance:1000,code:'TESTGIFT',status:'active',
      expiresOn:new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date(soldAt))});
    expect((await pool.query('SELECT amount FROM finance_operations WHERE salon_id=1 AND gift_certificate_id=$1',[id])).rows).toEqual([{amount:'850.00'}]);
    expect(await run(store.list,{query:'testgift'})).toMatchObject({total:1,items:[{code:'••••'}]});
    expect((await run(store.list,{query:'GIFT'})).total).toBe(0);
    expect(await run(store.list,{},2)).toEqual({items:[],total:0});
    await expect(run(store.detail,{id},2)).rejects.toMatchObject({status:404});
    await expect(run(store.sell,body,2)).rejects.toMatchObject({status:404});
    await expect(run(store.sell,{...body,method:'cash'})).rejects.toMatchObject({status:409});
    await expect(run(store.sell,{...body,requestId:randomUUID()})).rejects.toMatchObject({status:409});
    const requests = [0,1].map(()=>({id,allowWithoutCode:true,amount:600,requestId:randomUUID()}));
    await expect(run(store.redeem,requests[0],2)).rejects.toMatchObject({status:404});
    const results = await Promise.allSettled(requests.map(r=>run(store.redeem,r)));
    expect(results.filter(r=>r.reason?.status===409)).toHaveLength(1);
    const winner = results.findIndex(r=>r.status==='fulfilled');
    expect(await run(store.redeem,requests[winner])).toEqual(results[winner].value);
    expect(await run(store.detail,{id})).toMatchObject({item:{balance:400},events:[{kind:'sale',amount:850},{kind:'redeem',amount:600}]});
  });
  test('automatic code, one-time forfeiture and expired balance',async () => {
    const {item} = await run(store.sell,sale(await type({singleUse:true})));
    expect(item.code).toMatch(/^[A-F0-9]{20}$/);
    const use = (id,confirmForfeit = true) => run(store.redeem,{id,allowWithoutCode:true,amount:10,confirmForfeit,requestId:randomUUID()});
    await expect(use(item.id,false)).rejects.toMatchObject({status:409});
    expect((await use(item.id)).item).toMatchObject({balance:0,status:'used'});
    expect((await run(store.detail,item)).events[1].forfeited).toBe(990);
    await expect(use(item.id)).rejects.toMatchObject({status:409});
    const {item:{id}} = await run(store.sell,sale(await type()));
    await pool.query("UPDATE gift_certificates SET expires_on=(now() AT TIME ZONE 'Europe/Moscow')::date-1 WHERE salon_id=1 AND id=$1",[id]);
    await expect(use(id)).rejects.toMatchObject({status:409});
  });
  test('missing cashbox rolls back issue',async () => {
    await expect(run(store.sell,sale(await type({},2)),2)).rejects.toMatchObject({status:409});
    expect((await run(store.list,{},2)).total).toBe(0);
  });
  const change = id => ({id,reason:'Test',requestId:randomUUID()});
  test('archive keeps issued cards usable, undo restores forfeiture once and refund reverses price once', async () => {
    const typeId = await type({singleUse:true});
    const { item:{id,code} } = await run(store.sell,sale(typeId));
    await run(store.archive,{id:typeId,archived:true});
    await expect(run(store.sell,sale(typeId))).rejects.toMatchObject({status:409});
    await expect(run(store.archive,{id:typeId,archived:false},2)).rejects.toMatchObject({status:404});
    await run(store.redeem,{...change(id),amount:200,code,confirmForfeit:true});
    await expect(run(store.refund,change(id))).rejects.toMatchObject({status:409});
    const {events} = await run(store.detail,{id});
    const reversal = {...change(id),eventId:events[1].id};
    await expect(run(store.undo,reversal,2)).rejects.toMatchObject({status:404});
    const restored = await run(store.undo,reversal);
    expect(restored.item.balance).toBe(1000);
    expect(await run(store.undo,reversal)).toEqual(restored);
    await expect(run(store.undo,{...reversal,requestId:randomUUID()})).rejects.toMatchObject({status:409});
    const requests = [change(id),change(id)];
    const results = await Promise.allSettled(requests.map(r=>run(store.refund,r)));
    expect(results.filter(x=>x.reason?.status===409)).toHaveLength(1);
    const winner = results.findIndex(x=>x.status==='fulfilled');
    expect((await run(store.refund,requests[winner])).item).toMatchObject({status:'refunded',balance:0});
    const {rows} = await pool.query(`SELECT dst.amount,dst.account_id FROM finance_refunds r
      JOIN finance_operations src ON src.salon_id=r.salon_id AND src.id=r.source_id
      JOIN finance_operations dst ON dst.salon_id=r.salon_id AND dst.id=r.operation_id
      WHERE r.salon_id=1 AND src.gift_certificate_id=$1`,[id]);
    expect(rows).toEqual([{amount:'-850.00',account_id:'-1'}]);
    expect((await run(store.detail,{id})).events[1].undone).toBe(true);
    await expect(run(store.redeem,{...change(id),amount:1,code})).rejects.toMatchObject({status:409});
  });
  test('type rules override grants, stale corrections and an inflated refund fail', async () => {
    const locked = await run(store.sell,sale(await type()));
    await expect(run(store.adjust,{...change(locked.item.id),balance:50,expectedBalance:1000})).rejects.toMatchObject({status:403});
    const {item:{id}} = await run(store.sell,sale(await type({allowEdits:true})));
    const edit = {...change(id),balance:700,expectedBalance:1000};
    expect((await run(store.adjust,edit)).item.balance).toBe(700);
    await expect(run(store.adjust,{...edit,requestId:randomUUID()})).rejects.toMatchObject({status:409});
    await run(store.adjust,{...change(id),balance:1000,expectedBalance:700});
    await expect(run(store.refund,change(id))).rejects.toMatchObject({status:409});
    const date = {...change(id),expectedExpiresOn:null,expiresOn:'2030-02-28'};
    await expect(run(store.expiry,{...date,expiresOn:'2030-02-29'})).rejects.toMatchObject({status:400});
    expect((await run(store.expiry,date)).item.expiresOn).toBe(date.expiresOn);
    expect((await run(store.detail,{id})).events[1]).toMatchObject({beforeValue:'1000',afterValue:'700'});
  });
  test('cashier cannot forge grants, search by secret fragments or retrieve full code without audit', async () => {
    const {item:{id,code}} = await run(store.sell,sale(await type()));
    const url = '/passes/'+id;
    const post = (action,body) => call('POST',url+'/'+action,'admin_cashier',body);
    expect((await call('GET',url,'admin_cashier')).status).toBe(403);
    await pool.query("INSERT INTO staff_permission_assignments VALUES (1,3,ARRAY['viewCertificates','redeemCertificate'],NULL)");
    expect((await call('GET',url,'admin_cashier')).data.item.code).not.toBe(code);
    expect((await call('POST','/search','admin_cashier',{query:code.slice(0,12),allowReveal:true})).data.total).toBe(0);
    for (const action of ['reveal','undo','refund','adjust','expiry'])
      expect((await post(action,{allowReveal:true})).status).toBe(403);
    const body = {...change(id),amount:5,allowWithoutCode:true};
    expect((await post('redeem',body)).status).toBe(403);
    expect((await post('redeem',{...body,code})).status).toBe(200);
    expect((await call('POST',url+'/reveal','owner',{})).data.code).toBe(code);
    expect((await pool.query('SELECT kind FROM gift_certificate_code_access WHERE salon_id=1 AND certificate_id=$1 ORDER BY id',[id])).rows)
      .toEqual([{kind:'sale'},{kind:'reveal'}]);
  });

  test('cashbox refusal rolls back the refund and the certificate remains usable', async () => {
    const {item:{id}} = await run(store.sell,sale(await type()));
    await pool.query('UPDATE finance_cashboxes SET is_active=false WHERE salon_id=1 AND account_id=-1');
    try {
      await expect(run(store.refund,change(id))).rejects.toMatchObject({status:400});
      const {item,events} = await run(store.detail,{id});
      expect(item).toMatchObject({status:'active',balance:1000,refundable:true});
      expect(events).toHaveLength(1);
    } finally {
      await pool.query('UPDATE finance_cashboxes SET is_active=true WHERE salon_id=1 AND account_id=-1');
    }
    await pool.query("INSERT INTO staff_permission_assignments VALUES(1,3,ARRAY['viewCertificates','redeemCertificate','redeemCertificateWithoutCode'],NULL) ON CONFLICT(salon_id,user_id) DO UPDATE SET certificate_actions=EXCLUDED.certificate_actions");
    expect((await call('POST','/passes/'+id+'/redeem','admin_cashier',{amount:100,requestId:randomUUID()})).status).toBe(200);
  });
  test('variable amount, bearer gift, one warehouse document, refund and cross-tenant guards', async () => {
    const typeId = await type({category:'Gifts',validMonths:3,minNominal:500,maxNominal:5000,price:500,nominal:500});
    const body = {...sale(typeId),staffId:91,storageId:7,buyerClientId:101,nominal:1200};
    expect(await run(store.saleOptions,{})).toEqual({staff:[{id:91,name:'Staff'}],storages:[{id:7,title:'Desk'}]});
    for (const patch of [{ownerClientId:103},{ownerClientId:102},{ownerClientId:102,code:'ABCDEF'}])
      expect((await call('POST','/passes','owner',{...body,...patch})).status).toBe(400);
    for (const patch of [{nominal:5001},{staffId:92},{storageId:8},{buyerClientId:103}])
      await expect(run(store.sell,{...body,...patch})).rejects.toMatchObject({status:expect.any(Number)});
    const {item} = await run(store.sell,body);
    expect(item).toMatchObject({nominal:1200,price:1200,balance:1200,code:expect.any(String),category:'Gifts',ownerClientId:null});
    expect(await run(store.sell,body)).toEqual({item});
    expect((await run(store.reveal,item)).code).toBe(item.code);
    expect((await run(store.forClient,{id:101})).items).toContainEqual({...item,code:expect.any(String)});
    expect((await run(store.forClient,{id:102})).items.some(row=>row.id===item.id)).toBe(false);
    await expect(run(store.forClient,{id:103})).rejects.toMatchObject({status:404});
    const operations = require('./services/stock/operations');
    const {sql,params} = operations.buildOperationsSql({salonId:1,storage:7});
    const list = async () => (await pool.query(sql,params)).rows;
    expect(await list()).toMatchObject([{gift_certificate_id:item.id,payment_status:'paid',client_id:101}]);
    await run(store.refund,change(item.id));
    expect(await list()).toMatchObject([{gift_certificate_id:item.id,payment_status:'cancelled'}]);
  });
  test('sale date, fixed expiry and exclusive term choices', async () => {
    await expect(type({validDays:15,validMonths:2})).rejects.toMatchObject({status:400});
    const soldAt = new Date(Date.now()-86400000).toISOString();
    const body = {...sale(await type({expiresOn:'2099-12-31'})),soldAt};
    await expect(run(store.sell,body)).rejects.toMatchObject({status:403});
    expect((await run(store.sell,{...body,canBackdate:true})).item).toMatchObject({soldAt,expiresOn:'2099-12-31'});
    await expect(run(store.sell,sale(await type({expiresOn:'2000-01-01'})))).rejects.toMatchObject({status:409});
  });
  test('code certificate in visit, mixed due, atomic undo, no direct reversal', async () => {
    const visit = require('./services/certificate-visit');
    const {localOptions} = require('./services/journal/payments-local');
    const user = {userId:3,salonId:1,role:'owner'};
    const rights = await require('./services/certificate-access').getCertificateAccess(user);
    const {item} = await run(store.sell,{...sale(await type({validDays:2})),buyerClientId:101});
    const linked = async id => (await run(store.forClient,{id})).items.some(row => row.id === item.id);
    const record = {id:201,datetime:new Date().toISOString(),client:{id:12},attendance:1,services:[{id:1,cost:800,amount:1}]};
    const ctx = {recordId:201,record,certificateUses:[],ledger:[],accounts:[]};
    const lookup = r => visit.lookup(1,3,rights,{...ctx,record:r},800,{code:item.code});
    expect((await lookup({...record,client:{id:11}})).certificates).toHaveLength(1);
    expect((await lookup({...record,datetime:new Date(Date.now()+4*86400000).toISOString()})).certificates).toHaveLength(0);
    const {certificates:[choice]} = await lookup(record);
    const selected = visit.parse({amount:300,selectionToken:choice.selectionToken});
    await expect(visit.preview(1,4,rights,ctx,800,[selected])).rejects.toMatchObject({status:409});
    const plan = await visit.preview(1,3,rights,ctx,800,[selected]);
    const commit = (p,kind) => withTransaction(c => visit.commit(c,1,3,201,71,p,[{kind,opId:randomUUID()}],user));
    expect(await linked(101)).toBe(true);
    expect(await linked(102)).toBe(false);
    await commit(plan,'certificate');
    expect(await linked(101)).toBe(false);
    expect(await linked(102)).toBe(true);
    expect((await lookup({...record,client:{id:11}})).certificates).toHaveLength(1);
    await expect(commit(plan,'certificate')).rejects.toMatchObject({status:409});
    ctx.certificateUses = await visit.active(1,201);
    expect(localOptions(ctx).due).toBe(500);
    expect(localOptions({...ctx,queued:[{kind:'pay',method:'account',methodId:1,amount:500}]}).due).toBe(0);
    const remove = {eventId:ctx.certificateUses[0].eventId,reason:'Test'};
    await expect(run(store.undo,{...change(item.id),...remove})).rejects.toMatchObject({status:409});
    const undo = await visit.preview(1,3,rights,ctx,0,[],[remove]);
    await commit(undo,'undo_certificate');
    expect(await linked(101)).toBe(true);
    expect(await linked(102)).toBe(false);
    expect(await visit.active(1,201)).toEqual([]);
    expect((await run(store.detail,item)).item.balance).toBe(1000);
  });
  test('batch preview, atomic conflicts, reuse and restricted service snapshot', async () => {
    await pool.query(`ALTER TABLE salons ADD COLUMN yclients_company_id bigint DEFAULT 5;
      CREATE TABLE service_categories(id int,salon_id int,title text);
      INSERT INTO service_categories VALUES(7,1,'Group');
      CREATE TABLE service_catalog(id int,salon_id int,active boolean,title text,yclients_id bigint,yclients_company_id bigint,category_id int DEFAULT 7);
      INSERT INTO service_catalog VALUES(61,1,true,'Local',NULL,NULL),(62,2,true,'Other',NULL,NULL),(63,1,false,'Inactive',NULL,NULL),(64,1,true,'Old',42,6)`);
    expect((await run(store.services)).services).toEqual([{id:61,title:'Local',categoryId:7,category:'Group'}]);
    for (const serviceIds of [[62],[63],[64],['61']]) await expect(type({serviceIds})).rejects.toMatchObject({status:400});
    const id = await type({preprinted:true,serviceIds:[61,61]});
    const other = await type();
    const codes = [randomUUID().slice(0,8),randomUUID().slice(0,8)];
    const body = {id,codes,requestId:randomUUID()};
    const preview = await run(store.batchPreview,{id,codes:[...codes,'!',codes[0].toUpperCase()]});
    expect(preview).toMatchObject({valid:2,total:4,issues:[{line:3},{line:4}],available:0});
    const results = await Promise.all([run(store.batch,body),run(store.batch,body)]);
    expect(results).toEqual([{inserted:2,available:2},{inserted:2,available:2}]);
    await expect(run(store.batch,{...body,codes:codes.slice(1)})).rejects.toMatchObject({status:409});
    await expect(run(store.batch,{...body,codes:[codes[0],'NEW123'],requestId:randomUUID()})).rejects.toMatchObject({status:409});
    expect(await run(store.batchPreview,{id,codes:['NEW123']})).toMatchObject({valid:1,available:2});
    await expect(run(store.sell,{...sale(other),code:codes[0]})).rejects.toMatchObject({status:409});
    await expect(run(store.sell,sale(id))).rejects.toMatchObject({status:400});
    const attempts = await Promise.allSettled([1,2].map(()=>run(store.sell,{...sale(id),code:codes[0]})));
    expect(attempts.filter(a=>a.status==='fulfilled')).toHaveLength(1);
    const item = attempts.find(a=>a.status==='fulfilled').value.item;
    expect(item.serviceIds).toEqual([61]);
    expect((await run(store.types)).types.find(t=>t.id===id).availableCount).toBe(1);
    expect((await call('POST','/passes/'+item.id+'/redeem','owner',{amount:5,requestId:randomUUID(),visit:true})).status).toBe(403);
    const visit = require('./services/certificate-visit');
    const user = {userId:3,salonId:1,role:'owner'};
    const rights = await require('./services/certificate-access').getCertificateAccess(user);
    const record = {id:202,datetime:new Date(Date.now()+60000).toISOString(),attendance:1,services:[{id:-61,cost:500,amount:1}]};
    const ctx = {recordId:202,record,certificateUses:[]};
    const {certificates:[choice]} = await visit.lookup(1,3,rights,ctx,500,{code:codes[0]});
    const selected = visit.parse({amount:500,selectionToken:choice.selectionToken});
    const plan = await visit.preview(1,3,rights,ctx,500,[selected]);
    const commit = () => withTransaction(c => visit.commit(c,1,3,202,72,plan,[{kind:'certificate',opId:randomUUID()}],user));
    await pool.query('UPDATE service_catalog SET active=false WHERE salon_id=1 AND id=61');
    await expect(commit()).rejects.toMatchObject({status:409});
    expect(await visit.active(1,202)).toEqual([]);
    await pool.query('UPDATE service_catalog SET active=true WHERE salon_id=1 AND id=61');
    await commit();
    expect(await visit.active(1,202)).toMatchObject([{restricted:true,amount:500}]);
    const foreign = await type({preprinted:true},2);
    expect(await run(store.batch,{...body,id:foreign},2)).toEqual({inserted:2,available:2});
    const sold = (await run(store.sell,sale(other))).item;
    expect(await run(store.batchPreview,{id,codes:[sold.code]})).toMatchObject({valid:0});
    await pool.query("INSERT INTO staff_permission_assignments VALUES(1,3,ARRAY['viewCertificates','manageCertificateTypes'],NULL) ON CONFLICT(salon_id,user_id) DO UPDATE SET certificate_actions=EXCLUDED.certificate_actions");
    for (const path of ['batch-preview','batch'])
      expect((await call('POST','/types/'+id+'/'+path,'admin',body)).status).toBe(403);
  });

});
