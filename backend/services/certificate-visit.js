'use strict';

const { timingSafeEqual } = require('node:crypto');
const { db } = require('../db');
const { todayMsk } = require('../utils/period');
const { getCertificateAccess } = require('./certificate-access');
const store = require('./certificates');
const m = require('./journal/model');

const TOKEN = /^([1-9]\d{0,9})\.([co])\.([1-9]\d{9})\.([a-f0-9]{64})$/;
const LIMIT = 10_000_000;
const CERTIFICATE_COLUMNS = `id, owner_client_id, balance, type_snapshot, refunded, sold_at,
  to_char(expires_on, 'YYYY-MM-DD') AS expires_on`;

function changed() {
  m.fail('Сертификат или оплата визита изменились. Обновите форму оплаты.', 409, 'certificate_changed');
}

function parse(item) {
  if (typeof item?.selectionToken !== 'string' || !TOKEN.test(item.selectionToken) || !Number.isInteger(item.amount) || item.amount <= 0 ||
      item.amount > LIMIT || (item.confirmForfeit !== undefined && typeof item.confirmForfeit !== 'boolean')) {
    m.fail('Выберите сертификат заново и укажите сумму в целых рублях.');
  }
  return { selectionToken: item.selectionToken, amount: item.amount, confirmForfeit: item.confirmForfeit === true };
}

function parseUndo(item) {
  const eventId = typeof item?.eventId === 'string' || Number.isSafeInteger(item?.eventId) ? String(item.eventId) : '';
  const reason = typeof item?.reason === 'string' ? item.reason.trim() : '';
  if (!/^[1-9]\d{0,18}$/.test(eventId) || BigInt(eventId) > 9_223_372_036_854_775_807n ||
      !reason || Array.from(reason).length > 300 || reason.includes('\0')) m.fail('Укажите списание и причину отмены.');
  return { eventId, reason };
}

function accessOf(rights, recordId) {
  const enabled = recordId > 0 && rights?.viewCertificates === true;
  return { lookup: enabled && rights.redeemCertificate === true,
    lookupByOwner: enabled && rights.redeemCertificate === true && rights.redeemCertificateWithoutCode === true,
    undo: enabled && rights.undoCertificate === true };
}

async function active(salonId, recordId, query = db.any) {
  if (!(recordId > 0)) return [];
  return query(`SELECT u.event_id::text AS "eventId", u.certificate_id AS id, e.amount,
      gc.type_snapshot->>'title' AS title,
      COALESCE(gc.type_snapshot->'serviceIds' <> '[]'::jsonb, false) AS restricted
    FROM gift_certificate_visit_uses u
    JOIN gift_certificate_events e ON e.salon_id=u.salon_id AND e.certificate_id=u.certificate_id AND e.id=u.event_id
    JOIN gift_certificates gc ON gc.salon_id=u.salon_id AND gc.id=u.certificate_id
    WHERE u.salon_id=$1 AND u.record_id=$2 AND u.undo_event_id IS NULL
    ORDER BY u.event_id`, [salonId, recordId]);
}

async function ownerId(salonId, record, query) {
  const local = Number(record.client?.localId) || null;
  const external = Number(record.client?.id) || null;
  if (!local && !external) return null;
  const owners = await query(`SELECT id FROM clients WHERE salon_id=$1
    AND ($2::int IS NULL OR id=$2) AND ($3::bigint IS NULL OR yclients_client_id=$3) LIMIT 2`,
  [salonId, local, external]);
  return owners.length === 1 ? owners[0].id : null;
}

function restricted(row) {
  const ids = row.type_snapshot?.serviceIds;
  return ids !== undefined && (!Array.isArray(ids) || ids.length > 0);
}

async function serviceMapping(salonId, certificates, query, lock = false) {
  const ids = [...new Set(certificates.flatMap(row => {
    const allowed = row.type_snapshot?.serviceIds;
    return Array.isArray(allowed) ? allowed.filter(id => Number.isInteger(id) && id > 0 && id <= 2_147_483_647) : [];
  }))];
  if (!ids.length) return new Map();
  const rows = await query(`SELECT c.id, COALESCE(c.yclients_id, -c.id) AS record_service_id
    FROM service_catalog c JOIN salons s ON s.id=c.salon_id
    WHERE c.salon_id=$1 AND c.id=ANY($2::int[]) AND c.active
      AND (c.yclients_id IS NULL OR c.yclients_company_id::text=s.yclients_company_id::text)
    ${lock ? 'FOR SHARE OF c' : ''}`, [salonId, ids]);
  return new Map(rows.map(row => [Number(row.id), Number(row.record_service_id)]));
}

