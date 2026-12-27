'use strict';

const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('./scripts/cashback-backfill'), 'utf8');

async function run({ write = true, operation, oldIntent, discount = 0, mismatch, outcome } = {}) {
  const events = [], logs = [];
  const salon = { id: 1, yclients_company_id: 4, yclients_card_type_id: 5 };
  const record = { id: 7, visit_id: 8, client: { id: 9, name: 'private-marker' }, paid_full: 1,
    attendance: 1, services: [{ cost: 100, discount }], date: '2026-01-01' };
  const client = { id: 12, yclients_card_id: 13 };
  const db = {
    one: async () => salon,
    oneOrNone: jest.fn(async sql => {
      if (sql.includes('loyalty_settings')) return { levels: [{}] };
      if (sql.includes('cashback_operations')) return operation;
      if (sql.includes('FROM clients')) return client;
      return null;
    }),
  };
  const loyalty = {
    getLevel: () => ({ key: 'start', cashback: 5 }),
    upsertRecordFromYc: jest.fn(async () => ({ id: 19 })),
    denyCashback: jest.fn(),
  };
  const apply = jest.fn(async () => outcome || { state: 'confirmed', amount: 5 });
  const deps = {
    path: require('node:path'), dotenv: { config() {} },
    fs: { existsSync: () => !!oldIntent, readFileSync: () => JSON.stringify({ record: 7, stage: 'intent' }),
      appendFileSync: (_, line) => events.push(JSON.parse(line)) },
    '../db': { db }, '../services/loyalty': loyalty,
    '../services/cashback-operations': { apply },
    '../services/client-upsert': { upsertClientFromYc: async () => client },
    '../services/yclients': {
      ycGet: async (_, url) => url.startsWith('/records/') ? [record] :
        url.startsWith('/client/') ? { id: mismatch ? 10 : 9, spent: 100 } : {},
      ycGetClientCardsStrict: async () => [{ id: 13, type: { id: 5 }, number: 'private-marker' }],
    },
  };
  const log = (...args) => logs.push(args);
  const exit = jest.fn();
  await vm.runInNewContext(source, {
    __dirname, require: key => deps[key], console: { log, error: log }, setTimeout: fn => fn(),
    process: { chdir() {}, exit, argv: ['node', 'script', '--from', record.date, '--to', record.date,
      '--read-journals', '', '--journal', 'synthetic', ...(write ? ['--write'] : [])] },
  });
  expect(JSON.stringify({ events, logs })).not.toContain('private-marker');
  return { apply, events, loyalty, exit, db };
}

test('backfill uses the shared reservation and journals only minimal evidence', async () => {
  const { apply, events, db } = await run();
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringMatching(/finances_log.*salon_id/s), [1, 7]);
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), 7,
    expect.objectContaining({ kind: 'accrual', channel: 'card', clientId: 12, cardId: 13,
      localId: 19, amount: 5, countVisit: false }));
  expect(events.map(e => e.stage)).toEqual(['intent', 'accrued']);
});

test.each([{ write: false }, { operation: { state: 'unknown' } }, { oldIntent: true }, { mismatch: true }])(
  'no accrual for dry run, previous work or a different recipient %#', async options => {
    const { apply, events, loyalty, exit } = await run(options);
    expect(exit).toHaveBeenCalledWith(options.write === false ? 0 : 1);
    expect(events).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
    expect(loyalty.upsertRecordFromYc).not.toHaveBeenCalled();
  });

test('unconfirmed result keeps the intent and a discount uses the scoped refusal', async () => {
  const { events } = await run({ outcome: { state: 'unknown', reviewRequired: true } });
  expect(events.map(e => e.stage)).toEqual(['intent', 'review']);
  const { loyalty, apply } = await run({ discount: 10 });
  expect(apply).not.toHaveBeenCalled();
  expect(loyalty.denyCashback).toHaveBeenCalledWith(1, 19);
});
