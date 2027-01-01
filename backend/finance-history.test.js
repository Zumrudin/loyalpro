'use strict';
jest.mock('./db', () => ({ db:{} }));
jest.mock('./services/yclients', () => ({}));
const { options, periods, totals } = require('./scripts/finance-history');

test('audit by default, explicit activation, bounded calendar windows', () => {
  const args = ['1','2024-02-28','2024-03-01'];
  expect(options(args).apply).toBe(false);
  expect(options([...args,'--apply']).apply).toBe(true);
  for (const bad of [[...args,'apply'],['0',...args.slice(1)],['1','2024-02-30','2024-03-01'],['1','2024-02-28','2100-01-01']])
    expect(() => options(bad)).toThrow();
  expect([...periods(...args.slice(1))]).toEqual([{from:args[1],to:'2024-02-29'},{from:'2024-03-01',to:args[2]}]);
});
test('separate signed totals, no patient fields or bonus money', () => {
  const row = { id:1, date:'2024-02-28T10:00:00Z', account:{id:5}, amount:'1.01', client:{id:55} };
  expect(totals([row,{...row,amount:'-0.09'}, {...row,account:null}, {...row,amount:0}]))
    .toEqual({count:4,incomeKop:'101',expenseKop:'9',zero:1,nonMoney:1,visits:0,goods:0});
});
