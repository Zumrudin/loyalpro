'use strict';
// /api/economics — экономика процедур. Владелец и администраторы (зарплаты и закупки).
// Валидация недоверчивая, как parseRuleBody в routes/reminders.js: тела вне
// контракта — 400 с причиной. Парсеры вынесены наружу ради теста без HTTP.
// ВНИМАНИЕ: поля JWT — req.user.salonId и req.user.userId (НЕ salon_id).
// Любая мутация, влияющая на отчёт, сбрасывает его кэш (report.invalidate).
const router = require('express').Router();
const { auth, requireRole } = require('../middleware/auth');
const { db } = require('../db');
const store = require('../services/economics/store');
const report = require('../services/economics/report');
const sync = require('../services/economics/sync');
const abonements = require('../services/economics/abonements');
const goodsPayroll = require('../services/economics/payroll-goods');
const { FIXED_CATEGORIES } = require('../services/economics/fixed-categories');
const { EQUIPMENT_SEED } = require('../services/economics/equipment-seed');
const { equipmentMonthly } = require('../services/economics/allocation');
const { createLogger } = require('../logger');
const { resolvePeriod: resolvePeriodShared, isCalendarDate } = require('../utils/period');
const { loadCatalog } = require('../services/economics/catalog');
const { buildDictionaries } = require('../services/economics/dictionaries');
const { schemeLineConflicts, conflictText, assignmentsOverlap } = require('../services/economics/pay-rules');
const logger = createLogger('EconomicsAPI');

const MAX_PERIOD_DAYS = 731;
const PAY_BASES = ['gross', 'net_of_materials'];
const MAX_SCHEME_LINES = 50;
const DRIVERS = ['minutes', 'visits'];

// Безопасная проверка (общая с utils/period): '9999-99-99' раньше давал Invalid Date →
// toISOString() бросал RangeError до try асинхронного хендлера.
const isDate = isCalendarDate;
// null/''/undefined → null; положительное целое → число; иначе NaN.
const optInt = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' && typeof v !== 'string') return NaN;
  const s = String(v).trim();
  if (!/^\d{1,15}$/.test(s) || Number(s) <= 0) return NaN;
  return Number(s);
};
function parsePeriodDays(from, to) { return Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1; }

function parseStaffIds(value) {
  if (value === undefined || value === '') return { value: [] };
  if (typeof value !== 'string' || value.length > 2000) return { error: 'staff_ids — список id через запятую (до 100)' };
  const parts = value.split(',');
  if (parts.length > 100 || parts.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    return { error: 'staff_ids — до 100 целых положительных id через запятую' };
  }
  return { value: [...new Set(parts.map(Number))].sort((a, b) => a - b) };
}

// Период — общий помощник с дашбордом (utils/period.js): from/to или
// period=today|day|week|month|quarter|N. Мусор бросает PeriodError → 400.
function resolvePeriod(req) { return resolvePeriodShared((req && req.query) || {}); }

