'use strict';
// Instant LOCAL payment form: built only from our DB (mirror `records`, the
// payment ledger, open outbox packages, cached accounts, client card). The
// frontend shows it at once; the live `payments.options` refreshes it later.
// Money is summed in integer kopecks; output is rubles.
const { db } = require('../../db');
const config = require('../../config');
const m = require('./model');
const reference = require('./reference-cache');
const overlay = require('./overlay');
const bonusLedger = require('../bonus-ledger');
const certificateVisit = require('../certificate-visit');

// Локальные оплаты входят в основной баланс только при открытом бонусном журнале.
const local = require('../local-balance');
const CARD_COLS = `id, local_card_at, yclients_card_id, total_spent, (SELECT levels FROM loyalty_settings WHERE salon_id=clients.salon_id) AS levels, ${local.columns}`;

const kop = v => Math.round((Number(v) || 0) * 100);
const rub = c => c / 100;
const OPEN = ['queued', 'running', 'failed'];

function paidRows(ledger, accounts) {
  const rows = (ledger || []).filter(r => r && r.state === 'confirmed');
  const removed = new Set(rows.filter(r => r.action === 'remove')
    .flatMap(r => [...(r.external_ids || []), ...(r.target_transaction_id != null ? [r.target_transaction_id] : [])]
      .map(id => r.method + ':' + id)));
  const byId = new Map((accounts || []).map(a => [Number(a.id), a]));
  const out = [];
  for (const r of rows) {
    if (r.action !== 'payment') continue;
    // Cash and bonus transactions are separate YClients id sequences: match by method + id.
    const ids = (r.external_ids || []).map(String);
    const isRemoved = id => removed.has(r.method + ':' + id);
    if (!ids.length || ids.every(isRemoved)) continue;
    const methodId = Number(r.method_id);
    let title = 'Бонусы';
    if (r.method !== 'loyalty_card') {
      const a = byId.get(methodId);
      title = a ? (a.type_slug === 'cash' ? 'Наличные' : 'Банковская карта') + ' · ' + String(a.title || 'Касса') : 'Касса';
    }
    out.push({ id: Number(ids.find(id => !isRemoved(id))), method: r.method, methodId, amount: Number(r.amount), title });
  }
  return out;
}

// External rows have no verified sale transaction/account pair: display only.
async function externalPayments(salonId, recordId) {
  return db.any(`SELECT f.*, local_step->'params' AS local_params
    FROM finance_operations f LEFT JOIN journal_outbox o ON o.salon_id=f.salon_id AND o.id=f.outbox_id
    LEFT JOIN LATERAL (
      SELECT step AS local_step FROM jsonb_array_elements(o.steps) step
      WHERE o.overlay->>'localVisit'='true' AND step->>'opId'=f.step_op_id::text
    ) local_payment ON true
    WHERE f.salon_id=$1 AND (f.yclients_record_id=$2 OR
      ($2 < 0 AND COALESCE(o.create_outbox_id,o.id)=-$2 AND o.yclients_record_id IS NULL))
    AND f.status='confirmed' AND f.kind IN ('visit_payment','bonus_redemption','payment_reversal')
    ORDER BY f.occurred_at,f.id`, [salonId, recordId]);
}
function externalPaidRows(external, ledger) {
  const operations = new Set((ledger || []).map(r => r.operation_id).filter(Boolean));
  const cashIds = new Set((ledger || []).filter(r => r.method === 'account')
    .flatMap(r => r.external_ids || []).map(String));
  return (external || []).filter(r => r.status === 'confirmed'
    && ['visit_payment', 'bonus_redemption', 'payment_reversal'].includes(r.kind)
    && !operations.has(r.journal_operation_id) && !operations.has(r.step_op_id)
    && !(r.yclients_operation_id != null && cashIds.has(String(r.yclients_operation_id)) && r.method !== 'bonus'))
    .map(r => ({ id: null, method: r.method === 'bonus' ? 'loyalty_card' : 'account',
      methodId: null, amount: rub(r.method === 'bonus' ? -kop(r.amount) : kop(r.amount)), removable: false,
      title: r.method === 'bonus' ? 'Бонусы' : (r.method === 'cash' ? 'Наличные' : r.method === 'card' ? 'Банковская карта' : 'Другой способ')
        + (r.account_title ? ' · ' + String(r.account_title) : ''),
    }));
}

