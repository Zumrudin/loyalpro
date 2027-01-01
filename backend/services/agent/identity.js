'use strict';

const { db } = require('../../db');
const { normalizePhoneKey } = require('../agent-gate');
const { resolveGivenName } = require('../../utils/person-name');
const salonNames = require('../../utils/salon-names');

const bookingClient = require('../journal/booking-client');
const sources = require('../journal/sources');
const { applyOverlay } = require('../journal/overlay');
const { moscowParts } = require('../journal/model');
const { isRecordAlive } = require('./record-liveness');

function phoneKey(raw) {
  const value = String(raw ?? '').trim();
  if (!/^\+?[\d ()-]+$/.test(value)) return '';
  const digits = value.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) return '';
  return value.startsWith('+') ? digits : normalizePhoneKey(digits);
}

async function resolveLocalClient(salonId, rawPhone, { rejectAmbiguous = false } = {}) {
  const phone = phoneKey(rawPhone);
  if (!salonId || !phone) return null;
  const { clients } = await bookingClient.lookup(salonId, phone);
  const own = clients.filter(row => phoneKey(row.phone) === phone);
  if (rejectAmbiguous && own.length > 1) throw new Error('ambiguous_local_client');
  return own.length === 1 ? own[0] : null;
}

function ownsRecord(record, client) {
  if (!record || !client) return false;
  const localId = record.client?.localId ?? record._linkedClientId;
  if (localId != null) return Number(localId) === Number(client.id);
  const externalId = record._linkedExternalClientId ?? record.client?.id;
  if (Number(externalId) > 0) return Number(externalId) === Number(client.yclients_client_id);
  // Older queued visits may only have a phone in their local snapshot.
  return Boolean(phoneKey(client.phone)) && phoneKey(record.client?.phone) === phoneKey(client.phone);
}

async function clientRecords(salonId, client) {
  const packages = await sources.openOutbox(salonId);
  const assigned = packages
    .filter(row => row.yclients_record_id != null && row.overlay?.patch?.client
      && ownsRecord({ client: row.overlay.patch.client }, client))
    .map(row => Number(row.yclients_record_id));
  const rows = await db.any(
    `SELECT yclients_record_id, client_id, yclients_client_id, raw_payload, status FROM records
      WHERE salon_id=$1 AND (client_id=$2 OR yclients_client_id=$3 OR yclients_record_id=ANY($4::bigint[]))`,
    [salonId, client.id, client.yclients_client_id, assigned]);
  const bases = rows.map(row => ({
    ...row.raw_payload,
    id: Number(row.yclients_record_id),
    deleted: row.status === 'deleted' || row.raw_payload?.deleted === true,
    attendance: ['arrived', 'completed'].includes(row.status) ? 1
      : ['cancelled', 'no_show'].includes(row.status) ? -1 : row.raw_payload?.attendance,
  }));
  const baseById = new Map(bases.map((record, i) => [record.id, { record, row: rows[i] }]));
  const owned = applyOverlay(bases, packages).filter(record => {
    const base = baseById.get(Number(record.id));
    if (base && record.client === base.record.client) {
      return ownsRecord({ ...record, _linkedClientId: base.row.client_id,
        _linkedExternalClientId: base.row.yclients_client_id }, client);
    }
    return ownsRecord(record, client);
  });
  const staffIds = [...new Set(owned.map(record => Number(record.staff_id ?? record.staff?.id)).filter(id => id > 0))];
  if (!staffIds.length) return owned;
  const staff = await db.any(`SELECT yclients_staff_id, name FROM staff_members
    WHERE salon_id=$1 AND yclients_staff_id=ANY($2::bigint[])`, [salonId, staffIds]);
  const names = new Map(staff.map(row => [Number(row.yclients_staff_id), row.name]));
  return owned.map(record => {
    const id = Number(record.staff_id ?? record.staff?.id);
    return names.has(id) ? { ...record, staff: { id, name: names.get(id) } } : record;
  });
}

async function resolveClient(salonId, rawPhone) {
  const row = await resolveLocalClient(salonId, rawPhone);
  if (!row) return null;
  let givenName = null;
  try {
    const profile = await db.oneOrNone('SELECT yclients_data, local_profile FROM clients WHERE salon_id=$1 AND id=$2', [salonId, row.id]);
    givenName = resolveGivenName(nameSource({ ...row, ...profile }), { dictionary: await salonNames.load(salonId) });
  } catch (_) { /* A missing dictionary must not prevent booking. */ }
  let stats = { visits: null, lastVisitAt: null };
  try {
    const now = Date.now();
    const past = (await clientRecords(salonId, row)).filter(record => isRecordAlive(record)
      && Number(record.attendance) === 1).map(record => moscowParts(record.datetime || record.date)?.ms)
      .filter(at => Number.isFinite(at) && at < now);
    stats = { visits: past.length, lastVisitAt: past.length ? new Date(Math.max(...past)) : null };
  } catch (_) { /* Unknown history must not be reported as a first visit. */ }
  return { id: row.id, name: row.name, givenName, phone: row.phone, ...stats };
}

// Раздельные поля YClients точнее склеенного ФИО (в них видно, где имя, а где
// фамилия), но заполнены меньше чем у 11% карточек — иначе разбираем строку.
function nameSource(row) {
  if (row.local_profile?.name) return row.name;
  const yc = row.yclients_data && typeof row.yclients_data === 'object' ? row.yclients_data : {};
  if (yc.name || yc.surname || yc.patronymic || yc.display_name) {
    return {
      name: yc.name, surname: yc.surname, patronymic: yc.patronymic,
      display_name: yc.display_name || row.name,
    };
  }
  return row.name;
}

// Legacy bonus cards still use their stored integration ID.
async function resolveYclientsClientId(salonId, rawPhone) {
  const client = await resolveLocalClient(salonId, rawPhone);
  if (!client) return null;
  if (Number(client.yclients_client_id) > 0) return Number(client.yclients_client_id);
  const row = await db.oneOrNone(`SELECT yclients_client_id FROM records WHERE salon_id=$1 AND client_id=$2
      AND yclients_client_id IS NOT NULL ORDER BY visit_datetime DESC NULLS LAST LIMIT 1`, [salonId, client.id]);
  return Number(row?.yclients_client_id) || null;
}

module.exports = { resolveClient, resolveLocalClient, resolveYclientsClientId, clientRecords, ownsRecord, phoneKey };
