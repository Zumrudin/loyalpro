'use strict';

jest.mock('./db', () => ({ db: {} }));
jest.mock('./middleware/auth', () => ({ auth: (_req, _res, next) => next() }));
jest.mock('./services/loyalty', () => ({}));
jest.mock('./services/yclients', () => ({}));
jest.mock('./logger', () => ({ createLogger: () => ({}) }));
const { Client } = require('pg');
const { db } = require('./db');
const { CASHBACK_OPERATIONS_DDL } = require('./migrations');
const route = require('./routes/api').stack.find(layer => layer.route?.path === '/finances-log').route;
const socket = process.env.FINANCE_TEST_SOCKET;

(socket ? test : test.skip)('finance log combines both sources without joining across salons or duplicating migrated claims', async () => {
  if (!/^\/tmp\/loyalpro-finance-pg\.\w+$/.test(socket)) throw Error('Temporary Unix socket required');
  const pg = new Client({ host: socket, port: 55437, user: 'postgres', database: 'postgres' });
  await pg.connect();
  try {
    await pg.query('BEGIN; CREATE SCHEMA log_test; SET LOCAL search_path=log_test');
    await pg.query(require('fs').readFileSync(require.resolve('./scripts/bootstrap-base-schema.sql'), 'utf8'));
    await pg.query(CASHBACK_OPERATIONS_DDL);
    await pg.query(`
      ALTER TABLE finances_log ADD COLUMN cashback_amount numeric;
      INSERT INTO salons(id,name) VALUES (1,'A'),(2,'B');
      INSERT INTO clients(id,salon_id,name) VALUES (1,1,'A'),(2,2,'B');
      INSERT INTO finances_log(salon_id,client_id,yclients_record_id) VALUES (1,2,10),(1,1,11),(2,2,12);
      INSERT INTO cashback_operations(salon_id,client_id,yclients_record_id,cycle,kind,amount,state)
        VALUES (1,1,11,1,'accrual',20,'unknown'),(2,2,11,1,'accrual',70,'sending');
    `);
    db.any = async (sql, args) => (await pg.query(sql, args)).rows;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await route.stack.at(-1).handle({ user: { salonId: 1 }, query: { salonId: 2 } }, res);
    expect(res.status).not.toHaveBeenCalled();
    const [rows] = res.json.mock.calls[0];
    expect(rows).toHaveLength(2);
    expect(rows.find(r => Number(r.yclients_record_id) === 10)).toMatchObject({ client_name: null });
    expect(rows.find(r => Number(r.yclients_record_id) === 11)).toMatchObject({
      salon_id: 1, client_name: 'A', state: 'unknown', processed: false, cashback_amount: '20.00',
    });
  } finally {
    await pg.query('ROLLBACK');
    await pg.end();
  }
});
