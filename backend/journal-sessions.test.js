'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret', JOURNAL_ACCOUNT_PAYMENTS_ENABLED: true }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() }, pool: { connect: jest.fn(() => { throw new Error('no pool in sessions'); }) },
  withTransaction: jest.fn() }));
// Any YClients traffic from the sessions path is a defect.
jest.mock('./services/journal/yclients', () => {
  const calls = [];
  return new Proxy({}, { get: (_, key) => key === '__calls' ? calls : key === '__esModule' ? false
    : (...args) => { calls.push(String(key)); throw new Error('YClients called: ' + String(key)); } });
});
jest.mock('./services/journal/index', () => ({ availability: jest.fn() }));
jest.mock('./services/journal/sources', () => ({ local: jest.fn(() => ({ kind: 'local', services: jest.fn(async () => []) })), forSalon: jest.fn(async () => ({ kind: 'local', services: jest.fn(async () => []) })), live: jest.fn(() => { throw new Error('live source'); }) }));
jest.mock('./services/service-catalog', () => ({ resolve: jest.fn(), list: jest.fn(async()=>({services:[]})) }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn(), getBonusPercent: jest.fn() }));
jest.mock('./services/stock/consumables', () => ({ applyAttendance: jest.fn(), reverseAttendance: jest.fn() }));
jest.mock('./services/stock/store', () => ({ invalidateBalances: jest.fn() }));
const { db, pool, withTransaction } = require('./db');
const yc = require('./services/journal/yclients');
const index = require('./services/journal/index');
const catalog = require('./services/service-catalog');
const reference = require('./services/journal/reference-cache');
const config = require('./config');
const sources = require('./services/journal/sources');
const s = require('./services/journal/sessions');
const consumables = require('./services/stock/consumables');
const stockStore = require('./services/stock/store');
const { StockError } = require('./services/stock/model');

const SID = '11111111-2222-4333-8444-555555555555';
const ACCOUNTS = [{ id: 10, title: 'Основная', type_slug: 'cash', is_acquiring: false }];
const CREATE = { date: '2030-04-01', time: '10:00', staffId: 5, serviceSource: 'internal', serviceIds: [1],
  lines: [{ serviceId: 1, quantity: 2, unitPrice: 1500, discount: 0 }], clientName: 'Анна', clientPhone: '+7 (920) 000-11-22', comment: '' };
const RECORD = { id: 42, datetime: '2030-04-01T10:00:00+03:00', staff_id: 5, seance_length: 3600, attendance: 0,
  services: [{ id: 900, title: 'Чистка', amount: 1, cost: 3000 }], client: { id: 55, name: 'Анна' } };

