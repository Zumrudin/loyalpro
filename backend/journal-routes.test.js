'use strict';
jest.mock('./services/journal-access', () => ({
  ...jest.requireActual('./services/journal-access'), getJournalAccess: jest.fn(), listJournalStaff: jest.fn(),
}));
const journalPolicy = require('./services/journal-access');
jest.mock('./services/appointment-access', () => ({
  ...jest.requireActual('./services/appointment-access'), getAppointmentAccess: jest.fn(),
}));
jest.mock('./services/abonement-access', () => ({ getAbonementAccess: jest.fn() }));
const passes = require('./services/abonement-access');
jest.mock('./services/certificate-access', () => ({ getCertificateAccess: jest.fn() }));
const certificateAccess = require('./services/certificate-access');
jest.mock('./services/resource-limits', () => ({ consumeRate: jest.fn() }));
const resourceLimits = require('./services/resource-limits');
const appointment = require('./services/appointment-access');

jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./services/journal/payments', () => ({options:jest.fn(),pay:jest.fn(),review:jest.fn(),parse:jest.fn(v=>v)}));
jest.mock('./services/journal/payments-local', () => ({localPaymentOptions:jest.fn(), loadContext:jest.fn(), localOptions:jest.fn()}));
jest.mock('./services/journal', () => ({ day: jest.fn(), week: jest.fn(), detail: jest.fn(), slots: jest.fn(), mutate: jest.fn(), pending: jest.fn(), review: jest.fn() }));
jest.mock('./services/journal/staff-schedule', () => ({ ...jest.requireActual('./services/journal/staff-schedule'), enqueue: jest.fn(), changes: jest.fn(), recover: jest.fn() }));
jest.mock('./services/journal/month', () => ({ month: jest.fn() }));
jest.mock('./services/journal/day-summary', () => ({ load: jest.fn() }));
jest.mock('./services/journal/history', () => ({ load: jest.fn() }));
jest.mock('./services/journal/client-summary', () => ({ summary: jest.fn() }));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({}),
}));
const service = require('./services/journal');
const router = require('./routes/journal');
function call(method, url, { user = { role: 'owner', salonId: 3, userId: 4 }, query = {}, body } = {}) {
  return new Promise(resolve => {
    const res = { statusCode: 200, headers: {}, set(k,v) { this.headers[k]=v; return this; }, status(n) { this.statusCode = n; return this; }, json(body) { resolve({ status: this.statusCode, body, headers: this.headers }); } };
    router.handle({ method, url, query, body, headers: {}, __user: user }, res, () => resolve({ status: 404 }));
  });
}
beforeEach(() => { jest.clearAllMocks();
  certificateAccess.getCertificateAccess.mockResolvedValue({});
  // Existing role tests assume calendar access has already been granted.
  journalPolicy.getJournalAccess.mockImplementation(async ({role}) => ({
    ...journalPolicy.defaults('admin'), editSchedule: ['admin','owner'].includes(role), moveRecord: role !== 'specialist',
  }));
  passes.getAbonementAccess.mockImplementation(async ({role}) => role === 'specialist' ? {} :
    { redeemAbonement: true, undoAbonement: true });
  appointment.getAppointmentAccess.mockImplementation(async ({ role }) =>
    Object.fromEntries(Object.keys(appointment.labels).map(k => [k, appointment.roleActions(role).includes(k)])));
});
test.each(['unknown'])('rejects %s on reads and writes', async role => {
  expect((await call('GET', '/day', { user: { role } })).status).toBe(403);
  expect((await call('POST', '/create', { user: { role } })).status).toBe(403);
  expect(service.day).not.toHaveBeenCalled(); expect(service.mutate).not.toHaveBeenCalled();
});
test.each(['specialist','admin_cashier'])('%s can read the journal with role capabilities', async role => {
  service.day.mockResolvedValue({ records: [] });
  const result = await call('GET', '/day', { user: { role, salonId: 3 }, query: { date: '2030-04-01' } });
  expect(result.status).toBe(200);
  expect(result.body.capabilities).toMatchObject({ canEdit: role === 'admin_cashier', canViewPhones: role === 'admin_cashier' });
  expect(service.day).toHaveBeenCalledWith(3, '2030-04-01');
});
test('specialist writes are denied before draft parsing or integration', async () => {
  expect((await call('POST', '/create', { user: { role: 'specialist', salonId: 3 }, body: { role: 'owner' } })).status).toBe(403);
  expect(service.mutate).not.toHaveBeenCalled();
});
test('requires auth', async () => expect((await call('GET', '/day', { user: null })).status).toBe(401));
test('day summary scopes by JWT, validates date, restricts role, and sanitizes errors', async () => {
  const summary = require('./services/journal/day-summary');
  summary.load.mockResolvedValue({date:'2030-04-02',total:0,clientCount:0});
  const query = {date:'2030-04-02',salonId:99};
  const result = await call('GET','/day-summary',{query});
  expect(result.status).toBe(200);
  expect(result.headers['Cache-Control']).toBe('no-store');
  expect(summary.load).toHaveBeenCalledWith(3,'2030-04-02');
  summary.load.mockClear();
  expect((await call('GET','/day-summary',{query:{date:'2030-02-30'}})).status).toBe(400);
  expect((await call('GET','/day-summary',{query,user:null})).status).toBe(401);
  expect(summary.load).not.toHaveBeenCalled();
  expect((await call('GET','/day-summary',{query,user:{role:'specialist',salonId:3}})).status).toBe(200);
  expect(summary.load).toHaveBeenCalledWith(3,'2030-04-02');
  summary.load.mockRejectedValue(new Error('synthetic-private-error'));
  const failed = await call('GET','/day-summary',{query});
  expect(failed.status).toBe(502);
  expect(JSON.stringify(failed)).not.toContain('synthetic-private-error');
});
test('tenant comes from JWT; responses are not cacheable', async () => {
  service.day.mockResolvedValue({ records: [] });
  const res = await call('GET', '/day', { query: { date: '2030-04-01', salonId: 999 } });
  expect(res.status).toBe(200); expect(res.headers['Cache-Control']).toBe('no-store');
  expect(service.day).toHaveBeenCalledWith(3, '2030-04-01');
});
test('invalid date and identifiers do not call integration', async () => {
  expect((await call('GET', '/day', { query: { date: '2030-02-30' } })).status).toBe(400);
  expect((await call('GET', '/records/nope')).status).toBe(400);
  expect(service.day).not.toHaveBeenCalled(); expect(service.detail).not.toHaveBeenCalled();
});
test('upstream error is sanitized', async () => {
  service.day.mockRejectedValue(new Error('synthetic-sensitive-value'));
  const res = await call('GET', '/day', { query: { date: '2030-04-01' } });
  expect(res.status).toBe(502); expect(JSON.stringify(res)).not.toContain('synthetic-sensitive-value');
});
test.each(['confirm','cancel','move','create'])('legacy %s never calls the YClients mutation service', async action => {
  expect((await call('POST', '/' + action, { body: {} })).status).toBe(410);
  expect(service.mutate).not.toHaveBeenCalled();
});

