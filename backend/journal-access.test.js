'use strict';
jest.mock('./services/journal-access', () => ({
  ...jest.requireActual('./services/journal-access'), getJournalAccess: jest.fn(), listJournalStaff: jest.fn(),
}));
const journalPolicy = require('./services/journal-access');
jest.mock('./services/abonement-access',()=>({getAbonementAccess:async()=>({})}));
jest.mock('./services/appointment-access', () => ({
  ...jest.requireActual('./services/appointment-access'), getAppointmentAccess: jest.fn(),
}));
const appointment = require('./services/appointment-access');

jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./services/journal', () => ({ day: jest.fn(), week: jest.fn(), detail: jest.fn(), slots: jest.fn(), mutate: jest.fn(), pending: jest.fn(), review: jest.fn() }));
jest.mock('./services/journal/payments', () => ({ options: jest.fn(), pay: jest.fn(), review: jest.fn(), parse: jest.fn(v => v) }));
jest.mock('./services/journal/payments-local', () => ({ localPaymentOptions: jest.fn() }));
jest.mock('./services/journal/sessions', () => ({ enqueue: jest.fn(), validate: jest.fn(), parseSession: jest.fn(v => v), retry: jest.fn(), dismiss: jest.fn() }));
jest.mock('./services/journal/dispatch', () => ({ summary: jest.fn(), preview: jest.fn(), progress: jest.fn(), release: jest.fn() }));
jest.mock('./services/journal/staff-schedule', () => ({ enqueue: jest.fn(), changes: jest.fn(), recover: jest.fn(), parse: jest.fn(v => v) }));
jest.mock('./services/journal/month', () => ({ month: jest.fn() }));
jest.mock('./services/journal/day-summary', () => ({ load: jest.fn() }));
jest.mock('./services/journal/history', () => ({ load: jest.fn() }));
jest.mock('./services/journal/client-summary', () => ({ previous: jest.fn(), search: jest.fn(), summary: jest.fn() }));
jest.mock('./services/journal/visit-history', () => ({ load: jest.fn() }));
jest.mock('./services/journal/client-loyalty', () => ({ load: jest.fn() }));
jest.mock('./middleware/auth', () => ({
  auth: (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({}),
  requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({}),
}));
const access = require('./services/journal/access');
const router = require('./routes/journal');
const service = require('./services/journal');
const sessions = require('./services/journal/sessions');
const payments = require('./services/journal/payments');
function call(method, url, { role = 'specialist', query = {}, body = {}, user } = {}) {
  return new Promise(resolve => {
    const res = { statusCode: 200, set() { return this; }, status(n) { this.statusCode = n; return this; }, json(value) { resolve({ status: this.statusCode, body: value }); } };
    const request = { method, url, path: url.split('?')[0], query, body, headers: {}, __user: user === undefined ? { role, salonId: 3, userId: 4 } : user };
    router.handle(request, res, () => resolve({ status: 404 }));
  });
}
const dto = () => ({
  date: '2030-04-01', records: [{ id: 81, clientId: 42, datetime: '2030-04-01T10:00:00+03:00',
    client: { id: 42, name: 'Синтетический пациент', phone: '70000000001', mobile: '+7 (000) 000-00-02', telephone: '80000000003' },
    raw_payload: { client_phone: '70000000001', nested: [{ phoneNumber: '70000000001', contactPhone: '70000000001', tel: '70000000001' }] },
    comment: 'Связаться: +7 (000) 000-00-01 или 8 000 000 00 02',
    _sync: { errorText: 'Ответ содержит 70000000001', status: 'failed' }, services: [{ id: 9, title: 'Услуга' }],
  }], history: [{ before: { phone: '70000000001' }, after: { comment: 'Телефон 70000000001' } }],
});
beforeEach(() => { jest.clearAllMocks();
  // Existing role tests assume calendar access has already been granted.
  journalPolicy.getJournalAccess.mockImplementation(async ({role}) => ({
    ...journalPolicy.defaults('admin'), editSchedule: ['admin','owner'].includes(role), moveRecord: role !== 'specialist',
  }));
  appointment.getAppointmentAccess.mockImplementation(async ({ role }) =>
    Object.fromEntries(Object.keys(appointment.labels).map(k => [k, appointment.roleActions(role).includes(k)])));
});

test.each(['owner', 'admin', 'admin_cashier'])('%s may edit and see phones', role => {
  expect(access.canEdit(role)).toBe(true);
  expect(access.canViewPhones(role)).toBe(true);
  expect(access.allowed(role, 'GET', '/day')).toBe(true);
  expect(access.allowed(role, 'POST', '/sessions')).toBe(true);
  expect(JSON.stringify(access.present(dto(), role))).toContain('70000000001');
});
test.each(['specialist', 'unknown', undefined])('%s cannot edit or see phones', role => {
  expect(access.canEdit(role)).toBe(false);
  expect(access.canViewPhones(role)).toBe(false);
  expect(access.allowed(role, 'POST', '/sessions')).toBe(false);
});
test.each(['/day', '/week', '/month', '/day-summary', '/records/81', '/records/-7', '/records/81/history', '/records/-7/history'])('specialist can read %s', path => {
  expect(access.allowed('specialist', 'GET', path)).toBe(true);
});
test.each(['/clients/summary', '/clients/visits', '/clients/loyalty', '/slots', '/payments/81', '/operations/pending', '/dispatch/summary', '/dispatch/preview', '/staff-schedule/changes', '/records/81/history/export', '/day/extra'])('specialist cannot read shortcut %s', path => {
  expect(access.allowed('specialist', 'GET', path)).toBe(false);
});
test('unknown role has no journal route access', () => {
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) expect(access.allowed('unknown', method, '/day')).toBe(false);
});
test('specialist DTO removes phone keys and masks phones in nested free text without mutating source', () => {
  const source = dto(), before = JSON.stringify(source);
  const result = access.present(source, 'specialist');
  const output = JSON.stringify(result);
  expect(output).not.toMatch(/70000000001|80000000003|000\) 000|000 000 00/);
  expect(output).toContain('[телефон скрыт]');
  const record = result.records[0];
  expect(record.client).not.toHaveProperty('phone');
  expect(record.client).not.toHaveProperty('mobile');
  expect(record.client).not.toHaveProperty('telephone');
  expect(record.raw_payload).not.toHaveProperty('client_phone');
  expect(record.raw_payload.nested[0]).toEqual({});
  expect(record.services).toEqual([{ id: 9, title: 'Услуга' }]);
  expect(record.id).toBe(81);
  expect(record.datetime).toBe('2030-04-01T10:00:00+03:00');
  expect(JSON.stringify(source)).toBe(before);
});
test('specialist receives redacted day data, server salon and capabilities despite spoofed role', async () => {
  service.day.mockResolvedValue(dto());
  const result = await call('GET', '/day', { query: { date: '2030-04-01', role: 'owner', salonId: 999 }, body: { role: 'owner' } });
  expect(result.status).toBe(200);
  expect(service.day).toHaveBeenCalledWith(3, '2030-04-01');
  expect(JSON.stringify(result.body)).not.toContain('70000000001');
  expect(result.body.capabilities).toMatchObject({ canEdit: false, canViewPhones: false });
});
test.each(['/sessions', '/create', '/cancel', '/confirm', '/payments', '/dispatch', '/sessions/81/retry'])('specialist write %s is denied before service even with spoofed role', async path => {
  const result = await call('POST', path, { query: { role: 'owner' }, body: { role: 'owner', user: { role: 'owner' }, salonId: 999 } });
  expect(result.status).toBe(403);
  for (const fn of [service.mutate, sessions.enqueue, sessions.retry, payments.pay]) expect(fn).not.toHaveBeenCalled();
});
test('cashier can save journal session, with server tenant and author', async () => {
  sessions.enqueue.mockResolvedValue({ outboxId: 9 });
  expect((await call('POST', '/sessions', { role: 'admin_cashier', body: { role: 'owner', salonId: 999, userId: 999 } })).status).toBe(200);
  expect(sessions.enqueue.mock.calls[0].slice(0, 2)).toEqual([3, 4]);
});
test.each(['specialist', 'admin_cashier', 'admin'])('owner-only operations stay forbidden to %s', async role => {
  expect((await call('POST', '/operations/review', { role, body: { checkedInYclients: true, role: 'owner' } })).status).toBe(403);
  expect(service.review).not.toHaveBeenCalled();
});
test('specialist validation error is redacted too', async () => {
  const { JournalError } = require('./services/journal/model');
  service.day.mockRejectedValue(new JournalError(400, 'Связаться +7 (000) 000-00-01', 'synthetic'));
  const result = await call('GET', '/day', { query: { date: '2030-04-01' } });
  expect(result.status).toBe(400);
  expect(JSON.stringify(result.body)).not.toContain('000) 000');
  expect(JSON.stringify(result.body)).toContain('[телефон скрыт]');
});
test('cashier cannot bypass staff schedule management restriction', async () => {
  const schedule = require('./services/journal/staff-schedule');
  expect((await call('POST', '/staff-schedule', { role: 'admin_cashier', body: { role: 'owner' } })).status).toBe(403);
  expect(schedule.enqueue).not.toHaveBeenCalled();
});
test.each(['owner', 'admin', 'admin_cashier', 'specialist'])('capability response accurately describes %s', role => {
  const privileged = role !== 'specialist';
  expect(access.present({}, role).capabilities).toEqual({
    canEdit: privileged, canViewPhones: privileged, canUseClientTools: privileged,
    canManageSchedule: ['owner', 'admin'].includes(role),
  });
});
test('unknown staff cannot read journal even if query advertises owner role', async () => {
  expect((await call('GET', '/day', { role: 'unknown', query: { role: 'owner', date: '2030-04-01' } })).status).toBe(403);
  expect(service.day).not.toHaveBeenCalled();
});
test('phone concatenated with a patient name or messenger label stays private', () => {
  const result = access.present({ clientName: 'Пациент70000000001', comment: 'WhatsApp70000000002' }, 'specialist');
  expect(JSON.stringify(result)).not.toMatch(/7000000000[12]/);
});
test('alternate mobile and tel field spellings are removed recursively', () => {
  const result = access.present({ nested: { mobile_number: '70000000001', contactMobile: '70000000002', telNumber: '70000000003' } }, 'specialist');
  expect(result.nested).toEqual({});
});
test.each([['GET', '/staff-schedule/changes'], ['POST', '/staff-schedule/81/retry'], ['POST', '/staff-schedule/81/dismiss']])('cashier cannot manage schedule through %s %s', async (method, path) => {
  const schedule = require('./services/journal/staff-schedule');
  expect((await call(method, path, { role: 'admin_cashier', query: { role: 'owner' }, body: { role: 'owner' } })).status).toBe(403);
  expect(schedule.changes).not.toHaveBeenCalled();
  expect(schedule.recover).not.toHaveBeenCalled();
});

