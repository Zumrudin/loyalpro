'use strict';

const { db } = require('../db');
const { isAdministrator } = require('./journal/model');

const labels = {
  positions: 'Просматривать расписание и записи должностей',
  staffIds: 'Просматривать расписание и записи сотрудников',
  historyDays: 'Ограничить доступ к истории расписания и записей',
  viewSchedule: 'Просматривать график работы сотрудников',
  editSchedule: 'Изменять график работы сотрудников',
  showPhones: 'Показывать номера телефонов',
  moveRecord: 'Перенос записи',
  showStats: 'Показывать статистику',
  showWaitlist: 'Показывать лист ожидания',
};
const flags = ['showPhones', 'moveRecord', 'showStats', 'showWaitlist'];

function defaults(role) {
  const full = role === 'owner' || role === 'admin';
  const schedule = full || role === 'admin_cashier';
  return {
    viewSchedule: schedule, editSchedule: schedule,
    positions: full ? null : [], staffIds: full ? null : [], historyDays: full ? null : 0,
    ...Object.fromEntries(flags.map(key => [key, full])),
  };
}

function normalize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(labels, key)) ||
      typeof value.editSchedule !== 'boolean' || flags.some(key => typeof value[key] !== 'boolean')) return null;
  const { positions, staffIds, historyDays } = value;
  if (positions !== null && (!Array.isArray(positions) || positions.some(p =>
    typeof p !== 'string' || p !== p.trim() || p.length > 1024 || p.includes('\0')))) return null;
  if (staffIds !== null && (!Array.isArray(staffIds) ||
      staffIds.some(id => !Number.isSafeInteger(id) || id < 1))) return null;
  if (historyDays !== null && (!Number.isInteger(historyDays) || historyDays < 0 || historyDays > 3650)) return null;
  // Before the separate category, every user with a journal scope could read the grid.
  const legacy = !Object.hasOwn(value, 'viewSchedule');
  const viewSchedule = legacy ? positions?.length !== 0 && staffIds?.length !== 0 : value.viewSchedule;
  if (typeof viewSchedule !== 'boolean' || (!legacy && value.editSchedule && !viewSchedule)) return null;
  return {
    viewSchedule, editSchedule: viewSchedule && value.editSchedule,
    positions: positions && [...new Set(positions)].sort(),
    staffIds: staffIds && [...new Set(staffIds)].sort((a, b) => a - b),
    historyDays,
    ...Object.fromEntries(flags.map(key => [key, value[key]])),
  };
}

function resolve(role, stored) {
  if (role === 'owner' || stored == null) return defaults(role);
  if (!['admin', 'admin_cashier', 'specialist'].includes(role)) return defaults();
  return normalize(stored) || defaults();
}

async function getJournalAccess(user) {
  if (user.role === 'owner') return defaults(user.role);
  const row = await db.oneOrNone(
    'SELECT journal_policy FROM staff_permission_assignments WHERE salon_id=$1 AND user_id=$2',
    [user.salonId, user.userId ?? user.id],
  );
  return resolve(user.role, row?.journal_policy);
}

async function listJournalStaff(salonId, client = db) {
  const { rows } = await client.query(
    "SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind='staff'", [salonId],
  );
  const staff = rows[0]?.payload;
  if (!Array.isArray(staff)) return [];
  return staff.filter(s => s && !s.fired && !isAdministrator(s) && Number.isSafeInteger(Number(s.id)) && Number(s.id) > 0)
    .map(s => ({
      id: Number(s.id),
      name: String(s.name || 'Сотрудник'),
      position: String((typeof s.position === 'object' ? s.position?.title : s.position) || s.specialization || '').trim(),
    }));
}

module.exports = { labels, defaults, normalize, resolve, getJournalAccess, listJournalStaff };
