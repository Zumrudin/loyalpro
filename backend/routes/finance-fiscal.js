'use strict';
const router = require('express').Router();
const { requireRole } = require('../middleware/auth');
const evotor = require('../services/evotor-connection');
const fiscal = require('../services/finance-fiscal');
module.exports = (handle) => {
  router.get(
    '/kkm',
    handle(async (req, res) => res.json({
      ...await fiscal.history(req.user.salonId),
      evotorEnabled: req.user.role === 'owner' && !!process.env.FINANCE_EVOTOR_SECRET_DIR,
    })),
  );
  router.post('/kkm/evotor/check', requireRole('owner'), handle(async (req, res) => {
    res.json(await evotor.check(req.user.salonId));
  }));
  router.put('/kkm/evotor', requireRole('owner'), handle(async (req, res) => {
    res.json(await evotor.check(req.user.salonId, req.body?.token ?? null));
  }));
  router.put('/kkm/evotor/terminal', requireRole('owner'), handle(async (req, res) => {
    res.json(await evotor.selectTerminal(req.user.salonId, req.body?.terminalId));
  }));
  router.post(
    '/kkm/commands',
    handle(async (req, res) => res.json(await fiscal.submit(req.user, req.body))),
  );
  router.post(
    '/kkm/commands/:id/status',
    handle(async (req, res) => res.json(await fiscal.reconcile(req.user.salonId, req.params.id))),
  );
  router.post(
    '/kkm/commands/:id/review',
    handle(async (req, res) => res.json(await fiscal.review(req.user, req.params.id, req.body))),
  );
  return router;
};