function parseIdList(v, label) {
  if (v === undefined || v === null) return { value: [] };
  if (!Array.isArray(v)) return { error: `${label} — список` };
  const ids = v.map(optInt);
  if (ids.some(x => !x)) return { error: `${label} — целые положительные id` };
  return { value: [...new Set(ids)] };
}
// Новые линии содержат тип позиции и режим оплаты. Старый формат принимается
// для совместимости API и сохраняет расчёт с фиксом за визит.
function parsePayScheme(b) {
  b = b || {};
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!title || title.length > 120) return { error: 'Название схемы — 1–120 символов' };
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > MAX_SCHEME_LINES) return { error: `Линии — список из 1–${MAX_SCHEME_LINES}` };
  const lines = [];
  for (const [i, l] of b.lines.entries()) {
    const n = i + 1;
    if (!l || typeof l !== 'object' || Array.isArray(l)) return { error: `Линия ${n}: объект` };
    const explicit = ['itemType', 'payType', 'fixedPerUnit', 'goods', 'goodsCategories'].some(key => Object.hasOwn(l, key));
    if (explicit && !['service', 'goods'].includes(l.itemType)) return { error: `Линия ${n}: тип позиции service или goods` };
    if (explicit && !['percent', 'fixed'].includes(l.payType)) return { error: `Линия ${n}: тип оплаты percent или fixed` };
    const unitFixed = explicit && l.payType === 'fixed';
    const percent = unitFixed && l.percent == null ? 0
      : typeof l.percent === 'number' || typeof l.percent === 'string' ? Number(l.percent) : NaN;
    if (l.percent === '' || !Number.isFinite(percent) || percent < 0 || percent > 100) return { error: `Линия ${n}: процент 0–100` };
    const base = unitFixed && l.base == null ? 'gross' : l.base;
    if (!PAY_BASES.includes(base)) return { error: `Линия ${n}: база gross или net_of_materials` };
    if (l.itemType === 'goods' && base !== 'gross') return { error: `Линия ${n}: база для товаров — gross` };
    let mult = null;
    if (!(l.payrollMultiplier === undefined || l.payrollMultiplier === null || l.payrollMultiplier === '')) {
      mult = (typeof l.payrollMultiplier === 'number' || typeof l.payrollMultiplier === 'string') ? Number(l.payrollMultiplier) : NaN;
      if (!Number.isFinite(mult) || mult < 1 || mult > 3) return { error: `Линия ${n}: коэффициент ФОТ 1–3 (пусто — из настроек)` };
    }
    const fixed = l.fixedPerVisit == null || l.fixedPerVisit === '' ? 0
      : typeof l.fixedPerVisit === 'number' || typeof l.fixedPerVisit === 'string' ? Number(l.fixedPerVisit) : NaN;
    if (!Number.isFinite(fixed) || fixed < 0 || fixed > 1e7) return { error: `Линия ${n}: фикс за визит ≥ 0` };
    const cats = parseIdList(l.categories, `Линия ${n}: категории`); if (cats.error) return cats;
    const svcs = parseIdList(l.services, `Линия ${n}: услуги`); if (svcs.error) return svcs;
    if (!explicit) {
      lines.push({ percent, base, payroll_multiplier: mult, fixed_per_visit: fixed, categories: cats.value, services: svcs.value });
      continue;
    }
    const fixedPerUnit = !unitFixed && (l.fixedPerUnit == null || l.fixedPerUnit === '') ? 0
      : (typeof l.fixedPerUnit === 'number' || typeof l.fixedPerUnit === 'string') && l.fixedPerUnit !== '' ? Number(l.fixedPerUnit) : NaN;
    if (!Number.isFinite(fixedPerUnit) || fixedPerUnit < 0 || fixedPerUnit > 1e7) return { error: `Линия ${n}: фикс за единицу ≥ 0` };
    if (fixed > 0) return { error: `Линия ${n}: для новой линии укажите фикс за единицу` };
    if ((unitFixed && percent > 0) || (!unitFixed && fixedPerUnit > 0)) return { error: `Линия ${n}: выберите процент или фикс` };
    const goods = parseIdList(l.goods, `Линия ${n}: товары`); if (goods.error) return goods;
    const goodsCats = parseIdList(l.goodsCategories, `Линия ${n}: категории товаров`); if (goodsCats.error) return goodsCats;
    const isGoods = l.itemType === 'goods';
    if (isGoods ? cats.value.length || svcs.value.length : goods.value.length || goodsCats.value.length) {
      return { error: `Линия ${n}: услуги и товары задаются в разных линиях` };
    }
    const targets = isGoods ? { goods: goods.value, goods_categories: goodsCats.value } : { categories: cats.value, services: svcs.value };
    lines.push({ item_type: l.itemType, pay_type: l.payType, percent, fixed_per_unit: fixedPerUnit, base, payroll_multiplier: mult, ...targets });
  }
  const conflicts = schemeLineConflicts(lines);
  if (conflicts.length) return { error: conflictText(conflicts[0]) };
  const note = typeof b.note === 'string' ? b.note.slice(0, 500) : '';
  return { value: { title, note, lines } };
}
function parsePayAssignment(b) {
  b = b || {};
  const staff = optInt(b.staffYcId), scheme = optInt(b.schemeId);
  if (!staff) return { error: 'Сотрудник — обязательное поле' };
  if (!scheme) return { error: 'Схема — обязательное поле' };
  const vf = b.validFrom || null, vt = b.validTo || null;
  if ((vf && !isDate(vf)) || (vt && !isDate(vt))) return { error: 'Дата в формате YYYY-MM-DD' };
  if (vf && vt && vf > vt) return { error: 'Период: начало позже конца' };
  return { value: { staff_yc_id: staff, scheme_id: scheme, valid_from: vf, valid_to: vt, note: String(b.note || '').slice(0, 500) } };
}

