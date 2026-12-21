'use strict';
jest.mock('./db', () => ({ db: {}, withTransaction: jest.fn() }));
jest.mock('./config', () => ({ BONUS_LEDGER_PRIMARY: false }));
jest.mock('./logger', () => ({ createLogger: () => ({ error() {}, warn() {}, info() {} }) }));
jest.mock('./services/bonus-ledger', () => ({ recompute: jest.fn(), isPrimary: () => false }));
const { Pool } = require('pg');
const { withTransaction } = require('./db');
const bonus = require('./services/bonus-ledger');
const external = require('./services/finance-external');
const finance = require('./services/finance-ops');
const { FINANCE_EXTERNAL_DDL } = require('./migrations');
const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
const base = (overrides = {}) => ({ id: 900, date: '2026-11-20T10:00:00+03:00', amount: 100,
  account: { id: 5, title: 'Synthetic cash', is_cash: true }, expense: { id: 6, title: 'Оказание услуг' },
  client: { id: 7, name: 'Synthetic private name', phone: 'PRIVATE_SYNTHETIC' }, record_id: 8,
  sold_item_type: 'service', sold_item_id: 9, ...overrides });
const opts = (day = 21) => ({ observedAt: `2026-11-${day}T10:00:00Z`, source: 'reconcile' });

