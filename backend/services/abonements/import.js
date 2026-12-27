'use strict';

const { createHash } = require('node:crypto');
const { isCalendarDate, todayMsk } = require('../../utils/period');
const { normalizeType, status } = require('./rules');

class ImportError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function check(condition, code) {
  if (!condition) throw new ImportError(code);
}

function atRow(section, index, fn) {
  try { return fn(); }
  catch (error) {
    const safe = error instanceof ImportError ? error : new ImportError('invalid_fields');
    safe.section = section;
    safe.row = index + 1;
    throw safe;
  }
}

function externalId(value) {
  check((typeof value === 'string' || Number.isSafeInteger(value)) &&
    /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n, 'invalid_external_id');
  return String(value);
}

function count(value) {
  check(Number.isSafeInteger(value) && value >= 0, 'invalid_count');
  return value;
}

function money(value) {
  check((typeof value === 'number' || typeof value === 'string') &&
    /^-?\d+(?:\.\d{1,2})?$/.test(String(value)) && Number.isSafeInteger(Math.round(Number(value) * 100)), 'invalid_amount');
  return Number(value);
}

const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;
function instant(value) {
  check(typeof value === 'string' && timestamp.test(value) && isCalendarDate(value.slice(0, 10)) &&
    Number.isFinite(Date.parse(value)), 'invalid_timestamp');
  return new Date(value).toISOString();
}

// Snapshot dates are YCLIENTS business calendar dates. Preserve the day printed by the branch.
function day(value) {
  if (value === null) return null;
  if (isCalendarDate(value)) return value;
  if (Number.isSafeInteger(value) && value >= 0 && value <= 253402289999) return todayMsk(new Date(value * 1000));
  instant(value);
  return value.slice(0, 10);
}

function snapshotDay(raw, supplement) {
  if (raw === undefined) return day(supplement);
  const fromSnapshot = day(raw);
  if (supplement !== undefined) check(day(supplement) === fromSnapshot, 'snapshot_date_conflict');
  return fromSnapshot;
}

function unique(map, key, value, code) {
  check(!map.has(key), code);
  map.set(key, value);
}

function company(value, expected) {
  check(externalId(value) === expected, 'company_mismatch');
}

const statusNames = new Map(Object.entries({
  issued:'issued', created:'issued', 'Выпущен':'issued',
  active:'active', activated:'active', 'Активирован':'active',
  frozen:'frozen', 'Заморожен':'frozen',
  expired:'expired', 'Просрочен':'expired',
  exhausted:'exhausted', used:'exhausted', 'Баланс исчерпан':'exhausted',
  archived:'cancelled', cancelled:'cancelled', canceled:'cancelled', 'Аннулирован':'cancelled', 'Архивный':'cancelled',
}));

