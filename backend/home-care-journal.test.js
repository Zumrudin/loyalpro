'use strict';
jest.mock('./services/appointment-access', () => ({
  ...jest.requireActual('./services/appointment-access'), getAppointmentAccess: jest.fn(),
}));
const appointment = require('./services/appointment-access');


jest.mock('./db', () => ({
  db: { query: jest.fn(), any: jest.fn(), one: jest.fn(), oneOrNone: jest.fn() },
  withTransaction: jest.fn(),
}));
jest.mock('./middleware/auth', () => ({
  ...jest.requireActual('./middleware/auth'),
  auth: (req, res, next) => req.testUser ? (req.user = req.testUser, next()) : res.status(401).json({}),
}));
jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('puppeteer', () => ({ launch: jest.fn() }));
jest.mock('./services/yclients', () => ({}));
jest.mock('./services/home-care', () => ({}));
jest.mock('./services/yclients-goods-catalog', () => ({isBlacklisted:()=>false}));
jest.mock('./services/messaging/transport', () => ({}));
jest.mock('./services/outgoing-authorship', () => ({}));
jest.mock('./services/chat-persist', () => ({}));

const router = require('./routes/home-care');
const { db, withTransaction } = require('./db');

const owner = { role: 'owner', salonId: 3, userId: 4 };
const specialist = { ...owner, role: 'specialist' };
const visit = {
  record_id: 16, client_id: 11, client_name: 'Тестовый пациент',
  client_yclients_id: '82', record_yclients_client_id: '82',
};

function call(method, url, { user = owner, query = {}, body } = {}) {
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      headers: {},
      set(name, value) { this.headers[name] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(value) { resolve({ status: this.statusCode, body: value, headers: this.headers }); },
    };
    router.handle({ method, url, query, body, testUser: user }, res, () => resolve({ status: 404 }));
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  appointment.getAppointmentAccess.mockImplementation(async ({ role }) =>
    Object.fromEntries(Object.keys(appointment.labels).map(k => [k, appointment.roleActions(role).includes(k)])));
  db.any.mockResolvedValue([]);
  db.one.mockResolvedValue({ count: '0' });
  db.oneOrNone.mockResolvedValue(null);
});

test('journal context authenticates and checks the effective prescription grant before reading', async () => {
  const query = { record_id: '75' };
  expect((await call('GET', '/journal-context', { user: null, query })).status).toBe(401);
  appointment.getAppointmentAccess.mockResolvedValueOnce({ viewPrescription: false });
  expect((await call('GET', '/journal-context', { user: specialist, query })).status).toBe(403);
  expect(db.oneOrNone).not.toHaveBeenCalled();
});

test.each([undefined, '0', '+3', '3x', '9007199254740993', ['3']])('rejects malformed journal ID %p', async record_id => {
  expect((await call('GET', '/journal-context', { query: { record_id } })).status).toBe(400);
  expect(db.oneOrNone).not.toHaveBeenCalled();
});

test('returns only canonical local IDs and client name from the authenticated salon', async () => {
  db.oneOrNone.mockResolvedValue(visit);
  const result = await call('GET', '/journal-context', { query: { record_id: '75', salon_id: 99, client_id: 99 } });
  expect(result).toEqual({ status: 200, body: { record_id: 16, client_id: 11, client_name: 'Тестовый пациент' }, headers: { 'Cache-Control': 'no-store' } });
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('c.salon_id=r.salon_id'), [3, 75]);
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('r.salon_id=$1 AND r.yclients_record_id=$2'), [3, 75]);
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND yclients_record_id=$2'), [3, 75]);
});

