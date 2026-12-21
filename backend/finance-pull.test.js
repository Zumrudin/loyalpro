'use strict';
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
const { ycGet } = require('./services/yclients');
const { createPuller, fetchRange, normalizeTransaction } = require('./services/finance-pull');
const salon = { id: 7, yclients_company_id: 123 };
const options = { from: '2026-11-26', to: '2026-11-26', rateMs: 0 };
const op = (id, extra = {}) => ({ id, date: '2026-11-26T12:00:00+0400', amount: '15.25', ...extra });
const failure = status => Object.assign(new Error('PRIVATE_PROVIDER_DETAIL'), { status });
function setup(pages, { windows = {}, ...overrides } = {}) {
  const scripted = Object.fromEntries(Object.entries({ '2026-11-26': pages, ...windows }).map(([day, values]) => [day, [...values]]));
  const get = jest.fn(async (_salon, _url, q) => {
    const sequence = scripted[q.start_date];
    const value = sequence?.length ? sequence.shift() : [];
    if (value instanceof Error) throw value;
    return value;
  });
  const sleep = jest.fn(async () => {});
  const pull = createPuller({ get, sleep, now: () => new Date('2026-11-27T10:00:00Z'), ...overrides });
  return { pull, get, sleep };
}
afterEach(() => jest.clearAllMocks());
test('public fetchRange uses daily GET windows and empty pages before declaring completion', async () => {
  ycGet.mockImplementation(async (_s, _p, q) => q.start_date === options.from && q.page === 1 ? [op(1)] : []);
  expect((await fetchRange(salon, options)).complete).toBe(true);
  expect(ycGet.mock.calls.map(c => c[2])).toEqual([
    { start_date: '2026-11-25', end_date: '2026-11-25', count: 200, page: 1 },
    { start_date: '2026-11-26', end_date: '2026-11-26', count: 200, page: 1 },
    { start_date: '2026-11-26', end_date: '2026-11-26', count: 200, page: 2 },
    { start_date: '2026-11-27', end_date: '2026-11-27', count: 200, page: 1 },
  ]);
  expect(ycGet.mock.calls.every(([s, url]) => s === salon && url === '/transactions/123')).toBe(true);
});
test('short daily pages continue, expenses and zero retained, progress is counters only', async () => {
  const { pull, get } = setup([[op(1, { amount: '-25.50', expense: { title: 'Synthetic expense' } })], [op(2, { amount: 0 })], []]);
  const progress = jest.fn();
  const result = await pull(salon, { ...options, onProgress: progress });
  expect(get).toHaveBeenCalledTimes(5);
  expect(result.transactions.map(r => r.amount)).toEqual(['-25.50', 0]);
  expect(result.observedAt).toBe('2026-11-27T10:00:00.000Z');
  expect(result.transactions[0].date).toBe('2026-11-26T08:00:00.000Z');
  expect(progress).toHaveBeenLastCalledWith({ pages: 5, days: 3, received: 2, duplicates: 0, retries: 0 });
  expect(progress.mock.calls.every(([counts]) => Object.values(counts).every(v => typeof v === 'number'))).toBe(true);
});
test('Moscow filter runs after full expanded daily snapshot and preserves outside IDs', async () => {
  const { pull } = setup([], { windows: {
    '2026-11-26': [[op(1, { date: '2026-11-26T00:30:00+0400' })], []], // Nov25 Moscow
    '2026-11-27': [[op(2, { date: '2026-11-27T00:30:00+04:00' }), op(3, { date: '2026-11-27T12:00:00Z' })], []],
  } });
  const result = await pull(salon, options);
  expect(result.transactions.map(r => r.id)).toEqual([2]);
  expect(result.outsideTransactions.map(r => r.id)).toEqual([1, 3]);
  expect(result.allTransactions).toHaveLength(3);
});
test.each([null, {}, { data: [] }, '[]', Array.from({ length: 201 }, (_, i) => op(i + 1))])('rejects invalid daily page %#', async page => {
  await expect(setup([page]).pull(salon, options)).rejects.toMatchObject({ code: 'invalid_page' });
});
test.each([
  null, [], {}, op(0), op('1; DROP'), op(1, { amount: null }), op(1, { amount: 'NaN' }), op(1, { amount: Infinity }),
  op(1, { date: '2026-02-30T12:00:00+03:00' }), op(1, { date: '2026-10-01T12:00:00' }),
  op(1, { date: '2026-10-01T24:00:00Z' }), op(1, { date: '2026-10-01T12:00:00+14:30' }),
])('rejects invalid transaction %# before returning a snapshot', async row => {
  await expect(setup([[row], []]).pull(salon, options)).rejects.toHaveProperty('name', 'FinancePullError');
});
test('identical overlap between daily windows is deduplicated even with reordered JSON fields', async () => {
  const first = op(1, { account: { title: 'Synthetic', id: 2 } });
  const same = { amount: '15.25', date: '2026-11-26T08:00:00Z', id: '1', account: { id: 2, title: 'Synthetic' } };
  const { pull } = setup([[same, op(2)], []], { windows: { '2026-11-25': [[first], []] } });
  expect((await pull(salon, options)).transactions).toHaveLength(2);
});
test.each([[[op(1), op(1)], []], [[op(1)], [op(1), op(2)], []]].map(pages => [pages]))('identical duplicate within daily window fails closed %#', async pages => {
  await expect(setup(pages).pull(salon, options)).rejects.toMatchObject({ code: 'duplicate_in_window' });
});
test('conflicting duplicate between daily windows fails instead of picking a version', async () => {
  const { pull } = setup([[op(1, { amount: '99' }), op(2)], []], { windows: { '2026-11-25': [[op(1)], []] } });
  await expect(pull(salon, options)).rejects.toMatchObject({ code: 'conflicting_transaction' });
});
test('conflicting duplicate within day also fails', async () => {
  await expect(setup([[op(1)], [op(1, { amount: '99' }), op(2)], []]).pull(salon, options)).rejects.toMatchObject({ code: 'conflicting_transaction' });
});
test('repeated page in a different row order fails closed', async () => {
  await expect(setup([[op(1), op(2)], [op(2), op(1)], []]).pull(salon, options)).rejects.toMatchObject({ code: 'repeated_page' });
});
test('global cap covers all windows including empty terminal pages', async () => {
  await expect(setup([[op(1)], []], { maxPages: 3 }).pull(salon, options)).rejects.toMatchObject({ code: 'page_limit' });
  expect((await setup([[op(1)], []], { maxPages: 4 }).pull(salon, options)).complete).toBe(true);
});
test.each([429, 500, 503])('bounded exponential retries for status %s preserve day and page', async status => {
  const { pull, get, sleep } = setup([failure(status), failure(status), [op(1)], []]);
  expect((await pull(salon, options)).transactions).toHaveLength(1);
  expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  expect(get.mock.calls.filter(c => c[2].start_date === options.from).map(c => c[2].page)).toEqual([1, 1, 1, 2]);
});
test('retry exhaustion gives redacted error and no partial snapshot', async () => {
  const { pull, get, sleep } = setup([[op(1)], failure(503), failure(503), failure(503), failure(503)]);
  let error; try { await pull(salon, options); } catch (e) { error = e; }
  expect(error.code).toBe('fetch_failed'); expect(String(error)).not.toMatch(/PRIVATE/);
  expect(get).toHaveBeenCalledTimes(6); // empty previous day, first page, failing page with 3 retries
  expect(sleep.mock.calls).toEqual([[1000], [2000], [4000]]);
});
test('401 and network errors do not retry blindly', async () => {
  for (const error of [failure(401), new Error('network')]) {
    const { pull, get, sleep } = setup([error]);
    await expect(pull(salon, options)).rejects.toMatchObject({ code: 'fetch_failed' });
    expect(get).toHaveBeenCalledTimes(2); expect(sleep).not.toHaveBeenCalled();
  }
});
test('rate delay applies across day boundaries and between pages', async () => {
  const { pull, sleep } = setup([failure(429), [op(1)], []]);
  await pull(salon, { ...options, rateMs: 400 });
  expect(sleep.mock.calls).toEqual([[400], [1000], [400], [400]]);
});
test.each([{ from: '2026-02-30' }, { from: '2027-01-01' }, { from: '2020-01-01' }, { to: null }, { rateMs: -1 }])('invalid parameters never call provider %#', async override => {
  const { pull, get } = setup([]);
  await expect(pull(salon, { ...options, ...override })).rejects.toHaveProperty('name', 'FinancePullError'); expect(get).not.toHaveBeenCalled();
});
test('daily two-month capture requests all 64 windows independently', async () => {
  const { pull, get } = setup([]);
  const result = await pull(salon, { from: '2026-09-27', to: '2026-11-27', rateMs: 0 });
  expect(result.complete).toBe(true); expect(get).toHaveBeenCalledTimes(64);
  expect(get.mock.calls[0][2]).toMatchObject({ start_date: '2026-09-26', end_date: '2026-09-26' });
  expect(get.mock.calls[63][2]).toMatchObject({ start_date: '2026-11-28', end_date: '2026-11-28' });
});
test('normalization does not mutate incoming provider object', () => {
  const row = op('5'); const before = JSON.stringify(row);
  expect(normalizeTransaction(row).id).toBe(5); expect(JSON.stringify(row)).toBe(before);
});

test('deleted snapshot requests deleted:1 on every daily page and carries explicit metadata', async () => {
  const { pull, get } = setup([[op(1)], []]);
  const result = await pull(salon, { ...options, deleted: true });
  expect(result).toMatchObject({ complete: true, deleted: true });
  expect(result.transactions).toHaveLength(1);
  expect(get.mock.calls.every(([, , query]) => query.deleted === 1)).toBe(true);
});
test.each([undefined, false])('active snapshot omits deleted filter and carries false metadata (%s)', async deleted => {
  const { pull, get } = setup([[op(1)], []]);
  const result = await pull(salon, { ...options, deleted });
  expect(result.deleted).toBe(false);
  expect(get.mock.calls.every(([, , query]) => !Object.hasOwn(query, 'deleted'))).toBe(true);
});
test.each(['true', '1', 1, null, {}])('deleted filter must be boolean (%p)', async deleted => {
  const { pull, get } = setup([]);
  await expect(pull(salon, { ...options, deleted })).rejects.toMatchObject({ code: 'invalid_deleted' });
  expect(get).not.toHaveBeenCalled();
});
