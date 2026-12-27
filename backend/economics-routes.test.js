jest.mock('./services/economics/catalog', () => ({ loadCatalog: jest.fn() }));
const { loadCatalog } = require('./services/economics/catalog');
'use strict';
// Роутер тянет store → db, report → yclients, логгер, middleware/auth: всё мокаем.
jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() }, pool: {} }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycGetServiceMeta: jest.fn(), ycGetServiceCatalog: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./middleware/auth', () => ({
  // user подставляет тест через req.__user (JWT здесь не проверяем — это дело middleware/auth)
  auth: (req, res, next) => { req.user = req.__user; next(); },
  requireRole: (...roles) => (req, res, next) => (roles.includes(req.user && req.user.role) ? next() : res.status(403).json({ error: 'Нет доступа' })),
}));
jest.mock('./services/economics/store', () => ({
  listPaySchemes: jest.fn(), listPayAssignments: jest.fn(), paySchemeExists: jest.fn(), insertPayScheme: jest.fn(), updatePayScheme: jest.fn(), deletePayScheme: jest.fn(),
  insertPayAssignment: jest.fn(), updatePayAssignment: jest.fn(), deletePayAssignment: jest.fn(),
  getSettings: jest.fn(), saveSettings: jest.fn(), listAccounts: jest.fn(), setPriceOverride: jest.fn(),
  insertManualCard: jest.fn(), updateManualCard: jest.fn(), deleteManualCard: jest.fn(), techCardExists: jest.fn(),
  upsertServiceTechCard: jest.fn(), clearServiceTechCard: jest.fn(), listGoods: jest.fn(), listReceipts: jest.fn(), listTechCards: jest.fn(), listCardBindingServices: jest.fn(), localCardServiceExists: jest.fn(),
  listFixedCosts: jest.fn(), insertFixedCost: jest.fn(), updateFixedCost: jest.fn(), deleteFixedCost: jest.fn(), copyFixedCosts: jest.fn(),
  listEquipment: jest.fn(), insertEquipment: jest.fn(), updateEquipment: jest.fn(), deleteEquipment: jest.fn(),
  listDictionaryStaff: jest.fn(), listRecentServices: jest.fn(),
}));
jest.mock('./services/economics/report', () => ({ buildReport: jest.fn(), serviceDetail: jest.fn(), coverage: jest.fn(), invalidate: jest.fn() }));
jest.mock('./services/economics/abonements', () => ({ syncPeriod: jest.fn() }));
jest.mock('./services/economics/sync', () => ({ isRunning: jest.fn(() => false), runNightly: jest.fn(), syncTechCards: jest.fn(), lookupTechCardForService: jest.fn(),
  runExclusive: jest.fn(async (sid, fn) => fn()) }));

const store = require('./services/economics/store');
const report = require('./services/economics/report');
const sync = require('./services/economics/sync');
const abonements = require('./services/economics/abonements');
const router = require('./routes/economics');
const { parsePayScheme, parsePayAssignment, parseSettings, parsePriceBody, parseManualCard, parsePeriodDays, parseFixedCost, parseEquipment, parseMonth } = router;

// Прогон запроса через настоящий router без HTTP.
function call(method, url, { user = { role: 'owner', salonId: 1, userId: 9 }, body, query } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    const req = { method, url, headers: {}, body, query: query || {}, __user: user };
    router.handle(req, res, () => resolve({ status: 404, body: null }));
  });
}