test('old review, dispatch and retry endpoints do not act on saved packages', async () => {
  const body = { operationId: '12345678-1234-4123-8123-123456789012', checkedInYclients: true, salonId: 99 };
  expect((await call('POST', '/operations/review', { user: { role: 'admin', salonId: 3 }, body })).status).toBe(403);
  for (const [method, path] of [['GET', '/operations/pending'], ['POST', '/operations/review'], ['POST', '/payments/review'],
    ['GET', '/dispatch/summary'], ['GET', '/dispatch/preview'], ['GET', '/dispatch/1'], ['POST', '/dispatch'],
    ['POST', '/sessions/1/retry'], ['POST', '/sessions/1/dismiss'],
    ['GET', '/staff-schedule/changes'], ['POST', '/staff-schedule/1/dismiss'], ['POST', '/staff-schedule/1/retry']]) {
    expect(await call(method, path, { body })).toMatchObject({ status: 410, body: { code: 'journal_sync_disabled' } });
  }
  expect(service.pending).not.toHaveBeenCalled();
  expect(service.review).not.toHaveBeenCalled();
  expect(schedule.changes).not.toHaveBeenCalled();
  expect(schedule.recover).not.toHaveBeenCalled();
});

test('payment endpoints require role and derive tenant/user from authorization', async () => {
 const payments=require('./services/journal/payments');
 expect((await call('GET','/payments/8',{user:{role:'specialist'}})).status).toBe(403);
 expect((await call('POST','/payments/review',{user:{role:'admin'}})).status).toBe(403);
 expect((await call('POST','/payments',{body:{salonId:999,userId:999}})).status).toBe(410);
 expect(payments.pay).not.toHaveBeenCalled();
 await call('GET','/payments/8');expect(require('./services/journal/payments-local').localPaymentOptions).toHaveBeenCalledWith(3,8,true,true,undefined,{});
});

