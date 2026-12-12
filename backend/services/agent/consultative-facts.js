'use strict';

// Reviewed versions only. Replace a record when it changes, including revocation.
// Each fact's text must contain the complete approved wording and its limitations.
// No clinic has approved records for this scenario yet.
const APPROVED_LINKS = require('../../catalog/mila-consultative-links.json');
const { hasMaleMarkup, hasMalePriceList } = require('./male-services');

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveId(value) {
  return /^(?:[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

function normalizeExample(value) {
  return value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function isReviewedLink(link) {
  return link?.status === 'approved' && hasText(link.id) && hasText(link.version)
    && hasText(link.reviewed_by) && hasText(link.reviewed_at)
    && Number.isFinite(Date.parse(link.reviewed_at))
    && hasText(link.request_type) && hasText(link.definition)
    && positiveId(link.service_id) && Array.isArray(link.include)
    && link.include.length > 0 && link.include.every(hasText)
    && Array.isArray(link.exclude) && link.exclude.every(hasText);
}

function reviewedLinks(salonId, links) {
  if (!positiveId(salonId)) return [];
  const scoped = links.filter(link => link && String(link.salon_id) === String(salonId));
  // An old approved copy next to its revoked/replacement version is ambiguous.
  const counts = new Map();
  for (const link of scoped) counts.set(link.id, (counts.get(link.id) || 0) + 1);
  return scoped.filter(link => counts.get(link.id) === 1 && isReviewedLink(link));
}

// An exact approved inclusion example is deliberately required. Overlap between
// request types or disagreement between services of one type fails closed.
function matchConsultativeRequestType(text, { salonId, links = APPROVED_LINKS } = {}) {
  if (!hasText(text)) return null;
  const query = normalizeExample(text);
  if (!query) return null;
  const matches = new Set();
  const rejected = new Set();
  for (const link of reviewedLinks(salonId, links)) {
    const excluded = link.exclude.some(example => (' ' + query + ' ').includes(' ' + normalizeExample(example) + ' '));
    if (!excluded && link.include.some(example => normalizeExample(example) === query)) matches.add(link.request_type);
    else rejected.add(link.request_type);
  }
  if (matches.size !== 1) return null;
  const [type] = matches;
  return rejected.has(type) ? null : type;
}

function isApprovedFact(fact) {
  const source = fact?.provenance;
  return hasText(fact?.id) && hasText(fact.attribute) && hasText(fact.text)
    && hasText(source?.source) && hasText(source.fragment) && hasText(source.version);
}

// An expert approves the complete wording against an exact value. Suppress it
// when any visible staff assignment or the service no longer shares that value.
// Other attributes must not contain price or duration claims.
function agreesWithCatalog(fact, service, catalog) {
  if (fact.attribute !== 'price' && fact.attribute !== 'duration') return true;
  const value = fact.catalog_value;
  if (!Number.isSafeInteger(value) || value <= 0 || !service.staff?.length) return false;
  const rows = [service, ...service.staff];
  if (fact.attribute === 'duration') return rows.every(row => row.duration_min === value);
  const { fmtPrice, isUnitPriceService } = require('./catalog-block');
  if (isUnitPriceService(service.title) || hasMaleMarkup(service) || hasMalePriceList(catalog, service)) return false;
  return rows.every(row => row.price_min === value && fmtPrice(row.price_min, row.price_max) === String(value));
}

async function resolveConsultativeFacts({ salonId, requestType }, { links = APPROVED_LINKS, loadCatalogServices } = {}) {
  if (!hasText(requestType)) return [];
  const candidates = reviewedLinks(salonId, links).filter(link => link.request_type === requestType);
  if (!candidates.length) return [];

  // The agent catalog adapter applies salon, visibility, active staff and service
  // filters. service_id here is its externally bookable yc_id, never local_id.
  const loadCatalog = loadCatalogServices || require('./catalog-data').loadCatalogServices;
  const catalog = await loadCatalog(salonId);
  const services = new Map(catalog.map(service => [String(service.yc_id), service]));
  const serviceCounts = new Map();
  for (const link of candidates) {
    const key = String(link.service_id);
    serviceCounts.set(key, (serviceCounts.get(key) || 0) + 1);
  }
  return candidates.flatMap(link => {
    if (serviceCounts.get(String(link.service_id)) !== 1) return [];
    const service = services.get(String(link.service_id));
    if (!hasText(service?.title) || !Array.isArray(link.facts)) return [];
    const facts = link.facts.filter(fact => isApprovedFact(fact) && agreesWithCatalog(fact, service, catalog)).map(({ id, attribute, text, provenance }) => ({
      id, attribute, text, provenance: { source: provenance.source, fragment: provenance.fragment, version: provenance.version },
    }));
    if (!facts.length) return [];
    return [{ service_id: service.yc_id, title: service.title, facts, link_id: link.id, version: link.version }];
  });
}

module.exports = { matchConsultativeRequestType, resolveConsultativeFacts };
