'use strict';
// Temporary tables on a private Unix socket only. No live messaging or integrations.
jest.mock('./config', () => ({ JWT_SECRET: require('crypto').randomUUID() }));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() }, withTransaction: jest.fn() }));
jest.mock('./services/agent/followup-queue', () => ({ closeByPhone: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: async fn => fn(), reconcileOutbox: jest.fn() }));
jest.mock('./services/notifications/local-events', () => ({
  enqueue: async (salonId, row, _, q) => q('INSERT INTO events VALUES ($1,$2)', [salonId, row.id]),
}));
jest.mock('./services/journal/payments-local', () => ({
  createContext: async () => ({ record: {}, accounts: [] }),
  localOptions: () => ({ paid: [] }),
  loadContext: jest.fn(),
}));
jest.mock('./services/journal/yclients', () => new Proxy({}, {get: () => () => { throw Error('unexpected network'); }}));
jest.mock('./services/service-catalog', () => {
  const local = { id: 8, title: 'Test', active: true, duration: 30, staff: [{id: 1}], price_min: 5 };
  return { ...jest.requireActual('./services/service-catalog'),
    list: async () => ({services:[local]}), resolve: async () => [local] };
});
const { Client } = require('pg');
const { randomUUID } = require('crypto');
const { db, withTransaction } = require('./db');
const sessions = require('./services/journal/sessions');
const sources = require('./services/journal/sources');
const shifts = require('./services/journal/staff-schedule');
const directories = require('./services/journal/directories');
const socket = process.env.FINANCE_TEST_SOCKET;
const date = '2098-04-04', salon = 43;
const guard = async () => {};
const create = time => sessions.parseSession({ sessionId: randomUUID(), create: {
  date, time, staffId: 1, serviceSource: 'internal', serviceIds: [8],
  clientName: 'Test', clientPhone: '1'.repeat(11),
} });
(socket ? describe : describe.skip)('journal transaction shared with Mila', () => {
  let pg, q;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw Error('private socket required');
    pg = new Client({ host: socket, port: 55437, user: 'postgres', database: 'postgres' });
    await pg.connect();
    q = pg.query.bind(pg);
    await q(`CREATE TEMP TABLE salons(id int, yclients_company_id bigint);
      CREATE TEMP TABLE paper_folders(salon_id int,client_id int,outbox_id bigint);
      CREATE TEMP TABLE notification_settings(salon_id int,event_source text,source_version int,mode text);
      CREATE TEMP TABLE care_programs(salon_id int,is_enabled boolean);
      CREATE TEMP TABLE reminder_rules(salon_id int,is_enabled boolean);
      CREATE TEMP TABLE care_enrollments(salon_id int,status text,yclients_record_id bigint);
      CREATE TEMP TABLE reminder_queue(salon_id int,status text,anchor_record_id bigint);
      CREATE TEMP TABLE notification_local_events(salon_id int,outbox_id bigint,source_version int,snapshot jsonb,record_id bigint);
      CREATE TEMP TABLE service_staff_assignments(salon_id int);
      CREATE TEMP TABLE users(salon_id int,id int,name text);
      INSERT INTO salons(id) VALUES(43),(44);
      CREATE TEMP TABLE service_catalog(id int,salon_id int,active boolean,yclients_id bigint,yclients_company_id bigint);
      INSERT INTO service_catalog(id,salon_id,active) VALUES(8,43,true);
      CREATE TEMP TABLE journal_outbox(id serial, salon_id int, session_id uuid, request_hash text,
        yclients_record_id bigint, create_outbox_id int, user_id int, status text, steps jsonb, overlay jsonb,
        released_at timestamptz, updated_at timestamptz default now(), schedule_key text, UNIQUE(salon_id,session_id));
      CREATE TEMP TABLE events(salon_id int, outbox_id int);
      CREATE TEMP TABLE clients(id serial, salon_id int, name text, phone text, email text, yclients_client_id bigint, local_profile jsonb);
      CREATE TEMP TABLE records(salon_id int, yclients_record_id bigint, yclients_client_id bigint, raw_payload jsonb, status text, visit_date date);
      CREATE TEMP TABLE journal_staff_schedule(salon_id int,staff_id int,date date,is_working boolean,slots jsonb);
      CREATE TEMP TABLE journal_reference_cache(salon_id int,kind text,payload jsonb,fetched_at timestamptz, PRIMARY KEY(salon_id,kind));
      CREATE TEMP TABLE staff_members(salon_id int, yclients_staff_id int, name text, specialization text, is_active boolean, UNIQUE(salon_id,yclients_staff_id));`);
    db.any.mockImplementation(async (...args) => (await q(...args)).rows);
    db.oneOrNone.mockImplementation(async (...args) => (await db.any(...args))[0]);
    withTransaction.mockImplementation(async fn => {
      await q('BEGIN');
      try { const result = await fn(pg); await q('COMMIT'); return result; }
      catch (error) { await q('ROLLBACK'); throw error; }
    });
    await directories.save(salon, 'staff', { name: 'Test', active: true });
    await shifts.enqueue(salon, 1, shifts.parse({ sessionId: randomUUID(), action: 'add',
      staffId: 1, date, start: '09:00', end: '14:00' }));
    await q("UPDATE journal_outbox SET updated_at=now()-interval '10 days' WHERE salon_id=$1", [salon]);
  });
  afterAll(async () => { if (pg) await pg.end(); });
  const read = () => sources.local({ id: salon }).records(date, date);
  test('local inventory never resolves folder links across tenants or changes state', async () => {
    const { inventory } = require('./scripts/service-catalog-inventory');
    await q('INSERT INTO paper_folders SELECT 44,NULL,id FROM journal_outbox WHERE salon_id=$1',[salon]);
    const local = await inventory(q,salon);
    expect(local).toMatchObject({staff:'1',services:'1',schedule_changes:'1',folders:'0'});
    expect(await inventory(q,44)).toMatchObject({staff:'0',folders:'1',broken_folder_links:'1'});
    expect(await inventory(q,salon)).toEqual(local);
  });
  test('post-visit events respect salon isolation and prefer an active notification version', async () => {
    const local = jest.requireActual('./services/notifications/local-events');
    const beforeRecord = {id:200, staff_id:1, datetime: date+'T10:00:00+03:00', attendance:0, notify_client:true};
    const args = {recordId:200, beforeRecord, overlay:{kind:'patch',patch:{attendance:1}}};
    await q('INSERT INTO care_programs VALUES ($1,true)', [salon]);
    await local.enqueue(44,{id:5},args,q);
    await local.enqueue(salon,{id:6},args,q);
    await q("INSERT INTO notification_settings VALUES ($1,'loyalpro',3,'shadow')",[salon]);
    await local.enqueue(salon,{id:7},args,q);
    const rows = (await q('SELECT * FROM notification_local_events WHERE salon_id=$1 ORDER BY outbox_id',[salon])).rows;
    expect(rows.map(r => r.source_version)).toEqual([0,3]);
    expect(rows[0].snapshot).toMatchObject({postVisit:true, data:{attendance:1}});
    expect((await q('SELECT 1 FROM notification_local_events WHERE salon_id=$1',[44])).rows).toHaveLength(0);
  });
  test('permanent shift and locally created directory isolated by salon', async () => {
    expect((await sources.local({id:salon}).schedule(1,date))[0].is_working).toBe(1);
    expect(await sources.local({id:44}).schedule(1,date)).toEqual([]);
    expect((await directories.list(44)).staff).toEqual([]);
    const group = await directories.save(salon, 'resources', {title:'Group',instanceTitle:'Test'});
    expect(group.instances).toHaveLength(1);
    await directories.save(salon, 'services', {catalogId:8,resources:[group.id]});
    await directories.save(salon, 'accounts', {title:'Test',type_slug:'cashless'});
    expect(await sources.local({id:salon}).services()).toMatchObject([{id:-8,resources:[group.id]}]);
    await expect(directories.save(44, 'services', {catalogId:8,resources:[]})).rejects.toMatchObject({status:404});
    expect((await directories.list(44)).accounts).toEqual([]);
  });
  test('second conflicting part rolls back the visit, profile and local event', async () => {
    await expect(sessions.enqueueAgent(salon, [create('09:00'),create('09:15')], guard))
      .rejects.toMatchObject({code:'slot_taken'});
    expect(await read()).toHaveLength(0);
    for (const table of ['clients','events']) expect((await q('SELECT 1 FROM '+table+' WHERE salon_id=$1',[salon])).rows).toHaveLength(0);
  });
  test('guard failure rolls back the entire chain', async () => {
    const reject = async (_, __, s) => { if (s.create.time === '10:00') throw Error('stale'); };
    await expect(sessions.enqueueAgent(salon, [create('09:00'),create('10:00')], reject)).rejects.toThrow('stale');
    expect(await read()).toHaveLength(0);
  });
  test('a removed shift blocks a previously offered start', async () => {
    await shifts.enqueue(salon, 1, shifts.parse({ sessionId:randomUUID(), staffId:1, date, action:'break', start:'12:00', end:'13:00' }));
    await expect(sessions.enqueueAgent(salon, [create('12:00')], guard)).rejects.toMatchObject({code:'slot_taken'});
  });
  test('chain is visible immediately, replay is safe and conflicting staff save fails', async () => {
    const items = [create('09:00'),create('09:30')];
    const saved = await sessions.enqueueAgent(salon, items, guard);
    const visits = await read();
    expect(visits.map(v => v.id)).toEqual(saved.map(v => v.recordId));
    expect(new Set(visits.map(v => v.client.localId)).size).toBe(1);
    expect(await sources.local({id:44}).records(date,date)).toEqual([]);
    for (const item of items) item.create.selectedClientId = visits[0].client.localId;
    expect((await sessions.enqueueAgent(salon, items, guard)).every(r => r.replayed)).toBe(true);
    expect(require('./services/agent/followup-queue').closeByPhone).toHaveBeenCalledTimes(1);
    expect((await q('SELECT 1 FROM events WHERE salon_id=$1',[salon])).rows).toHaveLength(2);
    await expect(sessions.enqueue(salon, 2, {...items[0],sessionId:randomUUID()})).rejects.toMatchObject({code:'slot_taken'});
    await expect(sessions.enqueueAgent(salon, [{...items[0],payments:[{}]}], guard)).rejects.toMatchObject({status:403});
    await expect(sessions.enqueueAgent(salon, [items[0],create('12:00')], guard)).rejects.toMatchObject({code:'session_used'});
    const recordId = saved[0].recordId;
    require('./services/journal/payments-local').loadContext.mockImplementation(async (id, key) => {
      const record = (await sources.local({id}).records(date,date)).find(r=>r.id===key);
      return { record, accounts:[], queued:[] };
    });
    const change = data => sessions.enqueueAgent(salon,[sessions.parseSession({sessionId:randomUUID(),recordId,...data})],async (_,before)=>{
      expect(before.client.localId).toBe(visits[0].client.localId);
    });
    await change({ move:{ date,staffId:1,time:'10:00' } });
    expect((await read())[0].datetime).toContain('T10:00');
    await change({status:'confirm'});
    expect((await read())[0].attendance).toBe(2);
    await change({status:'cancel'});
    expect((await read())[0].attendance).toBe(-1);
    const available = await require('./services/journal').availability({id:salon},create('09:00').create,null);
    expect(available.slots).toEqual(expect.arrayContaining(['09:00','10:00']));
    expect(available.slots).not.toContain('09:30');
  });
});