describe('parsePayScheme', () => {
  const line = { percent: 15, base: 'gross', payrollMultiplier: null, fixedPerVisit: 0, categories: [100, 101], services: [] };
  const ok = { title: ' Инъекции ', note: 'n', lines: [line, { ...line, categories: [], services: [10, '11', 10], base: 'net_of_materials', payrollMultiplier: '1.494', fixedPerVisit: '' }] };
  test('валидное тело: trim названия, дедуп id, числа из строк, пустой мульт → null', () => {
    expect(parsePayScheme(ok).value).toEqual({ title: 'Инъекции', note: 'n', lines: [
      { percent: 15, base: 'gross', payroll_multiplier: null, fixed_per_visit: 0, categories: [100, 101], services: [] },
      { percent: 15, base: 'net_of_materials', payroll_multiplier: 1.494, fixed_per_visit: 0, categories: [], services: [10, 11] },
    ] });
  });
  test('ошибки', () => {
    expect(parsePayScheme({ ...ok, title: '' }).error).toMatch(/назван/i);
    expect(parsePayScheme({ ...ok, title: { toString: null } }).error).toMatch(/назван/i);
    expect(parsePayScheme({ ...ok, title: 'x'.repeat(121) }).error).toMatch(/назван/i);
    expect(parsePayScheme({ ...ok, lines: [] }).error).toMatch(/лини/i);
    expect(parsePayScheme({ ...ok, lines: 'x' }).error).toMatch(/лини/i);
    expect(parsePayScheme({ ...ok, lines: Array.from({ length: 51 }, () => line) }).error).toMatch(/1–50/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, percent: 101 }] }).error).toMatch(/Линия 1: процент/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, percent: '' }] }).error).toMatch(/процент/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, base: 'net' }] }).error).toMatch(/база/i);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, payrollMultiplier: 0.9 }] }).error).toMatch(/ФОТ/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, payrollMultiplier: 'x' }] }).error).toMatch(/ФОТ/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, fixedPerVisit: -1 }] }).error).toMatch(/фикс/i);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, categories: 'x' }] }).error).toMatch(/категории — список/i);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, services: [0] }] }).error).toMatch(/услуги/i);
    expect(parsePayScheme({ ...ok, lines: [line, { ...line, categories: [101] }] }).error).toMatch(/Категория #101 стоит в линиях 1 и 2/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, categories: [], services: [5] }, { ...line, categories: [], services: [5] }] }).error).toMatch(/Услуга #5/);
    expect(parsePayScheme({ ...ok, lines: [{ ...line, categories: [] }, { ...line, categories: [] }] }).error).toMatch(/остальные услуги/);
  });
  test('услуга в одной линии и её категория в другой — законно; заметка режется до 500', () => {
    const r = parsePayScheme({ title: 't', note: 'я'.repeat(600), lines: [{ ...line, categories: [100] }, { ...line, categories: [], services: [7] }] });
    expect(r.error).toBeUndefined();
    expect(r.value.note).toHaveLength(500);
  });
  test('явные линии услуг и товаров сохраняются с разными целями и режимами', () => {
    const result = parsePayScheme({ title: 'Схема', lines: [
      { itemType: 'service', payType: 'percent', percent: '15', base: 'net_of_materials', services: [7] },
      { itemType: 'goods', payType: 'fixed', fixedPerUnit: '120.5', goods: [7, '7'], goodsCategories: [11], payrollMultiplier: '1.2' },
    ] });
    expect(result.value.lines).toEqual([
      { item_type: 'service', pay_type: 'percent', percent: 15, fixed_per_unit: 0, base: 'net_of_materials', payroll_multiplier: null, services: [7], categories: [] },
      { item_type: 'goods', pay_type: 'fixed', percent: 0, fixed_per_unit: 120.5, base: 'gross', payroll_multiplier: 1.2, goods: [7], goods_categories: [11] },
    ]);
  });
  test.each([
    [{ goods: [1] }, /тип позиции/],
    [{ goodsCategories: [1], itemType: 'goods' }, /тип оплаты/],
    [{ itemType: 'other', payType: 'percent' }, /тип позиции/],
    [{ itemType: 'service', payType: 'mixed' }, /тип оплаты/],
    [{ itemType: 'service', payType: 'fixed', fixedPerUnit: 10 }, /процент или фикс/],
    [{ itemType: 'service', payType: 'percent', fixedPerUnit: 10 }, /процент или фикс/],
    [{ itemType: 'service', payType: 'percent', fixedPerVisit: 10 }, /за единицу/],
    [{ itemType: 'service', payType: 'fixed', percent: 0, fixedPerUnit: true }, /фикс за единицу/],
    [{ itemType: 'service', payType: 'percent', goods: [1] }, /разных линиях/],
    [{ itemType: 'goods', payType: 'percent', services: [1] }, /разных линиях/],
    [{ itemType: 'goods', payType: 'percent', goodsCategories: [0] }, /категории товаров/],
    [{ itemType: 'goods', payType: 'percent', base: 'net_of_materials' }, /база для товаров/],
  ])('отклоняет некорректную явную линию %#', (newLine, error) => {
    expect(parsePayScheme({ title: 'Схема', lines: [{ percent: 15, base: 'gross', ...newLine }] }).error).toMatch(error);
  });
  test('старый формат по-прежнему принимает связку процента и фикса за визит', () => {
    const result = parsePayScheme({ title: 'Схема', lines: [{ ...line, fixedPerVisit: 120 }] });
    expect(result.value.lines).toEqual([
      { percent: 15, fixed_per_visit: 120, base: 'gross', payroll_multiplier: null, categories: [100, 101], services: [] },
    ]);
  });
});

