'use strict';

const { clientPhoneVariants } = require('../utils/client-phone');
const { pickTier } = require('./reminders/tiers');

const local = require('./local-balance');
function checked(row) {
  if (!row) return null;
  const available = local.balance(row);
  if (available == null) throw new Error('Balance requires review');
  return {...row, base:row.bonus_balance, bonus_balance:available};
}

const fields = `id,phone,yclients_card_id,yclients_card_number,local_card_at,${local.columns}`;

async function lookup(salonId, phone, q = require('../db').db.query, lock = false) {
  const variants = clientPhoneVariants(phone);
  if (!variants.length) throw new Error('Invalid contact');
  const { rows } = await q(`SELECT ${fields} FROM clients WHERE salon_id=$1
    AND (regexp_replace(phone,'[^0-9]','','g')=$2 OR
      (ltrim(phone) NOT LIKE '+%' AND regexp_replace(phone,'[^0-9]','','g')=ANY($3::text[]))) LIMIT 2${lock ? ' FOR UPDATE' : ''}`, [salonId, variants[0], variants.slice(1)]);
  if (rows.length > 1) throw new Error('Ambiguous profile');
  return checked(rows[0]);
}

const hasCard = row => !!(row && (row.local_card_at || row.yclients_card_id || row.bonus_balance > 0));

function levelFor(spent, levels) {
  if (!Array.isArray(levels) || !levels.length) return null;
  const sorted = [...levels].sort((a,b) => b.minSpent - a.minSpent);
  return sorted.find(l => spent >= l.minSpent) || sorted[sorted.length - 1];
}

async function enabled(q, salonId) {
  return (await q('SELECT bonuses_enabled FROM loyalty_settings WHERE salon_id=$1', [salonId])).rows[0]?.bonuses_enabled !== false;
}

async function lockClient(q, salonId, clientId) {
  // Read movements in a fresh statement after waiting for concurrent writers.
  await q('SELECT id FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salonId,clientId]);
  return checked((await q(`SELECT ${fields},total_spent FROM clients WHERE salon_id=$1 AND id=$2`,
    [salonId,clientId])).rows[0]);
}

async function credit(q, salonId, row, amount, title) {
  if (amount <= 0) throw new Error('Invalid credit');
  return post(q, salonId, row, amount, title);
}

// Caller owns the transaction, client lock and unique business event.
async function post(q, salonId, row, amount, title) {
  if (!Number.isSafeInteger(amount) || !amount || row.bonus_balance + amount < 0) throw new Error('Invalid bonus');
  const expected = (row.base ?? row.bonus_balance) + amount;
  const { rows: [txn] } = await q(`INSERT INTO loyalty_card_transactions
    (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,txn_date,created_at)
    VALUES ($1,$2,$3,$7,$4,$5,$6,NOW(),NOW()) RETURNING *`,
  [salonId, row.id, row.yclients_card_id, amount, row.bonus_balance + amount, title, amount > 0 ? 'accrual' : 'redemption']);
  await q('UPDATE clients SET bonus_balance=$3,updated_at=NOW() WHERE salon_id=$1 AND id=$2',
    [salonId, row.id, expected]);
  const posted = await require('./finance-ops').recordLoyaltyTxn(txn, {origin:'loyalpro', kind:amount > 0 ? 'bonus_accrual' : 'bonus_adjustment'}, {q});
  const result = await q('SELECT bonus_balance FROM clients WHERE salon_id=$1 AND id=$2', [salonId,row.id]);
  if (!posted || result.rows[0]?.bonus_balance !== expected) throw new Error('Bonus posting mismatch');
}

async function reminder(salonId, clientId, tiers, dry = false) {
  const none = {balanceBefore:null, tier:'no_bonus', accrued:0, txnOk:null};
  if (!clientId) return none;
  try {
    return await require('../db').withTransaction(async tx => {
      const q = tx.query.bind(tx);
      const row = await lockClient(q,salonId,clientId);
      if (!hasCard(row)) return none;
      const tier = pickTier(row.bonus_balance, tiers);
      const accrued = tier.action === 'accrue' ? tier.amount : 0;
      if (accrued && !await enabled(q,salonId)) return none;
      if (accrued && !dry) await credit(q, salonId, row, accrued, 'Бонусы по напоминанию');
      return {balanceBefore: row.bonus_balance, tier:tier.action, accrued, txnOk: accrued && !dry ? true : null};
    });
  } catch { return {...none, txnOk:false}; }
}

// Lock before checking both historical birthday sources. A retry in another
// process sees the committed posting in the next statement.
async function birthday(tx, salonId, clientId, amount) {
  const q = tx.query.bind(tx);
  const params = [salonId, clientId];
  const locked = await q('SELECT id FROM clients WHERE salon_id=$1 AND id=$2 FOR UPDATE', params);
  if (!locked.rows.length || !await enabled(q,salonId)) return false;
  if (await birthdayPosted(q,salonId,clientId)) return false;
  const row = checked((await q(`SELECT ${fields} FROM clients WHERE salon_id=$1 AND id=$2`, params)).rows[0]);
  await credit(q,salonId,row,amount,birthdayTitle);
  return true;
}

const birthdayTitle = '🎂 Подарок на день рождения';
async function birthdayPosted(q, salonId, clientId) {
  const prior = await q(`SELECT 1 FROM bonus_transactions
      WHERE salon_id=$1 AND client_id=$2 AND type='birthday'
        AND date_trunc('year',created_at AT TIME ZONE 'Europe/Moscow')=date_trunc('year',now() AT TIME ZONE 'Europe/Moscow')
    UNION ALL SELECT 1 FROM loyalty_card_transactions
      WHERE salon_id=$1 AND client_id=$2 AND title=$3
        AND date_trunc('year',created_at AT TIME ZONE 'Europe/Moscow')=date_trunc('year',now() AT TIME ZONE 'Europe/Moscow')
    LIMIT 1`, [salonId,clientId,birthdayTitle]);
  return prior.rows.length > 0;
}

module.exports = { birthdayTitle, birthdayPosted, enabled, levelFor, lockClient, post, lookup, hasCard, credit, reminder, birthday };
