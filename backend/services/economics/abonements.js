'use strict';

const { createHash } = require('node:crypto');
const { db, withTransaction } = require('../../db');
const { isCalendarDate, PeriodError } = require('../../utils/period');
const { withRateLimitRetry, isRateLimitError } = require('../yclients-retry');

const VISIT_DOCUMENT = 7;
const ABONEMENT_USE = 9;
const ABONEMENT_CORRECTION = 10;
const APPLIED = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const MAX_AGE_MS = 30 * 86400000;
const PAGE_PAUSE_MS = 400;
const CUTOFF_ISO = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
const SERVICE_FIELDS = ['id', 'amount', 'cost_to_pay', 'cost', 'cost_per_unit', 'first_cost', 'discount'];
const DOC_FIELDS = ['id', 'type_id', 'company_id', 'record_id', 'visit_id'];

// Project only identifiers and amounts. Never select or persist patient fields from either mirror.
function projectArray(expression, fields) {
  const pairs = fields.map(field => `'${field}', entry->>'${field}'`).join(', ');
  return `(SELECT jsonb_agg(jsonb_build_object(${pairs}))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${expression})='array' THEN ${expression} ELSE '[]'::jsonb END) entry)`;
}

const SOURCE_FIELDS = `r.yclients_record_id AS record_id, s.yclients_company_id AS company_id,
  to_char(r.visit_date, 'YYYY-MM-DD') AS visit_date,
  r.raw_payload->>'company_id' AS record_company_id, r.raw_payload->>'visit_id' AS visit_id,
  r.raw_payload->>'last_change_date' AS upstream_changed_at, r.raw_payload->>'paid_full' AS paid_full,
  ${projectArray('r.services', SERVICE_FIELDS)} AS services,
  ${projectArray("r.raw_payload->'documents'", DOC_FIELDS)} AS documents`;
const SOURCE_FROM = `FROM records r JOIN salons s ON s.id=r.salon_id
  WHERE r.salon_id=$1 AND r.raw_payload->>'attendance'='1'
  AND COALESCE(r.status, '') <> 'deleted' AND COALESCE(r.raw_payload->>'deleted', 'false') <> 'true'`;
const MIRROR_AMOUNTS = `(SELECT jsonb_object_agg(t.service_id, t.amount) FROM (
  SELECT u.service_id, SUM(u.amount) AS amount FROM payroll_abonement_usage u
  WHERE u.salon_id=c.salon_id AND u.record_id=c.record_id AND u.document_id=c.document_id
  GROUP BY u.service_id) t) AS amounts`;
const mirrorChecks = (includeAmounts = false) => `COALESCE((SELECT jsonb_agg(to_jsonb(checked)) FROM (
    SELECT c.document_id, c.source_fingerprint, c.status, c.service_ids, c.attempted_at, c.checked_at, c.revision::text
      ${includeAmounts ? `, ${MIRROR_AMOUNTS}` : ''}
    FROM payroll_abonement_checks c WHERE c.salon_id=r.salon_id AND c.record_id=r.yclients_record_id
  ) checked), '[]'::jsonb) AS checks`;

function id(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(n) ? n : null;
}

function scalar(value) {
  return value == null ? null : String(value);
}

function absent(value) {
  return value == null || value === '' || value === 0 || value === '0';
}

function serviceVersion(services) {
  return JSON.stringify((Array.isArray(services) ? services : [])
    .map(service => JSON.stringify(SERVICE_FIELDS.map(field => scalar(service?.[field])))).sort());
}

