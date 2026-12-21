'use strict';

const router = require('express').Router();
const { requireRole } = require('../middleware/auth');
const cashboxes = require('../services/finance-cashboxes');
const paymentDefaults = require('../services/finance-payment-defaults');
const owner = requireRole('owner');
const { can } = require('../services/finance-access-policy');
const write = (req,res,next) => {
  if (req.user.role === 'owner' || can(req.financeAccess,'accounts')) return next();
  return res.status(403).json({ error:'Недостаточно прав для изменения кассы.' });
};


function mount(handle) {
  const call = (action, status = 200) => handle(async (req,res) => {
    const result = await action(req,req.user.salonId);
    res.status(result?.replayed ? 200 : status).json(result);
  });
  const id = req => cashboxes.accountId(req.params.id);
  router.get('/cashboxes',call(async (req,salonId) => ({ accounts: await cashboxes.dashboard(salonId,req.financeAccess) })));
  router.get('/cashboxes/:id/activity',call((req,salonId) => cashboxes.activity(salonId,id(req),req.financeAccess)));
  router.post('/cashboxes',write,call((req,salonId) => cashboxes.save(salonId,null,req.body),201));
  router.patch('/cashboxes/:id',write,call((req,salonId) => cashboxes.save(salonId,id(req),req.body)));
  router.patch('/cashboxes/:id/status',write,call((req,salonId) => cashboxes.setActive(salonId,id(req),req.body?.active)));
  router.delete('/cashboxes/:id',write,call((req,salonId) => cashboxes.setActive(salonId,id(req),false)));
  router.post('/cashboxes/:id/opening',owner,call((req,salonId) => cashboxes.open(salonId,id(req),req.body),201));
  router.get('/payment-defaults',owner,call(async (_,salonId) => ({ settings: await paymentDefaults.get(salonId) })));
  router.put('/payment-defaults',owner,call((req,salonId) => paymentDefaults.set(salonId,req.body)));
  router.post('/transfers',call((req,salonId) => cashboxes.transfer(salonId,req.user.userId,req.body,req.financeAccess),201));
  return router;
}
module.exports = mount;
