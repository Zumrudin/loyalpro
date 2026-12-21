'use strict';

const router = require('express').Router();
const evotor = require('../services/evotor-connection');
const { FinanceInputError } = require('../services/finance-manual');

const handle = operation => async (req, res) => {
  try {
    res.json(await operation(req.user.salonId, req.body));
  } catch (e) {
    if (e instanceof FinanceInputError) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: 'Не удалось загрузить настройки Эвотора.' });
  }
};
router.post('/check', handle(salonId => evotor.check(salonId)));
router.put('/', handle((salonId, body) => evotor.check(salonId, body?.token ?? null)));
router.put('/terminal', handle((salonId, body) => evotor.selectTerminal(salonId, body?.terminalId)));
module.exports = router;
