'use strict';
jest.mock('./services/stock/store', () => ({
  returningGood: jest.requireActual('./services/stock/store').returningGood,
  setGoodActiveByYcId: jest.fn(async () => {}),
  goodById: jest.fn(), upsertStorage: jest.fn(), listUnits: jest.fn(async () => []),
}));
jest.mock('./services/economics/store', () => ({ upsertCatalogGood: jest.fn(async () => {}) }));
jest.mock('./db', () => ({ db: { query: jest.fn(), one: jest.fn(), oneOrNone: jest.fn(), any: jest.fn() } }));

const { db } = require('./db');
const cs = require('./services/stock/catalog-sync');
const { parseCatalogGood } = require('./services/economics/sync');
const store = require('./services/stock/store');
const econStore = require('./services/economics/store');

describe('parseStorage', () => {
  it('разбирает склад YClients', () => {
    expect(cs.parseStorage({ id: 1334902, title: 'Расходники', for_service: 1, for_sale: 0, comment: 'к', weight: 2 }))
      .toEqual({ ycStorageId: 1334902, title: 'Расходники', forService: true, forSale: false, comment: 'к', weight: 2 });
  });
  it('без id — null', () => { expect(cs.parseStorage({ title: 'x' })).toBeNull(); });
});

describe('flattenCategoryTree', () => {
  const roots = [{ id: 1, title: 'Расходники', parent_category_id: 0 }];
  it('строит пути', () => {
    const kids = { 1: [{ id: 2, title: 'Препараты' }], 2: [{ id: 3, title: 'РЕВИ' }] };
    const r = cs.flattenCategoryTree(roots, kids);
    expect(r.find(x => x.id === 3).path).toEqual([{ id: 1, title: 'Расходники' }, { id: 2, title: 'Препараты' }, { id: 3, title: 'РЕВИ' }]);
    expect(r.find(x => x.id === 2).parentId).toBe(1);
    expect(r.find(x => x.id === 1).parentId).toBeNull();
  });
  it('глубина ≤ 4', () => {
    const kids = { 1: [{ id: 2, title: 'b' }], 2: [{ id: 3, title: 'c' }], 3: [{ id: 4, title: 'd' }], 4: [{ id: 5, title: 'e' }] };
    const r = cs.flattenCategoryTree(roots, kids);
    expect(Math.max(...r.map(x => x.path.length))).toBeLessThanOrEqual(4);
    expect(r.find(x => x.id === 5)).toBeUndefined();
  });
  it('цикл обрывается', () => {
    const kids = { 1: [{ id: 2, title: 'b' }], 2: [{ id: 1, title: 'a' }] };
    const r = cs.flattenCategoryTree(roots, kids);
    expect(r.map(x => x.id).sort()).toEqual([1, 2]);
  });
});

describe('parseCatalogGood — новые поля', () => {
  it('отдаёт поля склада', () => {
    const g = parseCatalogGood({ good_id: '77', title: 'T', cost: '1500.50', barcode: '123', unit_id: '5', service_unit_id: '6',
      critical_amount: '2', desired_amount: '10', comment: 'c', loyalty_abonement_type_id: '0', loyalty_certificate_type_id: '9',
      last_change_date: '2026-11-01T10:00:00+03:00', unit_equals: '300' });
    expect(g).toMatchObject({ good_id: 77, sale_price: 1500.5, barcode: '123', unit_id: 5, service_unit_id: 6, critical_amount: 2,
      desired_amount: 10, comment: 'c', loyalty_certificate_type_id: 9 });
    expect(g.loyalty_abonement_type_id).toBeNull();
    expect(g.yc_last_change_date).toBe('2026-11-01T10:00:00+03:00');
  });
  it('пустые → null', () => {
    const g = parseCatalogGood({ good_id: 1, title: 'T', cost: '', barcode: '', critical_amount: null });
    expect(g.sale_price).toBeNull(); expect(g.barcode).toBeNull(); expect(g.critical_amount).toBeNull();
    expect(g.comment).toBeNull(); expect(g.yc_last_change_date).toBeNull();
  });
});

describe('unitsFromRows', () => {
  it('уникальные единицы из транзакций и товаров', () => {
    const r = cs.unitsFromRows({
      txnUnits: [{ id: 5, title: 'Флакон', short_title: 'фл' }, { id: 5, title: 'Флакон', short_title: 'фл' }, null, {}],
      goods: [{ unit_id: 6, unit_short_title: 'шт' }, { service_unit_id: 7, service_unit_short_title: 'мл' }, { unit_id: 5, unit_short_title: 'фл' }],
    });
    expect(r.map(u => u.ycUnitId).sort()).toEqual([5, 6, 7]);
    expect(r.find(u => u.ycUnitId === 5)).toEqual({ ycUnitId: 5, title: 'Флакон', shortTitle: 'фл' });
    expect(r.find(u => u.ycUnitId === 6).title).toBe('шт');
  });
});