function sourceOf(row) {
  const recordId = id(row.record_id);
  const companyId = id(row.company_id);
  const visitId = id(row.visit_id);
  const serviceIds = new Set((row.services || []).map(service => id(service.id)));
  const documentIds = [];
  let issue = null;
  if (!recordId || !companyId || (!absent(row.record_company_id) && id(row.record_company_id) !== companyId)
    || serviceIds.has(null)) issue = 'unsupported';

  for (const doc of row.documents || []) {
    const type = id(doc.type_id);
    const docId = id(doc.id);
    if (!type) issue = 'unsupported';
    if (type !== VISIT_DOCUMENT) continue;
    if (!docId || documentIds.includes(docId)
      || (!absent(doc.company_id) && id(doc.company_id) !== companyId)
      || (!absent(doc.record_id) && id(doc.record_id) !== recordId)
      || (visitId && !absent(doc.visit_id) && id(doc.visit_id) !== visitId)) {
      issue = 'unsupported';
      continue;
    }
    documentIds.push(docId);
  }

  const documents = (row.documents || []).filter(doc => id(doc.type_id) === VISIT_DOCUMENT)
    .map(doc => JSON.stringify(DOC_FIELDS.map(field => scalar(doc[field])))).sort();
  const services = serviceVersion(row.services);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    companyId, recordId, row.visit_date, visitId, scalar(row.upstream_changed_at), scalar(row.paid_full), documents, services,
  ])).digest('hex');
  return { recordId, companyId, visitDate: row.visit_date, serviceIds, services, documentIds, fingerprint,
    checks: new Map((row.checks || []).map(check => [id(check.document_id), check])),
    issue: issue || (documentIds.length ? null : 'missing') };
}

function readSale(sale, source, documentId) {
  const unsupported = { status: 'unsupported' };
  const state = sale?.state;
  if (!Array.isArray(state?.items) || !Array.isArray(state?.loyalty_transactions)) return unsupported;
  if (!absent(state.document_id) && id(state.document_id) !== documentId) return unsupported;

  const items = new Map();
  const serviceIds = new Set();
  for (const item of state.items) {
    const itemId = id(item?.id);
    if (!itemId || items.has(itemId)) return unsupported;
    if (item.type === 'service' && id(item.record_id) === source.recordId) {
      const serviceId = id(item.service_id);
      const quantity = Number(item.amount);
      if (!serviceId || !source.serviceIds.has(serviceId) || !Number.isFinite(quantity) || quantity <= 0) return unsupported;
      serviceIds.add(serviceId);
    }
    items.set(itemId, item);
  }
  // A referenced visit document must still show a line owned by this record.
  if (!serviceIds.size) return unsupported;

  const usage = [];
  const transactionIds = new Set();
  for (const txn of state.loyalty_transactions) {
    const type = id(txn?.type_id);
    if (!type) return unsupported;
    if (type === ABONEMENT_CORRECTION) continue;
    if (type !== ABONEMENT_USE) {
      if (!absent(txn.loyalty_abonement_id)) return unsupported;
      continue;
    }
    const txnId = id(txn.id);
    const itemId = id(txn.sale_item_id);
    const item = items.get(itemId);
    const recordId = id(item?.record_id);
    if (!txnId || transactionIds.has(txnId) || !recordId || item.type !== 'service'
      || txn.sale_item_type !== 'service' || (!absent(txn.document_id) && id(txn.document_id) !== documentId)) return unsupported;
    transactionIds.add(txnId);
    if (recordId !== source.recordId) continue;

    // Apply only the confirmed debit. A vanished debit is removed on the next complete check.
    const amount = Number(txn.amount);
    if (id(txn.status_id) !== APPLIED || !id(txn.loyalty_abonement_id)
      || !/^\d+(?:\.\d{1,2}0*)?$/.test(String(txn.amount)) || !Number.isSafeInteger(Math.round(amount * 100))) return unsupported;
    usage.push({ yclients_txn_id: txnId, sale_item_id: itemId, service_id: id(item.service_id), status_id: APPLIED, amount: txn.amount });
  }
  return { status: 'complete', serviceIds: [...serviceIds], usage };
}

function checkStatus(source, check, now, refreshBefore = 0) {
  if (!check) return 'missing';
  if (check.source_fingerprint !== source.fingerprint) return 'stale';
  if (check.status === 'unsupported') return 'unsupported';
  if (!check.checked_at) return 'missing';
  const checkedAt = new Date(check.checked_at).getTime();
  if (check.status !== 'complete' || now - checkedAt >= MAX_AGE_MS || checkedAt < refreshBefore) return 'stale';
  return 'complete';
}

function recordStatus(source, now, refreshBefore) {
  if (!source) return 'missing';
  if (source.issue) return source.issue;
  const statuses = new Set(source.documentIds.map(docId => checkStatus(source, source.checks.get(docId), now, refreshBefore)));
  if (statuses.has('unsupported')) return 'unsupported';
  if (statuses.has('stale')) return 'stale';
  if (statuses.has('missing')) return 'missing';
  const seen = new Set(source.documentIds.flatMap(docId => source.checks.get(docId).service_ids.map(id)));
  return [...source.serviceIds].every(serviceId => seen.has(serviceId)) ? 'complete' : 'unsupported';
}

