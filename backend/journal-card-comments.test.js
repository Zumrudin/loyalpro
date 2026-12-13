'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() } }));
jest.mock('axios', () => ({ get: jest.fn() }));
const axios = require('axios');
const { db } = require('./db');
const { importClient, add, list } = require('./services/journal/card-comments');
const access = require('./services/journal/access');
const salon = { id: 2, yclients_company_id: 3 };
const client = { id: 4, yclients_client_id: 5 };
const page = id => ({ data: { success:true, meta:{count:2}, data:[
  { id, user:{name:'Тест'}, create_date:'2026-01-02T10:00:00+03:00', text:'Тест' }
] } });
beforeEach(() => jest.clearAllMocks());
test('imports every page by company and patient, preserving author and timestamp', async () => {
  axios.get.mockResolvedValueOnce(page(11)).mockResolvedValueOnce(page(12));
  expect(await importClient(salon,client)).toBe(2);
  expect(axios.get.mock.calls[1][0]).toMatch(/\/company\/3\/clients\/5\/comments$/);
  expect(axios.get.mock.calls[1][1].params.page).toBe(2);
  expect(db.query.mock.calls[1][1]).toEqual([2,4,5,'yc:12','Тест','2026-01-02T10:00:00+03:00','Тест']);
  expect(db.query.mock.calls[1][0]).toContain('ON CONFLICT(salon_id,client_id,source_key)');
});
test('stops on repeated upstream page', async () => {
  axios.get.mockResolvedValue(page(11));
  await expect(importClient(salon,client)).rejects.toThrow('pagination');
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

test('counts an upstream 404 on the first page as unavailable without writing', async () => {
  axios.get.mockRejectedValueOnce({ response:{ status:404 } });
  await expect(importClient(salon,client)).resolves.toBeNull();
  expect(db.query).not.toHaveBeenCalled();
});
