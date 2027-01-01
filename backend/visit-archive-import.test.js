const {buildEntry, allocate} = require('./services/visit-archive');
const record = {id: 4,visit_id:6,staff_id:8,client:{id:5},datetime:'2024-01-03T11:00:00+0300',attendance:1,paid_full:1,
  services:[{title:'A',cost:50,amount:1}],goods_transactions:[],seance_length:1800};
const sale = {id:12,state:{items:[{id:15,record_id:4,title:'A'}],payment_transactions:[1,2].map(id=>({id,amount:20,sale_item_id:15,attendance_document_id:12})),
  loyalty_transactions:[{id:1,type_id:3,sale_item_id:15,amount:10,status_id:1}]}};
test('shared sale attributed once while distinct equal tenders and loyalty are kept',()=>{
  const a=buildEntry(record,[sale]), b=buildEntry({...record,id:7},[{...sale,id:13}]);
  allocate([b,a]);
  expect(a.payments.map(p=>p.amount)).toEqual([20,20,10]);
  expect(b.payments).toHaveLength(0);
  expect(a.duration).toBe(30);
  expect(a.at).toBe('2024-01-03T08:00:00.000Z');
  expect(a.payments[2].title).toMatch(/бонус/i);
  expect(JSON.stringify(a)).not.toMatch(/_rank|client|account_id/);
});
test('reject conflicting amounts for a shared operation',()=>{
 const a=buildEntry(record,[sale]),b=buildEntry({...record,id:9},[sale]);
 b.payments[0].amount++;
 expect(()=>allocate([a,b])).toThrow();
});
test('partial record is explicit and has no invented payment',()=>{
 const a=buildEntry({...record,paid_full:undefined},[],true);
 expect(a.partial).toBe(true);expect(a.payments).toEqual([]);expect(a.paidFull).toBeNull();
});

const socket=process.env.VISIT_HISTORY_TEST_SOCKET;
(socket ? test : test.skip)('isolated DB: repeat DDL, stage, selective publication and conflict rollback',async()=>{
  if (!socket.startsWith('/tmp/')) throw Error('test socket only');
  const db=new (require('pg').Client)({host:socket,port:55317,user:'postgres',database:'postgres'});
  const {store}=require('./scripts/import-visit-archive');
  const {VISIT_ARCHIVE_DDL}=require('./migrations');
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA test_history; SET search_path=test_history;
      CREATE TABLE salons(id integer primary key,yclients_company_id varchar,is_active boolean);
      CREATE TABLE clients(id int,salon_id int,yclients_client_id bigint);
      CREATE TABLE records(salon_id int,client_id int,yclients_record_id bigint,yclients_client_id bigint);
      INSERT INTO salons VALUES(1,'8',true),(2,'9',true);
      INSERT INTO clients VALUES(10,1,5),(11,2,6),(12,1,7);
      INSERT INTO records VALUES(1,10,3,5);`);
    await db.query(VISIT_ARCHIVE_DDL);
    await db.query(VISIT_ARCHIVE_DDL);
    const salon={id:1,yclients_company_id:'8'};
    const rows=[5,6,7].map((client,i)=>({client,entry:buildEntry({...record,id:i+1})}));
    for(const mode of ['--stage','--stage','--publish','--publish']) await store(db,salon,rows,mode);
    expect((await db.query('SELECT published FROM visit_archive ORDER BY yclients_record_id')).rows.map(r=>r.published)).toEqual([true,false,false]);
    rows[0].entry.total=999;
    await expect(store(db,salon,rows,'--stage')).rejects.toThrow('archive_conflict');
    expect((await db.query("SELECT entry->>'total' AS n FROM visit_archive WHERE published")).rows).toEqual([{n:'50'}]);
  } finally {await db.end();}
});
