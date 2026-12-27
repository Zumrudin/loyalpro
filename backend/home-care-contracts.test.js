'use strict';

const express = require('express');
const fs = require('node:fs');
jest.mock('./db', () => ({
  db: { one: jest.fn(), oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() },
  withTransaction: jest.fn(),
}));
jest.mock('./middleware/auth', () => ({
  ...jest.requireActual('./middleware/auth'),
  auth: (req, res, next) => {
    const role = req.get('x-staff');
    if (!role) return res.sendStatus(401);
    req.user = { salonId: 3, userId: 8, role };
    next();
  },
}));
jest.mock('./middleware/mobile-auth', () => ({
  mobileAuth: (req, res, next) => {
    if (!req.get('x-mobile')) return res.sendStatus(401);
    req.client = { clientId: 11, salonId: 3 };
    next();
  },
}));
jest.mock('./logger', () => ({ createLogger: () => ({ error: jest.fn(), warn: jest.fn() }) }));
jest.mock('./services/mobile-booking', () => ({}));
jest.mock('./services/messaging/transport', () => ({}));
jest.mock('./services/chat-persist', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('puppeteer', () => ({}));

const { db, withTransaction } = require('./db');
const { apiAuthGuard } = require('./routes/index');
const legacy = '/api/home-care/template-settings';
const current = '/api/template-settings';
const staffPath = '/api/home-care/9/adherence-history';
const patientPath = '/api/mobile/client/prescriptions/9/adherence';
const sheet = { id: 9, start_date: '2026-12-01', end_date: '2026-12-02', salon_id: 3, client_id: 11 };
const days = [{ date: sheet.start_date, expected: 2, completed: 1 }, { date: sheet.end_date, expected: 1, completed: 1 }];
let server, origin;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mobile/client', require('./routes/mobile-client'));
  app.use('/api', apiAuthGuard);
  app.use('/api/home-care', require('./routes/home-care'));
  app.use(current, require('./routes/home-care-template-settings'));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
});
afterAll(async () => { if (server) await new Promise(resolve => server.close(resolve)); });
afterEach(() => jest.restoreAllMocks());
beforeEach(() => {
  jest.resetAllMocks();
  db.oneOrNone.mockImplementation(async sql => {
    if (sql.includes('staff_permission_assignments')) return null;
    if (sql.includes('FROM salons')) return { template_subtitle: 'demo' };
    return sheet;
  });
  db.one.mockImplementation(async sql => sql.includes('FROM salons') ? { template_subtitle: 'demo' } : { n: 2 });
  db.any.mockImplementation(async sql => sql.includes('generate_series') ? days : []);
});

async function request(path, role, body) {
  const headers = role === 'mobile' ? { 'x-mobile': 'yes' } : role ? { 'x-staff': role } : {};
  const options = { headers };
  if (body instanceof FormData) Object.assign(options, { method: 'POST', body });
  else if (body) {
    headers['content-type'] = 'application/json';
    Object.assign(options, { method: 'PUT', body: JSON.stringify(body) });
  }
  const r = await fetch(origin + path, options);
  return { status: r.status, body: await r.json().catch(() => null) };
}

describe.each([legacy, current])('template route %s', base => {
  test.each(['owner', 'admin', 'admin_cashier', 'specialist'])('%s reads settings before the dynamic prescription route', async role => {
    expect(await request(base + '?salonId=99', role)).toEqual({ status: 200, body: { template_subtitle: 'demo' } });
    expect([...db.one.mock.calls, ...db.oneOrNone.mock.calls]).toContainEqual([expect.stringMatching(/FROM salons WHERE id=\$1/), [3]]);
  });
  test('updates only the authenticated salon', async () => {
    expect(await request(base, 'owner', { template_subtitle: 'sample', salonId: 99 })).toEqual({ status: 200, body: { ok: true } });
    expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/UPDATE salons .*WHERE id=\$10/s),
      [undefined, undefined, undefined, undefined, undefined, 'sample', undefined, undefined, undefined, 3]);
    expect(withTransaction).not.toHaveBeenCalled();
  });
  test('staff authentication precedes reads, writes and uploads', async () => {
    expect((await request(base)).status).toBe(401);
    expect((await request(base, 'mobile', {})).status).toBe(401);
    expect((await request(base + '/upload/logo', null, new FormData())).status).toBe(401);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('validates the image and type before writing a salon-owned file', async () => {
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const image = bytes => {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'image/png' }), 'sample.png');
      return form;
    };
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    expect((await request(base + '/upload/other', 'owner', image(png))).status).toBe(400);
    expect((await request(base + '/upload/logo', 'owner', image('not a png'))).status).toBe(400);
    expect(write).not.toHaveBeenCalled();
    const result = await request(base + '/upload/wm', 'specialist', image(png));
    expect(result).toEqual({ status: 200, body: { ok: true, url: expect.stringMatching(/^\/uploads\/salon_3_wm_\d+\.png$/) } });
    expect(write).toHaveBeenCalledWith(expect.stringContaining(result.body.url), png);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SET template_wm_url'), [result.body.url, 3]);
  });
});

test('legacy sheet permissions and current template access remain distinct', async () => {
  db.oneOrNone.mockResolvedValue({ appointment_actions: [] });
  expect((await request(legacy, 'specialist')).status).toBe(403);
  expect((await request(legacy, 'specialist', {})).status).toBe(403);
  expect((await request(current, 'specialist')).status).toBe(200);
  expect((await request(staffPath, 'specialist')).status).toBe(403);
  expect(db.any).not.toHaveBeenCalled();
});

test('a numeric prescription still reaches its own handler', async () => {
  expect((await request('/api/home-care/9', 'owner')).body).toMatchObject({ id: 9, items: [] });
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('p.salon_id=$2'), ['9', 3]);
});

test('staff can request daily detail while a mobile session only receives its own totals', async () => {
  const staff = await request(staffPath + '?date=2026-12-01&salonId=99', 'owner');
  expect(staff.body).toEqual({ success: true, days, items_for_day: [],
    prescription: { id: 9, start_date: sheet.start_date, end_date: sheet.end_date, items_count: 2 } });
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id = $2'), ['9', 3]);
  const patient = await request(patientPath + '?date=2026-12-01&clientId=22', 'mobile');
  expect(patient.body).toEqual({ success: true, days,
    prescription: { id: 9, startDate: sheet.start_date, endDate: sheet.end_date, adherencePct: 67, expected: 3, completed: 2 } });
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('client_id = $2 AND salon_id=$3'), ['9', 11, 3]);
  expect(db.any.mock.calls.filter(([sql]) => sql.includes('generate_series'))).toHaveLength(2);
});

test('foreign prescriptions, missing sessions and invalid dates are rejected', async () => {
  expect((await request(staffPath, 'mobile')).status).toBe(401);
  expect((await request(patientPath, 'owner')).status).toBe(401);
  db.oneOrNone.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  expect((await request(staffPath, 'owner')).status).toBe(404);
  expect((await request(patientPath, 'mobile')).status).toBe(404);
  expect(db.any).not.toHaveBeenCalled();
  expect((await request(staffPath + '?date=wrong', 'owner')).status).toBe(400);
  db.any.mockResolvedValue([]);
  expect((await request(patientPath, 'mobile')).body.prescription.adherencePct).toBeNull();
});
