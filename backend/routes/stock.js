'use strict';
// /api/stock — склад: справочники, каталог, локальные товары.
// Поля JWT — req.user.salonId / req.user.userId. Тексты YClients наружу не отдаём.
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { db } = require('../db');
const { cashierStockAllowed } = require('../services/stock/cashier-access');
const { getJournalAccess } = require('../services/journal-access');
const journalScope = require('../services/journal/scope');
const { JournalError, moscowParts } = require('../services/journal/model');
const store = require('../services/stock/store');
const catalog = require('../services/stock/catalog-sync');
const localCategories = require('../services/stock/local-categories');
const documents = require('../services/stock/documents');
const sales = require('../services/stock/sales');
const appointmentGoods = require('../services/stock/appointment-goods');
const operations = require('../services/stock/operations');
const operationsExport = require('../services/stock/operations-export');
const stockHistory = require('../services/stock/history');
const { StockError } = require('../services/stock/model');
const { getAbonementAccess } = require('../services/abonement-access');
const { getAppointmentAccess } = require('../services/appointment-access');
const { normalizePolicy } = require('../services/finance-access-policy');
const { parseGoodsQuery, parseDocsQuery, parseTurnoverQuery, parseOperationsQuery } = require('../services/stock/query');
const { getReference } = require('../services/journal/reference-cache');
const { createLogger } = require('../logger');
const logger = createLogger('StockAPI');

const wrap = (label, fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof JournalError && e.status === 403) return res.status(403).json({ error: e.message, code: e.code });
    if (e instanceof StockError) return res.status(e.status).json({ error: e.message, code: e.code, ...(e.errors ? { errors: e.errors } : {}) });
    if (e?.constraint === 'stock_category_active') return res.status(409).json({ error: 'Сначала восстановите категорию товара.' });
    if (e?.code === '22001' && label === 'category-update') return res.status(400).json({ error: 'Слишком длинный путь товара.' });
    if (e && e.code === '23505') return res.status(409).json({ error: 'Такая запись уже есть.' });
    if (label === 'sale-create' && req.body?.certificates !== undefined) logger.warn('sale-create: certificate checkout failed');
    else logger.warn(`${label}: ${e && e.message}`);
    res.status(502).json({ error: 'unavailable' });
  }
};
const bad = (res, errors) => res.status(400).json({ error: errors[0], errors });
const id = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : null; };
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const optId = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isInteger(n) && n > 0 ? n : NaN; };
const optStr = (v, max) => (v === undefined || v === null || v === '' ? null : (typeof v === 'string' && v.length <= max ? v : NaN));

async function assertAbonementAccess(req, permission, q) {
  if ((await getAbonementAccess(req.user, q))[permission] !== true)
    throw new StockError('Недостаточно прав для работы с абонементами.', 403, 'forbidden');
}
async function authorizeAbonementCancellation(req, q) {
  await assertAbonementAccess(req, 'refundAbonement', q);
  if (req.user.role === 'owner') return;
  const { rows: [row] } = await q('SELECT policy FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2',
    [req.user.salonId, req.user.userId]);
  return row?.policy ? normalizePolicy(row.policy) : undefined;
}
const saleStaff = requireRole('owner', 'admin', 'admin_cashier');
const canViewPhone = async req => (await getAppointmentAccess(req.user)).viewPhone === true;
const passSaleLookup = (label, handler) => wrap(label, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  await assertAbonementAccess(req, 'sellAbonement');
  res.json(await handler(req));
});

router.get('/sales/abonement-options', auth, saleStaff, passSaleLookup('pass-sale-options', async req => {
  const salonId = req.user.salonId;
  const [staffRaw, paymentMethods, viewPhone] = await Promise.all([getReference(salonId, 'staff'), salePaymentMethods(salonId), canViewPhone(req)]);
  const staff = (Array.isArray(staffRaw) ? staffRaw : []).filter(s => s && !s.fired).map(s => ({ id: s.id, name: s.name }));
  return { staff, paymentMethods, canViewPhone: viewPhone };
}));
router.get('/sales/abonement-clients', auth, saleStaff, passSaleLookup('pass-sale-clients', async req =>
  sales.abonementClients(req.user.salonId, req.query.q, await canViewPhone(req))));
