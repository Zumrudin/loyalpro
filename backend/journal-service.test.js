'use strict';

// Legacy fixtures have not migrated local service assignments.
jest.mock('./services/service-catalog-policy', () => ({
  ...jest.requireActual('./services/service-catalog-policy'), load: jest.fn(async () => new Map()),
}));
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn() }, pool: { connect: jest.fn() } }));
jest.mock('./services/service-catalog', () => ({forJournal:jest.fn(),resolve:jest.fn(),journalService:jest.requireActual('./services/service-catalog').journalService}));
// Exercise service computations with the fixture adapter. journal-sources.test.js
// separately checks that production requests always select the local adapter.
jest.mock('./services/journal/sources', () => {
  const sources = jest.requireActual('./services/journal/sources');
  // The retired HTTP adapter is a fixture only. Keep the legacy validation
  // and audit cases isolated from the real, strictly local data sources.
  const fixture = salon => {
    const fake = require('./services/journal/yclients');
    const cid = salon.yclients_company_id;
    return {
      kind: 'live', staff: () => fake.list(salon, `/staff/${cid}`),
      services: () => fake.list(salon, `/company/${cid}/services/`),
      resources: () => fake.list(salon, `/resources/${cid}`),
      labels: () => sources.local(salon).labels(),
      schedule: (id, date) => fake.list(salon, `/schedule/${cid}/${id}/${date}/${date}`),
      records: (from, to) => fake.records(salon, from, to),
    };
  };
  return { ...sources, live: fixture, local: fixture, forSalon: fixture };
});
jest.mock('./services/journal/yclients', () => ({ list: jest.fn(), records: jest.fn(), getRecord: jest.fn(), write: jest.fn(), remove: jest.fn() }));
const { db, pool } = require('./db');
const yc = require('./services/journal/yclients');
const service = require('./services/journal');
const m = require('./services/journal/model');
const localCatalog=require('./services/service-catalog');
const operationId = '12345678-1234-4123-8123-123456789012';
const record = { id: 8, staff_id: 1, datetime: '2030-04-01T10:00:00+03:00', seance_length: 3600, services: [{ id: 7, cost: 500, discount: 10 }], client: { id: 5, name: 'Тест' }, attendance: 0, comment: 'Synthetic' };
let conn, prior, unresolved;
const draft = () => ({ operationId, action: 'confirm', recordId: 8, version: m.revision(record) });
beforeEach(() => {
  jest.clearAllMocks(); db.any.mockResolvedValue([]); localCatalog.forJournal.mockResolvedValue({categories:[],services:[{id:70,yclientsId:7,title:'Local',duration:60,priceMin:500,staffIds:[1]}]}); prior = null; unresolved = null;
  conn = { release: jest.fn(), query: jest.fn(async sql => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('SELECT request_hash')) return { rows: prior ? [prior] : [] };
    if (sql.includes('SELECT operation_id')) return { rows: unresolved ? [unresolved] : [] };
    if (sql.includes('RETURNING operation_id')) return { rows: [{ operation_id: operationId }] };
    return { rows: [] };
  }) };
  pool.connect.mockResolvedValue(conn);
  db.oneOrNone.mockResolvedValue({ id: 3, yclients_company_id: 30 });
  yc.getRecord.mockResolvedValue(structuredClone(record));
  yc.write.mockResolvedValue({ recordId: 8 });
  yc.records.mockResolvedValue([]);
  yc.list.mockImplementation(async (_, path) => {
    if (path.includes('/staff/')) return [{ id: 1 }];
    if (path.includes('/company/')) return [{ id: 7, title: 'Тест', duration: 3600, resources: [], staff: [{ id: 1 }] }];
    if (path.includes('/services/')) return [{ id: 7 }];
    if (path.includes('/schedule/')) return [{ date: '2030-04-01', is_working: 1, slots: [{ from: '09:00', to: '12:00' }] }];
    return [];
  });
});
test('pending commit precedes external effect; tenant/user scoped audit; unlock', async () => {
  yc.write.mockImplementation(async () => {
    expect(conn.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO journal_operations'))).toBe(true);
    return { recordId: 8 };
  });
  expect(await service.mutate(3, 4, draft())).toEqual({ recordId: 8 });
  const insert = conn.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO'));
  expect(insert[1].slice(0, 5)).toEqual([3, operationId, 4, 'confirm', 8]);
  expect(JSON.parse(insert[1][6])._localAudit).toMatchObject({ version: 1, actor: { userId: 4 }, events: [{ action: 'confirm' }] });
  expect(db.oneOrNone).toHaveBeenCalledWith('SELECT * FROM salons WHERE id=$1', [3]);
  expect(yc.write.mock.calls[0][2]).toMatchObject({ services: record.services, client: record.client, attendance: 2, save_if_busy: false });
  const done = conn.query.mock.calls.find(([sql]) => sql.includes("state='done'"));
  const stored = JSON.parse(done[1][2]);
  expect(stored._localAudit).toMatchObject({ version: 1, actor: { userId: 4 },
    events: [{ action: 'confirm', changes: [expect.objectContaining({ field: 'attendance', from: 'Ожидание', to: 'Подтвердил' })] }] });
  expect(conn.query.mock.calls.at(-1)[0]).toContain('pg_advisory_unlock');
  expect(conn.release).toHaveBeenCalledWith(false);
});
test('replay returns stored success without calling YClients', async () => {
  prior = { state: 'done', request_hash: m.fingerprint(draft()), result: { recordId: 8, _localAudit: { version: 1, events: [] } } };
  expect(await service.mutate(3, 4, draft())).toEqual({ recordId: 8, duplicate: true });
  expect(yc.write).not.toHaveBeenCalled(); expect(yc.getRecord).not.toHaveBeenCalled();
});
test.each(['pending','reviewed','rejected'])('%s cannot replay external action', async state => {
  prior = { state, request_hash: m.fingerprint(draft()) };
  await expect(service.mutate(3, 4, draft())).rejects.toThrow();
  expect(yc.write).not.toHaveBeenCalled();
});
test('same key with different body rejected', async () => {
  prior = { state: 'done', request_hash: 'different' };
  await expect(service.mutate(3, 4, draft())).rejects.toThrow(/Ключ/);
  expect(yc.write).not.toHaveBeenCalled();
});
test('unknown result blocks new keys until manual reconciliation', async () => {
  unresolved = { operation_id: 'other' };
  await expect(service.mutate(3, 4, draft())).rejects.toMatchObject({ code: 'blocked_pending' });
  expect(yc.write).not.toHaveBeenCalled();
});
test('timeout remains pending; no blind retry', async () => {
  yc.write.mockRejectedValue(new Error('synthetic timeout'));
  await expect(service.mutate(3, 4, draft())).rejects.toMatchObject({ code: 'uncertain' });
  expect(yc.write).toHaveBeenCalledTimes(1);
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("state='done'") || sql.includes("state='rejected'"))).toBe(false);
});
test('definite validation rejection releases pending block', async () => {
  yc.write.mockRejectedValue({ response: { status: 422 } });
  await expect(service.mutate(3, 4, draft())).rejects.toMatchObject({ code: 'rejected' });
  expect(conn.query.mock.calls.some(([sql]) => sql.includes("state='rejected'"))).toBe(true);
});
test('stale, paid, arrived, cancelled records never mutated', async () => {
  for (const patch of [{ comment: 'changed' }, { paid_full: true }, { attendance: 1 }, { deleted: true }, { attendance: -1 }]) {
    const r = { ...record, ...patch }; yc.getRecord.mockResolvedValue(r);
    const d = draft(); if (!patch.comment) d.version = m.revision(r);
    await expect(service.mutate(3, 4, d)).rejects.toThrow();
  }
  expect(yc.write).not.toHaveBeenCalled();
});
test('concurrent journal write fails quickly', async () => {
  conn.query.mockResolvedValue({ rows: [{ locked: false }] });
  await expect(service.mutate(3, 4, draft())).rejects.toMatchObject({ code: 'busy' });
  expect(yc.write).not.toHaveBeenCalled(); expect(conn.release).toHaveBeenCalled();
});
test('create derives duration and rechecks complete slot', async () => {
  const d = { ...draft(), action: 'create', recordId: undefined, date: '2030-04-01', time: '09:00', staffId: 1, serviceIds: [7], clientName: 'Тест', clientPhone: '70000000000', comment: '' };
  await service.mutate(3, 4, d);
  expect(yc.write.mock.calls[0][2]).toMatchObject({ seance_length: 3600, datetime: '2030-04-01T09:00:00+03:00', staff_id: 1, send_sms: false, save_if_busy: false });
});
test('busy time rejected before durable marker or write', async () => {
  yc.records.mockResolvedValue([record]);
  const d = { ...draft(), action: 'create', recordId: undefined, date: '2030-04-01', time: '10:00', staffId: 1, serviceIds: [7] };
  await expect(service.mutate(3, 4, d)).rejects.toMatchObject({ code: 'slot_taken' });
  expect(yc.write).not.toHaveBeenCalled();
  expect(conn.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO'))).toBe(false);
});
test('move preserves price/client, cancellation follows existing convention', async () => {
  await service.mutate(3, 4, { ...draft(), action: 'move', date: '2030-04-01', time: '11:00', staffId: 1 });
  expect(yc.write.mock.calls[0][2]).toMatchObject({ client: record.client, services: record.services, datetime: '2030-04-01T11:00:00+03:00' });
  await service.mutate(3, 4, { ...draft(), action: 'cancel' });
  expect(yc.write.mock.calls[1][2]).toMatchObject({ attendance: -1, seance_length: 300 });
});
test('mobile owner check rejects a foreign live record before a write', async () => {
  const d = { ...draft(), action: 'move', date: '2030-04-01', time: '11:00', staffId: 1 };
  await expect(service.mutate(3, 4, d, { expectedClientId: 999 })).rejects.toMatchObject({ status: 404 });
  expect(yc.write).not.toHaveBeenCalled();
});
test('mobile owner check is repeated immediately before write', async () => {
  yc.getRecord.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, client: { id: 999 } });
  const d = { ...draft(), action: 'move', date: '2030-04-01', time: '11:00', staffId: 1 };
  await expect(service.mutate(3, 4, d, { expectedClientId: 5 })).rejects.toMatchObject({ status: 404 });
  expect(yc.write).not.toHaveBeenCalled();
});
test('revision rechecked immediately before write', async () => {
  yc.getRecord.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, attendance: 2 });
  await expect(service.mutate(3, 4, draft())).rejects.toMatchObject({ code: 'stale' });
  expect(yc.write).not.toHaveBeenCalled();
});
test('human reconciliation is tenant scoped, audited, and makes no external call', async () => {
  expect(await service.review(3, 4, operationId)).toEqual({ reviewed: true });
  const update = conn.query.mock.calls.find(([sql]) => sql.includes("state='reviewed'"));
  expect(update[1]).toEqual([3, operationId, 4]);
  expect(yc.write).not.toHaveBeenCalled();
});
test('connection with failed unlock is discarded', async () => {
  conn.query.mockImplementation(async sql => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) throw new Error('synthetic connection failure');
    return { rows: [] };
  });
  await service.mutate(3, 4, draft());
  expect(conn.release).toHaveBeenCalledWith(true);
});
test('unassigned service fails closed without write', async () => {
  yc.list.mockImplementation(async (_, path) => path.includes('/staff/') ? [{ id: 1 }] : [{ id: 7, duration: 3600, staff: [{ id: 2 }] }]);
  await expect(service.slots(3, { date: '2030-04-01', staffId: 1, serviceIds: [7] })).rejects.toThrow(/доступность/);
  expect(yc.write).not.toHaveBeenCalled();
});
test('failure to persist pending marker prevents upstream write', async () => {
  const original = conn.query.getMockImplementation();
  conn.query.mockImplementation(async (sql, args) => {
    if (sql.includes('INSERT INTO')) throw new Error('synthetic DB failure');
    return original(sql, args);
  });
  await expect(service.mutate(3, 4, draft())).rejects.toThrow();
  expect(yc.write).not.toHaveBeenCalled();
});
test('day loads neighbouring dates and excludes foreign Moscow dates', async () => {
  yc.records.mockResolvedValue([{ ...record, datetime: '2030-04-02T00:30:00+04:00' }, { ...record, id: 9, datetime: '2030-04-02T02:00:00+03:00' }]);
  const result = await service.day(3, '2030-04-01');
  expect(yc.records).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), '2030-03-31', '2030-04-02');
  expect(result.records.map(r => r.id)).toEqual([8]);
});
test('calendar excludes administrators but retains hidden specialists and exposes actual shifts', async () => {
  const original = yc.list.getMockImplementation();
  yc.list.mockImplementation(async (salon, path, params) => {
    if (path.includes('/staff/')) return [
      { id: 1, specialization: 'Врач', hidden: 1, bookable: false },
      { id: 2, position: { title: 'Администратор-регистратор' } },
      { id: 3, specialization: 'Косметолог' },
    ];
    if (path.includes('/schedule/30/3/')) return [{ date: '2030-04-01', is_working: 0, slots: [] }];
    return original(salon, path, params);
  });
  const result = await service.day(3, '2030-04-01');
  expect(result.staff.map(s => [s.id, s.working])).toEqual([[1,true],[3,false]]);
  expect(result.staff[0].workRanges).toEqual([{ start: 540, end: 720 }]);
  expect(yc.list.mock.calls.some(([,path]) => path.includes('/schedule/30/2/'))).toBe(false);
});
test('schedule load failure does not silently mark staff off-duty', async () => {
  const original = yc.list.getMockImplementation();
  yc.list.mockImplementation(async (salon, path, params) => {
    if (path.includes('/schedule/')) throw new Error('synthetic upstream error');
    return original(salon, path, params);
  });
  await expect(service.day(3, '2030-04-01')).rejects.toThrow();
});
test('journal day uses internal services without fetching remote service catalog', async () => {
 const result=await service.day(3,'2030-04-01');
 expect(result.serviceSource).toBe('internal');expect(result.services[0]).toMatchObject({id:70,title:'Local'});
 expect(localCatalog.forJournal).toHaveBeenCalledWith(3);
 expect(yc.list.mock.calls.some(([,path])=>path.includes('/company/'))).toBe(false);
});
test('internal booking IDs map to YClients only at integration boundary', async () => {
 localCatalog.resolve.mockResolvedValue([{id:70,yclients_id:7,title:'Local',duration:45,price_min:900,staff:[{id:1}]}]);
 const d={operationId,action:'create',date:'2030-04-01',time:'10:00',staffId:1,serviceIds:[70],serviceSource:'internal',clientName:'Synthetic',clientPhone:'70000000000',comment:''};
 await service.mutate(3,4,d);
 expect(localCatalog.resolve).toHaveBeenCalledWith(expect.objectContaining({id:3}),[70]);
 expect(yc.write.mock.calls[0][2]).toMatchObject({services:[{id:7,cost:900}],seance_length:2700});
});
test('unmapped local service fails before a booking side effect', async () => {
 localCatalog.resolve.mockRejectedValue(new m.JournalError(409,'Unmapped'));
 await expect(service.mutate(3,4,{operationId,action:'create',date:'2030-04-01',time:'10:00',staffId:1,serviceIds:[70],serviceSource:'internal'})).rejects.toThrow('Unmapped');
 expect(yc.write).not.toHaveBeenCalled();
});

