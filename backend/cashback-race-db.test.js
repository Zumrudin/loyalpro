'use strict';

jest.mock('./db', () => ({ db: {}, pool: {} }));
jest.mock('./config', () => ({ BONUS_LEDGER_PRIMARY: false }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./services/yclients-client-identity', () => ({ refreshNameFromRecord: async (_, c) => c }));
jest.mock('./services/yclients', () => ({
  ycAccrueCard: jest.fn(), ycGetClientCards: jest.fn(), ycGet: jest.fn(), ycPost: jest.fn(),
}));
jest.mock('./logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));

const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool } = require('pg');
const { pool, db } = require('./db');
const config = require('./config');
const crm = require('./services/yclients');
const { CASHBACK_OPERATIONS_DDL, FINANCE_OPS_DDL } = require('./migrations');
const loyalty = require('./services/loyalty');
const ledger = require('./services/bonus-ledger');

const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
const settings = { levels: [{ key: 'base', minSpent: 0, cashback: 5 }] };
const salon = { id: 1, yclients_card_type_id: 8, yclients_company_id: '1' };
const data = { id: 701, client: { id: 41 }, status_id: 4, attendance: 1, paid_full: 1,
  date: '2026-10-01 10:00:00', services: [{ cost: 600, cost_to_pay: 600 }],
  visit_id: 77, last_change_date: '2026-10-01T10:00:00+03:00' };
const record = (scope = salon) => loyalty.processRecordEvent({ status: 'update', data }, scope, settings);
const finance = status => loyalty.processFinancesOperation({ status, data: { record_id: data.id, client: data.client } },
  salon, { skipRevenueMirror: true });

const auditSql = fs.readFileSync(path.join(__dirname, 'scripts/cashback-audit.sql'), 'utf8');
async function audit(salonId) {
  const client = await first.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query(auditSql, [salonId]);
    return Object.fromEntries(Object.entries(rows[0]).map(([key, value]) => [key, Number(value)]));
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

const context = new AsyncLocalStorage();
let first, second;
const other = task => context.run(second, task);

// Both actors have a dedicated PostgreSQL backend. Pause at the CRM boundary
// after the first commit. A competing operation must finish before the reply.
async function overlap(send, compete, method = crm.ycAccrueCard, response = { id: 1 }) {
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const reply = new Promise(resolve => { release = resolve; });
  method.mockImplementationOnce(() => {
    start();
    return reply;
  });
  const primary = send();
  const unexpected = primary.then(() => { throw new Error('Expected a CRM call'); });
  try {
    await Promise.race([started, unexpected]);
    await other(compete);
  } finally {
    release(response);
    await primary;
  }
}

isolated('cashback concurrency on two PostgreSQL sessions', () => {
  beforeAll(async () => {
    if (!/^\/tmp\/loyalpro-finance-pg\.[\w-]+$/.test(socket)) throw new Error('Isolated socket required');
    const schema = 'cashback_race_' + process.pid + '_' + Date.now();
    const options = { host: socket, port: 55437, user: 'postgres', database: 'postgres', max: 1,
      options: `-c search_path=${schema} -c statement_timeout=4000`, connectionTimeoutMillis: 4000 };
    first = new Pool(options);
    second = new Pool(options);
    pool.connect = () => (context.getStore() || first).connect();
    db.query = (...args) => (context.getStore() || first).query(...args);
    db.one = db.oneOrNone = async (...args) => (await db.query(...args)).rows[0] || null;
    db.any = async (...args) => (await db.query(...args)).rows;
    await db.query('CREATE SCHEMA ' + schema);
    await db.query(fs.readFileSync(path.join(__dirname, 'scripts/bootstrap-base-schema.sql'), 'utf8'));
    await db.query(`ALTER TABLE finances_log ADD COLUMN cashback_amount numeric DEFAULT 0;
      CREATE UNIQUE INDEX finances_log_record_id_unique ON finances_log(yclients_record_id);
      INSERT INTO salons(id,name,yclients_company_id) VALUES(1,'A','1'),(2,'B','2');
      INSERT INTO loyalty_settings(salon_id) VALUES(1),(2)`);
    await db.query(CASHBACK_OPERATIONS_DDL);
    await db.query(FINANCE_OPS_DDL);
    const pid = () => db.one('SELECT pg_backend_pid()');
    expect(await pid()).not.toEqual(await other(pid));
  });
  afterAll(() => Promise.all([first?.end(), second?.end()]));

  describe.each([true, false])('BONUS_LEDGER_PRIMARY=%s', primary => {
    beforeEach(async () => {
      jest.resetAllMocks();
      config.BONUS_LEDGER_PRIMARY = primary;
      crm.ycAccrueCard.mockResolvedValue({ id: 1 });
      crm.ycGet.mockImplementation(async (_, route) => route.startsWith('/records/') ? [data] :
        { id: 41, visits: 1, spent: 600 });
      crm.ycPost.mockResolvedValue([{ id: 41 }]);
      crm.ycGetClientCards.mockResolvedValue([{ id: 81, type: { id: 8 }, balance: 100 }]);
      await db.query(`TRUNCATE clients,records,finances_log,loyalty_card_transactions,cashback_operations,finance_operations CASCADE;
        INSERT INTO clients(id,salon_id,yclients_client_id,yclients_card_id,bonus_balance,yclients_card_balance) VALUES
          (11,1,41,81,100,100),(21,2,41,83,100,100);
        INSERT INTO records(id,salon_id,client_id,yclients_record_id) VALUES(1,1,11,701),(2,2,21,701)`);
      await ledger.ensureOpening(11, { salonId: 1 });
      await ledger.ensureOpening(21, { salonId: 2 });
    });

    async function check(salonId, amounts) {
      const row = await db.one(`SELECT bonus_balance::int, yclients_card_balance::int, total_spent::int, visits_count FROM clients
        WHERE salon_id=$1 AND yclients_client_id=41`, [salonId]);
      const balance = 100 + amounts.reduce((sum, amount) => sum + amount, 0);
      expect(row).toEqual({ bonus_balance: balance, yclients_card_balance: balance, total_spent: 600, visits_count: 1 });
      expect(await audit(salonId)).toEqual({ accruals: 1, reversals: amounts.length - 1, net: balance - 100,
        posting_mismatches: 0, partial_reversals: 0, unresolved: 0, balances_checked: primary ? 1 : 0,
        balance_mismatches: 0, card_differences: 0, legacy_unmatched: 0, unmatched_record_accruals: 0 });
      for (const table of ['loyalty_card_transactions', 'finance_operations']) {
        const rows = await db.any(`SELECT amount::int FROM ${table} WHERE salon_id=$1 ORDER BY id`, [salonId]);
        expect(rows.map(r => r.amount)).toEqual(table === 'finance_operations' && primary ? [100, ...amounts] : amounts);
      }
    }

    test('a real manual import and both webhook types overlap the external accrual', async () => {
      await overlap(record, async () => {
        expect(await loyalty.runSync(salon, 'manual')).toMatchObject({ ok: true, clientsSynced: 1, bonusesAccrued: 0 });
        expect(await db.one('SELECT total_spent::int, visits_count FROM clients WHERE salon_id=1 AND id=11'))
          .toEqual({ total_spent: 600, visits_count: 1 });
        expect(await db.one('SELECT state FROM cashback_operations WHERE salon_id=1')).toEqual({ state: 'sending' });
        await finance('create');
        await record();
      });
      expect(crm.ycAccrueCard).toHaveBeenCalledTimes(1);
      await check(1, [30]);
    }, 15000);

    test('an import reading the old card before the webhook cannot undo its later posting', async () => {
      await overlap(() => loyalty.runSync(salon, 'manual'), record, crm.ycGetClientCards,
        [{ id: 81, type: { id: 8 }, balance: 100 }]);
      expect(crm.ycAccrueCard).toHaveBeenCalledTimes(1);
      await check(1, [30]);
    }, 15000);

    test('a stale card read from a payment event cannot appear as a redemption', async () => {
      await overlap(() => finance('create'), record, crm.ycGetClientCards,
        [{ id: 81, type: { id: 8 }, balance: 100 }]);
      expect(crm.ycAccrueCard).toHaveBeenCalledTimes(1);
      await check(1, [30]);
    });

    test('a later read of the pre-accrual balance is ambiguous even without a concurrent local write', async () => {
      await record();
      const ops = require('./services/cashback-operations');
      const version = await ops.cardVersion(1, 11);
      expect(await finance('create')).toMatchObject({ reviewRequired: true });
      expect(await ops.saveReading(1, 11, version, { id: 81, balance: 100 })).toBe(false);
      expect(crm.ycAccrueCard).toHaveBeenCalledTimes(1);
      await check(1, [30]);
    });

    test('an uncontended import still stores the new card reading', async () => {
      crm.ycGet.mockImplementation(async (_, route) => route.startsWith('/records/') ? [] : { id: 41 });
      crm.ycGetClientCards.mockResolvedValue([{ id: 81, type: { id: 8 }, balance: 125 }]);
      expect(await loyalty.runSync(salon, 'manual')).toMatchObject({ ok: true, clientsSynced: 1 });
      expect(await db.one('SELECT bonus_balance::int, yclients_card_balance::int FROM clients WHERE salon_id=1 AND id=11'))
        .toEqual({ bonus_balance: primary ? 100 : 125, yclients_card_balance: 125 });
      expect(crm.ycAccrueCard).not.toHaveBeenCalled();
    }, 15000);

    test('a failed finance mirror rolls back all local effects and a replay completes them once', async () => {
      await db.query(`ALTER TABLE finance_operations ADD CONSTRAINT test_mirror_block
        CHECK (kind <> 'bonus_accrual')`);
      try {
        await expect(record()).rejects.toMatchObject({ code: '23514', constraint: 'test_mirror_block' });
        expect(await audit(1)).toMatchObject({ accruals: 0, unresolved: 1, net: 0 });
        expect(await db.any('SELECT amount FROM loyalty_card_transactions WHERE salon_id=1')).toEqual([]);
        expect(await db.one('SELECT bonus_balance::int, visits_count FROM clients WHERE salon_id=1 AND id=11'))
          .toEqual({ bonus_balance: 100, visits_count: 0 });
      } finally {
        await db.query('ALTER TABLE finance_operations DROP CONSTRAINT test_mirror_block');
      }
      await Promise.all([record(), other(() => finance('create'))]);
      expect(crm.ycAccrueCard).toHaveBeenCalledTimes(1);
      await check(1, [30]);
    });

    test('audit detects a wrong mirror and an unmatched legacy claim without changing balances', async () => {
      await record();
      await db.query(`UPDATE finance_operations SET amount=amount+1 WHERE salon_id=1 AND kind='bonus_accrual';
        UPDATE records SET bonus_accrued=12 WHERE salon_id=2 AND id=2;
        INSERT INTO finances_log(salon_id,yclients_record_id,client_id,cashback_amount,processed)
          VALUES(2,701,21,-1,false)`);
      expect(await audit(1)).toMatchObject({ posting_mismatches: 1, balance_mismatches: primary ? 1 : 0,
        card_differences: primary ? 1 : 0, legacy_unmatched: 0, unmatched_record_accruals: 0 });
      expect(await audit(2)).toMatchObject({ posting_mismatches: 0, balance_mismatches: 0, legacy_unmatched: 1,
        unmatched_record_accruals: 1 });
      expect(await db.one('SELECT bonus_balance::int FROM clients WHERE salon_id=1 AND id=11')).toEqual({ bonus_balance: 130 });
    });

    test('two cancellations reverse only once against the original transaction', async () => {
      await record();
      await overlap(() => finance('delete'), () => loyalty.cancelRecordBonuses(1, 11, 1, data));
      await loyalty.processRecordEvent({ status: 'delete', data }, salon, settings);
      expect(crm.ycAccrueCard.mock.calls.map(call => call[2])).toEqual([30, -30]);
      await check(1, [30, -30]);
    });

    test('the same external ID in another salon can finish independently', async () => {
      await overlap(record, () => record({ ...salon, id: 2, yclients_company_id: '2' }));
      expect(crm.ycAccrueCard.mock.calls.map(([s, card, amount]) => [s.id, Number(card), amount]))
        .toEqual([[1, 81, 30], [2, 83, 30]]);
      await check(1, [30]);
      await check(2, [30]);
    });
  });
});
