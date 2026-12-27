'use strict';
// pg_virtualenv -t node scripts/abonement-visit-db-test.js
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {Pool} = require('pg');
const {ABONEMENTS_DDL,ABONEMENT_VISIT_DDL} = require('../migrations');
assert(process.env.PGHOST==='localhost' && Number(process.env.PGPORT)>=5433 && process.env.PGUSER==='postgres');
const schema='pass_visit_'+randomUUID().replaceAll('-','');
const pool=new Pool({options:'-c search_path='+schema});
const sql=(...args)=>pool.query(...args);
const db={any:async(...a)=>(await sql(...a)).rows,oneOrNone:async(...a)=>(await sql(...a)).rows[0]};
async function withTransaction(fn) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    const result=await fn(c);
    await c.query('COMMIT');
    return result;
  } catch(e) {await c.query('ROLLBACK');throw e;}
  finally {c.release();}
}
function stub(path,exports) {require.cache[require.resolve(path)]={exports};}
stub('../db',{db,withTransaction});
stub('../config',{JWT_SECRET:randomUUID(),JOURNAL_ACCOUNT_PAYMENTS_ENABLED:true});
stub('../services/journal/sources',{forSalon:async()=>({kind:'local'})});
stub('../services/journal/reference-cache',{getReference:async()=>[{id:1,title:'Касса',type_slug:'cash'}],getBonusPercent:async()=>null});
stub('../services/finance-payment-defaults',{getVisit:async()=>({}),visitRules:rows=>rows});
stub('../services/paper-folders',{safely:async()=>{}});
stub('../services/journal/index',{});
stub('../services/bonus-ledger',{isPrimary:()=>false});
stub('../services/finance-ops',{recordJournalPackage:async()=>{throw Error('synthetic payment failure');}});
const sessions=require('../services/journal/sessions');
const visit=require('../services/abonements/visit');
const payments=require('../services/journal/payments-local');
const rules=require('../services/abonements/rules');
const {todayMsk}=require('../utils/period');
async function run(){
  await sql(`CREATE SCHEMA ${schema};
    CREATE TABLE salons(id int PRIMARY KEY,yclients_company_id bigint);
    CREATE TABLE users(salon_id int,id int,name text);
    CREATE TABLE clients(id int,salon_id int,yclients_client_id bigint,phone text,bonus_balance numeric,
      yclients_card_balance numeric,yclients_card_id bigint,UNIQUE(salon_id,id));
    CREATE TABLE service_catalog(id int,salon_id int,yclients_id bigint,yclients_company_id bigint,active boolean);
    CREATE TABLE records(salon_id int,yclients_record_id bigint,raw_payload jsonb);
    CREATE TABLE journal_outbox(id bigserial PRIMARY KEY,salon_id int,session_id uuid,user_id int,
      request_hash text,status text,steps jsonb,overlay jsonb,create_outbox_id bigint,yclients_record_id bigint,
      released_at timestamptz,UNIQUE(salon_id,session_id));
    CREATE TABLE journal_financial_transactions(salon_id int,yclients_record_id bigint);
    CREATE TABLE finance_operations(id bigint,salon_id int,client_id int,method text,status text,kind text,amount numeric,
      yclients_record_id bigint,outbox_id bigint,step_op_id uuid,occurred_at timestamptz);
    INSERT INTO salons VALUES(1,51),(2,52);
    INSERT INTO users VALUES(1,9,'Test');
    INSERT INTO clients(id,salon_id,yclients_client_id) VALUES(1,1,71),(2,1,72),(1,2,71);
    INSERT INTO service_catalog VALUES(7,1,99,51,true),(7,2,99,52,true);`);
  for (let i=0;i<2;i++) await sql(ABONEMENTS_DDL+ABONEMENT_VISIT_DDL);
  const state=rules.issue({title:'Курс',price:100,mode:'shared',limit:1,services:[{id:7,title:'А'}],
    duration:1,unit:'month',activation:'first'},todayMsk());
  const record={id:42,client:{id:71},staff_id:30,datetime:todayMsk()+'T13:00:00+03:00',attendance:1,
    services:[{id:99,title:'А',amount:1,cost:75,first_cost:100},{id:98,title:'Б',cost:50}]};
  await sql("INSERT INTO abonement_passes(salon_id,client_id,number,state) VALUES(1,1,'A',$1),(2,1,'A',$1)",[state]);
  await sql('INSERT INTO records VALUES (1,42,$1),(1,43,$2)',[record,{...record,id:43,client:{id:72}}]);
  const initial=await payments.localPaymentOptions(1,42,true);
  assert.equal(initial.abonements.length,1);
  assert.equal((await payments.localPaymentOptions(1,43,true)).abonements.length,0);
  const draft=sessions.parseSession({sessionId:randomUUID(),recordId:42,abonements:initial.abonements});
  const save=body=>sessions.enqueue(1,9,body,{editDiscount:true});
  await assert.rejects(save({...draft,payments:[{method:'account',methodId:1,amount:50}]}),/synthetic payment failure/);
  assert.equal((await db.any('SELECT id FROM abonement_events WHERE salon_id=1')).length,0);
  const saved=await save(draft);
  assert.equal((await save(draft)).outboxId,saved.outboxId);
  await assert.rejects(save({...draft,sessionId:randomUUID()}),{status:409});
  await assert.rejects(save(sessions.parseSession({recordId:42,status:'cancel',sessionId:randomUUID()})),{status:409});
  const after=await payments.localPaymentOptions(1,42,true);
  assert.equal(after.due,50);
  assert.equal(after.items[0].discountPercent,100);
  assert.equal(after.items[0].abonementTitle,'Курс');
  assert.equal(after.abonements.length,0);
  const uses=await db.any('SELECT amount,quantity FROM abonement_visit_uses WHERE salon_id=1');
  assert.deepEqual(uses,[{amount:'75.00',quantity:1}]);
  assert.deepEqual((await db.oneOrNone('SELECT state FROM abonement_passes WHERE salon_id=2')).state,state);
  await sql("INSERT INTO abonement_passes(salon_id,client_id,number,state) VALUES(1,1,'B',$1)",[state]);
  const ctx={record,recordId:44};
  const preview=await visit.preview(1,ctx,[],125);
  const plan=await visit.preview(1,ctx,preview.available,125);
  const results=await Promise.allSettled([44,45].map(id=>withTransaction(c=>visit.commit(c,1,9,id,100+id,plan))));
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(results.find(x=>x.status==='rejected').reason.status,409);
  assert.equal((await db.any('SELECT id FROM abonement_events WHERE salon_id=1')).length,2);
  console.log('PASS: real SQL, tenant and client isolation, rollback, replay, discount, cancellation guard, last visit race');
}
run().catch(e=>{console.error(e.code,e.message,e.stack.split('\n').slice(1,4));process.exitCode=1;}).finally(()=>pool.end());