test('quantity extends verified booking duration and quoted prices cross integration boundary', async () => {
 localCatalog.resolve.mockResolvedValue([{id:70,yclients_id:7,title:'Local',duration:20,price_min:900,staff:[{id:1}]}]);
 const line={serviceId:70,quantity:2,unitPrice:100,discount:10,gross:200,total:180,mode:'discount'};
 const d={operationId,action:'create',date:'2030-04-01',time:'10:00',staffId:1,serviceIds:[70],serviceSource:'internal',lines:[line],clientName:'Synthetic',clientPhone:'70000000000',comment:''};
 const slots=await service.slots(3,{...d,lines:undefined,quantities:{70:2}});expect(slots.duration).toBe(40);
 await service.mutate(3,4,d);expect(yc.write.mock.calls[0][2]).toMatchObject({seance_length:2400,services:[{id:7,amount:2,cost_per_unit:100,first_cost:200,discount:10,cost:180}]});
});
test('confirmed journal payment blocks changing its visit even before paid flag sync',async()=>{
 const original=conn.query.getMockImplementation();conn.query.mockImplementation((sql,args)=>sql.includes("state='confirmed'")&&sql.includes('journal_financial_transactions')?Promise.resolve({rows:[{operation_id:operationId}]}):original(sql,args));
 await expect(service.mutate(3,4,draft())).rejects.toThrow('Сначала удалите оплаты визита');expect(yc.write).not.toHaveBeenCalled();
});

