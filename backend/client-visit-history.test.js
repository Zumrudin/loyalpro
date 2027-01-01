'use strict';

jest.mock('./middleware/auth', () => ({ ...jest.requireActual('./middleware/auth'), auth: (_req,_res,next) => next() }));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/loyalty', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('./services/finance-ops', () => ({}));
const { db } = require('./db');
const router = require('./routes/clients');
const { load, ROWS, PAYMENTS } = require('./services/client-visit-history');
const user = { salonId:1, userId:3, role:'owner' };
const client = { id:10, yclients_client_id:21 };
const entry = { recordId:9, staffId:8, at:'2021-11-03T08:00:00Z', source:'YCLIENTS',
  payments:[{title:'cash',amount:13}], services:[{title:'A',cost:13}], total:13 };
function request(role,query = {}) {
  const req = { user:{...user,role}, method:'GET', url:'/10/visit-history',query };
  return new Promise((resolve,reject) => {
    const res = { statusCode:200, set:jest.fn(), status(n){ this.statusCode=n; return this; },
      json(body){ resolve({status:this.statusCode,body}); } };
    router(req,res,err => reject(err || Error('missing route')));
  });
}
beforeEach(() => {
  jest.resetAllMocks();
  db.oneOrNone.mockImplementation(async sql => sql.includes('FROM clients') ? client : null);
  db.any.mockResolvedValue([]);
});
test.each(['specialist','admin_cashier','client'])('denies %s before data lookup', async role => {
  expect((await request(role)).status).toBe(403);
  expect(db.oneOrNone).not.toHaveBeenCalled();
});
test('foreign client and invalid page do not read archive', async () => {
  db.oneOrNone.mockResolvedValue(null);
  expect((await request('owner',{salonId:9})).status).toBe(404);
  expect(db.oneOrNone.mock.calls[0][1]).toEqual([1,10]);
  expect((await request('owner',{page:['1']})).status).toBe(400);
  expect(db.any).not.toHaveBeenCalled();
});
test('page boundaries are stable past 300 visits and no untrusted salon is used', async () => {
  db.any.mockImplementation(async sql => sql===ROWS ? Array.from({length:321},(_,i) =>
    ({id:i+1,entry:{...entry,recordId:i+1}})) : []);
  const {status,body} = await request('owner',{page:'17',salonId:2});
  expect(status).toBe(200);
  expect(body).toMatchObject({page:17,hasMore:false,total:321,entries:[{recordId:1}]});
  expect(db.any).toHaveBeenCalledWith(ROWS,[1,10,21]);
  expect(db.any).toHaveBeenCalledWith(PAYMENTS,[1,[1],10]);
});
test('archive preserves tenders once and includes confirmed new local payments', async () => {
  db.any.mockResolvedValueOnce([{id:9,entry:{...entry,payments:[...entry.payments]}}]).mockResolvedValueOnce([
    { record_id:9, method:'cash', amount:13 },{ record_id:9, method:'card', amount:13, local:true },
  ]);
  const result = await load(user,10);
  expect(result.entries[0].payments.map(p=>p.amount)).toEqual([13,13]);
});
test('restricted admin cannot read archived money or staff outside scope', async () => {
  const policy = { ...require('./services/journal-access').defaults('admin'), historyDays:0 };
  db.oneOrNone.mockImplementation(async sql => {
    if (sql.includes('FROM clients')) return client;
    if (sql.includes('journal_policy')) return {journal_policy:policy};
    if (sql.includes('finance_user_permissions')) return {policy:{accounts:[4]}};
    return null;
  });
  db.any.mockResolvedValue([{id:9,entry},{id:10,entry:{...entry,recordId:10,at:new Date().toISOString()}}]);
  const {body} = await request('admin');
  expect(body.total).toBe(1);
  expect(body.entries[0]).toMatchObject({financeHidden:true,payments:[],recordId:10});
  expect(body.entries[0].total).toBeUndefined();
  expect(body.entries[0].services[0].cost).toBeUndefined();
  expect(db.any).toHaveBeenCalledTimes(1);
});
test('unexpected exceptions stay private', async () => {
  db.any.mockRejectedValue(Error('synthetic internal details'));
  const r = await request('owner');
  expect(r.status).toBe(503);
  expect(JSON.stringify(r)).not.toContain('synthetic');
});

