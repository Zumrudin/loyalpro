// ============================================================
// Routes — mount all routers onto Express app
// ============================================================
const { cashierStockAllowed } = require('../services/stock/cashier-access');
const config = require('../config');
const { auth } = require('../middleware/auth');

function apiAuthGuard(req, res, next) {
  const fullPath = '/api' + req.path;
  if (config.API_PUBLIC.includes(fullPath) || fullPath === '/api/chat/stream') return next();

  return auth(req, res, () => {
    if (req.user.role === 'specialist' || req.user.role === 'admin_cashier') {
      const prefixes = req.user.role === 'admin_cashier'
        ? config.CASHIER_ALLOWED_PREFIXES
        : config.SPECIALIST_ALLOWED_PREFIXES;
      // Workday needs the records summary and the preparation checkbox, not
      // unrestricted client access (which also exposes manual bonus writes).
      const cashierWorkday = req.user.role === 'admin_cashier' && (
        (req.method === 'GET' && fullPath === '/api/records') ||
        (req.method === 'PATCH' && /^\/api\/clients\/[1-9]\d*\/(?:paper-folder|profile)$/.test(fullPath))
      );
      // The finance router enforces each employee's salon-specific grants.
      const financeRoute = fullPath === '/api/finance' || fullPath.startsWith('/api/finance/');
      // Both routers enforce the employee's current action grants.
      const cashierPasses = req.user.role === 'admin_cashier' && (
        fullPath.startsWith('/api/abonements/') ||
        fullPath.startsWith('/api/certificates/') ||
        (['GET','HEAD'].includes(req.method) && /^\/api\/stock\/sales\/abonement-(?:options|clients(?:\/[1-9]\d*)?)$/.test(fullPath)) ||
        (req.method === 'POST' && fullPath === '/api/stock/sales')
      );
      const cashierStock = req.user.role === 'admin_cashier' && (
        (fullPath.startsWith('/api/stock/') && cashierStockAllowed(req.method, fullPath.slice('/api/stock'.length))) ||
        (['GET', 'HEAD'].includes(req.method) && fullPath === '/api/economics/tech-cards')
      );
      const allowed = cashierStock || cashierPasses || cashierWorkday || financeRoute || prefixes.some(p => fullPath.startsWith(p));
      if (!allowed) return res.status(403).json({ error: 'Нет доступа' });
    }
    next();
  });
}

function mountRoutes(app) {
  // ── Webhook (no JWT required) ───────────────────────────────
  app.use('/yclients', require('./webhook'));

  // ── Chatpush webhook — входящие сообщения (no JWT) ──────────
  app.use('/chatpush', require('./chatpush-webhook'));
  // Тот же приёмник для нашего шлюза (gateway/): события в формате Chatpush,
  // свой секрет (GATEWAY_WEBHOOK_SECRET), салон — по messenger_accounts.
  app.use('/gateway', require('./chatpush-webhook'));

  // ── F.Doc — вебхук статусов «Документов» (no JWT, секрет салона в URL) ──
  app.use('/fdoc', require('./fdoc-webhook'));

  // ── Публичная форма заявки на справку (БЕЗ JWT — монтируем до guard) ──
  app.use(require('./public-cert-request'));
  // Анкета пациента «Документов» (/anketa/<токен>, /api/public/anketa/…) — без JWT, ДО проверки /api.
  app.use(require('./public-anketa'));

  // ── Mobile App API (separate auth) ────────────────────────
  app.use('/api/mobile/auth', require('./mobile-auth'));
  app.use('/api/mobile/client', require('./mobile-client'));

  // ── Global API auth + role middleware ──────────────────────
  if (process.env.FINANCE_EVOTOR_PILOT === 'true')
    app.use('/api/evotor-pilot', require('./evotor-pilot'));
  app.use('/api', apiAuthGuard);

  // ── Specific prefix routes (must come before wildcard routers) ──
  app.use('/api/auth',              require('./auth'));
  app.use('/api/staff-permissions', require('./staff-permissions'));
  app.use('/api/users',             require('./users'));
  app.use('/api/salon',             require('./salon'));
  app.use('/api/segments',          require('./segments'));
  app.use('/api/home-care',         require('./home-care'));
  app.use('/api/template-settings', require('./home-care-template-settings'));
  app.use('/api/app-settings',      require('./app-settings'));
  app.use('/api/portfolio',         require('./portfolio'));
  app.use('/api/chat',              require('./chat'));
  app.use('/api/agent',             require('./agent-settings'));
  app.use('/api/messaging',         require('./messaging-accounts'));
  app.use('/api/messaging/health',  require('./messenger-health'));
  app.use('/api/kb',                require('./knowledge-base'));
  app.use('/api/patient-portfolio', require('./patient-portfolio'));
  app.use('/api/broadcasts',        require('./broadcasts'));
  app.use('/api/notification-rules', require('./notification-rules'));
  app.use('/api/care',              require('./care'));
  app.use('/api/reminders',         require('./reminders'));
  app.use('/api/medical-cert',      require('./medical-cert'));
  app.use('/api/service-catalog',   require('./service-catalog'));
  app.use('/api/certificates',     require('./certificates'));
  app.use('/api/abonements',        require('./abonements'));
  app.use('/api/journal',           require('./journal'));
  app.use('/api/economics',         require('./economics'));
  app.use('/api/finance',           require('./finance'));
  app.use('/api/stock',             require('./stock'));
  // «Документы»: admin-роутер ДО общего — иначе /api/edocs поймал бы и /api/edocs/admin/*.
  app.use('/api/edocs/admin',       require('./edocs-admin'));
  // Дашборд, страница пациента, бумага, анкеты — свой роутер, ДО общего (роли те же).
  app.use('/api/edocs',             require('./edocs-board'));
  app.use('/api/edocs',             require('./edocs'));

  app.use('/api/analytics/messengers/verdicts', require('./dialog-verdicts'));

  // ── Clients CRUD at /api/clients (has /:id — must be specific prefix) ──
  app.use('/api/clients',           require('./clients'));
  app.use('/api/paper-folders',     require('./paper-folders'));

  // ── Staff analytics, goods-sales, services-config, csv-import ──
  app.use('/api',                   require('./staff'));

  // ── All other API routes: records, analytics, sync, loyalty-settings, bulk-import etc ──
  app.use('/api',                   require('./api'));
}

module.exports = mountRoutes;
module.exports.apiAuthGuard = apiAuthGuard;
