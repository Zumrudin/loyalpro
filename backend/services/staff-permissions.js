'use strict';

const { db, withTransaction } = require('../db');
const finance = require('./finance-access-policy');
const { lockTenant } = require('./finance-cashboxes');
const { listPermissionAccounts } = require('./finance-permission-accounts');

const journal = require('./journal-access');
const appointment = require('./appointment-access');
const abonement = require('./abonement-access');
const certificate = require('./certificate-access');
const financeLabels = {
  view: 'Просмотр операций',
  export: 'Выгрузка',
  manual: 'Создание операций',
  edit: 'Редактирование операций',
  'edit-sale': 'Редактирование продаж и оплаты',
  cancel: 'Отмена операций',
  transfer: 'Переводы',
  'cashbox-view': 'Просмотр касс',
  accounts: 'Управление кассами',
  directory: 'Справочники',
  reports: 'Отчёты',
  receipts: 'Чеки',
  refund: 'Возвраты',
  import: 'Импорт',
  kkm: 'Работа с ККМ',
};
const { viewSchedule, editSchedule, ...journalLabels } = journal.labels;
const categoryLabels = { journal: journalLabels, schedule: { viewSchedule, editSchedule }, finance: financeLabels, appointment: appointment.labels, abonements: abonement.labels, certificates: certificate.labels };
const labels = { ...financeLabels, ...appointment.labels, ...abonement.labels, ...certificate.labels };
const roles = { admin: 'Администратор', admin_cashier: 'Администратор-кассир', specialist: 'Специалист' };
const categories = [
  ['journal', 'Журнал записей'],
  ['schedule', 'График работы'],
  ['appointment', 'Окно записи'],
  ['finance', 'Финансы'],
  ['stock', 'Склад'],
  ['settings', 'Настройки'],
  ['clients', 'Клиентская база'],
  ['overview', 'Раздел «Обзор»'],
  ['medical-documents', 'Медицинские документы'],
  ['loyalty', 'Лояльность'],
  ['abonements', 'Абонементы'],
  ['certificates', 'Сертификаты'],
  ['license', 'Лицензия'],
  ['tips', 'Чаевые'],
  ['online-booking', 'Онлайн-запись'],
].map(([key, title]) => ({
  key,
  title,
  actions: Object.entries(categoryLabels[key] || {}).map(([key, title]) => ({ key, title })),
}));

class PermissionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new PermissionError(status, message);
};
const conflict = () => fail(409, 'Настройки изменились. Обновите страницу и повторите.');
const missing = () => fail(404, 'Запись не найдена.');
const badPolicy = () => fail(400, 'Проверьте параметры доступа.');

