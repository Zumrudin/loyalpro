'use strict';

jest.mock('./config', () => ({
  JWT_SECRET: 'synthetic-contract-secret',
  JOURNAL_ACCOUNT_PAYMENTS_ENABLED: true,
  YC: 'https://yclients.invalid/api/v1',
}));
jest.mock('./logger', () => ({ createLogger: () => ({ warn: jest.fn() }) }));
jest.mock('./db', () => ({
  db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() },
  pool: { connect: jest.fn() }, withTransaction: jest.fn(),
}));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycHeaders: jest.fn(() => ({})) }));
jest.mock('axios', () => jest.fn());
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./services/stock/consumables', () => ({ applyAttendance: jest.fn() }));
jest.mock('./services/journal/reference-cache', () => ({
  getReference: jest.fn(), getBonusPercent: jest.fn(), learnBonusPercent: jest.fn(),
}));

const axios = require('axios');
const { db, pool, withTransaction } = require('./db');
const { ycGet } = require('./services/yclients');
const adapter = require('./services/journal/yclients');
const sessions = require('./services/journal/sessions');
const reference = require('./services/journal/reference-cache');
const localPayments = require('./services/journal/payments-local');
const payments = require('./services/journal/payments');

const operationId = '12345678-1234-4123-8123-123456789012';
const nextOperationId = '12345678-1234-4123-8123-123456789013';
const clone = value => structuredClone(value);
let record, sale, ledger, events, conn, persistPayment, persistAttendance;
const bonusOperation = '12345678-1234-4123-8123-123456789014';

beforeEach(() => jest.resetAllMocks());
afterEach(() => jest.restoreAllMocks());

describe('current journal payment contract', () => {
  const salon = { id: 3, yclients_company_id: 30 };
  const method = { method: 'account', methodId: 9, amount: 70 };
  const session = overrides => sessions.parseSession({
    sessionId: operationId, recordId: 8, payments: [{ ...method, confirmArrival: true }], ...overrides,
  });

  test.each([
    ['pay', [80, { slug: 'account', account_id: 9 }, 70]],
    ['markArrived', [{ id: 8 }]],
    ['removePayment', [80, 'account', 901]],
    ['write', [8, { attendance: 1 }]],
    ['remove', [8]],
  ])('the real YClients adapter rejects %s before transport', async (name, args) => {
    await expect(adapter[name](salon, ...args)).rejects.toMatchObject({ status: 410, code: 'local_sessions_only' });
    expect(axios).not.toHaveBeenCalled();
    expect(ycGet).not.toHaveBeenCalled();
  });

  test('confirmed arrival and card payment commit together, with one receipt across replays', async () => {
    const accounts = [{ id: 9, type_slug: 'cashless', title: 'Synthetic account' }];
    const record = { id: 8, attendance: 0, services: [{ id: 7, amount: 1, cost: 70 }] };
    reference.getReference.mockResolvedValue(accounts);
    jest.spyOn(localPayments, 'loadContext').mockResolvedValue({
      recordId: 8, record, accounts, ledger: [], queued: [],
    });
    let saved, receipt;
    db.oneOrNone.mockImplementation(async (sql, args) => {
      if (sql.includes('FROM salons')) return salon;
      if (sql.includes('FROM users')) return { name: 'Synthetic operator' };
      if (sql.includes('FROM journal_outbox') && sql.includes('session_id=$2')) {
        expect(args).toEqual([salon.id, operationId]);
        return saved;
      }
      throw new Error('Unexpected local session read');
    });

    const query = jest.fn(async (sql, args) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        expect(args).toEqual([31841, salon.id]);
        return { rows: [{ locked: true }] };
      }
      if (sql.includes('FROM journal_outbox') && sql.includes('session_id=$2')) return { rows: [] };
      if (sql.includes('SELECT source_version FROM notification_settings')) {
        expect(args).toEqual([salon.id, 8]);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO journal_outbox')) {
        expect(args.slice(0, 3)).toEqual([salon.id, operationId, 4]);
        const [, , user_id, request_hash, recordId, , steps, overlay, status] = args;
        saved = { id: 6, user_id, request_hash, recordId, steps: JSON.parse(steps), overlay: JSON.parse(overlay), status };
        return { rows: [saved] };
      }
      if (sql.includes('FROM records')) {
        expect(args).toEqual([salon.id, 8]);
        return { rows: [] };
      }
      if (sql.startsWith('INSERT INTO finance_operations(')) {
        const columns = sql.match(/^INSERT INTO finance_operations\(([^)]+)\)/)[1].split(',');
        receipt = Object.fromEntries(columns.map((name, i) => [name, args[i]]));
        return { rows: [receipt] };
      }
      throw new Error('Unexpected local transaction query');
    });
    withTransaction.mockImplementation(work => work({ query }));

    await expect(sessions.enqueue(salon.id, 4, session({ payments: [method] })))
      .rejects.toMatchObject({ status: 409, code: 'arrival_confirmation_required' });
    expect(saved).toBeUndefined();
    expect(receipt).toBeUndefined();
    withTransaction.mockClear();

    const result = await sessions.enqueue(salon.id, 4, session());
    expect(result).toMatchObject({ outboxId: 6, recordId: 8 });
    expect(saved).toMatchObject({ recordId: 8, overlay: { localVisit: true, patch: { attendance: 1 } },
      steps: [{ kind: 'pay', state: 'done', params: method }] });
    expect(receipt).toMatchObject({ salon_id: salon.id, user_id: 4, yclients_record_id: 8,
      kind: 'visit_payment', method: 'card', account_id: 9, amount: 70, status: 'confirmed',
      origin: 'journal', outbox_id: saved.id, step_op_id: saved.steps[0].opId });
    await expect(sessions.enqueue(salon.id, 4, session())).resolves.toEqual({ ...result, duplicate: true });
    await expect(sessions.enqueue(salon.id, 4, session({ payments: [{ ...method, amount: 69, confirmArrival: true }] })))
      .rejects.toMatchObject({ status: 409, code: 'session_used' });

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(localPayments.loadContext).toHaveBeenCalledWith(salon.id, 8);
    expect(query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO journal_outbox'))).toHaveLength(1);
    expect(query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO finance_operations'))).toHaveLength(1);
    expect(db.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
    expect(ycGet).not.toHaveBeenCalled();
  });
});