router.get('/sales/abonement-clients/:clientId', auth, saleStaff, passSaleLookup('pass-sale-client', async req => {
  const viewPhone = await canViewPhone(req);
  const { email, phone, ...client } = await sales.clientDetail(req.user.salonId, req.params.clientId);
  return viewPhone ? { ...client, phone } : client;
}));
router.post('/sales', auth, saleStaff, wrap('sale-create', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (bodyOf(req).certificates !== undefined) {
    const { consumeRate } = require('../services/resource-limits');
    if (!await consumeRate('certificate_code', `${req.user.salonId}:${req.user.userId}`, 60, 60))
      return res.status(429).json({ error: 'Слишком много попыток. Повторите через минуту.' });
  }
  res.status(201).json({ document: await sales.create(req.user.salonId, req.user.userId, bodyOf(req), {
    authorizeAbonement: q => assertAbonementAccess(req, 'sellAbonement', q),
    paidAbonementsOnly: req.user.role === 'admin_cashier',
    authorizeCertificate: async q => ({
      ...await require('../services/certificate-access').getCertificateAccess(req.user, {query:q}),
      canBackdate: req.user.role !== 'admin_cashier',
    }),
  }) });
}));

const stockAdmin = requireRole('owner', 'admin');
router.use(auth, (req, res, next) => {
  if (req.user.role === 'admin_cashier' && cashierStockAllowed(req.method, req.path)) return next();
  return stockAdmin(req, res, next);
});

// The full dictionaries include finance accounts, suppliers and staff.
router.get('/catalog-filters', wrap('catalog-filters', async (req, res) => {
  const salonId = req.user.salonId;
  const [storages, paths, localCategoriesList] = await Promise.all([
    store.listStorages(salonId), store.distinctCategoryPaths(salonId), localCategories.list(salonId),
  ]);
  res.json({ storages: storages.map(({ id, title }) => ({ id, title })),
    categories: paths.map(row => row.category_path), localCategories: localCategoriesList });
}));

// ── Настройки ──
router.get('/settings', wrap('settings', async (req, res) => res.json(await store.getSettings(req.user.salonId))));
router.put('/settings', requireRole('owner'), wrap('settings-save', async (req, res) => {
  const b = bodyOf(req); const p = {}; const errors = [];
  // enabled ставит только scripts/stock-opening.js (снимок остатков) — через API не меняется.
  for (const k of ['defaultSaleStorageId', 'defaultServiceStorageId']) {
    if (!(k in b)) continue;
    const n = optId(b[k]);
    if (Number.isNaN(n)) { errors.push(`${k}: id склада или null.`); continue; }
    if (n !== null) { const s = await store.storageById(req.user.salonId, n); if (!s) { errors.push(`${k}: склад не найден.`); continue; } }
    p[k] = n;
  }
  if (errors.length) return bad(res, errors);
  res.json(await store.saveSettings(req.user.salonId, p));
}));

// ── Справочники одним запросом (без походов в YClients) ──
router.get('/dictionaries', wrap('dictionaries', async (req, res) => {
  const salonId = req.user.salonId;
  const [storages, units, suppliers, staffRaw, paths, accounts, localPaths] = await Promise.all([
    store.listStorages(salonId), store.listUnits(salonId), store.listSuppliers(salonId),
    getReference(salonId, 'staff').catch(() => null), store.distinctCategoryPaths(salonId), require('../services/finance-manual').accounts(salonId),
    localCategories.list(salonId).catch(error => {
      if (error.code === '42P01') return [];
      throw error;
    })]);
  const staff = (Array.isArray(staffRaw) ? staffRaw : []).filter(s => s && !s.fired).map(s => ({ id: s.id, name: s.name, specialization: s.specialization || null }));
  const seen = new Set(); const categories = [];
  for (const r of paths) { const k = JSON.stringify(r.category_path); if (!seen.has(k)) { seen.add(k); categories.push(r.category_path); } }
  res.json({ storages, units, suppliers, staff, categories, accounts, localCategories: localPaths });
}));

