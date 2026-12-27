'use strict';

jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), query: jest.fn() } }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ info() {}, warn() {} }) }));
const { Client } = require('pg');
const { db } = require('./db');
const { processRecordEvent, upsertRecordFromYc } = require('./services/loyalty');

// Run under pg_virtualenv. All writes target a connection-local temporary table.
(process.env.MIRROR_TEST_PG === '1' ? describe : describe.skip)('rescheduled record mirror', () => {
  const client = new Client();
  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE TEMP TABLE records(id int, salon_id int, status text, services jsonb,
      raw_payload jsonb, amount int, visit_date date, visit_datetime timestamp, staff jsonb,
      client_id int, yclients_client_id int, updated_at timestamp)`);
    db.query.mockImplementation((sql, args) => client.query(sql, args));
    db.oneOrNone.mockImplementation(async sql => sql.includes('FROM clients') ? { id: 2 } : { id: 5 });
  });
  afterAll(() => client.end());
  test.each(['sync', 'webhook'])('%s keeps service lines across a time-only update', async source => {
    const lines = [{ id: 8, amount: 2, cost: 50 }, { id: 9, cost: 30 }];
    await client.query('TRUNCATE pg_temp.records');
    await client.query(`INSERT INTO records(id,salon_id,services,raw_payload,amount)
      VALUES(5,1,$1,jsonb_build_object('services',$1::jsonb),80)`, [JSON.stringify(lines)]);
    const update = async fields => {
      const record = { id: 9, client: { id: 3 }, date: '2030-01-03 14:30:00', ...fields };
      if (source === 'sync') await upsertRecordFromYc(1, record, 2, 'sync');
      else await processRecordEvent({ status: 'update', data: record }, { id: 1 }, {});
      return (await client.query(`SELECT services,raw_payload->'services' AS card,amount,
        to_char(visit_datetime,'YYYY-MM-DD HH24:MI') AS slot FROM pg_temp.records`)).rows[0];
    };
    expect(await update({})).toEqual({ services: lines, card: lines, amount: 80, slot: '2030-01-03 14:30' });
    expect(await update({ services: [] })).toMatchObject({ services: [], card: [], amount: 0 });
  });
});