test('pending payment on another visit does not block creation or touch financial history',async()=>{
 const original=conn.query.getMockImplementation();conn.query.mockImplementation((sql,args)=>sql.includes('journal_financial_transactions')?Promise.resolve({rows:[{operation_id:'pending-other'}]}):original(sql,args));
 const d={operationId,action:'create',date:'2030-04-01',time:'10:00',staffId:1,serviceIds:[7],clientName:'Synthetic',clientPhone:'70000000000',comment:''};
 expect(await service.mutate(3,4,d)).toEqual({recordId:8});expect(yc.write).toHaveBeenCalledTimes(1);
 expect(conn.query.mock.calls.some(([sql])=>sql.includes('journal_financial_transactions'))).toBe(false);
});
test('pending payment guards only the same tenant, company and visit before booking write',async()=>{
 const original=conn.query.getMockImplementation();conn.query.mockImplementation((sql,args)=>sql.includes('journal_financial_transactions')&&sql.includes("state='pending'")?Promise.resolve({rows:args[0]===3&&args[1]===8&&Number(args[2])===30?[{operation_id:'pending'}]:[]}):original(sql,args));
 await expect(service.mutate(3,4,draft())).rejects.toMatchObject({code:'payment_pending'});expect(yc.write).not.toHaveBeenCalled();
 expect(conn.query).toHaveBeenCalledWith(expect.stringContaining('yclients_record_id=$2 AND yclients_company_id=$3'),[3,8,30]);
});
test('editing a different visit remains allowed while another payment is pending',async()=>{
 const original=conn.query.getMockImplementation();conn.query.mockImplementation((sql,args)=>sql.includes('journal_financial_transactions')&&sql.includes("state='pending'")?Promise.resolve({rows:args[1]===99?[{operation_id:'pending-other'}]:[]}):original(sql,args));
 expect(await service.mutate(3,4,draft())).toEqual({recordId:8});expect(yc.write).toHaveBeenCalledTimes(1);
});