function serviceAllowed(row, record, mapping) {
  if (!restricted(row)) return true;
  const ids = row.type_snapshot.serviceIds;
  if (!Array.isArray(ids)) return false;
  const services = record.services || [];
  if (services.some(line => line.abonementTitle)) return false;
  const allowed = new Set(ids.map(id => mapping.get(id)).filter(id => id !== undefined));
  const paid = services.filter(line => Math.round(Number(line.cost) * 100) > 0);
  return paid.length > 0 && paid.every(line => allowed.has(Number(line.id)));
}

function availability(row, ctx, owner, due, now, mapping) {
  const visit = m.moscowParts(ctx.record.datetime);
  const date = visit?.date;
  if (ctx.recordId <= 0 || !date || ctx.record.deleted || Number(ctx.record.attendance) === -1 ||
      !row || row.refunded || visit.ms < new Date(row.sold_at).getTime() ||
      (row.expires_on && row.expires_on < (date > now ? date : now)) ||
      (row.owner_client_id != null && row.owner_client_id !== owner) || !serviceAllowed(row, ctx.record, mapping)) return 0;
  return Math.max(0, Math.min(row.balance, Math.floor(due)));
}

function signature(row, info, source, expires) {
  const { salonId, actor, ctx, due, owner } = info;
  return m.fingerprint(['journal-certificate:v1', salonId, actor, ctx.recordId, m.revision(ctx.record), due,
    owner, source, expires, row.id, row.balance, row.owner_client_id, row.sold_at, row.expires_on,
    row.type_snapshot, row.refunded]);
}

async function lookup(salonId, actor, rights, ctx, due, input = {}) {
  const access = accessOf(rights, ctx.recordId);
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'id' && key !== 'code') ||
      (input.code !== undefined && input.id !== undefined)) m.fail('Выберите поиск по коду или владельцу.');
  const byCode = input.code !== undefined;
  if (!(byCode ? access.lookup : access.lookupByOwner)) m.fail('Нет права искать сертификат.', 403);
  const owner = await ownerId(salonId, ctx.record, db.any);
  const info = { salonId, actor, ctx, due, owner };
  const now = todayMsk();
  const expires = Math.floor(Date.now() / 1000) + 600;
  let rows;
  if (byCode) {
    if (typeof input.code !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(input.code.trim())) m.fail('Введите полный код сертификата.');
    rows = await db.any(`SELECT ${CERTIFICATE_COLUMNS} FROM gift_certificates
      WHERE salon_id=$1 AND code=$2 AND owner_client_id IS NULL`, [salonId, input.code.trim().toUpperCase()]);
  } else if (owner !== null) {
    const id = input.id === undefined ? null : m.positiveId(input.id);
    if (id > 2_147_483_647) m.fail('Некорректный идентификатор.');
    rows = await db.any(`SELECT ${CERTIFICATE_COLUMNS} FROM gift_certificates
      WHERE salon_id=$1 AND owner_client_id=$2 AND ($3::int IS NULL OR id=$3)
        AND refunded=false AND balance>0 AND (expires_on IS NULL OR expires_on >= $4)
      ORDER BY id DESC LIMIT 50`, [salonId, owner, id, now]);
  } else rows = [];
  const source = byCode ? 'c' : 'o';
  const mapping = await serviceMapping(salonId, rows, db.any);
  return { certificates: rows.flatMap(row => {
    const available = availability(row, ctx, owner, due, now, mapping);
    if (!available) return [];
    return [{ id: row.id, title: row.type_snapshot.title, available, balance: row.balance,
      requiresForfeitConfirmation: row.type_snapshot.singleUse === true, restricted: restricted(row),
      selectionToken: [row.id, source, expires, signature(row, info, source, expires)].join('.') }];
  }) };
}

