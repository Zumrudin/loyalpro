'use strict';

const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const health = require('../services/messenger-health');
router.use(auth,requireRole('owner','admin'));
const owner = requireRole('owner');
const handle = action => async (req,res) => {
  try {
    if (action) await action(req.user.salonId,req);
    res.json(await health.snapshot(req.user.salonId,req.user.role));
  } catch (e) {
    if (e instanceof health.HealthError) return res.status(e.status).json({code:e.code,error:e.message});
    return res.status(503).json({code:'health_unavailable',error:'Контроль связи временно недоступен.'});
  }
};
router.get('/',handle());
router.put('/settings',owner,handle((id,req) => health.save(id,req.body)));
router.post('/check',handle(id => health.check(id)));
router.post('/pause',handle((id,req) => health.pause(id,req.user.userId,req.body)));
router.post('/test',owner,handle((id,req) => health.test(id,req.body?.route || 'mila',req.body?.destinationVersion)));
module.exports = router;
