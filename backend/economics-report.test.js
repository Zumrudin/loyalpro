'use strict';
jest.mock('./services/economics/store', () => ({ loadPeriod: jest.fn(), listDictionaryStaff: jest.fn() }));
jest.mock('./services/economics/abonements', () => ({ enrichRecords: jest.fn(async (sid, rows) => rows) }));
jest.mock('./services/economics/payroll-goods', () => ({
  ...jest.requireActual('./services/economics/payroll-goods'), loadSales: jest.fn(async () => []),
  loadIssues: jest.fn(async () => ({unresolved_goods_refunds:0})),
}));
jest.mock('./services/economics/catalog', () => ({ loadCatalog: jest.fn() }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('./logger', () => ({ createLogger: () => mockLog }));
const store = require('./services/economics/store');
const { loadCatalog } = require('./services/economics/catalog');
const report = require('./services/economics/report');

const SALON = { id: 1, yclients_company_id: '668791' };
function period() {
  return {
    from: '2026-09-01', to: '2026-09-30',
    records: [{ record_id: 1, visit_date: '2026-09-10', staff_yc_id: 5, staff_name: 'A', seance_length: 3600,
      services: [{ id: 10, title: 'S10', cost_to_pay: 1000, first_cost: 1000 }], bonus_redeemed: 0,
      consumables: [{ good_id: 7, service_id: 10, amount: -2, cost: 90 }], payments: [] }],
    cards: new Map([[3, { id: 3, title: 'C', items: [{ good_id: 8, amount: 1 }], source: 'yclients' }]]),
    links: [{ service_yc_id: 11, staff_yc_id: null, tech_card_id: 3, source: 'learned' }],
    receiptsByGood: new Map([[7, [{ create_date: '2026-09-01T10:00:00Z', amount: 2, cost: 100, operation_unit_type: 2 }]]]),
    catalogByGood: new Map([[7, { unit_equals: 1, unit_actual_cost: 45 }], [8, { unit_actual_cost: 12 }]]),
    overridesByGood: new Map(),
    pay: { assignments: [{ id: 1, staff_yc_id: 5, scheme_id: 1, valid_from: null, valid_to: null }],
      schemes: [{ id: 1, lines: [{ percent: 10, base: 'gross', payroll_multiplier: null, fixed_per_visit: 0, categories: [], services: [] }] }] },
    settings: { payroll_multiplier: 1, pay_base_includes_bonuses: false, allocation_driver: 'minutes', usn_rate: 15, acquiring: {} },
    fixedCosts: [{ id: 1, category: 'rent', amount_month: 3000, month_from: '2026-01-01', month_to: null }],
    equipment: [], capacityMinutes: 600,
  };
}
beforeEach(() => {
  jest.clearAllMocks(); report.invalidate();
  store.loadPeriod.mockImplementation(async () => period());
  store.listDictionaryStaff.mockResolvedValue([]);
  require('./services/economics/payroll-goods').loadSales.mockResolvedValue([]);
  require('./services/economics/payroll-goods').loadIssues.mockResolvedValue({unresolved_goods_refunds:0});
  loadCatalog.mockResolvedValue({ meta: { durationByService: new Map([['10', 3600]]), categoryByService: new Map([['10', 100]]), titleByService: new Map([['10', 'Settings title']]) } });
});

test('buildReport: строки, услуги, услуга×сотрудник, сводка; цена по приходу; постоянные за месяц целиком', async () => {
  const r = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  expect(r.rows).toHaveLength(1);
  expect(r.rows[0].materials_fact).toBe(100);           // 2 × 50 (приход 100/2)
  expect(r.rows[0].doctor_cost).toBe(100);
  expect(r.rows[0].overhead).toBe(3000);
  expect(r.byService[0].key).toBe(10);
  expect(r.byServiceStaff[0].key).toBe('10|5');
  expect(r.summary.rate_minute_fact).toBe(50);
  expect(r.summary.rate_minute_capacity).toBe(5);
  expect(r.summary.coverage.services_without_tech_card).toBe(1);
});
test('кэш 60 с на ключ salon+from+to; invalidate сбрасывает', async () => {
  await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  expect(store.loadPeriod).toHaveBeenCalledTimes(1);
  report.invalidate(1);
  await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  expect(store.loadPeriod).toHaveBeenCalledTimes(2);
});
test('local catalog failure does not produce a misleading payroll report', async () => {
  loadCatalog.mockRejectedValue(new Error('database unavailable'));
  await expect(report.buildReport(SALON, '2026-09-01', '2026-09-30')).rejects.toThrow('database unavailable');
});
test('serviceDetail: статьи, по сотрудникам, визиты; неизвестная услуга → null', async () => {
  const d = await report.serviceDetail(SALON, 10, '2026-09-01', '2026-09-30');
  expect(d.service.label).toBe('S10');
  expect(d.byStaff[0].label).toBe('A');
  expect(d.visits[0].record_id).toBe(1);
  expect(await report.serviceDetail(SALON, 999, '2026-09-01', '2026-09-30')).toBeNull();
});
test('coverage: услуги периода с покрытием, техкартой и подсказками по названию', async () => {
  const c = await report.coverage(SALON, '2026-09-01', '2026-09-30');
  expect(c.services).toEqual([expect.objectContaining({ service_yc_id: 10, title: 'S10', visits: 1, consumables_share: 1, tech_card: null, suggestions: [] })]);
  expect(c.cards).toHaveLength(1);
});
test('бонусы: выручка = cost_to_pay; бонус показан как bonus_applied по разрыву до прайса, второй раз не вычитается', async () => {
  store.loadPeriod.mockImplementation(async () => {
    const p = period();
    p.records = [
      { ...p.records[0], record_id: 1, bonus_redeemed: 100, services: [{ id: 10, title: 'S10', cost: 1000, cost_to_pay: 1000, first_cost: 1000 }] },
      { ...p.records[0], record_id: 2, bonus_redeemed: 100, services: [{ id: 10, title: 'S10', cost: 1000, cost_to_pay: 900, first_cost: 1000 }] },
    ];
    return p;
  });
  const d = await report.serviceDetail(SALON, 10, '2026-09-01', '2026-09-30');
  const byId = Object.fromEntries(d.visits.map(v => [v.record_id, v]));
  expect(byId[1]).toEqual(expect.objectContaining({ price: 1000, first_cost: 1000, bonus_redeemed: 100, bonus_applied: 0, revenue: 1000 }));
  expect(byId[2]).toEqual(expect.objectContaining({ price: 900, first_cost: 1000, bonus_redeemed: 100, bonus_applied: 100, discount: 0, revenue: 900 }));
  expect(d.service.revenue).toBe(1900);
  expect(d.service.first_cost).toBe(2000);
});

test('ревью: категория «инд.» услуги (нет в priced) берётся из локального каталога → категорийное правило оплаты матчится', async () => {
  loadCatalog.mockResolvedValue({ meta: { durationByService: new Map([['10', 3600]]), categoryByService: new Map([['10', 200]]), titleByService: new Map() } });
  store.loadPeriod.mockImplementation(async () => {
    const p = period();
    p.pay.schemes = [{ id: 7, lines: [{ percent: 50, base: 'gross', payroll_multiplier: null, fixed_per_visit: 0, categories: [200], services: [] }] }]; p.pay.assignments = [{ id: 1, staff_yc_id: 5, scheme_id: 7, valid_from: null, valid_to: null }];
    return p;
  });
  const r = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  expect(r.rows[0].category_yc_id).toBe(200);
  expect(r.rows[0].pay_scheme_id).toBe(7); expect(r.rows[0].pay_line_idx).toBe(0);
  expect(r.rows[0].doctor_cost).toBe(500);
});
test('ревью: кэш отчёта ограничен (кап), протухшие вытесняются', async () => {
  for (let i = 0; i < report.CACHE_MAX + 10; i++) await report.buildReport(SALON, '2026-09-01', `2026-09-${String(10 + (i % 20)).padStart(2, '0')}-${i}`);
  expect(report._cacheSize()).toBeLessThanOrEqual(report.CACHE_MAX);
  const now = Date.now();
  const spy = jest.spyOn(Date, 'now').mockReturnValue(now + report.TTL_MS + 1);
  await report.buildReport(SALON, '2026-01-01', '2026-01-31');
  expect(report._cacheSize()).toBe(1);
  spy.mockRestore();
});

describe('второе ревью п.8: отчёт, посчитанный во время мутации, не попадает в кэш', () => {
  test('invalidate посреди buildReport — следующий вызов пересчитывает', async () => {
    let release; const gate = new Promise(r => { release = r; });
    store.loadPeriod.mockImplementationOnce(async () => { await gate; return period(); });
    const p = report.buildReport(SALON, '2026-09-01', '2026-09-30');
    report.invalidate(1);           // мутация пришла, пока отчёт считался
    release(); await p;
    await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    expect(store.loadPeriod).toHaveBeenCalledTimes(2);
  });
  test('без мутации кэш работает как раньше', async () => {
    await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    expect(store.loadPeriod).toHaveBeenCalledTimes(1);
  });
  test('invalidate() без салона тоже отменяет запись идущего расчёта', async () => {
    let release; const gate = new Promise(r => { release = r; });
    store.loadPeriod.mockImplementationOnce(async () => { await gate; return period(); });
    const p = report.buildReport(SALON, '2026-09-01', '2026-09-30');
    report.invalidate();
    release(); await p;
    await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    expect(store.loadPeriod).toHaveBeenCalledTimes(2);
  });
});

describe('payrollCheck', () => {
  const sync = require('./services/economics/sync');
  afterEach(() => jest.restoreAllMocks());
  test('services and goods combine once; goods-only staff and unassigned seller warning remain visible', async () => {
    jest.spyOn(sync, 'fetchStaffSalary').mockResolvedValue({salary:150,working_hours_count:0});
    store.listDictionaryStaff.mockResolvedValue([{id:6,name:'Seller'}]);
    store.loadPeriod.mockImplementation(async () => {
      const p=period();
      p.pay.schemes[0].lines.push({item_type:'goods',pay_type:'percent',percent:5,base:'gross',goods:[],goods_categories:[]});
      p.pay.assignments.push({id:2,staff_yc_id:6,scheme_id:1});
      return p;
    });
    const s={source_key:'yc:1',good_id:9,category_id:1,staff_yc_id:5,title:'Synthetic cosmetic',sale_date:'2026-09-10',quantity:-1,unit_type:1,revenue:1000};
    require('./services/economics/payroll-goods').loadSales.mockResolvedValue([s,{...s,source_key:'yc:2',staff_yc_id:6},{...s,source_key:'yc:3',staff_yc_id:null}]);
    const result=await report.payrollCheck(SALON,'2026-09');
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({staff_yc_id:5,services_pay:100,goods_pay:50,our_pay:150,visits:1,diff:0});
    expect(result.rows[1]).toMatchObject({staff_yc_id:6,staff_name:'Seller',services_pay:0,goods_pay:50,our_pay:50,visits:0});
    expect(result.rows[0].details).toHaveLength(2);
    expect(result.unassigned_goods).toBe(1); expect(result.payroll_incomplete).toBe(true);
  });
  test('incomplete evidence suppresses apparently precise YC difference', async () => {
    jest.spyOn(sync,'fetchStaffSalary').mockResolvedValue({salary:150,working_hours_count:0});
    store.loadPeriod.mockImplementation(async () => {const p=period();p.records[0].abonement_status='stale';return p;});
    const result=await report.payrollCheck(SALON,'2026-09');
    expect(result.rows[0]).toMatchObject({our_pay:100,payroll_incomplete:true,diff:null});
    expect(result.rows[0].details[0].incomplete).toBe(true);
  });
  test('refund-only period is visibly incomplete; upstream error text is not disclosed', async () => {
    jest.spyOn(sync,'fetchStaffSalary').mockRejectedValue(new Error('synthetic private upstream body'));
    require('./services/economics/payroll-goods').loadIssues.mockResolvedValue({unresolved_goods_refunds:1});
    const result=await report.payrollCheck(SALON,'2026-09');
    expect(result).toMatchObject({unresolved_goods_refunds:1,payroll_incomplete:true});
    expect(result.rows[0]).toMatchObject({diff:null,payroll_incomplete:true,error:'Не удалось получить расчёт YClients'});
    expect(JSON.stringify(result)).not.toContain('synthetic private');
  });
  test('наша оплата по сотрудникам за месяц против salary YClients', async () => {
    jest.spyOn(sync, 'fetchStaffSalary').mockResolvedValue({ salary: 150, working_hours_count: 20 });
    const c = await report.payrollCheck(SALON, '2026-09');
    expect(c.month).toBe('2026-09');
    expect(c.rows).toEqual([expect.objectContaining({ staff_yc_id: 5, staff_name: 'A', our_pay: 100, yc_salary: 150, diff: -50, error: null })]);
    expect(sync.fetchStaffSalary).toHaveBeenCalledWith(SALON, 5, '2026-09-01', '2026-09-30');
  });
  test('YClients не ответил или не отдал salary → «нет данных» (null), а не 0 и не расхождение', async () => {
    jest.spyOn(sync, 'fetchStaffSalary').mockRejectedValue(new Error('429'));
    let c = await report.payrollCheck(SALON, '2026-09');
    expect(c.rows[0]).toEqual(expect.objectContaining({ our_pay: 100, yc_salary: null, diff: null, error: '429' }));
    sync.fetchStaffSalary.mockResolvedValue({ salary: null, working_hours_count: 0 });
    c = await report.payrollCheck(SALON, '2026-09');
    expect(c.rows[0]).toEqual(expect.objectContaining({ yc_salary: null, diff: null }));
  });
  test('фикс за визит берётся один раз на запись (строки calc), а не за каждую услугу', async () => {
    jest.spyOn(sync, 'fetchStaffSalary').mockResolvedValue({ salary: 0, working_hours_count: 0 });
    store.loadPeriod.mockImplementation(async () => {
      const p = period();
      p.records[0].services = [{ id: 10, title: 'S10', cost_to_pay: 1000, first_cost: 1000 }, { id: 11, title: 'S11', cost_to_pay: 1000, first_cost: 1000 }];
      p.pay.schemes = [{ id: 1, lines: [{ percent: 0, base: 'gross', payroll_multiplier: null, fixed_per_visit: 300, categories: [], services: [] }] }];
      return p;
    });
    const c = await report.payrollCheck(SALON, '2026-09');
    expect(c.rows[0].our_pay).toBe(300);
    expect(c.rows[0].yc_salary).toBe(0);   // честный 0 из YClients — это число, не «нет данных»
    expect(c.rows[0].diff).toBe(300);
  });
});

test('summary.warnings: предупреждения периода в сводке (визит без списаний при норме, товар без цены из списаний)', async () => {
  store.loadPeriod.mockImplementation(async () => {
    const p = period();
    p.records.push({ record_id: 2, visit_date: '2026-09-11', staff_yc_id: 5, staff_name: 'A', seance_length: 1800,
      services: [{ id: 11, title: 'S11', cost_to_pay: 500, first_cost: 500 }], bonus_redeemed: 0, consumables: [], payments: [] });
    p.records[0].consumables.push({ good_id: 99, service_id: 10, amount: -1, cost: 0 });
    p.records[1].visit_date = '2026-09-10';             // в тот же день у записи 1 списания есть
    return p;
  });
  const r = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
  expect(r.summary.warnings).toEqual([
    { type: 'no_consumables', service_yc_id: 11, service_title: 'S11', count: 1, record_ids: [2], last_date: '2026-09-10' },
    { type: 'no_price', good_id: 99, good_title: 'товар 99', visits: 1 },
  ]);
});

describe('staff filter projects the completed salon calculation', () => {
  beforeEach(() => {
    store.listDictionaryStaff.mockResolvedValue([
      { id: 5, name: 'Current', specialization: 'Synthetic', is_active: true },
      { id: 99, name: 'Former', specialization: null, is_active: false },
    ]);
    store.loadPeriod.mockImplementation(async () => {
      const p = period();
      const base = p.records[0];
      p.records = [base,
        { ...base, record_id: 2, staff_yc_id: 6, staff_name: 'Historical', consumables: [], payments: [],
          services: [{ id: 11, title: 'S11', cost_to_pay: 2000, first_cost: 2000 }] },
        { ...base, record_id: 3, staff_yc_id: null, staff_name: '', consumables: [], payments: [] }];
      p.settings.acquiring = { Card: 2 };
      p.records[0] = { ...base, payments: [{ amount: 1000, account_title: 'Card', service_id: 10 }] };
      p.equipment = [{ id: 1, name: 'Synthetic equipment', purchase_price: 6000, useful_life_months: 10,
        residual_pct: 0, maintenance_monthly: 0, service_ids: [10], is_active: true }];
      return p;
    });
  });
  test('one/multiple selections preserve allocated expenses, acquiring and cached full report', async () => {
    const all = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    const snapshot = JSON.stringify(all);
    const one = await report.buildReport(SALON, all.from, all.to, { staffIds: [6], includeStaffOptions: true });
    expect(one.rows).toEqual(all.rows.filter(r => r.staff_yc_id === 6));
    expect(one.summary.revenue).toBe(2000);
    expect(one.summary.acquiring_cost).toBe(40);
    expect(one.summary.fixed_total).toBe(one.summary.overhead);
    expect(one.summary.equipment_total).toBe(one.summary.equipment_cost);
    expect(one.summary.fixed_total).toBeLessThan(all.summary.fixed_total);
    expect(one.summary).not.toHaveProperty('capacity_minutes');
    expect(one.salonContext).toMatchObject({ fixed_total: all.summary.fixed_total, capacity_minutes: 600,
      rate_minute_fact: all.summary.rate_minute_fact, idle_cost: all.summary.idle_cost });
    expect(one.byService.map(g => g.key)).toEqual([11]);
    expect(one.byServiceStaff.map(g => g.staff_yc_id)).toEqual([6]);
    expect(one.byStaff.map(g => g.staff_yc_id)).toEqual([6]);
    expect(one.staffOptions.map(s => s.id).sort((a,b) => a-b)).toEqual([5,6,99]);
    expect(one.staffOptions.find(s => s.id === 6)).toMatchObject({ name: 'Historical', is_active: false });
    expect(store.listDictionaryStaff).toHaveBeenCalledWith(SALON.id);
    const both = await report.buildReport(SALON, all.from, all.to, { staffIds: [6,5] });
    expect(both.rows).toHaveLength(2);
    expect(both.staffIds).toEqual([5,6]);
    expect(both.summary.revenue).toBe(3000);
    expect(JSON.stringify(all)).toBe(snapshot);
    expect(await report.buildReport(SALON, all.from, all.to)).toBe(all);
    expect(store.loadPeriod).toHaveBeenCalledTimes(1);
  });
  test('empty filter preserves previous summary; unknown ids return zero data without losing options', async () => {
    const all = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    const empty = await report.buildReport(SALON, all.from, all.to, { staffIds: [], includeStaffOptions: true });
    expect(empty.summary).toEqual(all.summary);
    expect(empty.byService).toEqual(all.byService);
    expect(empty.rows).toHaveLength(3);
    const unknown = await report.buildReport(SALON, all.from, all.to, { staffIds: [123456], includeStaffOptions: true });
    expect(unknown.rows).toEqual([]);
    expect(unknown.byStaff).toEqual([]);
    expect(unknown.summary).toMatchObject({ revenue: 0, fixed_total: 0, equipment_total: 0, warnings: [] });
    expect(unknown.staffOptions).toEqual(empty.staffOptions);
  });
  test('detail applies selection and keeps allocated row costs; unmatched service remains null', async () => {
    const all = await report.buildReport(SALON, '2026-09-01', '2026-09-30');
    const detail = await report.serviceDetail(SALON, 10, all.from, all.to, { staffIds: [5] });
    expect(detail.visits).toHaveLength(1);
    expect(detail.visits[0]).toMatchObject({ staff_yc_id: 5, overhead: all.rows[0].overhead,
      equipment_cost: all.rows[0].equipment_cost, acquiring_cost: all.rows[0].acquiring_cost });
    expect(await report.serviceDetail(SALON, 10, all.from, all.to, { staffIds: [6] })).toBeNull();
  });
  test('warnings retain salon sync evidence and count only selected affected visits', async () => {
    const p = period();
    const base = p.records[0];
    p.records = [base,
      { ...base, record_id: 2, staff_yc_id: 6, consumables: [], services: [{ id: 11, title: 'S11', cost_to_pay: 1000 }] },
      { ...base, record_id: 3, staff_yc_id: 7, consumables: [], services: [{ id: 11, title: 'S11', cost_to_pay: 1000 }] },
      { ...base, record_id: 4, staff_yc_id: 7, visit_date: '2026-09-11', consumables: [] }];
    store.loadPeriod.mockResolvedValue(p);
    const selected = await report.buildReport(SALON, p.from, p.to, { staffIds: [6] });
    expect(selected.summary.warnings).toContainEqual(expect.objectContaining({ type: 'no_consumables', count: 1, record_ids: [2] }));
    expect(selected.summary.warnings.some(w => w.type === 'sync_gap')).toBe(false);
    expect(selected.salonContext.warnings).toEqual([expect.objectContaining({ type: 'sync_gap', days: ['2026-09-11'] })]);
  });
  test('tenant cache remains separate for identical periods and selections', async () => {
    await report.buildReport(SALON, '2026-09-01', '2026-09-30', { staffIds: [5], includeStaffOptions: true });
    await report.buildReport({ id: 2 }, '2026-09-01', '2026-09-30', { staffIds: [5], includeStaffOptions: true });
    expect(store.loadPeriod.mock.calls.map(args => args[0])).toEqual([1,2]);
    expect(store.listDictionaryStaff.mock.calls.map(args => args[0])).toEqual([1,2]);
  });
  test('price jumps concern only goods consumed or normed for the selected staff', async () => {
    const p = period();
    p.receiptsByGood = new Map([7, 8, 999].map(id => [id, [
      { create_date: '2026-08-31T10:00:00Z', amount: 1, cost: 100, operation_unit_type: 2 },
      { create_date: '2026-09-01T10:00:00Z', amount: 1, cost: 150, operation_unit_type: 2 },
    ]]));
    store.loadPeriod.mockResolvedValue(p);
    const view = await report.buildReport(SALON, p.from, p.to, { staffIds: [5] });
    expect(view.summary.warnings.filter(w => w.type === 'price_jump').map(w => w.good_id)).toEqual([7]);
  });
});
