'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() } }));
const { guard } = require('./routes/finance-access');
const { db } = require('./db');
function run(method, path, body, access, role = 'admin') {
  db.oneOrNone.mockResolvedValue({ policy: access });
  const req = { method, path, body, user: { role, salonId: 2, userId: 3 } };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return guard(req, res, next).then(() => ({ req, res, next }));
}
const access = { actions: ['view', 'manual', 'transfer', 'export'], accounts: [-2, 7], historyDays: 10 };
test.each([
  ['GET', '/operations'],
  ['GET', '/operations/9'],
  ['GET', '/operations/export.csv'],
])('scoped request carries server policy into SQL', async (method, path) => {
  const { next, req } = await run(method, path, null, access);
  expect(next).toHaveBeenCalled();
  expect(req.financeAccess.accounts).toEqual([-2, 7]);
  expect(db.oneOrNone.mock.lastCall[1]).toEqual([2, 3]);
});
test.each([
  ['GET', '/exchange/files/8/download'],
  ['POST', '/transfers'],
  ['POST', '/operations'],
])('prevents unscoped access: %s %s', async (method, path) => {
  const { next, res } = await run(
    method,
    path,
    { from: 7, to: 9, accountId: 7, occurredAt: '2000-01-01' },
    access,
  );
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(403);
});
test('both transfer legs must be accessible', async () => {
  for (const [to, allowed] of [
    [-2, true],
    [99, false],
  ]) {
    const { next } = await run(
      'POST',
      '/transfers',
      { from: 7, to, occurredAt: new Date().toISOString() },
      access,
    );
    expect(next.mock.calls.length).toBe(Number(allowed));
  }
});
test('export email contains only authenticated deep link, rejects header injection and plain HTTP', () => {
  const { exportMessage } = require('./services/finance-export-mail');
  expect(exportMessage('staff@example.test', 'https://example.test', 18)).toContain(
    'https://example.test/#finance/export/18',
  );
  expect(() => exportMessage('invalid\n', 'https://example.test', 18)).toThrow();
  expect(() => exportMessage('staff@example.test', 'http://example.test', 18)).toThrow();
});

test.each(['specialist', 'admin_cashier'])('employee %s requires an explicit grant', async (role) => {
  expect((await run('GET', '/operations', null, undefined, role)).res.status).toHaveBeenCalledWith(403);
  expect((await run('GET', '/operations', null, { actions: [] }, role)).res.status).toHaveBeenCalledWith(403);
  expect(
    (await run('GET', '/operations', null, { actions: ['view'], accounts: [-2] }, role)).next,
  ).toHaveBeenCalled();
});
test('scoped reports and cashbox activity require their respective actions', async () => {
  for (const path of ['/reports/day', '/reports/drilldown/export.xlsx', '/exchange/operations/export.xlsx'])
    expect(
      (await run('GET', path, null, { ...access, actions: ['reports', 'export'] })).next,
    ).toHaveBeenCalled();
  expect(
    (await run('GET', '/cashboxes/-2/activity', null, { ...access, actions: ['accounts'] })).next,
  ).toHaveBeenCalled();
  expect(
    (await run('PATCH', '/cashboxes/99', {}, { ...access, actions: ['accounts'] })).res.status,
  ).toHaveBeenCalledWith(403);
  expect(
    (await run('PATCH', '/cashboxes/-2', {}, { ...access, actions: ['accounts'] })).next,
  ).toHaveBeenCalled();
});

describe('совместимость права просмотра касс', () => {
  test.each(['admin', 'specialist', 'admin_cashier'])('просмотр без управления у %s', async role => {
    const readOnly = { actions: [], cashboxView: true, accounts: [-2], historyDays: 10 };
    const summary = await run('GET', '/access', null, readOnly, role);
    expect(summary.res.json).toHaveBeenCalledWith(expect.objectContaining({
      granted: true, actions: ['accounts'], cashboxesWrite: false, restricted: true,
    }));
    expect((await run('GET', '/cashboxes/-2/activity', null, readOnly, role)).next).toHaveBeenCalled();
    for (const [method, path] of [['PATCH','/cashboxes/-2'], ['GET','/recipients'], ['GET','/operations']]) {
      expect((await run(method, path, {}, readOnly, role)).res.status).toHaveBeenCalledWith(403);
    }
  });

  test('старые явные права на кассы разрешают и просмотр, и управление', async () => {
    const old = { actions: ['accounts'] };
    expect((await run('GET', '/access', null, old)).res.json).toHaveBeenCalledWith(expect.objectContaining({
      actions: ['accounts'], cashboxesWrite: true,
    }));
    expect((await run('GET', '/cashboxes', null, old)).next).toHaveBeenCalled();
    expect((await run('PATCH', '/cashboxes/-2', {}, old)).next).toHaveBeenCalled();
  });

  test('администратор без политики может просматривать кассы, включение всех действий вручную даёт управление', async () => {
    const { ALL_ACTIONS } = require('./services/finance-access-policy');
    for (const [raw, cashboxesWrite] of [[undefined, false], [{ actions: ALL_ACTIONS }, true]]) {
      const { res } = await run('GET', '/access', null, raw);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ actions: ALL_ACTIONS, cashboxesWrite }));
    }
  });

  test('снятие права действует при следующем запросе открытой сессии', async () => {
    const { next } = await run('GET', '/cashboxes', null, { actions: [], cashboxView: true }, 'specialist');
    expect(next).toHaveBeenCalled();
    const { res } = await run('GET', '/cashboxes', null, { actions: [], cashboxView: false }, 'specialist');
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

test('editing a sale has its own finance permission and retains account and date restrictions', async () => {
  const path = '/operations/9/sale';
  const denied = await run('PATCH',path,{}, {...access,actions:['view','edit']});
  expect(denied.res.status).toHaveBeenCalledWith(403);
  const granted = await run('PATCH',path,{}, {...access,actions:['view','edit-sale']});
  expect(granted.next).toHaveBeenCalled();
  expect(granted.req.financeAccess).toMatchObject({accounts:access.accounts,historyDays:access.historyDays});
});
