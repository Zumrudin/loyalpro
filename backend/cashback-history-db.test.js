'use strict';

jest.mock('./db', () => ({ db: {}, pool: {} }));
jest.mock('./config', () => ({ BONUS_LEDGER_PRIMARY: false }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./services/yclients-client-identity', () => ({ refreshNameFromRecord: async (_, c) => c }));
jest.mock('./services/yclients', () => ({ ycAccrueCard: jest.fn(), ycGetClientCards: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));

const { Pool } = require('pg');
const { pool, db } = require('./db');
const { ycAccrueCard, ycGetClientCards } = require('./services/yclients');
const { CASHBACK_OPERATIONS_DDL, FINANCE_OPS_DDL } = require('./migrations');
const loyalty = require('./services/loyalty');
const fs = require('fs');
const path = require('path');
const socket = process.env.FINANCE_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
const settings = { levels: [{ key: 'start', minSpent: 0, cashback: 5 }] };
const salon = { id: 1, yclients_card_type_id: 8, yclients_company_id: '1' };
const data = { id: 701, client: { id: 41 }, attendance: 1, paid_full: 1, date: '2026-10-01 10:00:00',
  services: [{ cost: 600, cost_to_pay: 600 }], visit_id: 77, last_change_date: '2026-10-01T10:00:00+03:00' };
const record = (fields = {}, scope = salon) => loyalty.processRecordEvent({ status: 'update', data: { ...data, ...fields } }, scope, settings);
const cancel = (fields = {}) => loyalty.processRecordEvent({ status: 'delete', data: { ...data, ...fields } }, salon, settings);

isolated('cashback history and recovery', () => {
  let pg;
  const schema = 'cashback_history_' + process.pid + '_' + Date.now();
  beforeAll(async () => {
    if (!/^\/tmp\/[\w./-]+$/.test(socket) || socket.includes('..')) throw new Error('Temporary Unix socket required');
    pg = new Pool({ host: socket, port: 55437, user: 'postgres', database: 'postgres',
      options: `-c search_path=${schema} -c statement_timeout=4000`, max: 6 });
    pool.connect = () => pg.connect();
    db.query = pg.query.bind(pg);
    db.one = db.oneOrNone = async (sql, args) => (await db.query(sql, args)).rows[0] || null;
    db.any = async (sql, args) => (await db.query(sql, args)).rows;
    await db.query('CREATE SCHEMA ' + schema);
    await db.query(fs.readFileSync(path.join(__dirname, 'scripts/bootstrap-base-schema.sql'), 'utf8'));
    await db.query(`ALTER TABLE finances_log ADD COLUMN cashback_amount numeric DEFAULT 0;
      CREATE UNIQUE INDEX finances_log_record_id_unique ON finances_log(yclients_record_id);
      INSERT INTO salons(id,name,yClients_company_id) VALUES(1,'A','1'),(2,'B','2')`);
    await db.query(CASHBACK_OPERATIONS_DDL);
    await db.query(FINANCE_OPS_DDL);
  });
  beforeEach(async () => {
    jest.resetAllMocks();
    ycAccrueCard.mockResolvedValue({ id: 1 });
    await db.query(`TRUNCATE clients,records,finances_log,loyalty_card_transactions,cashback_operations,finance_operations CASCADE;
      INSERT INTO clients(id,salon_id,yclients_client_id,yclients_card_id,bonus_balance) VALUES
        (11,1,41,81,100),(12,1,42,82,100),(21,2,41,83,100);
      INSERT INTO records(id,salon_id,client_id,yclients_record_id) VALUES(1,1,11,701),(2,2,21,701)`);
  });
  afterAll(async () => pg?.end());
  const state = () => db.any('SELECT kind,state,client_id FROM cashback_operations WHERE salon_id=1 ORDER BY cycle,kind');
  const balance = async id => (await db.one('SELECT bonus_balance FROM clients WHERE salon_id=1 AND id=$1', [id])).bonus_balance;

  test('legacy positive claim is linked only to the actual recipient and posting', async () => {
    await db.query(`INSERT INTO finances_log(salon_id,yclients_record_id,client_id,cashback_amount,processed) VALUES(1,701,11,30,true);
      INSERT INTO loyalty_card_transactions(salon_id,client_id,record_id,amount,type,yclients_card_id) VALUES(1,11,1,30,'accrual',81)`);
    await record();
    await cancel({ client: { id: 42 } });
    await cancel();
    expect(ycAccrueCard).toHaveBeenCalledTimes(1);
    expect(ycAccrueCard).toHaveBeenCalledWith(salon, expect.anything(), -30, expect.any(String));
    expect(await balance(11)).toBe(70);
    expect(await balance(12)).toBe(100);
    expect(await state()).toHaveLength(2);
  });

  test('legacy unconfirmed claims block replays only within their own salon', async () => {
    await db.query(`INSERT INTO finances_log(salon_id,yclients_record_id,client_id,cashback_amount,processed) VALUES(1,701,11,-1,false)`);
    await record();
    await cancel();
    await record({}, { ...salon, id: 2, yclients_company_id: '2' });
    expect(ycAccrueCard).toHaveBeenCalledTimes(1);
    expect(await balance(11)).toBe(100);
    expect((await db.one('SELECT bonus_balance FROM clients WHERE salon_id=2 AND id=21')).bonus_balance).toBe(130);
  });

  test('stale replay after reversal is ignored, a fresh paid cycle counts the visit only once', async () => {
    await record();
    await cancel({ last_change_date: '2026-10-01T11:00:00+03:00' });
    await record();
    expect(ycAccrueCard).toHaveBeenCalledTimes(2);
    await record({ last_change_date: '2026-10-01T12:00:00+03:00' });
    expect(ycAccrueCard).toHaveBeenCalledTimes(3);
    expect(await balance(11)).toBe(130);
    expect(await db.one('SELECT total_spent::int,visits_count FROM clients WHERE salon_id=1 AND id=11'))
      .toEqual({ total_spent: 600, visits_count: 1 });
  });

  test('a positive card observation before record delivery never causes a second remote accrual', async () => {
    ycGetClientCards.mockResolvedValue([{ id: 81, balance: 130 }]);
    await loyalty.processFinancesOperation({ status: 'create', data: { record_id: 701, client: { id: 41 } } }, salon, { skipRevenueMirror: true });
    await record();
    expect(ycAccrueCard).not.toHaveBeenCalled();
    expect(await balance(11)).toBe(130);
  });

  test('partial or ambiguous external effect requires review, no blind repetition', async () => {
    ycAccrueCard.mockResolvedValue({ amount: 10 });
    await record();
    await record();
    expect(ycAccrueCard).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual([{ kind: 'accrual', state: 'review', client_id: 11 }]);
    expect(await balance(11)).toBe(100);
  });
  test('lost response on reversal is retained and both kinds of retry leave it alone', async () => {
    await record();
    ycAccrueCard.mockRejectedValueOnce(new Error('synthetic timeout'));
    expect(await cancel()).toMatchObject({ state: 'unknown', reviewRequired: true });
    await cancel();
    await loyalty.cancelRecordBonuses(1, 12, 1);
    expect(ycAccrueCard).toHaveBeenCalledTimes(2);
    expect(await balance(11)).toBe(130);
    expect(await state()).toContainEqual({ kind: 'reversal', state: 'unknown', client_id: 11 });
  });

  test('loss of the original card requires review instead of debiting a replacement', async () => {
    await record();
    await db.query('UPDATE clients SET yclients_card_id=NULL WHERE salon_id=1 AND id=11');
    expect(await cancel()).toMatchObject({ reviewRequired: true });
    await db.query('UPDATE clients SET yclients_card_id=82 WHERE salon_id=1 AND id=11');
    await cancel();
    expect(ycAccrueCard).toHaveBeenCalledTimes(1);
    expect(await balance(11)).toBe(130);
    expect(await state()).toContainEqual({ kind: 'reversal', state: 'review', client_id: 11 });
  });

  test('a partial reversal respects the available balance and blocks the next cycle', async () => {
    await record();
    await db.query('UPDATE clients SET bonus_balance=12 WHERE salon_id=1 AND id=11');
    await cancel();
    await cancel();
    expect(ycAccrueCard).toHaveBeenLastCalledWith(salon, expect.anything(), -12, expect.any(String));
    expect(await balance(11)).toBe(0);
    expect(await record({ visit_id: 78 })).toMatchObject({ reviewRequired: true });
    expect(ycAccrueCard).toHaveBeenCalledTimes(2);
  });

  test('a committed card debit can be followed by exactly one reversal after interruption', async () => {
    const operations = require('./services/cashback-operations');
    await record();
    const version = await operations.cardVersion(1, 11);
    const payment = { client: data.client, record_id: data.id };
    expect(await operations.observe(salon, payment, 'create', 11, { id: 81, balance: 110 }, version))
      .toMatchObject({ reverse: true });
    expect(await balance(11)).toBe(110);
    expect(await operations.needsReview(1, 11)).toBe(true);
    ycGetClientCards.mockResolvedValue([{ id: 81, balance: 80 }]);
    for (let i=0; i<2; i++) {
      await loyalty.processFinancesOperation({ status: 'create', data: payment }, salon, { skipRevenueMirror: true });
    }
    expect(await operations.needsReview(1, 11)).toBe(false);
    expect(await balance(11)).toBe(80);
    expect(ycAccrueCard).toHaveBeenCalledTimes(2);
  });

  test('old cancellation cannot reverse a later credited cycle', async () => {
    await record();
    await cancel({ last_change_date: '2026-10-01T11:00:00+03:00' });
    await record({ last_change_date: '2026-10-01T12:00:00+03:00' });
    await cancel({ last_change_date: '2026-10-01T11:00:00+03:00' });
    expect(ycAccrueCard).toHaveBeenCalledTimes(3);
    expect(await balance(11)).toBe(130);
    expect((await db.one('SELECT status FROM records WHERE salon_id=1 AND id=1')).status).toBe('arrived');
  });

  test('a dry-run snapshot and old visit without timestamps cannot open a new cycle', async () => {
    await record();
    await cancel();
    const ops = require('./services/cashback-operations');
    const renewed = { ...data, last_change_date: undefined, visit_id: 78 };
    const manual = await ops.apply(salon, 701, { kind: 'accrual', channel: 'card', data: renewed,
      clientId: 11, localId: 1, amount: 30, cardId: 81, backfillBefore: new Date() });
    expect(manual.state).toBe('duplicate');
    await record(renewed);
    expect(ycAccrueCard).toHaveBeenCalledTimes(3);
    await cancel(renewed);
    await record({ last_change_date: undefined, visit_id: 77 });
    expect(ycAccrueCard).toHaveBeenCalledTimes(4);
    expect(await balance(11)).toBe(100);
  });

  test('foreign client, posting or record cannot be attached to a salon mirror', async () => {
    const finance = require('./services/finance-ops');
    const t = await db.one(`INSERT INTO loyalty_card_transactions(salon_id,client_id,amount,record_id)
      VALUES (2,21,30,2) RETURNING *`);
    for (const fields of [{}, { record_id: 1 }, { record_id: 1, client_id: 11 }]) {
      await expect(finance.recordLoyaltyTxn({ ...t, salon_id: 1, ...fields })).rejects.toThrow(/scope_mismatch/);
    }
    expect(await db.any('SELECT 1 FROM finance_operations WHERE salon_id=1')).toEqual([]);
  });

});
