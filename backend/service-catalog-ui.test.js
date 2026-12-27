'use strict';
const fs=require('fs'),vm=require('vm');
const code=fs.readFileSync(require('path').join(__dirname,'../frontend/js/pages/service-catalog.js'),'utf8');
function harness(){const nodes=new Map();const get=id=>{if(!nodes.has(id))nodes.set(id,{value:'',innerHTML:'',textContent:'',querySelectorAll:()=>[],addEventListener:jest.fn(),showModal:jest.fn(),close:jest.fn()});return nodes.get(id)};const context=vm.createContext({document:{getElementById:get},api:jest.fn()});vm.runInContext(code,context);return {get,context,run:s=>vm.runInContext(s,context)};}
test('category paths and subtree filter include nested services',()=>{const h=harness();h.run(`svcState.data={categories:[{id:1,title:'Top'},{id:2,title:'Nested',parent_id:1}],services:[{id:8,title:'Synthetic',category_id:2,active:true,linked:true,duration:30}]};svcState.category=1;svcRender()`);expect(h.context.svcCategoryPath(2)).toBe('Top / Nested');expect([...h.context.svcDescendants(1)]).toEqual([1,2]);expect(h.get('svcList').innerHTML).toContain('Synthetic');});
test('catalog escapes stored names and disables missing booking link with explanation',()=>{const h=harness();h.run(`svcState.data={categories:[],services:[{id:8,title:'<img onerror=bad()>',active:true,linked:false,duration:30}]};svcRender()`);expect(h.get('svcList').innerHTML).not.toContain('<img');expect(h.get('svcList').innerHTML).toContain('&lt;img');expect(h.get('svcList').innerHTML).toContain('запись через YClients недоступна');});
test('late reload cannot overwrite current catalog',async()=>{const h=harness();let resolve;h.context.api.mockImplementationOnce(()=>new Promise(r=>{resolve=r})).mockResolvedValueOnce({categories:[],services:[]});const first=h.context.loadServiceCatalog();await h.context.loadServiceCatalog();resolve({categories:[],services:[{id:99,title:'STALE'}]});await first;expect(h.run('svcState.data.services.length')).toBe(0);});
test('import disables repeat clicks and sends one POST',async()=>{const h=harness();let resolve;h.context.api.mockImplementationOnce(()=>new Promise(r=>{resolve=r})).mockResolvedValueOnce({categories:[],services:[]});const first=h.context.svcImport();await h.context.svcImport();expect(h.context.api).toHaveBeenCalledTimes(1);resolve({addedServices:1,addedCategories:1});await first;expect(h.context.api.mock.calls[0]).toEqual(['POST','/api/service-catalog/import',{}]);});
test('economics link opens mapped detail or explains a period without visits',async()=>{
 const h=harness();h.run(`svcState.data.services=[{id:1,title:'Synthetic',economics_yc_id:70}]`);
 Object.assign(h.context,{navTo:jest.fn(),ecoLoadServices:jest.fn(),ecoOpenService:jest.fn(),location:{hash:'#economics'},_eco:{report:{services:[]}}});h.get('ecoDetail').scrollIntoView=jest.fn();
 await h.context.svcEconomics(1);expect(h.get('ecoDetail').innerHTML).toContain('нет состоявшихся визитов');expect(h.context.ecoOpenService).not.toHaveBeenCalled();
 h.context._eco.report.services=[{key:70}];await h.context.svcEconomics(1);expect(h.context.ecoOpenService).toHaveBeenCalledWith(70);
});
test('assignment editor shows independent inheritance and effective values',()=>{const h=harness();const html=h.run(`svcState.data={staffMembers:[{id:11,name:'Zero',is_active:true},{id:12,name:'Inactive',is_active:false}],services:[{id:8,title:'Peel',duration:30,price_min:6000,price_max:null,assignments:[{staffMemberId:11,priceMin:0,priceMax:null,duration:null},{staffMemberId:12,priceMin:null,priceMax:null,duration:45}],assignmentsUnresolved:false}]};svcAssignmentHtml(svcState.data.services[0])`);expect(html).toContain('value="0"');expect(html).toContain('Для специалиста: 0 ₽ · 30 мин');expect(html).toContain('Цена как у услуги');expect(html).toContain('Специалист неактивен');});
test('unresolved assignment is explicit and replacement is opt-in',()=>{const h=harness();h.run(`svcState.data={staffMembers:[{id:11,name:'Known',is_active:true}]};`);const html=h.context.svcAssignmentHtml({duration:30,assignments:[{staffMemberId:999,priceMin:null,priceMax:null,duration:null}],assignmentsUnresolved:true});expect(html).toContain('Недоступный специалист #999');expect(html).toContain('svcReplaceUnresolved');expect(html).toContain('Подтвердить замену неизвестных назначений');});
test('staff filter hides services without selected assignment',()=>{const h=harness();h.run(`svcState.data={categories:[],staffMembers:[{id:11,name:'A',is_active:true}],services:[{id:1,title:'Only A',active:true,duration:30,assignments:[{staffMemberId:11}]},{id:2,title:'Nobody',active:true,duration:30,assignments:[]}]};svcState.staffFilter='11';svcRender()`);expect(h.get('svcList').innerHTML).toContain('Only A');expect(h.get('svcList').innerHTML).not.toContain('Nobody');});
test('reconcile preview renders a reviewable before/after table and blocked exception',()=>{const h=harness();h.run(`svcState.data={categories:[],services:[{id:1,title:'Peel',active:true,duration:30}]};svcState.reconcile={runId:'run-1',status:'preview',sourceCounts:{services:1},targets:[{serviceId:1,before:{priceMin:1},target:{priceMin:2}}],exceptions:[{code:'unknown_staff',blocking:true,serviceId:1}],canApply:false};svcRender()`);expect(h.get('svcList').innerHTML).toContain('Было');expect(h.get('svcList').innerHTML).toContain('1 ₽');expect(h.get('svcList').innerHTML).toContain('Неизвестный специалист');expect(h.get('svcList').innerHTML).toContain('disabled');});
test('before view includes legacy external staff and does not claim inherited price is missing',()=>{
 const h=harness();h.run(`svcState.data.staffMembers=[{id:11,yclients_staff_id:101,name:'Synthetic',is_active:true}]`);
 const text=h.context.svcReconcileValue({priceMin:100,duration:30,assignmentsInitialized:false,assignments:[],staff:[{id:101,price:{min:null,max:null},seance_length:1800}]});
 expect(text).toContain('Synthetic: базовая цена');expect(text).toContain('Назначений: 1');
});
test('preview reports targets and skipped separately without inventing unchanged totals',()=>{
 const h=harness();h.run(`svcState.data={categories:[],services:[]};svcState.reconcile={targets:[{serviceId:1,target:{assignments:[]}}],sourceCounts:{services:2},skippedServices:1,removedInactiveAssignments:3,exceptions:[],canApply:true}`);
 const html=h.context.svcReconcileMarkup();expect(html).toContain('К обновлению услуг: 1');expect(html).toContain('Без переноса: 1');expect(html).toContain('назначений: 3');expect(html).not.toContain('без изменений: 0');
});

