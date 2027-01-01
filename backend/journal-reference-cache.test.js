'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'x' }));
jest.mock('./db', () => ({ db: { query: jest.fn(), any: jest.fn(), oneOrNone: jest.fn() }, pool: {} }));
jest.mock('./services/journal/yclients', () => ({ list: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));

const { db } = require('./db');
const yc = require('./services/journal/yclients');
const rc = require('./services/journal/reference-cache');
const salon = { id: 1, yclients_company_id: 77 };

beforeEach(() => { jest.resetAllMocks(); db.query.mockResolvedValue({ rows: [] }); });

test('no remote warmup or periodic refresh is exposed', () => {
  expect(rc.refreshReference).toBeUndefined();
  expect(rc.refreshSchedules).toBeUndefined();
});
describe('getSchedule', () => {
  test('null without row', async () => {
    db.oneOrNone.mockResolvedValue(null);
    expect(await rc.getSchedule(1, 5, '2026-11-20')).toBeNull();
  });
  test('maps row', async () => {
    const slots = [{ from: '10:00', to: '22:00' }];
    db.oneOrNone.mockResolvedValue({ date: '2026-11-20', is_working: true, slots });
    expect(await rc.getSchedule(1, 5, '2026-11-20')).toEqual([{ date: '2026-11-20', is_working: 1, slots }]);
  });
});

describe('learnBonusPercent', () => {
  const sale = (applicable, balance, total) => ({
    state: { items: [{ cost_to_pay_total: total }] },
    payment_methods: [{ slug: 'loyalty_card', applicable_amount: applicable, loyalty_card: { balance } }],
  });
  test('writes percent', async () => {
    await rc.learnBonusPercent(1, sale(3000, 5000, 30000));
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual([1, 'bonus_rule', JSON.stringify({ percent: 10 })]);
  });
  test('limited by balance -> no write', async () => {
    await rc.learnBonusPercent(1, sale(5000, 5000, 30000));
    expect(db.query).not.toHaveBeenCalled();
  });
  test('zero total -> no write', async () => {
    await rc.learnBonusPercent(1, sale(3000, 5000, 0));
    expect(db.query).not.toHaveBeenCalled();
  });
  test('never throws', async () => {
    db.query.mockRejectedValue(new Error('x'));
    await expect(rc.learnBonusPercent(1, sale(3000, 5000, 30000))).resolves.toBeUndefined();
  });
});
describe('getBonusPercent', () => {
  test('value / null', async () => {
    db.oneOrNone.mockResolvedValueOnce({ payload: { percent: 10 } });
    expect(await rc.getBonusPercent(1)).toBe(10);
    db.oneOrNone.mockResolvedValueOnce(null);
    expect(await rc.getBonusPercent(1)).toBeNull();
  });
});
