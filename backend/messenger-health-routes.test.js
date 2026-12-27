'use strict';
jest.mock('./middleware/auth',()=>({auth:(req,res,next)=>req.user ? next():res.status(401).json({}),
  requireRole:(...roles)=>(req,res,next)=>roles.includes(req.user.role) ? next():res.status(403).json({})}));
jest.mock('./services/messenger-health',()=>({HealthError:class extends Error{},snapshot:jest.fn(),save:jest.fn(),pause:jest.fn(),test:jest.fn(),check:jest.fn()}));
const health=require('./services/messenger-health');
const router=require('./routes/messenger-health');
const routes=[['GET','/'],['PUT','/settings'],['POST','/check'],['POST','/pause'],['POST','/test']];
function call([method,url],role) {
  const body={salonId:99,userId:98,route:'mila',destinationVersion:'1'};
  return new Promise(resolve=>{
    const res={statusCode:200,status(n){this.statusCode=n;return this;},json(data){resolve({status:this.statusCode,data});}};
    router.handle({user:role && {role,userId:7,salonId:3},method,url,body,headers:{}},res,()=>resolve({status:404}));
  });
}
beforeEach(()=>jest.clearAllMocks());
test.each([null,'specialist','admin_cashier'])('guards all monitor endpoints for %p',async role=>{
  for(const route of routes) expect((await call(route,role)).status).toBe(role ? 403:401);
  expect(health.snapshot).not.toHaveBeenCalled();
});
test('admin may read, check and pause with server tenant/actor; writes to settings and tests require owner',async()=>{
  for(const [i,code] of [200,403,200,200,403].entries()) expect((await call(routes[i],'admin')).status).toBe(code);
  expect(health.snapshot).toHaveBeenCalledWith(3,'admin');
  expect(health.check).toHaveBeenCalledWith(3);
  expect(health.pause).toHaveBeenCalledWith(3,7,expect.any(Object));
  expect(health.save).not.toHaveBeenCalled();
  expect(health.test).not.toHaveBeenCalled();
});
test('owner test ignores spoofed tenant and errors redact provider payloads',async()=>{
  health.test.mockRejectedValueOnce(new Error('private-synthetic-provider-response'));
  expect(await call(routes[4],'owner')).toEqual({status:503,data:{code:'health_unavailable',error:expect.any(String)}});
  expect(health.test).toHaveBeenCalledWith(3,'mila','1');
  expect(await call(routes[1],'owner')).toMatchObject({status:200});
  expect(health.save).toHaveBeenCalledWith(3,expect.any(Object));
});