(socket ? test : test.skip)('repeat migration and reconnect preserve local changes and the former notification choice', async () => {
  if (!/^\/tmp\/[\w./-]+$/.test(socket) || socket.includes('..')) throw Error('private socket required');
  const schema = 'journal_restart_' + randomUUID().replace(/-/g,'');
  const { JOURNAL_LOCAL_DDL, NOTIFICATION_SOURCE_DDL } = require('./migrations');
  const connect = async () => {
    const client = new Client({ host: socket, port: 55437, user: 'postgres', database: 'postgres',
      options: '-c search_path=' + schema });
    await client.connect();
    return client;
  };
  const initial = await connect();
  try {
    await initial.query(`CREATE SCHEMA ${schema};
      CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE users(id int PRIMARY KEY);
      CREATE TABLE notification_record_state(salon_id int);
      CREATE TABLE notification_settings(salon_id int,event_source text DEFAULT 'yclients');
      CREATE TABLE notification_jobs(salon_id int);
      INSERT INTO salons VALUES (43),(44);
      INSERT INTO notification_settings(salon_id) VALUES(43);`);
    await initial.query(JOURNAL_LOCAL_DDL);
    await initial.query(`INSERT INTO journal_outbox(salon_id, session_id, request_hash, status, steps, overlay, schedule_key)
      VALUES ($1,$2,'test','done','[]',$3,'1:2098-04-04'),($1,$4,'edit','queued','[]','{"kind":"patch"}',NULL)`,
    [salon,randomUUID(),{kind:'schedule',staffId:1,date,slots:[{from:'09:00',to:'14:00'}]},randomUUID()]);
    await initial.query(JOURNAL_LOCAL_DDL + NOTIFICATION_SOURCE_DDL);
    await initial.query("UPDATE journal_outbox SET updated_at=now()-interval '10 days' WHERE salon_id=$1",[salon]);
  } finally { await initial.end(); }
  const restart = await connect();
  try {
    await restart.query(JOURNAL_LOCAL_DDL + NOTIFICATION_SOURCE_DDL);
    await restart.query('INSERT INTO notification_settings(salon_id) VALUES($1)',[44]);
    const changes = (await restart.query('SELECT * FROM journal_outbox WHERE salon_id=$1 ORDER BY id',[salon])).rows;
    expect(changes).toMatchObject([{status:'done',overlay:{localSchedule:true}},{status:'queued',released_at:null}]);
    expect(require('./services/journal/schedule-overlay').applyMany([],changes)[0].slots).toEqual([{from:'09:00',to:'14:00'}]);
    for (const [id, source] of [[43,'yclients'],[44,'loyalpro']]) {
      expect((await restart.query('SELECT event_source FROM notification_settings WHERE salon_id=$1',[id])).rows[0].event_source).toBe(source);
    }
  } finally { await restart.end(); }
});