function parseSettings(b) {
  b = b || {};
  const mult = typeof b.payrollMultiplier === 'number' || typeof b.payrollMultiplier === 'string' ? Number(b.payrollMultiplier) : NaN;
  if (b.payrollMultiplier === '' || !Number.isFinite(mult) || mult < 1 || mult > 3) return { error: 'Множитель ФОТ 1–3' };
  if (!DRIVERS.includes(b.allocationDriver)) return { error: 'Драйвер: minutes или visits' };
  const usn = b.usnRate === undefined ? 15 : (typeof b.usnRate === 'number' || typeof b.usnRate === 'string') && b.usnRate !== '' ? Number(b.usnRate) : NaN;
  if (!Number.isFinite(usn) || usn < 0 || usn > 50) return { error: 'Ставка УСН 0–50' };
  const acq = b.acquiring === undefined ? {} : b.acquiring;
  if (!acq || typeof acq !== 'object' || Array.isArray(acq)) return { error: 'Эквайринг — объект {касса: процент}' };
  const entries = Object.entries(acq);
  if (entries.length > 50) return { error: 'Эквайринг: слишком много касс' };
  const acquiring = {};
  for (const [k, v] of entries) {
    const key = String(k).slice(0, 128);
    const pct = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
    if (!key || key === '__proto__' || v === '' || !Number.isFinite(pct) || pct < 0 || pct > 10) return { error: `Эквайринг «${key}»: процент 0–10` };
    acquiring[key] = pct;
  }
  return { value: { payroll_multiplier: mult, pay_base_includes_bonuses: b.payBaseIncludesBonuses === true, allocation_driver: b.allocationDriver, usn_rate: usn, acquiring } };
}

function parsePriceBody(b) {
  b = b || {};
  if (b.unitPrice === null) return { value: null };
  const p = typeof b.unitPrice === 'number' || typeof b.unitPrice === 'string' ? Number(b.unitPrice) : NaN;
  if (b.unitPrice === '' || !Number.isFinite(p) || p <= 0 || p > 1e7) return { error: 'Цена — число больше 0 (null — снять)' };
  return { value: p };
}

function parseManualCard(b) {
  b = b || {};
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!title || title.length > 500) return { error: 'Название нормы 1–500 символов' };
  const raw = Array.isArray(b.items) ? b.items : [];
  if (!raw.length || raw.length > 100) return { error: 'Нужна хотя бы одна позиция (не больше 100)' };
  const items = [];
  for (const [i, it] of raw.entries()) {
    const local = it?.goodRowId != null;
    const gid = optInt(local ? it.goodRowId : it?.goodId);
    const amount = it && (typeof it.amount === 'number' || typeof it.amount === 'string') && it.amount !== '' ? Number(it.amount) : NaN;
    if (!gid || (local && it.goodId != null)) return { error: `Позиция ${i + 1}: товар — целый id` };
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e7) return { error: `Позиция ${i + 1}: количество больше 0` };
    items.push({ ...(local ? { good_row_id: gid } : { good_id: gid }), amount, unit: it.unit ? String(it.unit).slice(0, 50) : null, price_at_sync: null, title: null });
  }
  return { value: { title, items } };
}

async function salonOf(req) {
  return db.oneOrNone('SELECT * FROM salons WHERE id=$1', [req.user.salonId]);
}
// Синхронный и не бросающий: зовётся до try асинхронного хендлера (Express 4
// не ловит rejection — исключение здесь уронило бы процесс).
function periodOr400(req, res) {
  let p;
  try { p = resolvePeriod(req); } catch (e) { res.status(400).json({ error: 'Некорректный период' }); return null; }
  const days = parsePeriodDays(p.from, p.to);
  if (!(days >= 1 && days <= MAX_PERIOD_DAYS)) { res.status(400).json({ error: `Период не больше ${MAX_PERIOD_DAYS} дней` }); return null; }
  return p;
}
// Отчётные ручки: салон должен существовать (иначе 404, а не TypeError в отчёте).
async function salonOr404(req, res) {
  const salon = await salonOf(req);
  if (!salon) { res.status(404).json({ error: 'Салон не найден' }); return null; }
  return salon;
}
const fail = (res, label) => (e) => { logger.warn(`${label}: ${e.message}`); res.status(500).json({ error: e.message }); };
const idParam = (v) => Number(v);