test.each([-1,0,1,2])('edit status %s preserves duration, services and client', async attendance => {
  await service.mutate(3,4,{...draft(),action:'edit',edit:{attendance}});
  expect(yc.write.mock.calls[0][2]).toMatchObject({attendance,seance_length:3600,services:record.services,client:record.client});
});
test('edit reprices an arrived unpaid visit', async () => {
  const arrived={...record,attendance:1};yc.getRecord.mockResolvedValue(arrived);
  await service.mutate(3,4,{...draft(),version:m.revision(arrived),action:'edit',edit:{lines:[{serviceId:7,quantity:1,unitPrice:1000,discount:15}]}});
  expect(yc.write.mock.calls[0][2].services[0]).toMatchObject({cost:850,first_cost:1000,discount:15});
});
test('edit stale form fails before external write', async () => {
  await expect(service.mutate(3,4,{...draft(),action:'edit',edit:{servicesVersion:'0'.repeat(64),lines:[{serviceId:Number(record.services?.[0]?.id||1),quantity:1,unitPrice:100,discount:0}]}})).rejects.toMatchObject({code:'edit_conflict'});
  expect(yc.write).not.toHaveBeenCalled();
});
test('local catalog slots and prices support a service without a YClients mapping', async () => {
  const salon = { id: 3, yclients_company_id: 30 };
  const localRow = { id: 7, yclients_id: null, title: 'Local only', duration: 25, price_min: 100, staff: [{id: 1}] };
  localCatalog.resolve.mockResolvedValue([localRow]);
  const src = { kind: 'local', staff: async () => [{ id: 1 }], services: async () => [
    { id: 7, title: 'Unrelated external ID', staff: [{ id: 2 }], duration: 3600 },
  ], schedule: async () => [{ date: '2030-04-01', is_working: 1, slots: [{ from: '09:00', to: '12:00' }] }],
  records: async () => [] };
  const booking = { action: 'create', staffId: 1, date: '2030-04-01', time: '10:00',
    serviceSource: 'internal', serviceIds: [7], quantities: { 7: 2 } };
  expect(await service.availability(salon, booking, null, src))
    .toMatchObject({ duration: 50, servicePayload: [{ id: -7, cost: 100 }] });
  expect(localCatalog.resolve).toHaveBeenCalledWith(salon, [7], { includeLocal: true });
  await expect(service.availability(salon, booking, null, { ...src, kind: 'live' }))
    .rejects.toMatchObject({ status: 409 });
  expect(yc.write).not.toHaveBeenCalled();
});
test('edit paid visit remains blocked', async () => {
  const paid={...record,paid_amount:100};yc.getRecord.mockResolvedValue(paid);
  await expect(service.mutate(3,4,{...draft(),version:m.revision(paid),action:'edit',edit:{attendance:0}})).rejects.toThrow('оплаты');
  expect(yc.write).not.toHaveBeenCalled();
});