describe('POST /payroll-sync', () => {
  const { db } = require('./db');
  const salon = { id: 1, yclients_company_id: '1' };

  beforeEach(() => {
    jest.clearAllMocks();
    db.oneOrNone.mockResolvedValue(salon);
  });

  test.each(['specialist', 'admin_cashier'])('роль %s получает 403 до загрузки салона', async (role) => {
    const result = await call('POST', '/payroll-sync', { user: { role, salonId: 1 }, body: { month: '2028-02' } });
    expect(result.status).toBe(403);
    expect(db.oneOrNone).not.toHaveBeenCalled();
    expect(abonements.syncPeriod).not.toHaveBeenCalled();
  });

  test.each([undefined, '2028-13', '2028-02-01', '0000-02', ['2028-02'], { toString: null }].map(month => [month]))('отклоняет некорректный месяц %#', async (month) => {
    const result = await call('POST', '/payroll-sync', { body: { month } });
    expect(result.status).toBe(400);
    expect(db.oneOrNone).not.toHaveBeenCalled();
    expect(sync.runExclusive).not.toHaveBeenCalled();
  });

  test.each(['owner', 'admin'])('роль %s синхронизирует месяц для салона из токена', async (role) => {
    const stats = { processed: 2, remaining: 1 };
    abonements.syncPeriod.mockResolvedValueOnce(stats);
    const result = await call('POST', '/payroll-sync', { user: { role, salonId: 1 }, body: { month: '2028-02', salonId: 999 } });
    expect(result).toEqual({ status: 200, body: { ...stats, refreshBefore: expect.any(String) } });
    expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('FROM salons WHERE id=$1'), [1]);
    expect(sync.runExclusive).toHaveBeenCalledWith(1, expect.any(Function));
    expect(abonements.syncPeriod).toHaveBeenCalledWith(salon, '2028-02-01', '2028-02-29', { limit: 20, refreshBefore: result.body.refreshBefore });
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });

  test('continuation preserves a stable refresh cutoff and rejects invalid/future tokens', async () => {
    const refreshBefore='2020-01-01T00:00:00.000Z';
    abonements.syncPeriod.mockResolvedValueOnce({complete:false,pending:2,processed:20,failed:0});
    const result=await call('POST','/payroll-sync',{body:{month:'2028-02',refreshBefore}});
    expect(result.body.refreshBefore).toBe(refreshBefore);
    expect(abonements.syncPeriod).toHaveBeenLastCalledWith(salon,'2028-02-01','2028-02-29',{limit:20,refreshBefore});
    for(const bad of [[],{},'not-a-date','9999-01-01T00:00:00.000Z']) {
      expect((await call('POST','/payroll-sync',{body:{month:'2028-02',refreshBefore:bad}})).status).toBe(400);
    }
  });

  test('занятая синхронизация возвращает 409 до импорта', async () => {
    sync.runExclusive.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'BUSY' }));
    const result = await call('POST', '/payroll-sync', { body: { month: '2028-02' } });
    expect(result.status).toBe(409);
    expect(abonements.syncPeriod).not.toHaveBeenCalled();
    expect(report.invalidate).not.toHaveBeenCalled();
  });

  test('ошибка источника возвращает 502 со стандартным сообщением', async () => {
    abonements.syncPeriod.mockRejectedValueOnce(new Error('synthetic upstream text'));
    const result = await call('POST', '/payroll-sync', { body: { month: '2028-02' } });
    expect(result).toEqual({ status: 502, body: { error: 'Не удалось обновить данные абонементов. Повторите позже.' } });
    expect(report.invalidate).not.toHaveBeenCalled();
  });
});

describe('parsePayAssignment', () => {
  const ok = { staffYcId: 5, schemeId: 3, validFrom: '2026-02-01', validTo: null, note: '' };
  test('валидное тело', () => {
    expect(parsePayAssignment(ok).value).toEqual({ staff_yc_id: 5, scheme_id: 3, valid_from: '2026-02-01', valid_to: null, note: '' });
    expect(parsePayAssignment({ staffYcId: '5', schemeId: '3' }).value).toEqual({ staff_yc_id: 5, scheme_id: 3, valid_from: null, valid_to: null, note: '' });
  });
  test('ошибки', () => {
    expect(parsePayAssignment({ ...ok, staffYcId: null }).error).toMatch(/сотрудник/i);
    expect(parsePayAssignment({ ...ok, staffYcId: 'abc' }).error).toMatch(/сотрудник/i);
    expect(parsePayAssignment({ ...ok, schemeId: 0 }).error).toMatch(/схем/i);
    expect(parsePayAssignment({ ...ok, validFrom: '2026-02-30' }).error).toMatch(/дат/i);
    expect(parsePayAssignment({ ...ok, validFrom: '2026-05-01', validTo: '2026-04-01' }).error).toMatch(/период/i);
  });
});

describe('parseSettings', () => {
  test('множитель 1–3, драйвер из списка, УСН 0–50, эквайринг {касса: 0–10}', () => {
    const r = parseSettings({ payrollMultiplier: 1.494, payBaseIncludesBonuses: true, allocationDriver: 'visits', usnRate: 15, acquiring: { 'Расчетный счет': 1.5, 'Основная касса': 0 } });
    expect(r.value).toEqual({ payroll_multiplier: 1.494, pay_base_includes_bonuses: true, allocation_driver: 'visits', usn_rate: 15, acquiring: { 'Расчетный счет': 1.5, 'Основная касса': 0 } });
    expect(parseSettings({ payrollMultiplier: 0.5, allocationDriver: 'minutes' }).error).toBeTruthy();
    expect(parseSettings({ payrollMultiplier: 1.3, allocationDriver: 'revenue' }).error).toBeTruthy();
    expect(parseSettings({ payrollMultiplier: 1.3, allocationDriver: 'minutes', usnRate: 15, acquiring: { X: 11 } }).error).toBeTruthy();
    expect(parseSettings({ payrollMultiplier: 1.3, allocationDriver: 'minutes', usnRate: 15, acquiring: [] }).error).toBeTruthy();
    expect(parseSettings({ payrollMultiplier: 1.3, allocationDriver: 'minutes', usnRate: 60 }).error).toBeTruthy();
    expect(parseSettings({ payrollMultiplier: 1.3, allocationDriver: 'minutes', usnRate: null }).error).toBeTruthy();
  });
});