// ── Склады ──
router.get('/storages', wrap('storages', async (req, res) => res.json(await store.listStorages(req.user.salonId))));
router.post('/storages/sync', wrap('storages-sync', async (req, res) => {
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id = $1', [req.user.salonId]);
  if (!salon) return res.status(404).json({ error: 'Салон не найден.' });
  res.json(await catalog.syncStorages(salon));
}));
router.post('/storages', wrap('storage-create', async (req, res) => {
  const b = bodyOf(req); const errors = [];
  if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 200) errors.push('Название: от 1 до 200 символов.');
  for (const k of ['forService', 'forSale']) if (k in b && typeof b[k] !== 'boolean') errors.push(`${k}: true или false.`);
  if (errors.length) return bad(res, errors);
  res.status(201).json(await store.insertLocalStorage(req.user.salonId, { title: b.title.trim(), forService: b.forService === true, forSale: b.forSale === true }));
}));
router.put('/storages/:id', wrap('storage-update', async (req, res) => {
  const sid = id(req); if (!sid) return res.status(400).json({ error: 'Некорректный id.' });
  const cur = await store.storageById(req.user.salonId, sid);
  if (!cur) return res.status(404).json({ error: 'Склад не найден.' });
  const b = bodyOf(req); const errors = []; const p = {};
  if ('isActive' in b) { if (typeof b.isActive !== 'boolean') errors.push('isActive: true или false.'); else p.isActive = b.isActive; }
  if (cur.yclients_storage_id === null) {
    if ('title' in b) { if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 200) errors.push('Название: от 1 до 200 символов.'); else p.title = b.title.trim(); }
    for (const k of ['forService', 'forSale']) if (k in b) { if (typeof b[k] !== 'boolean') errors.push(`${k}: true или false.`); else p[k] = b[k]; }
  }
  if (errors.length) return bad(res, errors);
  res.json(await store.updateStorage(req.user.salonId, sid, p));
}));

// ── Единицы ──
const unitBody = (b, partial) => {
  const errors = []; const p = {};
  if (!partial || 'title' in b) { if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 100) errors.push('Название: от 1 до 100 символов.'); else p.title = b.title.trim(); }
  if (!partial || 'shortTitle' in b) { if (typeof b.shortTitle !== 'string' || !b.shortTitle.trim() || b.shortTitle.trim().length > 50) errors.push('Сокращение: от 1 до 50 символов.'); else p.shortTitle = b.shortTitle.trim(); }
  return { errors, p };
};
router.get('/units', wrap('units', async (req, res) => res.json(await store.listUnits(req.user.salonId))));
router.post('/units', wrap('unit-create', async (req, res) => {
  const { errors, p } = unitBody(bodyOf(req), false); if (errors.length) return bad(res, errors);
  res.status(201).json(await store.insertLocalUnit(req.user.salonId, p));
}));
router.put('/units/:id', wrap('unit-update', async (req, res) => {
  const uid = id(req); if (!uid) return res.status(400).json({ error: 'Некорректный id.' });
  const { errors, p } = unitBody(bodyOf(req), true); if (errors.length) return bad(res, errors);
  const r = await store.updateUnit(req.user.salonId, uid, p);
  if (!r) return res.status(404).json({ error: 'Единица не найдена или пришла из YClients.' });
  res.json(r);
}));

// ── Поставщики ──
const supplierBody = (b, partial) => {
  const errors = []; const p = {};
  if (!partial || 'title' in b) { if (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 255) errors.push('Название: от 1 до 255 символов.'); else p.title = b.title.trim(); }
  for (const [k, max] of [['inn', 20], ['phone', 32], ['email', 120], ['contact', 255], ['comment', 2000]]) {
    if (!(k in b)) continue;
    const s = optStr(b[k], max); if (Number.isNaN(s)) errors.push(`${k}: не длиннее ${max} символов.`); else p[k] = s;
  }
  return { errors, p };
};
router.get('/suppliers', wrap('suppliers', async (req, res) => res.json(await store.listSuppliers(req.user.salonId))));
router.post('/suppliers', wrap('supplier-create', async (req, res) => {
  const { errors, p } = supplierBody(bodyOf(req), false); if (errors.length) return bad(res, errors);
  res.status(201).json(await store.insertSupplier(req.user.salonId, p));
}));
router.put('/suppliers/:id', wrap('supplier-update', async (req, res) => {
  const sid = id(req); if (!sid) return res.status(400).json({ error: 'Некорректный id.' });
  const { errors, p } = supplierBody(bodyOf(req), true); if (errors.length) return bad(res, errors);
  const r = await store.updateSupplier(req.user.salonId, sid, p);
  if (!r) return res.status(404).json({ error: 'Поставщик не найден.' });
  res.json(r);
}));
router.delete('/suppliers/:id', wrap('supplier-delete', async (req, res) => {
  const sid = id(req); if (!sid) return res.status(400).json({ error: 'Некорректный id.' });
  const r = await store.softDeleteSupplier(req.user.salonId, sid);
  if (!r) return res.status(404).json({ error: 'Поставщик не найден.' });
  res.json({ ok: true });
}));