test('payment form ?local=1 reads the local loader, accepts queued negative ids', async () => {
 const payments=require('./services/journal/payments');
 const local=require('./services/journal/payments-local');
 local.localPaymentOptions.mockResolvedValue({local:true});
 expect((await call('GET','/payments/-7',{query:{local:'1'}})).body).toEqual({local:true,capabilities:{canEdit:true,canViewPhones:true,canUseClientTools:true,canManageSchedule:true}});
 expect(local.localPaymentOptions).toHaveBeenCalledWith(3,-7,true,true,undefined,{});
 expect(payments.options).not.toHaveBeenCalled();
 expect((await call('GET','/payments/-7')).status).toBe(200);
 expect((await call('GET','/payments/0',{query:{local:'1'}})).status).toBe(400);
});

test('week and month: validated input, tenant from JWT', async () => {
  const month = require('./services/journal/month');
  service.week.mockResolvedValue({ days: [] }); month.month.mockResolvedValue({ days: [] });
  expect((await call('GET', '/week', { query: { date: '2030-04-01', staffId: '5', salonId: 99 } })).status).toBe(200);
  expect(service.week).toHaveBeenCalledWith(3, '2030-04-01', 5);
  expect((await call('GET', '/week', { query: { date: '2030-04-01' } })).status).toBe(200);
  expect(service.week).toHaveBeenLastCalledWith(3, '2030-04-01', null);
  expect((await call('GET', '/week', { query: { date: 'x' } })).status).toBe(400);
  expect((await call('GET', '/month', { query: { month: '2030-04' } })).status).toBe(200);
  expect(month.month).toHaveBeenCalledWith(3, '2030-04');
  expect((await call('GET', '/week', { user: { role: 'specialist', salonId: 3 }, query: { date: '2030-04-01' } })).status).toBe(200);
});

test('record history: id validated, tenant from JWT', async () => {
  const history = require('./services/journal/history');
  history.load.mockResolvedValue({ recordId: 8, events: [] });
  expect((await call('GET', '/records/8/history')).status).toBe(200);
  expect(history.load).toHaveBeenCalledWith(3, 8);
  expect((await call('GET', '/records/-4/history')).status).toBe(200);
  expect(history.load).toHaveBeenLastCalledWith(3, -4);
  expect((await call('GET', '/records/abc/history')).status).toBe(400);
});

test('record history denies anonymous, permits specialist read, and ignores a requested tenant', async () => {
  const history = require('./services/journal/history');
  history.load.mockResolvedValue({ recordId: 8, events: [] });
  expect((await call('GET', '/records/8/history', { user: null })).status).toBe(401);
  expect(history.load).not.toHaveBeenCalled();
  expect((await call('GET', '/records/8/history', { user: { role: 'specialist', salonId: 3 } })).status).toBe(200);
  expect(history.load).toHaveBeenCalledWith(3, 8);
  expect((await call('GET', '/records/8/history', { query: { salonId: 999 } })).status).toBe(200);
  expect(history.load).toHaveBeenCalledWith(3, 8);
});

test('client summary: tenant from JWT, query passed as is (validated in the module)', async () => {
  const cs = require('./services/journal/client-summary');
  cs.summary.mockResolvedValue({ name: 'A' });
  const res = await call('GET', '/clients/summary', { query: { ycClientId: 7, salonId: 99 } });
  expect(res.status).toBe(200); expect(res.headers['Cache-Control']).toBe('no-store');
  expect(cs.summary).toHaveBeenCalledWith(3, expect.objectContaining({ ycClientId: 7 }), { localPasses: true });
  passes.getAbonementAccess.mockResolvedValueOnce({});
  const cashier = await call('GET', '/clients/summary', {
    user: { role: 'admin_cashier', salonId: 3 }, query: { ycClientId: 7, localPasses: true }
  });
  expect(cashier.status).toBe(200);
  expect(cs.summary).toHaveBeenLastCalledWith(3, expect.anything(), { localPasses: false });
});

