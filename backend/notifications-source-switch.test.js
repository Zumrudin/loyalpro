'use strict';

const mockQuery = jest.fn();
jest.mock('./services/care/enroll',()=>({handleRecordEvent:jest.fn()}));
jest.mock('./services/reminders/enroll',()=>({handleRecordEvent:jest.fn(),handleAttribution:jest.fn()}));
jest.mock('./db', () => ({
  db: { oneOrNone: jest.fn(async () => null), query: jest.fn(), any: jest.fn() },
  withTransaction: fn => fn({query:mockQuery}),
}));
jest.mock('./logger', () => ({createLogger:()=>({info:jest.fn(),warn:jest.fn(),error:jest.fn()})}));
jest.mock('./utils/salon-names',()=>({load:async()=>null}));
jest.mock('./services/notifications/local-events',()=>({future:jest.fn()}));
const { future } = require('./services/notifications/local-events');
const { preview, switchSource, changeMode } = require('./services/notifications/source-switch');
const { processNext } = require('./services/notifications/local-consumer');
const { handleRecordEvent } = require('./services/notifications/enroll');
const {db} = require('./db');
const now = Date.parse('2026-12-30T12:00:00+03:00');
const visit = new Date(now+48*3600000);
const raw = {id:42,datetime:visit.toISOString(),client:{phone:'7'+'0'.repeat(10)},services:[]};
const rule = {id:10,trigger_type:'visit_reminder',hours_before:24,conditions:{logic:'and',items:[]},message_template:''};
const pending = {id:1,rule_id:10,trigger_type:'visit_reminder',yclients_record_id:42,visit_datetime:visit,
  scheduled_at:new Date(now+24*3600000),status:'pending',phone:raw.client.phone};
const cfg = {mode:'live',event_source:'yclients',source_version:1};
const local = {...cfg,event_source:'loyalpro',source_version:2};
const calls = pattern => mockQuery.mock.calls.filter(([sql])=>pattern.test(sql));
const writes = () => calls(/^\s*(INSERT|UPDATE|DELETE)/);
function setup({records=[raw],mirror=[raw],jobs=[],settings=cfg,waiting=0,event,links=[]}={}) {
  future.mockResolvedValue(records);
  mockQuery.mockImplementation(async (sql,args=[])=>{
    let rows = [];
    if (/SELECT \* FROM notification_settings/.test(sql)) rows=[settings];
    else if (/FROM salons/.test(sql)) rows=[{id:args[0]}];
    else if (/SELECT raw_payload FROM records/.test(sql)) rows=mirror.map(raw_payload=>({raw_payload}));
    else if (/FROM notification_rules/.test(sql)) rows=[rule];
    else if (/FROM notification_jobs WHERE/.test(sql)) rows=jobs.map(j=>({...j}));
    else if (/SELECT count.*notification_local_events/.test(sql)) rows=[{n:waiting}];
    else if (/SELECT e\.\*/.test(sql)) rows=event?[event]:[];
    else if (/SELECT id, yclients_record_id FROM journal_outbox/.test(sql)) rows=links;
    return {rows,rowCount:1};
  });
}
beforeEach(()=>{jest.clearAllMocks(); jest.spyOn(Date,'now').mockReturnValue(now);});
afterEach(()=>jest.restoreAllMocks());

