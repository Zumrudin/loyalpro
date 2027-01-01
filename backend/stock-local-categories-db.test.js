'use strict';

const { Pool } = require('pg');
const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket))
  throw new Error('Disposable Unix socket required');
const schema = 'stock_local_categories_test_' + process.pid;
const mockPool = socket && new Pool({ host: socket, port: 55437, user: 'postgres', database: 'postgres',
  options: '-c search_path=' + schema });
jest.mock('./db', () => ({
  db: { any: async (...args) => (await mockPool.query(...args)).rows },
  withTransaction: async action => {
    const client = await mockPool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
  },
}));
const { STOCK_LOCAL_CATEGORIES_DDL } = require('./migrations');
const { list, save } = require('./services/stock/local-categories');
(socket ? describe : describe.skip)('local categories on isolated PostgreSQL', () => {
  const create = (title, parentId, salon = 1) => save(salon, null, { title, parentId });
  const edit = (row, change) => save(1, Number(row.id), { expectedPath: row.path, ...change });
  beforeAll(async () => {
    await mockPool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE salons(id int PRIMARY KEY);
      INSERT INTO salons VALUES (1),(2);
      CREATE TABLE yclients_goods_catalog(id serial PRIMARY KEY, salon_id int, source text, local_category varchar(200),
        stock_active boolean DEFAULT true, updated_at timestamptz DEFAULT now())`);
    await mockPool.query(STOCK_LOCAL_CATEGORIES_DDL);
    await mockPool.query(STOCK_LOCAL_CATEGORIES_DDL);
  });
  afterAll(async () => { await mockPool.end(); });
  test('rename and move a branch, leaving other salons and mirrored goods untouched', async () => {
    const root = await create('Уход');
    const child = await create('Кремы', root.id);
    const other = await create('Уход', null, 2);
    await expect(create('Чужая', other.id)).rejects.toMatchObject({ status: 400 });
    await expect(save(2, Number(child.id), { archived: true })).rejects.toMatchObject({ status: 404 });
    await expect(edit(root, { parentId: child.id, title: 'Уход' })).rejects.toMatchObject({ status: 409 });
    await mockPool.query(`INSERT INTO yclients_goods_catalog(salon_id,source,local_category)
      VALUES (1,'loyalpro',$1),(2,'loyalpro',$1),(1,'yclients',$1)`, [child.path]);
    const next = await create('Основная');
    await edit(root, { title: 'Косметика', parentId: next.id });
    const moved = 'Основная › Косметика › Кремы';
    expect((await list(1)).find(r => r.id === child.id).path).toBe(moved);
    expect((await list(2)).map(r => r.path)).toEqual(['Уход']);
    expect((await mockPool.query('SELECT local_category FROM yclients_goods_catalog ORDER BY id')).rows
      .map(r => r.local_category)).toEqual([moved, child.path, child.path]);
    await expect(edit(child, { title: 'Старый путь' })).rejects.toMatchObject({ status: 409 });
  });
  test('archive checks children, active goods and reactivation including old clients', async () => {
    const root = await create('Сезон');
    const child = await create('Лето', root.id);
    await expect(edit(root, { archived: true })).rejects.toMatchObject({ status: 409 });
    await mockPool.query("INSERT INTO yclients_goods_catalog(salon_id,source,local_category) VALUES (1,'loyalpro',$1)", [child.path]);
    await expect(edit(child, { archived: true })).rejects.toMatchObject({ status: 409 });
    const setActive = active => mockPool.query('UPDATE yclients_goods_catalog SET stock_active=$1 WHERE salon_id=1 AND local_category=$2', [active, child.path]);
    await setActive(false);
    await edit(child, { archived: true });
    await edit(root, { archived: true });
    await expect(edit(child, { archived: false })).rejects.toMatchObject({ status: 409 });
    await expect(setActive(true)).rejects.toMatchObject({ constraint: 'stock_category_active' });
    await edit(root, { archived: false });
    await edit(child, { archived: false });
    expect((await setActive(true)).rowCount).toBe(1);
  });
  test('duplicate creation is serialized, invalid paths are rejected', async () => {
    const results = await Promise.allSettled([create('Дубль'), create('Дубль')]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const title of ['', '01', 'a › b', 'x'.repeat(201)]) await expect(create(title)).rejects.toMatchObject({ status: 400 });
  });
});