function readPass(row, companyId, asOf) {
  company(row.company_id, companyId);
  const client = externalId(row.client_id);
  const a = row.snapshot;
  if (a.company_id != null) company(a.company_id, companyId);
  for (const id of [a.client_id, a.client?.id]) {
    if (id != null) check(externalId(id) === client, 'client_mismatch');
  }
  const id = externalId(a.id);
  const number = a.number == null || a.number === '' ? 'YC-' + id : typeof a.number === 'number' && Number.isSafeInteger(a.number) ? String(a.number) : a.number;
  check(typeof number === 'string' && number.trim() === number && number.length > 0 && number.length <= 100 && !/[\x00-\x1f]/.test(number), 'invalid_number');
  const issuedOn = snapshotDay(a.created_date, row.issued_on), activatedOn = snapshotDay(a.activated_date, row.activated_on);
  const expiresOn = snapshotDay(a.expiration_date, row.expires_on);
  check(issuedOn && issuedOn <= asOf && (!activatedOn || (issuedOn <= activatedOn && activatedOn <= asOf)) &&
    (!expiresOn || (activatedOn && activatedOn <= expiresOn)), 'invalid_lifecycle');
  let expectedStatus = statusNames.get(a.status?.slug) || statusNames.get(a.status?.title);
  if (expectedStatus === 'active' && a.is_frozen === true) expectedStatus = 'frozen';
  check(expectedStatus, 'unknown_status');
  const united = a.is_united_balance ?? a.type?.is_united_balance;
  check(typeof united === 'boolean' && typeof a.is_frozen === 'boolean', 'missing_balance_or_freeze_mode');
  const shared = united;
  const terms = row.terms;
  check(terms && ['limit','duration','unit','activation','autoDays','freezeDays'].every(k => Object.hasOwn(terms,k)), 'missing_type_terms');
  const frozenOn = day(row.frozen_on);
  const frozenUntil = day(row.frozen_until ?? null);
  const freezeUsed = count(row.freeze_used);
  check(typeof terms.freezeDays === 'number' && freezeUsed <= terms.freezeDays &&
    a.is_frozen === Boolean(frozenOn) && (!frozenOn || (activatedOn && activatedOn <= frozenOn && frozenOn <= asOf)) &&
    (!frozenUntil || (frozenOn && frozenOn < frozenUntil &&
    (Date.parse(frozenUntil) - Date.parse(frozenOn)) / 86400000 <= terms.freezeDays - freezeUsed)), 'invalid_freeze');
  const links = a.balance_container?.links;
  check(Array.isArray(links) && links.length, 'missing_services');
  const services = new Map(), balanceKeys = new Set(), categories = new Set();
  for (const link of links) {
    check(Boolean(link.service) !== Boolean(link.category), 'invalid_balance_link');
    const categoryId = link.category && externalId(link.category.id);
    const key = categoryId ? 'category:' + categoryId : externalId(link.service.id);
    check(!balanceKeys.has(key), 'duplicate_balance');
    balanceKeys.add(key);
    if (categoryId) categories.add(categoryId);
    const members = categoryId ? row.category_services?.[categoryId] : [link.service];
    check(Array.isArray(members) && members.length, 'missing_category_members');
    let remaining = null, limit = null;
    if (!shared) {
      check(terms.service_limits && Object.hasOwn(terms.service_limits, key), 'missing_service_limit');
      limit = terms.service_limits[key];
      if (link.is_unlimited !== undefined) check(link.is_unlimited === (limit === null), 'balance_mode_mismatch');
      remaining = limit === null ? null : count(link.count);
    }
    for (const member of members) {
      unique(services, externalId(member.id), {title:member.title, limit, remaining, poolId:categoryId && !shared ? key : null}, 'duplicate_service');
    }
  }
  check(Object.keys(row.category_services ?? {}).every(id => categories.has(id)), 'unexpected_category_mapping');
  if (!shared) check(terms.limit === null && Object.keys(terms.service_limits).length === balanceKeys.size, 'unexpected_service_limit');
  let sharedRemaining = null;
  if (shared) {
    if (a.is_united_balance_unlimited !== undefined) check(a.is_united_balance_unlimited === (terms.limit === null), 'balance_mode_mismatch');
    sharedRemaining = terms.limit === null ? null : count(a.united_balance_services_count);
  }
  check(terms.duration !== null || !expiresOn, 'unexpected_expiration');
  if (activatedOn && terms.duration !== null) check(expiresOn, 'missing_expiration');
  if (terms.activation === 'sale') check(issuedOn === activatedOn, 'activation_mismatch');
  return { id, number, client, services, shared, expectedStatus, sharedRemaining, expectedEvents: count(row.history_count),
    type: { title:a.type.title, price:money(a.type.cost ?? terms.price), groupId:null, mode:shared ? 'shared' : 'split', limit:terms.limit,
      duration:terms.duration, unit:terms.unit, activation:terms.activation, autoDays:terms.autoDays, freezeDays:terms.freezeDays },
    state:{issuedOn,activatedOn,expiresOn,frozenOn,...(frozenUntil ? {frozenUntil} : {}),freezeUsed,cancelled:expectedStatus === 'cancelled'},
    events: [] };
}