test('preview is read-only and counts a missing reminder without a delivery',async()=>{
  setup();
  expect(await preview(7,'loyalpro')).toMatchObject({future:1,missing:1,kept:0,conflicts:0});
  expect(writes()).toHaveLength(0);
});
test('switch seeds state, only schedules missing reminders, audit has no patient fields',async()=>{
  setup({records:[raw,{...raw,id:-6,staff_id:8}],jobs:[pending]});
  expect(await switchSource(7,'loyalpro',1,5)).toMatchObject({kept:1,missing:1,source_version:2,event_source:'loyalpro'});
  expect(calls(/INSERT INTO notification_record_state/)).toHaveLength(2);
  const inserts = calls(/INSERT INTO notification_jobs/);
  expect(inserts).toHaveLength(1);
  expect(inserts[0][1].slice(14)).toEqual(['loyalpro',2]);
  expect(inserts[0][1][4]).toBe(-6);
  const audit = calls(/INSERT INTO notification_source_history/)[0][1];
  expect(audit.slice(0,5)).toEqual([7,5,'yclients','loyalpro',2]);
  expect(audit[5]).not.toContain(raw.client.phone);
});
test.each(['sent','failed','shadow','cancelled'])('does not replay %s after ID link or a second switch',async status=>{
  setup({jobs:[{...pending,status,channel_used:'max',yclients_record_id:-9}],links:[{id:9,yclients_record_id:42}]});
  expect(await switchSource(7,'loyalpro',1,5)).toMatchObject({missing:0});
  expect(calls(/INSERT INTO notification_jobs/)).toHaveLength(0);
});
test.each([[], [{...raw,id:-4}]])('external source cannot be reactivated',async (...records)=>{
  setup({settings:local,records});
  expect(() => switchSource(7,'yclients',2,5)).toThrow('notification_source_conflict');
  expect(calls(/UPDATE notification_settings/)).toHaveLength(0);
});
test.each([{waiting:1},{jobs:[{...pending,status:'sent'}]},{settings:local}])('incomplete processing or stale version cannot switch', async options=>{
  setup(options);
  await expect(switchSource(7,'loyalpro',1,5)).rejects.toMatchObject({status:409});
  expect(calls(/UPDATE notification_settings/)).toHaveLength(0);
});
test('off suppresses queued actions without creating new jobs',async()=>{
  setup();
  await changeMode(7,'live','off',async()=>{});
  expect(calls(/UPDATE notification_local_events/)[0][1]).toEqual([7]);
  expect(calls(/INSERT INTO notification_jobs/)).toHaveLength(0);
});
test('YC webhook is inert in local mode, including state changes',async()=>{
  db.oneOrNone.mockResolvedValueOnce(local);
  await handleRecordEvent({id:7},{status:'create',data:raw});
  expect(db.query).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
});
test.each([true,false])('local change processes under the correct source version (%s)',async active=>{
  setup({settings:local,event:{salon_id:7,outbox_id:8,source_version:active?2:1,snapshot:{status:'create',data:{...raw,id:-8}}}});
  expect(await processNext()).toBe(true);
  expect(calls(/INSERT INTO notification_jobs/)).toHaveLength(active?1:0);
  expect(calls(/UPDATE notification_local_events SET processed_at/)[0][1]).toEqual([7,8]);
});
test('label in a local snapshot suppresses creation and cancels pending before delivery',async()=>{
  setup({settings:local,event:{salon_id:7,outbox_id:8,source_version:2,snapshot:{status:'create',data:{...raw,id:-8,record_labels:[-1]}}}});
  await processNext();
  expect(calls(/INSERT INTO notification_jobs/)[0][1][9]).toBe('skipped');
  expect(calls(/UPDATE notification_jobs SET status='cancelled'/)[0][1].slice(0,2)).toEqual([7,-8]);
});
test('unlinked potential duplicate across sources is a conflict, never silently merged',async()=>{
  setup({records:[raw,{...raw,id:-8}]});
  expect(await preview(7,'loyalpro')).toMatchObject({conflicts:1});
  await expect(switchSource(7,'loyalpro',1,5)).rejects.toMatchObject({status:409});
  expect(calls(/INSERT INTO notification_jobs/)).toHaveLength(0);
});
test('failed event is retried and remains unprocessed',async()=>{
  setup({settings:local,event:{salon_id:7,outbox_id:8,source_version:2,snapshot:{status:'create',data:raw}}});
  const run = mockQuery.getMockImplementation();
  mockQuery.mockImplementation((sql,args)=>{
    if (sql.includes('INSERT INTO notification_jobs')) throw new Error('transaction failed');
    return run(sql,args);
  });
  await processNext();
  expect(calls(/UPDATE notification_local_events SET processed_at/)).toHaveLength(0);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('retry_at'),[7,8]);
});
test('migration extends existing tables without a data rewrite or a source switch',()=>{
  const { NOTIFICATION_SOURCE_DDL: ddl } = require('./migrations');
  expect(ddl).toMatch(/ALTER COLUMN event_source SET DEFAULT 'loyalpro'/);
  expect(ddl).toMatch(/PRIMARY KEY\(salon_id,outbox_id\)/);
  expect(ddl).toMatch(/UNIQUE\(salon_id,source_version\)/);
  expect(ddl).not.toMatch(/\b(DROP|TRUNCATE|UPDATE)\b/i);
  for (const change of ddl.matchAll(/(?:ADD COLUMN|CREATE TABLE|CREATE INDEX) ([^\n]+)/g)) {
    expect(change[1]).toMatch(/^IF NOT EXISTS/);
  }
});

test('post-visit rules run on the consumer connection even with appointment notifications off',async()=>{
  const snapshot = {postVisit:true,status:'update',data:{id:-8,attendance:1}};
  setup({settings:{...local,mode:'off'},event:{salon_id:7,outbox_id:8,source_version:0,snapshot}});
  await processNext();
  const care = require('./services/care/enroll');
  const reminders = require('./services/reminders/enroll');
  for (const run of [care.handleRecordEvent, reminders.handleRecordEvent, reminders.handleAttribution]) {
    expect(run).toHaveBeenCalledWith({id:7}, snapshot, {db:expect.objectContaining({query:expect.any(Function)})});
  }
  expect(calls(/INSERT INTO notification_jobs/)).toHaveLength(0);
  expect(calls(/UPDATE notification_local_events SET processed_at/)).toHaveLength(1);
});
test('failed post-visit enrollment retries without acknowledging the change',async()=>{
  const snapshot = {postVisit:true,status:'delete',data:{id:-8,deleted:true}};
  setup({event:{salon_id:7,outbox_id:8,source_version:0,snapshot}});
  require('./services/care/enroll').handleRecordEvent.mockRejectedValueOnce(new Error('rollback'));
  await processNext();
  expect(calls(/UPDATE notification_local_events SET processed_at/)).toHaveLength(0);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('retry_at'),[7,8]);
});
