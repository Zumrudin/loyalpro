'use strict';

const { Client } = require('pg');
const { STOCK_GOOD_FIELDS_DDL } = require('./migrations');
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
const isolated = socket ? describe : describe.skip;
let mockClient;
jest.mock('./db', () => {
  const query = (...args) => mockClient.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  return { db: { query, any, oneOrNone: async (...args) => (await any(...args))[0] ?? null } };
});
const catalog = require('./services/stock/catalog-sync');
const store = require('./services/stock/store');

isolated('реквизиты локального товара на изолированном PostgreSQL', () => {
  const item = { title: 'Тест', unitId: 2 };
  const query = sql => mockClient.query(sql);
  beforeAll(async () => {
    if (!/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket)) throw new Error('Temporary Unix socket required');
    mockClient = new Client({ host: socket, port: 55437, user: 'postgres', database: 'postgres' });
    await mockClient.connect();
  });
  afterAll(async () => { if (mockClient) await mockClient.end(); });
  beforeEach(async () => {
    await query(`BEGIN;
      SET LOCAL search_path TO pg_temp;
      SET LOCAL TIME ZONE 'Europe/Moscow';
      CREATE TEMP TABLE stock_units(id integer, salon_id integer, yclients_unit_id bigint, title text, short_title text);
      INSERT INTO stock_units VALUES(2, 1, NULL, 'Штука', 'шт');
      CREATE TEMP TABLE yclients_goods_catalog(
        id bigserial PRIMARY KEY, salon_id int, yclients_good_id bigint, title text, article text,
        category_title text, unit text, service_unit text, unit_equals numeric, actual_cost numeric,
        unit_actual_cost numeric, is_archived boolean, last_seen_at timestamptz, updated_at timestamptz,
        source text, category_path jsonb, local_category text, sale_price numeric, local_sale_price numeric,
        barcode text, unit_id bigint, service_unit_id bigint, critical_amount numeric, desired_amount numeric,
        comment text, local_note text, loyalty_abonement_type_id bigint, loyalty_certificate_type_id bigint,
        stock_active boolean);`);
  });
  afterEach(async () => { await query('ROLLBACK'); });
  async function migrate() {
    await query(STOCK_GOOD_FIELDS_DDL);
  }
  it('чтение и прежние изменения работают до миграции', async () => {
    const row = await catalog.createLocalGood(1, 1, item);
    expect(row).toMatchObject({ receipt_title: null, net_weight: null, gross_weight: null });
    await catalog.updateGood(1, row.id, { article: '007' });
    expect((await store.listGoods(1))[0].article).toBe('007');
  });
  it('из двух сохранений одной версии проходит только одно', async () => {
    await migrate();
    const row = await catalog.createLocalGood(1, 1, item);
    const results = await Promise.allSettled([10, 11].map(salePrice =>
      catalog.updateGood(1, row.id, { salePrice, expectedUpdatedAt: row.updated_at })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected').reason).toMatchObject({ status: 409, code: 'stale' });
  });
  it('повторная миграция, частичная правка и версия с микросекундами', async () => {
    await migrate();
    await migrate();
    const row = await catalog.createLocalGood(1, 1, { ...item, receiptTitle: 'Чек', netWeight: 0, grossWeight: 10.321 });
    expect(row).toMatchObject({ receipt_title: 'Чек', net_weight: '0.000', gross_weight: '10.321' });
    expect(await store.goodById(2, row.id)).toBeNull();
    await query("UPDATE yclients_goods_catalog SET updated_at='2026-01-01 03:00:00.123456+03' WHERE salon_id=1");
    const version = (await store.listGoods(1))[0].updated_at;
    expect(version).toBe('2026-01-01T00:00:00.123456Z');
    await expect(catalog.updateGood(1, row.id, { netWeight: 11 })).rejects.toMatchObject({ status: 400 });
    const good = await catalog.updateGood(1, row.id, { netWeight: 10.321, expectedUpdatedAt: version });
    expect(good.updated_at).not.toBe(version);
    expect(good.net_weight).toBe('10.321');
    await expect(catalog.updateGood(1, row.id, { netWeight: 1, expectedUpdatedAt: version })).rejects.toMatchObject({ status: 409, code: 'stale' });
    const cleared = await catalog.updateGood(1, row.id, { receiptTitle: '', grossWeight: null });
    expect(cleared).toMatchObject({ receipt_title: null, net_weight: '10.321', gross_weight: null });
  });
});
