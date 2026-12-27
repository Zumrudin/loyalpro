'use strict';

// Explicit, single-peer recovery. No scanning/backfill on startup and no
// inference from names or delivery alone. Delivery evidence also requires an
// unambiguous historical phone/client binding. Default is read-only.
const { pool } = require('../../db');

function canonicalPhone(value) {
  let p = String(value || '').replace(/\D/g, '');
  if (/^8\d{10}$/.test(p)) p = '7' + p.slice(1);
  if (/^9\d{9}$/.test(p)) p = '7' + p;
  return /^7\d{10}$/.test(p) ? p : null;
}
function confirmationPhone(text) {
  const matches = String(text || '').match(/\+?\d[\d ()-]{8,}\d/g) || [];
  return matches.length === 1 ? canonicalPhone(matches[0]) : null;
}
const refuse = code => { throw Object.assign(new Error(code), { code }); };

async function restore({ salonId, accountId, peerId, confirmationMessageId, deliveryMessageId, apply = false }, deps = {}) {
  const deliveryMode = deliveryMessageId !== undefined;
  if ((deliveryMode && confirmationMessageId !== undefined)
      || ![salonId, accountId, deliveryMode ? deliveryMessageId : confirmationMessageId].every(n => Number.isSafeInteger(n) && n > 0)
      || !/^[1-9]\d{0,14}$/.test(String(peerId))) refuse('invalid_target');
  peerId = String(peerId);
  const c = await (deps.pool || pool).connect();
  try {
    await c.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await c.query("SET LOCAL lock_timeout = '2s'");
    await c.query("SET LOCAL statement_timeout = '5s'");
    // Bound the write to one explicitly selected active account in this salon.
    const accounts = (await c.query(`SELECT id FROM messenger_accounts
      WHERE salon_id=$1 AND id=$2 AND channel='max' AND provider='gateway' AND status='active'
      ${apply ? 'FOR UPDATE' : ''}`, [salonId, accountId])).rows;
    if (accounts.length !== 1) refuse('account_not_active');
    // Concurrent gateway writers use INSERT/UPDATE: table lock prevents reverse
    // mapping races (there is no unique account/user_id constraint today).
    if (apply) {
      await c.query('LOCK TABLE gateway_contacts IN SHARE ROW EXCLUSIVE MODE');
      // Recovery is an explicit maintenance operation, never a webhook path.
      // Freeze evidence/state while checking and inserting; fail within 2s if
      // busy rather than racing a fresh number, handover, or followup.
      await c.query('LOCK TABLE chatpush_messages, clients, agent_dialogs, agent_followups IN SHARE MODE');
      if (deliveryMode) await c.query('LOCK TABLE gateway_deliveries IN SHARE MODE');
    }
    const messages = deliveryMode ? (await c.query(`SELECT d.phone, m.phone AS message_phone, m.client_id
      FROM chatpush_messages m JOIN gateway_deliveries d
        ON d.account_id=m.customer_id AND d.provider_message_id=m.external_message_id
      JOIN messenger_accounts a ON a.id=d.account_id AND a.salon_id=m.salon_id
      WHERE m.salon_id=$1 AND m.id=$2 AND m.chat_id=$3 AND m.channel='max'
        AND m.direction='outgoing' AND m.provider='gateway' AND m.customer_id=$4
        AND a.channel='max' AND a.provider='gateway' AND d.status_id IN (2,3,4)`,
    [salonId, deliveryMessageId, peerId, accountId])).rows : (await c.query(`SELECT text FROM chatpush_messages
      WHERE salon_id=$1 AND id=$2 AND chat_id=$3 AND channel='max' AND direction='incoming'
        AND provider='gateway' AND customer_id=$4`,
    [salonId, confirmationMessageId, peerId, String(accountId)])).rows;
    const phone = messages.length === 1 && (deliveryMode ? canonicalPhone(messages[0].phone) : confirmationPhone(messages[0].text));
    if (!phone) refuse('confirmation_missing_or_ambiguous');
    if (deliveryMode && messages[0].message_phone && canonicalPhone(messages[0].message_phone) !== phone) refuse('history_conflict');
    const history = (await c.query(`SELECT DISTINCT phone, client_id FROM chatpush_messages
      WHERE salon_id=$1 AND chat_id=$2 AND channel='max' AND phone IS NOT NULL AND phone<>''`,
    [salonId, peerId])).rows;
    if (!history.length || history.some(r => canonicalPhone(r.phone) !== phone)) refuse('history_conflict');
    const forms = [phone, '+' + phone, '8' + phone.slice(1), phone.slice(1)];
    const clients = (await c.query(`SELECT id FROM clients WHERE salon_id=$1 AND phone=ANY($2)`, [salonId, forms])).rows;
    if (clients.length !== 1 || !history.some(r => String(r.client_id) === String(clients[0].id))
        || history.some(r => r.client_id != null && String(r.client_id) !== String(clients[0].id))) refuse('client_conflict');
    if (deliveryMode && messages[0].client_id != null && String(messages[0].client_id) !== String(clients[0].id)) refuse('client_conflict');
    // Never introduce a phone already associated with another MAX peer.
    const peers = (await c.query(`SELECT DISTINCT chat_id FROM chatpush_messages
      WHERE salon_id=$1 AND channel='max' AND phone=ANY($2) AND COALESCE(chat_id,'')<>''`, [salonId, forms])).rows;
    if (peers.some(r => String(r.chat_id) !== peerId)) refuse('peer_conflict');
    const mappings = (await c.query(`SELECT phone,user_id FROM gateway_contacts
      WHERE account_id=$1 AND (phone=$2 OR user_id=$3)`, [accountId, phone, peerId])).rows;
    if (mappings.some(r => r.phone !== phone || String(r.user_id) !== peerId)) refuse('mapping_conflict');
    const needsMessageRepair = deliveryMode && (!messages[0].message_phone || messages[0].client_id == null);
    if (!mappings.length || needsMessageRepair) {
      // Changing the dialog key must not discard a live handover, collected
      // booking details, or queued followup. Such cases require separate review.
      const state = (await c.query(`SELECT status,dirty,collected FROM agent_dialogs
        WHERE salon_id=$1 AND dialog_key=ANY($2)`, [salonId, [peerId, phone]])).rows;
      if (state.some(r => r.status !== 'bot' || r.dirty || Object.keys(r.collected || {}).length)) refuse('dialog_requires_review');
      const followups = (await c.query(`SELECT id FROM agent_followups
        WHERE salon_id=$1 AND dialog_key=ANY($2) AND status='scheduled' LIMIT 1`, [salonId, [peerId, phone]])).rows;
      if (followups.length) refuse('followup_requires_review');
    }
    let inserted = false;
    if (apply && !mappings.length) {
      const result = await c.query(`INSERT INTO gateway_contacts(account_id,phone,user_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING account_id`, [accountId, phone, peerId]);
      if (result.rowCount !== 1) refuse('mapping_changed');
      inserted = true;
    }
    let updated = 0;
    if (apply && needsMessageRepair) {
      const result = await c.query(`UPDATE chatpush_messages SET phone=$5,client_id=$6
        WHERE salon_id=$1 AND id=$2 AND customer_id=$3 AND chat_id=$4
          AND channel='max' AND provider='gateway' AND direction='outgoing'`,
      [salonId, deliveryMessageId, accountId, peerId, phone, clients[0].id]);
      if (result.rowCount !== 1) refuse('mapping_changed');
      updated = result.rowCount;
    }
    await c.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { eligible: true, mode: apply ? 'apply' : 'dry_run', alreadyPresent: !!mappings.length, inserted,
      ...(deliveryMode ? { messagesToRepair: needsMessageRepair ? 1 : 0, updated } : {}) };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}
module.exports = { restore, canonicalPhone, confirmationPhone };
