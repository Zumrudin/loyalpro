'use strict';
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { withTransaction } = require('../db');
const store = require('../services/abonements/store');

router.use(auth, requireRole('owner','admin'));
router.use((req,res,next) => { res.set('Cache-Control','no-store'); next(); });
function route(handler) {
  return async (req,res) => {
    try {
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
router.get('/catalog',route(store.catalog));
router.post('/codes/suggest',route((c,s,k,b) => require('../services/abonements/numbers').suggest(c,s,b)));
router.post('/groups',route(store.group));
router.patch('/groups/:id',route(store.group));
router.post('/types',route(store.saveType));
router.patch('/types/:id',route((c,s,k,b,req)=>store.saveType(c,s,k,b,req.user.userId)));
router.get('/clients',route((c,s,k,b,req)=>store.clients(c,s,req.query.q)));
router.get('/passes',route((c,s,k,b,req)=>store.passes(c,s,req.query)));
router.get('/passes/:id',route(store.detail));
const change = route((c,s,k,b,req)=>store.mutate(c,s,store.id(req.user.userId),k,b));
router.post('/passes',change);
router.post('/passes/:id/actions',change);
module.exports = router;