const schedule = require('./services/journal/staff-schedule');
test('split shift validates breaks at the route and keeps the authenticated tenant', async () => {
  const body = {sessionId:'12345678-1234-4123-8123-123456789012',staffId:5,date:'2030-04-02',action:'add',
    start:'10:00',end:'22:00',breaks:[{start:'13:00',end:'14:00'}],salonId:99,userId:99};
  expect((await call('POST','/staff-schedule',{body})).status).toBe(200);
  expect(schedule.enqueue).toHaveBeenCalledWith(3,4,expect.objectContaining({breaks:[{start:'13:00',end:'14:00'}]}));
  expect(schedule.enqueue.mock.calls[0][2]).not.toHaveProperty('salonId');
  schedule.enqueue.mockClear();
  expect((await call('POST','/staff-schedule',{body:{...body,breaks:[{start:'09:00',end:'14:00'}]}})).status).toBe(400);
  expect(schedule.enqueue).not.toHaveBeenCalled();
});
test('schedule mutations derive tenant/user from auth', async () => {
  const body = { sessionId:'12345678-1234-4123-8123-123456789012', staffId:5, date:'2030-04-01', action:'remove', salonId:99, userId:99 };
  expect((await call('POST','/staff-schedule',{body})).status).toBe(200);
  expect(schedule.enqueue).toHaveBeenCalledWith(3,4,expect.not.objectContaining({salonId:99}));
});
test('schedule endpoints reject missing auth, other roles, invalid dates and IDs', async () => {
  for (const [method,url] of [['POST','/staff-schedule'],['GET','/staff-schedule/changes'],['POST','/staff-schedule/21/retry']]) {
    expect((await call(method,url,{user:null})).status).toBe(401);
    expect((await call(method,url,{user:{role:'specialist'}})).status).toBe(403);
  }
  expect((await call('POST','/staff-schedule',{body:{sessionId:'12345678-1234-4123-8123-123456789012',staffId:5,date:'2030-02-30',action:'remove'}})).status).toBe(400);
  expect((await call('POST','/staff-schedule/invalid/dismiss')).status).toBe(410);
  expect(schedule.enqueue).not.toHaveBeenCalled(); expect(schedule.recover).not.toHaveBeenCalled();
});

describe('назначенные права в окне записи специалиста', () => {
  const user = { role: 'specialist', salonId: 3, userId: 4 };
  const granted = { editComposition: false, editPrice: true, editDiscount: false, viewPhone: false };
  const body = {
    sessionId: '01234567-abcd-4123-a012-345678912345', recordId: 8,
    edit: { servicesVersion: 'a'.repeat(64), lines: [{ serviceId: 99, quantity: 1, unitPrice: 80, discount: 0 }] },
  };
  const sessions = require('./services/journal/sessions');
  beforeEach(() => {
    appointment.getAppointmentAccess.mockResolvedValue(granted);
    jest.spyOn(sessions, 'validate').mockResolvedValue({ options: { accounts: ['private'] }, overlay: { services: [] } });
    jest.spyOn(sessions, 'enqueue').mockResolvedValue({ recordId: 8, outboxId: 6, status: 'queued' });
  });
  afterEach(() => jest.restoreAllMocks());
  test('phone grant applies to the card without granting journal edits or client tools', async () => {
    service.detail.mockResolvedValue({ id: 8, clientPhone: 'private-test-field' });
    expect((await call('GET', '/records/8', { user })).body).not.toHaveProperty('clientPhone');
    appointment.getAppointmentAccess.mockResolvedValue({ ...granted, viewPhone: true });
    const res = await call('GET', '/records/8', { user });
    expect(res.body).toMatchObject({ clientPhone: 'private-test-field', capabilities: {
      canEdit: false, canUseClientTools: false, canViewPhones: true,
    } });
    expect((await call('GET', '/clients/summary', { user })).status).toBe(403);
  });
  test('validates and saves only service lines using the authenticated employee and salon', async () => {
    const preview = await call('POST', '/sessions/validate', { user, body });
    expect(preview.status).toBe(200);
    expect(preview.body).toEqual({ ok: true, capabilities: expect.objectContaining({ canEdit: false, canViewPhones: false }) });
    expect((await call('POST', '/sessions', { user, body })).status).toBe(200);
    expect(sessions.enqueue).toHaveBeenCalledWith(3, 4, expect.objectContaining({ recordId: 8 }), granted);
    appointment.getAppointmentAccess.mockResolvedValue({ ...granted, editPrice: false });
    expect((await call('POST', '/sessions', { user, body })).status).toBe(403);
    expect(sessions.enqueue).toHaveBeenCalledTimes(1);
  });
  test.each([
    { edit: { lines: body.edit.lines } }, { status: 'confirm' }, { create: {} }, { move: {} }, { removePayments: [] }, { payments: [] }, { dropPayments: [] },
    { salonId: 77 }, { appointmentAccess: granted }, { edit: { ...body.edit, notifyClient: false } },
    { edit: { ...body.edit, attendance: 1 } }, { edit: { ...body.edit, client: {} } },
    { edit: { lines: [{ ...body.edit.lines[0], attendance: 1 }] } },
  ])('rejects mixed or out-of-scope packages before validation and enqueue', async extra => {
    for (const url of ['/sessions/validate', '/sessions']) {
      expect((await call('POST', url, { user, body: { ...body, ...extra } })).status).toBe(403);
    }
    expect(sessions.validate).not.toHaveBeenCalled();
    expect(sessions.enqueue).not.toHaveBeenCalled();
  });
});