const eventKinds = new Set(['issue','use','activate','adjust','extend','freeze','unfreeze','cancel','refund','transfer','edit','expire','price']);
function readEvent(row, pass, asOf) {
  const {kind, occurred_at: date} = row;
  check(eventKinds.has(kind), 'unknown_operation');
  const occurredAt = instant(date);
  // A freeze period in the YCLIENTS card may carry dates without transaction IDs.
  const key = row.id == null && (kind === 'freeze' || kind === 'unfreeze') ?
    [kind,pass.id,occurredAt].join(':') : externalId(row.id);
  const event = {externalId:key, kind, occurredAt};
  const eventDay = todayMsk(new Date(occurredAt));
  check(eventDay >= pass.state.issuedOn && eventDay <= asOf, 'operation_outside_snapshot');
  if (row.service_id != null) {
    event.serviceId = externalId(row.service_id);
    check(pass.services.has(event.serviceId), 'operation_service_mismatch');
  }
  if (row.quantity != null) {
    check(Number.isSafeInteger(row.quantity) && row.quantity !== 0 && (kind === 'adjust' || row.quantity > 0), 'invalid_quantity');
    event.quantity = row.quantity;
  }
  if (kind === 'use' || kind === 'adjust') {
    check(event.quantity && (event.serviceId || (pass.shared && kind === 'adjust')), 'missing_operation_detail');
  }
  if (row.days != null) {
    check(count(row.days) > 0, 'invalid_days');
    event.days = row.days;
  }
  if (row.amount != null) event.amount = money(row.amount);
  if (kind === 'price') check(event.amount !== undefined, 'missing_amount');
  return event;
}

function readBundle(input) {
  check(input?.version === 1 && isCalendarDate(input.as_of) && input.as_of <= todayMsk(), 'invalid_manifest');
  check(Array.isArray(input.passes) && Array.isArray(input.operations) &&
    count(input.expected_passes) === input.passes.length && count(input.expected_operations) === input.operations.length, 'incomplete_export');
  const companyId = externalId(input.company_id);
  const passes = new Map(), numbers = new Set();
  input.passes.forEach((row,index) => atRow('passes',index,() => {
    const pass = readPass(row, companyId, input.as_of);
    unique(passes, pass.id, pass, 'duplicate_pass');
    check(!numbers.has(pass.number), 'duplicate_number');
    numbers.add(pass.number);
  }));
  const eventIds = new Set();
  input.operations.forEach((row,index) => atRow('operations',index,() => {
    company(row.company_id, companyId);
    const pass = passes.get(externalId(row.abonement_id));
    check(pass, 'orphan_operation');
    const event = readEvent(row,pass,input.as_of);
    check(!eventIds.has(event.externalId), 'duplicate_operation');
    eventIds.add(event.externalId);
    pass.events.push(event);
  }));
  return {companyId, asOf:input.as_of, passes:[...passes.values()]};
}

function lookup(rows) {
  const map = new Map();
  for (const row of rows) unique(map, String(row.external_id), Number(row.id), 'ambiguous_mapping');
  return map;
}