// ── Категории и товары ──
router.get('/replenishment', wrap('replenishment', require('../services/stock/replenishment')));
router.get('/local-categories', wrap('category-list', async (req, res) => {
  res.json(await localCategories.list(req.user.salonId));
}));
router.post('/local-categories', wrap('category-create', async (req, res) => {
  res.status(201).json(await localCategories.save(req.user.salonId, null, bodyOf(req)));
}));
router.put('/local-categories/:id', wrap('category-update', async (req, res) => {
  const categoryId = id(req);
  if (!categoryId) return bad(res, ['Некорректная категория.']);
  res.json(await localCategories.save(req.user.salonId, categoryId, bodyOf(req)));
}));
router.post('/categories/sync', requireRole('owner'), wrap('categories-sync', async (req, res) => {
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id = $1', [req.user.salonId]);
  if (!salon) return res.status(404).json({ error: 'Салон не найден.' });
  res.json(await catalog.syncCategories(salon, { force: bodyOf(req).force === true }));
}));
router.get('/goods', wrap('goods', async (req, res) => {
  const goods = await store.listGoodsWithBalances(req.user.salonId, parseGoodsQuery(req.query));
  if (req.user.role !== 'admin_cashier') return res.json({ goods });
  res.json({ goods: goods.map(({ id, title, source, unit, service_unit, unit_equals, local_category, balances }) =>
    ({ id, title, source, unit, service_unit, unit_equals, local_category, balances })) });
}));
router.get('/goods/:id', wrap('good-card', async (req, res) => {
  const gid = id(req); if (!gid) return bad(res, ['Некорректный id.']);
  const card = await store.goodCard(req.user.salonId, gid);
  if (!card) return res.status(404).json({ error: 'Товар не найден.' });
  res.json(card);
}));
router.get('/goods/:id/movements', wrap('good-movements', async (req, res) => {
  const gid = id(req); if (!gid) return bad(res, ['Некорректный id.']);
  if (!(await store.goodById(req.user.salonId, gid))) return res.status(404).json({ error: 'Товар не найден.' });
  const { page, limit } = parseDocsQuery({ page: req.query && req.query.page, limit: req.query && req.query.limit });
  res.json(await store.listMovementsByGood(req.user.salonId, gid, { page, limit }));
}));
router.post('/goods', wrap('good-create', async (req, res) => {
  const b = bodyOf(req);
  const good = await catalog.createLocalGood(req.user.salonId, req.user.userId, b);
  const existing = await store.listGoods(req.user.salonId, {});
  const warnings = catalog.similarTitles(good.title, existing.filter(g => g.id !== good.id)).slice(0, 5)
    .map(g => `Похожий товар уже есть: «${g.title}».`);
  res.status(201).json({ good, warnings });
}));
router.put('/goods/:id', wrap('good-update', async (req, res) => {
  const gid = id(req); if (!gid) return res.status(400).json({ error: 'Некорректный id.' });
  res.json(await catalog.updateGood(req.user.salonId, gid, bodyOf(req)));
}));

