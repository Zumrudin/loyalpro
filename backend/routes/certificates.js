'use strict';

const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { withTransaction } = require('../db');
const store = require('../services/certificates');
const { consumeRate } = require('../services/resource-limits');
const { getCertificateAccess } = require('../services/certificate-access');

router.use(auth, requireRole('owner', 'admin', 'admin_cashier'));

function route(handler, action) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { salonId, userId } = req.user;
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body))
      return res.status(400).json({ error: 'Некорректный запрос.' });
    if (req.params.id !== undefined) {
      if (!/^[1-9]\d*$/.test(req.params.id) || Number(req.params.id) > 2147483647)
        return res.status(400).json({ error: 'Некорректный номер записи.' });
      body.id = Number(req.params.id);
    }
    try {
      // Count attempts outside the transaction so a rejected code cannot roll the limit back.
      if ((handler === store.redeem || handler === store.sell || (handler === store.list && body.query)) &&
          !await consumeRate('certificate_code', `${salonId}:${userId}`, 60, 60))
        return res.status(429).json({ error: 'Слишком много попыток. Повторите через минуту.' });
      const result = await withTransaction(async c => {
        const access = await getCertificateAccess(req.user, c);
        if (!access.viewCertificates || (action && !access[action]) ||
            ([store.batch, store.batchPreview].includes(handler) && !access.revealCertificateCode))
          throw Object.assign(new Error('Недостаточно прав для операции с сертификатом.'), { status: 403 });
        return handler(c, salonId, userId, {
          ...body,
          visit: false,
          canBackdate: req.user.role !== 'admin_cashier',
          allowReveal: access.revealCertificateCode,
          allowWithoutCode: access.redeemCertificateWithoutCode,
        });
      });
      res.json(result);
    } catch (e) {
      if ([400, 403, 404, 409].includes(e.status)) return res.status(e.status).json({ error: e.message });
      if (e.code === '23505') return res.status(409).json({ error: 'Код или операция уже зарегистрированы.' });
      res.status(500).json({ error: 'Не удалось выполнить операцию с сертификатом.' });
    }
  };
}

router.get('/sale-options', route(store.saleOptions, 'sellCertificate'));
router.post('/clients', route(store.clients, 'sellCertificate'));
router.post('/client', route(store.forClient));
router.get('/services', route(store.services, 'manageCertificateTypes'));
router.post('/types/:id/batch-preview', route(store.batchPreview, 'manageCertificateTypes'));
router.post('/types/:id/batch', route(store.batch, 'manageCertificateTypes'));
router.get('/types', route(store.types));
router.post('/types', route(store.createType, 'manageCertificateTypes'));
router.post('/suggest', route(store.suggest, 'sellCertificate'));
// Keep bearer codes out of URL logs.
router.post('/search', route(store.list));
router.get('/passes/:id', route(store.detail));
router.post('/passes', route(store.sell, 'sellCertificate'));
router.post('/passes/:id/redeem', route(store.redeem, 'redeemCertificate'));
router.post('/types/:id/archive', route(store.archive, 'manageCertificateTypes'));
router.post('/passes/:id/reveal', route(store.reveal, 'revealCertificateCode'));
router.post('/passes/:id/undo', route(store.undo, 'undoCertificate'));
router.post('/passes/:id/refund', route(store.refund, 'refundCertificate'));
router.post('/passes/:id/adjust', route(store.adjust, 'adjustCertificateBalance'));
router.post('/passes/:id/expiry', route(store.expiry, 'editCertificateExpiry'));
module.exports = router;
