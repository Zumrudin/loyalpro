'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn() } }));
jest.mock('./services/finance-manual', () => {
  class FinanceInputError extends Error { constructor(message, status, code) { super(message); this.status=status; this.code=code; } }
  return { FinanceInputError, ARTICLES: [], create: jest.fn(), createCounterparty: jest.fn(), recipients: jest.fn(), accounts: jest.fn() };
});
jest.mock('./middleware/auth', () => ({ auth: (req,res,next) => req.__user ? (req.user=req.__user,next()) : res.status(401).json({}),
  requireRole: (...roles) => (req,res,next) => roles.includes(req.user.role) ? next() : res.status(403).json({}) }));
jest.mock('./services/bonus-ledger', () => ({ isPrimary: () => false }));
jest.mock('./logger', () => ({ createLogger: () => ({ error: jest.fn() }) }));
const router = require('./routes/finance');
const manual = require('./services/finance-manual');
function call(method,url,body={},user={ userId:7,salonId:3,role:'owner' },query={}) {
  return new Promise(resolve => {
    const res={ statusCode:200, set(){return this;},status(code){this.statusCode=code;return this;},json(data){resolve({status:this.statusCode,data});} };
    router.handle({method,url,body,query,headers:{},__user:user},res,()=>resolve({status:404}));
  });
}
beforeEach(() => jest.clearAllMocks());
test.each([null,'admin_cashier','specialist'])('guards write and lookup routes for %p', async role => {
  const user=role ? { role,salonId:3,userId:7 } : null;
  for(const [method,url] of [['POST','/operations'],['POST','/counterparties'],['GET','/references'],['GET','/recipients'],
    ['GET','/articles'],['POST','/articles'],['PATCH','/articles/materials'],['GET','/counterparties'],
    ['PATCH','/counterparties/1'],['POST','/counterparties/import']])
    expect((await call(method,url,{},user)).status).toBe(role ? 403 : 401);
  expect(manual.create).not.toHaveBeenCalled(); expect(manual.accounts).not.toHaveBeenCalled();
});
test.each(['owner','admin'])('server derives tenant and author for %s', async role => {
  manual.create.mockResolvedValue({id:1,operationId:2,replayed:false});
  const body={salonId:99,userId:100};
  expect((await call('POST','/operations',body,{role,salonId:3,userId:7})).status).toBe(201);
  expect(manual.create).toHaveBeenCalledWith(3,7,body);
});
test('replay returns 200, validation/conflict are stable public errors', async () => {
  manual.create.mockResolvedValue({id:1,replayed:true}); expect((await call('POST','/operations')).status).toBe(200);
  manual.create.mockRejectedValue(new manual.FinanceInputError('Проверьте сумму',400,'validation'));
  expect(await call('POST','/operations')).toEqual({status:400,data:{error:'Проверьте сумму',code:'validation'}});
  manual.create.mockRejectedValue(new manual.FinanceInputError('Конфликт',409,'idempotency_conflict'));
  expect((await call('POST','/operations')).status).toBe(409);
});
test('schema absence and internal failures do not expose error details', async () => {
  manual.create.mockRejectedValue(Object.assign(new Error('synthetic private details'),{code:'42P01'}));
  expect((await call('POST','/operations')).status).toBe(503);
  manual.create.mockRejectedValue(new Error('synthetic private details'));
  const r=await call('POST','/operations');expect(r.status).toBe(500);expect(JSON.stringify(r.data)).not.toContain('private details');
});
