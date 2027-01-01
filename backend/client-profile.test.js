'use strict';
jest.mock('./config', () => ({}));
jest.mock('./db', () => ({db:{oneOrNone:jest.fn()},withTransaction:jest.fn()}));
const {db,withTransaction} = require('./db');
const access = require('./services/appointment-access');
const profile = require('./services/client-profile');
const user = role => ({role,salonId:3,userId:2});
beforeEach(() => { jest.resetAllMocks(); db.oneOrNone.mockResolvedValue(null); });
test('role defaults and explicit grants respect the phone role limit',async () => {
  expect(await profile.permissions(user('admin'))).toEqual({name:true,phone:true,viewPrescription:true,addHistoryComment:true,deleteOwnHistoryComment:true});
  expect(await profile.permissions(user('admin_cashier'))).toMatchObject({name:true,phone:false});
  expect(access.selectedActions('specialist',{appointment_actions:['editClientName','editClientPhone']})).toEqual([]);
  db.oneOrNone.mockResolvedValue({appointment_actions:['editClientPhone','viewPhone']});
  expect(await profile.permissions(user('admin'))).toMatchObject({viewPrescription:false,addHistoryComment:false,deleteOwnHistoryComment:false});
  await expect(profile.update(user('admin_cashier'),9,{phone:{}})).rejects.toMatchObject({status:403});
  expect(withTransaction).not.toHaveBeenCalled();
});
test('cashier name change targets the selected client and authenticated salon', async () => {
  const query = jest.fn().mockResolvedValueOnce({rows:[{name:'Тест'}]}).mockResolvedValueOnce({});
  withTransaction.mockImplementation(fn=>fn({query}));
  expect(await profile.update(user('admin_cashier'),9,{name:{previous:'Тест',value:'Тестовый клиент'}})).toEqual({name:'Тестовый клиент'});
  expect(query.mock.calls[1][1]).toEqual([3,9,JSON.stringify({name:{value:'Тестовый клиент',source:'Тест'}})]);
});
test('an absent tenant-owned card and a stale edit cannot be updated', async () => {
  const query = jest.fn().mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{name:'Другое имя'}]});
  withTransaction.mockImplementation(fn=>fn({query}));
  const change = () => profile.update(user('admin'),9,{name:{previous:'Тест',value:'Новое имя'}});
  await expect(change()).rejects.toMatchObject({status:404});
  await expect(change()).rejects.toMatchObject({status:409});
  expect(query).toHaveBeenCalledTimes(2);
});
test('a duplicate phone in the salon is rejected before the update',async () => {
  const query = jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{phone:null}]}).mockResolvedValueOnce({rowCount:1});
  withTransaction.mockImplementation(fn=>fn({query}));
  await expect(profile.update(user('admin'),9,{phone:{previous:'',value:'+1 (202) 555-0100'}})).rejects.toMatchObject({status:409});
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[2][1].slice(0,2)).toEqual([3,9]);
});
