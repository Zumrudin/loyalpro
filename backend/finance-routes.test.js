'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn(), query: jest.fn() } }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn(async () => [{ id: 1355177, title: 'Основная касса' }]) }));
jest.mock('./middleware/auth', () => {
  const guard = (req, res, next) => req.__user ? (req.user = req.__user, next()) : res.status(401).json({});
  return { auth: guard, authOrQuery: guard, requireRole: (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({}) };
});
jest.mock('./services/bonus-ledger', () => ({ isPrimary: jest.fn(() => false), discrepancies: jest.fn(async () => []) }));
const bonusLedger = require('./services/bonus-ledger');
const { db } = require('./db');
const router = require('./routes/finance');
const { parseFilters, buildWhere, toCsv, csvCell } = router._test;

function call(method, url, { user = { role: 'owner', salonId: 3, userId: 4 }, query = {} } = {}) {
  return new Promise(resolve => {
    const res = {
      statusCode: 200, headers: {},
      set(k, v) { this.headers[k] = v; return this; },
      status(n) { this.statusCode = n; return this; },
      json(body) { resolve({ status: this.statusCode, body, headers: this.headers }); },
      send(body) { resolve({ status: this.statusCode, text: body, headers: this.headers }); },
    };
    router.handle({ method, url, query, headers: {}, __user: user }, res, () => resolve({ status: 404 }));
  });
}
const SUMMARY = { income: '27000', expense: '300', bonus_redeemed: '6500', bonus_accrued: '120.5', queued: 2, total: 2 };
const ROW = { id: '9', occurred_at: new Date('2026-11-12T06:42:00Z'), op_date: '2026-11-12', kind: 'bonus_redemption', method: 'bonus', amount: '-6500.00',
  status: 'queued', origin: 'journal', account_id: null, account_title: null, client_id: 3, client_name: 'Иванова <b>А.</b>', client_phone: '+79990000000',
  yclients_record_id: '2100', outbox_id: '39', user_id: 4, user_name: 'Админ', title: null, comment: null };
beforeEach(() => {
  jest.clearAllMocks();
  db.oneOrNone.mockResolvedValue(SUMMARY);
  db.any.mockResolvedValue([ROW]);
});

describe('access', () => {
  test.each(['GET','POST'])('pass refund %s needs the separate pass permission', async method=>{
    const url = '/refunds/abonements/1';
    expect((await call(method,url,{user:null})).status).toBe(401);
    expect((await call(method,url,{user:{role:'specialist',salonId:3,userId:4}})).status).toBe(403);
    for (const role of ['admin','admin_cashier']) {
      db.oneOrNone.mockResolvedValueOnce({policy:{actions:['refund']}}).mockResolvedValueOnce({abonement_actions:[]});
      expect((await call(method,url,{user:{role,salonId:3,userId:4}})).status).toBe(403);
    }
  });
  test('requires auth', async () => expect((await call('GET', '/operations', { user: null })).status).toBe(401));
  test.each(['specialist', 'admin_cashier', 'unknown'])('rejects %s everywhere', async role => {
    for (const url of ['/operations', '/operations/export.csv', '/accounts']) {
      expect((await call('GET', url, { user: { role, salonId: 3 } })).status).toBe(403);
    }
    expect(db.any).not.toHaveBeenCalled();
    for (const [sql] of db.oneOrNone.mock.calls) expect(sql).toContain('finance_user_permissions');
  });
  test.each(['owner', 'admin'])('allows %s', async role => {
    expect((await call('GET', '/operations', { user: { role, salonId: 3 } })).status).toBe(200);
  });
  test('responses are not cacheable', async () => {
    expect((await call('GET', '/operations')).headers['Cache-Control']).toBe('no-store');
  });
});

describe('salon scoping', () => {
  test('salon comes from the JWT, never from the query', async () => {
    await call('GET', '/operations', { query: { from: '2026-11-01', to: '2026-11-12', salonId: '99', salon_id: '99' } });
    for (const c of [...db.any.mock.calls, ...db.oneOrNone.mock.calls]) {
      expect(c[1][0]).toBe(3);
      expect(c[0]).toMatch(/f\.salon_id=\$1/);
      expect(c[1]).not.toContain('99');
    }
    expect(db.any.mock.calls[0][0]).toMatch(/c\.salon_id=f\.salon_id/);
    expect(db.any.mock.calls[0][0]).toMatch(/u\.salon_id=f\.salon_id/);
  });
  test('export is scoped the same way', async () => {
    await call('GET', '/operations/export.csv', { user: { role: 'admin', salonId: 8 }, query: { from: '2026-11-01', to: '2026-11-12' } });
    expect(db.any.mock.calls[0][1][0]).toBe(8);
  });
  test('accounts list reads only this salon', async () => {
    db.any.mockResolvedValue([{ account_id: 1355178, account_title: 'Расчетный счет' }]);
    const res = await call('GET', '/accounts', { user: { role: 'owner', salonId: 5 } });
    expect(db.any.mock.calls[0][1]).toEqual([5]);
    expect(res.body.accounts).toEqual(expect.arrayContaining([{ id: 1355178, title: 'Расчетный счет' }, { id: 1355177, title: 'Основная касса' }]));
  });
});

describe('response shape', () => {
  test('rows, total and summary', async () => {
    const res = await call('GET', '/operations', { query: { from: '2026-11-01', to: '2026-11-12' } });
    expect(res.body.total).toBe(2);
    expect(res.body.summary).toEqual({ branchBalance: null, income: 27000, expense: 300, bonusRedeemed: 6500, bonusAccrued: 120.5, queued: 2 });
    expect(res.body.rows[0]).toMatchObject({ id: 9, kind: 'bonus_redemption', amount: -6500, status: 'queued', origin: 'journal', clientId: 3,
      clientName: 'Иванова <b>А.</b>', yclientsRecordId: 2100, outboxId: 39, date: '2026-11-12', userName: 'Админ' });
  });
  test('defaults to the current month and 50 rows', async () => {
    await call('GET', '/operations');
    const sql = db.any.mock.calls[0][0];
    expect(sql).toMatch(/ORDER BY f\.occurred_at DESC, f\.id DESC LIMIT 50 OFFSET 0/);
    const p = db.any.mock.calls[0][1];
    expect(p[1].endsWith('-01')).toBe(true);
  });
  test('limit is capped at 500', async () => {
    await call('GET', '/operations', { query: { limit: '100000' } });
    expect(db.any.mock.calls[0][0]).toMatch(/LIMIT 500 OFFSET/);
  });
});

describe('validation', () => {
  const bad = async query => {
    const res = await call('GET', '/operations', { query });
    expect(res.status).toBe(400);
    expect(db.any).not.toHaveBeenCalled();
    expect(db.oneOrNone).not.toHaveBeenCalled();
  };
  test('dates', async () => {
    await bad({ from: '2026-02-30', to: '2026-03-01' });
    await bad({ from: '12.11.2026', to: '2026-11-12' });
    await bad({ from: '2026-11-12', to: '2026-11-01' });
  });
  test('period over 366 days', async () => {
    await bad({ from: '2025-01-01', to: '2026-11-12' });
    const ok = await call('GET', '/operations', { query: { from: '2025-11-12', to: '2026-11-12' } });   // ровно 366 дней
    expect(ok.status).toBe(200);
  });
  test('enums, ids, paging and text', async () => {
    await bad({ kind: 'bogus' });
    await bad({ kind: ['visit_payment', 'deposit'] });
    await bad({ method: 'gold' });
    await bad({ status: 'done' });
    await bad({ clientId: 'abc' });
    await bad({ clientId: '0' });
    await bad({ limit: 'x' });
    await bad({ limit: '0' });
    await bad({ offset: '-1' });
    await bad({ q: 'x'.repeat(101) });
    for (const key of ['counterpartyId', 'staffId', 'goodId', 'serviceId']) await bad({ [key]: '-1' });
    await bad({ articleId: 'missing' });
    await bad({ cancellation: 'missing' });
    await bad({ clientSearch: 'x'.repeat(101) });
    await bad({ documentNumber: ['LP-1'] });
  });
  test('comma lists of valid values are accepted and passed as arrays', async () => {
    const res = await call('GET', '/operations', { query: { kind: 'visit_payment,deposit', status: 'queued,sending', clientId: '12' } });
    expect(res.status).toBe(200);
    const p = db.any.mock.calls[0][1];
    expect(p).toEqual(expect.arrayContaining([['visit_payment', 'deposit'], ['queued', 'sending'], 12]));
  });
  test('csv export validates like the list', async () => {
    expect((await call('GET', '/operations/export.csv', { query: { from: 'x', to: 'y' } })).status).toBe(400);
  });
});

describe('where builder', () => {
  test('new filters use parameters and EXISTS without multiplying result rows', () => {
    const { where, params } = buildWhere(3, parseFilters({ documentNumber: 'LP-50%_', articleId: 'salary',
      counterpartyId: '8', staffId: '9', goodId: '10', serviceId: '11', cancellation: 'active', clientSearch: 'Synthetic' }));
    expect(params).toEqual(expect.arrayContaining(['%LP-50\\%\\_%', 'salary', 'Зарплата персонала', 8, 9, 10, '11', '%Synthetic%']));
    expect(where).toContain("f.status<>'cancelled'");
    expect(where).toContain('d.counterparty_id=');
    expect(where).toContain('st.id=');
    expect(where).toContain('EXISTS (SELECT 1 FROM (');
    expect(where).toContain('EXISTS (SELECT 1 FROM jsonb_array_elements(');
    expect(where).not.toContain('Synthetic');
  });
  test('legacy income kinds match the shared article when no explicit article was recorded', () => {
    const { params } = buildWhere(3, parseFilters({ articleId: 'services' }));
    expect(params).toContain('Оказание услуг');
    expect(params).toContainEqual(['visit_payment']);
  });
  test('user input only reaches SQL through parameters', () => {
    const f = parseFilters({ from: '2026-11-01', to: '2026-11-12', q: "x'; DROP TABLE clients;--", account: "a' OR 1=1" });
    const { where, params } = buildWhere(3, f);
    expect(where).not.toMatch(/DROP|1=1/);
    expect(params.some(p => String(p).includes('DROP TABLE'))).toBe(true);
  });
  test('LIKE wildcards in the search text are escaped', () => {
    const { params } = buildWhere(3, parseFilters({ from: '2026-11-01', to: '2026-11-12', q: '50%_' }));
    expect(params).toContain('%50\\%\\_%');
  });
  test('numeric account filters by id, text by title', () => {
    const a = buildWhere(3, parseFilters({ from: '2026-11-01', to: '2026-11-12', account: '1355177' }));
    expect(a.where).toMatch(/f\.account_id=\$4/);
    const b = buildWhere(3, parseFilters({ from: '2026-11-01', to: '2026-11-12', account: 'Касса' }));
    expect(b.where).toMatch(/f\.account_title ILIKE \$4/);
  });
});

describe('extended operation DTO', () => {
  test('only adopted, confirmed external postings use the payment editor', () => {
    const row = { ...ROW, origin:'yclients', status:'confirmed' };
    const map = router._test.mapRow;
    expect(map(row).editable).toBe(false);
    const local = { ...row, localized_at:new Date() };
    expect(map(local)).toMatchObject({ editable:true, cancellable:true });
    expect(map({ ...local, status:'cancelled' }).editable).toBe(false);
    expect(map({ ...local, origin:'journal' }).editable).toBe(false);
  });
  test('returns manual document identity, recipient and explicit unknown balance', () => {
    const r = router._test.mapRow({ ...ROW, document_number: 'LP-7', article_code: 'salary',
      recipient_type: 'staff', recipient_id: 5, recipient_name: 'Synthetic staff', staff_id: 5,
      items: [{ type: 'service', id: '12', title: 'Synthetic service' }] });
    expect(r).toMatchObject({ documentNumber: 'LP-7', articleId: 'salary', articleTitle: 'Зарплата персонала',
      recipientType: 'staff', recipientId: 5, recipientName: 'Synthetic staff', staffId: 5, balance: null, balanceComplete: false,
      items: [{ type: 'service', id: 12, title: 'Synthetic service' }] });
  });
  test('related data is tenant scoped and lines are aggregated outside the main FROM', () => {
    const sql = router._test.ROW_SQL;
    for (const alias of ['d', 'rev', 'sd', 'r', 'st']) expect(sql).toContain(`${alias}.salon_id=f.salon_id`);
    expect(sql).toContain('jsonb_agg');
    expect(sql).toContain('sm.salon_id=f.salon_id');
    expect(sql).toContain('gt.salon_id=f.salon_id');
  });
});

describe('filter dictionaries', () => {
  test('bounded results disclose truncation and searches are tenant scoped', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ id: String(i + 1), name: 'Synthetic' }));
    db.any.mockResolvedValue(rows);
    const res = await call('GET', '/filter-options', { query: { q: '50%_', salonId: '99' } });
    expect(res.status).toBe(200);
    expect(res.body.staff).toHaveLength(500);
    expect(res.body.truncated).toEqual({ staff: true, goods: true, services: true, counterparties: true });
    for (const [sql, params] of db.any.mock.calls) {
      expect(sql).toContain('salon_id=$1');
      expect(params).toEqual([3, '%50\\%\\_%']);
    }
  });
  test('dictionary requires the same owner/admin role', async () => {
    expect((await call('GET', '/filter-options', { user: { role: 'admin_cashier', salonId: 3 } })).status).toBe(403);
    expect(db.any).not.toHaveBeenCalled();
  });
});

