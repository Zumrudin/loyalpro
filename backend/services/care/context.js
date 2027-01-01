'use strict';
const { db } = require('../../db');
const identity = require('../agent/identity');
const sources = require('../journal/sources');
const { moscowParts } = require('../journal/model');
const { evaluateRule } = require('../notifications');

function moscowDate(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(date);
}

function visitAt(record) {
  const at = moscowParts(record?.datetime || record?.date);
  return at && new Date(Math.floor(at.ms / 60000) * 60000);
}

/** Sort the effective visits into completed after the anchor and future. */
function splitRecords(recs, anchorMs, nowMs) {
  const completedAfter = [];
  const future = [];
  for (const r of (recs || [])) {
    if (!r || r.deleted) continue;
    const d = visitAt(r);
    if (!d) continue;
    const t = d.getTime();
    const att = Number(r.attendance);
    if (att === 1 && t > anchorMs) completedAfter.push(r);
    // att===0 (ожидание отметки) и att===2 (подтверждено, но исход визита ещё
    // не проставлен салоном) в прошлом сознательно не попадают никуда: не
    // completedAfter (нет подтверждения, что визит состоялся) и не future
    // (дата уже прошла) — засчитать их как состоявшиеся значило бы ложно
    // завершать программу по визитам без отметки о результате.
    if (att !== -1 && t >= nowMs) future.push(r);
  }
  return { completedAfter, future };
}

/** Чистая: есть ли среди состоявшихся визит, попадающий под условия программы. */
function hasMatchingRepeatVisit(completedAfter, conditions, catMap) {
  return (completedAfter || []).some(r => {
    const serviceIds = (Array.isArray(r.services) ? r.services : [])
      .map(s => s && s.id).filter(v => v != null);
    const ctx = {
      staffId: r.staff_id || (r.staff && r.staff.id) || null,
      serviceIds,
      categoryIds: [...new Set(serviceIds.map(id => (catMap || new Map()).get(String(id))).filter(Boolean))],
    };
    try { return evaluateRule(conditions, ctx); } catch { return false; }
  });
}

// Callers retain their existing handling of journal read failures.
async function loadClientRecords(salonId, phone, anchorMs, nowMs) {
  const client = await identity.resolveLocalClient(salonId, phone);
  const records = client ? await identity.clientRecords(salonId, client) : [];
  return splitRecords(records, anchorMs, nowMs);
}

async function listJournalRecords(salonId, from, to) {
  const records = await sources.local({ id: salonId }).records(from, to);
  const scoped = records.filter(record => {
    const at = moscowParts(record?.datetime || record?.date);
    return !record?.deleted && at && from <= at.date && at.date <= to;
  });
  const staffIds = [...new Set(scoped.map(r => Number(r.staff_id ?? r.staff?.id)).filter(id => id > 0))];
  if (!staffIds.length) return scoped;
  const staff = await db.any(`SELECT yclients_staff_id, name FROM staff_members
    WHERE salon_id=$1 AND yclients_staff_id=ANY($2::bigint[])`, [salonId, staffIds]);
  const names = new Map(staff.map(row => [Number(row.yclients_staff_id), row.name]));
  return scoped.map(record => {
    const id = Number(record.staff_id ?? record.staff?.id);
    if (!names.has(id)) return record;
    return { ...record, staff: { id, name: names.get(id) } };
  });
}

// Keep stable identifiers for existing category rules and use local IDs for new categories.
async function loadCategoryMap(salonId, storage = db) {
  const [reference, catalog] = await Promise.all([
    storage.oneOrNone("SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind='services'", [salonId]),
    storage.any(`SELECT COALESCE(c.yclients_id,-c.id) AS service,
      COALESCE(k.yclients_id,-k.id) AS category
      FROM service_catalog c JOIN service_categories k ON k.salon_id=c.salon_id AND k.id=c.category_id
      WHERE c.salon_id=$1`, [salonId]),
  ]);
  const legacy = Array.isArray(reference?.payload) ? reference.payload : [];
  const map = new Map(legacy.filter(row => row?.id != null && row.category_id != null)
    .map(row => [String(row.id), String(row.category_id)]));
  for (const row of catalog) map.set(String(row.service), String(row.category));
  return map;
}

module.exports = { splitRecords, hasMatchingRepeatVisit, loadClientRecords, listJournalRecords, loadCategoryMap, moscowDate, visitAt };