describe('duration-only shortening after payment (15.11.2026)', () => {
  const activeLedger = [{ action: 'payment', method: 'account', external_ids: [51], target_transaction_id: null }];
  const edit = (rec, body, id = operationId) => ({ operationId: id, action: 'edit', recordId: 8, version: m.revision(rec), edit: body });

  test.each([-1, 0, 1, 2])('paid visit with status %s keeps its start and shortens without availability', async attendance => {
    const rec = { ...record, attendance, paid_full: true, paid_amount: 500 };
    yc.getRecord.mockResolvedValue(structuredClone(rec));
    yc.records.mockClear(); yc.list.mockClear();
    await service.mutate(3, 4, edit(rec, { seanceLength: 30 }));
    expect(yc.write.mock.calls[0][2]).toMatchObject({ datetime: rec.datetime, seance_length: 1800,
      attendance, services: rec.services, client: rec.client });
    expect(yc.records).not.toHaveBeenCalled();
    expect(yc.list).not.toHaveBeenCalled();
  });
  test('confirmed local payment ledger permits a strict shortening before paid flags sync', async () => {
    const original = conn.query.getMockImplementation();
    conn.query.mockImplementation((sql, args) => sql.includes("state='confirmed'") && sql.includes('journal_financial_transactions')
      ? Promise.resolve({ rows: activeLedger }) : original(sql, args));
    await service.mutate(3, 4, edit(record, { seanceLength: 30 }));
    expect(yc.write.mock.calls[0][2]).toMatchObject({ datetime: record.datetime, seance_length: 1800 });
  });
  test.each([
    [{ seanceLength: 60 }, 'equal'],
    [{ seanceLength: 90 }, 'extension'],
    [{ seanceLength: 30, comment: 'bundled' }, 'bundled edit'],
  ])('confirmed local payment still blocks %s (%s)', async (body) => {
    const original = conn.query.getMockImplementation();
    conn.query.mockImplementation((sql, args) => sql.includes("state='confirmed'") && sql.includes('journal_financial_transactions')
      ? Promise.resolve({ rows: activeLedger }) : original(sql, args));
    await expect(service.mutate(3, 4, edit(record, body))).rejects.toThrow('оплаты');
    expect(yc.write).not.toHaveBeenCalled();
  });
  test('an uncertain pending payment remains blocking for a shortening', async () => {
    const original = conn.query.getMockImplementation();
    conn.query.mockImplementation((sql, args) => sql.includes('journal_financial_transactions') && sql.includes("state='pending'")
      ? Promise.resolve({ rows: [{ operation_id: 'pending' }] }) : original(sql, args));
    await expect(service.mutate(3, 4, edit(record, { seanceLength: 30 }))).rejects.toMatchObject({ code: 'payment_pending' });
    expect(yc.write).not.toHaveBeenCalled();
  });
});

test('removed cash and bonus receipts no longer block status edits', async () => {
 const original=conn.query.getMockImplementation();
 const ledger=['account','loyalty_card'].flatMap(method=>[
  {action:'payment',method,external_ids:[51]},
  {action:'remove',method,external_ids:[51]},
 ]);
 conn.query.mockImplementation((sql,args)=>sql.includes("state='confirmed'")&&sql.includes('journal_financial_transactions')?Promise.resolve({rows:ledger}):original(sql,args));
 await service.mutate(3,4,{...draft(),action:'edit',edit:{attendance:1}});
 expect(yc.write).toHaveBeenCalledTimes(1);
 expect(yc.write.mock.calls[0][2]).toMatchObject({attendance:1,services:record.services});
 const query=conn.query.mock.calls.find(([sql])=>sql.includes('SELECT action, method'));
 expect(query[1]).toEqual([3,8,30]);
});

