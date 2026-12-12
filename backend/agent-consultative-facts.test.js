'use strict';

const { matchConsultativeRequestType, resolveConsultativeFacts } = require('./services/agent/consultative-facts');

const fact = {
  id: 'f1', attribute: 'duration', catalog_value: 10, text: 'Учебный сеанс длится десять минут только в учебном режиме.',
  provenance: { source: 'fixture', fragment: 'f1', version: '2' },
};
const link = {
  id: 'l1', version: '3', salon_id: 77, request_type: 'demo', definition: 'Синтетический запрос',
  include: ['Учебный вариант'], exclude: [], service_id: 11,
  status: 'approved', reviewed_by: 'fixture', reviewed_at: '2026-12-01', facts: [fact],
};
const request = { salonId: 77, requestType: 'demo' };
const values = { duration_min: 10, price_min: 1200, price_max: 1200 };
const service = { yc_id: 11, local_id: 5, title: 'Вариант А', ...values, staff: [values] };
const loadCatalogServices = jest.fn(async () => [service]);
beforeEach(() => loadCatalogServices.mockClear());

test('only exact normalized inclusion examples resolve to one salon-scoped request type', () => {
  const match = (text, links) => matchConsultativeRequestType(text, { salonId: 77, links });
  expect(match('  УЧЕБНЫЙ вариант?', [link])).toBe('demo');
  expect(match('Не хочу учебный вариант', [link])).toBeNull();
  expect(match('Учебный вариант', [{ ...link, salon_id: 78 }])).toBeNull();
  expect(match('Учебный вариант', [{ ...link, exclude: ['вариант'] }])).toBeNull();
  expect(match('Учебный вариант', [link, { ...link, id: 'l2', request_type: 'other' }])).toBeNull();
  expect(match('Учебный вариант', [link, { ...link, id: 'l2', exclude: ['вариант'] }])).toBeNull();
});

test.each([
  ['revoked', { status: 'revoked' }], ['pending', { status: 'pending' }],
  ['foreign tenant', { salon_id: 78 }], ['another topic', { request_type: 'other' }],
  ['unattributed approval', { reviewed_by: '' }], ['undated version', { reviewed_at: null }],
])('%s yields no candidates and no catalog access', async (_label, change) => {
  expect(await resolveConsultativeFacts(request, { links: [{ ...link, ...change }], loadCatalogServices })).toEqual([]);
  expect(loadCatalogServices).not.toHaveBeenCalled();
});

test('default registry and ambiguous approved/revoked copies fail closed', async () => {
  expect(await resolveConsultativeFacts(request, { loadCatalogServices })).toEqual([]);
  expect(await resolveConsultativeFacts(request, { links: [link, { ...link, status: 'revoked' }], loadCatalogServices })).toEqual([]);
  expect(loadCatalogServices).not.toHaveBeenCalled();
});

test('returns one visible service and only attributed facts, complete with limitations', async () => {
  const links = [
    { ...link, facts: [fact, { ...fact, id: 'price', attribute: 'price', provenance: {} }] },
    { ...link, id: 'other', salon_id: 78 }, { ...link, id: 'local-only', service_id: 5 },
  ];
  expect(await resolveConsultativeFacts(request, { links, loadCatalogServices })).toEqual([
    { link_id: 'l1', version: '3', service_id: 11, title: 'Вариант А', facts: [{ id: fact.id, attribute: fact.attribute, text: fact.text, provenance: fact.provenance }] },
  ]);
  expect(loadCatalogServices).toHaveBeenCalledWith(77);
});

test('empty live catalog and missing provenance yield no service', async () => {
  expect(await resolveConsultativeFacts(request, { links: [link], loadCatalogServices: async () => [] })).toEqual([]);
  expect(await resolveConsultativeFacts(request, { links: [{ ...link, facts: [{}] }], loadCatalogServices })).toEqual([]);
});

test('two links for a single service cannot produce a conflicting comparison', async () => {
  const links = [link, { ...link, id: 'alternative' }];
  expect(await resolveConsultativeFacts(request, { links, loadCatalogServices })).toEqual([]);
});

const price = { ...fact, id: 'p', attribute: 'price', catalog_value: 1200, text: 'Учебная цена 1200 ₽.' };

test.each([
  ['outdated duration', fact, { duration_min: 12 }],
  ['staff-specific duration', fact, { staff: [{ ...values, duration_min: 11 }] }],
  ['unbounded price', { ...price, catalog_value: undefined }, {}],
  ['outdated price', price, { price_min: 1300, price_max: 1300 }],
  ['staff-specific price', price, { staff: [{ ...values, price_min: 1300, price_max: 1300 }] }],
  ['price range', price, { price_max: 1500 }],
  ['gender-dependent price', price, { category_path: ['Лазерная эпиляция'] }],
  ['placeholder', { ...price, catalog_value: 1 }, { price_min: 1, price_max: 1, staff: [{ price_min: 1, price_max: 1 }] }],
])('%s suppresses the obsolete or conditional attribute', async (_label, changingFact, change) => {
  const result = await resolveConsultativeFacts(request, {
    links: [{ ...link, facts: [changingFact] }], loadCatalogServices: async () => [{ ...service, ...change }],
  });
  expect(result).toEqual([]);
});

test('one approved uniform price survives validation against the live catalog', async () => {
  const [option] = await resolveConsultativeFacts(request, { links: [{ ...link, facts: [price] }], loadCatalogServices });
  expect(option.facts.map(f => f.text)).toEqual([price.text]);
});
