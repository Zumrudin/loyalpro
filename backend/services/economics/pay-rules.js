'use strict';
// Схемы оплаты услуг и товаров. Старые линии без pay_type сохраняют fixed_per_visit.
// Назначение: { id, staff_yc_id, scheme_id, valid_from, valid_to } (строки 'YYYY-MM-DD', NULL = открыто).
// Приоритет внутри типа: конкретная позиция → категория → линия без целей → null.
const TARGETS = {
  service: [['service', 'services'], ['category', 'categories']],
  goods: [['good', 'goods'], ['goods_category', 'goods_categories']],
};
function isNull(v) { return v === null || v === undefined; }
function day(v) { return v ? String(v).slice(0, 10) : null; }
function sameId(a, b) { return !isNull(a) && !isNull(b) && String(a) === String(b); }
function hasId(list, id) { return !isNull(id) && Array.isArray(list) && list.some(x => String(x) === String(id)); }
function lineItemType(line) { return line?.item_type === 'goods' ? 'goods' : 'service'; }
function isFallbackLine(line) {
  return TARGETS[lineItemType(line)].every(([, key]) => !Array.isArray(line?.[key]) || !line[key].length);
}

function activeOn(a, d) {
  return (!day(a.valid_from) || !d || day(a.valid_from) <= d) && (!day(a.valid_to) || !d || day(a.valid_to) >= d);
}

/** Назначение сотрудника, действующее на дату: позднейшее valid_from, затем больший id. */
function pickAssignment(assignments, staffId, date) {
  const d = day(date);
  const cands = (assignments || []).filter(a => a && sameId(a.staff_yc_id, staffId) && activeOn(a, d));
  if (!cands.length) return null;
  cands.sort((a, b) => String(day(b.valid_from) || '').localeCompare(String(day(a.valid_from) || '')) || Number(b.id || 0) - Number(a.id || 0));
  return cands[0];
}

/** Индекс линии схемы для услуги или товара, либо -1. */
function pickLineIdx(lines, { itemType = 'service', serviceId, categoryId, goodId, goodsCategoryId }) {
  if (itemType !== 'service' && itemType !== 'goods') return -1;
  const ls = Array.isArray(lines) ? lines : [];
  const eligible = l => l && lineItemType(l) === itemType;
  const [[, items], [, categories]] = TARGETS[itemType];
  const [itemId, catId] = itemType === 'goods' ? [goodId, goodsCategoryId] : [serviceId, categoryId];
  const item = ls.findIndex(l => eligible(l) && hasId(l[items], itemId));
  if (item >= 0) return item;
  const category = ls.findIndex(l => eligible(l) && hasId(l[categories], catId));
  if (category >= 0) return category;
  return ls.findIndex(l => eligible(l) && isFallbackLine(l));
}

/** Поиск схемы по id: ключи сравниваются строкой — bigint из pg приходит строкой,
 *  а Map от вызывающего может быть с числовыми ключами (и наоборот). */
function findScheme(schemes, id) {
  if (isNull(id) || !schemes) return null;
  const k = String(id);
  if (schemes instanceof Map) {
    if (schemes.has(id)) return schemes.get(id);
    for (const [key, s] of schemes) if (String(key) === k) return s;
    return null;
  }
  return (Array.isArray(schemes) ? schemes : []).find(s => s && String(s.id) === k) || null;
}

/** pay: { assignments: [...], schemes: Map(id→scheme) | [...] }. → { schemeId, lineIdx, line, assignmentId } | null */
function resolvePay(pay, query) {
  if (!pay) return null;
  const a = pickAssignment(pay.assignments, query.staffId, query.date);
  if (!a) return null;
  const scheme = findScheme(pay.schemes, a.scheme_id);
  if (!scheme) return null;
  const lineIdx = pickLineIdx(scheme.lines, query);
  if (lineIdx < 0) return null;
  return { schemeId: Number(scheme.id), lineIdx, line: scheme.lines[lineIdx], assignmentId: a.id };
}

