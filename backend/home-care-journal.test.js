'use strict';
jest.mock('./services/appointment-access', () => ({
  ...jest.requireActual('./services/appointment-access'), getAppointmentAccess: jest.fn(),
}));
const appointment = require('./services/appointment-access');


jest.mock('./db', () => ({
  db: { any: jest.fn(), one: jest.fn(), oneOrNone: jest.fn() },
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
jest.mock('./services/yclients-goods-catalog', () => ({}));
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
  db.oneOrNone.mockResolvedValue({ id: 16 });
  const rows = [{ id: 7, record_id: 16 }, { id: 8, record_id: null }];
  db.any.mockResolvedValue(rows);
  db.one.mockResolvedValue({ count: '24' });

  const result = await call('GET', '/', { query: { client_id: '11', current_record_id: '16', page: '2', limit: '2', salon_id: 99 } });
  expect(result.body).toEqual({ rows, total: 24 });
  expect(result.headers['Cache-Control']).toBe('no-store');
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND id=$2 AND client_id=$3'), [3, 16, 11]);
  const [listSql, listParams] = db.any.mock.calls[0];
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
    if (sql.startsWith('SELECT id, record_id FROM home_care_prescriptions')) return { rows: [{ id: 9, record_id: 16 }] };
    if (sql.startsWith('SELECT id FROM clients')) return { rows: [{ id: clientId }] };
    if (sql.startsWith('SELECT id FROM records')) return { rows: params[2] === 11 ? [{ id: 16 }] : [] };
    return { rows: [] };
  });
  withTransaction.mockImplementation(cb => cb({ query }));

  const result = await call('PUT', '/9', { body: { client_id: clientId, items: [], ...fields } });
  expect(result.status).toBe(status);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE id=$1 AND salon_id=$2 FOR UPDATE'), [9, 3]);
  if (recordId) {
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM records WHERE id=$1 AND salon_id=$2'), [16, 3, clientId]);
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
  db.oneOrNone.mockResolvedValue(visit);
  const context = await call('GET', '/journal-context', { user, query: { record_id: '75' } });
  expect(context.status).toBe(200);
  expect(context.body.record_id).toBe(visit.record_id);
  expect((await call('GET', '/', { user, query: { client_id: '11', current_record_id: '16' } })).status).toBe(200);
  expect((await call('PUT', '/9', { user, body: {} })).status).toBe(403);
  expect(withTransaction).not.toHaveBeenCalled();
});
