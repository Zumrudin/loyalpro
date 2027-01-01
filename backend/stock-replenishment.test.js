'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const { db } = require('./db');
const report = require('./services/stock/replenishment');
const ctx = vm.createContext({ window: { addEventListener() {} } });
for (const name of ['stock-inventory', 'stock-replenishment']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages', name + '.js'), 'utf8'), ctx);
}
const request = storage => ({ query: { storage, salonId: 99 }, user: { salonId: 7 } });
const response = () => ({ set: jest.fn(), json: jest.fn() });

test.each(['', '0', '-1', '1.2', '1e2', ['1'], undefined])('invalid storage %p never reaches the database', async storage => {
  await expect(report(request(storage), response())).rejects.toMatchObject({ status: 400 });
  expect(db.any).not.toHaveBeenCalled();
});
test('storage lookup is restricted to the authenticated salon and excludes inactive warehouses', async () => {
  db.any.mockResolvedValueOnce([]);
  await expect(report(request('2'), response())).rejects.toMatchObject({ status: 404 });
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('s.salon_id = $1 AND s.id = $2 AND s.is_active'), [7, '2']);
});
test('active warehouse without goods returns an empty complete report', async () => {
  db.any.mockResolvedValueOnce([{ id: null }]);
  const res = response();
  await report(request('2'), res);
  expect(res.json).toHaveBeenCalledWith({ storageId: '2', complete: true, rows: [] });
});
test('search and export use the same filtered rows, preserving zero and empty targets', () => {
  const rows = [
    { title: '=1+2', article: '  +A', unit: '@u', barcode: '789', balance: '-1.2500', desired_amount: '0.0000', needed: '1.2500' },
    { title: 'Товар', article: 'BB', desired_amount: null, needed: null },
    { title: 'Ещё', article: 'CC', desired_amount: '1', needed: '0.0000' },
  ];
  expect(ctx.stockReplenishmentFilter(rows, '', true)).toEqual([rows[0]]);
  expect(ctx.stockReplenishmentFilter(rows, 'товАР', false)).toEqual([rows[1]]);
  expect(ctx.stockReplenishmentFilter(rows, '  bb ', false)).toEqual([rows[1]]);
  expect(ctx.stockReplenishmentFilter(rows, '789', true)).toEqual([rows[0]]);
  const csv = ctx.stockReplenishmentCsv(rows, '-Склад');
  expect(csv).toContain('"\'-Склад";"\'=1+2";"\'  +A";"\'@u";-1,25;;0;1,25');
  expect(csv).toContain('"Товар";"BB";"";;;;');
});

const socket = process.env.STOCK_CONSUMABLES_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-stock-consumables-pg\.[A-Za-z0-9]+$/.test(socket))
  throw new Error('Disposable Unix socket required');
(socket ? test : test.skip)('PostgreSQL computes all active products including no movement, fractional and negative stock', async () => {
  const client = new (require('pg').Client)({ host: socket, port: 55437, database: 'postgres', user: 'postgres' });
  await client.connect();
  try {
    await client.query(`
      CREATE TEMP TABLE stock_storages(id int, salon_id int, is_active bool);
      CREATE TEMP TABLE yclients_goods_catalog(id int,salon_id int,stock_active bool,title text,article text,barcode text,
        unit text,unit_equals numeric,critical_amount numeric,desired_amount numeric);
      CREATE TEMP TABLE stock_openings(salon_id int,good_row_id int,storage_id int,qty_base numeric,taken_at timestamptz);
      CREATE TEMP TABLE stock_documents(id int,salon_id int,status text);
      CREATE TEMP TABLE stock_movements(document_id int,salon_id int,good_row_id int,storage_id int,qty_base numeric,
        deleted_at timestamptz,source text,recorded_at timestamptz);
      INSERT INTO stock_storages VALUES(2,7,true),(3,7,true),(4,7,false),(5,99,true);
      INSERT INTO yclients_goods_catalog(id,salon_id,stock_active,title,unit_equals,desired_amount)
        VALUES(1,7,true,'A',400,2),(2,7,true,'B',100,0),(3,7,true,'C',1,null),(4,7,true,'D',1,5),
              (5,7,false,'E',1,3),(6,99,true,'F',1,2),(7,7,true,'G',1,1);
      INSERT INTO yclients_goods_catalog(id,salon_id,stock_active,title,unit_equals,desired_amount)
        SELECT n,7,true,'X',1,1 FROM generate_series(100,2100) n;
      INSERT INTO stock_openings VALUES (7,1,2,500,now()),(7,2,2,-25,now()),(7,4,3,200,now()),(7,7,2,8,now());
      INSERT INTO stock_documents VALUES(1,7,'posted'),(2,7,'cancelled');
      INSERT INTO stock_movements VALUES(1,7,1,2,100,null,'loyalpro',now()),(2,7,1,2,9,null,'loyalpro',now());
    `);
    db.any.mockImplementation(async (...args) => (await client.query(...args)).rows);
    const res = response();
    await report(request('2'), res);
    const { rows } = res.json.mock.calls[0][0];
    expect(rows).toHaveLength(2006);
    expect(rows.slice(0,5).map(r => [r.title, Number(r.balance), r.needed === null ? null : Number(r.needed)]))
      .toEqual([['A',1.5,0.5],['B',-0.25,0.25],['C',0,null],['D',0,5],['G',8,0]]);
    for (const id of ['4','5']) await expect(report(request(id), res)).rejects.toMatchObject({ status: 404 });
  } finally { await client.end(); }
});