test('maps a negative journal create ID only after the appointment is mirrored', async () => {
  const query = { record_id: '-7' };
  expect((await call('GET', '/journal-context', { query })).status).toBe(404);
  expect(db.oneOrNone).toHaveBeenLastCalledWith(expect.stringContaining("salon_id=$1 AND id=$2 AND overlay->>'kind'='create'"), [3, 7]);

  db.oneOrNone.mockResolvedValueOnce({ yclients_record_id: null });
  expect((await call('GET', '/journal-context', { query })).status).toBe(409);

  db.oneOrNone.mockResolvedValueOnce({ yclients_record_id: '75' });
  expect((await call('GET', '/journal-context', { query })).status).toBe(409);

  db.oneOrNone.mockResolvedValueOnce({ yclients_record_id: '75' }).mockResolvedValueOnce(visit);
  const result = await call('GET', '/journal-context', { query });
  expect(result.body.record_id).toBe(16);
  expect(db.oneOrNone).toHaveBeenLastCalledWith(expect.stringContaining('r.yclients_record_id=$2'), [3, '75']);
});

test.each([
  [null, 404],
  [{ ...visit, client_id: null }, 404],
  [{ ...visit, record_yclients_client_id: null }, 404],
  [{ ...visit, record_yclients_client_id: '92' }, 409],
])('rejects a missing or inconsistent visit context', async (record, status) => {
  db.oneOrNone.mockResolvedValue(record);
  const result = await call('GET', '/journal-context', { query: { record_id: '75' } });
  expect(result.status).toBe(status);
  expect(result.body).not.toHaveProperty('client_id');
});

test.each([[{ client: { id: 92 } }, 409], [{ deleted: true }, 404]])('rejects a pending visit identity change %p', async (patch, status) => {
  db.oneOrNone.mockResolvedValue(visit);
  db.any.mockResolvedValue([{ id: 5, status: 'queued', yclients_record_id: '75', overlay: { kind: 'patch', patch } }]);
  const result = await call('GET', '/journal-context', { query: { record_id: '75' } });
  expect(result.status).toBe(status);
  expect(result.body).not.toHaveProperty('client_id');
});

test('list filters both rows and count by exact local client and sorts linked visits before pagination', async () => {
  db.oneOrNone.mockResolvedValue({...visit,yclients_record_id:75});
  const rows = [{ id: 7, record_id: 16 }, { id: 8, record_id: null }];
  db.any.mockResolvedValueOnce([]).mockResolvedValue(rows);
  db.one.mockResolvedValue({ count: '24' });

  const result = await call('GET', '/', { query: { client_id: '11', current_record_id: '16', page: '2', limit: '2', salon_id: 99 } });
  expect(result.body).toEqual({ rows, total: 24 });
  expect(result.headers['Cache-Control']).toBe('no-store');
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('r.salon_id=$1 AND r.id=$2'), [3, 16]);
  const [listSql, listParams] = db.any.mock.calls[1];
  expect(listParams).toEqual([3, '', 11, 16, 2, 2]);
  expect(listSql).toMatch(/WHERE p\.salon_id=\$1[\s\S]+c\.id=\$3[\s\S]+ORDER BY CASE WHEN r\.id=\$4 THEN 0 ELSE 1 END, p\.created_at DESC, p\.id DESC LIMIT \$5 OFFSET \$6/);
  expect(listSql).toContain('r.id AS record_id');
  expect(listSql).toContain('r.salon_id=p.salon_id');
  expect(db.one).toHaveBeenCalledWith(expect.stringMatching(/WHERE p\.salon_id=\$1[\s\S]+c\.id=\$3/), [3, '', 11]);
});

test('standalone and client-only list remain available to specialists', async () => {
  expect((await call('GET', '/', { user: specialist, query: { search: 'test' } })).status).toBe(200);
  expect(db.any).toHaveBeenLastCalledWith(expect.any(String), [3, 'test', null, null, 20, 0]);
  expect((await call('GET', '/', { user: specialist, query: { client_id: '11' } })).status).toBe(200);
  expect(db.any).toHaveBeenLastCalledWith(expect.any(String), [3, '', 11, null, 20, 0]);
  expect(db.oneOrNone).not.toHaveBeenCalled();
});