describe('parity fields (12.11.2026)', () => {
  test('weekStart is the Moscow Monday', () => {
    expect(service.weekStart('2030-04-03')).toBe('2030-04-01');
    expect(service.weekStart('2030-04-07')).toBe('2030-04-01');
    expect(service.weekStart('2030-04-01')).toBe('2030-04-01');
  });
  test('week: 7 days of one master built like the day', async () => {
    yc.records.mockResolvedValue([record]);
    const out = await service.week(3, '2030-04-03', null);
    expect(out.from).toBe('2030-04-01'); expect(out.to).toBe('2030-04-07');
    expect(out.staff).toEqual({ id: 1, name: 'Сотрудник' });
    expect(out.allStaff).toEqual([{ id: 1, name: 'Сотрудник' }]);
    expect(out.days.map(d => d.date)).toEqual(['2030-04-01', '2030-04-02', '2030-04-03', '2030-04-04', '2030-04-05', '2030-04-06', '2030-04-07']);
    expect(out.days[0]).toMatchObject({ working: true, workRanges: [{ start: 540, end: 720 }] });
    expect(out.days[0].records.map(r => r.id)).toEqual([8]);
    expect(out.days[1]).toMatchObject({ working: false, records: [] });
    expect(yc.records).toHaveBeenCalledWith(expect.anything(), '2030-03-31', '2030-04-08');
    expect(JSON.stringify(out)).not.toMatch(/clientPhone/);
  });
  test('week default master is chosen from the schedule cache only, no YClients call', async () => {
    yc.list.mockClear();
    const cachedSchedule = jest.fn(async (id) => (id === 2 ? [{ date: '2030-04-02', is_working: 1, slots: [{ from: '09:00', to: '12:00' }] }] : null));
    const src = { kind: 'local', staff: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], records: async () => [],
      schedule: async () => [], cachedSchedule, labels: async () => [] };
    const out = await service.week(3, '2030-04-03', null, src);
    expect(out.staff.id).toBe(2);
    const cold = { ...src, cachedSchedule: async () => null };
    expect((await service.week(3, '2030-04-03', null, cold)).staff.id).toBe(1);
    expect(yc.list).not.toHaveBeenCalled();
  });
  test('restricted week hides prior shifts and chooses only visible employees', async () => {
    const src = { kind: 'local', staff: async () => [{id:1},{id:2}], records: async () => [record],
      schedule: jest.fn(async () => []), labels: async () => [] };
    const scope = { staff: id => id === 2, date: day => day >= '2030-04-03', visible: () => true };
    const week = await service.week(3, '2030-04-03', null, src, scope);
    expect(week.allStaff.map(s => s.id)).toEqual([2]);
    expect(week.staff.id).toBe(2);
    expect(week.days[0]).toMatchObject({restricted:true, working:false, workRanges:[],records:[]});
    expect(src.schedule).toHaveBeenCalledTimes(5);
  });
  test('week with an unknown staffId is 404', async () => {
    await expect(service.week(3, '2030-04-03', 99)).rejects.toMatchObject({ status: 404 });
  });
  test('delete calls DELETE once; an already deleted record is not called again', async () => {
    yc.remove.mockResolvedValue({ recordId: 8 });
    expect(await service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: m.revision(record) })).toEqual({ recordId: 8 });
    expect(yc.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), 8);
    expect(yc.write).not.toHaveBeenCalled();
    const insert = conn.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO journal_operations'));
    expect(insert[1][3]).toBe('delete');
    yc.remove.mockClear();
    const gone = { ...record, deleted: true };
    yc.getRecord.mockResolvedValue(structuredClone(gone));
    expect(await service.mutate(3, 4, { operationId: '22345678-1234-4123-8123-123456789012', action: 'delete', recordId: 8, version: m.revision(gone) }))
      .toEqual({ recordId: 8, alreadyDeleted: true });
    expect(yc.remove).not.toHaveBeenCalled();
  });
  test('delete: a plain HTTP 404 from the read (ycGet Error.status) = already deleted', async () => {
    yc.getRecord.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    expect(await service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: m.revision(record) })).toEqual({ recordId: 8, alreadyDeleted: true });
    expect(yc.remove).not.toHaveBeenCalled();
  });
  test('delete refused by YClients (record still alive) → rejected, not uncertain', async () => {
    yc.remove.mockRejectedValue(new m.JournalError(409, 'YClients не удалил запись.', 'delete_refused'));
    await expect(service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: m.revision(record) })).rejects.toMatchObject({ status: 409, code: 'delete_refused' });
    expect(conn.query.mock.calls.some(([sql]) => /state='rejected'/.test(sql))).toBe(true);
  });
  test('delete of a visit with confirmed payments: «Сначала удалите оплаты визита»', async () => {
    conn.query.mockImplementation(async sql => /journal_financial_transactions/.test(sql) && /confirmed/.test(sql)
      ? { rows: [{ action: 'payment', method: 'account', external_ids: [1], target_transaction_id: null }] }
      : /pg_try_advisory_lock/.test(sql) ? { rows: [{ locked: true }] } : { rows: [] });
    await expect(service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: m.revision(record) })).rejects.toMatchObject({ status: 409, message: 'Сначала удалите оплаты визита.' });
  });
  test('delete refuses an arrived or a paid visit and a stale version', async () => {
    for (const rec of [{ ...record, attendance: 1 }, { ...record, paid_amount: 100 }]) {
      yc.getRecord.mockResolvedValue(structuredClone(rec));
      await expect(service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: m.revision(rec) })).rejects.toMatchObject({ status: 409 });
    }
    yc.getRecord.mockResolvedValue(structuredClone(record));
    await expect(service.mutate(3, 4, { operationId, action: 'delete', recordId: 8, version: '0'.repeat(64) })).rejects.toMatchObject({ code: 'stale' });
    expect(yc.remove).not.toHaveBeenCalled();
  });
  test('create sends api_id from opts; the request hash does not depend on it', async () => {
    const d = { operationId, action: 'create', date: '2030-04-01', time: '09:00', staffId: 1, serviceIds: [7], clientName: 'Тест', clientPhone: '70000000000', comment: '' };
    await service.mutate(3, 4, d, { apiId: '15' });
    expect(yc.write.mock.calls[0][2].api_id).toBe('15');
    const hashWith = conn.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO journal_operations'))[1][5];
    expect(hashWith).toBe(m.fingerprint(d));
    yc.write.mockClear();
    await service.mutate(3, 4, { ...d, operationId: '32345678-1234-4123-8123-123456789012' }, { apiId: 'evil; DROP' });
    expect(yc.write.mock.calls[0][2]).not.toHaveProperty('api_id');
  });
  test('even live calendars read appointment categories locally for the authenticated salon', async () => {
    const cache = require('./services/journal/reference-cache');
    const read = jest.spyOn(cache, 'getReference').mockResolvedValue([{ id: 3, title: 'VIP', color: 'FF0000' }]);
    try {
      const out = await service.day(3, '2030-04-01');
      expect(out.labels).toContainEqual({ id: 3, title: 'VIP', color: '#ff0000' });
      expect(read).toHaveBeenCalledWith(3, 'labels');
      expect(yc.list.mock.calls.some(([, path]) => path.includes('/labels/'))).toBe(false);
      read.mockRejectedValueOnce(new Error('unavailable'));
      expect((await service.day(3, '2030-04-01')).labels).toEqual([]);
    } finally { read.mockRestore(); }
  });
  test('availability: explicit duration and the record technical break', async () => {
    const salon = { id: 3, yclients_company_id: 30 };
    const src = require('./services/journal/sources').live(salon);
    const out = await service.availability(salon, { staffId: 1, date: '2030-04-01', time: '09:00', durationOverride: 90, technicalBreak: 1800 }, record, src);
    expect(out.duration).toBe(90);
    expect(out.slots).toContain('09:00');
    expect(out.slots).toContain('10:00');     // 10:00 + 90 + 30 = 12:00
    expect(out.slots).not.toContain('10:05');
    const plain = await service.availability(salon, { staffId: 1, date: '2030-04-01', time: '09:00' }, { ...record, technical_break_duration: 600 }, src);
    expect(plain.duration).toBe(60);
    expect(plain.slots).toContain('10:50');   // 60 + 10
    expect(plain.slots).not.toContain('10:55');
  });
  test('day survives a labels source that throws synchronously (review T2)', async () => {
    const src = { kind: 'live', staff: async () => [], records: async () => [], schedule: async () => [], labels: () => { throw new Error('sync'); } };
    expect((await service.day(3, '2030-04-01', src)).labels).toEqual([]);
  });
  test('edit sends the new comment and keeps colour, labels and break of the record', async () => {
    const rec = { ...record, custom_color: 'f4a0a0', record_labels: [{ id: 3, title: 'VIP' }], technical_break_duration: 600 };
    yc.getRecord.mockResolvedValue(structuredClone(rec));
    await service.mutate(3, 4, { operationId, action: 'edit', recordId: 8, version: m.revision(rec), edit: { comment: 'Новый' } });
    expect(yc.write.mock.calls[0][2]).toMatchObject({ comment: 'Новый', custom_color: 'f4a0a0', record_labels: [3], technical_break_duration: 600 });
  });
  test('move and confirm keep colour and labels', async () => {
    const rec = { ...record, custom_color: '#F4A0A0', record_labels: [{ id: 3 }] };
    yc.getRecord.mockResolvedValue(structuredClone(rec));
    await service.mutate(3, 4, { operationId, action: 'move', recordId: 8, version: m.revision(rec), date: '2030-04-01', time: '11:00', staffId: 1 });
    await service.mutate(3, 4, { operationId: '22345678-1234-4123-8123-123456789012', action: 'confirm', recordId: 8, version: m.revision(rec) });
    // A mirrored «#» is stripped on the way to YClients.
    expect(yc.write.mock.calls[0][2]).toMatchObject({ custom_color: 'F4A0A0', record_labels: [3] });
    expect(yc.write.mock.calls[1][2]).toMatchObject({ custom_color: 'F4A0A0', record_labels: [3], attendance: 2 });
  });
  test('move with a new length and break: the move body carries them', async () => {
    yc.getRecord.mockResolvedValue(structuredClone(record));
    await service.mutate(3, 4, { operationId, action: 'move', recordId: 8, version: m.revision(record), date: '2030-04-01', time: '10:00', staffId: 1,
      durationOverride: 90, technicalBreak: 1800 });
    expect(yc.write.mock.calls[0][2]).toMatchObject({ datetime: '2030-04-01T10:00:00+03:00', seance_length: 5400, technical_break_duration: 1800 });
    yc.write.mockClear();
    await expect(service.mutate(3, 4, { operationId: '32345678-1234-4123-8123-123456789012', action: 'move', recordId: 8, version: m.revision(record),
      date: '2030-04-01', time: '10:35', staffId: 1, durationOverride: 90 })).rejects.toMatchObject({ code: 'slot_taken' });
    expect(yc.write).not.toHaveBeenCalled();
  });
  test('card (detail) carries the client phone', async () => {
    yc.getRecord.mockResolvedValue({ ...structuredClone(record), client: { id: 5, name: 'Тест', phone: '79200255591' } });
    expect((await service.detail(3, 8)).clientPhone).toBe('79200255591');
  });
  test('card shows «не уведомлять» from journal_record_prefs (default: notify)', async () => {
    expect((await service.detail(3, 8)).notifyClient).toBe(true);
    db.oneOrNone.mockImplementation(async sql => /journal_record_prefs/.test(sql) ? { notify_client: false } : { id: 3, yclients_company_id: 30 });
    expect((await service.detail(3, 8)).notifyClient).toBe(false);
  });
});

