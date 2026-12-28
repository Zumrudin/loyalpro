'use strict';
jest.mock('./middleware/auth',()=>({auth:(req,res,next)=>{req.user=req.actor;next();}}));
const {apiAuthGuard}=require('./routes/index');
function check(role,method,path){
 const next=jest.fn();const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
 apiAuthGuard({actor:{role,salonId:7},method,path},res,next);
 return {next,res};
}
test.each(['/journal/day','/journal/week','/journal/month'])('all staff reach journal router %s',path=>{
 for(const role of ['owner','admin','admin_cashier','specialist']) expect(check(role,'GET',path).next).toHaveBeenCalled();
});
test.each([['GET','/records'],['GET','/paper-folders/day'],['PATCH','/clients/5/paper-folder']])('cashier Workday grant %s %s',(method,path)=>{
 expect(check('admin_cashier',method,path).next).toHaveBeenCalled();
 expect(check('specialist',method,path).res.status).toHaveBeenCalledWith(403);
});
test.each([['POST','/records'],['GET','/clients'],['GET','/clients/5'],['POST','/clients/5/bonus'],['PATCH','/clients/5'],['PATCH','/clients/5/paper-folder/other']])('cashier no broader access %s %s',(method,path)=>{
 const result=check('admin_cashier',method,path);expect(result.next).not.toHaveBeenCalled();expect(result.res.status).toHaveBeenCalledWith(403);
});

test.each(['specialist','admin_cashier'])('%s reaches the finance permission guard', role => {
  for (const path of ['/finance/access','/finance/operations']) {
    expect(check(role,'GET',path).next).toHaveBeenCalled();
  }
  expect(check(role,'GET','/finance-other').res.status).toHaveBeenCalledWith(403);
});

test.each([['GET','/abonements/passes'],['POST','/stock/sales'],['GET','/stock/sales/abonement-options'],
 ['GET','/stock/sales/abonement-clients'],['GET','/stock/sales/abonement-clients/1']])('cashier reaches action guard %s %s',(method,path)=>{
 expect(check('admin_cashier',method,path).next).toHaveBeenCalled();
 expect(check('specialist',method,path).res.status).toHaveBeenCalledWith(403);
});
test.each([['GET','/stock/sales'],['GET','/stock/sales/options'],['GET','/stock/sales/abonement-clients/1/history'],
 ['POST','/stock/sales/abonement-clients'],['POST','/stock/sales/1/payments'],['GET','/abonements-other']])('cashier denied %s %s',(method,path)=>{
 expect(check('admin_cashier',method,path).res.status).toHaveBeenCalledWith(403);
});