describe('parsePriceBody / parseManualCard / parsePeriodDays', () => {
  test('цена: число > 0 или null (снять)', () => {
    expect(parsePriceBody({ unitPrice: '12.5' }).value).toBe(12.5);
    expect(parsePriceBody({ unitPrice: null }).value).toBeNull();
    expect(parsePriceBody({ unitPrice: -1 }).error).toBeTruthy();
    expect(parsePriceBody({}).error).toBeTruthy();
  });
  test('ручная норма: название и ≥1 позиция с целым good_id и amount > 0', () => {
    expect(parseManualCard({ title: 'Норма', items: [{ goodId: 7, amount: 2, unit: 'мл' }] }).value).toEqual({ title: 'Норма', items: [{ good_id: 7, amount: 2, unit: 'мл', price_at_sync: null, title: null }] });
    expect(parseManualCard({ title: '', items: [] }).error).toBeTruthy();
    expect(parseManualCard({ title: 'X', items: [{ goodId: 'a', amount: 1 }] }).error).toBeTruthy();
    expect(parseManualCard({ title: 'X', items: [{ goodId: 1, amount: 0 }] }).error).toBeTruthy();
  });
  test('период ≤ 731 дня', () => {
    expect(parsePeriodDays('2026-01-01', '2026-01-31')).toBe(31);
    expect(parsePeriodDays('2024-01-01', '2026-12-31')).toBeGreaterThan(731);
  });
});

