const {prepare}=require('./services/abonements/visit-export');
const {readBundle}=require('./services/abonements/import');
const link={service:{id:5,title:'A'},count:3,is_unlimited:false};
const pass={type:{title:'A',cost:50,salon_group_id:8,expiration_type_title:'При первом посещении',is_united_balance:true,united_balance_services_count:5},
  id:9,number:'001',owner:4,goods_transaction_id:15,is_frozen:false,freeze_period:0,period:0,period_unit_id:1,
  created_date:'2026-03-01T10:00:00+03:00',activated_date:'2026-03-02',expiration_date:null,
  status:{slug:'active'},is_united_balance:true,united_balance_services_count:3,balance_container:{links:[link]}};
const tx={pass:9,record:1,client:4,service:5,id:25,at:'2026-03-02T10:00:00+03:00',amount:20,type:9,quantity:2};
const source={pass,company:7,chain:8,sale:{id:15,client:4,pass:9,type:1,cost:45},transactions:[tx],services:[link.service]};
test('retain original number, actual price, per-line quantity and verified balance',()=>{
 const {row,operations}=prepare(source);
 const bundle=readBundle({version:1,company_id:7,as_of:'2026-03-03',expected_passes:1,expected_operations:2,passes:[row],operations});
 expect(bundle.passes[0]).toMatchObject({number:'001',sharedRemaining:3,events:[{kind:'issue',amount:45},{kind:'use',quantity:2}]});
});
test('separate counter is not treated as an empty shared counter',()=>{
 const p={...pass,is_united_balance:false,united_balance_services_count:0,type:{...pass.type,is_united_balance:false,balance_container:{links:[{...link,count:5}]}}};
 expect(prepare({...source,pass:p}).row.terms.service_limits).toEqual({'5':5});
});
test.each([{chain:6},{transactions:[{...tx,client:2}]},{transactions:[]},{sale:null},{services:[]},{pass:{...pass,is_frozen:true}}])('block inconsistent ownership, balance or terms',patch=>{
 expect(()=>prepare({...source,...patch})).toThrow();
});
test('shared terms count a service appearing in a category and individually once',()=>{
 const p={...pass,balance_container:{links:[{category:{id:3}},link]}};
 const {row}=prepare({...source,pass:p,services:[{...link.service,category:3}]});
 expect(row.snapshot.balance_container.links).toHaveLength(1);
 expect(row.snapshot.united_balance_services_count).toBe(3);
});