let state;
function setup(over = {}) {
  state = { salon: { id: 3, yclients_company_id: 77 }, user: null, record: RECORD, ledger: [], open: [], card: { yclients_card_id: 88, bonus_balance: 5000, levels:[{minSpent:0,maxRedemptionPct:100}] }, outbox: null, inserted: [], ...over };
  db.oneOrNone.mockImplementation(async (sql, args) => {
    if (/WITH parent AS \(UPDATE journal_outbox/.test(sql)) { state.localCalls = [...(state.localCalls || []), { sql, args }]; return state.localCancel ?? null; }
    if (/FROM salons/.test(sql)) return state.salon;
    if (/FROM records/.test(sql)) return state.record ? { client_id: 17, raw_payload: state.record } : null;
    if (/INSERT INTO clients/.test(sql)) return {id: 17};
    if (/FROM clients/.test(sql)) return state.card;
    if (/FROM users/.test(sql)) return state.user;
    if (/FROM finance_payment_defaults/.test(sql)) return state.paymentDefaults || null;
    if (/FROM journal_record_prefs/.test(sql)) return state.prefs || null;
    if (/INSERT INTO journal_outbox/.test(sql)) {
      if (state.outbox) return null;
      state.outbox = { id: 7, user_id: args[2], request_hash: args[3], status: 'queued' };
      state.inserted.push(args);
      return { id: 7, status: 'queued' };
    }
    if (/FROM journal_outbox WHERE salon_id=\$1 AND session_id/.test(sql)) return state.outbox;
    if (/FROM journal_outbox WHERE salon_id=\$1 AND id/.test(sql)) return state.row || null;
    if (/UPDATE journal_outbox/.test(sql)) return state.updated === undefined ? { id: args[1], status: /cancelled/.test(sql) ? 'cancelled' : 'queued' } : state.updated;
    return null;
  });
  db.any.mockImplementation(async sql => {
    if (/journal_financial_transactions/.test(sql)) return state.ledger;
    if (/journal_outbox/.test(sql)) return state.open;
    return [];
  });
  withTransaction.mockImplementation(fn => fn({query: async (sql, args) => {
    if (sql.includes('pg_try_advisory')) return {rows:[{locked:true}]};
    const row = await db.oneOrNone(sql, args);
    return {rows:row ? [row] : []};
  }}));
  reference.getReference.mockResolvedValue(ACCOUNTS);
  reference.getBonusPercent.mockResolvedValue(null);
  index.availability.mockResolvedValue({ duration: 60, slots: ['10:00', '11:00'], servicePayload: [{ id: 900, cost: 3000 }] });
  catalog.resolve.mockResolvedValue([{ id: 1, title: 'Чистка', yclients_id: 900 }]);
}
beforeEach(() => {
  jest.clearAllMocks();
  consumables.reverseAttendance.mockReset().mockResolvedValue({ documentIds: [9] });
  config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED = true;
  setup();
});
afterEach(() => {
  delete config.BONUS_LEDGER_PRIMARY;
  expect(yc.__calls).toEqual([]);
  expect(pool.connect).not.toHaveBeenCalled();
});
const parse = body => s.parseSession({ sessionId: SID, ...body });
const pay = (method, methodId, amount, extra = {}) => ({ method, methodId, amount, ...extra });

describe('parseSession', () => {
  test('requires uuid v4', () => {
    expect(() => s.parseSession({ sessionId: 'x', recordId: 1, status: 'confirm' })).toThrow('ключ формы');
  });
  test('exactly one of recordId and create', () => {
    expect(() => parse({ status: 'confirm' })).toThrow('либо запись');
    expect(() => parse({ recordId: 1, create: CREATE })).toThrow('либо запись');
  });
  test('negative recordId = unsent new record (manual dispatch, 10.11.2026)', () => {
    expect(parse({ recordId: -7, status: 'confirm' })).toMatchObject({ recordId: -7, status: 'confirm' });
    expect(() => parse({ recordId: 0, status: 'confirm' })).toThrow(expect.objectContaining({ status: 400 }));
  });
  test('move/status only with recordId; not move+cancel', () => {
    expect(() => parse({ create: CREATE, status: 'confirm' })).toThrow('сохранённой');
    expect(() => parse({ create: CREATE, move: { date: '2030-04-01', time: '11:00', staffId: 5 } })).toThrow('сохранённой');
    expect(() => parse({ recordId: 1, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, status: 'cancel' })).toThrow('одновременно');
    expect(() => parse({ recordId: 1, status: 'arrive' })).toThrow('статус');
    const ok = parse({ recordId: 1, move: { date: '2030-04-01', time: '11:00', staffId: 5, version: 'x' }, status: 'confirm' });
    expect(ok.move).toEqual({ date: '2030-04-01', time: '11:00', staffId: 5 });
  });
  test('create validated by parseDraft without operationId', () => {
    const r = parse({ create: CREATE });
    expect(r.create.operationId).toBeUndefined();
    expect(r.create).toMatchObject({ date: '2030-04-01', clientPhone: '79200001122', serviceIds: [1] });
    expect(r.create.lines[0]).toMatchObject({ serviceId: 1, quantity: 2, total: 3000 });
    expect(() => parse({ create: { ...CREATE, time: '25:00' } })).toThrow('время');
  });
  test('payment rules', () => {
    expect(() => parse({ recordId: 1, payments: [pay('cash', 1, 1)] })).toThrow('не поддерживается');
    expect(() => parse({ recordId: 1, payments: [pay('account', 0, 1)] })).toThrow('идентификатор');
    expect(() => parse({ recordId: 1, payments: [pay('account', 1, 0)] })).toThrow('больше нуля');
    expect(() => parse({ recordId: 1, payments: [pay('account', 1, '1.005')] })).toThrow('копейки');
    expect(() => parse({ recordId: 1, payments: [pay('loyalty_card', 1, 1, { confirmArrival: true })] })).toThrow('только при оплате в кассу');
    expect(() => parse({ recordId: 1, payments: [pay('account', 1, 1, { confirmArrival: false })] })).toThrow('подтверждение');
    expect(() => parse({ recordId: 1, payments: Array.from({ length: 11 }, () => pay('account', 1, 1)) })).toThrow('не больше 10');
    expect(() => parse({ recordId: 1, status: 'cancel', payments: [pay('account', 1, 1)] })).toThrow('Отменённый');
    expect(parse({ recordId: 1, payments: [pay('account', 1, '1.5', { confirmArrival: true })] }).payments).toEqual([{ method: 'account', methodId: 1, amount: 1.5, confirmArrival: true }]);
  });
  test('remove rules', () => {
    const rm = { transactionId: 5, method: 'account', methodId: 1, amount: 1 };
    expect(() => parse({ recordId: 1, removePayments: [{ ...rm, transactionId: 0 }] })).toThrow('идентификатор');
    expect(() => parse({ recordId: 1, removePayments: Array.from({ length: 11 }, (_, i) => ({ ...rm, transactionId: i + 1 })) })).toThrow('не больше 10');
    expect(() => parse({ recordId: 1, removePayments: [rm, rm] })).toThrow('дважды');
  });
  test('empty session', () => {
    expect(() => parse({ recordId: 1 })).toThrow('Нет изменений для сохранения.');
    expect(() => parse({ recordId: 1, payments: [], removePayments: [] })).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe('buildSteps', () => {
  test('order: record → status → bonuses → cash → removes; unique opIds', () => {
    const session = parse({ recordId: 1, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, status: 'confirm',
      payments: [pay('account', 10, 100, { confirmArrival: true }), pay('loyalty_card', 88, 50), pay('account', 11, 1)],
      removePayments: [{ transactionId: 9, method: 'account', methodId: 10, amount: 5 }] });
    const steps = s.buildSteps(session);
    expect(steps.map(x => [x.kind, x.params.method || null])).toEqual([['move', null], ['confirm', null], ['pay', 'loyalty_card'], ['pay', 'account'], ['pay', 'account'], ['remove_payment', 'account']]);
    expect(steps[3].params).toEqual({ method: 'account', methodId: 10, amount: 100, confirmArrival: true });
    expect(steps[5].params).toEqual({ transactionId: 9, method: 'account', methodId: 10, amount: 5 });
    expect(steps.every(x => x.state === 'pending')).toBe(true);
    expect(new Set(steps.map(x => x.opId)).size).toBe(steps.length);
  });
  test('create step carries the draft without operationId', () => {
    const [st] = s.buildSteps(parse({ create: CREATE }));
    expect(st.kind).toBe('create');
    expect(st.params.operationId).toBeUndefined();
    expect(st.params.serviceIds).toEqual([1]);
  });
});

describe('validate', () => {
  test('notification audit reads the persisted preference missing from the record mirror', async () => {
    state.prefs = { notify_client: false };
    const result = await s.validate(3, parse({ recordId: 42, edit: { notifyClient: true } }));
    expect(result.audit.events[0].changes).toContainEqual({ field: 'notify', label: 'Уведомления клиенту', from: 'выключены', to: 'включены' });
    expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('FROM journal_record_prefs WHERE salon_id=$1'), [3, 42]);
  });
  test('create: local slot taken → 409 busy, no insert', async () => {
    index.availability.mockResolvedValue({ duration: 60, slots: ['11:00'] });
    await expect(s.enqueue(3, 4, parse({ create: CREATE }))).rejects.toMatchObject({ status: 409, code: 'slot_taken' });
    expect(state.inserted).toHaveLength(0);
    expect(index.availability.mock.calls[0][3]).toMatchObject({ kind: 'local' });
  });
  test('create overlay: lines, services from the internal catalog', async () => {
    const r = await s.validate(3, parse({ create: CREATE }));
    expect(r.overlay).toEqual({ kind: 'create', date: '2030-04-01', time: '10:00', staffId: 5, duration: 60,
      services: [{ id: 900, catalogServiceId: 1, stockServiceId: 900, title: 'Чистка', amount: 2, cost_per_unit: 1500, first_cost: 3000, discount: 0, cost: 3000 }], lines: [{ serviceId: 1, quantity: 2, total: 3000 }],
      client: { name: 'Анна', phone: '79200001122' }, comment: '', attendance: 0 });
    expect(r.options.due).toBe(3000);
    expect(r.options.items).toEqual([expect.objectContaining({ title: 'Чистка', quantity: 2, total: 3000 })]);
  });
  test('local-only service retains its journal id and gets a separate stock identity', async () => {
    catalog.resolve.mockResolvedValue([{ id: 1, title: 'Локальная услуга' }]);
    const r = await s.validate(3, parse({ create: CREATE }));
    expect(r.overlay.services[0]).toMatchObject({ id: -1, catalogServiceId: 1, stockServiceId: -1 });
  });
  test('create with bonuses then cash and arrival', async () => {
    const r = await s.validate(3, parse({ create: CREATE, payments: [pay('account', 10, 2000, { confirmArrival: true }), pay('loyalty_card', 88, 1000)] }));
    expect(r.overlay.attendance).toBe(1);
    expect(r.options.due).toBe(0);
    expect(r.steps.map(x => x.params.method || x.kind)).toEqual(['create', 'loyalty_card', 'account']);
  });
  test.each([false, true])('split bonus payments share the card balance down to the kopeck (ledger %s)', async primary => {
    config.BONUS_LEDGER_PRIMARY = primary;
    Object.assign(state.card, { yclients_card_balance: primary ? 500 : 100, ledger_open: true, bonus_balance: 100 });
    const split = amount => parse({ recordId: 42, payments: [pay('loyalty_card', 88, 60), pay('loyalty_card', 88, amount)] });
    await expect(s.validate(3, split(40.01))).rejects.toMatchObject({ status: 409 });
    const result = await s.validate(3, split(40));
    expect(result.options.methods.find(m => m.method === 'loyalty_card').limit).toBe(0);
  });
  test('amount above due → 409', async () => {
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 3000.01, { confirmArrival: true })] })))
      .rejects.toMatchObject({ status: 409, message: 'Сумма больше доступной: Основная' });
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('loyalty_card', 88, 2000), pay('account', 10, 1500, { confirmArrival: true })] })))
      .rejects.toMatchObject({ status: 409, message: 'Сумма больше доступной: Основная' });
  });
  test('account at attendance 0 without confirmArrival → arrival_confirmation_required', async () => {
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 100)] })))
      .rejects.toMatchObject({ status: 409, code: 'arrival_confirmation_required' });
  });
  test('confirmArrival OK → patch attendance 1', async () => {
    const r = await s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 100, { confirmArrival: true })] }));
    expect(r.overlay).toEqual({ kind: 'patch', patch: { attendance: 1 } });
    expect(r.options.due).toBe(2900);
  });
  test('confirm status removes the arrival requirement', async () => {
    const r = await s.validate(3, parse({ recordId: 42, status: 'confirm', payments: [pay('account', 10, 100)] }));
    expect(r.overlay.patch).toEqual({ attendance: 2 });
  });
  test('method not offered → 409', async () => {
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('account', 999, 1, { confirmArrival: true })] }))).rejects.toMatchObject({ status: 409 });
    state.card = null;
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('loyalty_card', 88, 1)] }))).rejects.toMatchObject({ status: 409 });
  });
  test.each([
    ['existing visit', { recordId: 42 }],
    ['new visit', { create: CREATE }],
  ])('account payments disabled → 409 (%s)', async (_label, visit) => {
    config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED = false;
    await expect(s.validate(3, parse({ ...visit, payments: [pay('account', 10, 1, { confirmArrival: true })] })))
      .rejects.toMatchObject({ status: 409, code: 'payment_disabled' });
  });
  test('the new visit preview shows that account payments are disabled', async () => {
    config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED = false;
    const { options } = await s.validate(3, parse({ create: CREATE }));
    expect(options.methods.find(method => method.method === 'account')).toMatchObject({
      available: false, configurationDisabled: true, requiresArrivalConfirmation: false,
      unavailableReason: 'Оплата в кассу временно отключена.',
    });
  });
  test('the account restriction takes priority over disabled account payments', async () => {
    config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED = false;
    state.paymentDefaults = { archived: [10] };
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 1, { confirmArrival: true })] })))
      .rejects.toMatchObject({ status: 409, message: 'Способ оплаты недоступен для этого визита.' });
  });
  test('remove requires an exact local payment', async () => {
    const rm = { transactionId: 501, method: 'account', methodId: 10, amount: 1000 };
    await expect(s.validate(3, parse({ recordId: 42, removePayments: [rm] }))).rejects.toMatchObject({status:409});
    // Already queued for removal → refused.
    state.open = [{ steps: [{ kind: 'remove_payment', state: 'pending', params: rm }] }];
    await expect(s.validate(3, parse({ recordId: 42, removePayments: [rm] }))).rejects.toMatchObject({ status: 409, message: 'Транзакция уже изменена.' });
    // In local paid with a different method id → refused.
    state.open = [];
    state.ledger = [{ state: 'confirmed', action: 'payment', method: 'account', method_id: 11, amount: '1000', external_ids: [501] }];
    await expect(s.validate(3, parse({ recordId: 42, removePayments: [rm] }))).rejects.toMatchObject({ status: 409 });
  });
  test('remove of unknown transaction → allowed; known with other amount → 409', async () => {
    const rm = { transactionId: 501, method: 'account', methodId: 10, amount: 1000 };
    state.record = { ...RECORD, attendance: 1 };
    state.ledger = [{ state: 'confirmed', action: 'payment', method: 'account', method_id: 10, amount: '1000', external_ids: [501] }];
    await expect(s.validate(3, parse({ recordId: 42, removePayments: [{ ...rm, amount: 999 }] }))).rejects.toMatchObject({ status: 409 });
    const r = await s.validate(3, parse({ recordId: 42, removePayments: [rm] }));
    expect(r.options.due).toBe(3000);
    state.open = [{ steps: [{ kind: 'remove_payment', state: 'pending', params: rm }] }];
    await expect(s.validate(3, parse({ recordId: 42, removePayments: [rm] }))).rejects.toMatchObject({ status: 409 });
  });
  test('queued confirm: cash payment needs no confirmArrival', async () => {
    state.open = [{ id: 6, status: 'queued', yclients_record_id: 42, overlay: { kind: 'patch', patch: { attendance: 2 } }, steps: [{ kind: 'confirm', state: 'pending', params: {} }] }];
    const r = await s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 100)] }));
    expect(r.overlay).toEqual({ kind: 'patch', patch: {} });
    expect(r.options.due).toBe(2900);
  });
  test('queued arrival with cash payment: next cash payment needs no confirmArrival, due reduced', async () => {
    state.open = [{ id: 6, status: 'running', yclients_record_id: 42, overlay: { kind: 'patch', patch: { attendance: 1 } }, steps: [{ kind: 'pay', state: 'pending', params: { method: 'account', methodId: 10, amount: 1000, confirmArrival: true } }] }];
    const r = await s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 2000)] }));
    expect(r.options.due).toBe(0);
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 409 });
  });
  test('queued cancel: payment and edit sessions → 409', async () => {
    state.open = [{ id: 6, status: 'queued', yclients_record_id: 42, overlay: { kind: 'patch', patch: { cancel: true } }, steps: [{ kind: 'cancel', state: 'pending', params: {} }] }];
    await expect(s.validate(3, parse({ recordId: 42, payments: [pay('account', 10, 100, { confirmArrival: true })] }))).rejects.toMatchObject({ status: 409 });
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 409 });
  });
  test('queued move shifts the record passed to availability', async () => {
    state.open = [{ id: 6, status: 'failed', yclients_record_id: 42, overlay: { kind: 'patch', patch: { datetime: '2030-04-01T11:00:00+03:00', staff_id: 6 } }, steps: [] }];
    await s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '10:00', staffId: 5 } }));
    expect(index.availability.mock.calls[0][2]).toMatchObject({ id: 42, datetime: '2030-04-01T11:00:00+03:00', staff_id: 6 });
  });
  test('move: local availability, patch keeps length; busy → 409', async () => {
    const r = await s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '11:00', staffId: 6 } }));
    expect(r.overlay.patch).toEqual({ datetime: '2030-04-01T11:00:00+03:00', staff_id: 6, seance_length: 3600 });
    expect(index.availability.mock.calls[0][2]).toMatchObject(RECORD);
    await expect(s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '12:00', staffId: 6 } }))).rejects.toMatchObject({ code: 'slot_taken' });
  });
  test('edits of cancelled / arrived / paid records → 409; missing → 404', async () => {
    state.record = { ...RECORD, attendance: -1 };
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 409 });
    state.record = { ...RECORD, attendance: 1 };
    await expect(s.validate(3, parse({ recordId: 42, status: 'cancel' }))).rejects.toMatchObject({ status: 409, message: 'Пришедший визит нельзя перенести, отменить или подтвердить.' });
    state.record = { ...RECORD, paid_amount: 10 };
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 409 });
    state.record = null;
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 404 });
  });
  test('a local status update needs no YClients connection', async () => {
    state.salon = { id: 3 };
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).resolves.toMatchObject({overlay:{patch:{attendance:2}}});
  });
  test('validate reads through sources.forSalon (live fallback when local-first is off or cold)', async () => {
    sources.forSalon.mockResolvedValueOnce({ kind: 'live', services: jest.fn(async () => []) });
    await s.validate(3, parse({ create: CREATE }));
    expect(sources.forSalon).toHaveBeenCalledWith(state.salon);
    expect(sources.local).not.toHaveBeenCalled();
    expect(index.availability.mock.calls[0][3]).toMatchObject({ kind: 'live' });
  });
  test('cold reference cache propagates 503', async () => {
    const m = require('./services/journal/model');
    index.availability.mockRejectedValue(new m.JournalError(503, 'cold', 'cache_cold'));
    await expect(s.validate(3, parse({ create: CREATE }))).rejects.toMatchObject({ status: 503, code: 'cache_cold' });
  });
});