describe('роутер без HTTP', () => {
  beforeEach(() => { jest.clearAllMocks(); sync.isRunning.mockReturnValue(false); });

  test.each(['specialist', 'admin_cashier', 'unknown'])('%s получает 403, store не вызывается', async (role) => {
    const r = await call('GET', '/pay-schemes', { user: { role, salonId: 1 } });
    expect(r.status).toBe(403);
    expect(store.listPaySchemes).not.toHaveBeenCalled();
  });

  test.each(['owner', 'admin'])('GET /pay-schemes: %s, схемы и назначения по salonId из токена', async (role) => {
    store.listPaySchemes.mockResolvedValue([{ id: 1, title: 'A', note: null, lines: [] }, { id: 2, title: 'B', note: null, lines: [] }]);
    store.listPayAssignments.mockResolvedValue([{ id: 7, staff_yc_id: 5, scheme_id: 1 }, { id: 8, staff_yc_id: 6, scheme_id: 1 }, { id: 9, staff_yc_id: 5, scheme_id: 1 }]);
    const r = await call('GET', '/pay-schemes', { user: { role, salonId: 1, userId: 9 }, query: { salonId: 999 } });
    expect(r.status).toBe(200);
    expect(store.listPaySchemes).toHaveBeenCalledWith(1);
    expect(r.body.schemes.map(s => s.assigned)).toEqual([[5, 6], []]);
    expect(r.body.assignments).toHaveLength(3);
  });

  test('PUT /settings с мусором — 400, ничего не пишется и кэш не сбрасывается', async () => {
    const r = await call('PUT', '/settings', { body: { payrollMultiplier: 9, allocationDriver: 'minutes' } });
    expect(r.status).toBe(400);
    expect(store.saveSettings).not.toHaveBeenCalled();
    expect(report.invalidate).not.toHaveBeenCalled();
  });

  test('PUT /settings валидный — пишет и сбрасывает кэш отчёта', async () => {
    store.saveSettings.mockResolvedValue();
    const r = await call('PUT', '/settings', { body: { payrollMultiplier: 1.3, allocationDriver: 'minutes' } });
    expect(r.status).toBe(200);
    expect(store.saveSettings).toHaveBeenCalledWith(1, expect.objectContaining({ payroll_multiplier: 1.3 }));
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });

  test('POST /pay-schemes создаёт и сбрасывает кэш; мусор — 400 без записи', async () => {
    store.insertPayScheme.mockResolvedValue(7);
    const body = { title: 'A', lines: [{ percent: 30, base: 'gross', categories: [1] }] };
    const r = await call('POST', '/pay-schemes', { body });
    expect(r).toEqual({ status: 200, body: { id: 7 } });
    expect(store.insertPayScheme).toHaveBeenCalledWith(1, expect.objectContaining({ title: 'A' }));
    expect(report.invalidate).toHaveBeenCalledWith(1);
    report.invalidate.mockClear();
    expect((await call('POST', '/pay-schemes', { body: { title: 'A', lines: [] } })).status).toBe(400);
    expect(report.invalidate).not.toHaveBeenCalled();
  });

  test('DELETE /pay-schemes: назначена → 409, нет → 404, удалена → 200 + сброс кэша', async () => {
    store.deletePayScheme.mockResolvedValueOnce('assigned');
    const a = await call('DELETE', '/pay-schemes/5');
    expect(a.status).toBe(409); expect(a.body.error).toMatch(/назначен/i);
    store.deletePayScheme.mockResolvedValueOnce('missing');
    expect((await call('DELETE', '/pay-schemes/5')).status).toBe(404);
    expect(report.invalidate).not.toHaveBeenCalled();
    store.deletePayScheme.mockResolvedValueOnce('deleted');
    expect((await call('DELETE', '/pay-schemes/5')).status).toBe(200);
    expect(store.deletePayScheme).toHaveBeenCalledWith(1, 5);
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });

  test('POST /pay-assignments: чужая схема — 400; пересечение периода — 400 с номером; иначе insert', async () => {
    const body = { staffYcId: 5, schemeId: 3, validFrom: '2026-06-01', validTo: null };
    store.paySchemeExists.mockResolvedValue(false);
    expect((await call('POST', '/pay-assignments', { body })).status).toBe(400);
    expect(store.insertPayAssignment).not.toHaveBeenCalled();
    store.paySchemeExists.mockResolvedValue(true);
    store.listPayAssignments.mockResolvedValue([{ id: 11, staff_yc_id: 5, scheme_id: 2, valid_from: '2026-01-01', valid_to: '2026-06-30' }]);
    const clash = await call('POST', '/pay-assignments', { body });
    expect(clash.status).toBe(400); expect(clash.body.error).toMatch(/пересека/i);
    expect(store.insertPayAssignment).not.toHaveBeenCalled();
    store.listPayAssignments.mockResolvedValue([{ id: 11, staff_yc_id: 5, scheme_id: 2, valid_from: '2026-01-01', valid_to: '2026-05-31' }]);
    store.insertPayAssignment.mockResolvedValue(12);
    const ok = await call('POST', '/pay-assignments', { body });
    expect(ok).toEqual({ status: 200, body: { id: 12 } });
    expect(store.insertPayAssignment).toHaveBeenCalledWith(1, { staff_yc_id: 5, scheme_id: 3, valid_from: '2026-06-01', valid_to: null, note: '' });
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });

  test('PUT /pay-assignments/:id исключает саму строку из проверки пересечения; чужой id — 404', async () => {
    store.paySchemeExists.mockResolvedValue(true);
    store.listPayAssignments.mockResolvedValue([{ id: 11, staff_yc_id: 5, scheme_id: 2, valid_from: '2026-01-01', valid_to: null }]);
    store.updatePayAssignment.mockResolvedValue(true);
    const r = await call('PUT', '/pay-assignments/11', { body: { staffYcId: 5, schemeId: 2, validFrom: '2026-02-01' } });
    expect(r.status).toBe(200);
    expect(store.updatePayAssignment).toHaveBeenCalledWith(1, 11, expect.objectContaining({ valid_from: '2026-02-01' }));
    store.updatePayAssignment.mockResolvedValue(false);
    store.listPayAssignments.mockResolvedValue([]); // иначе бессрочный кандидат пересёкся бы со строкой 11 и дал 400 раньше 404
    expect((await call('PUT', '/pay-assignments/99', { body: { staffYcId: 5, schemeId: 2 } })).status).toBe(404);
  });

  test('нечисловой :id не попадает в обработчик (404)', async () => {
    const r = await call('DELETE', '/pay-schemes/abc');
    expect(r.status).toBe(404);
    expect(store.deletePayScheme).not.toHaveBeenCalled();
  });

  test('/services: период больше 731 дня — 400, отчёт не строится', async () => {
    const r = await call('GET', '/services', { query: { from: '2024-01-01', to: '2026-12-31' } });
    expect(r.status).toBe(400);
    expect(report.buildReport).not.toHaveBeenCalled();
  });

  test('привязка техкарты: чужая/несуществующая карта — 400; manual-источник при успехе', async () => {
    store.techCardExists.mockResolvedValue(false);
    expect((await call('PUT', '/services/10/tech-card', { body: { techCardId: 5 } })).status).toBe(400);
    store.techCardExists.mockResolvedValue(true);
    const r = await call('PUT', '/services/10/tech-card', { body: { techCardId: 5, staffYcId: 3 } });
    expect(r.status).toBe(200);
    expect(store.upsertServiceTechCard).toHaveBeenCalledWith(1, { serviceYcId: 10, staffYcId: 3, techCardId: 5, source: 'manual' });
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });

  test('local technical-card binding uses a separate signed ID and checks salon ownership', async () => {
    store.techCardExists.mockResolvedValue(true);
    store.localCardServiceExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const bind = () => call('PUT','/services/-10/tech-card',{body:{techCardId:5}});
    expect((await bind()).status).toBe(400);
    expect((await bind()).status).toBe(200);
    expect(store.localCardServiceExists).toHaveBeenCalledWith(1,10);
    expect(store.upsertServiceTechCard).toHaveBeenCalledWith(1,{serviceYcId:-10,staffYcId:null,techCardId:5,source:'manual'});
    const removed = await call('DELETE','/services/-10/tech-card');
    expect(removed.status).toBe(200);
    expect(store.clearServiceTechCard).toHaveBeenCalledWith(1,-10,null);
  });
  test('PUT /goods/:id/price: невалидная цена — 400; null снимает', async () => {
    expect((await call('PUT', '/goods/7/price', { body: { unitPrice: -5 } })).status).toBe(400);
    const r = await call('PUT', '/goods/7/price', { body: { unitPrice: null } });
    expect(r.status).toBe(200);
    expect(store.setPriceOverride).toHaveBeenCalledWith(1, 7, null, undefined, 9);
  });

  test('POST /sync: идёт другой прогон — 409', async () => {
    sync.isRunning.mockReturnValue(true);
    expect((await call('POST', '/sync')).status).toBe(409);
    expect(sync.runNightly).not.toHaveBeenCalled();
  });
});