router.get('/tech-cards', auth, requireRole('owner', 'admin', 'admin_cashier'), async (req, res) => {
  try {
    const sid = req.user.salonId;
    const cards = await store.listTechCards(sid);
    const bindingServices = req.query?.catalog === '1' ? await store.listCardBindingServices(sid) : undefined;
    res.json({ cards, bindingServices });
  } catch (e) { fail(res, 'tech-cards')(e); }
});

router.use(auth, requireRole('owner', 'admin'));

// ── отчёт ──
router.get('/services', async (req, res) => {
  const p = periodOr400(req, res); if (!p) return;
  const staff = parseStaffIds(req.query.staff_ids); if (staff.error) return res.status(400).json({ error: staff.error });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const r = await report.buildReport(salon, p.from, p.to, { staffIds: staff.value, includeStaffOptions: true });
    res.json({ from: p.from, to: p.to, services: r.byService, byServiceStaff: r.byServiceStaff, summary: r.summary, settings: r.settings,
      staffIds: staff.value, byStaff: r.byStaff, staffOptions: r.staffOptions, salonContext: r.salonContext });
  } catch (e) { fail(res, 'services')(e); }
});
router.get('/services/:serviceId(\\d+)', async (req, res) => {
  const p = periodOr400(req, res); if (!p) return;
  const staff = parseStaffIds(req.query.staff_ids); if (staff.error) return res.status(400).json({ error: staff.error });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const d = await report.serviceDetail(salon, idParam(req.params.serviceId), p.from, p.to, { staffIds: staff.value });
    if (!d) return res.status(404).json({ error: 'Услуга без визитов в периоде' });
    res.json({ from: p.from, to: p.to, ...d, staffIds: staff.value });
  } catch (e) { fail(res, 'service detail')(e); }
});
router.get('/coverage', async (req, res) => {
  const p = periodOr400(req, res); if (!p) return;
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    res.json({ from: p.from, to: p.to, ...(await report.coverage(salon, p.from, p.to)) });
  } catch (e) { fail(res, 'coverage')(e); }
});