test('category branches start closed, open only on click and close descendants',()=>{
 const h=harness();h.run(`svcState.data={categories:[{id:1,title:'Root'},{id:2,title:'Child',parent_id:1},{id:3,title:'Leaf',parent_id:2},{id:4,title:'Other'}],services:[]};svcRender()`);
 expect(h.get('svcTree').innerHTML).toContain('aria-expanded="false"');
 expect(h.get('svcTree').innerHTML).not.toContain('data-category="2"');
 h.context.svcSelectCategory(1);
 expect(h.get('svcTree').innerHTML).toContain('data-category="2"');
 expect(h.get('svcTree').innerHTML).not.toContain('data-category="3"');
 h.context.svcSelectCategory(2);
 expect(h.get('svcTree').innerHTML).toContain('data-category="3"');
 h.run('svcRender()');expect(h.get('svcTree').innerHTML).toContain('data-category="3"');
 h.context.svcSelectCategory(1);h.context.svcSelectCategory(1);
 expect(h.get('svcTree').innerHTML).toContain('data-category="2"');
 expect(h.get('svcTree').innerHTML).not.toContain('data-category="3"');
});
test('a service with primary and secondary membership appears once in a parent list',()=>{
 const h=harness();h.run(`svcState.data={categories:[{id:1,title:'Root'},{id:2,parent_id:1,title:'A'},{id:3,parent_id:1,title:'B'}],services:[{id:8,title:'Synthetic',category_id:2,secondary_category_ids:[3],duration:30,active:true}]};svcSelectCategory(1)`);
 expect(h.get('svcList').innerHTML.match(/data-edit-service="8"/g)).toHaveLength(1);
});
test('primary and secondary categories do not duplicate a service in parent results',()=>{
 const h=harness();h.run(`svcState.data={categories:[{id:1,title:'Root'},{id:2,title:'A',parent_id:1},{id:3,title:'B',parent_id:1}],services:[{id:8,title:'Shared',category_id:2,secondary_category_ids:[3],active:true,duration:30}]};svcSelectCategory(1)`);
 expect(h.get('svcList').innerHTML.match(/data-edit-service="8"/g)).toHaveLength(1);
 h.context.svcSelectCategory(3);
 expect(h.get('svcList').innerHTML).toContain('Shared');
 h.get('svcAll').onclick();
 expect(h.get('svcList').innerHTML.match(/data-edit-service="8"/g)).toHaveLength(1);
});
