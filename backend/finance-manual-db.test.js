'use strict';
// Explicit Unix socket of a disposable local cluster only; never reads app DB config.
const { Pool } = require('pg');
const socket = process.env.FINANCE_TEST_SOCKET;
if (socket && !/^\/tmp\/loyalpro-finance-pg\.[A-Za-z0-9]+$/.test(socket)) throw new Error('Disposable finance test socket required');
const mockSchema = `finance_manual_test_${process.pid}`;
const mockPool = socket ? new Pool({ host: socket, port: 55437, database: 'postgres', user: 'postgres',
  options: `-c search_path=${mockSchema}`, max: 2, connectionTimeoutMillis: 3000 }) : null;
jest.mock('./db', () => ({ db: {
  query: (...args) => mockPool.query(...args),
  any: async (...args) => (await mockPool.query(...args)).rows,
  oneOrNone: async (...args) => (await mockPool.query(...args)).rows[0],
}, withTransaction: async fn => {
  const c = await mockPool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
} }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn(async () => [{ id: 11, title: 'Synthetic cash', type_slug: 'cash' }]) }));
jest.mock('./services/bonus-ledger', () => ({ recompute: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ warn() {}, error() {}, info() {} }) }));
const { FINANCE_OPS_DDL, FINANCE_MANUAL_DDL, FINANCE_EXTERNAL_DDL, FINANCE_CASHBOX_DDL,
  FINANCE_REFUND_DDL, STOCK_DDL, STOCK_RECEIPT_DDL, APPOINTMENT_GOODS_DDL } = require('./migrations');
const manual = require('./services/finance-manual');
const directory = require('./services/finance-directory');
const { randomUUID } = require('crypto');
const input = patch => ({ idempotencyKey: randomUUID(), articleId: 'materials', accountId: 11,
  recipientType: 'counterparty', recipientId: 21, occurredAt: '2026-11-27T00:15:00+03:00', amount: '125.50', comment: '', ...patch });