// ── товары и цены ──
router.get('/goods', async (req, res) => {
  try {
    const search = String(req.query.search || '').slice(0, 100);
    res.json({ goods: await store.listGoods(req.user.salonId, { search, onlyConsumables: req.query.only_consumables === '1' }) });
  } catch (e) { fail(res, 'goods')(e); }
});
router.get('/goods/:goodId(\\d+)/receipts', async (req, res) => {
  try { res.json({ receipts: await store.listReceipts(req.user.salonId, idParam(req.params.goodId)) }); }
  catch (e) { fail(res, 'receipts')(e); }
});
router.put('/goods/:goodId(\\d+)/price', async (req, res) => {
  const p = parsePriceBody(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try {
    await store.setPriceOverride(req.user.salonId, idParam(req.params.goodId), p.value, req.body && req.body.note, req.user.userId);
    report.invalidate(req.user.salonId);
    res.json({ ok: true });
  } catch (e) { fail(res, 'price override')(e); }
});

// ── техкарты (статические пути — до /:id) ──
// Под общей занятостью салона (sync.runExclusive): ручной импорт, ручной /sync и
// ночной проход взаимно исключаются — двойной клик или клик ночью дают 409.
router.post('/tech-cards/sync', async (req, res) => {
  const sid = req.user.salonId;
  if (sync.isRunning(sid)) return res.status(409).json({ error: 'Синхронизация уже идёт' });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const r = await sync.runExclusive(sid, () => sync.syncTechCards(salon));
    report.invalidate(sid);
    res.json(r);
  } catch (e) { if (e.code === 'BUSY') return res.status(409).json({ error: e.message }); fail(res, 'tech-cards sync')(e); }
});
async function localMaterialsExist(salonId, card) {
  const ids = [...new Set(card.items.filter(it => it.good_row_id).map(it => it.good_row_id))];
  if (!ids.length) return true;
  const rows = await db.any('SELECT id FROM yclients_goods_catalog WHERE salon_id=$1 AND id=ANY($2::bigint[])', [salonId, ids]);
  return rows.length === ids.length;
}
router.post('/tech-cards', async (req, res) => {
  const p = parseManualCard(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try {
    if (!await localMaterialsExist(req.user.salonId, p.value)) return res.status(400).json({ error: 'Товар не найден на складе салона.' });
    const id = await store.insertManualCard(req.user.salonId, p.value); report.invalidate(req.user.salonId); res.json({ id }); }
  catch (e) { fail(res, 'tech-card create')(e); }
});
router.put('/tech-cards/:id(\\d+)', async (req, res) => {
  const p = parseManualCard(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try {
    if (!await localMaterialsExist(req.user.salonId, p.value)) return res.status(400).json({ error: 'Товар не найден на складе салона.' });
    const ok = await store.updateManualCard(req.user.salonId, idParam(req.params.id), p.value);
    if (!ok) return res.status(404).json({ error: 'Норма не найдена или не ручная' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'tech-card update')(e); }
});
router.delete('/tech-cards/:id(\\d+)', async (req, res) => {
  try {
    const ok = await store.deleteManualCard(req.user.salonId, idParam(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Норма не найдена или не ручная' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'tech-card delete')(e); }
});
router.put('/services/:serviceId(-?\\d+)/tech-card', async (req, res) => {
  const sid = req.user.salonId; const serviceYcId = idParam(req.params.serviceId);
  const b = req.body || {};
  const staff = optInt(b.staffYcId); if (Number.isNaN(staff)) return res.status(400).json({ error: 'staffYcId — целое' });
  // Отвязка — только явным DELETE (ниже): пустой techCardId раньше молча удалял привязку.
  const cardId = optInt(b.techCardId);
  if (!cardId) return res.status(400).json({ error: 'Нужен techCardId (снять привязку — DELETE)' });
  try {
    if (!Number.isSafeInteger(serviceYcId) || !serviceYcId ||
        (serviceYcId < 0 && !await store.localCardServiceExists(sid, -serviceYcId)))
      return res.status(400).json({ error: 'Услуга не найдена в каталоге салона.' });
    if (!(await store.techCardExists(sid, cardId))) return res.status(400).json({ error: 'Техкарта не найдена' });
    await store.upsertServiceTechCard(sid, { serviceYcId, staffYcId: staff, techCardId: cardId, source: 'manual' });
    report.invalidate(sid); res.json({ ok: true });
  } catch (e) { fail(res, 'service tech-card')(e); }
});
// Снять РУЧНУЮ привязку (?staffYcId= — для сотрудника, без него — общую). removed=0 —
// ручной привязки не было (выученные/найденные не снимаются: ночной проход вернул бы их).
router.delete('/services/:serviceId(-?\\d+)/tech-card', async (req, res) => {
  const sid = req.user.salonId; const serviceYcId = idParam(req.params.serviceId);
  const staff = optInt((req.query || {}).staffYcId); if (Number.isNaN(staff)) return res.status(400).json({ error: 'staffYcId — целое' });
  try {
    const removed = await store.clearServiceTechCard(sid, serviceYcId, staff);
    if (removed) report.invalidate(sid);
    res.json({ ok: true, removed });
  } catch (e) { fail(res, 'service tech-card clear')(e); }
});
router.post('/services/:serviceId(\\d+)/tech-card/lookup', async (req, res) => {
  const staffIds = (Array.isArray(req.body && req.body.staffYcIds) ? req.body.staffYcIds : []).map(optInt).filter(x => x && !Number.isNaN(x));
  if (!staffIds.length) return res.status(400).json({ error: 'Нужен список staffYcIds' });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const r = await sync.lookupTechCardForService(salon, idParam(req.params.serviceId), staffIds);
    report.invalidate(req.user.salonId); res.json(r);
  } catch (e) { fail(res, 'tech-card lookup')(e); }
});

// ── справочники для правил оплаты и аппаратов ──
router.get('/dictionaries', async (req, res) => {
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const [local, staff, recentServices, goods] = await Promise.all([
      loadCatalog(salon.id), store.listDictionaryStaff(salon.id), store.listRecentServices(salon.id),
      goodsPayroll.dictionaries(salon.id),
    ]);
    const d = buildDictionaries({ ...local, staff, recentServices });
    d.degraded = false;
    d.unlinked_services = local.unlinkedServices;
    res.json({ ...d, ...goods });
  } catch (e) { fail(res, 'dictionaries')(e); }
});

// ── схемы оплаты и назначения ──
router.get('/pay-schemes', async (req, res) => {
  const sid = req.user.salonId;
  try {
    const [schemes, assignments] = await Promise.all([store.listPaySchemes(sid), store.listPayAssignments(sid)]);
    res.json({ schemes: schemes.map(s => ({ ...s, assigned: [...new Set(assignments.filter(a => a.scheme_id === s.id).map(a => a.staff_yc_id))] })), assignments });
  } catch (e) { fail(res, 'pay-schemes')(e); }
});
router.post('/pay-schemes', async (req, res) => {
  const p = parsePayScheme(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try { const id = await store.insertPayScheme(req.user.salonId, p.value); report.invalidate(req.user.salonId); res.json({ id }); } catch (e) { fail(res, 'pay-scheme create')(e); }
});
router.put('/pay-schemes/:id(\\d+)', async (req, res) => {
  const p = parsePayScheme(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try {
    const ok = await store.updatePayScheme(req.user.salonId, idParam(req.params.id), p.value);
    if (!ok) return res.status(404).json({ error: 'Схема не найдена' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'pay-scheme update')(e); }
});
// Удаление назначенной схемы — 409, а не каскад: оплата — деньги, обнулять расчёт по врачу молча нельзя.
router.delete('/pay-schemes/:id(\\d+)', async (req, res) => {
  try {
    const r = await store.deletePayScheme(req.user.salonId, idParam(req.params.id));
    if (r === 'assigned') return res.status(409).json({ error: 'Схема назначена специалистам — сначала снимите назначения' });
    if (r !== 'deleted') return res.status(404).json({ error: 'Схема не найдена' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'pay-scheme delete')(e); }
});
async function checkAssignment(sid, v, selfId) {
  if (!(await store.paySchemeExists(sid, v.scheme_id))) return 'Схема не найдена';
  const clash = assignmentsOverlap(await store.listPayAssignments(sid), { ...v, id: selfId });
  if (clash.length) return `Период пересекается с назначением #${clash[0].id} (${clash[0].valid_from || '…'} — ${clash[0].valid_to || '…'})`;
  return null;
}
router.post('/pay-assignments', async (req, res) => {
  const p = parsePayAssignment(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try {
    const err = await checkAssignment(req.user.salonId, p.value, null); if (err) return res.status(400).json({ error: err });
    const id = await store.insertPayAssignment(req.user.salonId, p.value); report.invalidate(req.user.salonId); res.json({ id });
  } catch (e) { fail(res, 'pay-assignment create')(e); }
});
router.put('/pay-assignments/:id(\\d+)', async (req, res) => {
  const p = parsePayAssignment(req.body); if (p.error) return res.status(400).json({ error: p.error });
  const id = idParam(req.params.id);
  try {
    const err = await checkAssignment(req.user.salonId, p.value, id); if (err) return res.status(400).json({ error: err });
    const ok = await store.updatePayAssignment(req.user.salonId, id, p.value);
    if (!ok) return res.status(404).json({ error: 'Назначение не найдено' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'pay-assignment update')(e); }
});
router.delete('/pay-assignments/:id(\\d+)', async (req, res) => {
  try {
    const ok = await store.deletePayAssignment(req.user.salonId, idParam(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Назначение не найдено' });
    report.invalidate(req.user.salonId); res.json({ ok: true });
  } catch (e) { fail(res, 'pay-assignment delete')(e); }
});

// ── настройки ──
router.get('/settings', async (req, res) => {
  try { res.json({ settings: await store.getSettings(req.user.salonId), accounts: await store.listAccounts(req.user.salonId) }); }
  catch (e) { fail(res, 'settings')(e); }
});
router.put('/settings', async (req, res) => {
  const p = parseSettings(req.body); if (p.error) return res.status(400).json({ error: p.error });
  try { await store.saveSettings(req.user.salonId, p.value); report.invalidate(req.user.salonId); res.json({ ok: true, settings: p.value }); }
  catch (e) { fail(res, 'settings save')(e); }
});

// ── ручной ночной проход ──
router.post('/sync', async (req, res) => {
  const sid = req.user.salonId;
  if (sync.isRunning(sid)) return res.status(409).json({ error: 'Синхронизация уже идёт' });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const r = await sync.runNightly(salon); report.invalidate(sid); res.json(r);
  } catch (e) { if (e.code === 'BUSY') return res.status(409).json({ error: e.message }); fail(res, 'sync')(e); }
});

// ── сверка оплаты врача с «Расчётом зарплат» YClients (ничего не пересчитывает) ──
router.get('/payroll-check', async (req, res) => {
  const m = parseMonth(req.query.month);
  if (!m) return res.status(400).json({ error: 'month в формате YYYY-MM' });
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    res.json(await report.payrollCheck(salon, m.slice(0, 7)));
  } catch (e) { fail(res, 'payroll-check')(e); }
});

// Reads YClients; writes only the local payroll evidence mirror. The same lock
// as nightly economics prevents overlapping batches from consuming the quota.
router.post('/payroll-sync', async (req, res) => {
  const rawMonth = req.body && req.body.month;
  const month = typeof rawMonth === 'string' && !rawMonth.startsWith('0000-') ? parseMonth(rawMonth) : null;
  if (!month) return res.status(400).json({ error: 'month в формате YYYY-MM' });
  const before = req.body.refreshBefore;
  if (before !== undefined && (typeof before !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(before)
    || !Number.isFinite(Date.parse(before)) || Date.parse(before)>Date.now())) {
    return res.status(400).json({ error: 'Некорректная дата начала обновления' });
  }
  const refreshBefore = before || new Date().toISOString();
  try {
    const salon = await salonOr404(req, res); if (!salon) return;
    const key = month.slice(0,7);
    const { daysInMonth } = require('../services/economics/allocation');
    const result = await sync.runExclusive(salon.id, () => abonements.syncPeriod(salon,
      `${key}-01`, `${key}-${String(daysInMonth(key)).padStart(2,'0')}`, { limit: 20, refreshBefore }));
    report.invalidate(salon.id);
    res.json({ ...result, refreshBefore });
  } catch (e) {
    if (e.code === 'BUSY') return res.status(409).json({ error: 'Синхронизация уже идёт' });
    // No upstream payload or request URL (may contain private identifiers).
    res.status(502).json({ error: 'Не удалось обновить данные абонементов. Повторите позже.' });
  }
});

// ── постоянные расходы и аппараты ──
// Число: только number/string, пустая строка — не число (Number('') === 0 молча пропустил бы).
const numOf = (v) => ((typeof v === 'number' || typeof v === 'string') && String(v).trim() !== '' ? Number(v) : NaN);
function parseMonth(s) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || '')) ? `${s}-01` : null; }
function parseFixedCost(b) {
  b = b || {};
  if (!FIXED_CATEGORIES.includes(b.category)) return { error: 'Неизвестная категория расходов' };
  const amount = numOf(b.amountMonth);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e9) return { error: 'Сумма в месяц ≥ 0' };
  const mf = parseMonth(b.monthFrom); if (!mf) return { error: 'Месяц начала в формате YYYY-MM' };
  const mt = b.monthTo ? parseMonth(b.monthTo) : null; if (b.monthTo && !mt) return { error: 'Месяц окончания в формате YYYY-MM' };
  if (mt && mt < mf) return { error: 'Период: конец раньше начала' };
  return { value: { category: b.category, title: String(b.title || '').trim().slice(0, 255), amount_month: amount, month_from: mf, month_to: mt, note: String(b.note || '').slice(0, 500) } };
}
function parseEquipment(b) {
  b = b || {};
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 255) return { error: 'Название 1–255 символов' };
  const price = numOf(b.purchasePrice); if (!Number.isFinite(price) || price < 0 || price > 1e9) return { error: 'Цена покупки ≥ 0' };
  const pd = b.purchaseDate || null; if (pd && !isDate(pd)) return { error: 'Дата покупки YYYY-MM-DD' };
  const life = b.usefulLifeMonths === undefined ? 60 : numOf(b.usefulLifeMonths);
  if (!Number.isInteger(life) || life < 1 || life > 240) return { error: 'Срок службы 1–240 месяцев' };
  const res = b.residualPct === undefined ? 0 : numOf(b.residualPct); if (!Number.isFinite(res) || res < 0 || res > 100) return { error: 'Остаточная стоимость 0–100 %' };
  const mm = b.maintenanceMonthly === undefined ? 0 : numOf(b.maintenanceMonthly); if (!Number.isFinite(mm) || mm < 0 || mm > 1e9) return { error: 'ТО в месяц ≥ 0' };
  if (b.serviceIds !== undefined && !Array.isArray(b.serviceIds)) return { error: 'service_ids — список' };
  const ids = (b.serviceIds || []).map(optInt);
  if (ids.some(x => !x)) return { error: 'service_ids — целые id услуг' };
  return { value: { name, purchase_price: price, purchase_date: pd, useful_life_months: life, residual_pct: res, maintenance_monthly: mm, service_ids: [...new Set(ids)], is_active: b.isActive !== false, note: String(b.note || '').slice(0, 500) } };
}

const crud = (prefix, { list, parse, insert, update, remove, decorate }) => {
  router.get(`/${prefix}`, async (req, res) => { try { const rows = await list(req.user.salonId); res.json({ rows: decorate ? rows.map(decorate) : rows }); } catch (e) { fail(res, prefix)(e); } });
  router.post(`/${prefix}`, async (req, res) => {
    const p = parse(req.body); if (p.error) return res.status(400).json({ error: p.error });
    try { const id = await insert(req.user.salonId, p.value); report.invalidate(req.user.salonId); res.json({ id }); } catch (e) { fail(res, prefix + ' create')(e); }
  });
  router.put(`/${prefix}/:id(\\d+)`, async (req, res) => {
    const p = parse(req.body); if (p.error) return res.status(400).json({ error: p.error });
    try { const ok = await update(req.user.salonId, idParam(req.params.id), p.value); if (!ok) return res.status(404).json({ error: 'Не найдено' }); report.invalidate(req.user.salonId); res.json({ ok: true }); }
    catch (e) { fail(res, prefix + ' update')(e); }
  });
  router.delete(`/${prefix}/:id(\\d+)`, async (req, res) => {
    try { const ok = await remove(req.user.salonId, idParam(req.params.id)); if (!ok) return res.status(404).json({ error: 'Не найдено' }); report.invalidate(req.user.salonId); res.json({ ok: true }); }
    catch (e) { fail(res, prefix + ' delete')(e); }
  });
};
// Статические пути объявлены ДО crud с /:id.
router.post('/fixed-costs/copy', async (req, res) => {
  const from = parseMonth(req.query.from), to = parseMonth(req.query.to);
  if (!from || !to) return res.status(400).json({ error: 'from и to в формате YYYY-MM' });
  if (from === to) return res.status(400).json({ error: 'Месяц-источник и целевой совпадают' });
  try { const n = await store.copyFixedCosts(req.user.salonId, from, to); report.invalidate(req.user.salonId); res.json({ copied: n }); } catch (e) { fail(res, 'fixed copy')(e); }
});
crud('fixed-costs', { list: (s) => store.listFixedCosts(s), parse: parseFixedCost, insert: (s, v) => store.insertFixedCost(s, v), update: (s, i, v) => store.updateFixedCost(s, i, v), remove: (s, i) => store.deleteFixedCost(s, i) });
router.get('/equipment/seed', (req, res) => res.json({ seed: EQUIPMENT_SEED }));
crud('equipment', { list: (s) => store.listEquipment(s), parse: parseEquipment, insert: (s, v) => store.insertEquipment(s, v), update: (s, i, v) => store.updateEquipment(s, i, v), remove: (s, i) => store.deleteEquipment(s, i),
  decorate: (e) => ({ ...e, monthly: equipmentMonthly(e) }) });

module.exports = router;
module.exports.parsePayScheme = parsePayScheme;
module.exports.parsePayAssignment = parsePayAssignment;
module.exports.parseSettings = parseSettings;
module.exports.parsePriceBody = parsePriceBody;
module.exports.parseManualCard = parseManualCard;
module.exports.parsePeriodDays = parsePeriodDays;
module.exports.parseStaffIds = parseStaffIds;
module.exports.resolvePeriod = resolvePeriod;
module.exports.parseFixedCost = parseFixedCost;
module.exports.parseEquipment = parseEquipment;
module.exports.parseMonth = parseMonth;
module.exports.FIXED_CATEGORIES = FIXED_CATEGORIES;
