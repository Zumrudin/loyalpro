'use strict';
// Run only through pg_virtualenv -t node scripts/abonements-db-test.js
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const express = require('express');
const {Pool} = require('pg');
const {ABONEMENTS_DDL} = require('../migrations');
const store = require('../services/abonements/store');
const rules = require('../services/abonements/rules');
const {runImport} = require('../services/abonements/import');
assert(process.env.PGHOST === 'localhost' && Number(process.env.PGPORT) >= 5433 && process.env.PGUSER === 'postgres');
const schema = 'abtest_'+randomUUID().replaceAll('-','');
const pool = new Pool({ options:'-c search_path='+schema });
async function withTransaction(fn) {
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
}
require.cache[require.resolve('../db')] = {exports:{withTransaction,db:{oneOrNone:async (sql, params)=>(await pool.query(sql,params)).rows[0]}}};
require.cache[require.resolve('../config')] = {exports:{}};
const middleware = require('../middleware/auth');
let role = 'owner', salonId = 1;
middleware.auth = (req,res,next) => {
  req.user={role,salonId,userId:3};
  next();
};
const app = express();
app.use(express.json(),require('../routes/abonements'));
let server;
async function api(url,body,expected=200,method=body?'POST':'GET') {
  const res = await fetch('http://127.0.0.1:'+server.address().port+url,{
    method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  });
  const result = await res.json();
  if (expected) assert.equal(res.status,expected,method+' '+url+' '+res.status);
  return expected ? result : res.status;
}
async function run(){
  await pool.query(`CREATE SCHEMA ${schema};
    CREATE TABLE salons(id int PRIMARY KEY);
    CREATE TABLE staff_permission_assignments(salon_id int,user_id int,abonement_actions jsonb,baseline jsonb);
    CREATE TABLE staff_permission_audit(salon_id int,subject_type text,subject_id int,event text);
    CREATE TABLE appointment_goods_codes(salon_id int,kind text,normalized_code text);
    CREATE TABLE stock_sale_abonements(salon_id int,reserved_number text);
    CREATE TABLE clients(id int PRIMARY KEY,salon_id int,name text,UNIQUE(salon_id,id));
    CREATE TABLE service_categories(salon_id int,id int,title text);
    CREATE TABLE service_catalog(salon_id int,id int,title text,active boolean,category_id int);
    INSERT INTO salons VALUES(1),(2);
    INSERT INTO clients VALUES(11,1,'A'),(12,2,'B');
    INSERT INTO service_categories VALUES(1,4,'Group');
    INSERT INTO service_catalog VALUES(1,21,'Test',true,4),(2,22,'Other',true,null);`);
  await pool.query(ABONEMENTS_DDL);
  await pool.query(ABONEMENTS_DDL);
  server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  role='specialist';
  await api('/catalog',undefined,403);
  await api('/codes/suggest',{count:1},403);
  role='admin_cashier';
  await api('/passes',{},403);
  role='admin';
  assert.equal((await api('/clients?q=A')).clients.length,1);
  await api('/codes/suggest',{count:101},400);
  const {codes} = await api('/codes/suggest',{count:100,exclude:['474940']});
  assert.equal(new Set(codes).size,100);
  assert(codes.every(code=>/^[1-9]\d{5}$/.test(code) && code!=='474940'));
  const group = await api('/groups',{title:'Group',salonId:2});
  const type = {title:'Test',groupId:group.id,mode:'shared',price:100,limit:1,
    services:[{id:21,title:'Forged'}],duration:1,unit:'month',activation:'sale',freezeDays:3};
  await api('/types',{...type,services:[{id:22}]},400);
  await api('/types',{...type,mode:'split',services:[{id:21,poolId:'category:5',limit:1}]},400);
  const t = await api('/types',type);
  assert.equal((await api('/catalog')).types[0].services[0].title,'Test');
  const issue = {typeId:t.id,clientId:11,requestId:randomUUID()};
  await api('/passes',{...issue,clientId:12},404);
  const [a,b] = await Promise.all([api('/passes',issue),api('/passes',issue)]);
  assert.deepEqual(a,b);
  await api('/passes',{...issue,number:'different'},409);
  const path = '/passes/'+a.id;
  assert.match((await api(path)).pass.number,/^[1-9]\d{5}$/);
  const action = {kind:'use',quantity:1,serviceId:21,requestId:randomUUID()};
  const spend = data=>api(path+'/actions',data,0);
  assert.deepEqual((await Promise.all([spend(action),spend({...action,requestId:randomUUID()})])).sort(),[200,409]);
  assert.equal((await api(path)).pass.status,'exhausted');
  assert.equal((await api(path)).events.length,2);
  await api('/groups/'+group.id,{archived:true},200,'PATCH');
  assert.equal((await api('/catalog')).types[0].groupId,null);
  await api('/types/'+t.id,{archived:true},200,'PATCH');
  await api('/passes',{...issue,requestId:randomUUID()},404);
  salonId=2;
  await api(path,undefined,404);
  await api(path+'/actions',action,404);
  assert.equal((await api('/passes')).total,0);
  assert.equal((await api('/catalog')).types.length,0);
  salonId=1;
  const entry = {externalId:'100',number:'Y-1',sourceHash:'version1',clientId:11,
    state:rules.issue(type,'2025-01-01'),events:[{kind:'issue',externalId:'1',occurredAt:'2025-01-01T10:00:00Z'}]};
  const add = data=>withTransaction(c=>store.importPass(c,1,data));
  assert.equal(await add(entry),'created');
  const imported = (await api('/passes?q=Y-1')).passes[0];
  assert.equal(imported.status,'expired');
  await api('/passes/'+imported.id+'/actions',{kind:'cancel',reason:'test',requestId:randomUUID()});
  assert.equal(await add(entry),'skipped');
  await assert.rejects(add({...entry,sourceHash:'version2'}),{status:409});
  const after = await api('/passes/'+imported.id);
  assert.equal(after.pass.status,'cancelled');
  assert.equal(after.events.length,3);
  assert.equal((await api('/passes')).total,2);
  await pool.query(`ALTER TABLE salons ADD COLUMN yclients_company_id bigint DEFAULT 7;
    ALTER TABLE clients ADD COLUMN yclients_client_id bigint DEFAULT 88;
    ALTER TABLE service_catalog ADD COLUMN yclients_company_id bigint DEFAULT 7,
      ADD COLUMN yclients_id bigint DEFAULT 99;`);
  const bundle = {version:1,company_id:7,as_of:'2025-02-01',expected_passes:1,expected_operations:1,
    passes:[{company_id:7,client_id:88,history_count:1,freeze_used:0,frozen_on:null,
      terms:{limit:5,duration:1,unit:'year',activation:'sale',autoDays:null,freezeDays:0},
      snapshot:{id:200,number:'004242',type:{title:'Test',cost:10},status:{slug:'activated'},
        created_date:'2025-01-01',activated_date:'2025-01-01',expiration_date:'2025-12-31',
        is_frozen:false,is_united_balance:true,is_united_balance_unlimited:false,
        united_balance_services_count:3,balance_container:{links:[{service:{id:99,title:'Test'}}]}}}],
    operations:[{id:30,company_id:7,abonement_id:200,kind:'use',quantity:2,service_id:99,occurred_at:'2025-01-22T13:00:00Z'}]};
  const load = apply=>runImport(1,bundle,{apply,transaction:withTransaction});
  await pool.query("INSERT INTO stock_sale_abonements VALUES(1,'004242')");
  await assert.rejects(load(false),{code:'number_conflict'});
  await pool.query("UPDATE stock_sale_abonements SET reserved_number=NULL WHERE salon_id=1 AND reserved_number='004242'");
  await pool.query("INSERT INTO appointment_goods_codes VALUES(2,'abonement','004242')");
  assert.equal((await load(false)).pending,1);
  assert.equal((await api('/passes')).total,2);
  assert.equal((await load(true)).created,1);
  assert.equal((await load(true)).skipped,1);
  const loaded = (await api('/passes?q=004242')).passes[0];
  assert.equal(loaded.number,'004242');
  assert.equal(loaded.remaining.shared,3);
  assert.equal(loaded.clientId,11);
  assert.equal((await api('/passes/'+loaded.id)).events[1].serviceId,21);
  await pool.query("INSERT INTO service_catalog VALUES(1,23,'New',true,4)");
  const base = {...type,groupId:null,limit:4,activation:'first'};
  const shared = await api('/types',base);
  const create = () => api('/passes',{...issue,typeId:shared.id,requestId:randomUUID()});
  const active = await create(), waiting = await create(), frozen = await create();
  const use = pass => api('/passes/'+pass.id+'/actions',{...action,requestId:randomUUID()});
  await use(active);
  await use(frozen);
  await api('/passes/'+frozen.id+'/actions',{kind:'freeze',requestId:randomUUID()});
  const read = pass => api('/passes/'+pass.id);
  const cancelled = await create(), exhausted = await create();
  await api('/passes/'+cancelled.id+'/actions',{kind:'cancel',reason:'Test',requestId:randomUUID()});
  await api('/passes/'+exhausted.id+'/actions',{...action,quantity:4,requestId:randomUUID()});
  const expired = await withTransaction(c=>store.insertIssuedPass(c,1,{
    typeId:shared.id,clientId:11,type:{...base,activation:'sale'},issuedOn:'2020-01-01'
  }));
  const before = await read(active);
  const change = {...base,price:200,limit:9,services:[{id:21},{id:23}]};
  const patch = (body,status=200) => api('/types/'+shared.id,body,status,'PATCH');
  await patch(change);
  assert.deepEqual(await read(active),before);
  const apply = {...change,applyToExisting:true,salonId:2};
  await patch({...apply,mode:'split'},400);
  role='specialist';
  await patch(apply,403);
  role='admin';
  salonId=2;
  await patch({...apply,services:[{id:22}]},404);
  salonId=1;
  const results = await Promise.all([patch(apply),patch(apply)]);
  assert.deepEqual(results.map(r=>r.updatedPasses).sort(),[0,2]);
  const expanded = await read(active);
  assert.deepEqual(expanded.pass.type.services.map(s=>s.id),[21,23]);
  expanded.pass.type.services.pop();
  assert.deepEqual(expanded.pass,before.pass);
  assert.equal(expanded.events.length,before.events.length+1);
  assert.equal(expanded.events[0].kind,'services_added');
  assert.equal(expanded.events[0].actorId,3);
  for (const skipped of [frozen,cancelled,exhausted,expired])
    assert.equal((await read(skipped)).pass.type.services.length,1);
  assert.equal((await read(waiting)).pass.status,'issued');
  await api('/passes/'+waiting.id+'/actions',{...action,serviceId:23,requestId:randomUUID()});
  assert.equal((await read(waiting)).pass.remaining.shared,3);
  console.log('PASS service expansion, balances, history, isolation and concurrent retries');
  console.log('PASS migration, API, roles, isolation, retries, concurrent debit and import');
}
run().catch(e=>{console.error(e.message,e.stack.split('\n')[1]);process.exitCode=1;})
  .finally(async()=>{server?.close();await pool.end();});