describe('parseFixedCost', () => {
  test('категория из списка, сумма ≥ 0, месяцы YYYY-MM → первое число', () => {
    expect(parseFixedCost({ category: 'rent', title: 'Аренда', amountMonth: 300000, monthFrom: '2026-01', monthTo: null }).value)
      .toEqual({ category: 'rent', title: 'Аренда', amount_month: 300000, month_from: '2026-01-01', month_to: null, note: '' });
    expect(parseFixedCost({ category: 'x', amountMonth: 1, monthFrom: '2026-01' }).error).toMatch(/категори/i);
    expect(parseFixedCost({ category: 'rent', amountMonth: -1, monthFrom: '2026-01' }).error).toMatch(/сумм/i);
    expect(parseFixedCost({ category: 'rent', amountMonth: '', monthFrom: '2026-01' }).error).toMatch(/сумм/i);
    expect(parseFixedCost({ category: 'rent', amountMonth: 1, monthFrom: '2026-13' }).error).toMatch(/месяц/i);
    expect(parseFixedCost({ category: 'rent', amountMonth: 1, monthFrom: '2026-05', monthTo: '2026-04' }).error).toMatch(/период/i);
  });
});
describe('parseEquipment', () => {
  test('название, цена ≥ 0, срок 1–240, остаточная 0–100, ТО ≥ 0, service_ids — целые', () => {
    expect(parseEquipment({ name: 'Lumecca', purchasePrice: 5050000, purchaseDate: '2025-01-15', usefulLifeMonths: 60, residualPct: 10, maintenanceMonthly: 20000, serviceIds: [1, '2'], isActive: true }).value)
      .toEqual({ name: 'Lumecca', purchase_price: 5050000, purchase_date: '2025-01-15', useful_life_months: 60, residual_pct: 10, maintenance_monthly: 20000, service_ids: [1, 2], is_active: true, note: '' });
    expect(parseEquipment({ name: '', purchasePrice: 1 }).error).toBeTruthy();
    expect(parseEquipment({ name: 'X', purchasePrice: 1, usefulLifeMonths: 0 }).error).toBeTruthy();
    expect(parseEquipment({ name: 'X', purchasePrice: 1, serviceIds: ['a'] }).error).toBeTruthy();
    expect(parseEquipment({ name: 'X', purchasePrice: 1, purchaseDate: '2025-02-30' }).error).toBeTruthy();
    expect(parseEquipment({ name: 'X', purchasePrice: '' }).error).toBeTruthy();
  });
});
test('parseMonth', () => { expect(parseMonth('2026-09')).toBe('2026-09-01'); expect(parseMonth('2026-9')).toBeNull(); });

describe('fixed-costs / equipment ручки', () => {
  beforeEach(() => jest.clearAllMocks());
  const fc = { category: 'rent', amountMonth: 100, monthFrom: '2026-01' };
  test.each(['specialist', 'admin_cashier'])('%s — 403', async (role) => {
    expect((await call('GET', '/fixed-costs', { user: { role, salonId: 1 } })).status).toBe(403);
    expect((await call('GET', '/equipment', { user: { role, salonId: 1 } })).status).toBe(403);
  });
  test('POST fixed-costs: 400 на мусор, 200 + invalidate', async () => {
    expect((await call('POST', '/fixed-costs', { body: { category: 'zzz' } })).status).toBe(400);
    store.insertFixedCost.mockResolvedValue(7);
    const r = await call('POST', '/fixed-costs', { body: fc });
    expect(r.body).toEqual({ id: 7 });
    expect(store.insertFixedCost.mock.calls[0][0]).toBe(1);
    expect(report.invalidate).toHaveBeenCalledWith(1);
  });
  test('PUT/DELETE: 404 если нет строки; нецифровой id не матчится', async () => {
    store.updateFixedCost.mockResolvedValue(false);
    expect((await call('PUT', '/fixed-costs/5', { body: fc })).status).toBe(404);
    store.deleteFixedCost.mockResolvedValue(true);
    expect((await call('DELETE', '/fixed-costs/5')).status).toBe(200);
    expect((await call('DELETE', '/fixed-costs/abc')).status).toBe(404);
    expect(store.deleteFixedCost).toHaveBeenCalledWith(1, 5);
  });
  test('POST /fixed-costs/copy: статический путь, from/to обязательны', async () => {
    expect((await call('POST', '/fixed-costs/copy', { query: { from: '2026-09' } })).status).toBe(400);
    store.copyFixedCosts.mockResolvedValue(3);
    const r = await call('POST', '/fixed-costs/copy', { query: { from: '2026-09', to: '2026-10' } });
    expect(r.body).toEqual({ copied: 3 });
    expect(store.copyFixedCosts).toHaveBeenCalledWith(1, '2026-09-01', '2026-10-01');
  });
  test('GET /equipment: добавляет monthly; /equipment/seed — до :id', async () => {
    store.listEquipment.mockResolvedValue([{ id: 1, purchase_price: 6000, residual_pct: 0, useful_life_months: 60, maintenance_monthly: 10 }]);
    const r = await call('GET', '/equipment');
    expect(r.body.rows[0].monthly).toEqual({ depreciation: 100, maintenance: 10, total: 110 });
    const s = await call('GET', '/equipment/seed');
    expect(s.body.seed.length).toBe(10);
  });
  test('POST equipment: 400 / 200', async () => {
    expect((await call('POST', '/equipment', { body: { name: '' } })).status).toBe(400);
    store.insertEquipment.mockResolvedValue(2);
    expect((await call('POST', '/equipment', { body: { name: 'A', purchasePrice: 10 } })).body).toEqual({ id: 2 });
  });
});

