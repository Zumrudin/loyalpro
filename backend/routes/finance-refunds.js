'use strict';

const { positiveId } = require('../services/finance-manual');
const refunds = require('../services/finance-refunds');
const external = require('../services/finance-external-refunds');

module.exports = handle => {
  const router = require('express').Router();
  const passRefund = handle(async (req,res)=>{
    const id = positiveId(req.params.id);
    const result = await require('../db').withTransaction(c =>
      require('../services/abonements/refund').processRefund(c,req.user.salonId,req.user.userId,id,
        req.method==='POST' ? req.body || {} : null,req.financeAccess));
    res.json(result);
  });
  const staff = require('../middleware/auth').requireRole('owner','admin','admin_cashier');
  router.get('/refunds/abonements/:id',staff,passRefund);
  router.post('/refunds/abonements/:id',staff,passRefund);
  router.get('/refunds/:id', handle(async (req, res) => {
    const salonId = req.user.salonId, id = positiveId(req.params.id);
    try { res.json(await refunds.preview(salonId,id)); }
    catch (error) {
      if (error.code !== 'refund_unavailable') throw error;
      try { res.json(await external.status(salonId,id)); }
      catch (reviewError) {
        if (reviewError.code === 'refund_unavailable') throw error;
        throw reviewError;
      }
    }
  }));
  router.post('/refunds/:id/external', handle(async (req,res)=>{
    const result = await external.open(req.user.salonId,req.user.userId,positiveId(req.params.id),req.body);
    res.status(result.replayed?200:201).json(result);
  }));
  router.patch('/refunds/:id/external/:requestId', handle(async (req,res)=>{
    res.json(await external.verify(req.user.salonId,req.user.userId,positiveId(req.params.id),positiveId(req.params.requestId),req.body));
  }));
  router.delete('/refunds/:id/external/:requestId', handle(async (req,res)=>{
    res.json(await external.close(req.user.salonId,req.user.userId,positiveId(req.params.id),positiveId(req.params.requestId)));
  }));
  router.post('/refunds/:id', handle(async (req, res) => {
    const result = await refunds.refund(req.user.salonId, req.user.userId, positiveId(req.params.id), req.body, req.financeAccess);
    res.status(result.replayed ? 200 : 201).json(result);
  }));
  return router;
};