const suite = socket ? describe : describe.skip;
suite('manual finance: isolated PostgreSQL constraints and atomicity', () => {
  beforeAll(async () => {
    await mockPool.query(`CREATE SCHEMA ${mockSchema}`);
    await mockPool.query(`CREATE TABLE salons(id int PRIMARY KEY);
      CREATE TABLE clients(id int PRIMARY KEY,salon_id int NOT NULL,name text,phone text);
      CREATE TABLE users(id int PRIMARY KEY,salon_id int NOT NULL,is_active boolean,role text);
      CREATE TABLE staff_members(id int PRIMARY KEY,salon_id int NOT NULL,name text,is_active boolean);
      CREATE TABLE journal_reference_cache(salon_id int,kind text,payload jsonb);
      INSERT INTO journal_reference_cache VALUES(1,'accounts','[{"id":11,"title":"Synthetic cash","type_slug":"cash"}]'),
       (2,'accounts','[{"id":11,"title":"Other cash","type_slug":"cash"}]');
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO users VALUES(1,1,true,'owner'),(2,2,true,'owner'),(3,1,true,'admin_cashier');
      INSERT INTO clients VALUES(31,1,'Synthetic client',NULL),(32,2,'Other synthetic client',NULL);
      INSERT INTO staff_members VALUES(41,1,'Synthetic staff',true),(42,2,'Other synthetic staff',true);`);
    await mockPool.query(FINANCE_OPS_DDL);
    await mockPool.query('ALTER TABLE finance_operations ADD COLUMN stock_document_id BIGINT');
    await mockPool.query(FINANCE_MANUAL_DDL);
    await mockPool.query(FINANCE_MANUAL_DDL);
    await mockPool.query(FINANCE_EXTERNAL_DDL);
    await mockPool.query(FINANCE_CASHBOX_DDL);
    await mockPool.query(FINANCE_CASHBOX_DDL);
    await mockPool.query(`CREATE TABLE yclients_goods_catalog(id BIGINT PRIMARY KEY,salon_id INTEGER,title TEXT,
      loyalty_certificate_type_id INTEGER,loyalty_abonement_type_id INTEGER)`);
    await mockPool.query(STOCK_DDL.join(';\n'));
    await mockPool.query(STOCK_RECEIPT_DDL);
    await mockPool.query(APPOINTMENT_GOODS_DDL.join(';\n'));
    await mockPool.query(FINANCE_REFUND_DDL);
    await mockPool.query(FINANCE_REFUND_DDL);
    await mockPool.query("INSERT INTO finance_counterparties(id,salon_id,name) VALUES(21,1,'Synthetic vendor'),(22,2,'Other synthetic vendor')");
  });
  afterAll(async () => { try { await mockPool.query(`DROP SCHEMA ${mockSchema} CASCADE`); } finally { await mockPool.end(); } });
  test('dashboard keeps each opening balance within its cashbox and salon', async () => {
    const boxes = require('./services/finance-cashboxes');
    const create = async (salon, title, amount) => {
      const {id} = await boxes.save(salon, null, {title, method:'cash'});
      await boxes.open(salon, id, {date:'2020-01-01', amount});
      return id;
    };
    const first = await create(1, 'Opening A', '1000');
    const second = await create(1, 'Opening B', '200');
    const other = await create(2, 'Opening C', '85');
    const balances = (await boxes.dashboard(1)).filter(b => [first,second,other].includes(b.id));
    expect(balances.map(b => [b.id, Number(b.balance)])).toEqual([[first,1000],[second,200]]);
  });
  test('posts and cancels an idempotent transfer between tenant cashboxes', async () => {
    const boxes = require('./services/finance-cashboxes');
    const changes = require('./services/finance-operation-changes');
    const box = await boxes.save(1,null,{ title:'Synthetic local',method:'cash',order:-1 });
    expect(box.id).toBeLessThan(0);
    await boxes.open(1,box.id,{ date:'2026-11-01',amount:'500.22' });
    const data = { from:box.id,to:11,amount:'101.13',occurredAt:'2026-11-28T10:00+03:00',idempotencyKey:randomUUID() };
    const [saved,retry] = await Promise.all([boxes.transfer(1,1,data),boxes.transfer(1,1,data)]);
    expect(saved.id).toBe(retry.id);
    expect(saved.replayed).not.toBe(retry.replayed);
    const { rows } = await mockPool.query('SELECT id,amount FROM finance_operations WHERE salon_id=1 AND transfer_id=$1 ORDER BY amount',[saved.id]);
    expect(rows.map(row => row.amount)).toEqual(['-101.13','101.13']);
    expect((await boxes.dashboard(1)).find(row => row.id === box.id).balance).toBe('399.09');
    await expect(boxes.transfer(2,2,data)).rejects.toMatchObject({ status:400 });
    await expect(changes.change(2,2,Number(rows[0].id),'cancel',{ revision:0 })).rejects.toMatchObject({ status:404 });
    await changes.change(1,1,Number(rows[1].id),'edit',{ ...data,from:11,to:box.id,amount:'1.01',revision:0 });
    expect((await boxes.dashboard(1)).find(row => row.id === box.id).balance).toBe('501.23');
    await expect(changes.change(1,1,Number(rows[0].id),'cancel',{ revision:0 })).rejects.toMatchObject({ code:'stale_operation' });
    await changes.change(1,1,Number(rows[0].id),'cancel',{ revision:1 });
    await changes.change(1,1,Number(rows[1].id),'cancel',{ revision:1 });
    expect((await boxes.dashboard(1)).find(row => row.id === box.id).balance).toBe('500.22');
    await boxes.setActive(1,box.id,false);
    await expect(manual.create(1,1,input({ accountId:box.id }))).rejects.toMatchObject({ status:400 });
    await expect(boxes.open(1,box.id,{ date:'2026-11-01',amount:'0' })).rejects.toMatchObject({ status:400 });
  });
  test('edits a manual payment with revision checks and records prior state', async () => {
    const changes = require('./services/finance-operation-changes');
    const payload = input({ amount:'17.75' });
    const saved = await manual.create(1,1,payload);
    await expect(changes.change(1,1,saved.operationId,'edit',{ ...payload,revision:1 })).rejects.toMatchObject({ code:'stale_operation' });
    const result = await changes.change(1,1,saved.operationId,'edit',{ ...payload,revision:0,amount:'18.25' });
    expect(result.revision).toBe(1);
    const { rows:[row] } = await mockPool.query('SELECT amount,revision FROM finance_operations WHERE salon_id=1 AND id=$1',[saved.operationId]);
    expect(row).toEqual({ amount:'-18.25',revision:1 });
    const { rows:[audit] } = await mockPool.query('SELECT previous FROM finance_operation_changes WHERE salon_id=1 AND operation_id=$1',[saved.operationId]);
    expect(audit.previous.operation.amount).toBe('-17.75');
    await changes.change(1,1,saved.operationId,'cancel',{ revision:1 });
  });
  test('persists defaults and disables methods for only the configured tenant', async () => {
    const defaults = require('./services/finance-payment-defaults');
    const enabled = { enabled:true,accountId:null };
    await defaults.set(1,{ visit:{ cash:{ enabled:true,accountId:11 },card:enabled,other:enabled },
      sale:{ cash:{ enabled:false,accountId:11 },card:enabled } });
    expect(defaults.visitRules([{ id:11,type_slug:'cash' }],await defaults.get(1))[0].financeDefault).toBe(true);
    await expect(defaults.saleAccount(1,'cash')).rejects.toMatchObject({ code:'payment_method_disabled' });
    expect(await defaults.saleAccount(2,'cash')).toBeNull();
    const boxes = require('./services/finance-cashboxes');
    await boxes.setActive(1,11,false);
    expect(defaults.visitRules([{ id:11,type_slug:'cash' }],await defaults.getVisit(1))[0].financeDisabled).toBe(true);
    expect(defaults.visitRules([{ id:11,type_slug:'cash' }],await defaults.getVisit(2))[0].financeDisabled).toBe(false);
    await boxes.setActive(1,11,true);
  });
  test('honors explicit cashier write grants within the selected accounts and history dates', async () => {
    const policy = require('./services/finance-access-policy');
    const changes = require('./services/finance-operation-changes');
    const boxes = require('./services/finance-cashboxes');
    const actor = { userId:3,role:'admin_cashier' };
    const unrestrictedAccount = await boxes.save(1,null,{ title:'Other test cashbox',method:'cash' });
    const grant = policy.resolveAccess(actor,[{ userId:3,actions:['manual','edit','cancel','accounts'],accounts:[11],historyDays:1 }]);
    const date = new Intl.DateTimeFormat('sv-SE',{ timeZone:'Europe/Moscow' }).format(new Date());
    const payload = input({ occurredAt:date+'T00:15:00+03:00' });
    await expect(manual.create(1,3,payload)).rejects.toMatchObject({ status:403 });
    await expect(manual.create(1,3,{ ...payload,accountId:unrestrictedAccount.id },grant)).rejects.toMatchObject({ status:403 });
    await expect(manual.create(1,3,{ ...payload,occurredAt:'2026-01-01T00:15:00+03:00' },grant)).rejects.toMatchObject({ status:403 });
    const created = await manual.create(1,3,payload,grant);
    await expect(changes.change(1,3,created.operationId,'edit',{ ...payload,revision:0,accountId:unrestrictedAccount.id },grant)).rejects.toMatchObject({ status:403 });
    await changes.change(1,3,created.operationId,'cancel',{ revision:0 },grant);
    expect((await boxes.dashboard(1,grant)).map(row=>row.id)).toEqual([11]);
  });
  test('writes exactly one signed document and ledger entry in Moscow date', async () => {
    const result = await manual.create(1, 1, input());
    const { rows: [r] } = await mockPool.query('SELECT * FROM finance_operations WHERE id=$1', [result.operationId]);
    expect(r.kind).toBe('manual_expense'); expect(r.amount).toBe('-125.50'); expect(r.method).toBe('cash');
    expect(r.status).toBe('confirmed'); expect(r.salon_id).toBe(1); expect(r.user_id).toBe(1);
    expect(r.op_date.toLocaleDateString('sv', { timeZone: 'Europe/Moscow' })).toBe('2026-11-27');
  });
  test('concurrent retries return the same payment, changed body conflicts', async () => {
    const b = input(); const results = await Promise.all(Array.from({ length: 5 }, () => manual.create(1,1,b)));
    expect(new Set(results.map(r => r.id)).size).toBe(1); expect(results.filter(r => !r.replayed)).toHaveLength(1);
    await expect(manual.create(1,1,{ ...b, amount: '126' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
  test('same key is isolated by salon', async () => {
    const b = input(); const a = await manual.create(1,1,b);
    const other = await manual.create(2,2,{ ...b, recipientId: 22 }); expect(other.id).not.toBe(a.id);
  });
  test('parallel different keys complete with a small connection pool', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => manual.create(1,1,input())));
    expect(new Set(results.map(r => r.id)).size).toBe(8);
  });
  test.each([{ recipientId: 22 }, { recipientType: 'client', recipientId: 32 }, { recipientType: 'staff', recipientId: 42 }, { accountId: 999 }])('rejects foreign or unavailable reference %p', async patch => {
    await expect(manual.create(1,1,input(patch))).rejects.toMatchObject({ status: 400 });
  });
  test('rejects non-owner/admin and foreign author', async () => {
    await expect(manual.create(1,3,input())).rejects.toMatchObject({ status: 403 });
    await expect(manual.create(1,2,input())).rejects.toMatchObject({ status: 403 });
  });
  test('income does not touch bonuses and supports client/staff recipients', async () => {
    for (const [type,id] of [['client',31],['staff',41]]) {
      const r = await manual.create(1,1,input({ articleId: 'other_income', recipientType: type, recipientId: id, amount: '0.01' }));
      const row = (await mockPool.query('SELECT * FROM finance_operations WHERE id=$1',[r.operationId])).rows[0];
      expect(row.amount).toBe('0.01'); expect(row.kind).toBe('manual_income'); expect(row.method).not.toBe('bonus');
    }
    expect(require('./services/bonus-ledger').recompute).not.toHaveBeenCalled();
  });
  test('ledger failure rolls back the document and allows a safe retry', async () => {
    await mockPool.query("ALTER TABLE finance_operations ADD CONSTRAINT test_reject_amount CHECK(amount<>-13.37)");
    const b = input({ amount: '13.37' });
    await expect(manual.create(1,1,b)).rejects.toMatchObject({ code: '23514' });
    expect((await mockPool.query('SELECT id FROM finance_manual_documents WHERE idempotency_key=$1',[b.idempotencyKey])).rows).toHaveLength(0);
    await mockPool.query('ALTER TABLE finance_operations DROP CONSTRAINT test_reject_amount');
    expect((await manual.create(1,1,b)).replayed).toBe(false);
  });
  test('lookup escaping SQL executes and repeated counterparties are idempotent', async () => {
    expect(await manual.recipients(1,'counterparty','vendor')).toEqual([{ id:21,name:'Synthetic vendor' }]);
    expect(await manual.recipients(1,'client','%')).toEqual([]);
    const a = await manual.createCounterparty(1,'New synthetic vendor');
    const b = await manual.createCounterparty(1,'New synthetic vendor'); expect(a.id).toBe(b.id);
  });
  test('DB rejects cross-tenant ledger references even if application validation is bypassed', async () => {
    const a = await manual.create(1,1,input());
    await expect(mockPool.query(`INSERT INTO finance_operations(salon_id,manual_document_id,occurred_at,op_date,kind,method,amount,status,origin)
      VALUES(2,$1,NOW(),CURRENT_DATE,'manual_expense','cash',-1,'confirmed','staff')`,[a.id])).rejects.toMatchObject({ code:'23503' });
  });
  test('custom article controls signed payments and archived references survive in history', async () => {
    const article = await directory.saveArticle(1, null, { title: 'Synthetic service fees', direction: 'expense' });
    const data = input({ articleId: article.id });
    await expect(manual.create(2, 2, { ...data, recipientId: 22 })).rejects.toMatchObject({ status: 400 });
    const result = await manual.create(1, 1, data);
    await expect(directory.saveArticle(2, article.id, { active: false })).rejects.toMatchObject({ status: 404 });
    await expect(directory.saveArticle(1, 'materials', { active: false })).rejects.toMatchObject({ code: 'system_article' });
    await directory.saveArticle(1, article.id, { title: 'Renamed synthetic fees', direction: 'income' });
    await directory.saveArticle(1, article.id, { active: false });
    expect(await directory.articles(1)).not.toContainEqual(expect.objectContaining({ id: article.id }));
    expect(await directory.articles(1, true)).toContainEqual(expect.objectContaining({ id: article.id, active: false }));
    await expect(manual.create(1, 1, input({ articleId: article.id }))).rejects.toMatchObject({ status: 400 });
    await expect(manual.create(1, 1, data)).resolves.toMatchObject({ replayed: true });
    expect((await mockPool.query('SELECT title,amount FROM finance_operations WHERE id=$1', [result.operationId])).rows[0])
      .toEqual({ title: 'Synthetic service fees', amount: '-125.50' });
  });
  test('Excel range validates before atomic import and import retry preserves existing contacts', async () => {
    const header = 'Название\tТип\tКомментарий\r\n';
    const text = header + 'Imported vendor\tИП\t"Example ""quoted""\r\ncomment"';
    await expect(directory.importCounterparties(1, text + '\r\nBroken row\tUnknown', false)).rejects.toThrow('Строка 3');
    expect(await directory.counterparties(1, { q: 'Imported' })).toMatchObject({ rows: [] });
    await expect(directory.importCounterparties(1, text, true)).resolves.toEqual({ count: 1, duplicates: 0 });
    expect(await directory.counterparties(1, { q: 'Imported' })).toMatchObject({ rows: [] });
    await expect(directory.importCounterparties(1, text, false)).resolves.toEqual({ inserted: 1, skipped: 0 });
    await expect(directory.importCounterparties(1, header + 'Imported vendor\tИП\tOther', false)).resolves.toEqual({ inserted: 0, skipped: 1 });
    const { rows: [vendor] } = await directory.counterparties(1, { q: 'Imported' });
    expect(vendor).toMatchObject({ comment: 'Example "quoted"\r\ncomment', type: 'entrepreneur' });
    expect(await directory.counterparties(2, { q: 'Imported' })).toMatchObject({ rows: [] });
    await expect(directory.saveCounterparty(2, vendor.id, { active: false })).rejects.toMatchObject({ status: 404 });
    await directory.saveCounterparty(1, vendor.id, { active: false });
    expect(await manual.recipients(1, 'counterparty', 'Imported')).toEqual([]);
    expect(await directory.counterparties(1, { q: 'Imported', includeArchived: '1' })).toMatchObject({ rows: [{ id: vendor.id, active: false }] });
    await expect(directory.saveCounterparty(1, vendor.id, { active: true })).resolves.toMatchObject({ active: true });
  });
  test('acquiring rounds to kopecks, snapshots account rates, and follows a moved or cancelled payment', async () => {
    const cashboxes = require('./services/finance-cashboxes');
    const changes = require('./services/finance-operation-changes');
    const fees = require('./services/finance-acquiring');
    const account = (title, acquiringPercent, acquiringBank = '') => ({ title, method: 'card', acquiringPercent, acquiringBank });
    const { id: first } = await cashboxes.save(1, null, account('First card account', '1.5000', 'Synthetic bank'));
    const { id: second } = await cashboxes.save(1, null, account('Second card account', '2.2500'));
    const { id: other } = await cashboxes.save(2, null, account('Unrelated card account', '100'));
    expect(first).toBeLessThan(0);
    const b = input({ accountId: first, articleId: 'services', amount: '100.33' });
    const sale = await manual.create(1, 1, b);
    const linked = () => mockPool.query('SELECT id,amount,account_id,comment,status FROM finance_operations WHERE salon_id=$1 AND acquiring_source_id=$2', [1, sale.operationId]).then(r => r.rows);
    const [fee] = await linked();
    expect(fee).toEqual({ id: expect.any(String), amount: '-1.50', account_id: String(first), comment: 'Synthetic bank', status: 'confirmed' });
    expect(await fees.links(1, sale.operationId)).toMatchObject({ acquiringFeeId: fee.id });
    expect(await fees.links(1, fee.id)).toMatchObject({ acquiringSourceId: String(sale.operationId) });
    expect(await fees.links(2, sale.operationId)).toEqual({ acquiringFeeId: null, acquiringSourceId: null });
    await expect(mockPool.query(`UPDATE finance_operations SET acquiring_source_id=$3 WHERE salon_id=$1 AND id=$2`,
      [2, (await manual.create(2, 2, input({ accountId: other, recipientId: 22 }))).operationId, sale.operationId])).rejects.toMatchObject({ code: '23503' });
    await cashboxes.save(1, first, account('First card account', '3', 'Replacement bank'));
    expect((await manual.create(1, 1, b)).replayed).toBe(true);
    await changes.change(1, 1, sale.operationId, 'edit', { ...b, amount: '101', revision: 0 });
    expect(await linked()).toEqual([{ ...fee, amount: '-1.52' }]);
    await changes.change(1, 1, sale.operationId, 'edit', { ...b, accountId: second, amount: '101', revision: 1 });
    expect(await linked()).toEqual([{ ...fee, amount: '-2.27', account_id: String(second), comment: '' }]);
    await changes.change(1, 1, sale.operationId, 'cancel', { revision: 2 });
    expect(await linked()).toEqual([{ ...fee, amount: '-2.27', account_id: String(second), comment: '', status: 'cancelled' }]);
  });
  test('zero-rate sales stay exempt after settings change and externally mirrored receipts never generate a fee', async () => {
    const cashboxes = require('./services/finance-cashboxes');
    const changes = require('./services/finance-operation-changes');
    const fees = require('./services/finance-acquiring');
    const box = { title: 'Initially exempt account', method: 'card', acquiringPercent: '0' };
    const { id: accountId } = await cashboxes.save(1, null, box);
    const data = input({ accountId, articleId: 'services' });
    const sale = await manual.create(1, 1, data);
    await cashboxes.save(1, accountId, { ...box, acquiringPercent: '5.0001' });
    await changes.change(1, 1, sale.operationId, 'edit', { ...data, amount: '133.00', revision: 0 });
    expect(await fees.links(1, sale.operationId)).toMatchObject({ acquiringFeeId: null });
    const q = mockPool.query.bind(mockPool);
    const { rows: [mirror] } = await q(`INSERT INTO finance_operations(salon_id,account_id,occurred_at,op_date,kind,method,amount,status,origin)
       VALUES(1,$1,NOW(),CURRENT_DATE,'goods_sale','card',-1,'confirmed','yclients') RETURNING *`, [accountId]);
    await fees.sync(q, mirror);
    expect(await fees.links(1, mirror.id)).toMatchObject({ acquiringFeeId: null });
  });
  test('bank configuration validates tenant and archive while existing fees preserve the bank ID and name', async () => {
    const cashboxes = require('./services/finance-cashboxes');
    const changes = require('./services/finance-operation-changes');
    const bank = await directory.saveCounterparty(1,null,{name:'Synthetic acquiring bank',type:'company'});
    const box = {title:'Synthetic acquiring account',method:'card',acquiringPercent:'1.5',acquiringCounterpartyId:bank.id};
    await expect(cashboxes.save(2,null,box)).rejects.toMatchObject({code:'acquiring_counterparty_unavailable'});
    const {id:accountId}=await cashboxes.save(1,null,box);
    const body = input({articleId:'services',accountId,amount:'100'});
    const first = await manual.create(1,1,body);
    const fee = async id => (await mockPool.query(`SELECT acquiring_counterparty_id AS bank,comment,amount FROM finance_operations
      WHERE salon_id=$1 AND acquiring_source_id=$2`,[1,id])).rows[0];
    expect(await fee(first.operationId)).toEqual({bank:String(bank.id),comment:bank.name,amount:'-1.50'});
    await directory.saveCounterparty(1,bank.id,{name:'Renamed synthetic acquiring bank',type:'company'});
    await directory.saveCounterparty(1,bank.id,{active:false});
    await expect(cashboxes.save(1,accountId,box)).rejects.toMatchObject({code:'acquiring_counterparty_unavailable'});
    await changes.change(1,1,first.operationId,'edit',{...body,amount:'120',revision:0});
    expect(await fee(first.operationId)).toEqual({bank:String(bank.id),comment:bank.name,amount:'-1.80'});
    const second = await manual.create(1,1,{...body,idempotencyKey:randomUUID()});
    expect(await fee(second.operationId)).toEqual({bank:null,comment:'',amount:'-1.50'});
    await cashboxes.save(1,accountId,{...box,acquiringCounterpartyId:null});
    expect((await cashboxes.find(1,accountId)).acquiringCounterparty).toBeNull();
  });
  test('partial and full local money refunds serialize, replay safely and forbid source edits', async () => {
    const refunds = require('./services/finance-refunds');
    const changes = require('./services/finance-operation-changes');
    const sale = await manual.create(1, 1, input({ articleId: 'services', amount: '10.05' }));
    const data = { amount: '5.01', reason: 'Synthetic returned payment', requestKey: randomUUID() };
    const one = (await Promise.all([refunds.refund(1, 1, sale.operationId, data), refunds.refund(1, 1, sale.operationId, data)]));
    expect(new Set(one.map(r => r.id)).size).toBe(1);
    expect(one.filter(r => !r.replayed)).toHaveLength(1);
    expect(await refunds.preview(1, sale.operationId)).toMatchObject({ available: '5.04', stock: false });
    await expect(refunds.refund(2, 2, sale.operationId, data)).rejects.toMatchObject({ status: 404 });
    await expect(refunds.refund(1, 3, sale.operationId, data)).rejects.toMatchObject({ status: 403 });
    await expect(refunds.refund(1, 1, sale.operationId, { ...data, amount: '5.02' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(refunds.refund(1, 1, sale.operationId, { ...data, requestKey: randomUUID(), amount: '5.05' }))
      .rejects.toMatchObject({ code: 'refund_amount' });
    await expect(changes.change(1, 1, sale.operationId, 'cancel', { revision: 0 })).rejects.toMatchObject({ code: 'refund_unavailable' });
    const full = await refunds.refund(1, 1, sale.operationId, { ...data, requestKey: randomUUID(), amount: '5.04' });
    expect(await refunds.preview(1, sale.operationId)).toMatchObject({ available: '0.00' });
    expect(await refunds.links(1, full.id)).toMatchObject({ refundSourceId: String(sale.operationId) });
  });
  test('partial stock refund restores exact discounted cents and units with rollback', async () => {
    const refunds = require('./services/finance-refunds');
    const q = mockPool.query.bind(mockPool);
    const { rows: [storage] } = await q("INSERT INTO stock_storages(salon_id,title) VALUES(1,'Synthetic stock') RETURNING id");
    const { rows: [document] } = await q(`INSERT INTO stock_documents(salon_id,kind,origin,status,storage_id,doc_date,total_cost)
      VALUES(1,'sale','loyalpro','posted',$1,NOW(),'1.00') RETURNING id`, [storage.id]);
    await q("INSERT INTO yclients_goods_catalog(id,salon_id,title) VALUES(1,1,'Synthetic product')");
    const { rows: [item] } = await q(`INSERT INTO stock_movements(salon_id,document_id,good_row_id,storage_id,qty,unit_type,qty_base,cost,source,occurred_at)
      VALUES(1,$1,1,$2,3,1,-9,1,'loyalpro',NOW()) RETURNING id`, [document.id, storage.id]);
    const card = await require('./services/finance-cashboxes').save(1,null,{ title:'Synthetic split card',method:'card' });
    const { rows: [sale,second] } = await q(`INSERT INTO finance_operations(salon_id,account_id,account_title,stock_document_id,occurred_at,op_date,kind,method,amount,status,origin)
      VALUES(1,11,'Synthetic cash',$1,NOW(),CURRENT_DATE,'goods_sale','cash',0.50,'confirmed','loyalpro'),
      (1,$2,'Synthetic split card',$1,NOW(),CURRENT_DATE,'goods_sale','card',0.50,'confirmed','loyalpro') RETURNING id`, [document.id,card.id]);
    const sourceId = Number(sale.id);
    const first = { lines: [{ id: item.id, qty: 1 }], reason: 'Synthetic item returned', requestKey: randomUUID(),
      tenders:[{id:sale.id,amount:'0.33'}] };
    await q("ALTER TABLE finance_operations ADD CONSTRAINT test_reject_refund CHECK(kind<>'payment_reversal') NOT VALID");
    await expect(refunds.refund(1, 1, sourceId, first)).rejects.toMatchObject({ code: '23514' });
    expect((await q("SELECT id FROM stock_documents WHERE salon_id=1 AND kind='return'")).rows).toHaveLength(0);
    await q('ALTER TABLE finance_operations DROP CONSTRAINT test_reject_refund');
    expect(await refunds.refund(1, 1, sourceId, first)).toMatchObject({ amount: '0.33' });
    expect(await refunds.preview(1, sourceId)).toMatchObject({ available: '0.67', lines: [{ quantity: '2.0000' }] });
    const final = { ...first, requestKey: randomUUID(), lines: [{ id: item.id, qty: 2 }],
      tenders:[{id:sale.id,amount:'0.17'},{id:second.id,amount:'0.50'}] };
    expect(await refunds.refund(1, 1, sourceId, final)).toMatchObject({ amount: '0.67' });
    expect(await refunds.refund(1, 1, sourceId, final)).toMatchObject({ amount: '0.67',replayed:true });
    expect((await q(`SELECT SUM(m.qty_base) AS base FROM stock_movements m
      JOIN stock_documents d ON d.salon_id=m.salon_id AND d.id=m.document_id WHERE d.salon_id=1 AND d.kind='return'`)).rows[0].base).toBe('9.0000');
    await expect(refunds.assertUnrefunded(q, 1, { documentId: document.id })).rejects.toMatchObject({ code: 'refund_unavailable' });
  });
  test('external voucher reconciliation links one verified reversal without posting money or changing entitlement', async () => {
    const external = require('./services/finance-external-refunds');
    const q = mockPool.query.bind(mockPool);
    const { rows:[voucher, reversal, wrong] } = await q(`INSERT INTO finance_operations
      (salon_id,occurred_at,op_date,kind,method,amount,status,origin,account_id,client_id,yclients_record_id,journal_operation_id)
      VALUES(1,NOW(),CURRENT_DATE,'certificate_sale','cash',100,'confirmed','loyalpro',11,31,100, NULL),
      (1,NOW(),CURRENT_DATE,'payment_reversal','cash',-25,'confirmed','journal',11,31,100,$1::uuid),
      (1,NOW(),CURRENT_DATE,'payment_reversal','cash',-25,'confirmed','journal',11,31,101,$2::uuid) RETURNING id`,[randomUUID(),randomUUID()]);
    const id = Number(voucher.id), data = {requestKey:randomUUID(),amount:'25',reason:'Synthetic loyalty reconciliation'};
    const request = await external.open(1,1,id,data);
    expect(await external.open(1,1,id,data)).toEqual({id:request.id,replayed:true});
    expect(await external.status(1,id)).toMatchObject({available:'75.00',voucher:true,rows:[{status:'pending'}]});
    const evidence = {reversalId:reversal.id,evidence:'Synthetic verified provider reference',voucherBefore:'100',voucherRemaining:'75',voucherUnit:'money'};
    await expect(external.verify(1,1,id,Number(request.id),{...evidence,reversalId:wrong.id})).rejects.toMatchObject({code:'reversal_mismatch'});
    await expect(external.verify(1,1,id,Number(request.id),{...evidence,voucherRemaining:'150'})).rejects.toMatchObject({code:'validation'});
    await expect(external.verify(1,1,id,Number(request.id),evidence)).resolves.toMatchObject({verified:true});
    expect(await external.status(1,id)).toMatchObject({rows:[{status:'verified',reversalId:reversal.id,voucherRemaining:'75.0000'}]});
    await expect(external.status(2,id)).rejects.toMatchObject({status:404});
    const another = await external.open(1,1,id,{...data,requestKey:randomUUID()});
    await expect(external.verify(1,1,id,Number(another.id),evidence)).rejects.toMatchObject({code:'reversal_already_linked'});
    await q("UPDATE finance_operations SET status='cancelled' WHERE salon_id=1 AND id=$1",[reversal.id]);
    expect(await external.status(1,id)).toMatchObject({rows:[{status:'pending'},{status:'needs_review'}]});
    await expect(external.close(1,1,id,Number(request.id))).rejects.toMatchObject({code:'request_not_pending'});
    await expect(external.close(1,1,id,Number(another.id))).resolves.toMatchObject({closed:true});
    expect(await external.status(1,id)).toMatchObject({available:'75.00',rows:[{status:'closed'},{status:'needs_review'}]});
    expect((await q(`SELECT COUNT(*) AS n FROM finance_operations WHERE salon_id=1 AND yclients_record_id IN (100,101)`)).rows[0].n).toBe('3');
  });
  test('history adopts a mirror in place, protects edits and cancellations across sync and salons', async () => {
    const q = mockPool.query.bind(mockPool);
    const external = require('./services/finance-external');
    const changes = require('./services/finance-operation-changes');
    await q(`ALTER TABLE clients ADD COLUMN yclients_client_id bigint;
      UPDATE clients SET yclients_client_id=77 WHERE salon_id=1 AND id=31;
      CREATE TABLE revenue_operations(id serial PRIMARY KEY,salon_id int,yclients_operation_id bigint,category text,amount numeric(12,2),
        operation_date date,operation_at timestamptz,client_id int,yclients_client_id bigint,yclients_record_id bigint,expense_id int,
        expense_title text,sold_item_type text,account_title text,is_cash boolean,raw_payload jsonb,source text,sold_by_yc_staff_id bigint,
        UNIQUE(salon_id,yclients_operation_id))`);
    const row = { id:7100, amount:100, date:'2026-11-25T10:15:00+03:00', account:{ id:11,is_cash:true },
      client:{ id:77 }, record_id:9001, expense:{ title:'Оказание услуг' } };
    const salon = { id:1 };
    const { operationId:id } = await external.ingestTransaction(salon,row);
    const edit = { ...input({articleId:'services',recipientType:'client',recipientId:31}), revision:0 };
    await expect(changes.change(1,1,id,'edit',edit)).rejects.toMatchObject({ code:'source_managed' });
    const day = '2026-11-25';
    const snap = rows => ({from:day,to:day,complete:true,observedAt:new Date().toISOString(),transactions:rows,allTransactions:rows});
    const migrate = () => require('./services/finance-reconcile').reconcileSalon(salon, {
      from:day,to:day,apply:true,localize:true,snapshot:snap([row]),cancelledSnapshot:snap([{...row,id:7101}]) });
    expect(await migrate()).toMatchObject({localized:2,updated:1,cancelled:1});
    expect(await migrate()).toMatchObject({localized:0,stale:2});
    const verify = () => require('./scripts/finance-history').verify(1,snap([row]),snap([{...row,id:7101}]));
    expect(await verify()).toMatchObject({ matched:2, discrepancies:0 });
    await expect(changes.change(1,1,id,'edit',{...edit,articleId:'materials'})).rejects.toMatchObject({code:'direction_mismatch'});
    await expect(changes.change(2,2,id,'edit',edit)).rejects.toMatchObject({ status:404 });
    await expect(changes.change(1,1,id,'edit',{...edit,recipientId:32})).rejects.toMatchObject({ status:400 });
    await changes.change(1,1,id,'edit',edit);
    await expect(changes.change(1,1,id,'edit',edit)).rejects.toMatchObject({ code:'stale_operation' });
    expect((await external.cancel(salon,row.id)).action).toBe('stale');
    expect((await external.ingestTransaction(salon,row,{localize:true})).action).toBe('stale');
    expect((await external.ingestTransaction({ id:2 },row)).action).toBe('inserted');
    const check = () => q(`SELECT f.amount,f.kind,f.status,f.revision,d.amount AS doc,r.amount AS revenue,x.payload->>'amount' AS original
      FROM finance_operations f JOIN finance_external_operations x ON x.salon_id=f.salon_id AND x.id=f.external_operation_id
      JOIN finance_manual_documents d ON d.salon_id=f.salon_id AND d.id=f.manual_document_id
      LEFT JOIN revenue_operations r ON r.salon_id=f.salon_id AND r.yclients_operation_id=f.yclients_operation_id
      WHERE f.salon_id=1 AND f.yclients_operation_id=7100`);
    expect((await check()).rows).toEqual([{ amount:'125.50', kind:'visit_payment',status:'confirmed',revision:1,
      doc:'125.50',revenue:'125.50',original:'100' }]);
    await changes.change(1,1,id,'edit',{ ...edit, revision:1, amount:'88' });
    await changes.change(1,1,id,'cancel',{ revision:2 });
    expect((await external.ingestTransaction(salon,row)).action).toBe('stale');
    expect((await check()).rows[0]).toMatchObject({status:'cancelled',revenue:null,revision:3,doc:'88.00'});
    expect(await verify()).toMatchObject({matched:1,localEdits:1,discrepancies:0});
    expect((await q('SELECT action FROM finance_operation_changes WHERE salon_id=1 AND operation_id=$1',[id])).rows).toHaveLength(3);
    const expense = { ...row, id:7102, amount:-17, client:null, record_id:null, expense:{title:'Закупка материалов'} };
    const adopted = await external.ingestTransaction(salon,expense,{localize:true});
    await changes.change(1,1,adopted.operationId,'edit',{...input({ amount:'18.27' }),revision:0});
    expect((await q('SELECT amount,kind FROM finance_operations WHERE salon_id=1 AND id=$1',[adopted.operationId])).rows)
      .toEqual([{ amount:'-18.27',kind:'other_expense' }]);
    expect((await q('SELECT id FROM revenue_operations WHERE salon_id=1 AND yclients_operation_id=7102')).rowCount).toBe(0);
    const protectedOp = await external.ingestTransaction(salon,{...row,id:7103},{localize:true});
    await q(`INSERT INTO finance_external_refund_requests(salon_id,source_id,request_key,amount,reason,opened_by)
      VALUES(1,$1,$2,10,'synthetic',1)`,[protectedOp.operationId,randomUUID()]);
    await expect(changes.change(1,1,protectedOp.operationId,'cancel',{revision:0})).rejects.toMatchObject({code:'refund_unavailable'});
  });
});