async function preview(salonId, actor, rights, ctx, due, selections = [], removals = [], availableDue = due) {
  const access = accessOf(rights, ctx.recordId);
  if (removals.length && !access.undo) m.fail('Нет права отменять оплату сертификатом.', 403);
  const owner = selections.length ? await ownerId(salonId, ctx.record, db.any) : null;
  const info = { salonId, actor, ctx, due, owner };
  const now = todayMsk();
  const applied = [];
  const undone = [];
  const ids = new Set();
  for (const item of selections) {
    const [, rawId, source, rawExpires, mac] = TOKEN.exec(item.selectionToken);
    if (!(source === 'c' ? access.lookup : access.lookupByOwner)) m.fail('Нет права применять сертификат.', 403);
    const id = Number(rawId), expires = Number(rawExpires);
    if (id > 2_147_483_647 || expires <= Math.floor(Date.now() / 1000) || ids.has(id)) changed();
    const row = await db.oneOrNone(`SELECT ${CERTIFICATE_COLUMNS} FROM gift_certificates WHERE salon_id=$1 AND id=$2`, [salonId, id]);
    const mapping = await serviceMapping(salonId, row ? [row] : [], db.any);
    const allowed = availability(row, ctx, owner, availableDue, now, mapping);
    if (!allowed || (source === 'c') !== (row.owner_client_id == null) ||
        !timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signature(row, info, source, expires), 'hex')) ||
        item.amount > allowed) changed();
    if (row.type_snapshot.singleUse && item.amount < row.balance && !item.confirmForfeit) {
      m.fail('Подтвердите сгорание остатка сертификата.', 409, 'certificate_forfeit');
    }
    ids.add(id);
    availableDue = (Math.round(availableDue * 100) - item.amount * 100) / 100;
    applied.push({ id, title: row.type_snapshot.title, amount: item.amount,
      confirmForfeit: item.confirmForfeit, restricted: restricted(row), source, expires, mac });
  }
  for (const removal of removals) {
    const current = ctx.certificateUses.find(row => row.eventId === removal.eventId);
    if (!current) changed();
    undone.push({ ...current, reason: removal.reason });
  }
  return { info, applied, undone };
}

async function runStore(kind, client, salonId, actor, input) {
  try {
    await store[kind](client, salonId, actor, { ...input, visit: true });
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.status)) m.fail(error.message, error.status, 'certificate_changed');
    throw error;
  }
  const { rows: [event] } = await client.query(`SELECT id::text FROM gift_certificate_events
    WHERE salon_id=$1 AND certificate_id=$2 AND request_id=$3 AND kind=$4
      AND source_event_id IS NOT DISTINCT FROM $5::bigint`, [salonId, input.id, input.requestId, kind, input.eventId ?? null]);
  if (!event) changed();
  return event.id;
}

async function commit(client, salonId, actor, recordId, outboxId, plan, steps, user) {
  const rights = accessOf(await getCertificateAccess(user, client), recordId);
  const query = async (sql, args) => (await client.query(sql, args)).rows;
  const owner = plan.applied.length ? await ownerId(salonId, plan.info.ctx.record, query) : null;
  if (owner !== plan.info.owner) changed();
  const ids = [...new Set([...plan.applied, ...plan.undone].map(item => item.id))].sort((a,b) => a-b);
  const rows = await query(`SELECT ${CERTIFICATE_COLUMNS} FROM gift_certificates
    WHERE salon_id=$1 AND id=ANY($2::int[]) ORDER BY id FOR UPDATE`, [salonId, ids]);
  const mapping = plan.applied.length ? await serviceMapping(salonId, rows, query, true) : null;
  for (const [index, item] of plan.undone.entries()) {
    if (!rights.undo) m.fail('Нет права отменять оплату сертификатом.', 403);
    const requestId = steps.filter(s => s.kind === 'undo_certificate')[index].opId;
    const eventId = await runStore('undo', client, salonId, actor, { ...item, requestId });
    const updated = await client.query(`UPDATE gift_certificate_visit_uses SET undo_event_id=$4
      WHERE salon_id=$1 AND record_id=$2 AND event_id=$3 AND undo_event_id IS NULL AND certificate_id=$5`,
    [salonId, recordId, item.eventId, eventId, item.id]);
    if (updated.rowCount !== 1) changed();
  }
  for (const [index, item] of plan.applied.entries()) {
    if (!(item.source === 'c' ? rights.lookup : rights.lookupByOwner)) m.fail('Нет права применять сертификат.', 403);
    const row = rows.find(row => row.id === item.id);
    if (item.expires <= Math.floor(Date.now() / 1000) || availability(row, plan.info.ctx, owner, plan.info.due, todayMsk(), mapping) < item.amount ||
        signature(row, plan.info, item.source, item.expires) !== item.mac) changed();
    const requestId = steps.filter(s => s.kind === 'certificate')[index].opId;
    const eventId = await runStore('redeem', client, salonId, actor,
      { id: item.id, amount: item.amount, requestId, allowWithoutCode: true, confirmForfeit: item.confirmForfeit });
    await client.query(`INSERT INTO gift_certificate_visit_uses (salon_id, record_id, certificate_id, event_id, outbox_id)
      VALUES ($1,$2,$3,$4,$5)`, [salonId, recordId, item.id, eventId, outboxId]);
  }
}

module.exports = { parse, parseUndo, accessOf, active, lookup, preview, commit, TOKEN };
