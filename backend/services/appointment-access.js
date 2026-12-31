'use strict';

const { db } = require('../db');

const labels = {
  viewPrescription: 'Просмотр листа назначения',
  editPrescription: 'Редактирование листа назначения',
  editClientName: 'Изменение ФИО клиента',
  editClientPhone: 'Изменение телефона клиента',
  viewPhone: 'Просмотр номера телефона клиента',
  editComposition: 'Изменение состава записи',
  editPrice: 'Изменение стоимости услуги',
  editDiscount: 'Изменение скидки',
  addRecordComment: 'Добавление комментариев к записи',
  deleteOwnRecordComment: 'Удаление своих комментариев к записи',
  addHistoryComment: 'Добавление комментариев в «Истории комментариев»',
  deleteOwnHistoryComment: 'Удаление своих комментариев в «Истории комментариев»',
};
const keys = Object.keys(labels);

function grantable(role) {
  return keys.filter(k => (k !== 'editClientName' || role !== 'specialist')
    && (k !== 'editClientPhone' || ['admin','owner'].includes(role)));
}
function roleActions(role) {
  if (['owner', 'admin', 'admin_cashier'].includes(role)) return grantable(role);
  if (role === 'specialist') return ['viewPrescription', 'editPrescription'];
  return [];
}

function selectedActions(role, assignment) {
  if (role === 'owner') return keys;
  if (!['admin', 'admin_cashier', 'specialist'].includes(role)) return [];
  const stored = assignment?.appointment_actions;
  if (stored != null) {
    if (!Array.isArray(stored)) return [];
    return grantable(role).filter(k => stored.includes(k) && (k !== 'editPrescription' || stored.includes('viewPrescription')));
  }
  return assignment?.has_snapshot ? [] : roleActions(role);
}

// Legacy finance-only edits and role changes also created assignment rows.
// Only an explicit save in the staff editor froze a pre-existing snapshot.
const projection = `a.appointment_actions,
  (a.appointment_actions IS NULL AND a.baseline IS NOT NULL AND EXISTS (
    SELECT 1 FROM staff_permission_audit e WHERE e.salon_id=a.salon_id
      AND e.subject_type='user' AND e.subject_id=a.user_id AND e.event='save'
  )) AS has_snapshot`;

async function getAppointmentAccess(user) {
  const assignment = user.role === 'owner' ? null : await db.oneOrNone(
    `SELECT ${projection} FROM staff_permission_assignments a WHERE a.salon_id=$1 AND a.user_id=$2`,
    [user.salonId, user.userId ?? user.id],
  );
  const selected = selectedActions(user.role, assignment);
  return Object.fromEntries(keys.map(key => [key, selected.includes(key)]));
}

module.exports = { labels, grantable, roleActions, selectedActions, projection, getAppointmentAccess };
