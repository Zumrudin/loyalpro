'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() } }));
jest.mock('axios', () => ({ get: jest.fn() }));
const axios = require('axios');
const { db } = require('./db');
const { importClient, add, list } = require('./services/journal/card-comments');
const access = require('./services/journal/access');
const salon = { id: 2, yclients_company_id: 3 };
const client = { id: 4, yclients_client_id: 5 };
beforeEach(() => jest.clearAllMocks());
test('retired patient comments import never reads or writes', async () => {
  await expect(importClient(salon,client)).rejects.toMatchObject({status:410});
  expect(axios.get).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});
test('unavailable client never returns history and empty input never writes', async () => {
  db.oneOrNone.mockResolvedValue(null);
  await expect(list(2,4)).rejects.toThrow();
  expect(db.any).not.toHaveBeenCalled();
  await expect(add(2,4,6,{body:' '})).rejects.toThrow();
  expect(db.oneOrNone).toHaveBeenCalledTimes(1);
  expect(access.allowed('specialist','GET','/clients/4/comments')).toBe(false);
});
test('local author comes from the same salon and retry key belongs to the authenticated user', async () => {
  db.oneOrNone.mockResolvedValue({id:9});
  const requestId = '12345678-0000-4000-8000-000000000001';
  await add(2,4,6,{requestId,body:' Тест ',author:'ignored',salonId:99});
  const [sql,args] = db.oneOrNone.mock.calls[0];
  expect(args).toEqual([2,4,6,'local:6:'+requestId,'Тест']);
  expect(sql).toContain('JOIN users u ON u.salon_id=c.salon_id');
});
