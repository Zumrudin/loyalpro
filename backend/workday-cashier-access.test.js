'use strict';
jest.mock('./middleware/auth',()=>({auth:(req,res,next)=>{req.user=req.actor;next();}}));
const {apiAuthGuard}=require('./routes/index');
function check(role,method,path){
 const next=jest.fn();const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
 apiAuthGuard({actor:{role,salonId:7},method,path},res,next);
 return {next,res};
}
test.each(['specialist','admin_cashier'])('%s reaches the finance permission guard', role => {
  for (const path of ['/finance/access','/finance/operations']) {
    expect(check(role,'GET',path).next).toHaveBeenCalled();
  }
  expect(check(role,'GET','/finance-other').res.status).toHaveBeenCalledWith(403);
});