test.each([
  [{ client_id: ['11'] }, 400],
  [{ client_id: '2147483648' }, 400],
  [{ client_id: '' }, 400],
  [{ current_record_id: '16' }, 400],
  [{ client_id: '11', current_record_id: '-7' }, 400],
  [{ client_id: '11', current_record_id: '16' }, 404],
])('rejects malformed or mismatched list context %p', async (query, status) => {
  expect((await call('GET', '/', { query })).status).toBe(status);
  expect(db.any).not.toHaveBeenCalled();
  expect(db.one).not.toHaveBeenCalled();
});

test('specialist needs the effective prescription grant for the linked-visit list', async () => {
  appointment.getAppointmentAccess.mockResolvedValueOnce({ viewPrescription: false });
  const query = { client_id: '11', current_record_id: '16' };
  expect((await call('GET', '/', { user: specialist, query })).status).toBe(403);
  expect(db.oneOrNone).not.toHaveBeenCalled();
});

test.each([
  ['omitted', {}, 11, 16, 200],
  ['cleared', { record_id: null }, 11, null, 200],
  ['mismatched client', {}, 12, 16, 404],
])('linked visit on edit: %s', async (_label, fields, clientId, recordId, status) => {
  const query = jest.fn(async (sql, params) => {
    if (sql.startsWith('SELECT id, record_id, journal_create_id, client_id FROM home_care_prescriptions')) return { rows: [{ id: 9, record_id: 16 }] };
    if (sql.startsWith('SELECT id FROM clients')) return { rows: [{ id: clientId }] };
    if (sql.includes('pg_try_advisory_xact_lock')) return {rows:[{locked:true}]};
    if (sql.includes('FROM records r')) return {rows:[{...visit,yclients_record_id:75}]};
    return { rows: [] };
  });
  withTransaction.mockImplementation(cb => cb({ query }));

  const result = await call('PUT', '/9', { body: { client_id: clientId, items: [], ...fields } });
  expect(result.status).toBe(status);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE id=$1 AND salon_id=$2 FOR UPDATE'), [9, 3]);
  if (recordId) {
    expect(query).toHaveBeenCalledWith(expect.stringContaining('r.salon_id=$1 AND r.id=$2'), [3,16]);
  } else {
    expect(query.mock.calls.some(([sql]) => sql.includes('FROM records'))).toBe(false);
  }
  const update = query.mock.calls.find(([sql]) => sql.includes('UPDATE home_care_prescriptions'));
  if (status === 200) {
    expect(update[1][6]).toBe(recordId);
  } else {
    expect(update).toBeUndefined();
  }
});

// Synthetic names: exercise the shared client updater and home-care readers together.
test('client rename in either YClients format reaches existing prescriptions and client search', async () => {
  const { upsertClientFromYc } = require('./services/client-upsert');
  let currentName = 'Old Synthetic';
  db.one.mockImplementation(async (sql, params) => {
    if (sql.includes('INSERT INTO clients')) {
      expect(sql).toMatch(/ON CONFLICT \(salon_id, yclients_client_id\) DO UPDATE SET\s+name=\$3/);
      expect(params.slice(0, 2)).toEqual([3, 82]);
      currentName = params[2];
      return { id: 11, name: currentName };
    }
    return { count: '1' };
  });
  db.any.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM home_care_prescriptions')) {
      expect(sql).toContain('c.salon_id=p.salon_id');
      expect(params[0]).toBe(3);
      return [{ id: 21, client_id: 11, client_name: currentName }];
    }
    if (sql.includes('FROM clients')) {
      expect(sql).toContain('salon_id = $1');
      expect(params[0]).toBe(3);
      return [{ id: 11, name: currentName }];
    }
    return [];
  });
  db.oneOrNone.mockImplementation(async (sql, params) => {
    expect(sql).toContain('c.salon_id=p.salon_id');
    expect(params).toEqual(['21', 3]);
    return { id: 21, client_id: 11, client_name: currentName };
  });
  for (const client of [
    { id: 82, name: 'Family Given Middle', surname: '', patronymic: '' },
    { id: 82, name: 'Given', surname: 'Renamed', patronymic: 'Middle' },
  ]) {
    const expected = client.surname ? 'Renamed Given Middle' : 'Family Given Middle';
    await upsertClientFromYc(3, client, {});
    expect((await call('GET', '/')).body.rows[0].client_name).toBe(expected);
    expect((await call('GET', '/21')).body.client_name).toBe(expected);
    expect((await call('GET', '/clients-search', { query: { search: 'Given' } })).body.clients[0].name).toBe(expected);
  }
  expect(withTransaction).not.toHaveBeenCalled(); // existing prescription is never rewritten
});