test('local detail includes confirmed external payment breakdown and full status', async () => {
  const sources = require('./services/journal/sources');
  const source = jest.spyOn(sources, 'forSalon').mockResolvedValue({ kind: 'local' });
  const open = jest.spyOn(sources, 'openOutbox').mockResolvedValue([]);
  db.oneOrNone.mockImplementation(async sql => sql.includes('FROM salons')
    ? { id: 3, yclients_company_id: 30 } : sql.includes('FROM records') ? { raw_payload: record } : null);
  db.any.mockImplementation(async sql => sql.includes('FROM finance_operations') ? [
    { id: 91, status: 'confirmed', kind: 'visit_payment', method: 'card', amount: 450 },
    { id: 92, status: 'confirmed', kind: 'bonus_redemption', method: 'bonus', amount: -50 },
  ] : []);
  try {
    const r = await service.detail(3, 8);
    expect(r).toMatchObject({ paid: true, paidFull: true, paymentSummary: { due: 0, bonusSpent: 50 } });
    expect(r.paymentDetails.map(p => p.title)).toEqual(['Банковская карта', 'Бонусы']);
    expect(yc.write).not.toHaveBeenCalled();
    expect(yc.getRecord).not.toHaveBeenCalled();
  } finally { source.mockRestore(); open.mockRestore(); }
});

