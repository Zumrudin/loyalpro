'use strict';

const {Client} = require('pg');
const {createLocal} = require('./services/max-loyalty/local');
const {createStore} = require('./services/max-loyalty/store');
const socket = process.env.LOCAL_LOYALTY_PG_SOCKET;

(socket ? describe : describe.skip)('local rewards on isolated PostgreSQL', () => {
  let pg, salonId, store, crm;
  const contact = '7' + '0'.repeat(10);
  beforeAll(async () => {
    if (!/^\/tmp\/loyalpro-auth-tenant-pg\.[a-zA-Z0-9]+$/.test(socket)) throw Error('Temporary socket required');
    pg = new Client({host:socket,port:55439,user:'postgres',database:'postgres'});
    await pg.connect();
  });
  afterAll(async () => { if (pg) await pg.end(); });
  beforeEach(async () => {
    await pg.query('BEGIN');
    await pg.query('CREATE SCHEMA rewards_test; SET LOCAL search_path=rewards_test');
    await pg.query(require('fs').readFileSync(require.resolve('./scripts/bootstrap-base-schema.sql'),'utf8'));
    const ddl = require('./migrations');
    await pg.query(ddl.MAX_LOYALTY_DDL);
    await pg.query(ddl.LOCAL_CARD_DDL);
    await pg.query(ddl.LOCAL_CARD_DDL);
    await pg.query(ddl.FINANCE_OPS_DDL);
    await pg.query('CREATE TABLE journal_outbox(id bigint,salon_id int,overlay jsonb)');
    await pg.query('CREATE TABLE cashback_operations(salon_id int,client_id int,state text,loyalty_txn_id int)');
    salonId = (await pg.query("INSERT INTO salons(name) VALUES ('Test') RETURNING id")).rows[0].id;
    const tx = {query: (sql, args) => pg.query(({BEGIN:'SAVEPOINT registration', COMMIT:'RELEASE SAVEPOINT registration',
      ROLLBACK:'ROLLBACK TO SAVEPOINT registration'})[sql] || sql,args)};
    store = createStore(tx,salonId);
    crm = createLocal(store,salonId);
  });
  afterEach(async () => { await pg.query('ROLLBACK'); });
  test('local registration is atomic and repeat does not award twice',async () => {
    expect(await crm.register(contact)).toBeNull();
    const first = await crm.register(contact,'Test','2000-01-01');
    expect(first.welcome).toBe(true);
    expect((await crm.register(contact)).welcome).toBe(false);
    expect(await crm.balance({...first,phone:contact})).toBeTruthy();
    expect(await crm.balance({...first,phone:contact,clientId:'999'})).toBeNull();
    const {rows} = await pg.query(`SELECT c.bonus_balance, f.amount FROM clients c JOIN finance_operations f
      ON c.salon_id=f.salon_id AND c.id=f.client_id WHERE c.salon_id=$1`, [salonId]);
    expect(rows).toEqual([{bonus_balance:500,amount:'500.00'}]);
  });
  test('annual service total includes only settled local visit money once', async () => {
    const {sumServicePaymentsForYear} = require('./services/cert-amount');
    await pg.query('CREATE TABLE revenue_operations(salon_id int,client_id int,category text,amount numeric,operation_date date)');
    const clientId = (await pg.query("INSERT INTO clients(salon_id,name,phone) VALUES ($1,'Test',$2) RETURNING id",[salonId,contact])).rows[0].id;
    await pg.query("INSERT INTO revenue_operations VALUES ($1,$2,'services',100,'2026-01-01'),($1,$2,'goods',999,'2026-01-01')",[salonId,clientId]);
    await pg.query(`INSERT INTO journal_outbox VALUES (7,$1,'{"localVisit":true}'),(8,$1,'{}')`,[salonId]);
    await pg.query(`INSERT INTO finance_operations(salon_id,client_id,occurred_at,op_date,origin,outbox_id,kind,method,amount,status,revenue_operation_id)
      SELECT $1,$2,now(),d::date,'journal',o,k,m,a,s,r FROM (VALUES
        ('2026-01-01',7,'visit_payment','card',50,'confirmed',NULL::int),
        ('2026-01-01',7,'payment_reversal','cash',-20,'confirmed',NULL),
        ('2026-01-01',7,'payment_reversal','bonus',10,'confirmed',NULL),
        ('2026-01-01',7,'visit_payment','cash',100,'confirmed',1),
        ('2026-01-01',7,'visit_payment','card',100,'queued',NULL),
        ('2026-01-01',8,'visit_payment','cash',100,'confirmed',NULL),
        ('2027-01-01',7,'visit_payment','cash',100,'confirmed',NULL)
      ) v(d,o,k,m,a,s,r)`,[salonId,clientId]);
    const db = {one:async (...args)=>(await pg.query(...args)).rows[0]};
    expect(await sumServicePaymentsForYear({db,salonId,clientId,year:2026})).toBe(130);
  });
  test('birthday retry is idempotent and scoped to the salon',async () => {
    const {birthday} = require('./services/local-loyalty');
    const id = (await pg.query("INSERT INTO clients(salon_id,name,phone,bonus_balance) VALUES ($1,'Test',$2,0) RETURNING id",[salonId,contact])).rows[0].id;
    expect(await birthday(pg,salonId+1,id,20)).toBe(false);
    expect(await birthday(pg,salonId,id,20)).toBe(true);
    expect(await birthday(pg,salonId,id,20)).toBe(false);
    const result = await pg.query('SELECT bonus_balance FROM clients WHERE salon_id=$1 AND id=$2',[salonId,id]);
    expect(result.rows[0].bonus_balance).toBe(20);
  });
  test.each([['19.50',20],['20.25',20]])('retains the fractional opening balance %s after local adjustments',async (opening, rounded) => {
    const {lookup} = require('./services/local-loyalty');
    await pg.query(`INSERT INTO clients(salon_id,name,phone,bonus_balance,yclients_card_id,yclients_card_balance)
      VALUES ($1,'Test',$2,$3,11,$4)`,[salonId,contact,rounded,opening]);
    const read = () => lookup(salonId,contact,pg.query.bind(pg));
    expect((await read()).bonus_balance).toBe(Number(opening));
    await pg.query('UPDATE clients SET bonus_balance=bonus_balance+10 WHERE salon_id=$1',[salonId]);
    expect((await read()).bonus_balance).toBe(Number(opening)+10);
  });
  test('uncertain external grant is never replayed',async () => {
    await store.saveRegistration(contact,{stage:'bonus_sending'});
    expect(await crm.register(contact,'Test','2000-01-01')).toEqual({stage:'review'});
    expect((await pg.query('SELECT 1 FROM clients WHERE salon_id=$1',[salonId])).rows).toHaveLength(0);
  });
});