test('phone masking preserves the generated service revision for subsequent edits', async () => {
  const servicesVersion = 'a'.repeat(51) + '123456789012' + 'b';
  service.detail.mockResolvedValue({ id: 8, servicesVersion, comment: '123456789012' });
  appointment.getAppointmentAccess.mockResolvedValue({ editComposition: true, viewPhone: false });
  const result = await call('GET', '/records/8', { user: { role: 'specialist', salonId: 3, userId: 4 } });
  expect(result.body.servicesVersion).toBe(servicesVersion);
  expect(result.body.comment).not.toContain('123456789012');
});
test('cashier requests move slots for a queued booking in their salon', async () => {
  service.slots.mockResolvedValue({ slots: ['10:00'], duration: 30 });
  const result = await call('GET', '/slots', { user: { role: 'admin_cashier', salonId: 3 },
    query: { date: '2030-04-01', staffId: '2', recordId: '-8' } });
  expect(result.status).toBe(200);
  expect(service.slots).toHaveBeenCalledWith(3, { date: '2030-04-01', staffId: 2, recordId: -8 });
});
test('slots use the authenticated salon and validate explicit equipment selections', async () => {
  service.slots.mockResolvedValue({ slots: [] });
  const slots = resourceInstanceIds => call('GET', '/slots', { user: { role: 'admin', salonId: 3 },
    query: { date: '2030-04-01', staffId: '2', serviceIds: '1', salonId: '99', resourceInstanceIds } });
  expect((await slots('12,13')).status).toBe(200);
  expect(service.slots).toHaveBeenCalledWith(3, expect.objectContaining({ resourceInstanceIds: [12, 13] }));
  expect((await slots('')).status).toBe(200);
  expect(service.slots).toHaveBeenLastCalledWith(3, expect.objectContaining({ resourceInstanceIds: [] }));
  expect((await slots('12,,13')).status).toBe(400);
  expect(service.slots).toHaveBeenCalledTimes(2);
});

test('create slot lookup validates manual duration and break and uses the authenticated salon', async () => {
  const query = { date: '2030-04-01', staffId: '5', serviceIds: '1', duration_minutes: '30', technicalBreak: '300', salonId: '99' };
  expect((await call('GET', '/slots', { query })).status).toBe(200);
  expect(service.slots).toHaveBeenCalledWith(3, expect.objectContaining({ durationOverride: 30, technicalBreak: 300 }));
  expect((await call('GET', '/slots', { query: { ...query, duration_minutes: ['30'] } })).status).toBe(400);
  expect((await call('GET', '/slots', { query: { ...query, technicalBreak: 'bad' } })).status).toBe(400);
  expect(service.slots).toHaveBeenCalledTimes(1);
});

