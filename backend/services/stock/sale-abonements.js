'use strict';

const { db } = require('../../db');
const { todayMsk } = require('../../utils/period');
const abonements = require('../abonements/store');
const rules = require('../abonements/rules');
const { kop, fail } = require('./model');

const MAX_QUANTITY = 100;
const MAX_SALE_KOP = 999999999999;
const invalid = message => fail(message, 400, 'validation', { errors: [message] });

function requested(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_QUANTITY) invalid('Проверьте список абонементов.');
  const seen = new Set();
  const lines = value.map(row => {
    if (!Number.isInteger(row?.typeId) || row.typeId <= 0 || row.typeId > 2147483647 ||
        !Number.isInteger(row.qty) || row.qty <= 0 || row.qty > MAX_QUANTITY)
      invalid('Укажите тип и целое положительное количество абонементов.');
    const expectedPrice = row.expectedPrice;
    if (expectedPrice != null && (!Number.isFinite(expectedPrice) || expectedPrice < 0 ||
        kop(expectedPrice) > MAX_SALE_KOP || kop(expectedPrice) / 100 !== expectedPrice))
      invalid('Некорректная цена абонемента.');
    const line = { typeId: row.typeId, qty: row.qty, expectedPrice: expectedPrice ?? null };
    if (row.codes !== undefined) {
      if (!Array.isArray(row.codes) || row.codes.length !== row.qty) invalid('Укажите код каждого абонемента.');
      line.codes = row.codes.map(code => {
        if (typeof code !== 'string' || !/^[A-Za-zА-Яа-яЁё0-9_-]{1,64}$/.test(code)) invalid('Проверьте код абонемента.');
        if (seen.has(code)) invalid('Коды абонементов должны различаться.');
        seen.add(code);
        return code;
      });
    }
    return line;
  });
  if (lines.reduce((sum, line) => sum + line.qty, 0) > MAX_QUANTITY)
    invalid(`Можно продать не более ${MAX_QUANTITY} абонементов за раз.`);
  return lines;
}

async function price(q, salonId, requestedLines) {
  const types = new Map();
  for (const id of [...new Set(requestedLines.map(line => line.typeId))].sort((a, b) => a - b)) {
    try { types.set(id, await abonements.issueType({ query: q }, salonId, id)); }
    catch (error) {
      if ([400, 404].includes(error.status))
        fail('Тип абонемента недоступен. Обновите список.', 409, 'abonement_type_unavailable');
      throw error;
    }
  }
  const lines = [];
  let totalKop = 0;
  for (const { typeId, qty, expectedPrice, codes } of requestedLines) {
    const type = types.get(typeId);
    if (expectedPrice !== null && kop(expectedPrice) !== kop(type.price))
      fail('Цена абонемента изменилась. Откройте форму продажи заново.', 409, 'abonement_price_changed');
    totalKop += qty * kop(type.price);
    if (totalKop > MAX_SALE_KOP) invalid('Сумма абонементов превышает допустимую.');
    for (let index = 0; index < qty; index++) lines.push({ typeId, type, cost: type.price, code: codes?.[index] ?? null });
  }
  return { lines, totalKop };
}