// One service line in kopecks. YClients: cost_per_unit, amount, first_cost
// (before discount), discount (percent), cost (final).
function lineOf(s) {
  const quantity = Number(s.amount) || 1;
  const total = kop(s.cost);
  const unit = s.cost_per_unit != null && s.cost_per_unit !== '' ? kop(s.cost_per_unit) : null;
  const first = s.first_cost != null && s.first_cost !== '' && Number(s.first_cost) > 0 ? kop(s.first_cost) : null;
  const gross = Math.max(total, first != null ? first : unit != null ? Math.round(unit * quantity) : total);
  const discount = gross - total;
  let percent = Number(s.discount) || 0;
  if (!percent && discount > 0 && gross > 0) percent = Math.round(discount / gross * 10000) / 100;
  return { title: String(s.title || ''), quantity, unit: unit != null ? unit : Math.round(gross / quantity), gross, discount, percent, total };
}

function methodTitle(x, accounts) {
  if (x.method === 'loyalty_card') return 'Бонусы';
  const a = (accounts || []).find(v => Number(v.id) === Number(x.methodId));
  return a ? (a.type_slug === 'cash' ? 'Наличные' : 'Банковская карта') + ' · ' + String(a.title || 'Касса') : 'Касса';
}

// Status of a queued step by its package: waiting for «send», being sent, or failed.
function queuedStatus(x) {
  if (x.pkgStatus === 'failed') return 'failed';
  if (x.releasedAt || x.pkgStatus === 'running') return 'sending';
  return 'queued';
}

