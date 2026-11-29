'use strict';
// Склейка отчёта: store.loadPeriod → calc → aggregate. Кэш 60 с на ключ
// salon+from+to: один отчёт открывают несколько раз подряд (вкладки, детализация).
// Пустые правила/бюджет/аппараты дают нули и флаги. Каталог читается локально.
const store = require('./store');
const calc = require('./calc');
const { unitPriceAsOf, mskDay } = require('./price');
const { pickTechCard, suggestLinks } = require('./tech-cards');
const { periodFixedCosts, equipmentPeriodCost, daysInMonth, r2 } = require('./allocation');
const sync = require('./sync');
const { loadCatalog } = require('./catalog');
const abonements = require('./abonements');
const goodsPayroll = require('./payroll-goods');
const { createLogger } = require('../../logger');
const logger = createLogger('EconomicsReport');

const TTL_MS = 60_000;
const CACHE_MAX = 50;       // кап ключей: период свободный, без вытеснения кэш рос бы без конца
const _cache = new Map();   // `${salonId}|${from}|${to}` → { ts, data }; порядок вставки = возраст

function cachePut(key, data) {
  const now = Date.now();
  for (const [k, v] of _cache) if (now - v.ts >= TTL_MS) _cache.delete(k);
  _cache.delete(key);
  _cache.set(key, { ts: now, data });
  while (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
}

// Поколения: invalidate чистит готовые записи, но отчёт, который СЧИТАЛСЯ во
// время мутации, иначе положил бы в кэш устаревший результат на TTL. Расчёт
// пишет в кэш, только если поколение салона (и общее) не сдвинулось с его начала.
const _gen = new Map();     // String(salonId) → n
let _epoch = 0;             // invalidate() без салона
const genOf = (salonId) => `${_epoch}|${_gen.get(String(salonId)) || 0}`;

function invalidate(salonId) {
  if (salonId === undefined) { _cache.clear(); _epoch++; return; }
  _gen.set(String(salonId), (_gen.get(String(salonId)) || 0) + 1);
  for (const k of [..._cache.keys()]) if (k.startsWith(`${salonId}|`)) _cache.delete(k);
}

/** Local catalog metadata; historical transaction names/prices remain snapshots. */
async function loadServiceMeta(salon) {
  const { meta } = await loadCatalog(salon.id);
  return { durations: meta.durationByService, categories: meta.categoryByService,
    titles: meta.titleByService, staffByService: new Map() };
}

function buildCtx(data, meta) {
  const priceMemo = new Map();
  const priceFn = (goodId, date) => {
    const k = `${goodId}|${date}`;
    if (!priceMemo.has(k)) priceMemo.set(k, unitPriceAsOf({
      receipts: data.receiptsByGood.get(Number(goodId)) || [], override: data.overridesByGood.get(Number(goodId)) || null,
      catalogRow: data.catalogByGood.get(Number(goodId)) || null, date }));
    return priceMemo.get(k);
  };
  const techCardFor = (serviceId, staffId) => {
    const link = pickTechCard(data.links, serviceId, staffId);
    return link ? data.cards.get(link.tech_card_id) || null : null;
  };
  return { durations: meta.durations, categories: meta.categories, priceFn, techCardFor, pay: data.pay, settings: data.settings };
}

async function compute(salon, from, to) {
  const data = await store.loadPeriod(salon.id, from, to);
  data.records = await abonements.enrichRecords(salon.id, data.records);
  const meta = await loadServiceMeta(salon);
  const ctx = buildCtx(data, meta);
  const rows = data.records.flatMap(rec => calc.buildRows(rec, ctx));
  calc.finalizeRows(rows, { avgAcquiringRate: calc.avgAcquiringRate(rows) });
  const fixed = periodFixedCosts(data.fixedCosts, from, to);
  const equipment = data.equipment.map(eq => ({ id: eq.id, name: eq.name, service_ids: eq.service_ids, periodCost: equipmentPeriodCost(eq, from, to) }));
  const driver = data.settings.allocation_driver;
  calc.applyOverhead(rows, { driver, fixedTotal: fixed.total, equipment, usnRate: data.settings.usn_rate });
  const equipmentTotal = equipment.reduce((a, e) => a + e.periodCost, 0);
  const byService = calc.aggregate(rows, r => r.service_yc_id, r => r.service_title).sort((a, b) => b.revenue - a.revenue);
  const byServiceStaff = calc.aggregate(rows, r => `${r.service_yc_id}|${r.staff_yc_id}`, r => `${r.service_title} — ${r.staff_name}`)
    .map(g => ({ ...g, service_yc_id: Number(g.key.split('|')[0]), staff_yc_id: Number(g.key.split('|')[1]) || null }));
  const summary = { ...calc.summary(rows, { fixedTotal: fixed.total, capacityMinutes: data.capacityMinutes, driver, equipmentTotal }),
    fixed_by_category: fixed.byCategory, equipment: equipment.map(e => ({ id: e.id, name: e.name, period_cost: e.periodCost })) };
  summary.warnings = calc.warnings(rows, { receiptsByGood: data.receiptsByGood, catalogByGood: data.catalogByGood, from, to, today: mskDay(new Date()) });
  return { from, to, rows, byService, byServiceStaff, summary, settings: data.settings, meta, data };
}

async function buildReport(salon, from, to, { force = false } = {}) {
  const key = `${salon.id}|${from}|${to}`;
  const hit = _cache.get(key);
  if (!force && hit && Date.now() - hit.ts < TTL_MS) return hit.data;
  const gen = genOf(salon.id);
  const data = await compute(salon, from, to);
  if (genOf(salon.id) === gen) cachePut(key, data);
  return data;
}

/** Детализация услуги: статьи, по сотрудникам, визиты со строками и флагами. */
async function serviceDetail(salon, serviceId, from, to) {
  const r = await buildReport(salon, from, to);
  const sid = Number(serviceId);
  const rows = r.rows.filter(x => x.service_yc_id === sid);
  if (!rows.length) return null;
  const [service] = calc.aggregate(rows, () => sid, x => x.service_title);
  const byStaff = calc.aggregate(rows, x => x.staff_yc_id, x => x.staff_name).sort((a, b) => b.revenue - a.revenue);
  const visits = rows.map(x => ({
    record_id: x.record_id, visit_date: x.visit_date, staff_name: x.staff_name, price: x.price, first_cost: x.first_cost, discount: x.discount, bonus_redeemed: x.bonus_redeemed, bonus_applied: x.bonus_applied,
    revenue: x.revenue, materials_used: x.materials_used, materials_fact: x.materials_fact, materials_norm: x.materials_norm, materials_yc_cost: x.materials_yc_cost,
    materials_estimated: x.materials_estimated, no_materials_data: x.no_materials_data, no_price_goods: x.no_price_goods,
    doctor_cost: x.doctor_cost, no_pay_rule: x.no_pay_rule, pay_scheme_id: x.pay_scheme_id, pay_line_idx: x.pay_line_idx, acquiring_cost: x.acquiring_cost, acquiring_estimated: x.acquiring_estimated,
    abonement_applied: x.abonement_applied, payroll_incomplete: x.payroll_incomplete,
    contribution: x.contribution, overhead: x.overhead, equipment_cost: x.equipment_cost, operating_profit: x.operating_profit, minutes: x.minutes,
  })).sort((a, b) => b.visit_date.localeCompare(a.visit_date) || b.record_id - a.record_id);
  return { service, byStaff, visits, settings: r.settings };
}

/** Покрытие техкартами: услуги периода, доля визитов со списаниями, привязка, подсказки. */
async function coverage(salon, from, to) {
  const r = await buildReport(salon, from, to);
  const cards = [...r.data.cards.values()].map(c => ({ id: c.id, yc_card_id: c.yc_card_id, title: c.title, source: c.source, items: c.items }));
  const byService = new Map();
  for (const x of r.rows) {
    const s = byService.get(x.service_yc_id) || { service_yc_id: x.service_yc_id, title: x.service_title, visits: new Set(), cons: 0, rows: 0, staff: new Set() };
    s.visits.add(x.record_id); s.rows++; if (x.has_consumables) s.cons++; if (x.staff_yc_id != null) s.staff.add(x.staff_yc_id);
    byService.set(x.service_yc_id, s);
  }
  const services = [...byService.values()].map(s => {
    const link = pickTechCard(r.data.links, s.service_yc_id, null) || r.data.links.find(l => l.service_yc_id === s.service_yc_id) || null;
    const card = link ? r.data.cards.get(link.tech_card_id) : null;
    const sugg = card ? [] : suggestLinks(cards, [{ id: s.service_yc_id, title: s.title }]);
    return { service_yc_id: s.service_yc_id, title: s.title, visits: s.visits.size, consumables_share: s.rows ? s.cons / s.rows : 0,
      staff_yc_ids: [...s.staff], tech_card: card ? { id: card.id, title: card.title, source: link.source, staff_yc_id: link.staff_yc_id, items: card.items } : null,
      suggestions: sugg };
  }).sort((a, b) => b.visits - a.visits);
  return { services, cards };
}

const MAX_PAYROLL_STAFF = 40;   // по запросу в YClients на сотрудника — кап на случай разросшегося штата

/** Σ doctor_pay по сотруднику за месяц (строки calc: фикс за визит уже поделён на запись)
 *  против salary/period YClients. Нет ответа YClients → yc_salary/diff = null. */
async function payrollCheck(salon, month) {
  const from = `${month}-01`, to = `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
  const r = await buildReport(salon, from, to);
  const [sales, staff, goodsIssues] = await Promise.all([
    goodsPayroll.loadSales(salon.id, from, to), store.listDictionaryStaff(salon.id), goodsPayroll.loadIssues(salon.id, from, to),
  ]);
  const goodsRows = goodsPayroll.buildGoodsRows(sales, r.data.pay, r.settings);
  const names = new Map(staff.map(s => [Number(s.id), s.name || s.title || '']));
  const byStaff = new Map();
  for (const x of [...r.rows, ...goodsRows]) {
    if (x.staff_yc_id == null) continue;
    const key = Number(x.staff_yc_id);
    if (!byStaff.has(key)) byStaff.set(key, { key, label: x.staff_name || names.get(key) || `Сотрудник ${key}`,
      visits: new Set(), services_pay: 0, goods_pay: 0, doctor_pay: 0, doctor_cost: 0,
      no_pay_rule_rows: 0, payroll_incomplete: false, details: [] });
    const g = byStaff.get(key), goods = x.item_type === 'goods';
    if (!goods) g.visits.add(x.record_id);
    g[goods ? 'goods_pay' : 'services_pay'] += x.doctor_pay;
    g.doctor_pay += x.doctor_pay; g.doctor_cost += x.doctor_cost;
    if (x.no_pay_rule) g.no_pay_rule_rows++;
    if (x.payroll_incomplete) g.payroll_incomplete = true;
    g.details.push({ item_type: goods ? 'goods' : 'service', title: goods ? x.title : x.service_title,
      date: goods ? x.sale_date : x.visit_date, quantity: goods ? x.qty : x.qty ?? 1, base: r2(x.pay_base),
      pay: r2(x.doctor_pay), scheme_id: x.pay_scheme_id, line_idx: x.pay_line_idx,
      pay_type: x.pay_type ?? null, percent: x.pay_percent ?? null, fixed_per_unit: x.pay_fixed_per_unit ?? null,
      fixed_per_visit: x.pay_fixed_per_visit ?? null,
      abonement_applied: r2(x.abonement_applied || 0), incomplete: !!x.payroll_incomplete,
      no_pay_rule: !!x.no_pay_rule });
  }
  const grouped = [...byStaff.values()].sort((a,b) => b.doctor_pay-a.doctor_pay);
  const rows = [];
  for (const g of grouped.slice(0, MAX_PAYROLL_STAFF)) {
    const incomplete = g.payroll_incomplete || goodsIssues.unresolved_goods_refunds > 0;
    let yc = null, error = null;
    try { yc = await sync.fetchStaffSalary(salon, g.key, from, to); } catch (e) {
      error = /^[1-5][0-9]{2}$/.test(e.message || '') ? e.message : 'Не удалось получить расчёт YClients';
    }
    const ycSalary = yc && yc.salary !== null && yc.salary !== undefined ? yc.salary : null;
    rows.push({ staff_yc_id: g.key, staff_name: g.label, visits: g.visits.size,
      services_pay: r2(g.services_pay), goods_pay: r2(g.goods_pay), our_pay: r2(g.doctor_pay), our_cost: r2(g.doctor_cost),
      no_pay_rule_rows: g.no_pay_rule_rows, payroll_incomplete: incomplete,
      details: g.details.sort((a,b) => a.date.localeCompare(b.date)),
      yc_salary: ycSalary, yc_hours: yc ? yc.working_hours_count : null,
      diff: ycSalary === null || incomplete ? null : r2(g.doctor_pay - ycSalary), error });
  }
  return { month, from, to, rows, truncated: grouped.length > MAX_PAYROLL_STAFF,
    unassigned_goods: goodsRows.filter(x => x.staff_yc_id == null).length,
    pending_goods_sales: goodsRows.filter(x => x.pending_sale).length,
    ...goodsIssues,
    payroll_incomplete: goodsIssues.unresolved_goods_refunds > 0 || [...r.rows, ...goodsRows].some(x => x.payroll_incomplete) };
}

module.exports = { payrollCheck, buildReport, serviceDetail, coverage, invalidate, loadServiceMeta, TTL_MS, CACHE_MAX, _cacheSize: () => _cache.size };
