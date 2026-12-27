'use strict';
jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, pool: {} }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('./logger', () => ({ createLogger: () => mockLog }));
jest.mock('./services/stock/ledger', () => ({ ingestMirrored: jest.fn(async () => ({})) }));
const { db } = require('./db');
const store = require('./services/economics/store');

const ROW = {
  yclients_txn_id: 10, document_id: 20, type_id: 3, type_title: 'Приход товара', good_id: 7, good_title: 'Шприц',
  storage_id: 1, unit_title: 'уп.', operation_unit_type: 1, amount: 3, cost_per_unit: 4060, cost: 12180, discount: 0,
  record_id: null, service_id: null, service_title: null, master_id: null, supplier_title: null,
  create_date: '2026-10-18T12:10:00.000Z', last_change_date: null, raw: { id: 10 },
};

beforeEach(() => { jest.clearAllMocks(); db.query.mockResolvedValue({ rows: [], rowCount: 1 }); db.any.mockResolvedValue([]); db.oneOrNone.mockResolvedValue(null); });

describe('upsertGoodsTransaction', () => {
  test('create/update: INSERT … ON CONFLICT, deleted_at NULL, source из опций', async () => {
    await store.upsertGoodsTransaction(1, ROW, { status: 'update', source: 'webhook' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO goods_transactions/);
    expect(sql).toMatch(/ON CONFLICT \(salon_id, yclients_txn_id\) DO UPDATE/);
    expect(params[0]).toBe(1);
    expect(params[1]).toBe(10);
    expect(params[params.length - 2]).toBe('webhook');
    expect(params[params.length - 1]).toBeNull();      // deleted_at
  });
  test('delete: deleted_at = NOW() (строка не удаляется)', async () => {
    await store.upsertGoodsTransaction(1, ROW, { status: 'delete', source: 'webhook' });
    const [sql] = db.query.mock.calls[0];
    expect(sql).toMatch(/deleted_at\s*=\s*COALESCE\(goods_transactions.deleted_at, EXCLUDED.deleted_at\)/);
  });
});

describe('refreshLastReceipt', () => {
  test('последнее поступление ≤ сегодня → цена за единицу списания с учётом unit_equals', async () => {
    db.oneOrNone
      .mockResolvedValueOnce({ unit_equals: '10' })                                             // каталог
      .mockResolvedValueOnce({ create_date: '2026-10-18T12:10:00.000Z', amount: '3', cost: '12180', operation_unit_type: 1 }); // приход
    await store.refreshLastReceipt(1, 7);
    const upd = db.query.mock.calls.find(c => /UPDATE yclients_goods_catalog/.test(c[0]));
    expect(upd[1]).toEqual([1, 7, 406, '2026-10-18T12:10:00.000Z']); // 12180/3/10
  });
  test('приходов нет → цена и дата сбрасываются в NULL', async () => {
    db.oneOrNone.mockResolvedValueOnce({ unit_equals: null }).mockResolvedValueOnce(null);
    await store.refreshLastReceipt(1, 7);
    const upd = db.query.mock.calls.find(c => /UPDATE yclients_goods_catalog/.test(c[0]));
    expect(upd[1]).toEqual([1, 7, null, null]);
  });
});

describe('техкарты', () => {
  test('upsertTechCard: UPSERT по (salon_id, yc_card_id), items jsonb, возвращает id', async () => {
    db.oneOrNone.mockResolvedValueOnce({ id: 11 });
    const id = await store.upsertTechCard(1, { yc_card_id: 5, title: 'A', items: [{ good_id: 1, amount: 2 }] });
    expect(id).toBe(11);
    const [sql, params] = db.oneOrNone.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(salon_id, yc_card_id\) WHERE yc_card_id IS NOT NULL DO UPDATE/);
    expect(params).toEqual([1, 5, 'A', JSON.stringify([{ good_id: 1, amount: 2 }])]);
  });
  test('upsertTechCard: нет строки → null', async () => {
    expect(await store.upsertTechCard(1, { yc_card_id: 5, title: 'A', items: [] })).toBeNull();
  });
  test('upsertServiceTechCard: младший источник не перетирает старший (manual > lookup > learned)', async () => {
    await store.upsertServiceTechCard(1, { serviceYcId: 10, techCardId: 3, source: 'learned' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(salon_id, service_yc_id, COALESCE\(staff_yc_id, 0\)\) DO UPDATE/);
    expect(sql).toMatch(/WHERE \(CASE service_tech_cards\.source WHEN 'manual' THEN 0 WHEN 'lookup' THEN 1 ELSE 2 END\)\s*>=\s*\(CASE EXCLUDED\.source WHEN 'manual' THEN 0 WHEN 'lookup' THEN 1 ELSE 2 END\)/);
    expect(params).toEqual([1, 10, null, 3, 'learned']);
  });
  test('upsertServiceTechCard: неизвестный источник отвергается', async () => {
    await expect(store.upsertServiceTechCard(1, { serviceYcId: 10, techCardId: 3, source: 'yclients' })).rejects.toThrow(/source/);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('listTechCardIdsByYc → Map по строковому yc_card_id', async () => {
    db.any.mockResolvedValueOnce([{ id: 11, yc_card_id: '36069' }]);
    const m = await store.listTechCardIdsByYc(1);
    expect(m.get('36069')).toBe(11);
    expect(db.any.mock.calls[0][1]).toEqual([1]);
  });
  test('listRecordsToLearn: состоявшиеся записи дня со списаниями и непривязанной услугой', async () => {
    await store.listRecordsToLearn(1, '2026-10-17', 15);
    const [sql, params] = db.any.mock.calls[0];
    expect(sql).toBe(store.RECORDS_TO_LEARN_SQL);
    expect(sql).toMatch(/r\.visit_date = \$2::date/);
    expect(sql).toMatch(/t\.type_id = 2 AND t\.deleted_at IS NULL/);
    expect(params).toEqual([1, '2026-10-17', 15]);
  });
  test('listWriteoffGapDays: дни с визитами, у которых ни одно списание не привязано к записи; числа приведены', async () => {
    db.any.mockResolvedValueOnce([{ day: '2026-10-08', visits: '9' }, { day: '2026-10-02', visits: '18' }]);
    const r = await store.listWriteoffGapDays(1, '2026-09-19', '2026-10-18');
    const [sql, params] = db.any.mock.calls[0];
    expect(sql).toBe(store.GAP_DAYS_SQL);
    expect(sql).toMatch(/HAVING bool_and\(NOT EXISTS/);
    expect(sql).toMatch(/t\.record_id = r\.yclients_record_id AND t\.type_id = 2 AND t\.deleted_at IS NULL/);
    expect(params).toEqual([1, '2026-09-19', '2026-10-18']);
    expect(r).toEqual([{ day: '2026-10-08', visits: 9 }, { day: '2026-10-02', visits: 18 }]);
  });
});

describe('loadPeriod', () => {
  test('собирает записи с consumables/payments, товары, карты, правила, настройки, бюджет, аппараты, мощность', async () => {
    db.any.mockImplementation(async (sql, params) => {
      if (/FROM records r/.test(sql)) return [{ record_id: '1', visit_date: '2026-09-10', staff_yc_id: '5', staff_name: 'A', seance_length: 3600,
        services: [{ id: 10, cost_to_pay: 1000 }], bonus_redeemed: '100' }];
      if (/FROM goods_transactions t WHERE t.salon_id = \$1 AND t.type_id = 2/.test(sql)) { expect(params[1]).toEqual([1]); return [{ record_id: '1', service_id: '10', good_id: '7', amount: '-1', cost: '50', cost_per_unit: '50' }]; }
      if (/FROM revenue_operations/.test(sql)) return [{ record_id: '1', amount: '1000', account_title: 'Расчетный счет', service_id: '10' }, { record_id: '1', amount: '200', account_title: 'Основная касса', service_id: null }];
      if (/FROM tech_cards/.test(sql)) return [{ id: 3, yc_card_id: '36', title: 'C', items: [{ good_id: 8, amount: 2 }], source: 'yclients' }];
      if (/FROM service_tech_cards/.test(sql)) return [{ service_yc_id: '10', staff_yc_id: null, tech_card_id: 3, source: 'learned' }];
      if (/type_id = 3/.test(sql)) { expect(new Set(params[1])).toEqual(new Set([7, 8])); return [{ good_id: '7', create_date: new Date('2026-09-01T10:00:00Z'), amount: '2', cost: '100', operation_unit_type: 1 }]; }
      if (/JOIN yclients_goods_catalog c ON c\.salon_id = \$1/.test(sql)) {
        expect(params[0]).toBe(1);
        expect(new Set(params[1])).toEqual(new Set([7, 8]));
        return [{ good_id: '7', title: 'G', unit_equals: '1', unit_actual_cost: '45' }];
      }
      if (/FROM goods_price_overrides/.test(sql)) return [{ good_id: '8', unit_price: '9' }];
      if (/FROM pay_schemes/.test(sql)) return [{ id: 1, title: 'Базовая', note: null, lines: [{ percent: 30, base: 'gross', payroll_multiplier: null, fixed_per_visit: 0, categories: [], services: [] }] }];
      if (/FROM pay_scheme_assignments/.test(sql)) return [{ id: 1, staff_yc_id: '5', scheme_id: 1, valid_from: null, valid_to: null, note: null }];
      if (/FROM fixed_costs/.test(sql)) return [{ id: 1, category: 'rent', amount_month: '1000', month_from: '2026-01-01', month_to: null }];
      if (/FROM equipment/.test(sql)) return [{ id: 1, name: 'L', purchase_price: '100', purchase_date: '2025-01-01', useful_life_months: 60, residual_pct: '0', maintenance_monthly: '0', service_ids: [10], is_active: true }];
      return [];
    });
    db.oneOrNone.mockImplementation(async (sql) => {
      if (/FROM economics_settings/.test(sql)) return { payroll_multiplier: '1.3', pay_base_includes_bonuses: false, allocation_driver: 'minutes', usn_rate: '15', acquiring: { 'Расчетный счет': 1.5 } };
      if (/FROM staff_schedule/.test(sql)) return { minutes: '58415' };
      return null;
    });
    const d = await store.loadPeriod(1, '2026-09-01', '2026-09-30');
    expect(d.records).toHaveLength(1);
    const r = d.records[0];
    expect(r.record_id).toBe(1); expect(r.staff_yc_id).toBe(5); expect(r.bonus_redeemed).toBe(100);
    expect(r.consumables).toEqual([{ good_id: 7, service_id: 10, amount: -1, cost: 50, cost_per_unit: 50, unit_equals: 1 }]);
    expect(r.payments).toEqual([{ amount: 1000, account_title: 'Расчетный счет', service_id: 10 }, { amount: 200, account_title: 'Основная касса', service_id: null }]);
    expect(d.receiptsByGood.get(7)).toHaveLength(1);
    expect(d.catalogByGood.get(7).unit_actual_cost).toBe(45);
    expect(d.overridesByGood.get(8).unit_price).toBe(9);
    expect(d.cards.get(3).title).toBe('C');
    expect(d.links[0].service_yc_id).toBe(10);
    expect(d.pay.schemes[0].lines[0].percent).toBe(30);
    expect(d.pay.assignments[0]).toEqual({ id: 1, staff_yc_id: 5, scheme_id: 1, valid_from: null, valid_to: null, note: null });
    expect(d.settings.payroll_multiplier).toBe(1.3);
    expect(d.settings.acquiring).toEqual({ 'Расчетный счет': 1.5 });
    expect(d.fixedCosts[0].amount_month).toBe(1000);
    expect(d.equipment[0].service_ids).toEqual([10]);
    expect(d.capacityMinutes).toBe(58415);
    // Все запросы скоупятся салоном: первый параметр — salon_id.
    for (const [, params] of [...db.any.mock.calls, ...db.oneOrNone.mock.calls]) expect(params[0]).toBe(1);
  });
  test('пустой период и нет настроек → дефолты и пустые коллекции, без запросов по id', async () => {
    db.any.mockResolvedValue([]); db.oneOrNone.mockResolvedValue(null);
    const d = await store.loadPeriod(1, '2026-09-01', '2026-09-30');
    expect(d.records).toEqual([]);
    expect(d.settings).toEqual(store.DEFAULT_SETTINGS);
    expect(d.capacityMinutes).toBe(0);
    expect(db.any.mock.calls.some(([sql]) => /FROM revenue_operations|type_id = 3/.test(sql))).toBe(false);
  });
  test('normSettings: мусор → дефолты, acquiring не разделяется с DEFAULT_SETTINGS', () => {
    const s = store.normSettings({ payroll_multiplier: null, allocation_driver: 'x', usn_rate: '6', acquiring: null });
    expect(s).toEqual({ ...store.DEFAULT_SETTINGS, usn_rate: 6 });
    expect(s.acquiring).not.toBe(store.DEFAULT_SETTINGS.acquiring);
    expect(store.normSettings({ usn_rate: '0' }).usn_rate).toBe(0);
  });
});

// ── Правки по ревью (19.10.2026) ────────────────────────────────────────────
describe('ревью: списания бонусов без наших отмен кэшбэка', () => {
  test('RECORDS_SQL: redemption с «отмена» в названии не считается списанием (как дашборд routes/api.js)', () => {
    expect(store.RECORDS_SQL).toMatch(/t\.type = 'redemption'\s+AND COALESCE\(t\.title, ''\) NOT ILIKE '%отмена%'/);
  });
});

describe('ревью: upsertCatalogGood не лезет в «Домашний уход»', () => {
  const G = { good_id: 7, title: 'Шприц', unit: 'уп.', service_unit: 'шт', unit_equals: 10, actual_cost: 100, unit_actual_cost: 10, stock: [] };
  test('новая строка вставляется архивной (is_archived TRUE), не попадает в выпадашку специалистов', async () => {
    await store.upsertCatalogGood(1, G);
    const [sql] = db.query.mock.calls[0];
    expect(sql).toMatch(/is_archived[\s\S]*VALUES[\s\S]*TRUE/);
  });
  test('на конфликте обновляются только экономические колонки: is_archived/category_*/last_seen_at не трогаются, title — только у строки без категории', async () => {
    await store.upsertCatalogGood(1, G);
    const [sql] = db.query.mock.calls[0];
    const upd = sql.split(/DO UPDATE SET/)[1];
    expect(upd).not.toMatch(/is_archived|category_id\s*=|category_title|last_seen_at/);
    expect(upd).toMatch(/title = CASE WHEN yclients_goods_catalog\.category_id IS NULL AND EXCLUDED\.title <> ''/);
    for (const c of ['unit', 'service_unit', 'unit_equals', 'actual_cost', 'unit_actual_cost', 'stock']) expect(upd).toMatch(new RegExp(`\\b${c} = EXCLUDED\\.${c}\\b`));
  });
});

describe('ревью: upsertGoodsTransaction защищён от порядка событий', () => {
  test('колонки перезаписываются только при входящем last_change_date >= сохранённого (NULL с любой стороны — обновлять)', async () => {
    await store.upsertGoodsTransaction(1, ROW, { status: 'update', source: 'reconcile' });
    const [sql] = db.query.mock.calls[0];
    expect(sql).toMatch(/EXCLUDED\.last_change_date IS NULL OR goods_transactions\.last_change_date IS NULL OR EXCLUDED\.last_change_date >= goods_transactions\.last_change_date/);
    expect(sql).toMatch(/amount = CASE WHEN \(/);
  });
  test('не-delete снимает deleted_at только при last_change_date строго новее удаления', async () => {
    await store.upsertGoodsTransaction(1, ROW, { status: 'update', source: 'reconcile' });
    const [sql] = db.query.mock.calls[0];
    expect(sql).not.toMatch(/deleted_at = NULL/);
    expect(sql).toMatch(/EXCLUDED\.last_change_date > GREATEST\(goods_transactions\.deleted_at, goods_transactions\.last_change_date\)/);
  });
  test('delete preserves fields and rejects an explicitly older timestamp within the salon', async () => {
    const row = { yclients_txn_id: 10, last_change_date: '2026-10-18T12:00:00Z' };
    const result = await store.upsertGoodsTransaction(2, row, { status: 'delete', source: 'webhook' });
    const [sql, params] = db.query.mock.calls[0];
    expect(params).toEqual([2, 10, row.last_change_date, null, 'webhook']);
    expect(sql).toMatch(/ON CONFLICT \(salon_id, yclients_txn_id\) DO UPDATE/);
    expect(sql).toMatch(/EXCLUDED.last_change_date IS NULL OR goods_transactions.last_change_date IS NULL\s+OR EXCLUDED.last_change_date >= goods_transactions.last_change_date/);
    const assignments = sql.split('DO UPDATE SET')[1].split('WHERE')[0];
    expect(assignments).not.toMatch(/\b(amount|cost|good_id|type_id|raw|source)\s*=/);
    expect(sql).not.toMatch(/DELETE FROM/);
    expect(result).toEqual({ deleted: false, row: null });
  });
});

describe('ревью: refreshLastReceipt', () => {
  test('приход без даты не побеждает датированный: ORDER BY create_date DESC NULLS LAST', async () => {
    await store.refreshLastReceipt(1, 7);
    const sel = db.oneOrNone.mock.calls.find(c => /FROM goods_transactions/.test(c[0]));
    expect(sel[0]).toMatch(/ORDER BY create_date DESC NULLS LAST/);
  });
  test('приход во флаконах без unit_equals → цена не пишется (null), а не цена флакона', async () => {
    db.oneOrNone
      .mockResolvedValueOnce({ unit_equals: null })
      .mockResolvedValueOnce({ create_date: '2026-10-18T12:10:00.000Z', amount: '1', cost: '26000', operation_unit_type: 1 });
    await store.refreshLastReceipt(1, 7);
    const upd = db.query.mock.calls.find(c => /UPDATE yclients_goods_catalog/.test(c[0]));
    expect(upd[1][2]).toBeNull();
  });
});

describe('второе ревью п.2: copyFixedCosts не дублирует строки, уже действующие в целевом месяце', () => {
  beforeEach(() => jest.clearAllMocks());
  test('from == to — 0 копий без запроса', async () => {
    expect(await store.copyFixedCosts(1, '2026-10-01', '2026-10-01')).toBe(0);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('SQL исключает строки, действующие в to (бессрочные и с month_to ≥ to)', async () => {
    db.query.mockResolvedValue({ rowCount: 2 });
    expect(await store.copyFixedCosts(1, '2026-09-01', '2026-10-01')).toBe(2);
    const sql = db.query.mock.calls[0][0].replace(/\s+/g, ' ');
    expect(sql).toMatch(/NOT \(\s*fc\.month_from <= \$3::date AND \(fc\.month_to IS NULL OR fc\.month_to >= \$3::date\)\s*\)/);
    expect(db.query.mock.calls[0][1]).toEqual([1, '2026-09-01', '2026-10-01']);
  });
});

describe('схемы оплаты: CRUD', () => {
  beforeEach(() => jest.clearAllMocks());
  test('insertPaySchemes пишет lines как jsonb и возвращает id', async () => {
    db.one.mockResolvedValue({ id: 12 });
    const lines = [{ percent: 15, base: 'gross', payroll_multiplier: null, fixed_per_visit: 0, categories: [1], services: [] }];
    const id = await store.insertPayScheme(1, { title: 'Инъекции', note: '', lines });
    expect(id).toBe(12);
    const [sql, params] = db.one.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO pay_schemes/); expect(sql).toMatch(/::jsonb/);
    expect(params).toEqual([1, 'Инъекции', '', JSON.stringify(lines)]);
  });
  test('deletePayScheme: назначена → "assigned" без DELETE; нет строки → "missing"; удалена → "deleted"', async () => {
    db.oneOrNone.mockResolvedValueOnce({ n: '2' });
    expect(await store.deletePayScheme(1, 5)).toBe('assigned');
    expect(db.query).not.toHaveBeenCalled();
    db.oneOrNone.mockResolvedValueOnce({ n: '0' }); db.query.mockResolvedValueOnce({ rowCount: 0 });
    expect(await store.deletePayScheme(1, 5)).toBe('missing');
    db.oneOrNone.mockResolvedValueOnce({ n: '0' }); db.query.mockResolvedValueOnce({ rowCount: 1 });
    expect(await store.deletePayScheme(1, 5)).toBe('deleted');
    expect(db.query.mock.calls[1][1]).toEqual([1, 5]);
  });
  test('paySchemeExists и назначения ограничены salon_id', async () => {
    db.oneOrNone.mockResolvedValue({ id: 3 });
    expect(await store.paySchemeExists(1, 3)).toBe(true);
    expect(db.oneOrNone.mock.calls[0][1]).toEqual([1, 3]);
    db.one.mockResolvedValue({ id: 9 });
    const id = await store.insertPayAssignment(1, { staff_yc_id: 5, scheme_id: 3, valid_from: '2026-02-01', valid_to: null, note: '' });
    expect(id).toBe(9);
    expect(db.one.mock.calls[0][1]).toEqual([1, 5, 3, '2026-02-01', null, '']);
    db.query.mockResolvedValue({ rowCount: 1 });
    expect(await store.deletePayAssignment(1, 9)).toBe(true);
    expect(db.query.mock.calls[0][1]).toEqual([1, 9]);
  });
});

test('short goods tombstone forwards preserved stored row and stable deletion timestamp to stock', async () => {
  const stored = { ...ROW, last_change_date: '2026-10-19T10:00:00Z', deleted_at: '2026-10-19T11:00:00Z' };
  db.query.mockResolvedValueOnce({ rows: [stored], rowCount: 1 });
  const result = await store.upsertGoodsTransaction(2, { yclients_txn_id: 10 }, { status: 'delete', source: 'webhook' });
  expect(result.row).toEqual(stored);
  expect(result.deleted).toBe(true);
  expect(require('./services/stock/ledger').ingestMirrored).toHaveBeenCalledWith(2, stored,
    { status: 'delete', source: 'webhook', deletedAt: stored.deleted_at });
});

test('unknown delete persists a zero deleted marker; undated/older creates cannot clear the deletion barrier', async () => {
  await store.upsertGoodsTransaction(2, { yclients_txn_id: 77, last_change_date: '2026-11-27T09:00:00Z' }, { status: 'delete', source: 'webhook' });
  const [tombstoneSql, params] = db.query.mock.calls[0];
  expect(tombstoneSql).toContain('(salon_id, yclients_txn_id, amount, deleted_at, last_change_date, source, raw)');
  expect(tombstoneSql).toContain('VALUES ($1, $2, 0, COALESCE($4::timestamptz, $3::timestamptz, NOW())');
  expect(tombstoneSql).toContain('"_tombstone":true');
  expect(params.slice(0, 3)).toEqual([2, 77, '2026-11-27T09:00:00Z']);
  await store.upsertGoodsTransaction(2, { ...ROW, yclients_txn_id: 77 }, { status: 'create', source: 'webhook' });
  const [createSql] = db.query.mock.calls[1];
  expect(createSql).toContain('last_change_date = CASE WHEN goods_transactions.deleted_at IS NOT NULL AND EXCLUDED.last_change_date IS NULL THEN goods_transactions.last_change_date');
  expect(createSql).toContain('WHEN EXCLUDED.last_change_date > GREATEST(goods_transactions.deleted_at, goods_transactions.last_change_date) THEN NULL');
  expect(createSql).toContain('ELSE goods_transactions.deleted_at END');
});
