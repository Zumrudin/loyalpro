'use strict';
// Превью программы за указанный период из локального журнала.
const { evaluateRule } = require('../notifications');
const { normalizePhoneKey } = require('../agent-gate');
const { computeScheduledAt } = require('./schedule');
const { listJournalRecords, moscowDate: mskDate, visitAt: journalVisitAt } = require('./context');
const { classifyRecordEvent } = require('./enroll');
const { createLogger } = require('../../logger');

const log = createLogger('CarePreview');

const MAX_RECORDS = 5000;

async function fetchRecords(salon, days, nowMs = Date.now()) {
  const endDate = mskDate(new Date(nowMs));
  const startDate = mskDate(new Date(nowMs - days * 86400000));
  const all = await listJournalRecords(salon.id, startDate, endDate);
  all.sort((a, b) => journalVisitAt(b) - journalVisitAt(a) || Number(b.id) - Number(a.id));
  log.info(`salon=${salon.id} ${startDate}→${endDate}: ${all.length} записей`);
  return { records: all.slice(0, MAX_RECORDS), startDate, endDate, truncated: all.length > MAX_RECORDS };
}

/**
 * Чистый отбор записей для превью.
 *
 * @param {object[]} records      записи журнала
 * @param {object}   conditions   care_programs.conditions
 * @param {object[]} touches      [{ id, title, delay_days, send_time }]
 * @param {Map}      catMap       serviceId(str) → categoryId(str)
 * @param {Set}      blacklisted  каноничные телефоны из ЧС
 * @param {number}   nowMs
 * @returns {{ totals: object, rows: object[] }}
 *
 * Строка получает skipReason:
 *   null           — цепочка стартовала бы;
 *   'no_phone'     — у клиента нет телефона (enroll.js такие пропускает);
 *   'blacklist'    — клиент в чёрном списке;
 *   'superseded'   — более поздний подходящий визит того же клиента перезапустил
 *                    бы программу, эта цепочка не дожила бы до конца.
 */
function matchVisits({ records = [], conditions, touches = [], catMap = new Map(),
                       blacklisted = new Set(), nowMs = Date.now() } = {}) {
  let completed = 0;
  const rows = [];

  for (const r of records) {
    if (!r || r.id == null) continue;
    if (classifyRecordEvent(r) !== 'enroll') continue;
    completed++;

    const serviceIds = (Array.isArray(r.services) ? r.services : [])
      .map(s => s && s.id).filter(v => v != null);
    const ctx = {
      staffId: r.staff_id ?? r.staff?.id ?? null,
      serviceIds,
      categoryIds: [...new Set(serviceIds.map(id => catMap.get(String(id))).filter(Boolean))],
    };
    let ok = false;
    try { ok = evaluateRule(conditions, ctx); } catch { ok = false; }
    if (!ok) continue;

    const phone = normalizePhoneKey(r.client && r.client.phone);
    const visitAt = journalVisitAt(r);
    rows.push({
      recordId: r.id,
      phone: phone || null,
      clientName: (r.client && r.client.name) || '',
      visitAt: visitAt ? visitAt.toISOString() : null,
      visitMs: visitAt ? visitAt.getTime() : 0,
      staffName: (r.staff && r.staff.name) || '',
      services: (Array.isArray(r.services) ? r.services : []).map(s => s && s.title).filter(Boolean),
      skipReason: !phone ? 'no_phone' : (blacklisted.has(phone) ? 'blacklist' : null),
    });
  }

  // Свежие визиты — сверху. Из нескольких подходящих визитов одного клиента
  // до конца дожила бы только цепочка от САМОГО ПОЗДНЕГО (enroll.js: новый
  // подходящий визит → supersede прежней активной цепочки той же программы).
  rows.sort((a, b) => b.visitMs - a.visitMs || Number(b.recordId) - Number(a.recordId));
  const seen = new Set();
  for (const row of rows) {
    if (row.skipReason) continue;
    if (seen.has(row.phone)) row.skipReason = 'superseded';
    else seen.add(row.phone);
  }

  // Расписание касаний — только для живых цепочек: у перекрытых и отсеянных
  // его показывать нечестно, они бы не отработали.
  for (const row of rows) {
    row.touches = row.skipReason ? [] : touches.map(t => {
      const at = computeScheduledAt(row.visitAt ? new Date(row.visitAt) : null, t.delay_days, t.send_time);
      return {
        touchId: t.id != null ? t.id : null,
        title: t.title || '',
        delayDays: t.delay_days,
        scheduledAt: at ? at.toISOString() : null,
        past: at ? at.getTime() < nowMs : false,
      };
    });
    delete row.visitMs;
  }

  const willEnroll = rows.filter(r => !r.skipReason).length;
  return {
    totals: {
      records: records.length,
      completed,
      matched: rows.length,
      willEnroll,
      clients: seen.size,
      excluded: rows.length - willEnroll,
    },
    rows,
  };
}

module.exports = { fetchRecords, matchVisits, mskDate };