function entryFor(pass, asOf, companyId, clients, serviceIds) {
  check(pass.expectedEvents === pass.events.length, 'incomplete_history');
  const clientId = clients.get(pass.client);
  check(clientId, 'missing_client_mapping');
  const remaining = pass.shared ? {shared:pass.sharedRemaining} : {};
  const services = [...pass.services].map(([key, svc]) => {
    const id = serviceIds.get(key);
    check(id, 'missing_service_mapping');
    if (!pass.shared) remaining[svc.poolId || id] = svc.remaining;
    return {id,title:svc.title,limit:svc.limit,...(svc.poolId ? {poolId:svc.poolId} : {})};
  }).sort((a,b) => a.id - b.id);
  const type = normalizeType({...pass.type,services});
  const orderedBalance = Object.fromEntries(Object.entries(remaining).sort(([a],[b]) => a.localeCompare(b)));
  const state = {...pass.state,type,remaining:orderedBalance};
  check(status(state,asOf) === pass.expectedStatus,'status_conflict');
  const events = pass.events.map(event => (event.serviceId ? {...event,serviceId:serviceIds.get(event.serviceId)} : event))
    .sort((a,b) => a.occurredAt.localeCompare(b.occurredAt) || a.externalId.length - b.externalId.length ||
      a.externalId.localeCompare(b.externalId));
  const entry = {externalId:pass.id,clientId,number:pass.number,state,events,asOf};
  const sourceServices = [...pass.services.keys()].sort().map(key => [key, serviceIds.get(key)]);
  const source = {companyId,client:pass.client,services:sourceServices,entry};
  entry.sourceHash = createHash('sha256').update(JSON.stringify(source)).digest('hex');
  return entry;
}

async function runImport(salonId, input, {apply = false, transaction, importPass} = {}) {
  check(Number.isInteger(salonId) && salonId > 0 && salonId <= 2147483647, 'invalid_salon');
  check(typeof apply === 'boolean', 'invalid_mode');
  const {companyId,asOf,passes} = readBundle(input);
  const withTransaction = transaction || require('../../db').withTransaction;
  return withTransaction(async c => {
    await c.query(apply ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ' :
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const lock = apply ? ' FOR SHARE' : '';
    const salon = await c.query('SELECT yclients_company_id FROM salons WHERE id=$1' + lock, [salonId]);
    check(salon.rows.length === 1 && String(salon.rows[0].yclients_company_id) === companyId, 'company_mismatch');
    const clientIds = [...new Set(passes.map(p => p.client))];
    const externalServices = [...new Set(passes.flatMap(p => [...p.services.keys()]))];
    const clients = lookup((await c.query('SELECT id,yclients_client_id AS external_id FROM clients WHERE salon_id=$1 AND yclients_client_id=ANY($2::bigint[])' + lock,
      [salonId, clientIds])).rows);
    const services = lookup((await c.query(`SELECT id,yclients_id AS external_id FROM service_catalog
      WHERE salon_id=$1 AND yclients_company_id=$2 AND yclients_id=ANY($3::bigint[])` + lock, [salonId,companyId,externalServices])).rows);
    const entries = passes.map((p,i) => atRow('passes',i,() => entryFor(p,asOf,companyId,clients,services)));
    const existing = (await c.query(`SELECT external_id,source_hash,client_id,number FROM abonement_passes
      WHERE salon_id=$1 AND (external_id=ANY($2::text[]) OR number=ANY($3::text[]))` + lock,
    [salonId,entries.map(e=>e.externalId),entries.map(e=>e.number)])).rows;
    const reserved = await require('./numbers').reserved(c,salonId,entries.map(e=>e.number));
    const byId = new Map(existing.map(row=>[row.external_id,row]));
    const byNumber = new Map(existing.map(row=>[row.number,row]));
    const pending = entries.filter((entry,i) => atRow('passes',i,() => {
      const row = byId.get(entry.externalId);
      check(!reserved.has(entry.number), 'number_conflict');
      check(!byNumber.has(entry.number) || byNumber.get(entry.number) === row, 'number_conflict');
      check(!row || (row.source_hash === entry.sourceHash && row.number === entry.number &&
        Number(row.client_id) === entry.clientId), 'source_conflict');
      return !row;
    }));
    const result = {mode:apply ? 'apply' : 'dry-run',passes:entries.length,operations:input.operations.length,
      pending:pending.length,created:0,skipped:entries.length-pending.length};
    if (apply) {
      const write = importPass || require('./store').importPass;
      for (const entry of pending) {
        const outcome = await write(c,salonId,entry);
        check(outcome === 'created' || outcome === 'skipped', 'unexpected_write_result');
        result[outcome]++;
      }
      result.pending = 0;
    }
    return result;
  });
}

module.exports = { ImportError, readBundle, runImport };