describe('enqueue', () => {
  test('inserts one queued package and answers with -outboxId for create', async () => {
    const r = await s.enqueue(3, 4, parse({ create: CREATE }));
    expect(r).toEqual({ outboxId: 7, recordId: -7, status: 'queued' });
    const [salonId, sessionId, userId, hash, ycId, parent, steps, overlay] = state.inserted[0];
    expect([salonId, sessionId, userId, ycId, parent]).toEqual([3, SID, 4, null, null]);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(steps)[0].kind).toBe('create');
    expect(JSON.parse(overlay)).toMatchObject({kind:'create',localCashback:{},client:{localId:17}});
  });
  test('validated local payment hands the parent, profile and final prices to cashback once', async () => {
    const settle = jest.spyOn(require('./services/journal/cashback'),'settle').mockResolvedValue();
    try {
      state.row = {id:5,status:'queued',yclients_record_id:null,steps:[],overlay:{
        kind:'create',localVisit:true,localCashback:{},client:{localId:17},attendance:0,
        date:CREATE.date,time:CREATE.time,staffId:5,duration:60,services:[{id:-9,cost:3000}],
      }};
      const body = {recordId:-5,payments:[pay('account',10,3000,{confirmArrival:true})]};
      await s.enqueue(3,4,parse(body));
      await s.enqueue(3,4,parse(body));
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(expect.any(Function),3,5,expect.objectContaining({
        clientId:17,attendance:1,services:[expect.objectContaining({id:-9})],
        options:expect.objectContaining({summary:expect.objectContaining({total:3000,paidQueued:3000,due:0})}),
      }));
    } finally { settle.mockRestore(); }
  });
  test('existing record keeps its id', async () => {
    expect(await s.enqueue(3, 4, parse({ recordId: 42, status: 'confirm' }))).toEqual({ outboxId: 7, recordId: 42, status: 'queued' });
    expect(state.inserted[0][4]).toBe(42);
  });
  test('persists immutable actor and detailed changes in overlay.audit at acceptance', async () => {
    state.user = { name: 'Владелец' };
    await s.enqueue(3, 4, parse({ recordId: 42, payments: [pay('loyalty_card', 88, 500)] }));
    const stored = JSON.parse(state.inserted[0][7]);
    expect(stored.audit).toMatchObject({ version: 1, actor: { userId: 4, name: 'Владелец' } });
    expect(stored.audit.events).toEqual([expect.objectContaining({ action: 'payment',
      changes: [expect.objectContaining({ field: 'bonus_payment', to: '500 ₽' })],
      details: expect.objectContaining({ method: 'loyalty_card', methodId: 88, amount: 500, stepOpId: expect.stringMatching(/^[a-f0-9-]{36}$/) }) })]);
    expect(stored.audit.events[0].details.stepOpId).toBe(JSON.parse(state.inserted[0][6])[0].opId);
  });
  test('same session twice → same answer, one insert, replay skips validation', async () => {
    const first = await s.enqueue(3, 4, parse({ create: CREATE }));
    index.availability.mockResolvedValue({ duration: 60, slots: [] }); // its own overlay now holds the slot
    const second = await s.enqueue(3, 4, parse({ create: CREATE }));
    expect(second.outboxId).toBe(first.outboxId);
    expect(second.recordId).toBe(first.recordId);
    expect(state.inserted).toHaveLength(1);
    expect(index.availability).toHaveBeenCalledTimes(1);
  });
  test('same session, different body → 409', async () => {
    await s.enqueue(3, 4, parse({ create: CREATE }));
    await expect(s.enqueue(3, 4, parse({ create: { ...CREATE, comment: 'другое' } }))).rejects.toMatchObject({ status: 409, code: 'session_used', message: 'Ключ формы уже использован.' });
  });
  test('unknown / cancelled unsent record → 404, nothing stored', async () => {
    await expect(s.enqueue(3, 4, parse({ recordId: -7, status: 'confirm' }))).rejects.toMatchObject({ status: 404 });
    state.row = { id: 7, status: 'cancelled', yclients_record_id: null, overlay: { kind: 'create' } };
    await expect(s.enqueue(3, 4, parse({ recordId: -7, status: 'confirm' }))).rejects.toMatchObject({ status: 404 });
    expect(state.inserted).toHaveLength(0);
  });
  test('change of an unsent new record rides on its create package', async () => {
    const overlay = { kind: 'create', date: '2030-04-01', time: '10:00', staffId: 5, duration: 60,
      services: [{ id: 900, title: 'Чистка', amount: 2, cost: 3000 }], client: { name: 'Анна', phone: '79200001122' }, attendance: 0 };
    state.row = { id: 5, status: 'queued', yclients_record_id: null, overlay, steps: [{ kind: 'create', state: 'pending' }] };
    const r = await s.enqueue(3, 4, parse({ recordId: -5, edit: { attendance: 1 } }));
    expect(r).toEqual({ outboxId: 7, recordId: -5, status: 'queued' });
    const [, , , , ycId, parent, steps] = state.inserted[0];
    expect([ycId, parent]).toEqual([null, 5]);
    expect(JSON.parse(steps).map(x => x.kind)).toEqual(['edit']);
    expect(consumables.applyAttendance).toHaveBeenCalledWith(3, 4, -5, expect.any(Function));
  });
  test('create already in YClients → the change goes to the real record', async () => {
    state.row = { id: 5, status: 'done', yclients_record_id: '42', overlay: { kind: 'create', date: '2030-04-01', time: '10:00', staffId: 5, duration: 60, services: [] }, steps: [] };
    await s.enqueue(3, 4, parse({ recordId: -5, edit: { attendance: 1 } }));
    expect(state.inserted[0].slice(4, 6)).toEqual([42, 5]);
    expect(consumables.applyAttendance).toHaveBeenCalledWith(3, 4, 42, expect.any(Function));
  });
  test('missing table → 503', async () => {
    db.oneOrNone.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '42P01' }));
    await expect(s.enqueue(3, 4, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 503 });
  });
});