function localOptions({ recordId, record, ledger, queued, accounts, card, bonusPercent, external, certificateUses = [] }) {
  const rec = record || {};
  const lines = (Array.isArray(rec.services) ? rec.services : []).map(lineOf);
  const items = lines.map(l => ({
    title: l.title, quantity: l.quantity, unitPrice: rub(l.unit), gross: rub(l.gross), discountPercent: l.percent,
    discount: rub(l.discount), total: rub(l.total),
  }));
  items.forEach((item,i)=>{
    if (rec.services[i].abonementTitle) item.abonementTitle = rec.services[i].abonementTitle;
  });
  const total = lines.reduce((n, l) => n + l.total, 0);
  const grossSum = lines.reduce((n, l) => n + l.gross, 0);
  const local = (external || []).filter(r => r.local_params);
  const reversed = new Set(local.filter(r => r.kind === 'payment_reversal')
    .map(r => r.local_params.method + ':' + r.local_params.transactionId));
  const settled = local.filter(r => r.kind !== 'payment_reversal').map(r => ({
    id: -Number(r.id), method: r.local_params.method, methodId: Number(r.local_params.methodId),
    amount: Number(r.local_params.amount), title: methodTitle(r.local_params, accounts),
  }));
  const paid = [...paidRows(ledger, accounts), ...settled].filter(p => !reversed.has(p.method + ':' + p.id))
    .concat(externalPaidRows((external || []).filter(r => !r.local_params), ledger));
  const q = Array.isArray(queued) ? queued : [];
  const qPays = q.filter(x => x.kind === 'pay'), qRemoves = q.filter(x => x.kind === 'remove_payment');
  const detailedSum = paid.reduce((n, p) => n + kop(p.amount), 0);
  // A confirmed removal may precede the record webhook; do not resurrect it.
  const hasRemoval = (ledger || []).some(r => r.state === 'confirmed' && r.action === 'remove');
  const mirrorPaid = hasRemoval || reversed.size ? 0 : Number(rec.paid_full) === 1 ? total : kop(rec.paid_amount);
  const certificatePaid = certificateUses.reduce((n, item) => n + kop(item.amount), 0);
  const paidSum = Math.max(0, detailedSum, mirrorPaid) + certificatePaid;
  const qNet = qPays.reduce((n, x) => n + kop(x.amount), 0) - qRemoves.reduce((n, x) => n + kop(x.amount), 0);
  const due = Math.max(0, total - paidSum - qPays.reduce((n, x) => n + kop(x.amount), 0) + qRemoves.reduce((n, x) => n + kop(x.amount), 0));
  const payments = [
    ...paid.map(p => ({ method: p.method, methodId: p.methodId, title: p.title, amount: p.amount, status: 'confirmed', outboxId: null, kind: 'payment' })),
    ...certificateUses.map(item => ({ method: 'gift_certificate', methodId: item.id, title: item.title,
      amount: item.amount, status: 'confirmed', outboxId: null, kind: 'payment' })),
    ...q.map(x => ({ method: x.method, methodId: Number(x.methodId), title: methodTitle(x, accounts), amount: Number(x.amount),
      status: queuedStatus(x), outboxId: x.outboxId ?? null, kind: x.kind === 'pay' ? 'payment' : 'remove_payment',
      // A payment saved in the journal and not yet sent can be deleted locally.
      opId: x.opId ?? null, cancellable: x.kind === 'pay' && queuedStatus(x) === 'queued' && !!x.opId && x.outboxId != null })),
  ];
  const bonusOf = list => list.filter(x => x.method === 'loyalty_card').reduce((n, x) => n + kop(x.amount), 0);
  const bonusQueued = bonusOf(qPays) - bonusOf(qRemoves);
  const summary = {
    gross: rub(Math.max(grossSum, total)), discount: rub(lines.reduce((n, l) => n + l.discount, 0)), total: rub(total),
    breakdownIncomplete: paidSum - certificatePaid > detailedSum, paidConfirmed: rub(paidSum), paidQueued: rub(qNet), bonusSpent: rub(bonusOf(paid) + bonusQueued), due: rub(due),
  };
  if (items.some(i=>i.abonementTitle)) summary.hasAbonement = true;
  const waiting = Number(rec.attendance) === 0;
  const accountPaymentsEnabled = config.JOURNAL_ACCOUNT_PAYMENTS_ENABLED === true;
  const methods = (Array.isArray(accounts) ? accounts : []).filter(a => a && !a.is_acquiring).map(a => {
    const configurationDisabled = a.financeDisabled || !accountPaymentsEnabled;
    const unavailableReason = a.financeDisabled ? 'Способ оплаты отключён'
      : !accountPaymentsEnabled ? 'Оплата в кассу временно отключена.' : due > 0 ? null : 'Визит оплачен';
    return {
      method: 'account', id: Number(a.id), title: String(a.title || ''), cash: a.type_slug === 'cash',
      available: due > 0 && !configurationDisabled, limit: rub(due), requiresArrivalConfirmation: waiting && !configurationDisabled,
      ...(a.financeDefault ? { defaultAccount: true } : {}),
      ...(configurationDisabled ? { configurationDisabled: true } : {}),
      unavailableReason, balance: null,
    };
  });
  if (card && card.id != null) {
    // Без журнала: показание карты, из него вычитается очередь этого визита (balanceAfter).
    // С журналом (этап 3): card.ledger уже без всей очереди — лимит от него, «до оплаты» = он + очередь визита.
    const ledgerNow = card.ledger != null ? kop(card.ledger) : null;
    const balance = ledgerNow != null ? ledgerNow + bonusQueued : kop(card.balance);
    const spendable = ledgerNow != null ? ledgerNow : balance - Math.max(0, bonusQueued);
    const already = paid.filter(p => p.method === 'loyalty_card').reduce((n, p) => n + kop(p.amount), 0)
      + qPays.filter(x => x.method === 'loyalty_card').reduce((n, x) => n + kop(x.amount), 0);
    const pct = Number(card.maxRedemptionPct ?? bonusPercent);
    const cap = card.maxRedemptionPct != null || pct > 0 ? Math.floor(total * pct / 100) - already : Infinity;
    const limit = Math.max(0, Math.min(spendable, due, cap));
    methods.push({
      method: 'loyalty_card', id: Number(card.id), title: 'Бонусы', cash: false, available: limit > 0, limit: rub(limit),
      requiresArrivalConfirmation: false, unavailableReason: limit > 0 ? null : 'Нет доступных бонусов', balance: rub(balance), balanceAfter: rub(Math.max(0, ledgerNow != null ? ledgerNow : balance - bonusQueued)),
    });
  }
  return { local: true, recordId, clientName: String(rec.client?.name || ''), items, summary, payments, due: rub(due), paid, methods, pending: [], history: [], version: null };
}