// ── Остатки и документы ──
router.get('/balances', wrap('balances', async (req, res) => {
  const q = req.query || {}; const storageId = optId(q.storage);
  if (Number.isNaN(storageId)) return bad(res, ['Некорректный id склада.']);
  const [rows, goods] = await Promise.all([store.balances(req.user.salonId, { storageId }), store.listGoods(req.user.salonId)]);
  const byId = new Map(goods.map(g => [String(g.id), g]));
  const result = rows.map(r => {
    const g = byId.get(String(r.good_row_id)) || {};
    return { ...r, title: g.title, unit: g.unit, service_unit: g.service_unit, unit_equals: g.unit_equals,
      critical_amount: g.critical_amount, category_path: g.category_path, local_category: g.local_category };
  }).filter(r => (!q.category || documents.categoryMatches(r, q.category)) &&
    (q.only_negative !== '1' || Number(r.qty_base) < 0) &&
    (q.only_critical !== '1' || (r.critical_amount != null && Number(r.qty_base) <= Number(r.critical_amount) * (Number(r.unit_equals) || 1))));
  res.json(result);
}));
router.get('/documents', wrap('documents', async (req, res) => {
  res.json(await store.listDocuments(req.user.salonId, parseDocsQuery(req.query)));
}));
router.get('/operations/services', wrap('operation-services', async (req, res) => {
  res.json({ services: await operations.listOperationServices(req.user.salonId) });
}));
router.get('/operations/export', wrap('operations-export', async (req, res) => {
  await operationsExport.exportOperations(req.user.salonId, parseOperationsQuery(req.query), res);
}));
router.get('/operations', wrap('operations', async (req, res) => {
  const filters = parseOperationsQuery(req.query);
  // Client search also matches phone numbers. Keep the name-only counterparty filter.
  if (req.user.role === 'admin_cashier') filters.clientSearch = null;
  res.json(await operations.listOperations(req.user.salonId, filters));
}));
router.get('/reports/turnover', wrap('turnover', async (req, res) => {
  const rows = await store.turnover(req.user.salonId, parseTurnoverQuery(req.query));
  res.json({ rows });
}));
router.post('/documents', wrap('document-create', async (req, res) => {
  res.status(201).json(await documents.create(req.user.salonId, req.user.userId, bodyOf(req)));
}));
const receiptImport = require('../services/stock/import-lines');
const receiptUpload = require('multer')({ storage: require('multer').memoryStorage(),
  limits: { fileSize: receiptImport.MAX_BYTES, files: 1, fields: 0 } }).single('file');
router.post('/documents/import-lines', (req, res, next) => {
  receiptUpload(req, res, err => err ? bad(res, ['Нужен один файл до 2 МБ в поле file.']) : next());
}, wrap('document-import', async (req, res) => {
  const rows = await receiptImport.parseFile(req.file?.buffer);
  // Read only; use the transaction-aware catalog path without the UI's 2000-item cap.
  const goods = await store.listGoods(req.user.salonId, {}, async (sql, params) => ({ rows: await db.any(sql, params) }));
  res.json(receiptImport.matchRows(rows, goods));
}));
router.put('/documents/:id', wrap('document-update', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.json(await documents.update(req.user.salonId, req.user.userId, did, bodyOf(req)));
}));
router.get('/documents/:id/history', wrap('document-history', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.json(await stockHistory.load(req.user.salonId, did));
}));
router.get('/documents/:id', wrap('document', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.set('Cache-Control', 'no-store');
  res.json(await documents.detail(req.user.salonId, did));
}));
router.post('/documents/:id/payments/:paymentId/cancel', wrap('receipt-payment-cancel', async (req, res) => {
  res.json(await documents.cancelReceiptPayment(req.user.salonId, req.params.id, req.params.paymentId));
}));
router.post('/documents/:id/cancel', wrap('document-cancel', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.set('Cache-Control', 'no-store');
  res.json(await documents.cancel(req.user.salonId, req.user.userId, did, bodyOf(req).reason,
    q => authorizeAbonementCancellation(req, q)));
}));
router.post('/inventories', wrap('inventory-create', async (req, res) => {
  res.status(201).json(await documents.inventoryCreate(req.user.salonId, req.user.userId, bodyOf(req)));
}));
router.get('/inventories/:id', wrap('inventory', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.json(await documents.detail(req.user.salonId, did, true));
}));
router.put('/inventories/:id/lines', wrap('inventory-lines', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.json(await documents.inventorySetLines(req.user.salonId, did, bodyOf(req).lines));
}));
router.post('/inventories/:id/post', wrap('inventory-post', async (req, res) => {
  const did = id(req); if (!did) return bad(res, ['Некорректный id.']);
  res.json(await documents.inventoryPost(req.user.salonId, req.user.userId, did));
}));
router.post('/openings/reset', requireRole('owner'), wrap('opening-reset', async (req, res) => {
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id = $1', [req.user.salonId]);
  if (!salon) return res.status(404).json({ error: 'Салон не найден.' });
  res.json(await documents.openingReset(salon, req.user.userId, bodyOf(req)));
}));

