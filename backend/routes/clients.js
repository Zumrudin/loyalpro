const router = require('express').Router();
const { pool, db } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { clientPhoneVariants } = require('../utils/client-phone');
const profile = require('../services/client-profile');
const { JournalError } = require('../services/journal/model');
const paperFolders = require('../services/paper-folders');
const finOps = require('../services/finance-ops');
const { buildClientsQuery } = require('../clients-query');
const { ycGet, ycGetCardTransactions, ycWebSessions } = require('../services/yclients');
const { getLoyaltySettings, runSync, sleep, linkClientCard } = require('../services/loyalty');


// ── Clients ──────────────────────────────────────────────────
router.get('/', auth, async (req, res) => {
  try {
    const page  = parseInt(req.query.page  || 1);
    const limit = parseInt(req.query.limit || 50);
    const offset = (page - 1) * limit;
    const { orderCol, orderDir, whereSql, params, nextIdx } =
      buildClientsQuery(req.query, req.user.salonId);

    const total = (await db.one(`SELECT COUNT(*) FROM clients c WHERE ${whereSql}`, params)).count;
    const clients = await db.any(
      `SELECT * FROM clients c WHERE ${whereSql}
       ORDER BY ${orderCol} ${orderDir} NULLS LAST
       LIMIT $${nextIdx} OFFSET $${nextIdx + 1}`,
      [...params, limit, offset]
    );
    for (const client of clients) delete client.local_profile;
    res.json({ clients, total: parseInt(total), page });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

// Read-only lookup. Keep the phone out of URLs and never guess between duplicates.
router.post('/resolve-phone', auth, requireRole('owner', 'admin'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const variants = clientPhoneVariants(req.body?.phone);
  if (!variants.length) return res.status(400).json({ error: 'Проверьте номер телефона.' });
  try {
    const matches = await db.any(
      `SELECT id FROM clients WHERE salon_id = $1
         AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY($2::text[]) LIMIT 2`,
      [req.user.salonId, variants]
    );
    res.json({ clientId: matches.length === 1 ? matches[0].id : null });
  } catch {
    res.status(503).json({ error: 'Не удалось найти карточку клиента.' });
  }
});

router.get('/:id/visit-history', auth, requireRole('owner', 'admin'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const history = require('../services/client-visit-history');
    res.json(await history.load(req.user, req.params.id, req.query.page, req.query.recordId));
  } catch (e) {
    if (e instanceof JournalError) return res.status(e.status).json({ error: e.message });
    res.status(503).json({ error: 'Не удалось загрузить историю посещений.' });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    const client = await db.oneOrNone(
      'SELECT * FROM clients WHERE id=$1 AND salon_id=$2',
      [req.params.id, req.user.salonId]
    );
    if (!client) return res.status(404).json({ error: 'Клиент не найден' });
    const history = await db.any(
      `SELECT id,
              COALESCE(txn_date, created_at) as created_at,
              amount, title as description, type, balance_after, 'card' as source
       FROM loyalty_card_transactions WHERE client_id=$1 AND salon_id=$2
       UNION ALL
       SELECT id, created_at, amount, description, type, balance_after, 'manual' as source
       FROM bonus_transactions WHERE client_id=$1 AND salon_id=$2 AND description NOT LIKE '%импорт%'
       ORDER BY created_at DESC LIMIT 50`,
      [req.params.id, req.user.salonId]
    );
    const records = await db.any(
      'SELECT * FROM records WHERE client_id=$1 AND salon_id=$2 ORDER BY visit_date DESC LIMIT 20',
      [req.params.id, req.user.salonId]
    );
    delete client.local_profile;
    client.paper_folder = await paperFolders.get(req.user.salonId, client.id);
    res.json({ client, history, records, profilePermissions: await profile.permissions(req.user) });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

router.patch('/:id/profile', auth, requireRole('owner','admin','admin_cashier'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({error:'Некорректный клиент'});
  try {
    res.json(await profile.update(req.user, id, req.body));
  } catch (e) {
    res.status(e instanceof JournalError ? e.status : 500).json({error:e instanceof JournalError ? e.message : 'Не удалось сохранить карточку'});
  }
});

router.patch('/:id/paper-folder', auth, requireRole('owner', 'admin', 'admin_cashier'), async (req, res) => {
  if (req.user.role === 'admin_cashier' &&
      (Object.keys(req.body || {}).length !== 1 || typeof req.body.prepared !== 'boolean')) {
    return res.status(403).json({ error: 'Доступна только отметка подготовки папки' });
  }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Некорректный клиент' });
  try {
    const paperFolder = await paperFolders.update(req.user.salonId, id, req.user.userId, req.body);
    res.json({ paperFolder });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Не удалось изменить папку' }); }
});

router.post('/:id/bonus', auth, async (req, res) => {
  const { amount, description } = req.body || {};
  if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > 2147483647) {
    return res.status(400).json({ error: 'Укажите ненулевое целое количество бонусов' });
  }
  const pg = await pool.connect();
  try {
    await pg.query('BEGIN');
    const client = (await pg.query(
      'SELECT * FROM clients WHERE id=$1 AND salon_id=$2 FOR UPDATE',
      [req.params.id, req.user.salonId]
    )).rows[0];
    if (!client) { await pg.query('ROLLBACK'); return res.status(404).json({ error: 'Клиент не найден' }); }
    const newBal = client.bonus_balance + amount;
    if (amount < 0 && newBal < 0) {
      await pg.query('ROLLBACK');
      return res.status(409).json({ error: 'Недостаточно бонусов для списания' });
    }
    if (newBal > 2147483647) {
      await pg.query('ROLLBACK');
      return res.status(400).json({ error: 'Превышен допустимый баланс бонусов' });
    }
    await pg.query('UPDATE clients SET bonus_balance=$1,updated_at=NOW() WHERE id=$2 AND salon_id=$3', [newBal, client.id, req.user.salonId]);
    const lctRes = await pg.query(
      `INSERT INTO loyalty_card_transactions
         (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,txn_date,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW()) RETURNING *`,
      [req.user.salonId, client.id, client.yclients_card_id,
       amount > 0 ? 'accrual' : 'redemption', amount, newBal,
       description || 'Ручная корректировка']
    );
    const txn = lctRes.rows[0];
    if (!txn || Number(txn.amount) !== amount || Number(txn.balance_after) !== newBal) {
      throw new Error('manual_bonus_transaction_mismatch');
    }
    // Keep the row lock through the ledger recomputation. A failed mirror
    // is recoverable from the loyalty transaction by nightly reconciliation.
    await pg.query('SAVEPOINT bonus_mirror');
    const mirror = await finOps.safely('bonus-manual', () => finOps.recordLoyaltyTxn(txn,
      { origin: 'staff', kind: 'bonus_adjustment', userId: req.user.userId || req.user.id || null },
      { q: pg.query.bind(pg) }));
    if (!mirror) await pg.query('ROLLBACK TO SAVEPOINT bonus_mirror');
    const current = (await pg.query('SELECT bonus_balance FROM clients WHERE id=$1 AND salon_id=$2',
      [client.id, req.user.salonId])).rows[0];
    if (current?.bonus_balance !== newBal) {
      await pg.query('ROLLBACK');
      return res.status(409).json({ error: 'Баланс бонусов требует сверки. Изменения не сохранены' });
    }
    await pg.query('COMMIT');
    res.json({ ok: true, newBalance: newBal });
  } catch (e) {
    await pg.query('ROLLBACK');
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  } finally { pg.release(); }
});

router.get('/:id/card-transactions', auth, async (req, res) => {
  try {
    const client = await db.oneOrNone(
      'SELECT * FROM clients WHERE id=$1 AND salon_id=$2',
      [req.params.id, req.user.salonId]
    );
    if (!client) return res.status(404).json({ error: 'Клиент не найден' });
    const lct = await db.any(
      `SELECT id, txn_date as created_at, amount, title, balance_after, type
       FROM loyalty_card_transactions WHERE client_id=$1 AND salon_id=$2
       ORDER BY txn_date DESC NULLS LAST LIMIT 500`,
      [client.id, req.user.salonId]
    );
    const bonus = await db.any(
      `SELECT id, created_at, amount, description as title, balance_after, type
       FROM bonus_transactions WHERE client_id=$1 AND salon_id=$2
       ORDER BY created_at DESC LIMIT 200`,
      [client.id, req.user.salonId]
    );
    res.json({
      local: lct, bonus, transactions: lct,
      card: { id: client.yclients_card_id, number: client.yclients_card_number, balance: client.yclients_card_balance || client.bonus_balance },
      summary: {
        totalTransactions: lct.length + bonus.length,
        totalAccrued:  [...lct,...bonus].filter(t=>parseFloat(t.amount)>0).reduce((s,t)=>s+parseFloat(t.amount),0),
        totalRedeemed: [...lct,...bonus].filter(t=>parseFloat(t.amount)<0).reduce((s,t)=>s+Math.abs(parseFloat(t.amount)),0),
      }
    });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

router.post('/:id/sync-card', auth, async (req, res) => {
  try {
    const client = await db.oneOrNone('SELECT * FROM clients WHERE id=$1 AND salon_id=$2', [req.params.id, req.user.salonId]);
    if (!client) return res.status(404).json({ error: 'Клиент не найден' });
    if (!client.yclients_client_id) return res.status(400).json({ error: 'Нет yclients_client_id' });
    const salon = await db.one('SELECT * FROM salons WHERE id=$1 AND is_active=TRUE', [req.user.salonId]);
    if (!salon.yclients_card_type_id) return res.status(400).json({ error: 'Карта лояльности не выбрана в Настройках' });

    // Одно правило привязки на кнопку и на событийную привязку в начислении
    // (services/loyalty.js linkClientCard). Кнопка нарочно перепривязывает и уже
    // связанного клиента — это её смысл («пересинхронизировать баланс»).
    const lsData = await getLoyaltySettings(salon.id);
    const updated = await linkClientCard(salon, { ...client, yclients_card_id: null }, lsData);
    if (!updated) return res.json({ ok: false, message: `Карта типа ${salon.yclients_card_type_id} не найдена` });

    const cardBalance = parseFloat(updated.yclients_card_balance || 0);
    const txnsCount = await db.one('SELECT COUNT(*) FROM loyalty_card_transactions WHERE client_id=$1 AND salon_id=$2', [client.id, req.user.salonId]);
    res.json({ ok: true, cardId: updated.yclients_card_id, cardNumber: updated.yclients_card_number, balance: cardBalance, paidAmount: parseFloat(updated.total_spent || 0), visitsCount: parseInt(updated.visits_count || 0), level: updated.loyalty_level, transactionsInDb: parseInt(txnsCount.count), message: `Карта синхронизирована. Баланс: ${cardBalance.toLocaleString('ru')} ₽` });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});


module.exports = router;