function queuedOf(rows) {
  return (rows || []).flatMap(r => (Array.isArray(r.steps) ? r.steps : [])
    .filter(s => s && ['pay', 'remove_payment'].includes(s.kind) && s.state !== 'done')
    .map(s => ({ kind: s.kind, ...(s.params || {}), opId: s.opId || null, outboxId: r.id ?? null, pkgStatus: r.status, releasedAt: r.released_at || null })));
}

// Overlay `lines` (quantity, unitPrice, gross, discount %, total) priced onto services.
function priceByLines(services, lines) {
  return (Array.isArray(services) ? services : []).map(s => {
    const line = Array.isArray(lines) ? lines.find(l => Number(l.serviceId) === Number(s.id)) : null;
    const amount = Number(line?.quantity) || Number(s.amount) || 1;
    const out = { ...s, amount, cost: line?.total ?? s.cost };
    if (line?.unitPrice != null) {
      out.cost_per_unit = Number(line.unitPrice);
      out.first_cost = line.gross != null ? Number(line.gross) : Math.round(Number(line.unitPrice) * amount * 100) / 100;
      if (line.discount != null) out.discount = Number(line.discount);
    }
    return out;
  });
}

function synthesize(o) {
  return { services: priceByLines(o.services, o.lines), attendance: o.attendance ?? 0, client: o.client || {} };
}

async function cardBy(sql, args) {
  const row = await db.oneOrNone(sql, args);
  const balance = local.balance(row);
  if (balance == null || (!row.yclients_card_id && !row.local_card_at && !balance)) return null;
  const ledger = bonusLedger.isPrimary() && row.ledger_open ? balance : null;
  const level = require('../local-loyalty').levelFor(Number(row.total_spent),row.levels);
  const maxRedemptionPct = Number(level?.maxRedemptionPct ?? 30);
  return { id: row.yclients_card_id ?? row.id, balance, ledger,
    maxRedemptionPct: maxRedemptionPct >= 0 && maxRedemptionPct <= 100 ? maxRedemptionPct : 0 };
}

async function cardForClient(salonId, client) {
  if (client?.localId) return cardBy(`SELECT ${CARD_COLS} FROM clients WHERE salon_id=$1 AND id=$2`, [salonId,Number(client.localId)]);
  const phone = client?.phone;
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  digits = digits.slice(-10);
  return cardBy(`SELECT ${CARD_COLS} FROM clients
        WHERE salon_id=$1 AND right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=$2 AND yclients_card_id IS NOT NULL
        AND (SELECT count(*) FROM clients x WHERE x.salon_id=$1 AND right(regexp_replace(COALESCE(x.phone,''),'\\D','','g'),10)=$2)=1`, [salonId, digits]);
}

async function references(salonId) {
  const defaults = require('../finance-payment-defaults');
  const [accounts, settings] = await Promise.all([
    reference.getReference(salonId, 'accounts'), defaults.getVisit(salonId),
  ]);
  return { accounts: defaults.visitRules(accounts, settings) };
}