async function salePaymentMethods(salonId) {
  const { get } = require('../services/finance-payment-defaults');
  const settings = await get(salonId);
  const methods = { cash: settings.sale?.cash?.enabled !== false, card: settings.sale?.card?.enabled !== false };
  if (['cash','card'].some(method => settings.sale?.[method]?.accountId != null)) {
    const accounts = await require('../services/finance-cashboxes').available(salonId);
    methods.titles = {};
    for (const method of ['cash','card']) {
      const id = settings.sale?.[method]?.accountId;
      if (id == null) continue;
      const account = accounts.find(a => a.id === id && a.method === method);
      if (account) methods.titles[method] = account.title;
      else methods[method] = false;
    }
  }
  return methods;
}
router.get('/sales/payment-methods', wrap('sale-payment-methods', async (req, res) => {
  res.json(await salePaymentMethods(req.user.salonId));
}));
router.post('/sales/:id/payments', wrap('sale-payment', async (req, res) => {
  const saleId = id(req); if (!saleId) return bad(res, ['Некорректный id продажи.']);
  res.set('Cache-Control', 'no-store');
  res.status(201).json(await sales.addPayment(req.user.salonId, req.user.userId, saleId, bodyOf(req),
    q => assertAbonementAccess(req, 'sellAbonement', q)));
}));
router.post('/goods/:id/code-reservations', wrap('goods-code-reservation', async (req, res) => {
  const goodId = id(req); if (!goodId) return bad(res, ['Некорректный id товара.']);
  const b = bodyOf(req);
  res.status(201).json(await appointmentGoods.reserveCode(req.user.salonId, req.user.userId, goodId, b.requestId,
    q => assertAbonementAccess(req, 'sellAbonement', q)));
}));
router.get('/clients/:clientId', wrap('sale-client', async (req, res) => {
  res.json(await sales.clientDetail(req.user.salonId, req.params.clientId));
}));
router.get('/clients/:clientId/purchases', wrap('client-purchases', async (req, res) => {
  const clientId = Number(req.params.clientId);
  if (!Number.isSafeInteger(clientId) || clientId <= 0) return bad(res, ['Некорректный id клиента.']);
  res.json(await store.listPurchasesByClient(req.user.salonId, clientId));
}));

const consumables = require('../services/stock/consumables');
const recordIdOf = req => { const n=Number(req.params.recordId); if(!Number.isSafeInteger(n)||n===0) throw new StockError('Некорректный id записи.',400); return n; };
router.get('/records/:recordId/goods', wrap('record-goods', async(req,res) => {
  const clientId = req.query && req.query.clientId != null ? Number(req.query.clientId) : null;
  res.json(await appointmentGoods.get(req.user.salonId, recordIdOf(req), clientId));
}));
router.put('/records/:recordId/goods', wrap('record-goods-save', async(req,res) => {
  res.json(await appointmentGoods.save(req.user.salonId, req.user.userId, recordIdOf(req), bodyOf(req), {
    authorizeAbonement: q => assertAbonementAccess(req, 'sellAbonement', q),
    authorizeAbonementCancel: q => assertAbonementAccess(req, 'refundAbonement', q),
  }));
}));
async function visitAccess(req) {
  if (req.user.role !== 'admin_cashier') return null;
  const scope = await journalScope.resolve(req.user.salonId, await getJournalAccess(req.user));
  const rights = await getAppointmentAccess(req.user);
  if (req.method === 'PUT' && !rights.editComposition) journalScope.deny();
  return {
    editable: rights.editComposition === true,
    check({ staffId, date }) {
      const day = date instanceof Date ? moscowParts(date.toISOString())?.date
        : /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : moscowParts(date)?.date;
      scope.check({ staffId, date: day });
    },
  };
}
router.get('/records/:recordId/consumables', wrap('record-consumables', async (req, res) => {
  const access = await visitAccess(req);
  const data = await consumables.forRecord(req.user.salonId, recordIdOf(req), access?.check);
  if (access && !access.editable) data.editable = false;
  res.json(data);
}));
router.put('/records/:recordId/consumables', wrap('record-consumables-save', async (req, res) => {
  const access = await visitAccess(req);
  res.json(await consumables.updateBatch(req.user.salonId, req.user.userId, recordIdOf(req), bodyOf(req), access?.check));
}));
router.put('/records/:recordId/consumables/:serviceId', wrap('record-consumables-update', async(req,res)=>{
  const serviceId=Number(req.params.serviceId); if(!Number.isSafeInteger(serviceId)||serviceId===0) return bad(res,['Некорректный id услуги.']);
  res.json(await consumables.update(req.user.salonId,req.user.userId,recordIdOf(req),serviceId,bodyOf(req)));
}));
module.exports = router;