test.each(['admin_cashier','admin'])('%s pass actions are independent and checked again on save',async role=>{
  const local=require('./services/journal/payments-local');
  local.localPaymentOptions.mockResolvedValue({local:true});
  const user={role,salonId:3,userId:2};
  const forged={role:'owner',salonId:9,redeemAbonement:true,undoAbonement:true};
  appointment.getAppointmentAccess.mockResolvedValue({editDiscount:false});
  for (const [redeemAbonement,undoAbonement] of [[true,true],[false,true],[true,false],[false,false]]) {
    passes.getAbonementAccess.mockResolvedValue({redeemAbonement,undoAbonement});
    await call('GET','/payments/8',{user,query:forged});
    expect(local.localPaymentOptions).toHaveBeenLastCalledWith(3,8,redeemAbonement,undoAbonement,undefined,{});
    for(const path of ['/sessions','/sessions/validate']){
      for(const [key,allowed] of [['abonements',redeemAbonement],['removeAbonements',undoAbonement]]){
        if(!allowed) expect((await call('POST',path,{user,query:forged,body:{...forged,[key]:[{}]}})).status).toBe(403);
      }
    }
    expect(passes.getAbonementAccess).toHaveBeenLastCalledWith(user);
  }
});

test('certificate lookup checks independent permissions and rate limit before loading the visit', async () => {
  const local = require('./services/journal/payments-local');
  const user = { role: 'admin_cashier', salonId: 3, userId: 4 };
  const path = '/payments/8/certificates';
  expect((await call('POST', path, { user, body: { code: 'TEST01' } })).status).toBe(403);
  expect((await call('POST', path, { user: { ...user, role: 'specialist' }, body: {} })).status).toBe(403);
  expect(resourceLimits.consumeRate).not.toHaveBeenCalled();
  certificateAccess.getCertificateAccess.mockResolvedValue({ viewCertificates: true, redeemCertificate: true });
  expect((await call('POST', path, { user, body: {} })).status).toBe(403);
  certificateAccess.getCertificateAccess.mockResolvedValue({ viewCertificates: true, redeemCertificate: true, redeemCertificateWithoutCode: true });
  expect((await call('POST', path, { user, body: { id: 21 } })).status).toBe(403);
  expect(resourceLimits.consumeRate).not.toHaveBeenCalled();
  resourceLimits.consumeRate.mockResolvedValue(false);
  expect((await call('POST', path, { user, body: { code: 'TEST01' } })).status).toBe(429);
  expect(resourceLimits.consumeRate).toHaveBeenCalledWith('certificate_code', '3:4', 60, 60);
  expect(local.loadContext).not.toHaveBeenCalled();
});