describe('posting arrival consumables', () => {
  const payment = pay('account', 10, 500, { confirmArrival: true });

  test.each([
    ['explicit arrival', { recordId: 42, edit: { attendance: 1 } }, 42],
    ['confirmed payment', { recordId: 42, payments: [payment] }, 42],
    ['new visit with confirmed payment', { create: CREATE, payments: [payment] }, -7],
  ])('%s posts against the saved record identity', async (_label, body, stockRecordId) => {
    consumables.applyAttendance.mockImplementationOnce(async (_salon, _user, _record, q) => {
      expect(state.inserted).toHaveLength(1);
      expect(await q('SELECT pg_try_advisory_xact_lock($1::int,$2::int) AS locked', [31841, 3]))
        .toEqual({ rows: [{ locked: true }] });
      expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
    });
    const request = parse(body);
    await s.enqueue(3, 4, request);
    expect(consumables.applyAttendance).toHaveBeenCalledWith(3, 4, stockRecordId, expect.any(Function));
    expect(stockStore.invalidateBalances).toHaveBeenCalledWith(3);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ duplicate: true });
    expect(consumables.applyAttendance).toHaveBeenCalledTimes(1);
  });

  test.each([
    [{ attendance: 1 }, true],
    [{ attendance: 0 }, false],
    [{ lines: [{ serviceId: 900, quantity: 2, unitPrice: 3000 }] }, true],
    [{ lines: [{ serviceId: 900, quantity: 1, unitPrice: 2800 }] }, false],
  ])('reacts to attendance and composition but not pricing alone (%j)', async (edit, shouldPost) => {
    setup({ record: { ...RECORD, attendance: 1 } });
    await s.enqueue(3, 4, parse({ recordId: 42, edit }));
    expect(consumables.applyAttendance).toHaveBeenCalledTimes(shouldPost ? 1 : 0);
  });

  test('payment on an already arrived visit reconciles stock once on replay', async () => {
    setup({ record: { ...RECORD, attendance: 1 } });
    const request = parse({ recordId: 42, payments: [pay('account', 10, 500)] });
    await s.enqueue(3, 4, request);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ duplicate: true });
    expect(consumables.applyAttendance).toHaveBeenCalledTimes(1);
    expect(consumables.applyAttendance).toHaveBeenCalledWith(3, 4, 42, expect.any(Function));
  });

  test('rolls back the visit and notification event together and only registers a successful retry', async () => {
    const events = [];
    const transaction = withTransaction.getMockImplementation();
    withTransaction.mockImplementationOnce(async fn => {
      try {
        return await transaction(conn => fn({ query: notificationQuery(conn) }));
      } catch (error) {
        events.length = 0;
        state.inserted.length = 0;
        state.outbox = null;
        throw error;
      }
    });
    const notificationQuery = conn => async (sql, params) => {
      if (sql.includes('SELECT source_version')) return { rows: [{ source_version: 2 }] };
      if (sql.includes('INSERT INTO notification_local_events')) {
        events.push(params);
        return { rows: [] };
      }
      return conn.query(sql, params);
    };
    withTransaction.mockImplementation(fn => transaction(conn => fn({ query: notificationQuery(conn) })));
    consumables.applyAttendance.mockRejectedValueOnce(new StockError('Проверьте склад.', 409, 'storage_required'));
    const request = parse({ recordId: 42, edit: { attendance: 1 } });
    await expect(s.enqueue(3, 4, request)).rejects.toMatchObject({ status: 409, code: 'storage_required' });
    expect(state.inserted).toEqual([]);
    expect(events).toHaveLength(0);
    expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ recordId: 42 });
    expect(state.inserted).toHaveLength(1);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ duplicate: true });
    expect(events).toHaveLength(1);
    expect(events[0].slice(0, 3)).toEqual([3, 7, 2]);
  });
});

describe('returning arrival consumables', () => {
  test.each([
    ['reset arrival', { recordId: 42, edit: { attendance: 0 } }, 1, { attendance: 0 }],
    ['delete the mirrored visit', { recordId: 42, status: 'delete' }, 0, { deleted: true }],
  ])('%s returns stock inside the save and invalidates balances after commit', async (_label, body, attendance, patch) => {
    setup({ record: { ...RECORD, attendance } });
    const transaction = withTransaction.getMockImplementation();
    withTransaction.mockImplementationOnce(async fn => {
      const saved = await transaction(fn);
      expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
      expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
      return saved;
    });
    consumables.reverseAttendance.mockImplementationOnce(async (_salon, _user, _record, q) => {
      expect(JSON.parse(state.inserted[0][7]).patch).toEqual(patch);
      expect(await q('SELECT pg_try_advisory_xact_lock($1::int,$2::int) AS locked', [31841, 3]))
        .toEqual({ rows: [{ locked: true }] });
      return { documentIds: [9] };
    });
    const request = parse(body);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ recordId: 42 });
    expect(consumables.reverseAttendance).toHaveBeenCalledWith(3, 4, 42, expect.any(Function));
    expect(consumables.applyAttendance).not.toHaveBeenCalled();
    expect(stockStore.invalidateBalances).toHaveBeenCalledWith(3);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ duplicate: true });
    expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
    expect(stockStore.invalidateBalances).toHaveBeenCalledTimes(1);
  });

  test.each([
    [0, 0], [2, 0], [-1, 0], [1, -1], [1, 2],
  ])('editing attendance from %s to %s does not reverse consumables', async (before, after) => {
    setup({ record: { ...RECORD, attendance: before } });
    await s.enqueue(3, 4, parse({ recordId: 42, edit: { attendance: after } }));
    expect(consumables.reverseAttendance).not.toHaveBeenCalled();
  });

  test('a second arrival reset with a different session key saves without another return', async () => {
    setup({ record: { ...RECORD, attendance: 1 } });
    await s.enqueue(3, 4, parse({ recordId: 42, edit: { attendance: 0 } }));
    state.open = [{ id: 7, status: 'queued', yclients_record_id: 42, overlay: JSON.parse(state.inserted[0][7]), steps: [] }];
    state.outbox = null;
    await expect(s.enqueue(3, 4, parse({ sessionId: '22222222-3333-4444-8555-666666666666',
      recordId: 42, edit: { attendance: 0 } }))).resolves.toMatchObject({ recordId: 42 });
    expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
  });

  test('a mirrored create alias reverses by the positive record id', async () => {
    state.row = { id: 5, status: 'done', yclients_record_id: '42',
      overlay: { kind: 'create', attendance: 1, services: RECORD.services }, steps: [] };
    await s.enqueue(3, 4, parse({ recordId: -5, edit: { attendance: 0 } }));
    expect(consumables.reverseAttendance).toHaveBeenCalledWith(3, 4, 42, expect.any(Function));
  });

  test('an unchanged stock result leaves cached balances valid', async () => {
    consumables.reverseAttendance.mockResolvedValueOnce({ unchanged: true });
    await s.enqueue(3, 4, parse({ recordId: 42, status: 'delete' }));
    expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
    expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
  });

  test('a stock error rolls back the visit save before retry', async () => {
    setup({ record: { ...RECORD, attendance: 1 } });
    const transaction = withTransaction.getMockImplementation();
    withTransaction.mockImplementationOnce(async fn => {
      try {
        return await transaction(fn);
      } catch (error) {
        state.inserted.length = 0;
        state.outbox = null;
        throw error;
      }
    });
    consumables.reverseAttendance.mockRejectedValueOnce(new StockError('Проверьте склад.', 409, 'storage_required'));
    const request = parse({ recordId: 42, edit: { attendance: 0 } });
    await expect(s.enqueue(3, 4, request)).rejects.toMatchObject({ status: 409, code: 'storage_required' });
    expect(state.inserted).toHaveLength(0);
    expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ recordId: 42 });
    expect(state.inserted).toHaveLength(1);
  });

  test.each([
    { status: 'delete' }, { edit: { attendance: 0 } },
  ])('rejects a paid visit before touching stock (%j)', async body => {
    setup({ record: { ...RECORD, attendance: 1, paid_amount: 100 } });
    await expect(s.enqueue(3, 4, parse({ recordId: 42, ...body }))).rejects.toMatchObject({ status: 409 });
    expect(consumables.reverseAttendance).not.toHaveBeenCalled();
  });
});

