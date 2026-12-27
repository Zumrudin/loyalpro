'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret', JOURNAL_LOCAL_FIRST: true, JOURNAL_OUTBOX: true }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, pool: { connect: jest.fn() } }));
jest.mock('./logger', () => {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { createLogger: () => log, __log: log };
});
jest.mock('./services/journal/staff-schedule', () => ({ mutate: jest.fn() }));
jest.mock('./services/journal/index', () => ({ mutate: jest.fn() }));
jest.mock('./services/journal/payments', () => ({ context: jest.fn(), parse: jest.fn(b => ({ ...b })), pay: jest.fn() }));
jest.mock('./services/journal/yclients', () => ({ getRecord: jest.fn() }));
jest.mock('./services/journal/reference-cache', () => ({ learnBonusPercent: jest.fn(async () => {}), storeSchedule: jest.fn(async () => {}) }));
jest.mock('./services/notifications/enroll', () => ({ cancelPending: jest.fn(async () => 1) }));
jest.mock('./services/journal/mirror', () => ({ storeLive: jest.fn(async () => true), markDeleted: jest.fn(async () => true) }));

const { db } = require('./db');
const { __log: log } = require('./logger');
const index = require('./services/journal/index');
const payments = require('./services/journal/payments');
const yc = require('./services/journal/yclients');
const reference = require('./services/journal/reference-cache');
const m = require('./services/journal/model');
const w = require('./services/journal/outbox-worker');
const notifyEnroll = require('./services/notifications/enroll');
const mirror = require('./services/journal/mirror');

const OP = n => `00000000-0000-4000-8000-00000000000${n}`;
const SALON = { id: 3, yclients_company_id: 77 };
const SALE = { state: { items: [] }, payment_methods: [] };
const CREATE_PARAMS = { action: 'create', date: '2030-04-01', time: '10:00', staffId: 5, serviceSource: 'internal', serviceIds: [1], clientName: 'Анна', clientPhone: '79200000000' };

function pkg(steps, over = {}) {
  return { id: 11, salon_id: 3, user_id: 9, yclients_record_id: null, status: 'running', attempts: 1, steps, ...(steps[0]?.kind === 'schedule' ? {schedule_key:'5:2030-04-01',overlay:{kind:'schedule'}} : {}), ...over };
}
const step = (kind, n, params = {}, extra = {}) => ({ kind, opId: OP(n), params, state: 'pending', ...extra });

let calls, writes, attendance;
beforeEach(() => {
  jest.clearAllMocks();
  calls = []; writes = []; attendance = 0;
  db.oneOrNone.mockImplementation(async sql => (/FROM salons/.test(sql) ? SALON : null));
  db.query.mockImplementation(async (sql, args) => { writes.push({ sql, args }); return { rowCount: 0 }; });
  index.mutate.mockImplementation(async (s, u, d) => { calls.push(['mutate', d.action, d]); return d.action === 'create' ? { recordId: 500 } : { recordId: d.recordId }; });
  payments.context.mockImplementation(async (s, recordId) => ({ salon: SALON, record: { id: recordId, attendance }, documentId: 1, sale: SALE, version: 'v'.repeat(64) }));
  payments.pay.mockImplementation(async (s, u, d) => { calls.push(['pay', d.method, d]); if (d.method === 'loyalty_card') attendance = attendance; return { confirmed: true }; });
  yc.getRecord.mockImplementation(async () => ({ id: 500, datetime: 'x', attendance: 0 }));
});
const readsBeforePut = () => yc.getRecord.mock.invocationCallOrder.filter(n => n < (index.mutate.mock.invocationCallOrder[0] ?? Infinity)).length;
const lastWrite = re => [...writes].reverse().find(x => re.test(x.sql));
const stepsOf = wr => JSON.parse(wr.args[1]);

test.each(['create','edit','move','confirm','cancel','delete','pay','remove_payment'])(
  'released legacy %s is ignored before any database or upstream call', async kind => {
    await w.processPackage(pkg([step(kind, 1)], {released_at:new Date()}));
    expect(db.oneOrNone).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(index.mutate).not.toHaveBeenCalled();
    expect(payments.pay).not.toHaveBeenCalled();
    expect(w.LEASE_SQL).toContain('o.schedule_key IS NOT NULL');
  });