test.each([['GET', '/'], ['GET', '/9'], ['GET', '/9/pdf'], ['GET', '/9/preview'],
  ['GET', '/9/adherence-history'], ['GET', '/9/send-options'], ['GET', '/journal-context']])(
  'revoked view permission denies %s %s before reading the prescription', async (method, url) => {
    appointment.getAppointmentAccess.mockResolvedValue({ viewPrescription: false, editPrescription: true });
    expect((await call(method, url, { user: { ...owner, role: 'admin' } })).status).toBe(403);
    expect(db.any).not.toHaveBeenCalled();
    expect(db.oneOrNone).not.toHaveBeenCalled();
  });

test.each([['POST', '/'], ['PUT', '/9'], ['DELETE', '/9'], ['POST', '/9/send']])(
  'read-only access rejects %s %s before side effects', async (method, url) => {
    appointment.getAppointmentAccess.mockResolvedValue({ viewPrescription: true, editPrescription: false });
    expect((await call(method, url, { body: { editPrescription: true } })).status).toBe(403);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(db.oneOrNone).not.toHaveBeenCalled();
  });

test('an employee may read a prescription without receiving the client phone', async () => {
  appointment.getAppointmentAccess.mockResolvedValue({ viewPrescription: true, viewPhone: false });
  db.oneOrNone.mockResolvedValue({ id: 9, client_phone: 'synthetic-private-value' });
  expect((await call('GET', '/9')).body).toEqual({ id: 9, items: [] });
});


test.each(['specialist', 'admin_cashier'])('%s can open the appointment sheet with the view grant', async role => {
  const user = { ...owner, role };
  appointment.getAppointmentAccess.mockResolvedValue({ viewPrescription: true, editPrescription: false, viewPhone: false });
  db.oneOrNone.mockImplementation(async sql => sql.includes('journal_policy')
    ? {journal_policy:require('./services/journal-access').defaults('admin')} : visit);
  const context = await call('GET', '/journal-context', { user, query: { record_id: '75' } });
  expect(context.status).toBe(200);
  expect(context.body.record_id).toBe(visit.record_id);
  expect((await call('GET', '/', { user, query: { client_id: '11', current_record_id: '16' } })).status).toBe(200);
  expect((await call('PUT', '/9', { user, body: {} })).status).toBe(403);
  expect(withTransaction).not.toHaveBeenCalled();
});

const localVisit = {id: '7', status: 'queued', overlay: {kind: 'create', localVisit: true, client: {localId: 11}}};

test('a saved local visit opens immediately without external IDs', async () => {
  db.oneOrNone.mockResolvedValueOnce(localVisit).mockResolvedValueOnce({id: 11, name: 'Тест'});
  const result = await call('GET', '/journal-context', {query: {record_id: '-7'}});
  expect(result.status).toBe(200);
  expect(result.body).toEqual({journal_record_id: -7, client_id: 11, client_name: 'Тест'});
  expect(db.oneOrNone).toHaveBeenLastCalledWith(expect.stringContaining('salon_id=$1'), [3,11]);
});

test.each([[{deleted:true},404],[{client:{}},409],[{client:{localId:12}},409]])('local list rechecks current patient and deletion %p',async (patch,status)=>{
  db.oneOrNone.mockResolvedValueOnce(localVisit).mockResolvedValueOnce({id:12});
  db.any.mockResolvedValueOnce([{id:8,create_outbox_id:7,status:'queued',overlay:{kind:'patch',patch}}]);
  expect((await call('GET','/',{query:{client_id:'11',current_journal_record_id:'-7'}})).status).toBe(status);
  expect(db.one).not.toHaveBeenCalled();
});