describe('retry / dismiss', () => {
  const steps = [{ kind: 'create', opId: 'a', state: 'done' }, { kind: 'pay', opId: 'b', state: 'failed' }];
  test('retry of a definite failure requeues and resets the failed step', async () => {
    state.row = { id: 7, status: 'failed', error_code: 'rejected', steps };
    expect(await s.retry(3, 7)).toEqual({ outboxId: 7, status: 'queued' });
    const call = db.oneOrNone.mock.calls.find(c => /UPDATE journal_outbox/.test(c[0]));
    expect(call[0]).toMatch(/status='failed' AND error_code IS DISTINCT FROM 'uncertain'/);
    expect(call[0]).toMatch(/attempts=0/);
    const next = JSON.parse(call[1][2]);
    expect(next[0]).toEqual(steps[0]);
    expect(next[1]).toMatchObject({ kind: 'pay', state: 'pending' });
    expect(next[1].opId).not.toBe('b');
  });
  test('retry of a package blocked by another unresolved operation is allowed', async () => {
    state.row = { id: 7, status: 'failed', error_code: 'blocked_pending', steps };
    expect(await s.retry(3, 7)).toEqual({ outboxId: 7, status: 'queued' });
  });
  test('retry not allowed for uncertain or non-failed packages', async () => {
    state.row = { id: 7, status: 'failed', error_code: 'uncertain', steps };
    await expect(s.retry(3, 7)).rejects.toMatchObject({ status: 409, code: 'uncertain' });
    state.row = { id: 7, status: 'failed', error_code: null, steps: [{ kind: 'pay', state: 'uncertain' }] };
    await expect(s.retry(3, 7)).rejects.toMatchObject({ status: 409 });
    state.row = { id: 7, status: 'queued', error_code: null, steps };
    await expect(s.retry(3, 7)).rejects.toMatchObject({ status: 409 });
    state.row = null;
    await expect(s.retry(3, 7)).rejects.toMatchObject({ status: 404 });
    expect(db.oneOrNone.mock.calls.some(c => /UPDATE/.test(c[0]))).toBe(false);
  });
  test('dismiss only from failed; scoped by salon', async () => {
    state.row = { id: 7, status: 'failed', error_code: 'uncertain', steps };
    expect(await s.dismiss(3, 7)).toEqual({ outboxId: 7, status: 'cancelled' });
    const call = db.oneOrNone.mock.calls.find(c => /UPDATE journal_outbox/.test(c[0]));
    expect(call[0]).toMatch(/WHERE salon_id=\$1 AND id=\$2 AND status='failed'/);
    expect(call[1]).toEqual([3, 7]);
    for (const status of ['queued', 'running', 'done', 'cancelled']) {
      state.row = { id: 7, status, steps };
      await expect(s.dismiss(3, 7)).rejects.toMatchObject({ status: 409 });
    }
  });
  test('lost race on update → 409', async () => {
    state.row = { id: 7, status: 'failed', error_code: null, steps };
    state.updated = null;
    await expect(s.dismiss(3, 7)).rejects.toMatchObject({ status: 409 });
    await expect(s.retry(3, 7)).rejects.toMatchObject({ status: 409 });
  });
});

test('the YClients guard itself works', () => {
  expect(() => yc.getRecord()).toThrow('YClients called');
  yc.__calls.length = 0;
});

test.each([-1,0,1,2])('edit session queues status %s without external effects', async attendance => {
  setup({record:{...RECORD,attendance:1}});
  const result=await s.validate(3,parse({recordId:42,edit:{attendance}}));
  expect(result.steps).toEqual([expect.objectContaining({kind:'edit',params:{attendance}})]);
  expect(result.overlay.patch).toEqual({attendance});
});
test('edit session rejects financial mixing and malformed prices', () => {
  expect(()=>parse({recordId:42,edit:{attendance:1},payments:[pay('account',10,1)]})).toThrow('отдельно');
  expect(()=>parse({recordId:42,edit:{lines:[{serviceId:900,quantity:1,unitPrice:-5}]}})).toThrow('Проверьте');
});
test('edit services overlay preserves full pricing for immediate display', async () => {
  const result=await s.validate(3,parse({recordId:42,edit:{lines:[{serviceId:900,quantity:1,unitPrice:2000,discount:10}]}}));
  expect(result.overlay.patch.services[0]).toMatchObject({id:900,cost:1800,cost_per_unit:2000,amount:1,discount:10});
});
test('edits a local service by its signed identity without touching a matching external id', async () => {
  setup({ record: { ...RECORD, services: [
    { id: -900, catalogServiceId: 900, stockServiceId: -900, title: 'Локальная услуга', amount: 1, cost: 100 },
    ...RECORD.services,
  ] } });
  const result = await s.validate(3, parse({ recordId: 42, edit: { lines: [
    { serviceId: -900, quantity: 2, unitPrice: 100 },
    { serviceId: 900, quantity: 1, unitPrice: 3000 },
  ] } }));
  expect(result.overlay.patch.services).toMatchObject([
    { id: -900, catalogServiceId: 900, stockServiceId: -900, amount: 2, cost: 200 },
    { id: 900, amount: 1, cost: 3000 },
  ]);
});
describe('one card = one package: status, services, time, staff (10.11.2026)', () => {
  test('status edit + move go in ONE package: move first, then edit; overlay has both', async () => {
    const result = await s.validate(3, parse({ recordId: 42, edit: { attendance: 2 }, move: { date: '2030-04-01', time: '11:00', staffId: 5 } }));
    expect(result.steps.map(x => x.kind)).toEqual(['move', 'edit']);
    expect(result.overlay.patch).toMatchObject({ attendance: 2, datetime: '2030-04-01T11:00:00+03:00', staff_id: 5 });
  });
  test('new services are checked at the NEW time and staff', async () => {
    await s.validate(3, parse({ recordId: 42, edit: { lines: [{ serviceId: 900, quantity: 1, unitPrice: 3000, discount: 0 }, { serviceId: 901, quantity: 1, unitPrice: 100, discount: 0 }] }, move: { date: '2030-04-01', time: '11:00', staffId: 5 } })).catch(() => {});
    const calls = index.availability.mock.calls.filter(c => c[2]?.services?.length === 2);
    for (const c of calls) expect(c[2].datetime).toBe('2030-04-01T11:00:00+03:00');
  });
  test('edit still cannot be mixed with payments or confirm/cancel', () => {
    expect(() => parse({ recordId: 42, edit: { attendance: 1 }, status: 'confirm' })).toThrow();
    expect(() => parse({ recordId: 42, edit: { attendance: 1 }, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, payments: [pay('account', 10, 1)] })).toThrow();
  });
});

