'use strict';
const { buildRows } = require('./services/economics/calc');
const record = {
  record_id: 1, visit_date: '2026-11-19', seance_length: 3600,
  services: [{ id: 10, amount: 1, cost: 145000 }, { id: 20, amount: 1, cost: 10000 }],
  consumables: [{ good_id: 2, service_id: 20, amount: -1, cost: 500 }],
};
const ctx = {
  priceFn: id => ({ price: id === 1 ? 100 : 500, source: 'override' }),
  techCardFor: id => id === 10 ? { items: [{ good_id: 1, amount: 600 }] } : null,
};
test('another service writeoff does not suppress the 600 impulse norm', () => {
  const [laser, other] = buildRows(record, ctx);
  expect(laser).toMatchObject({ materials_used: 60000, materials_fact: 0, materials_estimated: true, has_consumables: false });
  expect(other).toMatchObject({ materials_used: 500, materials_estimated: false, has_consumables: true });
});
test('own writeoff still takes precedence over norm', () => {
  const [row] = buildRows({ ...record, consumables: [...record.consumables, { good_id: 1, service_id: 10, amount: -550 }] }, ctx);
  expect(row).toMatchObject({ materials_used: 55000, materials_estimated: false, has_consumables: true });
});
test('unpriced own writeoff remains missing price, not a fabricated norm', () => {
  const [row] = buildRows({ ...record, consumables: [{ good_id: 3, service_id: 10, amount: -1 }] }, { ...ctx, priceFn: () => ({ price: 0 }) });
  expect(row).toMatchObject({ materials_used: 0, materials_estimated: false, no_price_goods: [3] });
});
test('shared writeoffs retain their allocation without adding a second materials norm', () => {
  const rows = buildRows({ ...record, consumables: [{ good_id: 2, service_id: null, amount: -1 }] }, ctx);
  expect(rows.every(r => r.has_consumables && !r.materials_estimated)).toBe(true);
  expect(rows.reduce((s,r) => s+r.materials_used,0)).toBeCloseTo(500, 2);
});
test('service without own writeoffs and without norm is marked missing', () => {
  const [row] = buildRows(record, { ...ctx, techCardFor: () => null });
  expect(row).toMatchObject({ no_materials_data: true, has_consumables: false });
});
test('free extra impulses consume materials by quantity despite zero revenue', () => {
  const [row] = buildRows({ ...record, services: [{ id: 10, amount: 200, cost: 0, first_cost: 54000 }, record.services[1]] },
    { ...ctx, techCardFor: id => id === 10 ? { items: [{ good_id: 1, amount: 1 }] } : null });
  expect(row).toMatchObject({ materials_used: 20000, materials_estimated: true, revenue: 0 });
});
test('repeated service rows each receive their own quantity of the norm', () => {
  const rows = buildRows({ ...record, services: [record.services[0], { ...record.services[0], amount: 2 }, record.services[1]] }, ctx);
  expect(rows.map(r => r.materials_used)).toEqual([60000, 120000, 500]);
});
test('missing price in the fallback norm is flagged', () => {
  const [row] = buildRows(record, { ...ctx, priceFn: () => ({ price: 0 }) });
  expect(row).toMatchObject({ materials_used: 0, materials_estimated: true, no_price_goods: [1], norm_complete: false });
});
test('writeoff for an absent service remains a shared writeoff', () => {
  const rows = buildRows({ ...record, consumables: [{ good_id: 2, service_id: 999, amount: -1 }] }, ctx);
  expect(rows.every(r => r.has_consumables && !r.materials_estimated)).toBe(true);
  expect(rows.reduce((s,r) => s+r.materials_used,0)).toBeCloseTo(500, 2);
});
