'use strict';
jest.mock('./db',()=>({db:{query:jest.fn()}}));
jest.mock('./services/journal/reference-cache',()=>({getReference:jest.fn(async()=>[{id:3,name:'Специалист'}])}));
jest.mock('./services/journal/payments-local',()=>({localPaymentOptions:jest.fn()}));
const {db}=require('./db');
const bills=require('./services/journal/payments-local');
const visits=require('./services/mobile-visits');
const actor={clientId:2,salonId:1};
test('local visit shows the latest appointment, status and only the patient-facing bill totals',async()=>{
  db.query.mockResolvedValue({rows:[{id:-7,journal_id:-7,packages:[
    {id:7,status:'queued',overlay:{kind:'create',staffId:3,date:'2099-01-03',time:'10:00',duration:30,services:[{title:'Приём',cost:500}]}},
    {id:8,status:'queued',create_outbox_id:7,overlay:{kind:'patch',patch:{attendance:2,datetime:'2099-01-04T11:00:00+03:00'}}}
  ]}]});
  bills.localPaymentOptions.mockResolvedValue({summary:{total:500,paidConfirmed:300},due:200,methods:[{}]});
  const result=await visits.detail(actor,-7);
  expect(result).toMatchObject({id:-7,dateTime:'2099-01-04T08:00:00.000Z',status:'confirmed',specialistName:'Специалист'});
  expect(result.payment).toEqual({total:500,paid:300,due:200});
  expect(bills.localPaymentOptions).toHaveBeenCalledWith(1,-7);
  expect(db.query.mock.calls[0][1]).toEqual([2,1,-7]);
});
test('a visit outside the ownership query never triggers a bill lookup',async()=>{
  jest.clearAllMocks();db.query.mockResolvedValue({rows:[]});
  await expect(visits.detail(actor,-8)).rejects.toMatchObject({status:404});
  expect(bills.localPaymentOptions).not.toHaveBeenCalled();
});