function missingSchema(error) {
  return error?.code === '42P01' && /payroll_abonement_(checks|usage)/.test(error.message);
}

async function enrichRecords(salonId, records) {
  if (!records.length) return records;
  const recordIds = records.map(row => id(row.record_id)).filter(Boolean);
  let rows;
  try {
    rows = await db.any(`SELECT ${SOURCE_FIELDS}, ${mirrorChecks(true)} ${SOURCE_FROM}
      AND r.yclients_record_id=ANY($2::bigint[])`, [salonId, recordIds]);
  } catch (error) {
    if (!missingSchema(error)) throw error;
    rows = [];
  }
  const sources = new Map((rows || []).map(row => [id(row.record_id), sourceOf(row)]));
  const now = Date.now();
  return records.map(record => {
    const source = sources.get(id(record.record_id));
    const changed = source && (source.visitDate !== record.visit_date || source.services !== serviceVersion(record.services));
    const status = changed ? 'stale' : recordStatus(source, now);
    const amounts = {};
    if (status === 'complete') {
      for (const docId of source.documentIds) {
        for (const [serviceId, amount] of Object.entries(source.checks.get(docId).amounts || {})) {
          amounts[serviceId] = (amounts[serviceId] || 0) + Math.round(amount * 100);
        }
      }
      for (const serviceId of Object.keys(amounts)) amounts[serviceId] /= 100;
    }
    return { ...record, abonement_status: status, abonement_by_service: amounts };
  });
}

async function recordCheck(salonId, source, docId, check, now) {
  return withTransaction(async client => {
    // Source writers lock the same record on UPDATE. Guard the salon link and reject a response
    // fetched during a reschedule, re-payment, or a competing reconciliation of this document.
    const { rows } = await client.query(`SELECT ${SOURCE_FIELDS} ${SOURCE_FROM}
      AND r.yclients_record_id=$2 FOR UPDATE OF r FOR SHARE OF s`, [salonId, source.recordId]);
    if (!rows.length) return false;
    const fresh = sourceOf(rows[0]);
    if (fresh.issue || fresh.fingerprint !== source.fingerprint) return false;
    const params = [salonId, source.recordId, docId];
    const current = (await client.query(`SELECT revision FROM payroll_abonement_checks
      WHERE salon_id=$1 AND record_id=$2 AND document_id=$3`, params)).rows[0];
    if (current?.revision !== source.checks.get(docId)?.revision) return false;
    await client.query(`DELETE FROM payroll_abonement_checks WHERE salon_id=$1 AND record_id=$2
      AND NOT (document_id=ANY($3::bigint[]))`, [salonId, source.recordId, fresh.documentIds]);
    const checkedAt = check.status === 'complete' ? now : null;
    await client.query(`INSERT INTO payroll_abonement_checks
      (salon_id, record_id, document_id, source_fingerprint, status, service_ids, attempted_at, checked_at)
      VALUES ($1,$2,$3,$4,$5,$6::bigint[],$7,$8)
      ON CONFLICT (salon_id, record_id, document_id) DO UPDATE SET
        source_fingerprint=EXCLUDED.source_fingerprint, status=EXCLUDED.status, service_ids=EXCLUDED.service_ids,
        attempted_at=EXCLUDED.attempted_at, checked_at=COALESCE(EXCLUDED.checked_at, payroll_abonement_checks.checked_at),
        revision=payroll_abonement_checks.revision+1`,
    [...params, source.fingerprint, check.status, check.serviceIds || [], now, checkedAt]);
    if (check.status !== 'complete') return true;

    await client.query(`DELETE FROM payroll_abonement_usage WHERE salon_id=$1 AND record_id=$2 AND document_id=$3`, params);
    if (check.usage.length) {
      await client.query(`INSERT INTO payroll_abonement_usage
        (salon_id, record_id, document_id, yclients_txn_id, sale_item_id, service_id, status_id, amount)
        SELECT $1,$2,$3, u.yclients_txn_id,u.sale_item_id,u.service_id,u.status_id,u.amount
        FROM jsonb_to_recordset($4::jsonb) AS u
          (yclients_txn_id BIGINT, sale_item_id BIGINT, service_id BIGINT, status_id INTEGER, amount NUMERIC)`,
      [...params, JSON.stringify(check.usage)]);
    }
    return true;
  });
}