describe('classify', () => {
  const J = (status, code, msg = 'x') => new m.JournalError(status, msg, code);
  test.each([
    [J(409, 'uncertain'), 'uncertain'],
    [J(409, 'busy'), 'retry'],
    [J(409, 'slot_taken'), 'fail'],
    [J(409, 'payment_pending'), 'retry'],
    [J(409, 'stale'), 'retry'],
    [J(503, 'invalid'), 'retry'],
    [J(502, 'invalid'), 'retry'],
    [J(409, undefined, 'Документ ещё не готов'), 'retry'],
    [J(409, 'rejected'), 'fail'],
    [J(409, 'payment_disabled'), 'fail'],
    [new Error('timeout'), 'retry'],
    [Object.assign(new Error('x'), { response: { status: 429 } }), 'retry'],
    [Object.assign(new Error('x'), { response: { status: 500 } }), 'retry'],
    [Object.assign(new Error('x'), { status: 503 }), 'retry'],
    [Object.assign(new Error('x'), { response: { status: 404 } }), 'fail'],
    [Object.assign(new Error('x'), { status: 400 }), 'fail'],
  ])('%#', (e, verdict) => expect(w.classify(e)).toBe(verdict));
});

describe('worker loop', () => {
  test('recoverRunning re-queues every running package', async () => {
    await w.recoverRunning();
    expect(writes[0].sql).toBe("UPDATE journal_outbox SET status='queued', updated_at=NOW() WHERE schedule_key IS NOT NULL AND status='running'");
    expect(w.RECOVER_SQL).toBe(writes[0].sql);
  });

  test('LEASE_SQL: one running per salon, per-record order, skip locked', () => {
    expect(w.LEASE_SQL).toMatch(/p\.status='running'/);
    expect(w.LEASE_SQL).toMatch(/e\.id<o\.id/);
    expect(w.LEASE_SQL).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(w.LEASE_SQL).toMatch(/attempts=attempts\+1/);
    expect(w.DELAYS).toEqual([5, 30, 120, 600, 600]);
    expect(w.MAX_ATTEMPTS).toBe(6);
  });

  test('tick processes leased packages until none due, at most 20', async () => {
    let leased = 0;
    db.oneOrNone.mockImplementation(async sql => {
      if (/FROM salons/.test(sql)) return SALON;
      if (sql === w.LEASE_SQL) return leased++ < 3 ? pkg([step('confirm', 1, {}, { state: 'done' })], { id: 100 + leased }) : null;
      return null;
    });
    expect(await w.tick()).toBe(3);
    leased = -100;
    expect(await w.tick()).toBe(20);
  });

  test('overlapping tick is skipped', async () => {
    let release;
    db.query.mockImplementationOnce(() => new Promise(r => { release = r; }));
    const first = w.tick();
    expect(await w.tick()).toBe(0);
    release({ rowCount: 0 });
    await first;
  });
});

describe('staff schedule worker', () => {
  const schedule = require('./services/journal/staff-schedule');
  const params = { staffId:5,date:'2030-04-01',slots:[{from:'09:00',to:'18:00'}],baseVersion:'v' };
  test('schedule step stores draft before mutation and updates cache without record writes', async () => {
    schedule.mutate.mockResolvedValue({schedule:params});
    expect(await w.processPackage(pkg([step('schedule',1,params)],{schedule_key:'5:2030-04-01'}))).toBe('done');
    expect(schedule.mutate).toHaveBeenCalledWith(3,9,expect.objectContaining({...params,operationId:OP(1)}));
    expect(reference.storeSchedule).toHaveBeenCalledWith(3,params);
    expect(index.mutate).not.toHaveBeenCalled(); expect(payments.pay).not.toHaveBeenCalled();
    expect(w.LEASE_SQL).toContain('e.schedule_key=o.schedule_key');
  });
  test('uncertain schedule is failed and never retried automatically', async () => {
    schedule.mutate.mockRejectedValue(new m.JournalError(409,'Check result','uncertain'));
    expect(await w.processPackage(pkg([step('schedule',1,params)]))).toBe('failed');
    expect(reference.storeSchedule).not.toHaveBeenCalled();
    expect(stepsOf(lastWrite(/status='failed'/))[0].state).toBe('uncertain');
  });
});

test('resuming a completed schedule step repairs cache without repeating PUT', async () => {
  const schedule = require('./services/journal/staff-schedule');
  const target = { staffId:5, date:'2030-04-01', slots:[] };
  expect(await w.processPackage(pkg([step('schedule',1,{}, {state:'done',result:{schedule:target}})]))).toBe('done');
  expect(reference.storeSchedule).toHaveBeenCalledWith(3,target);
  expect(schedule.mutate).not.toHaveBeenCalled();
});
