'use strict';
jest.mock('./config',()=>({JWT_SECRET:'synthetic-local-test'}));
jest.mock('./db',()=>({withTransaction:jest.fn()}));
jest.mock('./services/mobile-visits',()=>({one:jest.fn()}));
jest.mock('./services/journal/sessions',()=>({parseSession:jest.fn(x=>x),validate:jest.fn(),lockSalon:jest.fn()}));
jest.mock('./services/journal',()=>({salonFor:jest.fn(),availability:jest.fn()}));
jest.mock('./services/paper-folders',()=>({safely:jest.fn()}));
const {withTransaction} = require('./db');
const visits = require('./services/mobile-visits');
const sessions = require('./services/journal/sessions');
const mobile = require('./services/mobile-booking');
const journal = require('./services/journal');
const client={clientId:11,salonId:2,sessionToken:'synthetic'};
const now=Date.now();
const at=now+3600000;
const target='2099-01-03T11:30:00+03:00';
const key='12345678-1234-4123-8123-123456789012';
let query, visit;
beforeEach(()=>{
  jest.clearAllMocks();
  query=jest.fn().mockResolvedValue({rows:[]});
  withTransaction.mockImplementation(f=>f({query}));
  visit={row:{journal_id:-8},record:{id:-8,staff_id:3},at:{ms:at},status:'waiting'};
  visits.one.mockResolvedValue(visit);
  sessions.validate.mockResolvedValue({overlay:{kind:'patch',patch:{}},steps:[],audit:{}});
});
test.each(['confirm','cancel','move'])('%s persists only an owned local visit',async action=>{
  const result=action==='move' ? await mobile.reschedule(client,-8,target,key,now) : await mobile.attendance(client,-8,action,key);
  expect(result.duplicate).toBe(false);
  expect(sessions.lockSalon).toHaveBeenCalledWith(expect.anything(),2);
  expect(visits.one).toHaveBeenCalledWith(client,-8,expect.any(Function));
  const insert=query.mock.calls.find(([sql])=>sql.includes('INSERT INTO journal_outbox'));
  expect(insert[1].slice(3,5)).toEqual([null,8]);
  expect(JSON.parse(insert[1][6]).localVisit).toBe(true);
});
test('foreign visit, unavailable slot or reused key cannot store an edit',async()=>{
  visits.one.mockRejectedValueOnce(new Error('missing'));
  await expect(mobile.reschedule(client,8,target,key,now)).rejects.toThrow('missing');
  sessions.validate.mockRejectedValueOnce(new Error('occupied'));
  await expect(mobile.reschedule(client,8,target,key,now)).rejects.toThrow('occupied');
  query.mockResolvedValueOnce({rows:[{request_hash:'different'}]});
  await expect(mobile.reschedule(client,8,target,key,now)).rejects.toMatchObject({status:409});
  expect(query.mock.calls.some(([sql])=>sql.includes('INSERT'))).toBe(false);
});
test('same time and confirmation window checked on effective local visit',async()=>{
  visit.at.ms=Date.parse(target);
  await expect(mobile.reschedule(client,8,target,key,now)).resolves.toMatchObject({duplicate:true});
  await expect(mobile.attendance(client,8,'confirm',key)).rejects.toMatchObject({status:409});
  expect(sessions.validate).not.toHaveBeenCalled();
});
test('slots use the owned record and local availability',async()=>{
  journal.salonFor.mockResolvedValue({id:2});
  journal.availability.mockResolvedValue({duration:30,slots:['11:30'],other:'internal'});
  await expect(mobile.slots(client,-8,'2099-01-03')).resolves.toEqual({duration:30,slots:['11:30']});
  expect(journal.availability.mock.calls[0][3].kind).toBe('local');
});
test('invalid target and invalid key fail before the transaction',async()=>{
  await expect(mobile.reschedule(client,8,'bad',key,now)).rejects.toMatchObject({status:400});
  await expect(mobile.reschedule(client,8,target,'bad',now)).rejects.toMatchObject({status:400});
  expect(withTransaction).not.toHaveBeenCalled();
});
