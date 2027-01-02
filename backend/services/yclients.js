'use strict';
// Compatibility for old imports and offline parsers. No HTTP transport.
function ycHeaders() {
  throw Object.assign(new Error('Обмен с YClients отключён.'), {status:410, code:'yclients_retired'});
}
async function disabled() { ycHeaders(); }

// In-memory cache: product/service trees per salonId
const _treeCache = {};
function getTreeCache(salonId) { return _treeCache[salonId] || null; }
function setTreeCache(salonId, key, data) {
  if (!_treeCache[salonId]) _treeCache[salonId] = {};
  _treeCache[salonId][key] = data;
  _treeCache[salonId].ts = Date.now();
}
function clearTreeCache(salonId) { delete _treeCache[salonId]; }
function parseCardTransactionsHtml(html) {
  const txns = [];
  const dateRegex   = /data-locator="tr_data">\s*([\d.]+)\s*<\/div>/g;
  const amountRegex = /col-xs-2 text-right">\s*([-\d.]+)\s*<\/div>/g;
  const titleRegex  = /(?:data-locator="tr_amount"|<span>)([^<]{3,100})<\/span>/g;

  const dates = [], amounts = [], titles = [];
  let m;
  while ((m = dateRegex.exec(html))   !== null) dates.push(m[1].trim());
  while ((m = amountRegex.exec(html)) !== null) amounts.push(parseFloat(m[1].trim()));
  while ((m = titleRegex.exec(html))  !== null) {
    const t = m[1].trim();
    if (t && !t.includes('показать') && !t.includes('Показать') && t.length > 2) titles.push(t);
  }

  const len = Math.min(dates.length, amounts.length);
  for (let i = 0; i < len; i++) {
    let txnDate = null;
    try {
      const parts = dates[i].split('.');
      if (parts.length === 3) txnDate = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`).toISOString();
    } catch {}
    txns.push({
      id: null, date: dates[i], txn_date: txnDate, amount: amounts[i],
      title: titles[i] || (amounts[i] >= 0 ? 'Начисление' : 'Списание'),
      type: amounts[i] >= 0 ? 'accrual' : 'redemption',
    });
  }
  return txns;
}

const hasAnyPrice = s => Number(s && s.price_min) > 0 || Number(s && s.price_max) > 0;

function staffPricesFromServices(raw) {
  const byService = new Map();
  if (!Array.isArray(raw)) return byService;
  for (const s of raw) {
    for (const m of (Array.isArray(s && s.staff) ? s.staff : [])) {
      const min = Number(m && m.price && m.price.min) || 0;
      if (!min) continue;
      // price.max часто не заполнен (null) — верхняя граница равна цене мастера,
      // а НЕ price_max услуги: иначе персональная цена смешалась бы с базовой.
      const max = Number(m.price.max) || min;
      const k = String(s.id);
      if (!byService.has(k)) byService.set(k, new Map());
      byService.get(k).set(String(m.id), { price_min: min, price_max: max });
    }
  }
  return byService;
}

// Категория КАЖДОЙ услуги management-каталога, включая «инд.» (без цены) —
// booking-каталог ycGetServiceCatalog().priced их отфильтровывает.
function categoriesFromServices(raw) {
  const out = new Map();
  if (!Array.isArray(raw)) return out;
  for (const s of raw) {
    if (!s || s.id == null) continue;
    const c = Number(s.category_id);
    out.set(String(s.id), Number.isFinite(c) && c > 0 ? c : null);
  }
  return out;
}


module.exports = {
  ycHeaders, parseCardTransactionsHtml, hasAnyPrice, staffPricesFromServices, categoriesFromServices,
  getTreeCache, setTreeCache, clearTreeCache, clearServiceCatalogCache: clearTreeCache,
  ycGet: disabled, ycPost: disabled, ycAuth: disabled, ycGetCardTypes: disabled,
  ycGetClientCards: disabled, ycGetClientCardsStrict: disabled, ycSearchClientIdByPhone: disabled,
  ycWebLogin: disabled, ycGetCardTransactions: disabled, ycAccrueCard: disabled,
  ycListFinanceTransactions: disabled, ycSumServicePayments: disabled,
  ycGetServiceCatalog: disabled, ycGetServiceMeta: disabled,
};