describe('edit: parity fields (12.11.2026)', () => {
  test('all new fields go into the edit step; the overlay shows them before sending', async () => {
    sources.forSalon.mockResolvedValueOnce({ kind: 'local', services: jest.fn(async () => []), labels: jest.fn(async () => [{ id: 3, title: 'VIP' }]) });
    const edit = { comment: 'Позвонить', customColor: '#F4A0A0', labelIds: [3], technicalBreak: 600, notifyClient: false, seanceLength: 75 };
    const out = await s.validate(3, parse({ recordId: 42, edit }));
    expect(out.steps).toEqual([expect.objectContaining({ kind: 'edit',
      params: { comment: 'Позвонить', customColor: '#f4a0a0', labelIds: [3], technicalBreak: 600, notifyClient: false, seanceLength: 75 } })]);
    expect(out.overlay.patch).toEqual({ comment: 'Позвонить', custom_color: 'f4a0a0', record_labels: [3], technical_break_duration: 600,
      seance_length: 4500, notify_client: false });
    expect(index.availability).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ durationOverride: 75, technicalBreak: 600, time: '10:00', staffId: 5 }), expect.anything(), expect.anything());
  });
  test('move together with a longer duration checks the new place with the new length', async () => {
    const out = await s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, edit: { seanceLength: 90 } }));
    expect(out.steps.map(x => x.kind)).toEqual(['move', 'edit']);
    expect(out.steps[0].params).toEqual({ date: '2030-04-01', time: '11:00', staffId: 5, seanceLength: 90 });
    expect(index.availability.mock.calls[0][1]).toMatchObject({ action: 'move', time: '11:00', durationOverride: 90 });
    expect(out.overlay.patch).toMatchObject({ datetime: '2030-04-01T11:00:00+03:00', seance_length: 5400 });
  });
  test('a move without a new length keeps the old move params', async () => {
    const out = await s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, edit: { comment: 'x' } }));
    expect(out.steps[0].params).toEqual({ date: '2030-04-01', time: '11:00', staffId: 5 });
  });
  test('a move with a new break carries it in the move step', async () => {
    const out = await s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '11:00', staffId: 5 }, edit: { technicalBreak: 600 } }));
    expect(out.steps[0].params).toEqual({ date: '2030-04-01', time: '11:00', staffId: 5, technicalBreak: 600 });
  });
  test('notifyClient alone is a valid edit and does not touch the visit', async () => {
    const out = await s.validate(3, parse({ recordId: 42, edit: { notifyClient: false } }));
    expect(out.overlay.patch).toEqual({ notify_client: false });
    expect(index.availability).not.toHaveBeenCalled();
  });
  test('client change of an arrived visit is refused locally', async () => {
    setup({ record: { ...RECORD, attendance: 1 } });
    await expect(s.validate(3, parse({ recordId: 42, edit: { client: { name: 'Анна', phone: '79200255591' } } }))).rejects.toMatchObject({ status: 409 });
  });
});

describe('duration-only shortening (15.11.2026)', () => {
  const ledgerPayment = { state: 'confirmed', action: 'payment', method: 'account', method_id: 10, amount: '3000', external_ids: [501] };
  const queuedPayment = { id: 6, status: 'queued', released_at: null, yclients_record_id: 42, overlay: { kind: 'patch', patch: {} },
    steps: [{ kind: 'pay', state: 'pending', opId: '00000000-0000-4000-8000-000000000006', params: { method: 'account', methodId: 10, amount: 3000 } }] };

  test.each([-1, 0, 1, 2])('status %s permits shrinking without an availability lookup', async attendance => {
    setup({ record: { ...RECORD, attendance, paid_full: true, paid_amount: 3000 } });
    const out = await s.validate(3, parse({ recordId: 42, edit: { seanceLength: 30 } }));
    expect(out.overlay.patch).toEqual({ seance_length: 1800 });
    expect(out.steps).toEqual([expect.objectContaining({ kind: 'edit', params: { seanceLength: 30 } })]);
    expect(index.availability).not.toHaveBeenCalled();
  });
  test('confirmed local ledger and a queued payment both permit only the shortening', async () => {
    setup({ ledger: [ledgerPayment] });
    await expect(s.validate(3, parse({ recordId: 42, edit: { seanceLength: 30 } })))
      .resolves.toMatchObject({ overlay: { patch: { seance_length: 1800 } } });
    await expect(s.validate(3, parse({ recordId: 42, edit: { seanceLength: 30, comment: 'x' } })))
      .rejects.toMatchObject({ status: 409 });

    setup({ open: [queuedPayment] });
    await expect(s.validate(3, parse({ recordId: 42, edit: { seanceLength: 30 } })))
      .resolves.toMatchObject({ overlay: { patch: { seance_length: 1800 } } });
    await expect(s.validate(3, parse({ recordId: 42, edit: { seanceLength: 90 } })))
      .rejects.toMatchObject({ status: 409 });
  });
  test('queued payment on an unsent negative-id record uses its stored create duration', async () => {
    const overlay = { kind: 'create', date: '2030-04-01', time: '10:00', staffId: 5, duration: 60,
      services: [{ id: 900, title: 'Чистка', amount: 1, cost: 3000 }], client: { name: 'Анна', phone: '79200001122' }, attendance: 1 };
    setup({ row: { id: 5, status: 'queued', released_at: null, yclients_record_id: null, overlay,
      steps: [{ kind: 'create', state: 'pending' }, queuedPayment.steps[0]] } });
    const out = await s.validate(3, parse({ recordId: -5, edit: { seanceLength: 30 } }));
    expect(out.overlay.patch).toEqual({ seance_length: 1800 });
    expect(index.availability).not.toHaveBeenCalled();
  });
});

describe('delete (12.11.2026)', () => {
  test('parse: delete alone; not with an edit, payments, move or create', () => {
    expect(parse({ recordId: 42, status: 'delete' })).toMatchObject({ status: 'delete' });
    // [edit, delete] would PUT the unsaved card edit and then fail on delete (review 13.11.2026)
    for (const edit of [{ notifyClient: false }, { comment: 'x' }]) {
      let err; try { parse({ recordId: 42, status: 'delete', edit }); } catch (e) { err = e; }
      expect(err).toMatchObject({ status: 409, message: expect.stringContaining('Сначала сохраните или отмените изменения карточки') });
    }
    expect(() => parse({ recordId: 42, status: 'delete', payments: [pay('account', 10, 100)] })).toThrow('Удалённую запись нельзя оплатить');
    expect(() => parse({ recordId: 42, status: 'delete', move: { date: '2030-04-01', time: '11:00', staffId: 5 } })).toThrow('Нельзя одновременно перенести и удалить');
    expect(() => parse({ recordId: 42, status: 'confirm', edit: { comment: 'x' } })).toThrow('отдельно');
    expect(() => parse({ create: CREATE, status: 'delete' })).toThrow('сохранённой');
  });
  test('validate: delete is the last step and hides the record in the overlay', async () => {
    const out = await s.validate(3, parse({ recordId: 42, status: 'delete' }));
    expect(out.steps.map(x => x.kind)).toEqual(['delete']);
    expect(out.overlay.patch).toEqual({ deleted: true });
  });
  test('validate: arrived or paid visit cannot be deleted; a cancelled one can', async () => {
    setup({ record: { ...RECORD, attendance: 1 } });
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ status: 409 });
    setup({ record: { ...RECORD, attendance: -1 } });
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).resolves.toMatchObject({ overlay: { patch: { deleted: true } } });
    setup({ record: { ...RECORD, deleted: true } });
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ status: 409 });
  });
});

