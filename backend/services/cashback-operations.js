'use strict';

// All paths lock the salon's record only for local decisions and postings.
// The card API has no idempotency key. Only the inserter of a committed
// "sending" row may call it. A replay can complete local work, never resend.
const { pool, db } = require('../db');
const { ycAccrueCard } = require('./yclients');
const finance = require('./finance-ops');
const bonusLedger = require('./bonus-ledger');
const { createLogger } = require('../logger');
const logger = createLogger('Sync');

const latestSql = `SELECT * FROM cashback_operations WHERE salon_id=$1 AND yclients_record_id=$2
  ORDER BY cycle DESC,kind DESC LIMIT 1`;
const key = op => [op.salon_id, op.yclients_record_id, op.cycle, op.kind];
const whereKey = 'salon_id=$1 AND yclients_record_id=$2 AND cycle=$3 AND kind=$4';
const review = (state = 'review') => ({ reviewRequired: true, state });
const one = async (q, sql, args) => (await q(sql, args)).rows[0];
function eventAt(value) {
  if (!value) return null;
  const text = String(value).trim();
  const ms = Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(text) ? text + '+03:00' : text);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function stale(op, data) {
  const event = eventAt(data?.last_change_date);
  if (!op) return false;
  if (event && op.event_at) return event < op.event_at;
  return !!(op.kind === 'accrual' && op.cycle > 1 && data?.visit_id && op.visit_id && String(data.visit_id) !== String(op.visit_id));
}

async function transaction(fn) {
  const pg = await pool.connect();
  const q = pg.query.bind(pg);
  try {
    await q('BEGIN');
    const result = await fn(q);
    await q('COMMIT');
    return result;
  } catch (error) {
    await q('ROLLBACK').catch(() => {});
    throw error;
  } finally { pg.release(); }
}

async function insert(q, rec, args, source) {
  return one(q, `INSERT INTO cashback_operations
    (salon_id,yclients_record_id,cycle,kind,client_id,amount,state,loyalty_txn_id,
     source_client_id,source_loyalty_txn_id,source_amount,channel,yclients_card_id,
     provider_company_id,visit_id,event_at,paid_amount,cashback_pct,level_key,count_visit)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
    ON CONFLICT (salon_id,yclients_record_id,cycle,kind) DO NOTHING RETURNING *`,
  [rec.salon_id, rec.yclients_record_id, (source?.cycle || 0) + (args.kind === 'accrual' ? 1 : 0),
    args.kind, args.clientId, args.amount, args.state, args.txnId || null,
    source?.client_id, source?.loyalty_txn_id, source?.amount, args.channel, args.cardId,
    args.companyId, args.visitId, args.eventAt, args.paid || 0, args.pct, args.levelKey, !!args.countVisit]);
}

// Historical rows are evidence, not permission to send. Only a single matching
// local posting can establish the original recipient for an old cancellation.
async function history(q, rec, backfillBefore) {
  const legacy = await one(q, `SELECT * FROM finances_log WHERE salon_id=$1 AND yclients_record_id=$2`,
    [rec.salon_id, rec.yclients_record_id]);
  const rows = (await q(`SELECT t.* FROM loyalty_card_transactions t
    JOIN clients c ON c.salon_id=t.salon_id AND c.id=t.client_id
    WHERE t.salon_id=$1 AND t.record_id=$2 AND t.amount<>0 ORDER BY t.id LIMIT 2`,
  [rec.salon_id, rec.id])).rows;
  const amount = Number(legacy?.cashback_amount ?? rec.bonus_accrued);
  if (!legacy && !rec.bonus_processed && !amount && !rows.some(t => Number(t.amount) > 0)) return null;
  if (backfillBefore && legacy && !legacy.processed && amount === 0 && !rows.length &&
      !rec.bonus_processed && legacy.created_at < backfillBefore && legacy.event_status === 'create') return null;
  const txn = rows[0];
  if (!(amount > 0) || rows.length !== 1 || Number(txn.amount) !== amount ||
      txn.type !== 'accrual' || (legacy && (!legacy.processed || legacy.client_id !== txn.client_id)) ||
      (legacy?.card_id && String(legacy.card_id) !== String(txn.yclients_card_id))) {
    if (amount === 0 && !rows.length && !['backfill_claim'].includes(legacy?.event_status)) return { state: 'rejected' };
    return { state: 'review' };
  }
  return insert(q, rec, { clientId: txn.client_id, cardId: txn.yclients_card_id, amount,
    kind: 'accrual', channel: legacy ? 'card' : 'local', state: 'confirmed', txnId: txn.id,
    paid: legacy?.paid_amount, pct: legacy?.cashback_pct || rec.cashback_pct });
}