function setupLegacyAdapter() {
  payments._setSettleMs(0);
  ledger = new Map();
  events = [];
  persistPayment = true;
  persistAttendance = true;
  record = {
    id: 8, company_id: 30, visit_id: 800, staff_id: 4,
    client: { id: 5, name: 'Synthetic client' },
    datetime: '2030-01-01T12:00:00+03:00', seance_length: 3600,
    attendance: 1, comment: '', deleted: false, activity_id: 0,
    services: [{
      id: 7, record_id: 8, title: 'Synthetic service', amount: 1,
      cost: 100, manual_cost: 100, cost_to_pay: 70,
      cost_per_unit: 100, first_cost: 100, discount: 0,
    }],
    goods_transactions: [], consumables: [],
    documents: [{ id: 80, type_id: 7, company_id: 30, record_id: 8, visit_id: 800 }],
  };
  sale = {
    state: {
      items: [{ id: 7, type: 'service', title: 'Synthetic service', amount: 1, cost_to_pay_total: 100 }],
      payment_transactions: [],
      loyalty_transactions: [{ id: 500, type_id: 3, loyalty_card_id: 10, amount: 30, document_id: 80 }],
    },
    payment_methods: [{
      slug: 'account', account_id: 9, is_applicable: true, applicable_amount: 70,
      account: { id: 9, title: 'Synthetic card account', is_cash: false },
    }],
  };

  db.oneOrNone.mockResolvedValue({ id: 3, yclients_company_id: 30 });
  db.any.mockResolvedValue([]);
  db.query.mockResolvedValue({ rows: [] });
  conn = { release: jest.fn(), query: jest.fn(async (sql, args = []) => {
    if (sql.includes('FROM finance_payment_defaults')) {
      expect(args).toEqual([3]);
      return { rows: [{ settings: {}, archived: [] }] };
    }
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    if (sql.startsWith('INSERT INTO journal_financial_transactions')) {
      events.push('pending');
      ledger.set(args[1], {
        salon_id: args[0], operation_id: args[1], user_id: args[2],
        yclients_company_id: args[3], yclients_record_id: args[4], document_id: args[5],
        method: args[6], method_id: args[7], amount: args[8], state: 'pending',
        request_hash: args[9], before_ids: JSON.parse(args[10]), quote: JSON.parse(args[11]),
        action: args[12], target_transaction_id: args[13], external_ids: [],
      });
      return { rows: [] };
    }
    if (sql.includes("SET state='confirmed'")) {
      events.push('confirmed');
      Object.assign(ledger.get(args[1]), { state: 'confirmed', external_ids: JSON.parse(args[2]) });
      return { rows: [] };
    }
    if (sql.includes('SET external_ids=$3')) {
      events.push('remap');
      ledger.get(args[1]).external_ids = JSON.parse(args[2]);
      return { rows: [] };
    }
    if (sql.includes("SET state='rejected'")) {
      ledger.get(args[1]).state = 'rejected';
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM journal_financial_transactions')) {
      const row = ledger.get(args[1]);
      return { rows: row && row.salon_id === args[0] ? [clone(row)] : [] };
    }
    if (sql.includes('FROM journal_operations')) return { rows: [] };
    if (sql.includes('FROM journal_financial_transactions')) {
      const rows = [...ledger.values()].filter(row => row.salon_id === args[0]
        && row.yclients_record_id === args[1] && row.yclients_company_id === args[2]);
      return { rows: clone(rows.filter(row => row.state === (sql.includes("state='pending'") ? 'pending' : 'confirmed'))) };
    }
    throw new Error('Unexpected synthetic database query');
  }) };
  pool.connect.mockResolvedValue(conn);

  ycGet.mockImplementation(async (salon, path) => {
    expect(salon.yclients_company_id).toBe(30);
    events.push('GET ' + path);
    if (path === '/record/30/8') return clone(record);
    if (path === '/company/30/sale/80') return clone(sale);
    throw new Error('Unexpected synthetic YClients read');
  });
  // The production adapter is disabled for historical record reads as well.
  // Simulate that old contract to retain coverage of historical receipts.
  jest.spyOn(adapter, 'getRecord').mockImplementation((salon, id, options) =>
    ycGet(salon, `/record/${salon.yclients_company_id}/${id}`, options?.includeConsumables ? { include_consumables: 1 } : undefined));
  jest.spyOn(adapter, 'markArrived').mockImplementation(async (salon, plain) => {
    expect(salon.yclients_company_id).toBe(30);
    expect(plain).toEqual(record);
    expect(ledger.has(operationId)).toBe(false);
    events.push('arrival');
    if (persistAttendance) record.attendance = 1;
    sale.state.loyalty_transactions = sale.state.loyalty_transactions.map(t => ({ ...t, id: t.id + 1000 }));
  });
  jest.spyOn(adapter, 'pay').mockImplementation(async (salon, doc, method, amount) => {
    expect(salon.yclients_company_id).toBe(30);
    expect([doc, method, amount]).toEqual([80, { slug: 'account', account_id: 9 }, 70]);
    events.push('pay');
    expect(ledger.get(operationId)?.state).toBe('pending');
    const response = clone(sale);
    if (persistPayment) response.state.payment_transactions.push({ id: 901, document_id: 80, record_id: 8, account_id: 9, amount: 70 });
    // A waiting visit keeps the payment only in this response: YClients deletes it right after.
    if (persistPayment && Number(record.attendance) !== 0) {
      sale = clone(response);
      sale.payment_methods[0].applicable_amount = 0;
      record.paid_full = 1; record.paid_amount = 70;
    }
    return response;
  });
}

