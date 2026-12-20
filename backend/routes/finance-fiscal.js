'use strict';
const router = require('express').Router();
const fiscal = require('../services/finance-fiscal');
module.exports = (handle) => {
  router.get(
    '/kkm',
    handle(async (req, res) => res.json(await fiscal.history(req.user.salonId))),
  );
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
