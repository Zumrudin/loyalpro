'use strict';

const router = require('express').Router();
const service = require('../services/staff-permissions');
const { PolicyError } = require('../services/finance-access-policy');

function enabled(salonId) {
  const setting = process.env.STAFF_PERMISSION_SALONS;
  if (setting === undefined) return ['test', 'development'].includes(process.env.NODE_ENV);
  return setting.split(',').some((id) => id.trim() === String(salonId));
}
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.user?.role !== 'owner') return res.status(403).json({ error: 'Нет доступа' });
  next();
});
router.get('/status', (req, res) => res.json({ enabled: enabled(req.user.salonId) }));
router.use((req, res, next) =>
  enabled(req.user.salonId) ? next() : res.status(404).json({ error: 'Редактор выключен.' }),
);

function handle(fn, status = 200) {
  return async (req, res) => {
    try {
      res.status(status).json(await fn(req));
    } catch (e) {
      if (e instanceof service.PermissionError) return res.status(e.status).json({ error: e.message });
      if (e instanceof PolicyError) return res.status(400).json({ error: 'Проверьте параметры доступа.' });
      if (e.code === '23505')
        return res
          .status(409)
          .json({ code: 'TEMPLATE_NAME_TAKEN', error: 'Набор с таким названием уже существует.' });
      res.status(503).json({ error: 'Не удалось получить или сохранить права.' });
    }
  };
}
router.get(
  '/catalog',
  handle((req) => service.catalog(req.user.salonId)),
);
router.get(
  '/users/:id',
  handle((req) => service.getAssignment(req.user.salonId, req.params.id)),
);
router.post(
  '/users/:id/preview',
  handle((req) => service.assignment(req.user.salonId, req.user.userId, req.params.id, req.body, false)),
);
router.put(
  '/users/:id',
  handle((req) => service.assignment(req.user.salonId, req.user.userId, req.params.id, req.body, true)),
);
router.post(
  '/templates',
  handle((req) => service.writeTemplate(req.user.salonId, req.user.userId, null, req.body), 201),
);
router.put(
  '/templates/:id',
  handle((req) => service.writeTemplate(req.user.salonId, req.user.userId, req.params.id, req.body)),
);
router.delete(
  '/templates/:id',
  handle((req) => service.writeTemplate(req.user.salonId, req.user.userId, req.params.id, req.body, true)),
);
module.exports = router;