// Inputs of localOptions for an existing (positive) or queued (negative) record.
async function loadContext(salonId, recordId) {
  let record, ledger = [], queued, card = null, external = [], syncedAlias = false;
  let certificateRecordId = recordId;
  if (recordId < 0) {
    const row = await db.oneOrNone('SELECT * FROM journal_outbox WHERE salon_id=$1 AND id=$2', [salonId, -recordId]);
    if (!row || row.overlay?.kind !== 'create' || row.status === 'cancelled') m.fail('Запись не найдена.', 404);
    // Changes saved for the new record before it was sent ride on its create.
    const children = await db.any('SELECT * FROM journal_outbox WHERE salon_id=$1 AND create_outbox_id=$2 AND status = ANY($3) ORDER BY id', [salonId, -recordId, OPEN]);
    const priced = { ...row.overlay, services: priceByLines(row.overlay.services, row.overlay.lines) };
    const base = overlay.applyOverlay([], [{ ...row, overlay: priced, status: OPEN.includes(row.status) ? row.status : 'queued' }, ...children])[0];
    record = base || synthesize(row.overlay);
    queued = queuedOf([row, ...children]);
    if (row.yclients_record_id != null) {
      syncedAlias = true;
      certificateRecordId = Number(row.yclients_record_id);
      ledger = await db.any('SELECT * FROM journal_financial_transactions WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, row.yclients_record_id]);
    }
    external = await externalPayments(salonId, recordId);
    if (!row.overlay.localVisit || record.client?.localId) card = await cardForClient(salonId, record.client);
  } else {
    const row = await db.oneOrNone('SELECT raw_payload, client_id, yclients_client_id, status FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, recordId]);
    if (!row?.raw_payload) m.fail('Запись не найдена.', 404);
    const [l, open, ext] = await Promise.all([
      db.any('SELECT * FROM journal_financial_transactions WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, recordId]),
      db.any('SELECT * FROM journal_outbox WHERE salon_id=$1 AND yclients_record_id=$2 AND status = ANY($3) ORDER BY id', [salonId, recordId, OPEN]),
      externalPayments(salonId, recordId),
    ]);
    // Queued/running/failed packages of this record are laid over the mirror:
    // a queued confirm, arrival, move or cancel is already the visit's state.
    const base = { ...row.raw_payload, id: recordId,
      ...(row.status === 'deleted' ? { deleted: true } : {}),
      ...(['arrived', 'completed'].includes(row.status) ? { attendance: 1 } : {}),
      ...(['cancelled', 'no_show'].includes(row.status) ? { attendance: -1 } : {}) };
    record = overlay.applyOverlay([base], open)[0];
    if (record.client === base.client) {
      record._linkedClientId = row.client_id;
      record._linkedExternalClientId = row.yclients_client_id;
    }
    ledger = l; external = ext; queued = queuedOf(open);
    const clientId = Number(record.client?.id);
    if (record.client?.localId) card = await cardForClient(salonId,record.client);
    else if (clientId > 0) {
      card = await cardBy(`SELECT ${CARD_COLS} FROM clients WHERE salon_id=$1 AND yclients_client_id=$2 LIMIT 1`, [salonId, clientId]);
    }
  }
  const certificateUses = await certificateVisit.active(salonId, certificateRecordId);
  return { recordId, record, ledger, queued, card, external, certificateUses, ...(syncedAlias ? { syncedAlias } : {}), ...(await references(salonId)) };
}

// Inputs of localOptions for a create overlay that is not stored yet.
async function createContext(salonId, overlay) {
  const record = synthesize(overlay);
  const card = await cardForClient(salonId, record.client);
  return { recordId: null, record, ledger: [], queued: [], card, ...(await references(salonId)) };
}

async function localPaymentOptions(salonId, recordId, includePasses=false, includeUndo=includePasses, scope, certificateRights) {
  const ctx = await loadContext(salonId, recordId);
  if (scope) scope.check(m.normalizeRecord(ctx.record));
  const options = localOptions(ctx);
  if (certificateRights) {
    options.certificateAccess = certificateVisit.accessOf(certificateRights, recordId);
    if (options.certificateAccess.undo) options.savedCertificates = ctx.certificateUses;
  }
  if (includeUndo && options.summary.hasAbonement)
    options.savedAbonements = (await require('../abonements/reversal').preview(salonId,ctx)).saved;
  if (includePasses) options.abonements = (await require('../abonements/visit').preview(salonId,ctx,[],options.due)).available;
  return options;
}

module.exports = { localOptions, localPaymentOptions, loadContext, createContext, synthesize, externalPayments, OPEN };