const socket = process.env.HOME_CARE_AUDIT_PG_SOCKET;
(socket ? describe : describe.skip)('local visit with isolated migrated PostgreSQL', () => {
  let pg;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/loyalpro-auth-tenant-pg.')) throw Error('Isolated socket required');
    pg = new (require('pg').Client)({host:socket,port:55439,user:'postgres',database:'postgres'});
    await pg.connect();
  });
  afterAll(async () => { if (pg) await pg.end(); });
  beforeEach(async () => {
    await pg.query('BEGIN');
    await pg.query(`CREATE SCHEMA local_sheet;
      SET LOCAL search_path=local_sheet;
      CREATE TABLE salons(id int PRIMARY KEY,name text);
      CREATE TABLE users(id int PRIMARY KEY, salon_id int, name text, position text);
      CREATE TABLE clients(id serial PRIMARY KEY, salon_id int, name text, phone text, birthday date,
        yclients_card_id bigint, yclients_card_number text, bonus_balance int DEFAULT 0, updated_at timestamptz);
      CREATE TABLE records(id int PRIMARY KEY,salon_id int);
      CREATE TABLE journal_outbox(id bigint PRIMARY KEY, salon_id int, overlay jsonb, status text,
        yclients_record_id bigint,create_outbox_id bigint);
      CREATE TABLE home_care_prescriptions(id serial PRIMARY KEY,salon_id int,client_id int,specialist_id int,
        face_procedures text,body_procedures text,hair_procedures text,vitamins text,notes text,record_id int,
        start_date date,end_date date,created_at timestamptz DEFAULT now(),updated_at timestamptz);
      CREATE TABLE home_care_items(id serial,prescription_id int,time_of_day text,days_of_week int[],sort_order int);
      CREATE TABLE home_care_completions(item_id int,client_id int,completion_date date);
      CREATE TABLE mobile_fcm_tokens(client_id int,token text);
      INSERT INTO salons VALUES(3),(5);
      INSERT INTO clients(id,salon_id,name) VALUES(11,3,'Тест'),(12,3,'Другой');
      INSERT INTO journal_outbox VALUES(7,3,'{"kind":"create","localVisit":true,"client":{"localId":11}}','queued',NULL,NULL)`);
    await pg.query(require('./migrations').HOME_CARE_JOURNAL_DDL);
    const read = async (...args) => (await pg.query(...args)).rows;
    db.oneOrNone.mockImplementation(async (...args) => (await read(...args))[0]);
    db.one.mockImplementation(db.oneOrNone);
    db.any.mockImplementation(read);
    withTransaction.mockImplementation(cb => cb(pg));
  });
  afterEach(async () => { await pg.query('ROLLBACK'); });
  test('local catalogs exclude other salons and inactive positions', async () => {
    await pg.query(`CREATE TABLE service_categories(id int,salon_id int,title text,archived boolean);
      CREATE TABLE service_catalog(id int,salon_id int,category_id int,title text,active boolean,price_min int,price_max int);
      INSERT INTO service_catalog VALUES (1,3,NULL,'A',true,10,10),(2,5,NULL,'B',true,20,20),(3,3,NULL,'C',false,10,10);
      CREATE TABLE yclients_goods_catalog(salon_id int,title text,local_category text,category_title text,is_archived boolean,stock_active boolean);
      INSERT INTO yclients_goods_catalog VALUES (3,'A','Local','Old',false,true),(5,'B',NULL,NULL,false,true),(3,'C',NULL,NULL,false,false)`);
    expect((await call('GET','/service-tree')).body).toMatchObject([{items:['A']}]);
    expect((await call('GET','/product-tree')).body).toEqual([{cat:'Local',items:['A']}]);
  });
  test('calendar dates survive a journal edit without UTC conversion',async () => {
    const dates = {start_date:'2027-01-02',end_date:'2027-01-12'};
    const created = await call('POST','/',{body:{client_id:11,journal_record_id:-7,...dates}});
    const url = '/'+created.body.id;
    const sheet = await call('GET',url);
    expect(sheet.body).toMatchObject(dates);
    expect((await call('PUT',url,{body:{client_id:11,start_date:sheet.body.start_date,end_date:sheet.body.end_date}})).status).toBe(200);
    const list = await call('GET','/',{query:{client_id:'11',current_journal_record_id:'-7'}});
    expect(list.body.rows[0]).toMatchObject(dates);
  });
  test('open, save, sort before pagination, edit, recheck after change', async () => {
    const query = {record_id:'-7'};
    expect((await call('GET','/journal-context',{user:{...owner,salonId:5},query})).status).toBe(404);
    const context = await call('GET','/journal-context',{query});
    expect(context.body.journal_record_id).toBe(-7);
    const created = await call('POST','/',{body:context.body});
    expect(created.status).toBe(200);
    expect((await call('POST','/',{body:{client_id:11}})).status).toBe(200);
    const list = await call('GET','/',{query:{client_id:'11',current_journal_record_id:'-7',limit:'1'}});
    expect(list.body).toMatchObject({total:2,rows:[{id:created.body.id,journal_record_id:'-7'}]});
    const url = '/'+created.body.id;
    expect((await call('PUT',url,{body:{client_id:11}})).status).toBe(200);
    await pg.query(`INSERT INTO journal_outbox VALUES(8,3,'{"kind":"patch","patch":{"client":{"localId":12}}}','queued',NULL,7)`);
    expect((await call('PUT',url,{body:{client_id:11}})).status).toBe(409);
    expect((await call('POST','/',{body:context.body})).status).toBe(409);
    expect((await call('GET','/journal-context',{query})).body.client_id).toBe(12);
    expect(require('axios').post).not.toHaveBeenCalled();
  });
});

