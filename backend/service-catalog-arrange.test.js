jest.mock('./db',()=>({pool:{connect:jest.fn()}}));
const {buildPlan,verify}=require('./services/service-catalog-arrange');
const original=require('./catalog/peri-taxonomy-20261117.json');
const manifest=require('./catalog/peri-arrange-20261118.json');
function fixture(offset=0){
 const ids=Object.fromEntries(original.nodes.map((n,i)=>[n.key,i+1+offset]));
 const before={categories:original.nodes.map(n=>({id:ids[n.key],title:n.title,parent_id:ids[n.parent]||null,archived:false})),services:original.services.map((s,i)=>({id:i+1,yclients_id:s.yclientsId,title:s.expectedTitle,category_id:ids[s.categories[0]],accounting_category_id:999,price_min:100,duration:30,version:0})),assignments:[{service_id:1,staff_member_id:2}],photos:[{id:1,category_id:ids['price-droppers']}],aliases:[],memberships:[]};return {ids,before};
}
test('all 46 old-branch services map exactly once using environment-local ids',()=>{
 for(const offset of [0,500]){const {ids,before}=fixture(offset),plan=buildPlan(before,ids);expect(plan.moves).toHaveLength(46);expect(plan.archivedIds).toHaveLength(12);expect(new Set(plan.moves.map(s=>s.id)).size).toBe(46);}
});
test('refuses drift, missed services, duplicate mapping and unhandled references',()=>{
 const {ids,before}=fixture();const first=manifest.services[0];before.services.find(s=>s.yclients_id===first.yclientsId).title='changed';expect(()=>buildPlan(before,ids)).toThrow('mapping changed');
 const b=fixture().before;b.services.push({id:999,category_id:ids.other,title:'new'});expect(()=>buildPlan(b,ids)).toThrow('Unmapped service');
 const c=fixture().before;c.photos.push({category_id:ids.other});expect(()=>buildPlan(c,ids)).toThrow('references');
 expect(()=>buildPlan(fixture().before,ids,{...manifest,services:[...manifest.services,manifest.services[0]]})).toThrow('Duplicate');
});
function moved(){const {ids,before}=fixture(),plan=buildPlan(before,ids),after=structuredClone(before);for(const [i,n]of manifest.nodes.entries()){ids[n.key]=1000+i;after.categories.push({id:ids[n.key],title:n.title,parent_id:ids[n.parent],archived:false});}for(const m of plan.moves){const s=after.services.find(s=>s.id===m.id);s.category_id=ids[m.to];s.version++;}for(const cat of after.categories){if(plan.archivedIds.includes(cat.id))cat.archived=true;}return {before,after,plan,ids};}
test('preserves prices, accounting, assignments, photos and unrelated services',()=>{
 const x=moved();expect(()=>verify(x.before,x.after,x.plan,x.ids)).not.toThrow();x.after.services[0].accounting_category_id=123;expect(()=>verify(x.before,x.after,x.plan,x.ids)).toThrow('values');
 const y=moved();y.after.assignments=[];expect(()=>verify(y.before,y.after,y.plan,y.ids)).toThrow('relations');
 const z=moved();z.after.photos=[];expect(()=>verify(z.before,z.after,z.plan,z.ids)).toThrow('relations');
});
test('subscriptions belong under the corresponding procedure, ambiguous title stays explicit',()=>{
 for(const [id,parent]of [['15393796','price-droppers'],['15393806','price-beautylizer'],['15393814','price-heleo'],['17479858','price-additional-333'],['17803675','price-tesla-former']]){const move=manifest.services.find(s=>s.yclientsId===id);expect(manifest.nodes.find(n=>n.key===move.to).parent).toBe(parent);}
 expect(manifest.services.find(s=>s.yclientsId==='9472356').to).toBe('needs-review');
});
