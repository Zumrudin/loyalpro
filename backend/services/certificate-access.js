'use strict';

const { db } = require('../db');

const operations = {
  viewCertificates: 'Просмотр реестра сертификатов',
  sellCertificate: 'Продажа сертификата',
  revealCertificateCode: 'Просмотр полного кода и печать',
  redeemCertificate: 'Погашение сертификата по коду',
  redeemCertificateWithoutCode: 'Погашение без ввода кода из реестра',
  undoCertificate: 'Отмена погашения сертификата',
  refundCertificate: 'Возврат средств за сертификат',
};
const labels = {
  ...operations,
  manageCertificateTypes: 'Создание и архивирование типов сертификатов',
  adjustCertificateBalance: 'Редактирование баланса сертификатов',
  editCertificateExpiry: 'Редактирование срока действия сертификатов',
};
const keys = Object.keys(labels);
const adminDefaults = ['viewCertificates','sellCertificate','revealCertificateCode','redeemCertificate','manageCertificateTypes'];

function grantable(role) {
  if (role === 'owner' || role === 'admin') return keys;
  return role === 'admin_cashier' ? Object.keys(operations) : [];
}

function selectedActions(role, assignment) {
  if (role === 'owner') return keys;
  const stored = assignment?.certificate_actions;
  if (stored == null) return role === 'admin' && !assignment?.has_certificate_snapshot ? adminDefaults : [];
  return Array.isArray(stored) ? grantable(role).filter(key => stored.includes(key)) : [];
}

// A finance-only save must not grant or revoke permissions for certificates.
const projection = `a.certificate_actions,
  (a.certificate_actions IS NULL AND a.baseline IS NOT NULL AND EXISTS (
    SELECT 1 FROM staff_permission_audit e WHERE e.salon_id=a.salon_id
      AND e.subject_type='user' AND e.subject_id=a.user_id AND e.event='save'
  )) AS has_certificate_snapshot`;

async function getCertificateAccess(user, client) {
  let assignment;
  if (user.role !== 'owner' && grantable(user.role).length) {
    const sql = `SELECT ${projection} FROM staff_permission_assignments a WHERE a.salon_id=$1 AND a.user_id=$2`;
    const params = [user.salonId, user.userId ?? user.id];
    assignment = client ? (await client.query(sql, params)).rows[0] : await db.oneOrNone(sql, params);
  }
  const enabled = selectedActions(user.role, assignment);
  return Object.fromEntries(keys.map(key => [key, enabled.includes(key)]));
}

module.exports = { labels, projection, grantable, selectedActions, getCertificateAccess };