test('a historical appointment with only a verified local client does not require CRM identifiers', async () => {
  db.oneOrNone.mockResolvedValue({...visit, client_yclients_id:null, record_yclients_client_id:null});
  const result = await call('GET','/journal-context',{query:{record_id:'75'}});
  expect(result.body).toMatchObject({client_id:11,record_id:16});
});

test('rejects mixed ID namespaces before starting a transaction', async () => {
  const result = await call('POST','/',{body:{client_id:11,record_id:16,journal_record_id:-7}});
  expect(result.status).toBe(400);
  expect(withTransaction).not.toHaveBeenCalled();
});

test('sheet access does not bypass a closed journal or restricted history',async () => {
  appointment.getAppointmentAccess.mockResolvedValue({viewPrescription:true});
  for (const policy of [null,{...require('./services/journal-access').defaults('admin'),historyDays:1}]) {
    db.oneOrNone.mockImplementation(async sql => sql.includes('journal_policy') ? {journal_policy:policy} :
      sql.includes('FROM journal_outbox') ? {...localVisit,overlay:{...localVisit.overlay,date:'2001-01-01',time:'10:00'}} : {id:11});
    expect((await call('GET','/journal-context',{user:specialist,query:{record_id:'-7'}})).status).toBe(403);
  }
});

test('moving an appointment outside the allowed staff list revokes its context',async () => {
  appointment.getAppointmentAccess.mockResolvedValue({viewPrescription:true});
  const journal_policy = {...require('./services/journal-access').defaults('admin'),staffIds:[2]};
  db.query.mockResolvedValue({rows:[{payload:[{id:2},{id:3}]}]});
  db.oneOrNone.mockImplementation(async sql => sql.includes('journal_policy') ? {journal_policy} :
    sql.includes('FROM journal_outbox') ? {...localVisit,overlay:{...localVisit.overlay,staffId:2}} : {id:11});
  const open = () => call('GET','/journal-context',{user:specialist,query:{record_id:'-7'}});
  expect((await open()).status).toBe(200);
  db.any.mockResolvedValue([{id:8,create_outbox_id:7,status:'queued',overlay:{kind:'patch',patch:{staff_id:3}}}]);
  expect((await open()).status).toBe(403);
});
