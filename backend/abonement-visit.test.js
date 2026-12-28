'use strict';
jest.mock('./config',()=>({JWT_SECRET:require('crypto').randomUUID()}));
jest.mock('./db',()=>({db:{any:jest.fn()}}));
const {db}=require('./db');
const visit=require('./services/abonements/visit');
const rules=require('./services/abonements/rules');
const day='2026-12-27';
const type={title:'Курс',price:1200,services:[{id:7,title:'А'},{id:8,title:'Б'}],mode:'shared',limit:2,duration:1,unit:'month',activation:'first'};
const ctx={recordId:42,record:{client:{id:5},services:[{id:99,amount:2,cost:300,first_cost:400},{id:-8,amount:1,cost:100}]}};
const row={id:3,number:'TEST',client_id:4,state:rules.issue(type,day),mapping:[{id:7,external:99},{id:8,external:null}]};
beforeEach(()=>db.any.mockResolvedValue([row]));
test('preview, shared balance and version checks',async()=>{
 const p=await visit.preview(1,ctx,[],400,day);
 expect(p.available.map(v=>v.serviceId)).toEqual([7,8]);
 const d=await visit.preview(1,ctx,[p.available[0]],400,day);
 expect(d.services[0]).toMatchObject({cost:0,discount:100,first_cost:400,amount:2});
 expect(d.services[1].cost).toBe(100);
 expect(d.available).toEqual([]);
 expect(row.state.remaining.shared).toBe(2);
 await expect(visit.preview(1,ctx,p.available,400,day)).rejects.toMatchObject({status:409});
 await expect(visit.preview(1,ctx,[p.available[0]],299,day)).rejects.toMatchObject({status:409});
 await expect(visit.preview(1,ctx,[{...p.available[0],version:'bad'}],400,day)).rejects.toMatchObject({status:409});
});
test('foreign, frozen, expired and exhausted passes are unavailable',async()=>{
 for(const rows of [[],...[{frozenOn:day,freezeUsed:0,frozenUntil:'2026-12-29'},{expiresOn:'2026-12-26',activatedOn:'2026-11-27'},{remaining:{shared:0}},{cancelled:true}].map(s=>[{...row,state:{...row.state,...s}}])]){
  db.any.mockResolvedValueOnce(rows);
  expect((await visit.preview(1,ctx,[],400,day)).available).toEqual([]);
 }
});
test('a visit covered entirely by a pass is settled without a monetary payment',()=>{
  const model=require('./services/journal/model');
  const rec={id:1,services:[{id:99,abonementTitle:'Курс',cost:0}]};
  expect(model.normalizeRecord(rec)).toMatchObject({paid:true,paidFull:true});
  expect(model.normalizeRecord({...rec,services:[...rec.services,{id:5,cost:10}]})).toMatchObject({paid:true,paidFull:false});
});
test('split category limit is shared, unlimited services remain available',async()=>{
  const split={...type,mode:'split',services:type.services.map(s=>({...s,limit:2,poolId:'category:1'}))};
  const pass={...row,state:rules.issue(split,day)};
  db.any.mockResolvedValue([pass]);
  const a=await visit.preview(1,ctx,[],400,day);
  expect((await visit.preview(1,ctx,[a.available[0]],400,day)).available).toHaveLength(0);
  db.any.mockResolvedValue([{...row,state:rules.issue({...type,limit:null},day)}]);
  const options=await visit.preview(1,ctx,[],400,day);
  const applied=await visit.preview(1,ctx,options.available,400,day);
  expect(applied.applied).toHaveLength(2);
  expect(applied.changed[0].state.remaining.shared).toBeNull();
});
test('a future pass cannot prevent paying by a different method',async()=>{
  db.any.mockResolvedValue([{...row,state:rules.issue(type,'2026-12-28')}]);
  expect((await visit.preview(1,ctx,[],400,day)).available).toHaveLength(0);
});
test('a synced local alias cannot consume a second visit',async()=>{
  const choice=(await visit.preview(1,ctx,[],400,day)).available[0];
  await expect(visit.preview(1,{...ctx,syncedAlias:true},[choice],400,day)).rejects.toMatchObject({status:409});
});

test('undo restores each pool, leaves unlimited lines unlimited and rejects cancelled passes',()=>{
  const {restoreBalance}=require('./services/abonements/reversal');
  const state={type:{mode:'split',services:[{id:7,poolId:'category:1'},{id:8,poolId:'category:1'},{id:9},{id:10}]},
    remaining:{'category:1':0,9:null,10:1}};
  const uses=[{service_id:7,quantity:2},{service_id:8,quantity:3},{service_id:9,quantity:1},{service_id:10,quantity:2}];
  expect(restoreBalance(state,uses).remaining).toEqual({'category:1':5,9:null,10:3});
  expect(()=>restoreBalance({...state,cancelled:true},uses)).toThrow(/изменилось/);
});