describe('csv export', () => {
  test('refuses an export exceeding the limit instead of silently truncating', async () => {
    db.oneOrNone.mockResolvedValueOnce({ ...SUMMARY, total: 20001 });
    const res = await call('GET', '/operations/export.csv');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'export_limit', limit: 20000, total: 20001 });
    expect(res.text).toBeUndefined();
  });
  test('utf-8 with BOM, ; separator, attachment', async () => {
    const res = await call('GET', '/operations/export.csv', { query: { from: '2026-11-01', to: '2026-11-12' } });
    expect(res.status).toBe(200);
    expect(res.headers['Content-Type']).toMatch(/text\/csv/);
    expect(res.headers['Content-Disposition']).toBe('attachment; filename="finance-2026-11-01_2026-11-12.csv"');
    expect(res.text.charCodeAt(0)).toBe(0xFEFF);
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('﻿Дата;Время;Тип;Способ;Касса;Клиент;Телефон;Визит YClients;Сумма;Статус;Источник;Кто;Описание;№ документа;Получатель/Плательщик;Статья платежа;Комментарий;Сотрудник;Услуга/Товар;Остаток в кассе');
    expect(lines[1]).toContain('Списание бонусов');
    expect(lines[1]).toContain('-6500');
    expect(lines[1]).toContain('В очереди');
  });
  test('cells cannot start a spreadsheet formula, quotes and separators are escaped', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('  =1+1')).toBe("'  =1+1");
    expect(csvCell('\n=1+1')).toBe('"\'\n=1+1"');
    expect(csvCell('+79990000000')).toBe('+79990000000');
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell(null)).toBe('');
    expect(toCsv([{ date: '2026-11-12', kind: 'deposit', amount: 5, status: 'confirmed', origin: 'yclients', clientName: '=1+1' }])).toContain("'=1+1");
  });
});