describe('второе ревью', () => {
  const { db } = require('./db');
  const yc = require('./services/yclients');
  beforeEach(() => { jest.clearAllMocks(); sync.isRunning.mockReturnValue(false); db.oneOrNone.mockResolvedValue({ id: 1, yclients_company_id: '1' }); });

  test('п.1: огромный period — 400 на /services, /services/:id, /coverage (без падения процесса)', async () => {
    for (const url of ['/services', '/services/10', '/coverage']) {
      const r = await call('GET', url, { query: { period: '99999999999999999' } });
      expect(r.status).toBe(400);
    }
    expect(report.buildReport).not.toHaveBeenCalled();
    expect(report.serviceDetail).not.toHaveBeenCalled();
    expect(report.coverage).not.toHaveBeenCalled();
  });
  test('п.10: экономика принимает period=day (значение дашборда)', async () => {
    report.buildReport.mockResolvedValue({ byService: [], byServiceStaff: [], summary: {}, settings: {} });
    const r = await call('GET', '/services', { query: { period: 'day' } });
    expect(r.status).toBe(200);
    expect(r.body.from).toBe(r.body.to);
  });
  test('п.2: копирование месяца в самого себя — 400, store не зовётся', async () => {
    const r = await call('POST', '/fixed-costs/copy', { query: { from: '2026-10', to: '2026-10' } });
    expect(r.status).toBe(400);
    expect(store.copyFixedCosts).not.toHaveBeenCalled();
  });
  test('п.4: импорт техкарт идёт под общей занятостью салона; занято — 409', async () => {
    sync.syncTechCards.mockResolvedValue({ cards: 3 });
    const ok = await call('POST', '/tech-cards/sync');
    expect(ok.status).toBe(200);
    expect(sync.runExclusive).toHaveBeenCalledWith(1, expect.any(Function));
    sync.runExclusive.mockRejectedValueOnce(Object.assign(new Error('синк уже идёт'), { code: 'BUSY' }));
    const busy = await call('POST', '/tech-cards/sync');
    expect(busy.status).toBe(409);
  });
  test('п.6: отвязка — явный DELETE, снимает только ручную; ответ говорит, было ли что снимать', async () => {
    store.clearServiceTechCard.mockResolvedValueOnce(1);
    const r = await call('DELETE', '/services/10/tech-card', { query: { staffYcId: '3' } });
    expect(r).toEqual({ status: 200, body: { ok: true, removed: 1 } });
    expect(store.clearServiceTechCard).toHaveBeenCalledWith(1, 10, 3);
    expect(report.invalidate).toHaveBeenCalledWith(1);
    store.clearServiceTechCard.mockResolvedValueOnce(0);
    report.invalidate.mockClear();
    const n = await call('DELETE', '/services/10/tech-card');
    expect(n.body).toEqual({ ok: true, removed: 0 });
    expect(store.clearServiceTechCard).toHaveBeenLastCalledWith(1, 10, null);
    expect(report.invalidate).not.toHaveBeenCalled();
  });
  test('п.6: PUT без techCardId больше ничего не удаляет — 400', async () => {
    const r = await call('PUT', '/services/10/tech-card', { body: { techCardId: null } });
    expect(r.status).toBe(400);
    expect(store.clearServiceTechCard).not.toHaveBeenCalled();
  });
  test('/dictionaries — локальный каталог, staff, исторические услуги и товары салона', async () => {
    loadCatalog.mockResolvedValue({ meta: { titleByService: new Map([['10', 'Чистка'], ['11', 'Пилинг']]), categoryByService: new Map([['10', 100], ['11', 101]]) }, catalog: { categories: [{ id: 100, title: 'Косметология' }] }, unlinkedServices: [] });
    store.listDictionaryStaff.mockResolvedValue([{ id: 5, name: 'Юлия', is_active: true }]);
    store.listRecentServices.mockResolvedValue([{ id: 12, title: 'Старая услуга', category_id: null }, { id: 10, title: 'дубль', category_id: 100 }]);
    db.any.mockResolvedValueOnce([{ id: '10', title: 'Крем', category_id: '100', category_title: 'Уход' }]);
    const r = await call('GET', '/dictionaries', { query: { salonId: 999 } });
    expect(r.status).toBe(200);
    expect(r.body.degraded).toBe(false);
    expect(store.listDictionaryStaff).toHaveBeenCalledWith(1);
    expect(store.listRecentServices).toHaveBeenCalledWith(1);
    expect(r.body.services.map(s => s.id)).toEqual(expect.arrayContaining([10, 11, 12]));
    expect(r.body.services.find(s => s.id === 10).title).toBe('Чистка');
    expect(r.body.categories.map(c => c.id).sort()).toEqual([100, 101]);
    expect(r.body.staff).toEqual([{ id: 5, name: 'Юлия', is_active: true }]);
    expect(r.body.goods).toEqual([{ id: 10, title: 'Крем', category_id: 100, category_title: 'Уход' }]);
    expect(r.body.goodsCategories).toEqual([{ id: 100, title: 'Уход' }]);
    expect(db.any).toHaveBeenCalledWith(expect.stringContaining('WHERE salon_id=$1'), [1]);

    expect(loadCatalog).toHaveBeenCalledWith(1);
    expect(yc.ycGetServiceMeta).not.toHaveBeenCalled();
    expect(yc.ycGetServiceCatalog).not.toHaveBeenCalled();
    loadCatalog.mockResolvedValue({ meta: {}, catalog: {}, unlinkedServices: [] });
    db.any.mockResolvedValueOnce([]);
    const d = await call('GET', '/dictionaries');
    expect(d.status).toBe(200);
    expect(d.body.degraded).toBe(false);
    expect(d.body.services.map(s => s.id).sort()).toEqual([10, 12]); // из записей — остаются
  });
});

