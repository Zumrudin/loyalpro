'use strict';

// Opt in with a private, disposable PostgreSQL Unix socket. Never load the
// application connection settings. HTTP middleware supplies synthetic sessions.
jest.mock('./db', () => {
  const { Pool } = require('pg');
  const host = process.env.STAFF_PERMISSIONS_TEST_SOCKET;
  if (!/^\/tmp\/staff-permissions-pg-[\w-]+$/.test(host || '')) throw new Error('Isolated test socket required');
  const pool = new Pool({ host, port: 55437, database: 'postgres', user: 'postgres',
    options: '-c search_path=staff_permissions_test_' + process.pid });
  const query = (...args) => pool.query(...args);
  const any = async (...args) => (await query(...args)).rows;
  const one = async (...args) => (await any(...args))[0] || null;
  return { pool, db: { any, many: any, one, oneOrNone: one, query }, withTransaction: async fn => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } };
});
const isolated = process.env.STAFF_PERMISSIONS_TEST_SOCKET ? describe : describe.skip;
isolated('staff permission editor against PostgreSQL', () => {
  let pool, server, origin;
  const previousSalons = process.env.STAFF_PERMISSION_SALONS;
  const schema = 'staff_permissions_test_' + process.pid;
  const journalOff = {
    positions: [], staffIds: [], historyDays: 0, viewSchedule: false, editSchedule: false, showPhones: false,
    moveRecord: false, showStats: false, showWaitlist: false
  };
  const journalFull = {
    positions: null, staffIds: null, historyDays: null, viewSchedule: true, editSchedule: true, showPhones: true,
    moveRecord: true, showStats: true, showWaitlist: true
  };
  const templatePolicy = { actions: ['view', 'export'], accounts: [-2], historyDays: 15 };
  const employeePolicy = { actions: ['view'], accounts: [-2], historyDays: 7 };
  const operationalAbonementActions = [
    'viewAbonements', 'sellAbonement', 'redeemAbonement', 'refundAbonement', 'undoAbonement', 'adjustAbonement'
  ];
  const managementAbonementActions = ['manageAbonementTypes', 'manageAbonementGroups'];
  const abonementActions = [...operationalAbonementActions, ...managementAbonementActions];
  const abonementAccess = (actions) => Object.fromEntries(abonementActions.map(key => [key, actions.includes(key)]));
  async function request(method, path, body, session = 'owner') {
    const response = await fetch(origin + path, { method, headers: {
      'content-type': 'application/json', 'x-test-session': session
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, data: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text };
  }
  async function ok(method, path, body) {
    const result = await request(method, path, body);
    expect([200, 201, 204]).toContain(result.status);
    return result.data;
  }
  const staff = '/api/staff-permissions';
  beforeAll(async () => {
    process.env.STAFF_PERMISSION_SALONS = '1,2';
    const express = require('express');
    pool = require('./db').pool;
    const ddl = require('./migrations');
    await pool.query('CREATE SCHEMA ' + schema);
    await pool.query(`CREATE TABLE salons(id INTEGER PRIMARY KEY);
      CREATE TABLE users(id INTEGER PRIMARY KEY,salon_id INTEGER REFERENCES salons(id),
        role TEXT,name TEXT,is_active BOOLEAN DEFAULT TRUE,UNIQUE(salon_id,id));
      CREATE TABLE clients(salon_id INTEGER,id INTEGER,name TEXT,phone TEXT,PRIMARY KEY(salon_id,id));
      CREATE TABLE journal_reference_cache(salon_id INTEGER,kind TEXT,payload JSONB);
      CREATE TABLE finance_counterparties(salon_id INTEGER,id BIGINT,name TEXT,is_active BOOLEAN);
      CREATE TABLE finance_cashboxes(salon_id INTEGER,account_id BIGINT,title TEXT,method TEXT,
        is_active BOOLEAN DEFAULT TRUE,sort_order INTEGER DEFAULT 0,starts_at TIMESTAMPTZ,opening_amount NUMERIC,
        acquiring_percent NUMERIC,acquiring_bank TEXT,acquiring_counterparty_id BIGINT);
      INSERT INTO salons VALUES(1),(2);
      INSERT INTO clients VALUES(1,1,'Local',NULL),(2,1,'Other salon',NULL),(2,2,'Only foreign',NULL);
      INSERT INTO journal_reference_cache VALUES
        (1,'staff','[{"id":91,"name":"A","position":{"title":"First"}},{"id":92,"fired":true},{"id":93,"specialization":"Administrator"}]'),
        (2,'staff','[{"id":94,"name":"B","specialization":"Second"}]');
      INSERT INTO finance_cashboxes(salon_id,account_id,title,method) VALUES(1,-2,'Desk','cash'),(2,-3,'Foreign','cash');
      INSERT INTO users(id,salon_id,role,name) VALUES (10,1,'owner','Owner'),(11,1,'admin','Administrator'),
        (12,1,'specialist','A'),(13,1,'admin_cashier','B'),(20,2,'owner','Owner B'),(21,2,'admin','Other salon'),
        (14,1,'admin','C'),(15,1,'admin_cashier','D'),(16,1,'specialist','E'),(17,1,'specialist','F'),(22,2,'admin','Other editor');
    `);
    await pool.query(ddl.FINANCE_SETTINGS_DDL);
    await pool.query(ddl.STAFF_PERMISSIONS_DDL);
    await pool.query(ddl.STAFF_PERMISSIONS_DDL);
    await pool.query(ddl.JOURNAL_WAITLIST_DDL);
    await pool.query(ddl.JOURNAL_WAITLIST_DDL);
    const app = express();
    app.use(express.json());
    const sessions = {
      owner: { role: 'owner', salonId: 1, userId: 10 },
      admin: { role: 'admin', salonId: 1, userId: 11 },
      specialist: { role: 'specialist', salonId: 1, userId: 12 },
      other: { role: 'owner', salonId: 2, userId: 20 },
    };
    app.use((req, res, next) => { req.user = sessions[req.get('x-test-session')]; next(); });
    app.use(staff, require('./routes/staff-permissions'));
    const finance = require('./routes/finance-access');
    app.use('/api/finance', finance.guard, finance.router);
    server = await new Promise(resolve => {
      const http = app.listen(0, '127.0.0.1', () => resolve(http));
    });
    origin = 'http://127.0.0.1:' + server.address().port;
  });
  afterAll(async () => {
    if (previousSalons === undefined) delete process.env.STAFF_PERMISSION_SALONS;
    else process.env.STAFF_PERMISSION_SALONS = previousSalons;
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (pool) { try { await pool.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await pool.end(); } }
  });

  test('comment authorship survives appends and removal is scoped by salon, client and user', async () => {
    const history = require('./services/journal/card-comments');
    const comments = require('./services/journal/record-comments');
    await pool.query(`CREATE TABLE patient_card_comments(id BIGSERIAL PRIMARY KEY, salon_id int, client_id int,
        source_key text, author text, body text, created_at timestamptz DEFAULT now(), UNIQUE(salon_id,client_id,source_key));
      CREATE TABLE journal_outbox(id BIGSERIAL PRIMARY KEY, salon_id int, user_id int, status text DEFAULT 'queued',
        yclients_record_id bigint, create_outbox_id bigint, overlay jsonb)`);
    const input = { body: 'A', requestId: require('crypto').randomUUID() };
    const { id } = await history.add(1, 1, 11, input);
    expect((await history.list(1, 1, 12)).entries[0].removeKey).toBeNull();
    expect((await history.list(1, 1, 11)).entries[0].removeKey).toBe(id);
    for (const args of [[1,1,12], [2,1,11], [1,2,11]]) {
      await expect(history.remove(...args, id)).rejects.toMatchObject({ status: 404 });
    }
    await history.remove(1, 1, 11, id);
    await expect(history.add(1, 1, 11, input)).rejects.toMatchObject({ status: 409 });
    expect((await history.list(1, 1, 11)).entries).toEqual([]);

    const save = (user, overlay) => pool.query('INSERT INTO journal_outbox(salon_id,user_id,overlay) VALUES(1,$1,$2)',
      [user, { localVisit: true, ...overlay }]);
    await save(11, { kind: 'create', comment: 'A' });
    const add = { commentUser: 12, addRecordComment: true };
    const next = await comments.change(1, -1, 'A', { appendComment: 'B' }, add);
    expect(next.comment).toBe('A\nB');
    await save(12, { kind: 'patch', patch: { comment: next.comment }, commentParts: next.parts });
    await pool.query('UPDATE journal_outbox SET create_outbox_id=1 WHERE salon_id=1 AND id=2');
    const record = { id: -1, comment: next.comment };
    expect(await comments.view(1, record, 11)).toEqual([{ text: 'A', removeKey: '1' }, { text: 'B' }]);
    expect(await comments.view(2, record, 11)).toEqual([{ text: next.comment }]);
    const remove = { commentUser: 11, deleteOwnRecordComment: true };
    await expect(comments.change(1, -1, next.comment, { removeComment: '2' }, remove)).rejects.toMatchObject({status:403});
    await expect(comments.change(1, -1, next.comment, { comment: 'C' }, add)).rejects.toMatchObject({status:403});
    expect((await comments.change(1, -1, next.comment, { removeComment: '1' }, remove)).comment).toBe('B');
  });

  test('catalog preserves category order and limits account choices to the current salon', async () => {
    const catalog = await ok('GET', staff + '/catalog');
    expect(catalog.categories.map(c => c.title)).toEqual([
      'Журнал записей','График работы','Окно записи','Финансы','Склад','Настройки','Клиентская база',
      'Раздел «Обзор»','Медицинские документы','Лояльность','Абонементы','Сертификаты','Лицензия','Чаевые','Онлайн-запись'
    ]);
    expect(catalog.categories.filter(c => c.actions.length).map(c => c.title)).toEqual(['Журнал записей','График работы','Окно записи','Финансы','Абонементы','Сертификаты']);
    expect(catalog.categories[0].actions.map(a => a.key)).toEqual(Object.keys(journalOff).filter(k => !k.endsWith('Schedule')));
    expect(catalog.categories[1].actions.map(a => a.key)).toEqual(['viewSchedule', 'editSchedule']);
    expect(catalog.journalStaff).toEqual([{id:91,name:'A',position:'First'}]);
    expect(catalog.templates.find(t => t.id === 'role-admin').policy.journal).toEqual(journalFull);
    expect(catalog.templates.find(t => t.id === 'role-admin_cashier').policy.journal).toEqual({...journalOff, viewSchedule:true, editSchedule:true});
    expect(catalog.categories.find(c => c.key === 'appointment').actions.map(a => a.key)).toEqual([
      'viewPrescription', 'editPrescription', 'editClientName', 'editClientPhone', 'viewPhone', 'editComposition', 'editPrice', 'editDiscount',
      'addRecordComment', 'deleteOwnRecordComment', 'addHistoryComment', 'deleteOwnHistoryComment'
    ]);
    expect(catalog.categories.find(c => c.key === 'abonements').actions.map(a => a.key)).toEqual(abonementActions);
    expect(catalog.accounts.map(a => Number(a.id))).toContain(-2);
    expect(catalog.accounts.map(a => Number(a.id))).not.toContain(-3);
    const target = staff + '/users/12';
    const current = await ok('GET', target);
    const rejected = await request('PUT', target, {
      version: current.version, policy: { actions: ['view'], accounts: [-3], historyDays: null }
    });
    expect([400,409,422]).toContain(rejected.status);
    expect((await ok('GET', target)).policy).toEqual(current.policy);
  });
  test('template snapshot, personal override, copy, subsequent template edit and legacy revocation', async () => {
    const tpl = await ok('POST', staff + '/templates', { name: 'Desk', policy: templatePolicy });
    const target = staff + '/users/12';
    const initial = await ok('GET', target);
    const source = { type: 'template', id: tpl.id, version: tpl.version };
    const draft = await ok('POST', target + '/preview', { version: initial.version, source });
    expect(draft.policy).toEqual({ ...templatePolicy, journal: journalOff });
    expect((await ok('GET', target)).policy.actions).toEqual(['viewPrescription', 'editPrescription']);
    const assigned = await ok('PUT', target, { version: initial.version, source, policy: employeePolicy });
    expect(assigned.baseline).toEqual({ ...templatePolicy, journal: journalOff });
    expect(assigned.policy).toEqual({ ...employeePolicy, journal: journalOff });

    const other = staff + '/users/13';
    const recipient = await ok('GET', other);
    const copied = await ok('PUT', other, { version: recipient.version, source: {
      type: 'user', id: 12, version: assigned.version
    } });
    expect(copied.policy).toEqual({ ...employeePolicy, journal: journalOff });
    await ok('PUT', staff + '/templates/' + tpl.id, { name: 'Desk', version: tpl.version,
      policy: { actions: [], accounts: [], historyDays: 1 } });
    expect((await ok('GET', target)).baseline).toEqual({ ...templatePolicy, journal: journalOff });

    await ok('PUT', '/api/finance/permissions/12', { actions: [], accounts: [], historyDays: 1 });
    const revoked = await request('GET', '/api/finance/access', undefined, 'specialist');
    expect(revoked.data.granted).toBe(false);
    expect((await request('PUT', target, { version: assigned.version, policy: employeePolicy })).status).toBe(409);
    expect((await ok('GET', other)).policy).toEqual({ ...employeePolicy, journal: journalOff });
  });
  test('template updates and deletion leave assignments intact and reject stale previews', async () => {
    const tpl = await ok('POST', staff + '/templates', { name: 'Temporary', policy: employeePolicy });
    const target = staff + '/users/13';
    const current = await ok('GET', target);
    const source = { type: 'template', id: tpl.id, version: tpl.version };
    const draft = await ok('POST', target + '/preview', { version: current.version, source });
    const assigned = await ok('PUT', target, { version: current.version, source });
    const edited = await ok('PUT', staff + '/templates/' + tpl.id, {
      version: tpl.version, name: tpl.name, policy: templatePolicy
    });
    expect((await request('PUT', target, { version: assigned.version, policy: draft.policy, source })).status).toBe(409);
    await ok('DELETE', staff + '/templates/' + tpl.id, { version: edited.version });
    const persisted = await ok('GET', target);
    expect(persisted.baseline).toEqual({ ...employeePolicy, journal: journalOff });
    expect(persisted.source.name).toBe(tpl.name);
    expect((await request('PUT', staff + '/templates/role-admin', {
      version: 1, name: 'Invalid', policy: templatePolicy
    })).status).toBe(403);
  });
  test('salon rollout limits management routes while the finance guard still runs', async () => {
    process.env.STAFF_PERMISSION_SALONS = '2';
    try {
      expect(await ok('GET', staff + '/status')).toEqual({ enabled: false });
      expect((await request('GET', staff + '/catalog')).status).toBe(404);
      expect((await request('GET', '/api/finance/access', undefined, 'specialist')).data.granted).toBe(false);
    } finally { process.env.STAFF_PERMISSION_SALONS = '1,2'; }
  });
  test('applying an administrator snapshot preserves cashbox visibility and freezes explicit grants', async () => {
    const target = staff + '/users/11';
    const current = await ok('GET', target);
    const before = await request('GET', '/api/finance/access', undefined, 'admin');
    expect(before.data.cashboxesWrite).toBe(false);
    expect(before.data.actions).toContain('accounts');
    const saved = await ok('PUT', target, {
      version: current.version, source: { type: 'template', id: 'role-admin', version: 7 }
    });
    const after = await request('GET', '/api/finance/access', undefined, 'admin');
    expect(after.data.cashboxesWrite).toBe(false);
    expect(after.data.actions).toContain('accounts');
    expect(saved.policy.actions).toContain('cashbox-view');
    expect(saved.policy.actions).not.toContain('accounts');
    const row = await pool.query('SELECT policy FROM finance_user_permissions WHERE salon_id=$1 AND user_id=$2', [1,11]);
    expect(row.rows[0]?.policy.actions).toEqual(expect.any(Array));
  });
  test('only an existing editor snapshot opts out of newly introduced appointment keys', async () => {
    const { getAppointmentAccess } = require('./services/appointment-access');
    const session = { salonId: 2, userId: 21, role: 'admin' };
    await pool.query(`INSERT INTO staff_permission_assignments(salon_id,user_id,version,baseline)
      VALUES(2,21,1,$1)`, [employeePolicy]);
    expect((await getAppointmentAccess(session)).viewPhone).toBe(true);
    await pool.query(`INSERT INTO staff_permission_audit(salon_id,actor_id,subject_type,subject_id,event,version,changed_keys)
      VALUES(2,20,'user',21,'save',1,'{}')`);
    expect(Object.values(await getAppointmentAccess(session))).toEqual(Array(12).fill(false));
    expect(await require('./services/journal-access').getJournalAccess(session)).toEqual(journalFull);
  });
  test('abonement defaults are granted only within the role and legacy finance saves keep them', async () => {
    const { getAbonementAccess } = require('./services/abonement-access');
    for (const [userId, role, actions] of [
      [10, 'owner', abonementActions], [14, 'admin', abonementActions],
      [15, 'admin_cashier', operationalAbonementActions], [16, 'specialist', []]
    ]) {
      expect(await getAbonementAccess({ salonId: 1, userId, role })).toEqual(abonementAccess(actions));
    }
    const catalog = await ok('GET', staff + '/catalog');
    expect(catalog.templates.find(t => t.id === 'role-admin_cashier').policy.actions.filter(k => abonementActions.includes(k)))
      .toEqual(operationalAbonementActions);
    await ok('PUT', '/api/finance/permissions/14', employeePolicy);
    const target = staff + '/users/14';
    expect((await ok('GET', target)).policy.actions).toEqual(expect.arrayContaining(abonementActions));
    expect(await getAbonementAccess({ salonId: 1, userId: 14, role: 'admin' })).toEqual(abonementAccess(abonementActions));
    expect((await request('PUT', staff + '/users/10', { version: 0, policy: employeePolicy })).status).toBe(404);
  });
  test('existing explicit snapshots leave new abonement actions off without clearing appointment grants', async () => {
    const { getAbonementAccess } = require('./services/abonement-access');
    const { getAppointmentAccess } = require('./services/appointment-access');
    const session = { salonId: 2, userId: 22, role: 'admin' };
    await pool.query(`INSERT INTO staff_permission_assignments(salon_id,user_id,version,baseline,appointment_actions)
      VALUES(2,22,1,$1,$2)`, [employeePolicy, ['viewPhone']]);
    await pool.query(`INSERT INTO staff_permission_audit(salon_id,actor_id,subject_type,subject_id,event,version,changed_keys)
      VALUES(2,20,'user',22,'save',1,'{}')`);
    expect((await getAppointmentAccess(session)).viewPhone).toBe(true);
    expect(await getAbonementAccess(session)).toEqual(abonementAccess([]));
    expect(await getAbonementAccess({ salonId: 1, userId: 14, role: 'admin' })).toEqual(abonementAccess(abonementActions));
  });
  test('abonement assignment enforces role ceilings for direct grants, custom templates and staff copies', async () => {
    const { getAbonementAccess } = require('./services/abonement-access');
    const all = { actions: abonementActions, accounts: null, historyDays: null };
    const sourcePath = staff + '/users/14';
    const source = await ok('PUT', sourcePath, { version: (await ok('GET', sourcePath)).version, policy: all });
    const template = await ok('POST', staff + '/templates', { name: 'Abonements', policy: all });

    const cashierPath = staff + '/users/15';
    const cashier = await ok('GET', cashierPath);
    expect(cashier.allowedAbonementActions).toEqual(operationalAbonementActions);
    expect((await request('PUT', cashierPath, { version: cashier.version, policy: all })).status).toBe(400);
    const fromTemplate = { type: 'template', id: template.id, version: template.version };
    const preview = await ok('POST', cashierPath + '/preview', { version: cashier.version, source: fromTemplate });
    expect(preview.policy.actions).toEqual(operationalAbonementActions);
    expect(preview.excluded).toEqual(managementAbonementActions);
    const saved = await ok('PUT', cashierPath, { version: cashier.version, source: fromTemplate });
    expect(saved.policy.actions).toEqual(operationalAbonementActions);
    const cashierSession = { salonId: 1, userId: 15, role: 'admin_cashier' };
    expect(await getAbonementAccess(cashierSession)).toEqual(abonementAccess(operationalAbonementActions));

    const specialistPath = staff + '/users/16';
    const specialist = await ok('GET', specialistPath);
    expect(specialist.allowedAbonementActions).toEqual([]);
    const copied = await ok('PUT', specialistPath, { version: specialist.version,
      source: { type: 'user', id: 14, version: source.version }
    });
    expect(copied.policy.actions).toEqual([]);
    expect(copied.excluded).toEqual(abonementActions);
    expect(await getAbonementAccess({ salonId: 1, userId: 16, role: 'specialist' })).toEqual(abonementAccess([]));
    expect((await ok('GET', sourcePath)).policy).toEqual({ ...all, journal: journalFull });

    await ok('PUT', cashierPath, { version: saved.version, policy: { ...all, actions: ['redeemAbonement'] } });
    await ok('PUT', '/api/finance/permissions/15', employeePolicy);
    expect(await getAbonementAccess(cashierSession)).toEqual(abonementAccess(['redeemAbonement']));
    expect((await ok('GET', cashierPath)).policy.actions).toEqual(['view', 'redeemAbonement']);

    await pool.query('UPDATE users SET role=$1 WHERE salon_id=$2 AND id=$3', ['admin_cashier', 1, 14]);
    expect(await getAbonementAccess({ salonId: 1, userId: 14, role: 'admin_cashier' }))
      .toEqual(abonementAccess(operationalAbonementActions));
    expect((await ok('GET', sourcePath)).policy.actions).toEqual(operationalAbonementActions);

    await pool.query('UPDATE users SET role=$1 WHERE salon_id=$2 AND id=$3', ['admin', 1, 14]);
    const adminSession = { salonId: 1, userId: 14, role: 'admin' };
    expect(await getAbonementAccess(adminSession)).toEqual(abonementAccess(abonementActions));

    await pool.query('UPDATE users SET role=$1 WHERE salon_id=$2 AND id=$3', ['admin_cashier', 1, 14]);
    const demoted = await ok('GET', sourcePath);
    await ok('PUT', sourcePath, { version: demoted.version, policy: demoted.policy });
    await pool.query('UPDATE users SET role=$1 WHERE salon_id=$2 AND id=$3', ['admin', 1, 14]);
    expect(await getAbonementAccess(adminSession)).toEqual(abonementAccess(operationalAbonementActions));
  });
  test('appointment overrides are salon scoped and survive independent finance edits', async () => {
    const { getAppointmentAccess } = require('./services/appointment-access');
    const session = { salonId: 1, userId: 11, role: 'admin' };
    const target = staff + '/users/11';
    const current = await ok('GET', target);
    const policy = { ...employeePolicy, actions: ['viewPhone', 'editDiscount'] };
    const inconsistent = { ...employeePolicy, actions: ['editPrescription'] };
    expect((await request('PUT', target, { version: current.version, policy: inconsistent })).status).toBe(400);
    expect((await request('POST', staff + '/templates', { name: 'Invalid prescription', policy: inconsistent })).status).toBe(400);
    const saved = await ok('PUT', target, { version: current.version, policy });
    expect(saved.policy.actions).toEqual(policy.actions);
    await ok('PUT', '/api/finance/permissions/11', employeePolicy);
    expect(await getAppointmentAccess(session)).toEqual({
      viewPhone: true, editDiscount: true, viewPrescription: false,
      addRecordComment: false, deleteOwnRecordComment: false, addHistoryComment: false, deleteOwnHistoryComment: false,
      editClientName:false, editClientPhone:false, editPrescription: false, editComposition: false, editPrice: false
    });
    expect((await ok('GET', target)).policy.actions).toEqual(['view', ...policy.actions]);
    expect((await getAppointmentAccess({ ...session, salonId: 2, userId: 21 })).viewPhone).toBe(false);
  });

  test('a specialist can receive the role-eligible appointment rights directly, by template, and by employee copy', async () => {
    const { getAppointmentAccess, labels, grantable } = require('./services/appointment-access');
    const session = { role: 'specialist', salonId: 1, userId: 12 };
    const target = staff + '/users/12';
    const none = { ...employeePolicy, actions: [] };
    const all = { ...employeePolicy, actions: grantable(session.role) };
    const template = await ok('POST', staff + '/templates', { name: 'Appointment', policy: all });
    const copied = await ok('PUT', staff + '/users/13', {
      version: (await ok('GET', staff + '/users/13')).version, policy: all
    });
    let { version } = await ok('GET', target);
    for (const grant of [
      { policy: all },
      { source: { type: 'template', id: template.id, version: template.version } },
      { source: { type: 'user', id: 13, version: copied.version } }
    ]) {
      const preview = await ok('POST', target + '/preview', { version, ...grant });
      expect(preview.policy).toEqual({ ...all, journal: journalOff });
      expect(preview.excluded).toEqual([]);
      const assigned = await ok('PUT', target, { version, ...grant });
      expect(await getAppointmentAccess(session)).toEqual(Object.fromEntries(Object.keys(labels).map(key => [key, all.actions.includes(key)])));
      const revoked = await ok('PUT', target, { version: assigned.version, policy: none });
      expect(Object.values(await getAppointmentAccess(session))).toEqual(Array(12).fill(false));
      version = revoked.version;
    }
  });
  test('journal snapshots validate staff and positions, preserve independent edits and audit changes', async () => {
    const { getJournalAccess } = require('./services/journal-access');
    const session = { role: 'specialist', salonId: 1, userId: 17 };
    const path = staff + '/users/17';
    const current = await ok('GET', path);
    expect(await getJournalAccess(session)).toEqual(journalOff);
    expect(await getJournalAccess({ role: 'owner', salonId: 1, userId: 10 })).toEqual(journalFull);
    const journal = { ...journalOff, positions: ['First'], staffIds: [91], historyDays: 7, showStats: true };
    const policy = { ...current.policy, journal };
    for (const invalid of [{staffIds:[94]}, {staffIds:[92]}, {positions:['Second']}, {historyDays:-1},
      {historyDays:1.5}, {showPhones:1}, {staffIds:['91']}, {extra:true}]) {
      const bad = { ...policy, journal: { ...journal, ...invalid } };
      expect((await request('PUT', path, {version: current.version, policy: bad})).status).toBe(400);
      expect((await request('POST', staff + '/templates', {name:'Bad', policy:bad})).status).toBe(400);
    }
    const template = await ok('POST', staff + '/templates', {name:'Journal', policy});
    const saved = await ok('PUT', path, {version:current.version, source:{
      type:'template', id:template.id, version:template.version
    }});
    expect(saved.baseline.journal).toEqual(journal);
    expect(await getJournalAccess(session)).toEqual(journal);
    expect(await getJournalAccess({...session, salonId:2})).toEqual(journalOff);
    const {rows} = await pool.query(`SELECT changed_keys FROM staff_permission_audit
      WHERE salon_id=$1 AND subject_type='user' AND subject_id=$2 AND version=$3`, [1,17,saved.version]);
    expect(rows[0].changed_keys).toContain('journal.showStats');
    await ok('PUT', '/api/finance/permissions/17', employeePolicy);
    await ok('PUT', path, {version:(await ok('GET', path)).version, policy:employeePolicy});
    expect(await getJournalAccess(session)).toEqual(journal);
    const recipient = staff + '/users/15';
    const copied = await ok('PUT', recipient, {version:(await ok('GET', recipient)).version,
      source:{type:'user',id:17,version:(await ok('GET', path)).version}});
    expect(copied.policy.journal).toEqual(journal);
    await ok('PUT', recipient, {version:copied.version, policy:{...copied.policy,journal:journalOff}});
    expect((await ok('GET', recipient)).policy.journal).toEqual(journalOff);
  });
  test('role changes invalidate a previously previewed copy', async () => {
    const target = staff + '/users/13';
    const current = await ok('GET', target);
    const draft = await ok('POST', target + '/preview', {
      version: current.version, source: { type: 'user', id: 12 }
    });
    await pool.query('UPDATE users SET role=$1 WHERE salon_id=$2 AND id=$3', ['admin',1,12]);
    const result = await request('PUT', target, {
      version: current.version, source: { type: 'user', id: 12, version: draft.source.version },
      policy: draft.policy
    });
    expect(result.status).toBe(409);
    expect((await ok('GET', target)).version).toBe(current.version);
  });
  test('local waitlist is scoped by day, salon and staff and survives concurrent retries', async () => {
    const wait = require('./services/journal/waitlist');
    const {resolve} = require('./services/journal/scope');
    const day = '2026-12-28';
    const all = await resolve(1, journalFull);
    const limited = await resolve(1, {...journalFull, staffIds:[91], historyDays:0}, Date.parse('2026-12-27T21:00:00Z'));
    const entry = {date:day, staffId:91, clientId:1};
    const [first, duplicate] = await Promise.all([wait.add(1,entry,limited), wait.add(1,entry,limited)]);
    expect(first).toEqual(duplicate);
    expect(await wait.list(1,day,limited)).toEqual({entries:[{id:first.id,staffId:91,name:'Local',phone:null}]});
    expect(await wait.list(2,day,all)).toEqual({entries:[]});
    expect(await wait.list(1,'2026-12-29',limited)).toEqual({entries:[]});
    await expect(wait.list(1,'2026-12-27',limited)).rejects.toMatchObject({status:403});
    await expect(wait.add(1,{...entry,date:'2026-12-27'},limited)).rejects.toMatchObject({status:403});
    await expect(wait.add(1,{...entry,staffId:94},limited)).rejects.toMatchObject({status:403});
    await expect(wait.add(1,{...entry,staffId:92},all)).rejects.toMatchObject({status:404});
    await expect(wait.add(1,{...entry,clientId:2},all)).rejects.toMatchObject({status:404});
    await expect(wait.add(1,{...entry,clientId:true},all)).rejects.toMatchObject({status:400});
    await expect(wait.close(2,first,all)).rejects.toMatchObject({status:404});
    const old = await wait.add(1,{...entry,date:'2026-12-27'},all);
    await expect(wait.close(1,{...old,date:day},limited)).rejects.toMatchObject({status:403});
    await pool.query(`UPDATE journal_reference_cache SET payload=payload || '[{"id":95}]'::jsonb
      WHERE salon_id=$1 AND kind='staff'`,[1]);
    const hidden = await wait.add(1,{...entry,staffId:95},all);
    expect((await wait.list(1,day,limited)).entries).toHaveLength(1);
    expect((await wait.list(1,day,all)).entries).toHaveLength(2);
    await expect(wait.close(1,{...hidden,staffId:91},limited)).rejects.toMatchObject({status:403});
    expect(await wait.close(1,first,limited)).toEqual(first);
    expect(await wait.close(1,first,limited)).toEqual(first);
    expect(await wait.list(1,day,limited)).toEqual({entries:[]});
    const reopened = await wait.add(1,entry,limited);
    expect(reopened.id).not.toBe(first.id);
    await wait.close(1,first,limited);
    expect((await wait.list(1,day,limited)).entries[0].id).toBe(reopened.id);
  });
  test('owner and tenant boundaries and conflicting concurrent saves', async () => {
    const target = staff + '/users/11';
    expect((await request('GET', target, undefined, 'admin')).status).toBe(403);
    expect((await request('GET', target, undefined, 'other')).status).toBe(404);
    const current = await ok('GET', target);
    expect((await request('PUT', target, { version: current.version,
      source: { type: 'user', id: 21, version: 0 } })).status).toBe(404);
    const writes = await Promise.all([employeePolicy,templatePolicy].map(policy =>
      request('PUT', target, { version: current.version, policy })));
    expect(writes.map(r => r.status).sort()).toEqual([200,409]);
  });

  test('certificate grants survive finance changes and enforce employee role limits', async () => {
    const { getCertificateAccess, selectedActions } = require('./services/certificate-access');
    expect(selectedActions('admin', {has_certificate_snapshot:true})).toEqual([]);
    expect(selectedActions('admin_cashier', null)).toEqual([]);
    const path = staff + '/users/15';
    const current = await ok('GET', path);
    const policy = {actions:['viewCertificates','redeemCertificate'],accounts:null,historyDays:null};
    const session = {salonId:1,userId:15,role:'admin_cashier'};
    expect(current.allowedCertificateActions).not.toContain('manageCertificateTypes');
    expect((await request('PUT',path,{version:current.version,policy:{...policy,actions:['manageCertificateTypes']}})).status).toBe(400);
    await ok('PUT',path,{version:current.version,policy});
    await ok('PUT','/api/finance/permissions/15',employeePolicy);
    expect(await getCertificateAccess(session)).toMatchObject({
      viewCertificates:true,redeemCertificate:true,redeemCertificateWithoutCode:false,revealCertificateCode:false
    });
    expect((await getCertificateAccess({...session,salonId:2})).viewCertificates).toBe(false);
    expect((await getCertificateAccess({...session,role:'specialist'})).viewCertificates).toBe(false);
  });
  test('cashier template, read-only override and revocation persist without unlocking journal records', async () => {
    await pool.query("INSERT INTO users(id,salon_id,role,name) VALUES (98,1,'admin_cashier','Shift editor')");
    const session = { role:'admin_cashier', salonId:1, userId:98 };
    const { getJournalAccess } = require('./services/journal-access');
    const path = staff + '/users/98';
    const current = await ok('GET', path);
    expect(current.policy.journal).toEqual({ ...journalOff, viewSchedule:true, editSchedule:true });
    const readOnly = { ...current.policy, journal:{ ...journalOff, viewSchedule:true } };
    const saved = await ok('PUT', path, {version:current.version, policy:readOnly});
    expect(await getJournalAccess(session)).toEqual(readOnly.journal);
    const denied = await ok('PUT', path, {version:saved.version, policy:{...readOnly,journal:journalOff}});
    expect(await getJournalAccess(session)).toEqual(journalOff);
    await ok('PUT', path, {version:denied.version, source:{type:'template',id:'role-admin_cashier',version:7}});
    expect(await getJournalAccess(session)).toEqual(current.policy.journal);
  });
});