function id(value) {
  if (
    !['number', 'string'].includes(typeof value) ||
    !/^[1-9]\d{0,9}$/.test(String(value)) ||
    Number(value) > 2147483647
  )
    fail(400, 'Некорректный идентификатор.');
  return Number(value);
}
function checkVersion(supplied, actual) {
  if (!Number.isInteger(supplied) || supplied < 0) fail(400, 'Укажите версию.');
  if (supplied !== actual) conflict();
}
function checkKeys(object, keys) {
  if (
    !object ||
    typeof object !== 'object' ||
    Array.isArray(object) ||
    Object.keys(object).some((k) => !keys.includes(k))
  )
    badPolicy();
}
function canonical(actions, accounts, historyDays, journalPolicy = journal.defaults()) {
  return {
    journal: journalPolicy,
    actions: Object.keys(labels).filter((key) => actions.includes(key)),
    accounts: accounts === null ? null : [...accounts].sort((a, b) => a - b),
    historyDays,
  };
}
function normalizeDraft(value, fallback = journal.defaults()) {
  checkKeys(value, ['actions', 'accounts', 'historyDays', 'journal']);
  const access = Object.hasOwn(value, 'journal') ? journal.normalize(value.journal) : fallback;
  if (!access) badPolicy();
  if (
    !Array.isArray(value.actions) ||
    value.actions.some((k) => typeof k !== 'string' || !Object.hasOwn(labels, k)) ||
    (value.actions.includes('editPrescription') && !value.actions.includes('viewPrescription')) ||
    (value.accounts !== null &&
      (!Array.isArray(value.accounts) || value.accounts.some((a) => !Number.isSafeInteger(a)))) ||
    (value.historyDays !== null && !Number.isInteger(value.historyDays)) ||
    !Object.hasOwn(value, 'accounts') ||
    !Object.hasOwn(value, 'historyDays')
  )
    badPolicy();
  const normalized = finance.normalizePolicy({
    ...value,
    actions: value.actions.filter(k => finance.ALL_ACTIONS.includes(k)),
  });
  return canonical(value.actions, normalized.accounts, normalized.historyDays, access);
}
function effective(role, raw, assignment) {
  // Employee denial reports historyDays=0 in resolveAccess. Keep the editable
  // account/history restrictions even when the last action has been removed.
  const stored = finance.normalizePolicy(raw || {});
  const access = finance.resolveAccess({ role, userId: 1 }, raw ? [{ ...raw, userId: 1 }] : []);
  const actions = access.actions.filter((k) => k !== 'accounts');
  if (raw && access.actions.includes('accounts')) actions.push('accounts');
  if (raw?.cashboxView ?? access.actions.includes('accounts')) actions.push('cashbox-view');
  return canonical([
    ...actions, ...appointment.selectedActions(role, assignment), ...abonement.selectedActions(role, assignment),
    ...certificate.selectedActions(role, assignment),
  ], stored.accounts, stored.historyDays, journal.resolve(role, assignment?.journal_policy));
}
// Increment the built-in version whenever its effective action list changes.
const systemTemplates = Object.entries(roles).map(([role, name]) => ({
  id: 'role-' + role,
  name,
  version: 7,
  system: true,
  policy: effective(role, null),
}));
function template(row) {
  return { id: String(row.id), name: row.name, version: row.version, system: false,
    policy: { ...row.policy, journal: journal.normalize(row.policy.journal) || journal.defaults() } };
}
async function catalog(salonId) {
  const [users, rows, accounts, journalStaff] = await Promise.all([
    db.any(
      'SELECT id,name,role FROM users WHERE salon_id=$1 AND is_active AND role=ANY($2::text[]) ORDER BY name,id',
      [salonId, finance.GRANTABLE_ROLES],
    ),
    db.any(
      'SELECT id,name,version,policy FROM staff_permission_templates WHERE salon_id=$1 ORDER BY name,id',
      [salonId],
    ),
    listPermissionAccounts(db, salonId),
    journal.listJournalStaff(salonId),
  ]);
  return { categories, users, journalStaff, templates: [...systemTemplates, ...rows.map(template)], accounts };
}
async function readUser(client, salonId, userId) {
  const {
    rows: [row],
  } = await client.query(
    `SELECT u.id,u.name,u.role,p.policy,
      ${appointment.projection},${abonement.projection},${certificate.projection},a.journal_policy,a.baseline,a.source,COALESCE(a.version,0) AS version
    FROM users u LEFT JOIN finance_user_permissions p ON (p.salon_id,p.user_id)=(u.salon_id,u.id)
    LEFT JOIN staff_permission_assignments a ON (a.salon_id,a.user_id)=(u.salon_id,u.id)
    WHERE u.salon_id=$1 AND u.id=$2 AND u.role=ANY($3::text[]) AND u.is_active`,
    [salonId, id(userId), finance.GRANTABLE_ROLES],
  );
  if (!row) missing();
  const user = { id: row.id, name: row.name, role: row.role };
  return {
    user,
    allowedAppointmentActions: appointment.grantable(row.role),
    allowedAbonementActions: abonement.grantable(row.role),
    allowedCertificateActions: certificate.grantable(row.role),
    version: row.version,
    policy: effective(row.role, row.policy, row),
    baseline: row.baseline ? { ...row.baseline, journal: journal.resolve(row.role, row.baseline.journal) } : effective(row.role, null),
    source: row.source,
    raw: row.policy,
  };
}
// Branch opening is additionally restricted to the owner at the endpoint.
function hasLegacyOpening(state) {
  return state.raw?.actions?.includes('branch-opening') ?? state.user.role === 'admin';
}
function publicState(state) {
  const { raw, ...result } = state;
  return result;
}
async function lockWriter(client, salonId, actorId) {
  // Cashbox operations take this tenant lock before locking staff rows.
  await lockTenant(client.query.bind(client), salonId);
  const owner = await client.query(
    "SELECT id FROM users WHERE salon_id=$1 AND id=$2 AND role='owner' AND is_active FOR SHARE",
    [salonId, actorId],
  );
  if (!owner.rowCount) fail(403, 'Нет доступа');
}
async function lockUsers(client, salonId, userIds) {
  // Both writers lock the parent row, even before an assignment exists.
  // Sort the two participants so reciprocal copies acquire locks in one order.
  await client.query('SELECT id FROM users WHERE salon_id=$1 AND id=ANY($2::int[]) ORDER BY id FOR UPDATE', [
    salonId,
    userIds.map(id),
  ]);
}
async function readSource(client, salonId, ref) {
  checkKeys(ref, ['type', 'id', 'version']);
  let source;
  let excluded = [];
  if (ref.type === 'template') {
    source = systemTemplates.find((t) => t.id === ref.id);
    if (!source) {
      const {
        rows: [row],
      } = await client.query(
        `SELECT id,name,version,policy FROM staff_permission_templates
        WHERE salon_id=$1 AND id=$2 FOR SHARE`,
        [salonId, id(ref.id)],
      );
      if (!row) missing();
      source = template(row);
    }
  } else if (ref.type === 'user') {
    const state = await readUser(client, salonId, ref.id);
    if (state.raw?.actions?.includes('branch-opening')) excluded = ['branch-opening'];
    source = { ...state.user, version: state.version, policy: state.policy };
  } else badPolicy();
  if (ref.version !== undefined) checkVersion(ref.version, source.version);
  // A stored template can outlive an action that has since been retired.
  const allowed = source.policy.actions.filter((action) => Object.hasOwn(labels, action));
  excluded.push(...source.policy.actions.filter((action) => !Object.hasOwn(labels, action)));
  return {
    source: { type: ref.type, id: source.id, name: source.name, version: source.version },
    baseline: normalizeDraft({ ...source.policy, actions: allowed }),
    excluded,
  };
}
async function staleAccounts(client, salonId, policy) {
  if (!policy.accounts?.length) return [];
  const allowed = new Set((await listPermissionAccounts(client, salonId)).map((row) => Number(row.id)));
  return policy.accounts.filter((account) => !allowed.has(account));
}
async function checkJournalScope(client, salonId, { staffIds, positions }) {
  if (!staffIds?.length && !positions?.length) return;
  const staff = await journal.listJournalStaff(salonId, client);
  const ids = new Set(staff.map(s => s.id));
  const titles = new Set(staff.map(s => s.position));
  if (staffIds?.some(id => !ids.has(id)) || positions?.some(title => !titles.has(title)))
    fail(400, 'Выберите действующих сотрудников и должности салона.');
}
function changed(before, after) {
  return [
    ...Object.keys(journal.labels)
      .filter(k => JSON.stringify(before.journal?.[k]) !== JSON.stringify(after.journal[k]))
      .map(k => 'journal.' + k),
    ...Object.keys(labels).filter((k) => before.actions.includes(k) !== after.actions.includes(k)),
    ...['accounts', 'historyDays']
      .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      .map((k) => 'scope.' + k),
  ];
}
async function audit(client, salonId, actorId, type, subjectId, event, version, keys) {
  await client.query(
    `INSERT INTO staff_permission_audit(salon_id,actor_id,subject_type,subject_id,event,version,changed_keys)
    VALUES($1,$2,$3,$4,$5,$6,$7::text[])`,
    [salonId, actorId, type, subjectId, event, version, keys],
  );
}
async function persist(client, salonId, actorId, current, next, raw, event, saveJournal = false) {
  const userId = current.user.id;
  if (raw) {
    await client.query(
      `INSERT INTO finance_user_permissions(salon_id,user_id,policy) VALUES($1,$2,$3::jsonb)
      ON CONFLICT(salon_id,user_id) DO UPDATE SET policy=EXCLUDED.policy`,
      [salonId, userId, JSON.stringify(raw)],
    );
  }
  const version = current.version + 1;
  await client.query(
    `INSERT INTO staff_permission_assignments(salon_id,user_id,version,baseline,source,appointment_actions,abonement_actions,journal_policy,certificate_actions)
    VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6::text[],$7::text[],$8::jsonb,$9::text[]) ON CONFLICT(salon_id,user_id) DO UPDATE
    SET version=EXCLUDED.version,baseline=EXCLUDED.baseline,source=EXCLUDED.source,
        journal_policy=COALESCE(EXCLUDED.journal_policy,staff_permission_assignments.journal_policy),
        appointment_actions=COALESCE(EXCLUDED.appointment_actions,staff_permission_assignments.appointment_actions),
        certificate_actions=COALESCE(EXCLUDED.certificate_actions,staff_permission_assignments.certificate_actions),
        abonement_actions=COALESCE(EXCLUDED.abonement_actions,staff_permission_assignments.abonement_actions)`,
    [salonId, userId, version, JSON.stringify(next.baseline), next.source && JSON.stringify(next.source),
      event === 'save' ? next.policy.actions.filter(k => Object.hasOwn(appointment.labels, k)) : null,
      event === 'save' ? next.policy.actions.filter(k => Object.hasOwn(abonement.labels, k)) : null,
      saveJournal ? JSON.stringify(next.policy.journal) : null,
      event === 'save' ? next.policy.actions.filter(k => Object.hasOwn(certificate.labels, k)) : null],
  );
  const keys = changed(current.policy, next.policy);
  if (raw && hasLegacyOpening(current) !== raw.actions.includes('branch-opening'))
    keys.push('branch-opening');
  if (['type', 'id', 'version', 'name'].some((key) => current.source?.[key] !== next.source?.[key]))
    keys.push('source');
  await audit(client, salonId, actorId, 'user', userId, event, version, keys);
  return version;
}
async function assignment(salonId, actorId, userId, body, save) {
  checkKeys(body, ['source', 'policy', 'version']);
  if (body.source?.type === 'user' && id(body.source.id) === id(userId))
    fail(400, 'Выберите другого сотрудника.');
  return withTransaction(async (client) => {
    if (save) await lockWriter(client, salonId, actorId);
    const ids = body.source?.type === 'user' ? [userId, body.source.id] : [userId];
    await lockUsers(client, salonId, ids);
    const current = await readUser(client, salonId, userId);
    checkVersion(body.version, current.version);
    if (save && body.source && body.source.version === undefined) fail(400, 'Укажите версию источника.');
    const {
      source,
      baseline,
      excluded = [],
    } = body.source ? await readSource(client, salonId, body.source) : current;
    const policy =
      body.policy === undefined ? (body.source ? baseline : current.policy) : normalizeDraft(body.policy, current.policy.journal);
    const restricted = policy.actions.filter(k =>
      (Object.hasOwn(appointment.labels, k) && !current.allowedAppointmentActions.includes(k)) ||
      (Object.hasOwn(abonement.labels, k) && !current.allowedAbonementActions.includes(k)) ||
      (Object.hasOwn(certificate.labels, k) && !current.allowedCertificateActions.includes(k)));
    if (restricted.length) {
      if (body.policy && save) badPolicy();
      excluded.push(...restricted);
      policy.actions = policy.actions.filter(k => !restricted.includes(k));
    }
    const stale = await staleAccounts(client, salonId, policy);
    const next = { ...publicState(current), source, baseline, policy, excluded, staleAccounts: stale };
    if (!save) return next;
    if (stale.length) fail(400, 'Выберите действующие кассы салона.');
    // A legacy editor submitting its own draft does not know about the journal.
    const saveJournal = body.policy === undefined ? !!body.source : Object.hasOwn(body.policy, 'journal');
    if (saveJournal) await checkJournalScope(client, salonId, policy.journal);
    // Freeze all selected keys, including a role default that currently matches.
    const raw = {
      actions: policy.actions.filter(k => finance.ALL_ACTIONS.includes(k)),
      accounts: policy.accounts,
      historyDays: policy.historyDays,
      cashboxView: policy.actions.includes('cashbox-view'),
    };
    if (policy.actions.some(k => Object.hasOwn(financeLabels, k)) && hasLegacyOpening(current)) raw.actions.push('branch-opening');
    next.version = await persist(client, salonId, actorId, current, next, raw, 'save', saveJournal);
    return next;
  });
}
async function saveLegacyFinance({ salonId, actorId, userId, policy, expectedVersion }) {
  return withTransaction(async (client) => {
    await lockWriter(client, salonId, actorId);
    await lockUsers(client, salonId, [userId]);
    const current = await readUser(client, salonId, userId);
    if (expectedVersion !== undefined) checkVersion(expectedVersion, current.version);
    if (!Array.isArray(policy?.actions)) badPolicy();
    const { actions, accounts, historyDays } = finance.normalizePolicy(policy);
    const hadAccounts = current.policy.actions.includes('accounts');
    const hasAccounts = actions.includes('accounts');
    if (policy.cashboxView !== undefined && typeof policy.cashboxView !== 'boolean') badPolicy();
    const cashboxView =
      policy.cashboxView ??
      (hasAccounts === hadAccounts ? current.policy.actions.includes('cashbox-view') : hasAccounts);
    const raw = { actions, accounts, historyDays, cashboxView };
    const next = { ...current, policy: effective(current.user.role, raw, {
      journal_policy: current.policy.journal,
      appointment_actions: current.policy.actions,
      abonement_actions: current.policy.actions,
      certificate_actions: current.policy.actions,
    }) };
    if ((await staleAccounts(client, salonId, next.policy)).length)
      fail(400, 'Выберите действующие кассы салона.');
    const modified =
      changed(current.policy, next.policy).length > 0 ||
      hasLegacyOpening(current) !== actions.includes('branch-opening');
    return persist(client, salonId, actorId, current, next, modified ? raw : null, 'finance');
  });
}
async function writeTemplate(salonId, actorId, templateId, body, remove = false) {
  checkKeys(body, remove ? ['version'] : templateId ? ['name', 'policy', 'version'] : ['name', 'policy']);
  if (templateId && systemTemplates.some((t) => t.id === templateId)) fail(403, 'Системный набор защищён.');
  const templateKey = templateId ? id(templateId) : null;
  let policy, name;
  if (!remove) {
    name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.includes('\0') || name.length > 100)
      fail(400, 'Введите название длиной до 100 символов.');
    policy = normalizeDraft(body.policy);
  }
  return withTransaction(async (client) => {
    await lockWriter(client, salonId, actorId);
    let previous;
    if (templateKey) {
      const {
        rows: [row],
      } = await client.query(
        'SELECT * FROM staff_permission_templates WHERE salon_id=$1 AND id=$2 FOR UPDATE',
        [salonId, templateKey],
      );
      if (!row) missing();
      previous = row;
      checkVersion(body.version, row.version);
    }
    if (remove) {
      await client.query('DELETE FROM staff_permission_templates WHERE salon_id=$1 AND id=$2', [
        salonId,
        templateKey,
      ]);
      await audit(client, salonId, actorId, 'template', templateKey, 'delete', previous.version + 1, []);
      return { deleted: true };
    }
    if ((await staleAccounts(client, salonId, policy)).length)
      fail(400, 'Выберите действующие кассы салона.');
    if (previous?.policy.journal && !Object.hasOwn(body.policy, 'journal'))
      policy.journal = previous.policy.journal;
    await checkJournalScope(client, salonId, policy.journal);
    const result = templateKey
      ? await client.query(
          `UPDATE staff_permission_templates SET name=$3,policy=$4::jsonb,version=version+1
          WHERE salon_id=$1 AND id=$2 RETURNING *`,
          [salonId, templateKey, name, JSON.stringify(policy)],
        )
      : await client.query(
          `INSERT INTO staff_permission_templates(salon_id,name,policy) VALUES($1,$2,$3::jsonb) RETURNING *`,
          [salonId, name, JSON.stringify(policy)],
        );
    const row = result.rows[0];
    const keys = changed(previous?.policy || canonical([], null, null), policy);
    if (name !== previous?.name) keys.push('name');
    await audit(
      client,
      salonId,
      actorId,
      'template',
      row.id,
      templateKey ? 'update' : 'create',
      row.version,
      keys,
    );
    return template(row);
  });
}
module.exports = {
  PermissionError,
  catalog,
  getAssignment: async (salonId, userId) => publicState(await readUser(db, salonId, userId)),
  assignment,
  saveLegacyFinance,
  writeTemplate,
};