/** row: {price, revenue, materials_used, qty, abonement_applied}; line — линия схемы (старый fixed_per_visit уже поделён calc'ом);
 *  settings: {payroll_multiplier, pay_base_includes_bonuses}. Множитель: линия > салон > 1. */
function doctorPay(row, line, settings = {}) {
  if (!line) return { base: 0, pay: 0, cost: 0, noRule: true };
  const own = Number(line.payroll_multiplier), salon = Number(settings.payroll_multiplier);
  const mult = own > 0 ? own : (salon > 0 ? salon : 1);
  if (line.pay_type === 'fixed') {
    const pay = (Number(line.fixed_per_unit) || 0) * (Number(row.qty) || 0);
    return { base: 0, pay, cost: pay * mult, noRule: false };
  }
  const cash = settings.pay_base_includes_bonuses ? row.price : row.revenue;
  const start = (Number(cash) || 0) + (Number(row.abonement_applied) || 0);
  const base = line.base === 'net_of_materials' ? start - (Number(row.materials_used) || 0) : start;
  const legacyFixed = line.pay_type === 'percent' ? 0 : Number(line.fixed_per_visit) || 0;
  const pay = Math.max(0, base) * (Number(line.percent) || 0) / 100 + legacyFixed;
  return { base, pay, cost: pay * mult, noRule: false };
}

/** Конфликты линий схемы: [{kind, id, lines:[i, j]}]. Пусто — схема корректна.
 *  Повтор id внутри одной линии конфликтом не считается (парсер дедупит). */
function schemeLineConflicts(lines) {
  const out = [];
  const seen = { service: new Map(), category: new Map(), good: new Map(), goods_category: new Map() };
  const fallbacks = { service: [], goods: [] };
  (Array.isArray(lines) ? lines : []).forEach((l, i) => {
    if (!l) return;
    const itemType = lineItemType(l);
    for (const [kind, key] of TARGETS[itemType]) {
      for (const id of (Array.isArray(l[key]) ? l[key] : [])) {
        const k = String(id);
        const first = seen[kind].get(k);
        if (first === undefined) seen[kind].set(k, i);
        else if (first !== i && !out.some(c => c.kind === kind && String(c.id) === k)) out.push({ kind, id: Number(id), lines: [first, i] });
      }
    }
    if (isFallbackLine(l)) fallbacks[itemType].push(i);
  });
  if (fallbacks.service.length > 1) out.push({ kind: 'fallback', id: null, lines: fallbacks.service.slice(0, 2) });
  if (fallbacks.goods.length > 1) out.push({ kind: 'goods_fallback', id: null, lines: fallbacks.goods.slice(0, 2) });
  return out;
}

function conflictText(c) {
  const [a, b] = c.lines.map(i => i + 1);
  if (c.kind === 'fallback') return `Линия «остальные услуги» может быть только одна (линии ${a} и ${b})`;
  if (c.kind === 'goods_fallback') return `Линия «остальные товары» может быть только одна (линии ${a} и ${b})`;
  if (c.kind === 'good') return `Товар #${c.id} стоит в линиях ${a} и ${b} — оставьте его в одной`;
  const label = { service: 'Услуга', category: 'Категория', goods_category: 'Категория товаров' }[c.kind];
  return `${label} #${c.id} стоит в линиях ${a} и ${b} — оставьте её в одной`;
}

/** Назначения того же сотрудника, чей период пересекается с кандидатом (NULL — бесконечность); cand.id исключается. */
function assignmentsOverlap(existing, cand) {
  const from = day(cand.valid_from) || '0000-00-00', to = day(cand.valid_to) || '9999-12-31';
  return (existing || []).filter(a => a && sameId(a.staff_yc_id, cand.staff_yc_id) && !(!isNull(cand.id) && sameId(a.id, cand.id)))
    .filter(a => (day(a.valid_from) || '0000-00-00') <= to && (day(a.valid_to) || '9999-12-31') >= from);
}

module.exports = { resolvePay, pickAssignment, pickLineIdx, doctorPay, schemeLineConflicts, conflictText, assignmentsOverlap, isFallbackLine };
