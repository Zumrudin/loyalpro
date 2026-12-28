'use strict';
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { withTransaction } = require('../db');
const { getAbonementAccess } = require('../services/abonement-access');
const store = require('../services/abonements/store');

router.use(auth, requireRole('owner','admin','admin_cashier'));
router.use((req,res,next) => { res.set('Cache-Control','no-store'); next(); });
const adminOnly = requireRole('owner','admin');
const register = action => access => access.viewAbonements === true && (!action || access[action] === true);
const catalogRead = access => access.viewAbonements === true || access.sellAbonement === true;
function route(handler, allowed) {
  return async (req,res) => {
    try {
      if (!allowed(await getAbonementAccess(req.user), req)) return res.status(403).json({error:'Недостаточно прав для этой операции.'});
      const salon = store.id(req.user.salonId);
      const key = req.params.id === undefined ? null : store.id(req.params.id);
      const result = await withTransaction(c => handler(c,salon,key,req.body || {},req));
      res.json(result);
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({error:'Такой номер или название группы уже используется.'});
      if ([400,404,409].includes(e.status)) return res.status(e.status).json({error:e.message});
      res.status(500).json({error:'Не удалось выполнить операцию с абонементом.'});
    }
  };
}
router.get('/catalog',route(store.catalog,catalogRead));
router.post('/codes/suggest',route((c,s,k,b) => require('../services/abonements/numbers').suggest(c,s,b),access => access.sellAbonement === true));
router.post('/groups',adminOnly,route(store.group,register('manageAbonementGroups')));
router.patch('/groups/:id',adminOnly,route(store.group,register('manageAbonementGroups')));
router.post('/types',adminOnly,route(store.saveType,register('manageAbonementTypes')));
router.patch('/types/:id',adminOnly,route((c,s,k,b,req)=>store.saveType(c,s,k,b,req.user.userId),register('manageAbonementTypes')));
router.get('/clients',adminOnly,route((c,s,k,b,req)=>store.clients(c,s,req.query.q),register('sellAbonement')));
router.get('/passes',route((c,s,k,b,req)=>store.passes(c,s,req.query),register()));
router.get('/passes/:id',route(store.detail,register()));
const actionPermission = new Map([
  ['use','redeemAbonement'], ['cancel','refundAbonement'], ['adjust','adjustAbonement'],
  ['freeze','adjustAbonement'], ['unfreeze','adjustAbonement'], ['activate','adjustAbonement'], ['extend','adjustAbonement'],
]);
const mutate = (c,s,k,b,req) => store.mutate(c,s,store.id(req.user.userId),k,b);
router.post('/passes',adminOnly,route(mutate,register('sellAbonement')));
router.post('/passes/:id/actions',route(mutate,(access,req) => {
  const kind = req.body?.kind;
  if (req.user.role === 'admin_cashier' && kind !== 'adjust') return false;
  const permission = actionPermission.get(kind);
  if (!permission) throw Object.assign(new Error('Неизвестная операция.'), { status: 400 });
  return register(permission)(access);
}));
module.exports = router;
