'use strict';
jest.mock('./config', () => ({}));

jest.mock('./db', () => ({db:{any:jest.fn()}}));
jest.mock('./services/yclients', () => ({ycGet:jest.fn()}));
const { db } = require('./db');
const { ycGet } = require('./services/yclients');
const { verify, lookup, forDispatch } = require('./services/journal/booking-client');
const { allowed } = require('./services/journal/access');
const client = {id:8, name:'Тест', phone:'+12025550100', yclients_client_id:21};
const draft = {clientPhone:'12025550100', clientName:'Тест'};
beforeEach(() => {jest.clearAllMocks(); db.any.mockResolvedValue([client]);});

test('existing number requires an explicit matching card and its current name', async () => {
  for (const fields of [{}, {selectedClientId:4}, {selectedClientId:8,clientName:'Другое имя'}]) {
    await expect(verify(2,{...draft,...fields})).rejects.toMatchObject({status:409});
  }
  expect(await verify(2,{...draft,selectedClientId:8})).toBe(client);
  db.any.mockResolvedValue([]);
  await expect(verify(2,draft)).resolves.toBeNull();
  await expect(verify(2,{...draft,selectedClientId:8})).rejects.toMatchObject({status:409});
});
test('lookup requires search permissions and omits the private source snapshot',async () => {
  expect(allowed('admin_cashier','POST','/clients/phone-match',{viewPhone:false,editComposition:true})).toBe(false);
  db.any.mockResolvedValue([{...client,local_profile:{}}]);
  const data = await lookup(9,'+12025550100');
  expect(data.clients[0]).not.toHaveProperty('local_profile');
  expect(db.any.mock.calls[0][1][0]).toBe(9);
});
test('linked profiles use the current local identity without any upstream lookup', async () => {
  db.any.mockResolvedValue([{...client,local_profile:{name:{value:client.name}}}]);
  expect(await forDispatch({id:2},{...draft,selectedClientId:8})).toEqual({localId:8,name:client.name,phone:draft.clientPhone});
  expect(ycGet).not.toHaveBeenCalled();
});

test('client changes can resolve a unique local profile in the current salon', async () => {
  const {matches} = require('./services/journal/booking-client');
  expect(await matches(2, draft.clientPhone)).toEqual([client]);
  expect(db.any.mock.calls[0][1][0]).toBe(2);
});
