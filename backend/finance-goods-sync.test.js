'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
jest.mock('./services/economics/store', () => ({ upsertCatalogGood: jest.fn(), upsertGoodsTransaction: jest.fn() }));
jest.mock('./services/economics/sync', () => ({ parseCatalogGood: g => ({ good_id: g.id, title: g.title, stock: [] }) }));
const { hydrate } = require('./services/finance-goods-sync');
const { db } = require('./db'); const store = require('./services/economics/store'); const { ycGet } = require('./services/yclients');
const tx = [{ sold_item_type: 'goods_transaction', sold_item_id: 7 }];
const detail = { id: 7, good: { id: 9, title: 'Synthetic certificate' }, type_id: 1, amount: 1, cost: 100 };
beforeEach(() => { jest.clearAllMocks(); db.any.mockResolvedValue([]); db.oneOrNone.mockResolvedValue(null); });
test('dry-run resolves supplied references without writes or external calls', async () => {
  expect(await hydrate({ id: 1 }, tx, { goodsSnapshot: [detail] })).toMatchObject({ requested: 1, resolved: 1, upserted: 0 });
  expect(ycGet).not.toHaveBeenCalled(); expect(store.upsertGoodsTransaction).not.toHaveBeenCalled();
});
test('uses exact transaction reference and records certificate/abonement detail without issuing either', async () => {
  db.any.mockResolvedValueOnce([]).mockResolvedValueOnce([{ yclients_txn_id: 7, good_id: 9, good_title: 'Synthetic certificate', deleted_at: null }]);
  const out = await hydrate({ id: 1 }, tx, { apply: true, goodsSnapshot: [detail], catalogSnapshot: [{ id: 9, title: 'Synthetic certificate' }] });
  expect(out).toMatchObject({ resolved: 1, upserted: 1, catalogCreated: 1 });
  expect(store.upsertGoodsTransaction).toHaveBeenCalledWith(1, expect.objectContaining({ yclients_txn_id: 7, good_id: 9 }), { status: 'update', source: 'reconcile' });
  expect(ycGet).not.toHaveBeenCalled();
});
test('existing valid details avoid external requests', async () => {
  db.any.mockResolvedValue([{ yclients_txn_id: 7, good_id: 9, good_title: 'Synthetic', deleted_at: null }]);
  expect((await hydrate({ id: 1 }, tx)).resolved).toBe(1); expect(ycGet).not.toHaveBeenCalled();
});
test('bad references/details stop before writes', async () => {
  await expect(hydrate({ id: 1 }, [{ sold_item_type: 'goods_transaction', sold_item_id: 'bad' }])).rejects.toMatchObject({ code: 'invalid_goods_reference' });
  await expect(hydrate({ id: 1 }, tx, { apply: true, goodsSnapshot: [{ ...detail, good: null }] })).rejects.toMatchObject({ code: 'invalid_goods_detail' });
  expect(store.upsertGoodsTransaction).not.toHaveBeenCalled();
});
test('duplicate snapshot detail is not silently accepted', async () => {
  await expect(hydrate({ id: 1 }, tx, { goodsSnapshot: [detail, detail] })).rejects.toMatchObject({ code: 'duplicate_goods_snapshot' });
});
test('a newer local deletion prevents a false successful repair', async () => {
  await expect(hydrate({ id: 1 }, tx, { apply: true, goodsSnapshot: [detail] })).rejects.toMatchObject({ code: 'goods_detail_conflict' });
});
test('unavailable provider detail fails closed without exposing provider message', async () => {
  ycGet.mockRejectedValue(Object.assign(new Error('private provider response'), { status: 404 }));
  await expect(hydrate({ id: 1 }, tx, { apply: true })).rejects.toMatchObject({ code: 'goods_detail_unavailable' });
  expect(store.upsertGoodsTransaction).not.toHaveBeenCalled();
});