isolated('external finance atomic mirror on isolated PostgreSQL', () => {
  const schema = `finance_external_${process.pid}_${Date.now()}`;
  let pool;
  beforeAll(async () => {
    if (!socket.startsWith('/tmp/')) throw new Error('isolated /tmp Unix socket required');
    pool = new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres', max: 4,
      connectionTimeoutMillis: 5000, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`
      CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE clients(id int PRIMARY KEY,salon_id int,yclients_client_id bigint);
      CREATE TABLE goods_transactions(id bigint PRIMARY KEY,salon_id int,yclients_txn_id bigint,master_id bigint,good_title text,deleted_at timestamptz);
      CREATE TABLE revenue_operations(id serial PRIMARY KEY,salon_id int,yclients_operation_id bigint,category text,amount numeric(12,2),
        operation_date date,operation_at timestamptz,client_id int,yclients_client_id bigint,yclients_record_id bigint,expense_id int,
        expense_title text,sold_item_type text,account_title text,is_cash boolean,raw_payload jsonb,source text,sold_by_yc_staff_id bigint,
        created_at timestamptz DEFAULT NOW(),UNIQUE(salon_id,yclients_operation_id));
      CREATE TABLE finance_operations(id bigserial PRIMARY KEY,salon_id int,occurred_at timestamptz,op_date date,
        kind text,method text,amount numeric(12,2),status text,origin text,account_id bigint,account_title text,client_id int,
        yclients_client_id bigint,yclients_record_id bigint,outbox_id bigint,step_op_id uuid,journal_operation_id uuid,
        revenue_operation_id int,loyalty_txn_id int,yclients_operation_id bigint,user_id int,title text,comment text,
        created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
      CREATE UNIQUE INDEX revenue_link_uq ON finance_operations(salon_id,revenue_operation_id) WHERE revenue_operation_id IS NOT NULL;
    `);
    await pool.query(FINANCE_EXTERNAL_DDL);
    await pool.query(FINANCE_EXTERNAL_DDL); // migration is repeatable
    withTransaction.mockImplementation(async fn => {
      const client = await pool.connect();
      try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
      catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    });
  });
  beforeEach(async () => {
    bonus.recompute.mockClear();
    await pool.query(`TRUNCATE finance_operations,finance_external_operations,revenue_operations,goods_transactions,clients,salons RESTART IDENTITY CASCADE`);
    await pool.query(`INSERT INTO salons VALUES(1),(2); INSERT INTO clients VALUES(11,1,7),(22,2,7)`);
  });
  afterEach(() => { expect(bonus.recompute).not.toHaveBeenCalled(); });
  afterAll(async () => { if (pool) { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); } });
  const rows = async table => (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const journal = async (status = 'confirmed') => (await pool.query(`INSERT INTO finance_operations
    (salon_id,occurred_at,op_date,kind,method,amount,status,origin,account_id,client_id,yclients_record_id)
    VALUES(1,'2026-11-20T07:00:00Z','2026-11-20','visit_payment','cash',100,$1,'journal',5,11,8) RETURNING id`, [status])).rows[0].id;

  test('imports positive revenue and negative expense atomically; drops client PII from canonical payload', async () => {
    expect((await external.ingestTransaction({ id: 1 }, base(), opts())).action).toBe('inserted');
    expect((await external.ingestTransaction({ id: 1 }, base({ id: 901, amount: -25, expense: { title: 'Закупка материалов' } }), opts())).action).toBe('inserted');
    const f = await rows('finance_operations');
    expect(f.map(r => [r.kind, Number(r.amount)])).toEqual([['visit_payment',100],['other_expense',-25]]);
    expect(f.every(r => r.client_id === 11)).toBe(true);
    expect(await rows('revenue_operations')).toHaveLength(1);
    expect(JSON.stringify(await rows('finance_external_operations'))).not.toContain('PRIVATE_SYNTHETIC');
  });
  test('newer webhook wins against older in-flight snapshot and old source version', async () => {
    await external.ingestTransaction({ id: 1 }, base({ amount: 150, last_change_date: '2026-11-22T09:00:00Z' }), opts(22));
    expect((await external.ingestTransaction({ id: 1 }, base(), opts(21))).action).toBe('stale');
    expect((await external.ingestTransaction({ id: 1 }, base({ last_change_date: '2026-11-21T09:00:00Z' }), opts(23))).action).toBe('stale');
    expect(Number((await rows('finance_operations'))[0].amount)).toBe(150);
  });
  test('parallel repeated external IDs create exactly one operation and one revenue row', async () => {
    const result = await Promise.all([21,22,23,24].map(day => external.ingestTransaction({ id: 1 }, base(), opts(day))));
    expect(result.filter(r => r.action === 'inserted')).toHaveLength(1);
    for (const table of ['finance_operations','finance_external_operations','revenue_operations']) expect(await rows(table)).toHaveLength(1);
  });
  test('a unique confirmed journal payment is claimed once; another external ID creates its own payment', async () => {
    const id = await journal();
    const results = await Promise.all([900,901].map(yc => external.ingestTransaction({ id: 1 }, base({ id: yc }), opts())));
    expect(results.filter(r => r.action === 'updated')).toHaveLength(1);
    expect(results.filter(r => r.action === 'inserted')).toHaveLength(1);
    const f = await rows('finance_operations');
    expect(f).toHaveLength(2);
    expect(f.filter(r => r.origin === 'journal').map(r => r.id)).toEqual([id]);
    expect(f.reduce((sum,r) => sum + Number(r.amount),0)).toBe(200);
    expect(await rows('finance_external_operations')).toHaveLength(2);
    expect(await rows('revenue_operations')).toHaveLength(2);
  });
  test('two identical journal payments remain ambiguous and roll back both external attempts', async () => {
    await journal(); await journal();
    const results = await Promise.all([900,901].map(yc => external.ingestTransaction({ id: 1 }, base({ id: yc }), opts())));
    expect(results.every(r => r.action === 'ambiguous')).toBe(true);
    expect(await rows('finance_operations')).toHaveLength(2);
    expect(await rows('finance_external_operations')).toHaveLength(0);
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('queued journal payment is not promoted by an imported snapshot', async () => {
    await journal('queued');
    expect((await external.ingestTransaction({ id: 1 }, base(), opts())).action).toBe('ambiguous');
    expect((await rows('finance_operations'))[0].status).toBe('queued');
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('only latest cancelled exact-ID historical row is restored, older rows remain cancelled', async () => {
    const first = await journal('cancelled'), second = await journal('cancelled');
    await pool.query("UPDATE finance_operations SET origin='yclients',yclients_operation_id=900");
    const r = await external.ingestTransaction({ id: 1 }, base(), opts());
    expect(String(r.operationId)).toBe(second);
    const f = await rows('finance_operations');
    expect(f.find(x => x.id === first).status).toBe('cancelled');
    expect(f.find(x => x.id === second).status).toBe('confirmed');
  });
  test('confirmed exact-ID sibling wins over more recent cancelled sibling', async () => {
    const first = await journal(), second = await journal('cancelled');
    await pool.query("UPDATE finance_operations SET origin='yclients',yclients_operation_id=900");
    expect(String((await external.ingestTransaction({ id: 1 }, base(), opts())).operationId)).toBe(first);
    expect((await rows('finance_operations')).find(r => r.id === second).status).toBe('cancelled');
  });
  test('cancel keeps financial history and tombstone blocks an older snapshot', async () => {
    await external.ingestTransaction({ id: 1 }, base(), opts());
    await external.cancel({ id: 1 }, 900, opts(23));
    expect(await rows('revenue_operations')).toHaveLength(0);
    const f = await rows('finance_operations');
    expect(f).toHaveLength(1); expect(f[0].status).toBe('cancelled');
    expect((await external.ingestTransaction({ id: 1 }, base(), opts(22))).action).toBe('stale');
    expect((await rows('finance_operations'))[0].status).toBe('cancelled');
  });
  test('positive-to-negative correction updates stable financial identity and removes legacy revenue', async () => {
    await external.ingestTransaction({ id: 1 }, base(), opts());
    const before = (await rows('finance_operations'))[0];
    await external.ingestTransaction({ id: 1 }, base({ amount: -30, comment: 'Corrected' }), opts(22));
    const after = (await rows('finance_operations'))[0];
    expect(after.id).toBe(before.id); expect(Number(after.amount)).toBe(-30); expect(after.kind).toBe('other_expense');
    expect(after.comment).toBe('Corrected'); expect(after.revenue_operation_id).toBeNull();
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('zero cash operations remain in the financial journal with article classification and no revenue', async () => {
    await external.ingestTransaction({ id: 1 },base({ amount: 0 }),opts());
    await external.ingestTransaction({ id: 1 },base({ id: 901, amount: 0, expense: { title: 'Налоги и сборы' } }),opts());
    expect((await rows('finance_operations')).map(r => [r.kind,Number(r.amount)])).toEqual([['visit_payment',0],['other_expense',0]]);
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('same external IDs in different salons remain independent and client belongs to its salon', async () => {
    await external.ingestTransaction({ id: 1 }, base(), opts());
    await external.ingestTransaction({ id: 2 }, base({ amount: 250 }), opts());
    expect((await rows('finance_operations')).map(r => [r.salon_id,r.client_id,Number(r.amount)])).toEqual([[1,11,100],[2,22,250]]);
    await expect(pool.query('UPDATE finance_operations SET external_operation_id=(SELECT id FROM finance_external_operations WHERE salon_id=2) WHERE salon_id=1')).rejects.toMatchObject({ code: '23503' });
  });
  test('bonus identity conflict is reported without any bonus mutation or partial mirror writes', async () => {
    await journal();
    await pool.query("UPDATE finance_operations SET method='bonus',kind='bonus_redemption',yclients_operation_id=900");
    expect((await external.ingestTransaction({ id: 1 }, base(), opts())).reason).toBe('bonus_identity_conflict');
    expect(await rows('finance_external_operations')).toHaveLength(0);
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('epoch fallback date does not drift on repeated observations', async () => {
    await external.ingestTransaction({ id: 1 }, base({ date: '1970-01-01T00:00:00Z' }), opts(21));
    await external.ingestTransaction({ id: 1 }, base({ date: '1970-01-01T00:00:00Z' }), opts(22));
    await external.ingestTransaction({ id: 1 }, base({ date: '1970-01-01T00:00:00Z' }), opts(23));
    expect((await rows('finance_operations'))[0].occurred_at.toISOString()).toBe('2026-11-21T10:00:00.000Z');
  });
  test('legacy revenue upsert cannot overwrite a canonical financial row', async () => {
    await external.ingestTransaction({ id: 1 }, base(), opts());
    const rev = (await rows('revenue_operations'))[0];
    const r = await finance.recordRevenueOp({ ...rev, amount: 10 }, { q: pool.query.bind(pool) });
    expect(r.action).toBe('unchanged');
    expect(Number((await rows('finance_operations'))[0].amount)).toBe(100);
  });
  test('absence reconciliation rechecks freshness and ownership under the ingest lock', async () => {
    await external.ingestTransaction({ id: 1 }, base(), opts(21));
    const guarded = { ...opts(22), requireObservedBefore: opts(22).observedAt };
    expect(await external.cancel({ id: 1 },900,guarded)).toMatchObject({ action: 'stale', reason: 'changed_after_snapshot' });
    await pool.query("UPDATE finance_operations SET updated_at='2026-11-20T00:00:00Z',origin='journal'");
    expect(await external.cancel({ id: 1 },900,guarded)).toMatchObject({ action: 'stale', reason: 'changed_after_snapshot' });
    await pool.query("UPDATE finance_operations SET origin='yclients'");
    expect((await external.cancel({ id: 1 },900,guarded)).action).toBe('cancelled');
    expect((await rows('finance_operations'))[0].status).toBe('cancelled');
  });
  test('money-to-nonmoney transition is reported without mutating either monetary or bonus state', async () => {
    await external.ingestTransaction({ id: 1 },base(),opts(22));
    const before = await rows('finance_operations');
    expect((await external.ingestTransaction({ id: 1 },base({ account: null }),opts(23)))).toMatchObject({
      action: 'ambiguous', reason: 'money_became_non_money' });
    expect((await external.ingestTransaction({ id: 1 },base({ account: { id: 5,type_slug: 'bonus' } }),opts(21))).action).toBe('stale');
    expect(await rows('finance_operations')).toEqual(before);
    expect(await rows('revenue_operations')).toHaveLength(1);
    expect((await rows('finance_external_operations'))[0].observed_at.toISOString()).toBe(opts(22).observedAt.replace('Z','.000Z'));
    expect(await external.ingestTransaction({ id: 2 },base({ account: null }),opts(23))).toEqual({ action: 'skipped', reason: 'non_money_account' });
    expect(await rows('finance_external_operations')).toHaveLength(1);
  });
  test('full cancelled history inserts directly as cancelled and repeats preserve one identity without revenue', async () => {
    await journal(); // An equal live payment must never be heuristically cancelled.
    const record = base({ sold_item_type: 'goods_transaction',sold_item_id: 44,sold_item_title: 'Synthetic historic item' });
    const first = await external.ingestCancelledTransaction({ id: 1 },record,opts(22));
    const second = await external.ingestCancelledTransaction({ id: 1 },record,opts(23));
    expect(first).toMatchObject({ action: 'cancelled', created: true });
    expect(second).toMatchObject({ action: 'cancelled', created: false,operationId: first.operationId });
    const f = await rows('finance_operations');
    expect(f.map(r => r.status)).toEqual(['confirmed','cancelled']);
    expect(f.filter(r => r.origin === 'yclients')).toHaveLength(1);
    expect(await rows('revenue_operations')).toHaveLength(0);
    const x = await rows('finance_external_operations');
    expect(x).toHaveLength(1); expect(x[0].status).toBe('cancelled');
    expect(x[0].payload.sold_item_title).toBe('Synthetic historic item');
  });
  test('full cancelled snapshot corrects fields of an existing monetary row without transient revenue', async () => {
    await external.ingestTransaction({ id: 1 },base(),opts(21));
    const before = (await rows('finance_operations'))[0];
    const updated = base({ amount: -35,date: '2026-11-19T18:00:00+03:00',comment: 'Correct cancelled history',account: { id: 6,title: 'Card',is_cash: false } });
    await external.ingestCancelledTransaction({ id: 1 },updated,opts(23));
    expect((await rows('finance_operations'))[0]).toMatchObject({ id: before.id,status: 'cancelled',amount: '-35.00',
      kind: 'other_expense',method: 'card',comment: 'Correct cancelled history',account_id: '6',revenue_operation_id: null });
    expect((await rows('finance_operations'))[0].occurred_at.toISOString()).toBe('2026-11-19T15:00:00.000Z');
    expect((await external.ingestCancelledTransaction({ id: 1 },base(),opts(22))).action).toBe('stale');
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('short unknown delete remains a tombstone; full history enriches it and later short delete preserves fields', async () => {
    await external.cancel({ id: 1 },900,opts(21));
    expect(await rows('finance_operations')).toHaveLength(0);
    expect((await rows('finance_external_operations'))[0].payload).toEqual({ id: 900 });
    await external.ingestCancelledTransaction({ id: 1 },base({ comment: 'Preserve history' }),opts(22));
    const before = (await rows('finance_operations'))[0];
    const payload = (await rows('finance_external_operations'))[0].payload;
    await external.cancel({ id: 1 },900,opts(23));
    const after = (await rows('finance_operations'))[0];
    for (const field of ['id','amount','occurred_at','account_id','comment','kind','method']) expect(after[field]).toEqual(before[field]);
    expect((await rows('finance_external_operations'))[0].payload).toEqual(payload);
    expect(await rows('revenue_operations')).toHaveLength(0);
  });
  test('exact local goods title survives later cancellation without external lookup or stock revival', async () => {
    await pool.query(`INSERT INTO goods_transactions(id,salon_id,yclients_txn_id,good_title) VALUES(1,1,44,'Exact historic title'),(2,2,44,'Wrong tenant title')`);
    const record = base({ sold_item_type: 'goods_transaction',sold_item_id: 44 });
    await external.ingestTransaction({ id: 1 },record,opts(21));
    await pool.query("UPDATE goods_transactions SET good_title='Changed title',deleted_at=NOW() WHERE salon_id=1");
    await external.ingestCancelledTransaction({ id: 1 },record,opts(22));
    expect((await rows('finance_external_operations'))[0].payload.sold_item_title).toBe('Exact historic title');
    expect((await rows('goods_transactions'))[0].deleted_at).not.toBeNull();
    expect((await rows('finance_operations'))[0].status).toBe('cancelled');
  });
});
