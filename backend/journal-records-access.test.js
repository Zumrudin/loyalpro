'use strict';

jest.mock('./db', () => ({ db: { one: jest.fn(), any: jest.fn() } }));
jest.mock('./middleware/auth', () => ({ auth: (_req, _res, next) => next() }));
jest.mock('./services/loyalty', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('./logger', () => ({ createLogger: () => ({}) }));
jest.mock('./services/journal-access', () => ({
  ...jest.requireActual('./services/journal-access'), getJournalAccess: jest.fn(), listJournalStaff: jest.fn(),
}));
const { db } = require('./db');
const policy = require('./services/journal-access');
const route = require('./routes/api').stack.find(layer => layer.route?.path === '/records').route;
async function read(query = {}) {
  const res = { set() {}, status(n) { this.code = n; return this; }, json(data) { this.body = data; } };
  await route.stack.at(-1).handle({user:{role:'admin_cashier',salonId:4,userId:2},query},res);
  return res;
}
test('records list and workday use the journal scope for counts and rows', async () => {
  policy.getJournalAccess.mockResolvedValue(policy.defaults('admin_cashier'));
  expect((await read()).code).toBe(403);
  policy.getJournalAccess.mockResolvedValue({...policy.defaults(),positions:null,staffIds:[8],historyDays:1});
  policy.listJournalStaff.mockResolvedValue([{id:8}]);
  expect((await read({phone:'query'})).code).toBe(403);
  expect(db.one).not.toHaveBeenCalled();
  db.one.mockResolvedValue({count:1});
  db.any.mockResolvedValue([{id:1,client_phone:'private',raw_payload:{client:{phone:'private'}}}]);
  const res = await read({salonId:5});
  expect(res.body.showStats).toBe(false);
  expect(JSON.stringify(res.body)).not.toContain('private');
  for (const fn of [db.one,db.any]) {
    const [sql,args] = fn.mock.calls[0];
    expect(sql).toContain('c.salon_id=r.salon_id');
    expect(sql).toContain('ANY($2::text[])');
    expect(sql).toContain('>= $3::date');
    expect(args.slice(0,2)).toEqual([4,['8']]);
  }
});