async function draft(patch = {}) {
  const current = await payments.context(3, 8);
  return { operationId, recordId: 8, method: 'account', methodId: 9, amount: 70, version: current.version, ...patch };
}

describe('historical payment orchestration with a simulated writer', () => {
  beforeEach(setupLegacyAdapter);
  afterEach(() => expect(axios).not.toHaveBeenCalled());

  test.each([1, 2])('card payment of a visit in attendance %i is one adapter payment without modifying the visit', async attendance => {
    record.attendance = attendance;
    const originalServices = clone(record.services);
    const originalBonus = clone(sale.state.loyalty_transactions);
    const input = await draft();

    await expect(payments.pay(3, 4, input)).resolves.toMatchObject({ confirmed: true, recordId: 8 });

    expect(adapter.pay).toHaveBeenCalledTimes(1);
    expect(adapter.markArrived).not.toHaveBeenCalled();
    expect(record.attendance).toBe(attendance);
    expect(record.services).toEqual(originalServices);
    expect(sale.state.loyalty_transactions).toEqual(originalBonus);
    expect(ledger.get(operationId)).toMatchObject({ state: 'confirmed', external_ids: [901], amount: 70 });
    const writeIndex = events.indexOf('pay');
    expect(events.indexOf('pending')).toBeLessThan(writeIndex);
    expect(events.slice(writeIndex + 1)).toEqual(['GET /record/30/8', 'GET /company/30/sale/80', 'confirmed']);
    expect(ycGet).toHaveBeenCalledWith(expect.any(Object), '/record/30/8', { include_consumables: 1 });

    await expect(payments.pay(3, 4, input)).resolves.toMatchObject({ confirmed: true, duplicate: true });
    expect(adapter.pay).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, false])('waiting visit without explicit arrival confirmation (%s) fails before intent or adapter write', async confirmArrival => {
    record.attendance = 0;
    await expect(payments.pay(3, 4, await draft({ confirmArrival }))).rejects.toMatchObject({ code: 'arrival_confirmation_required' });
    expect(record.attendance).toBe(0);
    expect(ledger.size).toBe(0);
    expect(adapter.markArrived).not.toHaveBeenCalled();
    expect(adapter.pay).not.toHaveBeenCalled();
  });

  test('explicit arrival confirmation marks the visit arrived first, then pays once', async () => {
    record.attendance = 0;
    const originalServices = clone(record.services);
    const originalBonus = clone(sale.state.loyalty_transactions);
    const input = await draft({ confirmArrival: true });

    await expect(payments.pay(3, 4, input)).resolves.toMatchObject({ confirmed: true, recordId: 8 });

    expect(adapter.markArrived).toHaveBeenCalledTimes(1);
    expect(adapter.pay).toHaveBeenCalledTimes(1);
    expect(record.attendance).toBe(1);
    expect(record.services).toEqual(originalServices);
    // Same bonus write-off, re-created by YClients under a new ID.
    expect(sale.state.loyalty_transactions.map(({ id, ...rest }) => rest)).toEqual(originalBonus.map(({ id, ...rest }) => rest));
    expect(ledger.get(operationId)).toMatchObject({ state: 'confirmed', external_ids: [901] });
    expect(events.indexOf('arrival')).toBeLessThan(events.indexOf('pending'));
    expect(events.indexOf('pending')).toBeLessThan(events.indexOf('pay'));

    await expect(payments.pay(3, 4, input)).resolves.toMatchObject({ confirmed: true, duplicate: true });
    expect(adapter.markArrived).toHaveBeenCalledTimes(1);
    expect(adapter.pay).toHaveBeenCalledTimes(1);
  });

  test('a bonus paid in the journal before arrival keeps its receipt when YClients re-creates it', async () => {
    record.attendance = 0;
    ledger.set(bonusOperation, { salon_id: 3, operation_id: bonusOperation, yclients_company_id: 30, yclients_record_id: 8, document_id: 80,
      method: 'loyalty_card', method_id: 10, amount: 30, state: 'confirmed', action: 'payment', before_ids: [], external_ids: [500] });
    await expect(payments.pay(3, 4, await draft({ confirmArrival: true }))).resolves.toMatchObject({ confirmed: true });
    expect(sale.state.loyalty_transactions.map(t => t.id)).toEqual([1500]);
    expect(ledger.get(bonusOperation).external_ids).toEqual([1500]);
    expect(ledger.get(operationId)).toMatchObject({ state: 'confirmed', external_ids: [901] });
    // The payment form no longer reports the bonus as unverified.
    db.query.mockImplementation(async (sql, args) => (sql.includes('external_ids') ? conn.query(sql, args) : { rows: [] }));
    db.any.mockImplementation(async (sql, args) => (await conn.query(sql, args)).rows);
    const view = await payments.options(3, 8);
    expect(view.history.find(t => t.operation_id === bonusOperation)?.state).toBe('confirmed');
  });

  test('an arrival that YClients did not save stops before any payment intent', async () => {
    record.attendance = 0;
    persistAttendance = false;
    await expect(payments.pay(3, 4, await draft({ confirmArrival: true }))).rejects.toMatchObject({ code: 'stale' });
    expect(events).toContain('arrival');
    expect(events).not.toContain('pay');
    expect(ledger.size).toBe(0);
  });

  test('the observed rollback (visit back in waiting, payment deleted after the response) stays pending', async () => {
    record.attendance = 0;
    const input = await draft({ confirmArrival: true });
    // Arrival is saved and verified, then something returns the visit to waiting before payment.
    const realGet = ycGet.getMockImplementation();
    let readsAfterArrival = 0;
    ycGet.mockImplementation(async (salon, path, params) => {
      if (events.includes('arrival') && path === '/company/30/sale/80' && ++readsAfterArrival === 1) record.attendance = 0;
      return realGet(salon, path, params);
    });

    await expect(payments.pay(3, 4, input)).rejects.toMatchObject({ code: 'uncertain' });
    expect(events).toContain('pay');
    expect(sale.state.payment_transactions).toEqual([]);
    expect(ledger.get(operationId)).toMatchObject({ state: 'pending', external_ids: [] });
    expect(events).not.toContain('confirmed');
    await expect(payments.pay(3, 4, input)).rejects.toMatchObject({ code: 'uncertain' });
    await expect(payments.pay(3, 4, { ...input, operationId: nextOperationId })).rejects.toMatchObject({ code: 'blocked_pending' });
    expect(events.filter(e => e === 'pay')).toHaveLength(1);
  });

  test('a successful response without the cash transaction remains pending and blocks retries', async () => {
    persistPayment = false;
    const input = await draft();
    await expect(payments.pay(3, 4, input)).rejects.toMatchObject({ code: 'uncertain' });
    expect(ledger.get(operationId)).toMatchObject({ state: 'pending', external_ids: [] });
    await expect(payments.pay(3, 4, { ...input, operationId: nextOperationId })).rejects.toMatchObject({ code: 'blocked_pending' });
    expect(adapter.pay).toHaveBeenCalledTimes(1);
  });

  test.each(['goods', 'quantity'])('arrived visit with %s is paid without touching its contents', async kind => {
    if (kind === 'goods') record.goods_transactions = [{ id: 700, good_id: 70, amount: 1 }];
    if (kind === 'quantity') record.services[0].amount = 2;
    const before = clone(record);
    await expect(payments.pay(3, 4, await draft())).resolves.toMatchObject({ confirmed: true });
    expect(adapter.pay).toHaveBeenCalledTimes(1);
    expect(adapter.markArrived).not.toHaveBeenCalled();
    expect(record.services).toEqual(before.services);
    expect(record.goods_transactions).toEqual(before.goods_transactions);
  });

  test.each(['goods', 'quantity'])('waiting visit with %s is not marked arrived automatically', async kind => {
    record.attendance = 0;
    if (kind === 'goods') record.goods_transactions = [{ id: 700, good_id: 70, amount: 1 }];
    if (kind === 'quantity') record.services[0].amount = 2;
    await expect(payments.pay(3, 4, await draft({ confirmArrival: true }))).rejects.toMatchObject({ code: 'payment_unsupported' });
    expect(ledger.size).toBe(0);
    expect(adapter.markArrived).not.toHaveBeenCalled();
    expect(adapter.pay).not.toHaveBeenCalled();
  });
});