describe('account identity', () => {
  test('same title does not merge different account IDs or invent an ID for historical titles', async () => {
    require('./services/journal/reference-cache').getReference.mockResolvedValueOnce([
      { id: 1, title: 'Касса' }, { id: 2, title: 'Касса' },
    ]);
    db.any.mockResolvedValueOnce([
      { account_id: 1, account_title: 'Старое название' },
      { account_id: null, account_title: 'Касса' },
    ]);
    const res = await call('GET', '/accounts');
    expect(res.body.accounts).toEqual([
      { id: 1, title: 'Касса' }, { id: 2, title: 'Касса' }, { id: null, title: 'Касса' },
    ]);
    expect(db.any.mock.calls[0][1]).toEqual([3]);
  });
});

describe('database errors', () => {
  test('missing table (migration not applied) gives 503, other errors a generic 500', async () => {
    db.any.mockRejectedValueOnce(Object.assign(new Error('relation "finance_operations" does not exist'), { code: '42P01' }));
    expect((await call('GET', '/operations', { query: { from: '2026-11-01', to: '2026-11-12' } })).status).toBe(503);
    db.any.mockRejectedValueOnce(new Error('secret connection string'));
    const res = await call('GET', '/operations', { query: { from: '2026-11-01', to: '2026-11-12' } });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('bonus-discrepancies', () => {
  test('requires auth and owner/admin', async () => {
    expect((await call('GET', '/bonus-discrepancies', { user: null })).status).toBe(401);
    expect((await call('GET', '/bonus-discrepancies', { user: { role: 'specialist', salonId: 3 } })).status).toBe(403);
    expect(bonusLedger.discrepancies).not.toHaveBeenCalled();
  });
  test('flag off: disabled, no queries', async () => {
    bonusLedger.isPrimary.mockReturnValue(false);
    const r = await call('GET', '/bonus-discrepancies');
    expect(r.body).toEqual({ enabled: false, rows: [] });
    expect(bonusLedger.discrepancies).not.toHaveBeenCalled();
  });
  test('flag on: salon from JWT, limit passed', async () => {
    bonusLedger.isPrimary.mockReturnValue(true);
    bonusLedger.discrepancies.mockResolvedValueOnce([{ clientId: 1, diff: 5 }]);
    const r = await call('GET', '/bonus-discrepancies', { query: { limit: '20', salonId: '99' } });
    expect(r.body).toEqual({ enabled: true, rows: [{ clientId: 1, diff: 5 }] });
    expect(bonusLedger.discrepancies).toHaveBeenCalledWith(3, { limit: 20 });
  });
  test('bad limit -> 400; default 200', async () => {
    bonusLedger.isPrimary.mockReturnValue(true);
    expect((await call('GET', '/bonus-discrepancies', { query: { limit: 'abc' } })).status).toBe(400);
    await call('GET', '/bonus-discrepancies');
    expect(bonusLedger.discrepancies).toHaveBeenLastCalledWith(3, { limit: 200 });
  });
  test('db failure -> 500', async () => {
    bonusLedger.isPrimary.mockReturnValue(true);
    bonusLedger.discrepancies.mockRejectedValueOnce(new Error('boom'));
    expect((await call('GET', '/bonus-discrepancies')).status).toBe(500);
  });
});

test('external expense kind is accepted and exported with a Russian label', () => {
  expect(parseFilters({ kind: 'other_expense' }).kind).toEqual(['other_expense']);
  const csv = toCsv([{ date: '2026-11-27', kind: 'other_expense', method: 'cash', amount: -50,
    status: 'confirmed', origin: 'yclients', documentNumber: '9901', recipientName: 'Synthetic supplier', articleTitle: 'Закупка материалов' }]);
  expect(csv).toContain('Прочий расход'); expect(csv).toContain('Synthetic supplier'); expect(csv).toContain('-50');
});

describe('journal day filters', () => {
  const day = '2027-01-01';
  const query = {from:day, to:day, summaryKey:'cash'};
  test.each([{summaryKey:'constructor'}, {summaryKey:'bookedAmount'}, {to:'2027-01-02'}, {method:'cash'}, {from:''}])('rejects invalid combination %j', async patch => {
    expect((await call('GET','/operations',{query:{...query,...patch}})).status).toBe(400);
    expect(db.any).not.toHaveBeenCalled();
  });
  test('uses original signed value for refund contribution, including CSV', async () => {
    db.oneOrNone.mockResolvedValue({total:2, contribution_total:'240.50'});
    db.any.mockResolvedValue([{id:1,kind:'payment_reversal',amount:0,original_amount:'-40.50'}]);
    const q = {...query,summaryKey:'abonementRefunds',limit:'1',offset:'1'};
    const result = await call('GET','/operations',{query:q});
    expect(result.body).toMatchObject({total:2,contributionTotal:240.5,rows:[{amount:0,contribution:40.5}]});
    expect(db.any.mock.calls[0][1]).toEqual([3,day,day]);
    const csv = await call('GET','/operations/export.csv',{query:q});
    expect(csv.text).toContain('Вклад в сводку');
    expect(csv.text).toContain(';40,5');
  });
  test('summary CSV requires both view and export', async () => {
    const user = {role:'admin',salonId:3,userId:4};
    for (const actions of [['view'],['export']]) {
      db.oneOrNone.mockResolvedValueOnce({policy:{actions}});
      expect((await call('GET','/operations/export.csv',{user,query})).status).toBe(403);
    }
    expect(db.any).not.toHaveBeenCalled();
  });
  test('journal detail applies both grants and journal history', async () => {
    const user = {role:'admin',salonId:3,userId:4};
    const args = {user,query:{date:day,summaryKey:'bookedAmount'}};
    for (const [actions, journal] of [[['view'],null],[['reports'],{showStats:false}],[['reports'],{showStats:true,historyDays:0}]]) {
      db.oneOrNone.mockResolvedValueOnce({policy:{actions}});
      if (journal) db.oneOrNone.mockResolvedValueOnce({journal_policy:{...require('./services/journal-access').defaults('admin'),...journal}});
      const response = await call('GET','/reports/journal-details',{...args,query:{...args.query,date:'2001-01-01'}});
      expect(response.status).toBe(403);
    }
    db.oneOrNone.mockResolvedValueOnce({policy:{actions:['reports'],accounts:[1]}});
    expect((await call('GET','/reports/journal-details',{user,query:{date:day,summaryKey:'loyaltyAmount'}})).status).toBe(403);
  });
  test('owner detail validates date, pagination and only returns projected rows', async () => {
    const url = '/reports/journal-details';
    const q = {date:day,summaryKey:'completedAmount'};
    for (const patch of [{date:'2027-02-29'},{limit:'0'},{summaryKey:'cash'}]) {
      expect((await call('GET',url,{query:{...q,...patch}})).status).toBe(400);
    }
    db.oneOrNone.mockResolvedValueOnce({records:[{id:1,datetime:day+'T10:00',attendance:1,services:[{cost:14}]}]});
    const result = await call('GET',url,{query:q});
    expect(result.body).toMatchObject({total:1,contributionTotal:14});
    expect(result.body.rows[0]).toEqual({time:'10:00',attendance:1,source:'visit',services:[],contribution:14});
    expect(db.oneOrNone.mock.calls.at(-1)[1]).toEqual([3,day]);
  });
});
