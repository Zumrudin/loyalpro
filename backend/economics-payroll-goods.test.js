'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const { db } = require('./db');
const { buildGoodsRows, loadSales, dictionaries } = require('./services/economics/payroll-goods');
const line = { item_type: 'goods', pay_type: 'percent', percent: 5, base: 'gross', payroll_multiplier: 1,
  goods: [], goods_categories: [] };
const pay = (lines = [line]) => ({ schemes: [{ id: 1, lines }],
  assignments: [{ id: 1, staff_yc_id: 3, scheme_id: 1, valid_from: '2026-11-01', valid_to: '2026-11-30' }] });
const sale = extra => ({ source_key: 'yc:1', good_id: 10, category_id: 20, staff_yc_id: 3,
  title: 'Synthetic cosmetic', sale_date: '2026-11-15', quantity: -2, unit_type: 1,
  unit_equals: 1, revenue: 900, ...extra });

test('one sale is counted once at discounted value; unsigned detail quantity is also a sale', () => {
  const rows = buildGoodsRows([sale(), sale(), sale({ source_key: 'yc:2', quantity: 2 })], pay(), {});
  expect(rows).toHaveLength(2);
  expect(rows.map(x => [x.qty, x.doctor_pay, x.payroll_incomplete])).toEqual([[2,45,false],[2,45,false]]);
});
test('goods fixed per sale unit; writeoff unit conversion is not repeated', () => {
  const [row] = buildGoodsRows([sale({ quantity: 500, unit_type: 2, unit_equals: 250 })],
    pay([{ ...line, pay_type: 'fixed', percent: 0, fixed_per_unit: 100 }]), {});
  expect(row.qty).toBe(2); expect(row.doctor_pay).toBe(200);
  const [snapshot]=buildGoodsRows([sale({quantity:500,unit_type:2,sale_quantity:2,unit_equals:null})],pay([{...line,pay_type:'fixed',percent:0,fixed_per_unit:100}]),{});
  expect(snapshot.qty).toBe(2);expect(snapshot.doctor_pay).toBe(200);expect(snapshot.payroll_incomplete).toBe(false);
});
test('signed monetary reversal reverses percentage and fixed; ambiguous cash refund warns', () => {
  expect(buildGoodsRows([sale({ revenue: -900 })], pay(), {})[0].doctor_pay).toBe(-45);
  expect(buildGoodsRows([sale({ revenue: -900 })], pay([{ ...line, pay_type:'fixed', percent:0, fixed_per_unit:100 }]), {})[0].doctor_pay).toBe(-200);
  expect(buildGoodsRows([sale({ has_refund: true })], pay(), {})[0].payroll_incomplete).toBe(true);
  expect(buildGoodsRows([sale({ pending_sale:true })],pay(),{})[0].payroll_incomplete).toBe(true);
  expect(buildGoodsRows([sale({ revenue:-900 })],pay(),{})[0].payroll_incomplete).toBe(true);
});
test('only assigned seller gets goods commission; service fallback never matches goods', () => {
  const [row] = buildGoodsRows([sale()], pay([{ percent: 99, categories:[], services:[] }]), {});
  expect(row.no_pay_rule).toBe(true); expect(row.doctor_pay).toBe(0);
  const [unassigned] = buildGoodsRows([sale({ staff_yc_id:null })], pay(), {});
  expect(unassigned.staff_yc_id).toBeNull(); expect(unassigned.payroll_incomplete).toBe(true);
  expect(buildGoodsRows([sale({ sale_date:'2026-12-01' })],pay(),{})[0].no_pay_rule).toBe(true);
});
test('unknown catalog or unit conversion cannot masquerade as a complete total', () => {
  const rows = buildGoodsRows([sale({ good_id:null }),sale({ source_key:'yc:2', unit_type:2,unit_equals:null })],pay(),{});
  expect(rows.every(x=>x.payroll_incomplete)).toBe(true);
  expect(rows[0].doctor_pay).toBe(0);
});
test('dictionaries include archived historical goods and use local IDs; reads scope salon', async () => {
  db.any.mockResolvedValue([{id:'12',title:'Synthetic cosmetic',category_id:'8',category_title:'Retail'}]);
  expect(await dictionaries(7)).toEqual({goods:[{id:12,title:'Synthetic cosmetic',category_id:8,category_title:'Retail'}],goodsCategories:[{id:8,title:'Retail'}]});
  expect(db.any.mock.calls[0][1]).toEqual([7]);
  await loadSales(7,'2026-11-01','2026-11-29');
  expect(db.any.mock.calls[1][1]).toEqual([7,'2026-11-01','2026-11-29']);
});
