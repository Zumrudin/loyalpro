'use strict';

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn(), put: jest.fn() }));
const http = require('axios');
const yc = require('./services/yclients');

test('legacy adapters cannot contact the provider even with a configured salon', async () => {
  for (const [name, fn] of Object.entries({...yc, ...require('./services/yclients-records')})) {
    if (typeof fn !== 'function' || !(name.startsWith('yc') || name === 'updateAttendance')) continue;
    await expect(Promise.resolve().then(() => fn({id: 1, yclients_company_id: 1}, 1))).rejects.toMatchObject({status:410});
  }
  expect(http.get).not.toHaveBeenCalled();
  expect(http.post).not.toHaveBeenCalled();
  expect(http.put).not.toHaveBeenCalled();
});

test('server starts no remote imports, webhook recovery or external finance jobs', () => {
  const fs = require('fs');
  const source = fs.readFileSync(require.resolve('./server'), 'utf8');
  expect(source).not.toMatch(/syncGoodsCategories|syncGoodsCatalog|reconcileRecentAllSalons|runNightlyAll|webhook-recovery/);
  expect(source).toContain('finOps.reconcile');
});

test('ambiguous profiles and unconfirmed balances never expose a balance', async () => {
  const { lookup } = require('./services/local-loyalty');
  const read = jest.fn().mockResolvedValueOnce({rows:[{},{}]}).mockResolvedValueOnce({rows:[{bonus_balance:null}]});
  for (let i=0;i<2;i++) await expect(lookup(1,'0'.repeat(10),read)).rejects.toThrow();
  expect(read).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1'), [1,expect.any(String),expect.any(Array)]);
});

test('balance applies confirmed local deltas exactly once and blocks ambiguous operations', () => {
  const ledger = require('./services/bonus-ledger');
  const flag = jest.spyOn(ledger,'isPrimary');
  const {balance} = require('./services/local-balance');
  const row = {bonus_balance:150,local_bonus_delta:'-35.20',ledger_open:true};
  try {
    flag.mockReturnValue(false);
    expect(balance(row)).toBe(114.8);
    flag.mockReturnValue(true);
    expect(balance(row)).toBe(150);
    expect(balance({...row, ledger_open:false})).toBe(114.8);
    expect(balance({...row, unresolved:true})).toBeNull();
  } finally { flag.mockRestore(); }
});
