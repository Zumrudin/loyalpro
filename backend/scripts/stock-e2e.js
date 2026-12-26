'use strict';
// Real PostgreSQL/API acceptance. TEMP tables and sequences; cleanup always ROLLBACK.
require('dotenv').config({ quiet: true });
const assert = require('assert/strict'),
  express = require('express'),
  jwt = require('jsonwebtoken');
const { pool } = require('../db'),
  config = require('../config');
const TABLES = [
  'salons',
  'users',
  'sessions',
  'clients',
  'records',
  'yclients_goods_catalog',
  'stock_storages',
  'stock_units',
  'stock_suppliers',
  'stock_documents',
  'stock_movements',
  'stock_document_events',
  'stock_openings',
  'stock_inventory_lines',
  'stock_ingest_pending',
  'stock_settings',
  'goods_transactions',
  'finance_operations',
  'finance_refunds',
  'finance_cashboxes',
  'finance_acquiring_snapshots',
  'finance_payment_defaults',
  'goods_price_overrides',
  'service_tech_cards',
  'tech_cards',
  'service_catalog',
  'journal_reference_cache',
  'journal_outbox',
  'appointment_goods_sets',
  'appointment_goods_codes',
  'appointment_goods_lines',
  'appointment_goods_requests',
];
async function withEnvironment(fn) {
  const client = await pool.connect(),
    q = client.query.bind(client);
  let server;
  const originalQuery = pool.query,
    originalConnect = pool.connect;
  const yc = require('../services/yclients'),
    originals = {};
  try {
    assert.equal(
      (await q('SELECT current_database() AS name')).rows[0].name,
      'loyalpro_test',
      'Only loyalpro_test is allowed',
    );
    await q('BEGIN');
    for (const table of TABLES) {
      await q(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
      const columns = (
        await q(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_default LIKE 'nextval%'",
          [table],
        )
      ).rows;
      for (const { column_name: col } of columns) {
        const seq = 'e2e_' + table + '_' + col;
        await q(`CREATE TEMP SEQUENCE ${seq} START 1000`);
        await q(`ALTER TABLE pg_temp.${table} ALTER COLUMN ${col} SET DEFAULT nextval('pg_temp.${seq}')`);
      }
    }
    await q('SET LOCAL search_path TO pg_temp');
    await q(require('../migrations').STOCK_CONSUMABLE_STATE_DDL.replace('CREATE TABLE', 'CREATE TEMP TABLE'));
    // Keep both the alias trigger function and its supporting table transaction-local.
    await q(require('../migrations').STOCK_CONSUMABLE_MIRROR_DDL
      .replace('CREATE TABLE IF NOT EXISTS stock_consumable_mirror_keys', 'CREATE TEMP TABLE IF NOT EXISTS stock_consumable_mirror_keys')
      .replaceAll('stock_reconcile_visit_materials(', 'pg_temp.stock_reconcile_visit_materials(')
      .replaceAll('FUNCTION stock_bind_consumable_alias()', 'FUNCTION pg_temp.stock_bind_consumable_alias()'));
    const { STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, STOCK_HISTORY_DDL } = require('../migrations');
    await q(STOCK_RECEIPT_DDL);
    await q(STOCK_TENANT_INTEGRITY_DDL);
    for (const ddl of STOCK_HISTORY_DDL) {
      await q(ddl.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE IF NOT EXISTS')
        .replace(/FUNCTION stock_audit_/g, 'FUNCTION pg_temp.stock_audit_'));
    }
    // New sale fields are exercised only in isolated TEMP tables, never public schema.
    await q('ALTER TABLE pg_temp.stock_documents ADD COLUMN IF NOT EXISTS request_id UUID');
    await q('ALTER TABLE pg_temp.stock_documents ADD COLUMN IF NOT EXISTS request_hash TEXT');
    await q('CREATE UNIQUE INDEX IF NOT EXISTS e2e_stock_sale_request ON pg_temp.stock_documents(salon_id, request_id) WHERE request_id IS NOT NULL');
    await q("INSERT INTO salons(id,name) VALUES(1,'Synthetic salon'),(2,'Synthetic other salon')");
    const tokens = new Map();
    for (const salonId of [1, 2]) for (const [index, role] of ['owner', 'admin', 'specialist'].entries()) {
      const userId = salonId * 10 + index;
      await q("INSERT INTO users(id,salon_id,email,password_hash,name,role) VALUES($1,$2,$3,'unused','Synthetic staff',$4)",
        [userId, salonId, `stock-e2e-${userId}@example.invalid`, role]);
      const value = jwt.sign({userId, salonId, role}, config.JWT_SECRET, {expiresIn:'10m'});
      await q("INSERT INTO sessions(user_id,token,expires_at) VALUES($1,$2,NOW()+INTERVAL '10 minutes')", [userId,value]);
      tokens.set(`${salonId}:${role}`, value);
    }
    pool.query = (...args) => q(...args);
    pool.connect = async () => ({
      query: (sql, params) =>
        q(
          sql === 'BEGIN'
            ? 'SAVEPOINT stock_operation'
            : sql === 'COMMIT'
              ? 'RELEASE SAVEPOINT stock_operation'
              : sql === 'ROLLBACK'
                ? 'ROLLBACK TO SAVEPOINT stock_operation'
                : sql,
          params,
        ),
      release() {},
    });
    for (const [k, v] of Object.entries(yc))
      if (typeof v === 'function') {
        originals[k] = v;
        yc[k] = () => {
          throw new Error('External calls disabled in stock E2E');
        };
      }
    await q(
      "INSERT INTO stock_storages(id,salon_id,title,for_sale,for_service) VALUES(1,1,'Synthetic sales',true,true),(2,1,'Synthetic second',true,true),(3,2,'Other tenant',true,true)",
    );
    await q("INSERT INTO stock_units(id,salon_id,title,short_title) VALUES(1,1,'Piece','pc')");
    await q(
      "INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,title,source,unit,service_unit,unit_equals,unit_id,service_unit_id,local_sale_price,unit_actual_cost) VALUES(1,1,101,'Synthetic <cream>','loyalpro','pc','pc',1,1,1,10,2),(2,2,202,'Other tenant','loyalpro','pc','pc',1,1,1,10,2)",
    );
    await q("INSERT INTO stock_suppliers(id,salon_id,title) VALUES(1,1,'Synthetic supplier'),(2,2,'Foreign supplier')");
    await q("INSERT INTO yclients_goods_catalog(id,salon_id,yclients_good_id,title,source,unit,service_unit,unit_equals,stock_active) VALUES(3,1,NULL,'Synthetic receipt A','loyalpro','pc','ml',5,true),(4,1,NULL,'Synthetic receipt B','loyalpro','pc','pc',1,true)");
    await q(
      'INSERT INTO stock_settings(salon_id,enabled,default_sale_storage_id,default_service_storage_id) VALUES(1,true,1,1),(2,true,3,3)',
    );
    await q(
      "INSERT INTO clients(id,salon_id,name,yclients_client_id) VALUES(1,1,'Synthetic client',111),(2,1,'Synthetic other client',112)",
    );
    await q(
      'INSERT INTO records(id,salon_id,yclients_record_id,client_id,yclients_client_id,visit_date,raw_payload) VALUES(1,1,90,1,111,CURRENT_DATE,$1)',
      [JSON.stringify({ staff_id: 30, services: [{ id: 20, title: 'Synthetic service', amount: 2 }] })],
    );
    await q("INSERT INTO tech_cards(id,salon_id,title,items,source) VALUES(1,1,'Synthetic card',$1,'manual')", [
      JSON.stringify([{ good_id: 101, amount: 2 }]),
    ]);
    await q("INSERT INTO service_tech_cards(salon_id,service_yc_id,tech_card_id,source) VALUES(1,20,1,'manual')");
    await q("INSERT INTO journal_reference_cache(salon_id,kind,payload) VALUES(1,'staff',$1)", [
      JSON.stringify([{ id: 30, name: 'Synthetic staff' }]),
    ]);
    const app = express();
    app.use(express.json());
    app.use('/api/stock', require('../routes/stock'));
    app.use(express.static(require('path').join(__dirname, '../../frontend')));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const token = (role = 'owner', salonId = 1) =>
      tokens.get(`${salonId}:${role}`);
    const request = async (method, path, body, { role = 'owner', salonId = 1, status = 200, noAuth = false } = {}) => {
      const r = await fetch(base + '/api/stock' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(!noAuth ? { Authorization: 'Bearer ' + token(role, salonId) } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await r.json();
      assert.equal(
        r.status,
        status,
        `${method} ${path.split('?')[0]} expected ${status}, got ${r.status}: ${data.code || data.error || ''}`,
      );
      return data;
    };
    await fn({ request, q, app, base, token });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    pool.query = originalQuery;
    pool.connect = originalConnect;
    Object.assign(yc, originals);
    await q('ROLLBACK').catch(() => {});
    client.release();
  }
}
async function acceptance({ request, q }) {
  const post = (p, b, opts = {}) => request('POST', p, b, { status: 201, ...opts });
  const line = { goodRowId: 1, qty: 10, unitType: 1, costPerUnit: 2 };
  const doc = { kind: 'receipt', storageId: 1, docDate: new Date().toISOString(), lines: [line] };
  await request('GET', '/goods', undefined, { noAuth: true, status: 401 });
  await request('GET', '/goods', undefined, { role: 'specialist', status: 403 });
  await request('PUT', '/settings', { defaultSaleStorageId: 1 }, { role: 'admin', status: 403 });
  await request('GET', '/goods/1', undefined, { salonId: 2, status: 404 });
  await post('/documents', { ...doc, storageId: 3 }, { status: 400 });
  await post('/documents', { ...doc, lines: [{ ...line, goodRowId: 2 }] }, { status: 400 });
  await post(
    '/sales',
    { storageId: 1, clientId: 1, masterStaffYcId: 999, lines: [line], payments: [{ method: 'cash', amount: 20 }] },
    { status: 400 },
  );
  await post(
    '/sales',
    { storageId: 1, clientId: 2, recordId: 90, lines: [line], payments: [{ method: 'cash', amount: 20 }] },
    { status: 400 },
  );
  await post('/sales', { storageId: 1, clientId: 1, gift: true, lines: [line], payments: [] }, { status: 400 });
  // Receipt API acceptance uses dedicated synthetic goods so existing sale checks stay independent.
  const receiptBody = { ...doc, supplierId: 1, lines: [
    {goodRowId:3,qty:2,unitType:1,costPerUnit:100}, {goodRowId:4,qty:3,unitType:1,costPerUnit:20}] };
  const editable = await post('/documents', receiptBody);
  const revised = await request('PUT', `/documents/${editable.id}`, { ...receiptBody,
    storageId:2,isPaid:true,updatedAt:editable.updated_at,lines:[
      {goodRowId:3,qty:3,unitType:1,costPerUnit:110}, {goodRowId:4,qty:4,unitType:1,costPerUnit:25}] });
  assert.equal(revised.is_paid,true); assert.ok(revised.paid_at);
  assert.equal(Number(revised.total_cost),430); assert.equal(revised.lines.length,2);
  assert.equal(revised.supplier_title,'Synthetic supplier');
  const revisedBalances=(await request('GET','/balances')).filter(r=>[3,4].includes(Number(r.good_row_id)));
  assert.deepEqual(revisedBalances.map(r=>[Number(r.good_row_id),Number(r.storage_id),Number(r.qty_base)]).sort(),[[3,2,15],[4,2,4]]);
  const receiptMovements=(await q('SELECT salon_id,deleted_at FROM stock_movements WHERE document_id=$1',[editable.id])).rows;
  assert.equal(receiptMovements.length,4); assert.equal(receiptMovements.filter(r=>r.deleted_at).length,2);
  assert.ok(receiptMovements.every(r=>r.salon_id===1));
  const receiptHistory=await request('GET',`/documents/${editable.id}/history`);
  assert.ok(receiptHistory.events.some(e=>e.action==='document_changed'));
  assert.ok(receiptHistory.events.some(e=>e.action==='movement_deleted'));
  const stale=await request('PUT',`/documents/${editable.id}`,{...receiptBody,updatedAt:editable.updated_at},{status:409});
  assert.equal(stale.code,'stale');
  await request('PUT',`/documents/${editable.id}`,{...receiptBody,supplierId:2,updatedAt:revised.updated_at},{status:400});
  await request('POST',`/documents/${editable.id}/cancel`,{reason:'Synthetic receipt acceptance complete'});
  const receipt = await post('/documents', doc);
  assert.equal(Number((await request('GET', '/balances'))[0].qty_base), 10);
  const docsBefore = (await q('SELECT count(*) AS n FROM stock_documents')).rows[0].n;
  await q('ALTER TABLE pg_temp.finance_operations ADD CONSTRAINT synthetic_payment_failure CHECK (amount < 5)');
  await post(
    '/sales',
    {
      storageId: 1,
      clientId: 1,
      lines: [{ ...line, qty: 1, costPerUnit: 10 }],
      payments: [{ method: 'cash', amount: 10 }],
    },
    { status: 502 },
  );
  assert.equal((await q('SELECT count(*) AS n FROM stock_documents')).rows[0].n, docsBefore);
  assert.equal((await q('SELECT count(*) AS n FROM finance_operations')).rows[0].n, '0');
  await q('ALTER TABLE pg_temp.finance_operations DROP CONSTRAINT synthetic_payment_failure');
  const sale = (
    await post('/sales', {
      storageId: 1,
      clientId: 1,
      recordId: 90,
      lines: [{ ...line, qty: 2, costPerUnit: 10 }],
      payments: [
        { method: 'cash', amount: 7 },
        { method: 'card', amount: 13 },
      ],
    })
  ).document;
  assert.equal((await request('GET', '/documents/' + sale.id)).payments.length, 2);
  await post(
    '/sales',
    {
      storageId: 1,
      clientId: 1,
      lines: [{ ...line, qty: 1, costPerUnit: 10 }],
      payments: [{ method: 'cash', amount: 9 }],
    },
    { status: 400 },
  );
  assert.equal((await request('GET', '/clients/1/purchases')).length, 1);
  await request('POST', '/documents/' + sale.id + '/cancel', { reason: 'Synthetic cleanup' });
  assert.equal((await q("SELECT count(*) AS n FROM finance_operations WHERE status<>'cancelled'")).rows[0].n, '0');
  // Unpaid sale is posted once; subsequent payments never move stock again.
  const { randomUUID } = require('crypto');
  const unpaidBody = { storageId: 1, clientId: 1, unpaid: true, payments: [],
    requestId: randomUUID(), docDate: '2026-11-15T00:05:00+03:00', comment: 'Synthetic unpaid sale',
    lines: [{ ...line, qty: 1, costPerUnit: 10 }] };
  const unpaidSale = (await post('/sales', unpaidBody)).document;
  assert.equal(unpaidSale.status, 'posted');
  assert.equal(unpaidSale.outstandingAmount, 10);
  assert.equal((await request('GET', '/balances'))[0].qty_base * 1, 9);
  assert.equal((await post('/sales', unpaidBody)).document.id, unpaidSale.id);
  await post('/sales', { ...unpaidBody, comment: 'Changed payload' }, { status: 409 });
  assert.equal((await q('SELECT count(*) AS n FROM finance_operations WHERE stock_document_id=$1', [unpaidSale.id])).rows[0].n, '0');
  const payPath = '/sales/' + unpaidSale.id + '/payments';
  const payment = { paymentId: randomUUID(), method: 'cash', amount: 4 };
  const partial = await request('POST', payPath, payment, { status: 201 });
  assert.equal(partial.outstandingAmount, 6);
  assert.equal((await request('POST', payPath, payment, { status: 201 })).outstandingAmount, 6);
  await request('POST', payPath, { ...payment, amount: 5 }, { status: 409 });
  await request('POST', payPath, { ...payment, paymentId: randomUUID(), amount: 7 }, { status: 409 });
  await request('POST', payPath, { ...payment, paymentId: randomUUID() }, { salonId: 2, status: 404 });
  await request('POST', payPath, payment, { role: 'specialist', status: 403 });
  const paid = await request('POST', payPath, { paymentId: randomUUID(), method: 'card', amount: 6 }, { status: 201 });
  assert.equal(paid.outstandingAmount, 0);
  assert.equal((await q('SELECT count(*) AS n FROM stock_movements WHERE document_id=$1', [unpaidSale.id])).rows[0].n, '1');
  assert.equal((await request('GET', '/balances'))[0].qty_base * 1, 9);
  await request('GET', '/clients/1', undefined, { salonId: 2, status: 404 });
  const identity = await request('GET', '/clients/1');
  assert.equal(identity.displayName, 'Synthetic client');
  assert.equal('yclients_data' in identity, false);
  await request('POST', '/documents/' + unpaidSale.id + '/cancel', { reason: 'Synthetic cleanup' });
  await request('POST', payPath, { paymentId: randomUUID(), method: 'cash', amount: 1 }, { status: 409 });
  assert.equal((await request('GET', '/balances'))[0].qty_base * 1, 10);
  const move = await post('/documents', { ...doc, kind: 'move', toStorageId: 2, lines: [{ ...line, qty: 3 }] });
  assert.equal(
    (await request('GET', '/balances')).reduce((sum, r) => sum + Number(r.qty_base), 0),
    10,
  );
  await request('POST', '/documents/' + move.id + '/cancel', { reason: 'Synthetic cleanup' });
  assert.equal((await request('GET', '/records/90/consumables')).summary.expected, 8);
  await request('PUT', '/records/90/consumables/20', { lines: [{ goodRowId: 1, qtyBase: 4 }] });
  assert.equal(
    (await request('PUT', '/records/90/consumables/20', { lines: [{ goodRowId: 1, qtyBase: 4 }] })).unchanged,
    true,
  );
  assert.equal((await request('GET', '/records/90/consumables')).summary.actual, 8);
  await request('PUT', '/records/90/consumables/20', { lines: [] });
  const inv = await post('/inventories', { storageId: 1 });
  await request('PUT', '/inventories/' + inv.id + '/lines', {
    lines: [{ goodRowId: 1, counted: 10, countedUnitType: 1 }],
  });
  await request('POST', '/inventories/' + inv.id + '/post', {});
  assert.equal((await q('SELECT count(*) AS n FROM stock_movements WHERE document_id=$1', [inv.id])).rows[0].n, '0');
  assert.equal((await request('GET', '/goods/1')).unitPrice.price, 2);
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
  const report = await request('GET', '/reports/turnover?from=' + day + '&to=' + day);
  assert.equal(Number(report.rows.find((r) => Number(r.storage_id) === 1).end_qty), 10);
  await request('POST', '/documents/' + receipt.id + '/cancel', { reason: 'Synthetic cleanup' });
  assert.equal(
    (await request('GET', '/balances')).reduce((s, r) => s + Number(r.qty_base), 0),
    0,
  );
  console.log(
    'PASS PostgreSQL/API: tenant/role checks, receipt, mixed-payment sale/cancel, unpaid sale/create replay/partial payment/replay/debt settlement/cancel, transfer, inventory zero delta, consumable corrections/no-op, receipt prices, turnover; rollback cleanup.',
  );
}
if (require.main === module)
  withEnvironment(acceptance)
    .catch((e) => {
      console.error('FAIL', e.code || e.name, e.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
module.exports = { withEnvironment, acceptance };