async function insert(q, salonId, documentId, lines) {
  for (const code of lines.map(line => line.code).filter(Boolean).sort()) {
    if (await abonements.numberReserved({query:q}, salonId, code) ||
        (await q('SELECT 1 FROM abonement_passes WHERE salon_id=$1 AND number=$2',[salonId,code])).rows.length)
      fail('Код абонемента уже занят. Сгенерируйте другой.',409,'pass_code_conflict');
  }
  for (const [index, { typeId, type, cost, code }] of lines.entries()) {
    await q(`INSERT INTO stock_sale_abonements(salon_id,document_id,line_no,type_id,type_snapshot,cost,reserved_number)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [salonId, documentId, index + 1, typeId, type, cost, code]);
  }
}

async function read(salonId, documentId, q = (sql, args) => db.query(sql, args)) {
  const { rows } = await q(`SELECT a.line_no,a.type_id,a.type_snapshot,a.cost,a.pass_id,a.reserved_number,p.number
    FROM stock_sale_abonements a
    LEFT JOIN abonement_passes p ON p.salon_id=a.salon_id AND p.id=a.pass_id
    WHERE a.salon_id=$1 AND a.document_id=$2 ORDER BY a.line_no`, [salonId, documentId]);
  return rows;
}

async function hasLegacyLines(salonId, documentId, q = (sql, args) => db.query(sql, args)) {
  const { rows: [result] } = await q(`SELECT EXISTS(
    SELECT 1 FROM stock_movements m JOIN yclients_goods_catalog g ON g.salon_id=m.salon_id AND g.id=m.good_row_id
    WHERE m.salon_id=$1 AND m.document_id=$2 AND m.deleted_at IS NULL AND g.loyalty_abonement_type_id IS NOT NULL
    UNION ALL SELECT 1 FROM appointment_goods_codes
    WHERE salon_id=$1 AND document_id=$2 AND kind='abonement'
  ) AS has_abonement`, [salonId, documentId]);
  return result?.has_abonement === true;
}

function response(rows) {
  return rows.length ? { abonements: rows.map(row => ({
    typeId: row.type_id, title: row.type_snapshot.title, cost: Number(row.cost),
    ...(row.reserved_number ? {reservedNumber:row.reserved_number} : {}),
    passId: row.pass_id ?? null, number: row.number ?? null,
  })) } : {};
}

// The caller holds the stock document lock and issues within the payment transaction.
async function issue(q, salonId, userId, document, rows) {
  const c = { query: q };
  const issuedOn = todayMsk();
  for (const row of rows) {
    if (row.pass_id != null) continue;
    if (document.client_id == null) fail('Клиент продажи не найден.', 409, 'client_not_found');
    const { id, number } = await abonements.insertIssuedPass(c, salonId, {
      clientId: document.client_id,
      typeId: row.type_id,
      type: row.type_snapshot,
      issuedOn, number:row.reserved_number, fromReservation:!!row.reserved_number,
    });
    await q(`UPDATE stock_sale_abonements SET pass_id=$4,reserved_number=NULL
      WHERE salon_id=$1 AND document_id=$2 AND line_no=$3`, [salonId, document.id, row.line_no, id]);
    await abonements.recordEvent(c, salonId, id, userId, { kind: 'issue', clientId: document.client_id,
      typeId: row.type_id, stockDocumentId: document.id, masterStaffYcId: document.master_staff_yc_id });
    row.pass_id = id;
    row.reserved_number = null;
    row.number = number;
  }
}

async function cancel(q, salonId, userId, documentId, reason) {
  const { rows } = await q(`SELECT p.id,p.state FROM stock_sale_abonements a
    JOIN abonement_passes p ON p.salon_id=a.salon_id AND p.id=a.pass_id
    WHERE a.salon_id=$1 AND a.document_id=$2 ORDER BY p.id FOR UPDATE OF p`, [salonId, documentId]);
  await q('UPDATE stock_sale_abonements SET reserved_number=NULL WHERE salon_id=$1 AND document_id=$2 AND reserved_number IS NOT NULL',[salonId,documentId]);
  if (!rows.length) return;
  // Read history after locking the passes so a concurrent use cannot be missed.
  const used = await q(`SELECT 1 FROM abonement_events WHERE salon_id=$1 AND pass_id=ANY($2::int[])
    AND payload->>'kind' IN ('use','adjust') LIMIT 1`, [salonId, rows.map(row => row.id)]);
  if (used.rows.length) fail('Продажу нельзя отменить: абонемент уже использован или его остаток изменён.', 409, 'abonement_already_used');
  const today = todayMsk();
  for (const row of rows) {
    if (row.state.cancelled) continue;
    const payload = { kind: 'cancel', reason, stockDocumentId: documentId };
    const state = rules.apply(row.state, payload, today);
    await q('UPDATE abonement_passes SET state=$3 WHERE salon_id=$1 AND id=$2', [salonId, row.id, state]);
    await abonements.recordEvent({ query: q }, salonId, row.id, userId, payload);
  }
}

module.exports = { requested, price, insert, read, hasLegacyLines, response, issue, cancel, MAX_SALE_KOP };