async function post(q, rec, op) {
  const reverse = op.kind === 'reversal';
  const client = await one(q, 'SELECT * FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE',
    [op.salon_id, op.client_id]);
  if (!client || (op.channel !== 'local' && String(client.yclients_card_id) !== String(op.yclients_card_id)) ||
      (reverse && Number(client.bonus_balance) < -Number(op.amount))) {
    await q(`UPDATE cashback_operations SET state='review',updated_at=NOW() WHERE ${whereKey}`, key(op));
    return review();
  }
  const countVisit = op.count_visit && !rec.cashback_counters_imported;
  const updated = await one(q, `UPDATE clients SET bonus_balance=bonus_balance+$1::numeric,
    total_spent=total_spent+$2, visits_count=visits_count+$3, loyalty_level=COALESCE($4,loyalty_level),
    last_visit_at=COALESCE($5,last_visit_at),
    yclients_card_balance=CASE WHEN $6 THEN COALESCE(yclients_card_balance,bonus_balance)+$1::numeric
      ELSE yclients_card_balance END,updated_at=NOW()
    WHERE salon_id=$7 AND id=$8 RETURNING bonus_balance`,
  [op.amount, countVisit ? op.paid_amount : 0, countVisit ? 1 : 0, op.level_key,
    countVisit ? rec.visit_datetime : null, op.channel !== 'local', op.salon_id, op.client_id]);
  const title = reverse ? `Отмена кэшбэка за визит #${op.yclients_record_id}`
    : `Кэшбэк ${op.cashback_pct || 0}% за визит #${op.yclients_record_id}`;
  const txn = await one(q, `INSERT INTO loyalty_card_transactions
    (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW()) RETURNING *`,
  [op.salon_id, op.client_id, op.yclients_card_id, reverse ? 'redemption' : 'accrual',
    op.amount, updated.bonus_balance, title, rec.id]);
  await q(`UPDATE cashback_operations SET state='confirmed',loyalty_txn_id=$5,updated_at=NOW()
    WHERE ${whereKey}`, [...key(op), txn.id]);
  await q(`UPDATE records SET bonus_processed=$1,bonus_accrued=$2::numeric,cashback_pct=$3
    WHERE salon_id=$4 AND id=$5`, [!reverse, reverse ? 0 : op.amount, reverse ? 0 : op.cashback_pct, op.salon_id, rec.id]);
  await finance.recordLoyaltyTxn(txn, { origin: op.channel === 'observed' ? 'yclients' : 'loyalpro',
    kind: reverse ? 'bonus_adjustment' : 'bonus_accrual', cashback: true }, { q });
  if (reverse) await q(`UPDATE cashback_operations SET reversal_requested=false,updated_at=NOW()
    WHERE salon_id=$1 AND yclients_record_id=$2 AND cycle=$3 AND kind='accrual' AND reversal_requested`,
  [op.salon_id, op.yclients_record_id, op.cycle]);
  logger.info(reverse ? 'loyalty_reverted' : 'loyalty_accrued');
  return { state: 'confirmed', amount: Number(op.amount), reviewRequired: op.reversal_requested };
}