const socket = process.env.VISIT_HISTORY_TEST_SOCKET;
(socket ? test : test.skip)('PostgreSQL separates tenants, reassigned owners, shared journal IDs and unpublished rows', async () => {
  if (!socket.startsWith('/tmp/')) throw Error('test socket only');
  const pg = new (require('pg').Client)({ host:socket, port:55317, user:'postgres', database:'postgres' });
  await pg.connect();
  try {
    await pg.query(`CREATE TEMP TABLE salons(id int,yclients_company_id varchar);
      CREATE TEMP TABLE visit_archive(salon_id int,company_id bigint,yclients_record_id bigint,yclients_client_id bigint,entry jsonb,published boolean);
      CREATE TEMP TABLE records(salon_id int,client_id int,yclients_record_id bigint,yclients_client_id bigint,raw_payload jsonb,visit_datetime timestamp,status text);
      CREATE TEMP TABLE journal_outbox(salon_id int,id bigint,create_outbox_id bigint,yclients_record_id bigint,status text,overlay jsonb,steps jsonb);
      CREATE TEMP TABLE finance_operations(salon_id int,client_id int,id bigint,occurred_at timestamptz,method text,amount numeric,kind text,status text,yclients_record_id bigint,outbox_id bigint);
      CREATE TEMP TABLE abonement_visit_uses(salon_id int,record_id bigint,event_id bigint,visit_at timestamptz,amount numeric,pass_id int);
      CREATE TEMP TABLE abonement_passes(salon_id int,id int,client_id int);
      CREATE TEMP TABLE gift_certificate_visit_uses(salon_id int,record_id bigint,event_id bigint,certificate_id int,undo_event_id bigint,client_id int);
      CREATE TEMP TABLE gift_certificate_events(salon_id int,id bigint,certificate_id int,amount int,created_at timestamptz);
      INSERT INTO salons VALUES(1,'7'),(2,'7');
      INSERT INTO visit_archive VALUES(1,7,9,21,'{"recordId":9}',true),(1,7,10,21,'{}',true),
        (1,7,11,21,'{}',false),(2,7,12,21,'{}',true),(1,8,13,21,'{}',true);
      INSERT INTO records VALUES (1,10,9,21,'{}',NOW(),'arrived'),(1,10,10,21,'{}',NOW(),'arrived');
      INSERT INTO journal_outbox VALUES(1,51,NULL,10,'queued','{"kind":"patch","patch":{"client":{"localId":11}}}','[]'),
        (1,52,NULL,NULL,'queued','{"kind":"create","client":{"localId":10}}','[]'),
        (2,53,NULL,9,'queued','{"kind":"patch","patch":{"client":{"localId":11}}}','[]');
      INSERT INTO finance_operations VALUES(1,10,1,NOW(),'cash',13,'visit_payment','confirmed',NULL,52),
        (2,10,2,NOW(),'cash',14,'visit_payment','confirmed',9,NULL)`);
    const main = (await pg.query(ROWS,[1,10,21])).rows;
    expect(main.map(r=>Number(r.id)).sort((a,b)=>a-b)).toEqual([-52,9]);
    const reassigned = (await pg.query(ROWS,[1,11,22])).rows;
    expect(reassigned).toMatchObject([{id:'10',entry:null}]);
    expect((await pg.query(PAYMENTS,[1,[-52,9],10])).rows).toMatchObject([{record_id:'-52',amount:'13'}]);
  } finally { await pg.end(); }
});

test('new local visits and archive edits use the same timeline without losing original details', async () => {
  const local = { id:4,status:'queued',overlay:{ kind:'create',localVisit:true,date:'2027-01-03',time:'10:00',
    duration:45,staffId:8,client:{localId:10},services:[{title:'B',cost:19}] } };
  const patch = { id:5,status:'queued',yclients_record_id:9,
    overlay:{kind:'patch',patch:{datetime:'2027-01-03T11:00:00+03:00',attendance:1}} };
  db.any.mockResolvedValueOnce([{id:-4,edits:[local]}, {id:9,entry,raw_payload:{id:9},edits:[patch]}]);
  const {entries} = await load(user,10);
  expect(entries).toMatchObject([
    { recordId:9,at:'2027-01-03T08:00:00.000Z',status:'Пришёл',services:entry.services,payments:entry.payments },
    { recordId:-4,source:'LoyalPro',at:'2027-01-03T07:00:00.000Z',total:19,duration:45 },
  ]);
  expect(JSON.stringify(entries)).not.toContain('localId');
});

test('journal links the history button only on an exact YCLIENTS ID match', async () => {
  const vh = require('./services/journal/visit-history');
  db.oneOrNone.mockImplementation(async sql => sql.includes('FROM salons') ? {id:1} : client);
  expect((await vh.load(1,{ycClientId:21})).clientId).toBe(10);
  expect((await vh.load(1,{ycClientId:22})).clientId).toBeUndefined();
});
test('archive detail selects a single older record within the client scope', async () => {
  db.any.mockImplementation(async sql => sql === ROWS ? Array.from({length:25}, (_,i) =>
    ({id:i+1, entry:{...entry, recordId:i+1}})) : []);
  const {body} = await request('owner',{recordId:'2'});
  expect(body.entries.map(e => e.recordId)).toEqual([2]);
  expect((await request('owner',{recordId:'26'})).body.entries).toEqual([]);
  expect((await request('owner',{recordId:['2']})).status).toBe(400);
});
