'use strict';
const { normalizePhoneKey } = require('./agent-gate');
const { lookup, hasCard } = require('./local-loyalty');

function pickSalonCard(cards, cardTypeId) {
  if (!Array.isArray(cards) || cardTypeId == null) return null;
  const want = String(cardTypeId);
  return cards
    .filter((c) => c && c.type && String(c.type.id) === want && c.id != null)
    .map((c) => ({ id: c.id, balance: Number(c.balance) || 0 }))
    .sort((a, b) => b.balance - a.balance)[0] || null;
}

async function readCardBalance(salon, rawPhone, read = lookup) {
  const phone = normalizePhoneKey(String(rawPhone || ''));
  if (!phone || phone.length < 10) return {status:'unavailable', reason:'no_phone'};
  try {
    const row = await read(salon.id, phone);
    if (!row) return {status:'no_client'};
    if (!hasCard(row)) return {status:'no_card'};
    return {status:'ok', balance:row.bonus_balance, cardId:row.yclients_card_id || null};
  } catch { return {status:'unavailable', reason:'db_failed'}; }
}

module.exports = { pickSalonCard, readCardBalance };