async function locked(q, salonId, recordId) {
  const rec = await one(q, 'SELECT * FROM records WHERE salon_id=$1 AND yclients_record_id=$2 FOR UPDATE',
    [salonId, recordId]);
  const op = await one(q, latestSql + ' FOR UPDATE', [salonId, recordId]);
  return { rec, op };
}

async function recover(salonId, recordId) {
  return transaction(async q => {
    const { rec, op } = await locked(q, salonId, recordId);
    if (!rec || !op) return review();
    if (op.state === 'external_confirmed') return post(q, rec, op);
    return op.state === 'confirmed' && !op.reversal_requested ? { state: op.state } : review(op.state);
  });
}

async function reserve(q, salon, recordId, request) {
  const { rec, op } = await locked(q, salon.id, recordId);
  if (!rec || (request.localId && rec.id !== request.localId)) return review();
  if (request.backfillBefore && op) {
    return op.state === 'confirmed' ? { state: 'duplicate' } : review(op.state);
  }
  if (stale(op, request.data)) return { state: 'stale' };
  let prev = op || await history(q, rec, request.backfillBefore);
  if (prev?.state === 'external_confirmed') {
    const result = await post(q, rec, prev);
    if (result.reviewRequired || request.kind === prev.kind) return result;
    prev = await one(q, latestSql, [salon.id, recordId]);
  }
  const reverse = request.kind === 'reversal';
  if (prev && prev.state !== 'confirmed') {
    if (prev.state === 'rejected') return { state: 'rejected' };
    if (reverse && prev.kind === 'accrual') {
      await q(`UPDATE cashback_operations SET reversal_requested=true,updated_at=NOW() WHERE ${whereKey}`, key(prev));
    }
    return review(prev.state);
  }
  if (reverse && prev?.cycle > 1 && !eventAt(request.data?.last_change_date) && !request.data?.visit_id &&
      !prev.reversal_requested && !['cancelled','deleted'].includes(rec.status)) return review();
  if (reverse && (!prev || prev.kind === 'reversal')) return { state: 'duplicate' };
  if (!reverse && prev?.kind === 'accrual') return prev.reversal_requested ? review() : { state: 'duplicate' };
  const event = eventAt(request.data?.last_change_date);
  const visit = request.data?.visit_id || null;
  if (prev && !reverse) {
    if (-Number(prev.amount) !== Number(prev.source_amount)) return review();
    const fresh = event && prev.event_at && event > prev.event_at;
    const differentVisit = visit && prev.visit_id && String(visit) !== String(prev.visit_id);
    const seenVisit = !fresh && differentVisit && await one(q, `SELECT 1 FROM cashback_operations
      WHERE salon_id=$1 AND yclients_record_id=$2 AND visit_id=$3 LIMIT 1`, [salon.id, recordId, visit]);
    if (request.data?.paid_full !== 1 || (!fresh && !differentVisit) || seenVisit || request.channel === 'observed') {
      return { state: 'stale' };
    }
  }
  const clientId = reverse ? prev.client_id : request.clientId;
  if (!reverse && await one(q, `SELECT 1 FROM loyalty_card_transactions t
    WHERE t.salon_id=$1 AND t.record_id=$2 AND t.client_id=$3 AND t.amount<0
      AND NOT EXISTS (SELECT 1 FROM cashback_operations co WHERE co.salon_id=t.salon_id AND co.loyalty_txn_id=t.id)
    LIMIT 1`, [salon.id, rec.id, clientId])) return { state: 'rejected' };
  if (!reverse && (rec.client_id !== clientId || ['cancelled','deleted'].includes(rec.status))) return review();
  const client = await one(q, 'SELECT * FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salon.id, clientId]);
  const channel = reverse ? prev.channel : request.channel;
  const cardId = reverse ? prev.yclients_card_id : request.cardId;
  const amount = reverse ? -Math.min(Number(prev.amount), Math.max(0, Number(client?.bonus_balance || 0))) : request.amount;
  const blocked = !client || (channel !== 'local' && (!cardId || String(client.yclients_card_id) !== String(cardId))) ||
    (reverse && (channel === 'observed' || !amount || (prev.provider_company_id && String(salon.yclients_company_id) !== prev.provider_company_id)));
  const state = blocked ? 'review' : channel === 'card' ? 'sending' : 'pending';
  const claimed = await insert(q, rec, { ...request, state, channel, clientId, cardId,
    amount: amount || -Number(prev.amount), companyId: salon.yclients_company_id,
    visitId: visit || prev?.visit_id, eventAt: event || prev?.event_at,
    countVisit: !prev && request.countVisit }, prev);
  if (!claimed) return { state: 'duplicate' };
  if (blocked) return review();
  if (channel === 'card') return { send: claimed };
  return post(q, rec, claimed);
}

async function apply(salon, recordId, request) {
  const result = await transaction(q => reserve(q, salon, recordId, request));
  if (!result.send) return result;
  const op = result.send;
  const reverse = op.kind === 'reversal';
  const title = reverse ? `Отмена кэшбэка по записи #${recordId}` : `Кэшбэк ${op.cashback_pct}% за визит #${recordId}`;
  let state;
  try {
    const response = await ycAccrueCard(salon, op.yclients_card_id, Number(op.amount), title);
    const partial = response?.amount != null && Number(response.amount) !== Number(op.amount);
    state = partial || response?.success === false ? 'review' : 'external_confirmed';
  } catch (_) {
    state = 'unknown';
    logger.error(reverse ? 'loyalty_revert_card_review' : 'loyalty_accrual_review');
  }
  const saved = await db.query(`UPDATE cashback_operations SET state=$5,updated_at=NOW()
    WHERE ${whereKey} AND state='sending' RETURNING state`, [...key(op), state]);
  if (!saved.rowCount || state !== 'external_confirmed') return review(state);
  return recover(salon.id, recordId);
}

// Use the same short record lock as the event and manual import paths. The
// provider read has already completed. Re-read balances under the client lock.
async function observe(salon, data, status, clientId, card, version) {
  const recordId = data.record_id || data.record?.id;
  return transaction(async q => {
    await q('SELECT pg_advisory_xact_lock($1,hashtext($2))', [salon.id, String(recordId)]);
    const { rec, op: existing } = await locked(q, salon.id, recordId);
    if (!rec || rec.client_id !== clientId) return review();
    const op = existing || await history(q, rec);
    if (stale(op, data)) return { state: 'stale' };
    if (op && op.state !== 'confirmed') return review(op.state);
    if (op?.reversal_requested) return { reverse: true, state: op.state };
    const client = await one(q, 'SELECT *,xmin::text AS version FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salon.id, clientId]);
    if (client?.version !== version) return { state: 'stale' };
    if (!client || String(client.yclients_card_id) !== String(card.id)) return review();
    if (card.balance == null) return review();
    const balance = Number(card.balance);
    const delta = Math.round((balance - bonusLedger.cardBase(client)) * 100) / 100;
    if (!Number.isFinite(delta)) return review();
    if (Math.abs(delta) < 1) return { state: 'unchanged' };
    // The provider may still show the balance preceding our confirmed write.
    // That snapshot alone cannot establish that the visit was paid with bonuses.
    if (op && delta === -Number(op.amount)) return review();
    if (status === 'create' && delta > 0) {
      if (op) return { state: 'duplicate' };
      const services = rec.raw_payload?.services || [];
      if (services.some(s => Number(s.discount) > 0 || Number(s.cost_to_pay ?? s.cost) < Number(s.cost))) return review();
      return reserve(q, salon, recordId, { kind: 'accrual', channel: 'observed', data, clientId,
        cardId: card.id, amount: delta, localId: rec.id });
    }
    const duplicate = await one(q, `SELECT id FROM loyalty_card_transactions
      WHERE salon_id=$1 AND client_id=$2 AND record_id=$3 AND amount=$4
        AND ($5='delete' OR title=$6) LIMIT 1`,
    [salon.id, clientId, rec.id, delta, status, `Списание бонусов при оплате визита #${recordId}`]);
    if (!duplicate) {
      await bonusLedger.setCardReading(clientId, balance, { openingFirst: true, q, salonId: salon.id });
      const title = status === 'create' ? `Списание бонусов при оплате визита #${recordId}`
        : delta > 0 ? `Возврат бонусов при отмене оплаты визита #${recordId}` : `Списание бонусов при отмене визита #${recordId}`;
      const txn = await one(q, `INSERT INTO loyalty_card_transactions
        (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW()) RETURNING *`,
      [salon.id, clientId, card.id, delta < 0 ? 'redemption' : 'accrual', delta, balance, title, rec.id]);
      await finance.recordLoyaltyTxn(txn, { origin: 'yclients' }, { q });
    }
    const reverse = status === 'create' && delta < 0;
    if (reverse && op?.kind === 'accrual') {
      // A crash between committing this debit and starting the reversal must
      // not turn a replay into an apparently harmless zero card delta.
      await q(`UPDATE cashback_operations SET reversal_requested=true,updated_at=NOW() WHERE ${whereKey}`, key(op));
    }
    return { state: 'confirmed', reverse };
  });
}

// Never overwrite a pending card movement with a snapshot taken in flight.
async function needsReview(salonId, clientId) {
  return !!await db.oneOrNone(`SELECT 1 FROM cashback_operations WHERE salon_id=$1 AND client_id=$2
    AND (state NOT IN ('confirmed','rejected') OR reversal_requested) LIMIT 1`, [salonId, clientId]);
}

// The card response can predate an accrual committed during the network read.
// Use PostgreSQL's row version without converting timestamps through JS.
async function cardVersion(salonId, clientId) {
  const row = await db.oneOrNone('SELECT xmin::text AS version FROM clients WHERE salon_id=$1 AND id=$2',
    [salonId, clientId]);
  return row?.version;
}

async function saveReading(salonId, clientId, version, card, levelKey) {
  if (version == null || card.balance == null || !Number.isFinite(Number(card.balance))) return false;
  return transaction(async q => {
    const current = await one(q, `SELECT xmin::text AS version, yclients_card_id, yclients_card_balance, bonus_balance
      FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE`,
      [salonId, clientId]);
    if (current?.version !== version || await one(q, `SELECT 1 FROM cashback_operations WHERE salon_id=$1 AND client_id=$2
      AND (state NOT IN ('confirmed','rejected') OR reversal_requested) LIMIT 1`, [salonId, clientId])) return false;
    const delta = Math.round((Number(card.balance) - bonusLedger.cardBase(current)) * 100) / 100;
    if (delta && String(current.yclients_card_id) === String(card.id)) {
      const latest = await one(q, `SELECT amount FROM cashback_operations
        WHERE salon_id=$1 AND client_id=$2 AND yclients_card_id=$3 AND state='confirmed'
        ORDER BY loyalty_txn_id DESC LIMIT 1`, [salonId, clientId, card.id]);
      if (latest && delta === -Number(latest.amount)) {
        logger.warn('loyalty_ambiguous_card_reading');
        return false;
      }
    }
    await q(`UPDATE clients SET yclients_card_id=$1,yclients_card_number=COALESCE($2,yclients_card_number),
      loyalty_level=COALESCE($3,loyalty_level),updated_at=NOW() WHERE salon_id=$4 AND id=$5`,
    [card.id, card.number || card.loyalty_card_number || null, levelKey || null, salonId, clientId]);
    await bonusLedger.setCardReading(clientId, Number(card.balance), { q, salonId });
    return true;
  });
}

module.exports = { apply, recover, observe, latestSql, needsReview, cardVersion, saveReading, stale };