test('phone permission is read again when opening a card after a calendar view', async () => {
  service.day.mockResolvedValue(dto());
  service.detail.mockResolvedValue(dto().records[0]);
  const calendar = await call('GET', '/day', { role: 'admin', query: { date: '2030-04-01' } });
  expect(calendar.body.appointmentAccess.viewPhone).toBe(true);
  appointment.getAppointmentAccess.mockResolvedValueOnce({ viewPhone: false });
  const result = await call('GET', '/records/81', { role: 'admin', query: { viewPhone: true } });
  expect(result.body.appointmentAccess.viewPhone).toBe(false);
  expect(result.body.capabilities.canViewPhones).toBe(false);
  expect(JSON.stringify(result.body)).not.toContain('70000000001');
});

test('journal lookup uses the cashier salon and requires both phone and composition rights', async () => {
  const lookup = require('./services/journal/client-summary').search.mockResolvedValue({clients: []});
  const options = {role: 'admin_cashier', query: {search: 'test', salonId: 99}};
  expect((await call('GET', '/clients/search', options)).status).toBe(200);
  expect(lookup).toHaveBeenCalledWith(3, 'test');
  for (const key of ['viewPhone', 'editComposition']) {
    appointment.getAppointmentAccess.mockResolvedValueOnce({viewPhone: true, editComposition: true, [key]: false});
    expect((await call('GET', '/clients/search', options)).status).toBe(403);
  }
  expect((await call('GET', '/clients/search', {role: 'specialist'})).status).toBe(403);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test('previous clients use the staff salon and require both lookup rights', async () => {
  const previous = require('./services/journal/client-summary').previous.mockResolvedValue({clients: []});
  const options = {role: 'admin_cashier', query: {salonId: 99}};
  expect((await call('GET', '/clients/previous', options)).status).toBe(200);
  expect(previous).toHaveBeenCalledWith(3);
  for (const key of ['viewPhone', 'editComposition']) {
    appointment.getAppointmentAccess.mockResolvedValueOnce({viewPhone: true, editComposition: true, [key]: false});
    expect((await call('GET', '/clients/previous', options)).status).toBe(403);
  }
  expect(previous).toHaveBeenCalledTimes(1);
});

test('phone masking preserves only payment option revisions and still masks text', () => {
  const version = 'a'.repeat(54) + '0'.repeat(10);
  const item = {version, title:version};
  const data = access.present({version, abonements:[item], options:{appliedAbonements:[item]}}, 'admin', {viewPhone:false});
  expect(data.abonements[0].version).toBe(version);
  expect(data.options.appliedAbonements[0].version).toBe(version);
  expect(data.abonements[0].title).not.toBe(version);
  expect(data.version).not.toBe(version);
});

describe('journal policy at the API boundary', () => {
  const full = journalPolicy.defaults('admin');
  const role = 'admin';
  const date = '2030-04-01';
  const restricted = overrides => {
    journalPolicy.getJournalAccess.mockResolvedValue({ ...full, ...overrides });
    journalPolicy.listJournalStaff.mockResolvedValue([{id:1, position:'A'}, {id:2, position:'B'}]);
  };
  test.each(['specialist','admin_cashier'])('no implicit calendar for %s', async role => {
    journalPolicy.getJournalAccess.mockResolvedValue(journalPolicy.defaults(role));
    expect((await call('GET','/day',{role,query:{date,role:'admin'}})).status).toBe(403);
    expect(service.day).not.toHaveBeenCalled();
  });
  test('intersects position and employee, filters records, service staff and hides global changes', async () => {
    restricted({ positions:['A'], staffIds:[1,2], showPhones:false });
    service.day.mockResolvedValue({staff:[{id:1},{id:2}],records:[{date,staffId:1,phone:'private'},{date,staffId:2}],
      services:[{staffIds:[1,2],staffDetails:[{id:1},{id:2}]}],unsent:{packages:9}});
    const res = await call('GET','/day',{role,query:{date,salonId:88}});
    expect(journalPolicy.listJournalStaff).toHaveBeenCalledWith(3);
    expect(res.body).toMatchObject({staff:[{id:1}],records:[{staffId:1}],services:[{staffIds:[1],staffDetails:[{id:1}]}],
      unsent:null,capabilities:{canViewPhones:false},appointmentAccess:{viewPhone:false}});
    expect(res.body.records[0]).not.toHaveProperty('phone');
    expect((await call('GET','/week',{role,query:{date,staffId:2}})).status).toBe(403);
    restricted({positions:['B'],staffIds:[1]});
    expect((await call('GET','/day',{role,query:{date}})).status).toBe(403);
  });
  test.each(['/records/-9','/records/9/history','/payments/9','/slots'])('checks actual record on %s', async path => {
    restricted({staffIds:[1]});
    service.detail.mockResolvedValue({date,staffId:2});
    const result = await call('GET',path,{role,query:{date,recordId:9,staffId:1}});
    expect(result.status).toBe(403);
    expect(service.slots).not.toHaveBeenCalled();
  });
  test('move checks both ends, specialist cannot attach other changes', async () => {
    restricted({staffIds:[1]});
    const body = {recordId:9,move:{staffId:1,date,time:'11:00'}};
    service.detail.mockResolvedValue({date,staffId:2});
    expect((await call('POST','/sessions',{body})).status).toBe(403);
    service.detail.mockResolvedValue({date,staffId:1});
    expect((await call('POST','/sessions/validate',{body:{...body,move:{...body.move,staffId:2}}})).status).toBe(403);
    expect((await call('POST','/sessions',{body:{...body,status:'confirm'}})).status).toBe(403);
    expect(sessions.enqueue).not.toHaveBeenCalled();
    sessions.enqueue.mockResolvedValue({ok:true});
    expect((await call('POST','/sessions',{body})).status).toBe(200);
    restricted({moveRecord:false});
    expect((await call('POST','/sessions',{role,body})).status).toBe(403);
    expect(sessions.enqueue).toHaveBeenCalledTimes(1);
  });
  test('Moscow midnight and a visit continuing from the previous day', async () => {
    const {resolve} = require('./services/journal/scope');
    const scope = await resolve(3,{...full,historyDays:0},Date.parse('2030-03-31T21:00:00Z'));
    expect(scope.date('2030-03-31')).toBe(false);
    expect(scope.date(date)).toBe(true);
    expect(scope.visible({date,continued:true})).toBe(false);
    restricted({historyDays:0});
    expect((await call('GET','/day',{role,query:{date:'2000-01-01'}})).status).toBe(403);
    expect(service.day).not.toHaveBeenCalled();
  });
  test.each([['GET','/day-summary'],['GET','/waitlist'],['POST','/waitlist'],['POST','/waitlist/close'],
    ['POST','/staff-schedule'],['POST','/dispatch'],['POST','/sessions/9/retry'],['GET','/clients/search']])(
    'denies disabled rights on %s %s',async (method,path) => {
      restricted({showStats:false,showWaitlist:false,editSchedule:false,showPhones:false});
      expect((await call(method,path,{role,query:{date}})).status).toBe(403);
    });
  test('waitlist view does not confer modification rights or phone access', async () => {
    restricted({showPhones:false});
    const list = jest.spyOn(require('./services/journal/waitlist'),'list').mockResolvedValue({entries:[{id:1,phone:'private'}]});
    const res = await call('GET','/waitlist',{query:{date}});
    expect(res.body).toMatchObject({canAdd:false,canClose:false,entries:[{id:1}]});
    expect(res.body.entries[0]).not.toHaveProperty('phone');
    expect((await call('POST','/waitlist/close')).status).toBe(403);
    expect((await call('POST','/waitlist',{role})).status).toBe(403);
    list.mockRestore();
  });
});

test('explicit schedule grant only opens the permitted staff and date, not dispatch', async () => {
  const schedule = require('./services/journal/staff-schedule');
  journalPolicy.getJournalAccess.mockResolvedValue({...journalPolicy.defaults('admin'),staffIds:[1]});
  journalPolicy.listJournalStaff.mockResolvedValue([{id:1}]);
  schedule.enqueue.mockResolvedValue({ok:true});
  const body = {date:'2030-04-01',staffId:1};
  expect((await call('POST','/staff-schedule',{body})).status).toBe(200);
  expect((await call('POST','/staff-schedule',{body:{...body,staffId:2}})).status).toBe(403);
  expect(schedule.enqueue).toHaveBeenCalledTimes(1);
  expect((await call('POST','/dispatch')).status).toBe(403);
});
