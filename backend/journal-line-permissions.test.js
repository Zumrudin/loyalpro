'use strict';

const { checkCreate, checkEdit } = require('./services/journal/line-permissions');
const pricing = require('./services/journal/pricing');

const roles = { editComposition: false, editPrice: false, editDiscount: false };
const existing = [{ id: 1, amount: 2, cost_per_unit: 110, cost: 198, discount: 10 }];
const line = (overrides = {}) => pricing.line({ serviceId: 1, quantity: 2, unitPrice: 110, discount: 10, ...overrides });
const edit = (lines, grants = {}) => checkEdit(lines, existing, { ...roles, ...grants }, () => 120);

test('unchanged service lines from the card can accompany a status or comment edit', () => {
  edit([line({ mode: 'total', total: 198 })]);
});
test.each([
  [[line({ quantity: 1 })], 'состав'],
  [[line({ serviceId: 2 })], 'состав'],
  [[line({ unitPrice: 100 })], 'стоимость'],
  [[line({ discount: 1 })], 'скидку'],
  [[line({ mode: 'total', total: 197.99 })], 'скидку'],
])('denies a restricted change', (lines, reason) => {
  expect(() => edit(lines)).toThrow(reason);
});
test('composition permits quantity and catalog additions without granting price or discount changes', () => {
  const added = line({ serviceId: 2, quantity: 1, unitPrice: 120, discount: 0 });
  edit([line({ quantity: 3 }), added], { editComposition: true });
  expect(() => edit([line(), { ...added, unitPrice: 119 }], { editComposition: true })).toThrow('стоимость');
  expect(() => edit([line(), { ...added, discount: 20 }], { editComposition: true })).toThrow('скидку');
});
test('price-only and discount-only grants work independently', () => {
  edit([line({ unitPrice: 150 })], { editPrice: true });
  edit([line({ mode: 'total', total: 40 })], { editDiscount: true });
});
test('creation requires composition and uses the selected staff price and zero discount', () => {
  const rows = [{ id: 1, price_min: 90, staff: [{ id: 4, price: { min: 110 } }] }];
  const create = (item, grants) => checkCreate({ staffId: 4, lines: [item] }, { ...roles, ...grants }, rows);
  const grant = { editComposition: true };
  expect(() => create(line(), {})).toThrow('состав');
  create(line({ discount: 0 }), grant);
  expect(() => create(line({ discount: 0, unitPrice: 90 }), grant)).toThrow('стоимость');
  expect(() => create(line({ mode: 'total', total: 198 }), grant)).toThrow('скидку');
});