describe('comment permissions', () => {
  const user = { role: 'specialist', salonId: 3, userId: 4 };
  afterEach(() => jest.restoreAllMocks());
  test('specialist comment grant cannot change status, remove comments or access arbitrary clients', async () => {
    const sessions = require('./services/journal/sessions');
    const enqueue = jest.spyOn(sessions, 'enqueue').mockResolvedValue({ recordId: 8 });
    appointment.getAppointmentAccess.mockResolvedValue({ addRecordComment: true });
    const post = edit => call('POST', '/sessions', { user, body: {
      sessionId: '01234567-abcd-4123-a012-345678912345', recordId: 8, edit,
    } });
    expect((await post({ appendComment: 'A' })).status).toBe(200);
    expect(enqueue).toHaveBeenCalledWith(3, 4, expect.anything(), expect.objectContaining({ commentUser: 4 }));
    expect((await post({ appendComment: 'A', attendance: 1 })).status).toBe(403);
    expect((await post({ removeComment: '1' })).status).toBe(403);
    expect((await call('GET', '/records/8/comments', { user })).status).toBe(403);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
  test('history grants are independent and the client comes from the accessible record', async () => {
    const card = require('./services/journal/card-comments');
    const summary = require('./services/journal/client-summary');
    summary.resolveClient = jest.fn().mockResolvedValue({ client: { id: 5 } });
    service.detail.mockResolvedValue({ id: 8, ycClientId: 6 });
    const remove = jest.spyOn(card, 'remove').mockResolvedValue({ ok: true });
    appointment.getAppointmentAccess.mockResolvedValue({ deleteOwnHistoryComment: true });
    const body = { salonId: 99, clientId: 99, userId: 99, expectedClientId: 5 };
    expect((await call('POST', '/records/8/comments/1/remove', { user, body: { expectedClientId: 7 } })).status).toBe(409);
    expect((await call('POST', '/records/8/comments', { user, body })).status).toBe(403);
    expect((await call('POST', '/clients/5/comments/1/remove', { user, body })).status).toBe(403);
    expect((await call('POST', '/records/8/comments/1/remove', { user, body })).status).toBe(200);
    expect(remove).toHaveBeenCalledWith(3, 5, 4, '1');
    expect(summary.resolveClient).toHaveBeenCalledWith(3, { ycClientId: 6 });
    appointment.getAppointmentAccess.mockResolvedValue({ addHistoryComment: true });
    expect((await call('POST', '/records/8/comments/1/remove', { user, body })).status).toBe(403);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('schedule grid', () => {
  const grid = require('./services/journal/schedule-grid');
  const user = { role: 'specialist', salonId: 3 };
  const query = { from: '2030-01-01', to: '2030-01-31', salonId: 99 };
  afterEach(() => jest.restoreAllMocks());
  test.each([false, true])('read access is independent of editSchedule=%s', async editSchedule => {
    journalPolicy.getJournalAccess.mockResolvedValueOnce({ ...journalPolicy.defaults('admin'), editSchedule, showStats: false });
    const baseVersion = 'a'.repeat(54) + '1'.repeat(10);
    const load = jest.spyOn(grid, 'load').mockResolvedValue({ staff: [{ days: [{ baseVersion }] }] });
    const result = await call('GET', '/staff-schedule', { user, query });
    expect(result.status).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    expect(load).toHaveBeenCalledWith(3, query, expect.objectContaining({ limited: false }), false, editSchedule);
    expect(result.body.capabilities).toEqual({ canManageSchedule: editSchedule, canOpenJournal:true });
    expect(result.body.staff[0].days[0].baseVersion).toBe(baseVersion);
  });
  test('closed journal and anonymous reads cannot access shifts', async () => {
    journalPolicy.getJournalAccess.mockResolvedValueOnce(journalPolicy.defaults('specialist'));
    const load = jest.spyOn(grid, 'load');
    expect((await call('GET', '/staff-schedule', { user, query })).status).toBe(403);
    expect((await call('GET', '/staff-schedule', { user: null, query })).status).toBe(401);
    expect(load).not.toHaveBeenCalled();
  });
});

test('cashier defaults allow shifts from today without granting records, stats or dispatch', async () => {
  const user = { role: 'admin_cashier', salonId: 3, userId: 7 };
  journalPolicy.getJournalAccess.mockImplementation(async () => journalPolicy.defaults(user.role));
  const grid = jest.spyOn(require('./services/journal/schedule-grid'), 'load').mockResolvedValue({staff:[]});
  try {
    expect((await call('GET', '/staff-schedule', { user })).status).toBe(200);
    expect(grid).toHaveBeenCalledWith(3, {}, expect.objectContaining({ limited:true }), false, true);
    const body = { sessionId:'12345678-1234-4123-8123-123456789012', action:'remove', staffId:5, date:'2099-01-01' };
    expect((await call('POST', '/staff-schedule', { user, body })).status).toBe(200);
    expect((await call('POST', '/staff-schedule', { user, body:{...body,date:'2001-01-01'} })).status).toBe(403);
    expect(schedule.enqueue).toHaveBeenCalledTimes(1);
    for (const url of ['/day', '/staff-schedule/changes', '/dispatch/summary', '/records/1']) {
      expect((await call('GET', url, { user })).status).toBe(403);
    }
    journalPolicy.getJournalAccess.mockResolvedValue({ ...journalPolicy.defaults('admin'), viewSchedule:false, editSchedule:false });
    expect((await call('GET', '/staff-schedule', { user })).status).toBe(403);
    expect((await call('POST', '/staff-schedule', { user, body })).status).toBe(403);
  } finally { grid.mockRestore(); }
});
