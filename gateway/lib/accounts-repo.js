'use strict';
// ============================================================
// Accounts repo — строки messenger_accounts (provider='gateway') и кэш
// «номер → user_id» (gateway_contacts). Таблицы общие с бэкендом, создаёт их
// backend/migrations.js; шлюз только читает/обновляет СВОИ строки.
// Телефоны в gateway_contacts — канонические (7XXXXXXXXXX, mapper.normalizePhone),
// нормализацию делает вызывающий; иначе кэш дублировал бы записи.
// ============================================================
const { db, pool } = require('../db');

async function get(id) {
  return db.oneOrNone(`SELECT * FROM messenger_accounts WHERE id=$1 AND provider='gateway'`, [id]);
}

async function getActiveForSalon(id, salonId) {
  return db.oneOrNone(`SELECT auth_state, channel FROM messenger_accounts
    WHERE id=$1 AND salon_id=$2 AND provider='gateway' AND status='active'`, [id, salonId]);
}

// 'pending' — аккаунт заведён из админки, но канал на него ещё не переключён
// (переключается бэкендом по auth_state='ready'): клиент поднимать надо, иначе
// авторизацию нечем вести. Отправки идут только через 'active' (byToken).
async function listActive() {
  return db.any(`SELECT * FROM messenger_accounts WHERE provider='gateway' AND channel IN ('tdlib','whatsapp','max') AND status IN ('active','pending') ORDER BY id`);
}

async function byToken(token) {
  return db.oneOrNone(`SELECT * FROM messenger_accounts WHERE provider='gateway' AND token=$1 AND status='active'`, [token]);
}

async function setAuth(id, authState, { error = null, phone, displayName } = {}) {
  await db.query(
    `UPDATE messenger_accounts
        SET auth_state=$2, auth_error=$3,
            phone=COALESCE($4, phone), display_name=COALESCE($5, display_name), updated_at=NOW()
      WHERE id=$1 AND provider='gateway'`,
    [id, authState, error, phone || null, displayName || null]);
}

async function contactUserId(accountId, phone) {
  const r = await db.oneOrNone(`SELECT user_id FROM gateway_contacts WHERE account_id=$1 AND phone=$2`, [accountId, phone]);
  return r ? Number(r.user_id) : null;
}

async function rememberContact(accountId, phone, userId) {
  await db.query(
    `INSERT INTO gateway_contacts (account_id, phone, user_id) VALUES ($1,$2,$3)
     ON CONFLICT (account_id, phone) DO UPDATE SET user_id=EXCLUDED.user_id`,
    [accountId, phone, userId]);
}

// Пачка пар «номер → user_id» одним запросом: контакты WhatsApp при первичной
// синхронизации приходят сотнями. Дубль номера в одном INSERT … ON CONFLICT DO
// UPDATE Postgres отвергает («cannot affect row a second time») — схлопываем,
// побеждает последняя пара.
const CONTACTS_BATCH = 500;
async function rememberContacts(accountId, pairs) {
  const byPhone = new Map();
  for (const p of pairs || []) if (p && p.phone && p.userId != null && p.userId !== '') byPhone.set(p.phone, p.userId);
  const list = [...byPhone];
  for (let i = 0; i < list.length; i += CONTACTS_BATCH) {
    const chunk = list.slice(i, i + CONTACTS_BATCH);
    const params = [accountId];
    const values = chunk.map(([phone, userId]) => { params.push(phone, userId); return `($1,$${params.length - 1},$${params.length})`; });
    await db.query(
      `INSERT INTO gateway_contacts (account_id, phone, user_id) VALUES ${values.join(',')}
       ON CONFLICT (account_id, phone) DO UPDATE SET user_id=EXCLUDED.user_id`,
      params);
  }
}

// WhatsApp: LID → телефон (user_id хранит числовую часть LID, см. миграцию).
async function phoneByLid(accountId, lid) {
  if (!lid) return null;
  const r = await db.oneOrNone(`SELECT phone FROM gateway_contacts WHERE account_id=$1 AND user_id=$2`, [accountId, lid]);
  return r ? r.phone : null;
}

// MAX: user_id = id пользователя MAX (тот же столбец, что LID у WhatsApp).
async function phoneByUserId(accountId, userId) {
  if (!userId) return null;
  const rows = await db.any(`SELECT phone FROM gateway_contacts WHERE account_id=$1 AND user_id=$2`, [accountId, userId]);
  return rows.length === 1 ? rows[0].phone : null;
}

// Only call after MAX confirmed a phone lookup. Never overwrite either side of
// an existing binding. The short table lock also serializes legacy writers.
async function confirmMaxContact(salonId, accountId, phone, userId) {
  if (!Number.isSafeInteger(salonId) || salonId <= 0 || !/^\d{10,15}$/.test(phone)
      || !/^[1-9]\d{0,14}$/.test(userId)) return false;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL lock_timeout = '1s'");
    await c.query("SET LOCAL statement_timeout = '3s'");
    const account = await c.query(`SELECT id FROM messenger_accounts
      WHERE salon_id=$1 AND id=$2 AND provider='gateway' AND channel='max' AND status='active' FOR SHARE`, [salonId, accountId]);
    if (account.rows.length !== 1) { await c.query('ROLLBACK'); return false; }
    await c.query('LOCK TABLE gateway_contacts IN SHARE ROW EXCLUSIVE MODE');
    const existing = await c.query(`SELECT phone,user_id FROM gateway_contacts
      WHERE account_id=$1 AND (phone=$2 OR user_id=$3)`, [accountId, phone, userId]);
    if (existing.rows.some(r => r.phone !== phone || String(r.user_id) !== userId)) {
      await c.query('ROLLBACK'); return false;
    }
    const forms = /^7\d{10}$/.test(phone)
      ? [phone, '+' + phone, '8' + phone.slice(1), phone.slice(1)] : [phone, '+' + phone];
    const history = await c.query(`SELECT phone,chat_id FROM chatpush_messages
      WHERE salon_id=$1 AND channel='max' AND NULLIF(phone,'') IS NOT NULL
        AND (chat_id=$2 OR phone=ANY($3))`, [salonId, userId, forms]);
    if (history.rows.some(r => !forms.includes(r.phone) || String(r.chat_id) !== userId)) {
      await c.query('ROLLBACK'); return false;
    }
    if (!existing.rows.length) {
      const state = await c.query(`SELECT 1 FROM agent_dialogs
        WHERE salon_id=$1 AND dialog_key=ANY($2) AND (status IS DISTINCT FROM 'bot'
          OR dirty OR COALESCE(collected,'{}'::jsonb)<>'{}'::jsonb)
        UNION ALL SELECT 1 FROM agent_followups
        WHERE salon_id=$1 AND dialog_key=ANY($2) AND status='scheduled' LIMIT 1`, [salonId, [userId, phone]]);
      if (state.rows.length) { await c.query('ROLLBACK'); return false; }
    }
    await c.query(`INSERT INTO gateway_contacts(account_id,phone,user_id)
      SELECT id,$3,$4 FROM messenger_accounts WHERE salon_id=$1 AND id=$2
      ON CONFLICT DO NOTHING`, [salonId, accountId, phone, userId]);
    await c.query('COMMIT');
    return true;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

module.exports = { get, getActiveForSalon, listActive, byToken, setAuth, contactUserId, rememberContact, rememberContacts, phoneByLid, phoneByUserId, confirmMaxContact, CONTACTS_BATCH };