test('второе ревью: невозможная дата в назначении схемы оплаты — 400, а не RangeError', () => {
  expect(parsePayAssignment({ staffYcId: 5, schemeId: 3, validFrom: '9999-99-99' }).error).toMatch(/дат/i);
  expect(parseEquipment({ name: 'A', purchasePrice: 1, purchaseDate: '2026-13-45' }).error).toMatch(/дат/i);
});

describe('GET /payroll-check', () => {
  test('месяц обязателен и проверяется — 400 без вызова отчёта', async () => {
    report.payrollCheck = jest.fn();
    expect((await call('GET', '/payroll-check', { query: {} })).status).toBe(400);
    expect((await call('GET', '/payroll-check', { query: { month: '2026-13' } })).status).toBe(400);
    expect(report.payrollCheck).not.toHaveBeenCalled();
  });
  test('валидный месяц → отчёт по салону', async () => {
    const { db } = require('./db');
    db.oneOrNone.mockResolvedValue({ id: 1, yclients_company_id: '1' });
    report.payrollCheck = jest.fn().mockResolvedValue({ month: '2026-09', rows: [] });
    const r = await call('GET', '/payroll-check', { query: { month: '2026-09' } });
    expect(r.status).toBe(200);
    expect(report.payrollCheck).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), '2026-09');
  });
});

describe('staff_ids report filter', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    require('./db').db.oneOrNone.mockResolvedValue({ id: 1 });
    report.buildReport.mockResolvedValue({ byService: [], byServiceStaff: [], summary: {}, settings: {},
      staffOptions: [{ id: 5, name: 'Synthetic', is_active: true }], byStaff: [], salonContext: {} });
    report.serviceDetail.mockResolvedValue({ service: {}, byStaff: [], visits: [] });
  });
  test('strict parser sorts and deduplicates positive safe integers', () => {
    expect(router.parseStaffIds('9,5,9').value).toEqual([5,9]);
    expect(router.parseStaffIds(undefined).value).toEqual([]);
    expect(router.parseStaffIds('').value).toEqual([]);
    expect(router.parseStaffIds(String(Number.MAX_SAFE_INTEGER)).value).toEqual([Number.MAX_SAFE_INTEGER]);
  });
  test.each(['0', '-1', '+1', '1.2', '1e3', ' 5', '5,', ',5', '5,,9', '01', '9007199254740992',
    ['5'], { id: 5 }, null, '1'.repeat(2001), Array(101).fill('5').join(',')])('rejects invalid CSV without accessing report: %p', async value => {
    for (const url of ['/services', '/services/10']) {
      const result = await call('GET', url, { query: { from: '2026-09-01', to: '2026-09-30', staff_ids: value } });
      expect(result.status).toBe(400);
    }
    expect(report.buildReport).not.toHaveBeenCalled();
    expect(report.serviceDetail).not.toHaveBeenCalled();
  });
  test('services and detail receive same normalized selection and authenticated salon', async () => {
    const query = { from: '2026-09-01', to: '2026-09-30', staff_ids: '9,5,9', salon_id: 999 };
    const result = await call('GET', '/services', { query });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ staffIds: [5,9], staffOptions: [{ id: 5, name: 'Synthetic', is_active: true }], byStaff: [], salonContext: {} });
    expect(report.buildReport).toHaveBeenCalledWith({ id: 1 }, query.from, query.to, { staffIds: [5,9], includeStaffOptions: true });
    const detail = await call('GET', '/services/10', { query });
    expect(detail.body.staffIds).toEqual([5,9]);
    expect(report.serviceDetail).toHaveBeenCalledWith({ id: 1 }, 10, query.from, query.to, { staffIds: [5,9] });
  });
  test('unfiltered requests preserve existing response fields; selected empty detail remains 404', async () => {
    const query = { from: '2026-09-01', to: '2026-09-30' };
    const result = await call('GET', '/services', { query });
    expect(result.body).toMatchObject({ services: [], byServiceStaff: [], summary: {}, settings: {}, staffIds: [] });
    report.serviceDetail.mockResolvedValue(null);
    expect((await call('GET', '/services/10', { query: { ...query, staff_ids: '999' } })).status).toBe(404);
  });
  test('filter does not broaden staff role access', async () => {
    const result = await call('GET', '/services', { user: { role: 'specialist', salonId: 1 }, query: { staff_ids: '5' } });
    expect(result.status).toBe(403);
    expect(report.buildReport).not.toHaveBeenCalled();
  });
});