describe('parseLocalGoodBody', () => {
  const units = [{ id: 1, short_title: 'шт' }, { id: 2, short_title: 'мл' }];
  const ok = { title: 'Крем', unitId: 1, serviceUnitId: 2, unitEquals: 50, salePrice: 100, actualCost: 5, criticalAmount: 1, barcode: '1', note: 'n', localCategory: 'Кат' };
  it('валидное тело', () => {
    const r = cs.parseLocalGoodBody(ok, units);
    expect(r).toMatchObject({ title: 'Крем', unitId: 1, serviceUnitId: 2, unitEquals: 50, salePrice: 100, actualCost: 5 });
  });
  it('ошибки через StockError 400 с errors[]', () => {
    let e; try { cs.parseLocalGoodBody({ title: '', unitId: 99, unitEquals: 0, salePrice: -1, barcode: 'x'.repeat(65), note: 'x'.repeat(1001), localCategory: 'x'.repeat(201) }, units); } catch (x) { e = x; }
    expect(e.status).toBe(400); expect(e.errors.length).toBeGreaterThanOrEqual(6);
  });
  it('null допустим для необязательных', () => {
    const r = cs.parseLocalGoodBody({ ...ok, salePrice: null, actualCost: null, criticalAmount: null, serviceUnitId: null }, units);
    expect(r.salePrice).toBeNull(); expect(r.serviceUnitId).toBeNull();
  });
});