async function sourcesForPeriod(salonId, from, to) {
  const rows = await db.any(`SELECT ${SOURCE_FIELDS}, ${mirrorChecks()} ${SOURCE_FROM}
    AND r.visit_date BETWEEN $2::date AND $3::date`, [salonId, from, to]);
  return rows.map(sourceOf).filter(source => source.serviceIds.size);
}

function pendingDocs(sources, now, refreshBefore) {
  const due = [];
  for (const source of sources) {
    if (source.issue) continue;
    const docIds = source.documentIds.filter(docId => checkStatus(source, source.checks.get(docId), now, refreshBefore) !== 'complete');
    // Retry an otherwise complete set that could not confirm the full service composition.
    if (!docIds.length && recordStatus(source, now, refreshBefore) !== 'complete') docIds.push(...source.documentIds);
    for (const docId of docIds) {
      const lastAttempt = source.checks.get(docId)?.attempted_at;
      due.push({ source, docId, lastAttempt: lastAttempt ? Date.parse(lastAttempt) : 0 });
    }
  }
  return due.sort((a, b) => a.lastAttempt - b.lastAttempt || b.source.visitDate.localeCompare(a.source.visitDate)
    || a.source.recordId - b.source.recordId || a.docId - b.docId);
}

function refreshCutoff(value, now) {
  if (value == null) return 0;
  let cutoff;
  if (value instanceof Date) cutoff = value.getTime();
  else if (typeof value === 'string' && CUTOFF_ISO.test(value) && isCalendarDate(value.slice(0, 10))) cutoff = Date.parse(value);
  if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > now.getTime()) throw new PeriodError('Некорректная дата обновления абонементов');
  return cutoff;
}

/** Every GET or retry counts against the document budget. Progress survives batching by document. */
async function syncPeriod(salon, from, to, opts = {}) {
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to || Date.parse(to) - Date.parse(from) >= 366 * 86400000) {
    throw new PeriodError('Некорректный период сверки абонементов');
  }
  const salonId = id(salon?.id);
  const companyId = id(salon?.yclients_company_id);
  if (!salonId || !companyId) throw new Error('YClients не подключён');
  const getSale = opts.getSale || require('../journal/yclients').getSale;
  const sleep = opts.sleep || sleepDefault;
  const now = opts.now || new Date();
  const refreshBefore = refreshCutoff(opts.refreshBefore, now);
  let budget = Number.isInteger(opts.limit) ? Math.min(MAX_LIMIT, Math.max(1, opts.limit)) : DEFAULT_LIMIT;
  let processed = 0;
  let failed = 0;
  const sources = await sourcesForPeriod(salonId, from, to);
  const due = pendingDocs(sources.filter(source => source.companyId === companyId), now, refreshBefore);
  for (const { source, docId } of due) {
    if (!budget) break;
    if (processed || failed) await sleep(PAGE_PAUSE_MS);
    let check;
    let rateLimited = false;
    try {
      const sale = await withRateLimitRetry(() => {
        budget--;
        return getSale(salon, docId);
      }, { retries: budget >= 2 ? 1 : 0, sleep });
      check = readSale(sale, source, docId);
    } catch (error) {
      rateLimited = isRateLimitError(error);
      check = { status: 'failed' };
    }
    let saved;
    try {
      saved = await recordCheck(salonId, source, docId, check, now);
    } catch (error) {
      if (error?.code !== '23505' || error.constraint !== 'payroll_abonement_usage_pkey') throw error;
      // A live transaction claimed by two document/record pairs is ambiguous. Surface it
      // after the failed replacement rolls back, retaining the last verified rows for audit.
      check = { status: 'unsupported' };
      saved = await recordCheck(salonId, source, docId, check, now);
    }
    if (saved && check.status === 'complete') processed++;
    else failed++;
    if (rateLimited) break;
  }

  const current = due.length ? await sourcesForPeriod(salonId, from, to) : sources;
  const pending = current.filter(source => source.companyId !== companyId || recordStatus(source, now, refreshBefore) !== 'complete').length;
  return { complete: pending === 0, processed, pending, failed };
}

module.exports = { enrichRecords, syncPeriod };