describe('managed local policies for external-ID drafts', () => {
 const policy = require('./services/service-catalog-policy');
 afterEach(() => policy.load.mockResolvedValue(new Map()));
 test('current specialist price and duration used for new journal record', async () => {
  policy.load.mockResolvedValue(new Map([['7', {active:true,staffDetails:[{id:1,duration:45,priceMin:0}]}]]));
  const out = await service.availability({id:3,yclients_company_id:30},{staffId:1,date:'2030-04-01',time:'09:00',serviceIds:[7]});
  expect(out.duration).toBe(45);
  expect(out.servicePayload).toEqual([{id:7,cost:0}]);
  const repeated = await service.availability({id:3,yclients_company_id:30},{staffId:1,date:'2030-04-01',time:'09:00',serviceIds:[7],lines:[{serviceId:7,quantity:2,unitPrice:100,gross:200,discount:0,total:200}]});
  expect(repeated.duration).toBe(90);
  expect(repeated.servicePayload[0]).toMatchObject({id:7,amount:2,cost:200});
 });
 test('moving existing visit to unassigned specialist is blocked', async () => {
  policy.load.mockResolvedValue(new Map([['7', {active:true,staffDetails:[]}]]));
  await expect(service.availability({id:3,yclients_company_id:30},{staffId:1,date:'2030-04-01',time:'09:00'}, {...record,staff_id:2})).rejects.toThrow(/назначена/);
 });
});

describe('canonical settings assignments for journal writes', () => {
 test.each([[], [{yclientsId:7,staffIds:[]}], [{yclientsId:99,staffIds:[1]}]].map(services => [services]))('rejects external create missing local pair %j', async services => {
  localCatalog.forJournal.mockResolvedValue({services});
  await expect(service.availability({id:3,yclients_company_id:30},{staffId:1,date:'2030-04-01',serviceIds:[7]})).rejects.toMatchObject({code:'service_assignment'});
  expect(localCatalog.forJournal).toHaveBeenCalledWith(3);
  expect(yc.write).not.toHaveBeenCalled();
 });
 test('same-specialist historical move retains removed assignment; changing specialist cannot', async () => {
  localCatalog.forJournal.mockResolvedValue({services:[]});
  const draft = {staffId:1,date:'2030-04-01'};
  await expect(service.availability({id:3,yclients_company_id:30},draft,record)).resolves.toMatchObject({duration:60});
  await expect(service.availability({id:3,yclients_company_id:30},draft,{...record,staff_id:2})).rejects.toMatchObject({code:'service_assignment'});
 });
});
test('move slot lookup resolves an unsent record inside its salon', async () => {
  const parent = { id: 8, status: 'queued', overlay: { kind: 'create', staffId: 1,
    date: '2030-04-01', time: '10:00', duration: 45, services: [{ id: 7 }] } };
  db.oneOrNone.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM journal_outbox')) {
      expect(params).toEqual([3, 8]);
      return parent;
    }
    return { id: 3, yclients_company_id: 30 };
  });
  const result = await service.slots(3, { date: '2030-04-01', staffId: 1, recordId: -8 });
  expect(result.duration).toBe(45);
  expect(result.slots).toContain('10:00');
  expect(yc.getRecord).not.toHaveBeenCalled();
});

test('only the added portion may overlap a later staff visit', async () => {
  const salon = { id: 3, yclients_company_id: 30 };
  const draft = { action: 'create', staffId: 1, date: '2030-04-01', time: '09:00', serviceIds: [7] };
  yc.records.mockResolvedValue([record]); // 10:00–11:00
  const availability = fields => service.availability(salon, { ...draft, ...fields });
  const shortened = await availability({ durationOverride: 30, time: '09:30' });
  expect(shortened).toMatchObject({ duration: 30, serviceDuration: 60 });
  expect(shortened.slots).toContain('09:30');
  expect(await availability({})).not.toHaveProperty('overlap');
  expect(await availability({ durationOverride: 90 })).toMatchObject({ duration: 90, overlap: true });
  for (const fields of [
    { time: '09:05' },                   // standard portion already occupied
    { time: '10:00' },                   // occupied start
    { durationOverride: 185 },            // outside shift
    { technicalBreak: 300 },              // technical break still occupied
    { durationOverride: 60, technicalBreak: 300 }, // only the break overlaps
  ]) {
    const out = await availability({ durationOverride: 90, confirmOverlap: true, ...fields });
    expect(out).not.toHaveProperty('overlap');
    expect(out.slots).not.toContain(fields.time || draft.time);
  }
  expect(await availability({ durationOverride: 120, technicalBreak: 300 })).toHaveProperty('overlap', true);
  const src = require('./services/journal/sources').live(salon);
  src.resources = async () => [{ id: 5, instances: [{ id: 55 }] }];
  src.records = async () => [{ ...record, resource_instance_ids: [55] }];
  const equipmentBusy = await service.availability(salon, { ...draft, durationOverride: 90, resourceInstanceIds: [55] }, null, src);
  expect(equipmentBusy).not.toHaveProperty('overlap');
  expect(equipmentBusy.slots).not.toContain(draft.time);
});
