'use strict';

const { db } = require('../db');

const operationLabels = {
  viewAbonements: 'Просмотр вкладки «Абонементы»',
  sellAbonement: 'Продажа абонемента',
  redeemAbonement: 'Проведение оплаты абонементом',
  refundAbonement: 'Возврат абонемента',
  undoAbonement: 'Отмена оплаты абонементом',
  adjustAbonement: 'Ручное изменение остатка абонемента',
};
const labels = {
  ...operationLabels,
  manageAbonementTypes: 'Управление типами абонементов',
  manageAbonementGroups: 'Управление категориями (группами) абонементов',
};
const keys = Object.keys(labels);

function grantable(role) {
  if (role === 'owner' || role === 'admin') return keys;
  if (role === 'admin_cashier') return Object.keys(operationLabels);
  return [];
}

function selectedActions(role, assignment) {
  const allowed = grantable(role);
  if (role === 'owner' || !allowed.length) return allowed;
  const stored = assignment?.abonement_actions;
  if (stored == null) return assignment?.has_abonement_snapshot ? [] : allowed;
  return Array.isArray(stored) ? allowed.filter(key => stored.includes(key)) : [];
}

// Old explicit staff snapshots start with new permissions off. A finance-only
// edit or a role change can also create a row but does not freeze these rights.
const projection = `a.abonement_actions,
  (a.abonement_actions IS NULL AND a.baseline IS NOT NULL AND EXISTS (
    SELECT 1 FROM staff_permission_audit e WHERE e.salon_id=a.salon_id
      AND e.subject_type='user' AND e.subject_id=a.user_id AND e.event='save'
  )) AS has_abonement_snapshot`;

async function getAbonementAccess(user, query) {
  let assignment = null;
  if (user.role !== 'owner' && grantable(user.role).length) {
    const sql = `SELECT ${projection} FROM staff_permission_assignments a WHERE a.salon_id=$1 AND a.user_id=$2`;
    const params = [user.salonId, user.userId ?? user.id];
    // Use the caller's connection while holding stock transaction locks.
    assignment = query ? (await query(sql, params)).rows[0] : await db.oneOrNone(sql, params);
  }
  const selected = selectedActions(user.role, assignment);
  return Object.fromEntries(keys.map(key => [key, selected.includes(key)]));
}

module.exports = { labels, grantable, roleActions: grantable, selectedActions, projection, getAbonementAccess };