describe('delete review fixes (12.11.2026)', () => {
  const queuedPay = { id: 6, status: 'queued', yclients_record_id: 42, overlay: { kind: 'patch', patch: {} },
    steps: [{ kind: 'pay', state: 'pending', params: { method: 'loyalty_card', methodId: 88, amount: 100 } }] };
  test('a QUEUED payment blocks delete/confirm/move like a confirmed one', async () => {
    state.open = [queuedPay];
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ status: 409, message: 'Сначала удалите оплаты визита.' });
    await expect(s.validate(3, parse({ recordId: 42, status: 'confirm' }))).rejects.toMatchObject({ status: 409 });
    await expect(s.validate(3, parse({ recordId: 42, move: { date: '2030-04-01', time: '11:00', staffId: 5 } }))).rejects.toMatchObject({ status: 409 });
  });
  test('delete texts: paid → «Сначала удалите оплаты визита», arrived → «сначала смените статус»', async () => {
    setup({ record: { ...RECORD, paid_amount: 100 } });
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ message: 'Сначала удалите оплаты визита.' });
    setup({ record: { ...RECORD, attendance: 1 } });
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ message: 'Пришедший визит нельзя удалить: сначала смените статус визита.' });
  });
  const createRow = (over = {}) => ({ id: 5, status: 'queued', released_at: null, yclients_record_id: null,
    overlay: { kind: 'create', date: '2030-04-01', time: '10:00', staffId: 5, duration: 60, services: [{ id: 900, title: 'Чистка', amount: 1, cost: 3000 }], client: { name: 'Анна', phone: '79200001122' }, attendance: 0 },
    steps: [{ kind: 'create', state: 'pending' }], ...over });
  test('unsent new record: delete cancels its create and children locally, no YClients step', async () => {
    state.row = createRow();
    state.localCancel = { id: 9, status: 'cancelled' };
    consumables.reverseAttendance.mockImplementationOnce(async () => {
      expect(state.localCalls).toHaveLength(1);
      expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
      return { documentIds: [9] };
    });
    const request = parse({ recordId: -5, status: 'delete' });
    const r = await s.enqueue(3, 4, request);
    expect(r).toEqual({ outboxId: 9, recordId: -5, status: 'cancelled' });
    expect(state.inserted).toHaveLength(0);
    const { sql, args } = state.localCalls[0];
    expect(sql).toMatch(/status='queued' AND released_at IS NULL AND yclients_record_id IS NULL/);
    expect(sql).toMatch(/create_outbox_id/);
    expect(args.slice(0, 3)).toEqual([3, 5, SID]);
    expect(JSON.parse(args[5])).toEqual([]);
    expect(index.availability).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([q]) => /UPDATE finance_operations/.test(q))).toBe(true);
    expect(consumables.reverseAttendance).toHaveBeenCalledWith(3, 4, -5, expect.any(Function));
    expect(stockStore.invalidateBalances).toHaveBeenCalledWith(3);
    state.row.status = 'cancelled';
    await expect(s.enqueue(3, 4, parse({ sessionId: '22222222-3333-4444-8555-666666666666',
      recordId: -5, status: 'delete' }))).rejects.toMatchObject({ status: 404 });
    expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
  });
  test('unsent deletion defers finances and cache invalidation when the stock return fails', async () => {
    state.row = createRow();
    state.localCancel = { id: 9, status: 'cancelled' };
    consumables.reverseAttendance.mockRejectedValueOnce(new StockError('Проверьте склад.', 409, 'storage_required'));
    const request = parse({ recordId: -5, status: 'delete' });
    await expect(s.enqueue(3, 4, request)).rejects.toMatchObject({ status: 409, code: 'storage_required' });
    expect(state.localCalls).toHaveLength(1);
    expect(stockStore.invalidateBalances).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([q]) => /UPDATE finance_operations/.test(q))).toBe(false);
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ recordId: -5, status: 'cancelled' });
  });
  test('unsent new record with a queued payment is still cancelled locally (nothing reached YClients)', async () => {
    state.row = createRow({ steps: [{ kind: 'create', state: 'pending' }, { kind: 'pay', state: 'pending', params: { method: 'loyalty_card', methodId: 88, amount: 100 } }] });
    state.localCancel = { id: 9, status: 'cancelled' };
    expect(await s.enqueue(3, 4, parse({ recordId: -5, status: 'delete' }))).toMatchObject({ status: 'cancelled' });
  });
  test('released or running create → regular delete package (the create may reach YClients)', async () => {
    state.row = createRow({ released_at: new Date().toISOString() });
    const r = await s.enqueue(3, 4, parse({ recordId: -5, status: 'delete' }));
    expect(r).toEqual({ outboxId: 7, recordId: -5, status: 'queued' });
    expect(state.localCalls).toBeUndefined();
    expect(JSON.parse(state.inserted[0][6]).map(x => x.kind)).toEqual(['delete']);
  });
  test('local cancel lost the race (dispatch released it) → regular delete package', async () => {
    state.row = createRow();
    state.localCancel = null;
    const r = await s.enqueue(3, 4, parse({ recordId: -5, status: 'delete' }));
    expect(state.localCalls).toHaveLength(1);
    expect(r.status).toBe('queued');
    expect(JSON.parse(state.inserted[0][6]).map(x => x.kind)).toEqual(['delete']);
    expect(consumables.reverseAttendance).toHaveBeenCalledTimes(1);
    expect(consumables.reverseAttendance).toHaveBeenCalledWith(3, 4, -5, expect.any(Function));
  });
  test('replay of a local cancel answers the same', async () => {
    state.outbox = { id: 9, user_id: 4, request_hash: require('./services/journal/model').fingerprint(parse({ recordId: -5, status: 'delete' })), status: 'cancelled' };
    expect(await s.enqueue(3, 4, parse({ recordId: -5, status: 'delete' }))).toEqual({ outboxId: 9, recordId: -5, status: 'cancelled', duplicate: true });
    expect(consumables.reverseAttendance).not.toHaveBeenCalled();
  });
  test('a concurrent local cancel replay is resolved after acquiring the salon lock', async () => {
    state.row = createRow();
    const request = parse({ recordId: -5, status: 'delete' });
    const transaction = withTransaction.getMockImplementation();
    withTransaction.mockImplementationOnce(fn => {
      state.row.status = 'cancelled';
      state.outbox = { id: 9, user_id: 4, request_hash: require('./services/journal/model').fingerprint(request), status: 'cancelled' };
      return transaction(fn);
    });
    await expect(s.enqueue(3, 4, request)).resolves.toMatchObject({ status: 'cancelled', duplicate: true });
    expect(state.localCalls).toBeUndefined();
    expect(consumables.reverseAttendance).not.toHaveBeenCalled();
  });
});

describe('unsent payment deleted in the journal (dropPayments, 13.11.2026)', () => {
  const OP = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', OP2 = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff';
  const payStep = (opId, params) => ({ kind: 'pay', opId, state: 'pending', params });
  const pkg = (over = {}) => ({ id: 6, status: 'queued', released_at: null, yclients_record_id: 42, overlay: { kind: 'patch', patch: {} },
    steps: [payStep(OP, { method: 'loyalty_card', methodId: 88, amount: 100 })], ...over });
  let tx;
  beforeEach(() => {
    tx = { calls: [], row: pkg() };
    withTransaction.mockImplementation(async fn => fn({ query: async (sql, args) => {
      if (sql.includes('pg_try_advisory')) return {rows:[{locked:true}]};
      tx.calls.push({ sql, args });
      if (/FOR UPDATE/.test(sql)) return { rows: tx.row ? [tx.row] : [] };
      if (/INSERT INTO journal_outbox/.test(sql)) return { rows: [{ id: 11, status: args[8] }] };
      return { rows: [] };
    } }));
  });
  test('parse: uuid opId, record only, not with a card edit, no duplicates', () => {
    expect(parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }] }).dropPayments).toEqual([{ outboxId: 6, opId: OP }]);
    expect(() => parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: 'x' }] })).toThrow('удаление оплаты');
    expect(() => parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }, { outboxId: 6, opId: OP }] })).toThrow('дважды');
    expect(() => parse({ recordId: 42, edit: { comment: 'a' }, dropPayments: [{ outboxId: 6, opId: OP }] })).toThrow('отдельно от оплат');
  });
  test('validate: a dropped queued payment no longer blocks deleting the record', async () => {
    state.open = [pkg()];
    await expect(s.validate(3, parse({ recordId: 42, status: 'delete' }))).rejects.toMatchObject({ message: 'Сначала удалите оплаты визита.' });
    const r = await s.validate(3, parse({ recordId: 42, status: 'delete', dropPayments: [{ outboxId: 6, opId: OP }] }));
    expect(r.steps.map(x => x.kind)).toEqual(['delete']);
    expect(r.drops).toEqual([{ outboxId: 6, opId: OP }]);
  });
  test('validate: a released (being sent) or foreign payment cannot be dropped', async () => {
    state.open = [pkg({ released_at: new Date().toISOString() })];
    await expect(s.validate(3, parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }] }))).rejects.toMatchObject({ status: 409, code: 'drop_conflict' });
    state.open = [pkg()];
    await expect(s.validate(3, parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP2 }] }))).rejects.toMatchObject({ code: 'drop_conflict' });
  });
  test('enqueue drop-only: package loses the step (cancelled when empty), closed marker row, finance row cancelled', async () => {
    state.open = [pkg()];
    const r = await s.enqueue(3, 4, parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }] }));
    expect(r).toEqual({ outboxId: 11, recordId: 42, status: 'saved' });
    const upd = tx.calls.find(c => /UPDATE journal_outbox SET steps/.test(c.sql));
    expect(upd.args.slice(0, 2)).toEqual([3, 6]);
    expect(JSON.parse(upd.args[2])).toEqual([]);
    expect(upd.args[3]).toBe(true);
    const ins = tx.calls.find(c => /INSERT INTO journal_outbox/.test(c.sql));
    expect(ins.args[8]).toBe('cancelled');
    expect(JSON.parse(ins.args[6])).toEqual([{ kind: 'drop_payment', state: 'done' }]);
    expect(db.query.mock.calls.some(([q, a]) => /UPDATE finance_operations/.test(q) && a?.[1] === OP)).toBe(true);
    expect(state.inserted).toHaveLength(0);
  });
  test('enqueue: package released between validate and save → 409, nothing written', async () => {
    state.open = [pkg()];
    tx.row = pkg({ released_at: new Date().toISOString() });
    await expect(s.enqueue(3, 4, parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }] }))).rejects.toMatchObject({ code: 'drop_conflict' });
    expect(tx.calls.some(c => /^\s*(UPDATE|INSERT)/.test(c.sql))).toBe(false);
  });
  test('drop + new payment in one form: due reopened by the dropped amount, one queued package', async () => {
    state.open = [pkg({ steps: [payStep(OP, { method: 'account', methodId: 10, amount: 3000 })] })];
    state.record = { ...RECORD, attendance: 1 };
    const r = await s.enqueue(3, 4, parse({ recordId: 42, dropPayments: [{ outboxId: 6, opId: OP }], payments: [pay('account', 10, 3000)] }));
    expect(r.status).toBe('queued');
    const ins = tx.calls.find(c => /INSERT INTO journal_outbox/.test(c.sql));
    expect(ins.args[8]).toBe('queued');
    expect(JSON.parse(ins.args[6]).map(x => x.kind)).toEqual(['pay']);
  });
  test('withoutDrops: a dropped arrival payment keeps the arrival as an edit step before the payments', () => {
    const steps = [{ kind: 'create', opId: 'c', state: 'pending' }, payStep(OP2, { method: 'loyalty_card', methodId: 88, amount: 50 }),
      payStep(OP, { method: 'account', methodId: 10, amount: 100, confirmArrival: true })];
    const { next, dropped } = s.withoutDrops(steps, new Set([OP]));
    expect(dropped).toBe(1);
    expect(next.map(x => x.kind)).toEqual(['create', 'edit', 'pay']);
    expect(next[1]).toMatchObject({ params: { attendance: 1 }, state: 'pending' });
    expect(s.withoutDrops(steps, new Set([OP2])).next.map(x => x.kind)).toEqual(['create', 'pay']);
  });
});