describe('локальные реквизиты товара', () => {
  const units = [{ id: 2, short_title: 'шт' }];
  const item = { title: 'Крем', unitId: 2 };
  beforeEach(() => {
    jest.clearAllMocks();
    store.listUnits.mockResolvedValue(units);
    store.goodById.mockResolvedValue({ id: 7, source: 'loyalpro' });
    db.oneOrNone.mockResolvedValue({ id: 7 });
    db.query.mockResolvedValue({ rowCount: 1, rows: [{ id: 7 }] });
  });
  it.each([{ article: 'x'.repeat(201) }, { article: 123 }, { desiredAmount: -1 },
    { desiredAmount: true }, { desiredAmount: 0.00001 }, { desiredAmount: 1e10 },
    { receiptTitle: 'Я'.repeat(129) }, { grossWeight: -1 }, { netWeight: 0.0001 }, { grossWeight: true },
    { netWeight: 2, grossWeight: 1 }, { grossWeight: 1e11 }])('отклоняет %j', extra => {
    expect(() => cs.parseLocalGoodBody({ ...item, ...extra }, units)).toThrow(expect.objectContaining({ status: 400 }));
  });
  it.each([[{ article: '001', desiredAmount: 2.125, stockActive: false }, '001', 2.125, false],
    [{}, null, null, true]])('создание учитывает реквизиты и активность %j', async (extra, article, desired, active) => {
    await cs.createLocalGood(9, 1, { ...item, ...extra });
    const [sql, params] = db.oneOrNone.mock.calls[0];
    const [, columns, values] = sql.match(/catalog\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)/);
    const bound = column => params[Number(values.split(',')[columns.split(',').map(x => x.trim()).indexOf(column)].trim().slice(1)) - 1];
    expect(bound('salon_id')).toBe(9);
    expect(bound('article')).toBe(article);
    expect(bound('desired_amount')).toBe(desired);
    expect(bound('stock_active')).toBe(active);
    expect(sql).toContain('RETURNING *');
    expect(store.goodById).not.toHaveBeenCalled();
  });
  it('правка сохраняет ноль, очищает артикул и ограничена салоном', async () => {
    await cs.updateGood(9, 7, { salonId: 8, article: '', desiredAmount: 0 });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('WHERE salon_id = $1 AND id = $2');
    expect(params.slice(0, 2)).toEqual([9, 7]);
    expect(params[Number(sql.match(/article = \$(\d+)/)[1]) - 1]).toBeNull();
    expect(params[Number(sql.match(/desired_amount = \$(\d+)/)[1]) - 1]).toBe(0);
  });
  it('сохраняет артикул с ведущими нулями и очищает желаемый остаток', async () => {
    await cs.updateGood(9, 7, { article: '0007', desiredAmount: null });
    const [sql, params] = db.query.mock.calls[0];
    expect(params[Number(sql.match(/article = \$(\d+)/)[1]) - 1]).toBe('0007');
    expect(params[Number(sql.match(/desired_amount = \$(\d+)/)[1]) - 1]).toBeNull();
  });
  it('частичная правка оставляет пропущенные реквизиты без изменений', async () => {
    await cs.updateGood(9, 7, { note: 'Тест' });
    expect(db.query.mock.calls[0][0].split('RETURNING')[0]).not.toMatch(/article|desired_amount/);
  });
  it('возвращает записанную версию без повторного чтения товара', async () => {
    const row = { id: 7, updated_at: '2027-01-01T10:00:00.123456Z' };
    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [row] });
    expect(await cs.updateGood(9, 7, { salePrice: 15 })).toEqual(row);
    expect(db.query.mock.calls[0][0]).toContain('RETURNING *');
    expect(store.goodById).toHaveBeenCalledTimes(1);
  });
  it('проверяет обе массы при частичном обновлении', async () => {
    store.goodById.mockResolvedValue({ id: 7, source: 'loyalpro', net_weight: '8.000', gross_weight: '10.100' });
    await expect(cs.updateGood(9, 7, { grossWeight: 7 })).rejects.toMatchObject({ status: 400 });
    await expect(cs.updateGood(9, 7, { netWeight: 10.101 })).rejects.toMatchObject({ status: 400 });
    expect(db.query).not.toHaveBeenCalled();
  });
  it('определяет конфликт между чтением версии и записью', async () => {
    const version = '2027-01-01T10:00:00.123456Z';
    store.goodById.mockResolvedValue({ id: 7, source: 'loyalpro', updated_at: version });
    db.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(cs.updateGood(9, 7, { salePrice: 1, expectedUpdatedAt: version })).rejects.toMatchObject({ status: 409, code: 'stale' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain('WHERE salon_id = $1 AND id = $2 AND updated_at = $4::timestamptz');
    expect(params).toEqual([9, 7, 1, version]);
  });
  it('отклоняет неверный формат версии', async () => {
    await expect(cs.updateGood(9, 7, { article: '007', expectedUpdatedAt: 'не дата' })).rejects.toMatchObject({ status: 400 });
    expect(db.query).not.toHaveBeenCalled();
  });
  it('у зеркала нельзя перезаписать артикул, реквизиты чека, массу и желаемый остаток', async () => {
    store.goodById.mockResolvedValue({ id: 7, source: 'yclients' });
    await cs.updateGood(9, 7, { article: '002', desiredAmount: 10, receiptTitle: 'Чек', netWeight: 5, grossWeight: 8 });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('handleGoodEvent', () => {
  beforeEach(() => jest.clearAllMocks());
  it('delete → stock_active=false, не удаление', async () => {
    await cs.handleGoodEvent({ id: 1 }, { resource: 'good', status: 'delete', data: { id: 77 } });
    expect(store.setGoodActiveByYcId).toHaveBeenCalledWith(1, 77, false);
    expect(econStore.upsertCatalogGood).not.toHaveBeenCalled();
  });
  it('update с полной карточкой → апсерт каталога', async () => {
    await cs.handleGoodEvent({ id: 1 }, { resource: 'good', status: 'update', data: { id: 77, title: 'X', cost: '10', unit_id: 216760 } });
    expect(econStore.upsertCatalogGood).toHaveBeenCalledWith(1, expect.objectContaining({ good_id: 77, sale_price: 10 }));
  });
  it('update с частичным payload (без title/unit_id) пропускается — иначе UPSERT обнулил бы поля', async () => {
    const r = await cs.handleGoodEvent({ id: 1 }, { resource: 'good', status: 'update', data: { id: 77, cost: '10' } });
    expect(r).toEqual({ handled: false, partial: true });
    expect(econStore.upsertCatalogGood).not.toHaveBeenCalled();
  });
  it('чужой ресурс игнорируется', async () => {
    const r = await cs.handleGoodEvent({ id: 1 }, { resource: 'record', data: { id: 1 } });
    expect(r.handled).toBe(false);
  });
});

describe('similarTitles', () => {
  it('нормализация как normTitle', () => {
    const r = cs.similarTitles('Крем (50 мл) ', [{ id: 1, title: 'крем' }, { id: 2, title: 'Мыло' }]);
    expect(r.map(x => x.id)).toEqual([1]);
  });
});