describe('appointment line restrictions at save', () => {
  const restricted = { editComposition: false, editPrice: false, editDiscount: false };
  test.each([
    [{ unitPrice: 2999 }, 'стоимость'],
    [{ quantity: 2 }, 'состав'],
    [{ mode: 'total', total: 2999 }, 'скидку'],
  ])('denies protected changes on preview and enqueue', async (changes, reason) => {
    const session = parse({ recordId: 42, edit: { lines: [{ serviceId: 900, unitPrice: 3000, quantity: 1, ...changes }] } });
    await expect(s.validate(3, session, restricted)).rejects.toThrow(reason);
    await expect(s.enqueue(3, 5, session, restricted)).rejects.toThrow(reason);
    expect(state.inserted).toHaveLength(0);
  });
  test('queues allowed price edit with restrictions for the eventual live recheck', async () => {
    const permissions = { ...restricted, editPrice: true };
    const session = parse({ recordId: 42, edit: { lines: [{ serviceId: 900, unitPrice: 2999, quantity: 1 }] } });
    await s.enqueue(3, 5, session, permissions);
    expect(JSON.parse(state.inserted[0][6])).toEqual([expect.objectContaining({ kind: 'edit', appointmentAccess: permissions })]);
  });
});

test('another employee cannot replay an accepted line edit by using the same session key and payload', async () => {
  const edit = parse({ recordId: 42, edit: { lines: [{ serviceId: 900, unitPrice: 2999, quantity: 1 }] } });
  const granted = { editComposition: false, editPrice: true, editDiscount: false };
  await s.enqueue(3, 4, edit, granted);
  await expect(s.enqueue(3, 5, edit, granted)).rejects.toMatchObject({ status: 409, code: 'session_used' });
  expect(state.inserted).toHaveLength(1);
});

test('existing phone under a manually entered name cannot validate or queue a create',async () => {
  const draft = parse({create:CREATE});
  const baseQuery = db.any.getMockImplementation();
  db.any.mockImplementation((sql,...args) => sql.includes('local_profile') ? [{id:8,name:'Существующий клиент',phone:draft.create.clientPhone}] : baseQuery(sql,...args));
  await expect(s.validate(3,draft)).rejects.toMatchObject({code:'select_existing_client'});
  await expect(s.enqueue(3,4,draft)).rejects.toMatchObject({code:'select_existing_client'});
  expect(state.inserted).toHaveLength(0);
  expect(index.availability).not.toHaveBeenCalled();
});

test('new visit preserves extra fields through local overlay and validates the salon labels', async () => {
  const local = { kind: 'local', labels: async () => [{ id: 8 }] };
  sources.forSalon.mockResolvedValueOnce(local).mockResolvedValueOnce(local);
  const create = { ...CREATE, customColor: '#123abc', labelIds: [8], resourceInstanceIds: [35] };
  const result = await s.validate(3, parse({ create }));
  expect(index.availability).toHaveBeenCalledWith(state.salon, expect.objectContaining({ resourceInstanceIds: [35] }), null, local, undefined);
  const [record] = require('./services/journal/overlay').applyOverlay([], [{ id: 4, status: 'queued', overlay: result.overlay }]);
  expect(require('./services/journal/model').normalizeRecord(record)).toMatchObject({
    customColor: '#123abc', labels: [{ id: 8 }], resourceInstanceIds: [35],
  });
  expect(result.audit.events[0].changes.map(c => c.field)).toEqual(expect.arrayContaining(['color', 'labels', 'resources']));
  await expect(s.validate(3, parse({ create: { ...create, labelIds: [99] } }))).rejects.toMatchObject({ status: 409 });
  expect(() => parse({ create: { ...create, resourceInstanceIds: [false] } })).toThrow();
});

test('extended create requires confirmation, saves one local visit and replays the confirmed request', async () => {
  index.availability.mockResolvedValue({ duration: 120, slots: [], overlap: true });
  const create = { ...CREATE, duration_minutes: 120, technicalBreak: 300 };
  await expect(s.enqueue(3, 4, parse({ create }))).rejects.toMatchObject({ status: 409, code: 'RECORD_OVERLAP' });
  expect(state.inserted).toHaveLength(0);
  const confirmed = parse({ create: { ...create, confirm_overlap: true } });
  await s.enqueue(3, 4, confirmed);
  await expect(s.enqueue(3, 4, confirmed)).resolves.toMatchObject({ duplicate: true });
  expect(state.inserted).toHaveLength(1);
  const overlay = JSON.parse(state.inserted[0][7]);
  const [rec] = require('./services/journal/overlay').applyOverlay([], [{ id: 7, status: 'queued', overlay }]);
  expect(rec).toMatchObject({ seance_length: 7200, technical_break_duration: 300 });
});
test('confirmation cannot turn a hard conflict into a visit', async () => {
  index.availability.mockResolvedValue({ duration: 120, slots: [] });
  const create = { ...CREATE, duration_minutes: 120, confirm_overlap: true };
  await expect(s.enqueue(3, 4, parse({ create }))).rejects.toMatchObject({ code: 'slot_taken' });
  expect(state.inserted).toHaveLength(0);
});
test.each([{ duration_minutes: -5 }, { duration_minutes: 721 }, { duration_minutes: 29 },
  { duration_minutes: '60' }, { technicalBreak: -60 }, { confirm_overlap: 'true' }])('rejects invalid create timing %j', fields => {
  expect(() => parse({ create: { ...CREATE, ...fields } })).toThrow(expect.objectContaining({ status: 400 }));
});

describe('расчёт абонементом',()=>{
  const pass = {id:12,number:'TEST',client_id:55,mapping:[{id:7,external:900}],
    state:require('./services/abonements/rules').issue({title:'Курс',price:3000,mode:'shared',limit:1,
      services:[{id:7,title:'А'}],duration:null,unit:'day',activation:'sale'},'2025-01-01')};
  test('preview discounts the line and validates remaining cash without debiting',async()=>{
    db.any.mockImplementation(async sql=>sql.includes('abonement_passes')?[pass]:[]);
    const opts=await require('./services/journal/payments-local').localPaymentOptions(3,42,true);
    const draft=parse({recordId:42,abonements:opts.abonements});
    const rights={editDiscount:false,redeemAbonement:true};
    const result=await s.validate(3,draft,rights);
    expect(result.options.summary).toMatchObject({gross:3000,discount:3000,due:0});
    expect(result.overlay.patch.services[0]).toMatchObject({cost:0,discount:100,abonementTitle:'Курс'});
    expect(pass.state.remaining.shared).toBe(1);
    expect(withTransaction).not.toHaveBeenCalled();
    await expect(s.validate(3,{...draft,payments:[pay('account',10,1)]},rights)).rejects.toMatchObject({status:409});
    await expect(s.validate(3,draft,{editDiscount:true,undoAbonement:true})).rejects.toMatchObject({status:403});
    expect(()=>parse({recordId:42,abonements:opts.abonements,status:'cancel'})).toThrow();
  });
});

test('record comment permissions apply to creation, mixed edits and appends before saving', async () => {
  const denied = { commentUser: 4, addRecordComment: false };
  await expect(s.validate(3, parse({ create: { ...CREATE, comment: 'A' } }), denied)).rejects.toMatchObject({ status: 403 });
  const session = edit => parse({ recordId: 42, edit });
  await expect(s.validate(3, session({ attendance: 2, comment: 'B' }), denied)).rejects.toMatchObject({ status: 403 });
  setup({ record: { ...RECORD, comment: 'A' } });
  const rights = { commentUser: 4, addRecordComment: true, deleteOwnRecordComment: true };
  for (const edit of [{ comment: '' }, { comment: 'B' }, { removeComment: '1' }]) {
    await expect(s.validate(3, session(edit), rights)).rejects.toMatchObject({ status: 403 });
  }
  expect(() => session({ appendComment: 'B', removeComment: '1' })).toThrow();
  const out = await s.validate(3, session({ appendComment: 'B' }), rights);
  expect(out.overlay.patch.comment).toBe('A\nB');
  expect(out.steps[0].params).toEqual({ comment: 'A\nB' });
  expect(out.overlay.commentParts[1]).toMatchObject({ length: 1, user: 4 });
});
