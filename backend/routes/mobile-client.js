const router = require('express').Router();
const { db } = require('../db');
const { mobileAuth } = require('../middleware/mobile-auth');
const { absolutizeUrl } = require('../services/portfolio');
const mobileVisits = require('../services/mobile-visits');
const mobileBooking = require('../services/mobile-booking');
const { JournalError } = require('../services/journal/model');
const { createLogger } = require('../logger');
const logger = createLogger('Mobile');
const { safeErrorCode } = require('../utils/safe-error');

// Get client profile
router.get('/profile', mobileAuth, async (req, res) => {
  try {
    const client = await db.one(
      `SELECT
        id, name, phone, email, birthday, gender,
        bonus_balance, yclients_card_balance, loyalty_level,
        visits_count, total_spent, created_at,
        yclients_client_id
       FROM clients WHERE id=$1 AND salon_id=$2`,
      [req.client.clientId, req.client.salonId]
    );

    if (!client) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }

    // Get clinic info
    const clinic = await db.one(
      `SELECT id, name, city, template_contact_phone, template_contact_web
       FROM salons WHERE id=$1 AND is_active=TRUE`,
      [req.client.salonId]
    );

    res.json({
      success: true,
      profile: {
        ...client,
        clinicName: clinic?.name,
        clinicPhone: clinic?.template_contact_phone,
        clinicEmail: clinic?.template_contact_web,
        clinicAddress: clinic?.city,
        clinicHours: null,
        registeredAt: client.created_at,
      }
    });

  } catch (e) {
    logger.error(`Get profile error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

function bookingResponse(handler) {
  return async (req,res) => {
    try { res.json({success:true,...await handler(req)}); }
    catch (e) {
      if (e instanceof JournalError) return res.status(e.status).json({error:e.message,code:e.code});
      logger.error(`Mobile booking error: ${safeErrorCode(e)}`);
      res.status(500).json({error:'Не удалось загрузить или сохранить запись.'});
    }
  };
}
router.get('/bookings', mobileAuth, bookingResponse(async req => ({
  bookings:await mobileVisits.list(req.client,req.query.type)
})));
router.get('/bookings/:bookingId', mobileAuth, bookingResponse(async req => ({
  booking:await mobileVisits.detail(req.client,req.params.bookingId)
})));
router.get('/bookings/:bookingId/slots', mobileAuth, bookingResponse(req =>
  mobileBooking.slots(req.client,req.params.bookingId,req.query.date)));
for (const action of ['cancel','confirm']) {
  router.post('/bookings/:bookingId/'+action,mobileAuth,bookingResponse(req => mobileBooking.attendance(
    {...req.client,sessionToken:req.token},req.params.bookingId,action,req.get('Idempotency-Key'))));
}

router.post('/bookings/:bookingId/reschedule', mobileAuth, async (req, res) => {
  try {
    const result = await mobileBooking.reschedule(
      { ...req.client, sessionToken: req.token },
      req.params.bookingId,
      req.body?.newDateTime,
      req.get('Idempotency-Key'),
    );
    res.json({ success: true, message: 'Запись перенесена', ...result });
  } catch (e) {
    logger.error(`Reschedule booking rejected code=${typeof e.code === 'string' ? e.code : 'failed'}`);
    const status = e instanceof JournalError ? e.status : 502;
    res.status(status).json({
      error: e instanceof JournalError ? e.message : 'Не удалось перенести запись',
      ...(e.code === 'uncertain' ? { code: 'uncertain' } : {}),
    });
  }
});

// Get bonuses
router.get('/bonuses', mobileAuth, async (req, res) => {
  try {
    const client = await db.one(
      'SELECT bonus_balance, loyalty_level, total_spent, salon_id FROM clients WHERE id=$1 AND salon_id=$2',
      [req.client.clientId, req.client.salonId]
    );

    if (!client) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }

    // Load loyalty levels from settings
    let levels = [];
    try {
      const settings = await db.oneOrNone(
        'SELECT levels FROM loyalty_settings WHERE salon_id=$1',
        [client.salon_id]
      );
      if (settings?.levels) {
        levels = typeof settings.levels === 'string'
          ? JSON.parse(settings.levels)
          : settings.levels;
        levels = levels
          .filter(l => l && typeof l.minSpent === 'number')
          .sort((a, b) => a.minSpent - b.minSpent);
      }
    } catch (_) { /* non-critical: levels stays [] */ }

    const totalSpent = parseFloat(client.total_spent || 0);

    // Find current level object and next level object
    let currentLevel = levels.length > 0 ? levels[0] : null;
    let nextLevel = null;
    for (let i = 0; i < levels.length; i++) {
      if (totalSpent >= levels[i].minSpent) {
        currentLevel = levels[i];
        nextLevel = levels[i + 1] || null;
      }
    }

    const amountToNext = nextLevel
      ? Math.max(0, nextLevel.minSpent - totalSpent)
      : 0;

    res.json({
      success: true,
      balance: client.bonus_balance || 0,
      level: client.loyalty_level || 'Новичок',
      totalSpent,
      levels,
      currentLevel,
      nextLevel: nextLevel || null,
      amountToNext,
    });

  } catch (e) {
    logger.error(`Get bonuses error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Get bonus history
router.get('/bonus-history', mobileAuth, async (req, res) => {
  try {
    const transactions = await db.any(`SELECT id,occurred_at AS "createdAt",abs(amount) AS amount,
      COALESCE(title,kind) AS description,CASE WHEN amount>=0 THEN 'accrual' ELSE 'redemption' END AS type
      FROM finance_operations WHERE salon_id=$1 AND client_id=$2 AND method='bonus'
      AND status='confirmed' AND kind<>'bonus_opening' ORDER BY occurred_at DESC,id DESC`,
      [req.client.salonId,req.client.clientId]);
    res.json({ success: true, transactions });

  } catch (e) {
    logger.error(`Get bonus history error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Get notifications
router.get('/notifications', mobileAuth, async (req, res) => {
  try {
    const { limit = 20, offset = 0 } = req.query;

    const notifications = await db.many(
      `SELECT
        n.id,
        n.title,
        n.message,
        n.type,
        n.read,
        n.created_at as createdAt
       FROM mobile_notifications n
       JOIN clients c ON c.id=n.client_id AND c.salon_id=$2
       WHERE n.client_id=$1
       ORDER BY n.created_at DESC
       LIMIT $3 OFFSET $4`,
      [req.client.clientId, req.client.salonId, Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100), Math.max(parseInt(offset, 10) || 0, 0)]
    );

    res.json({
      success: true,
      notifications: notifications || []
    });

  } catch (e) {
    logger.error(`Get notifications error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Mark notification as read
router.post('/notifications/:notificationId/read', mobileAuth, async (req, res) => {
  try {
    const notification = await db.one(
      `SELECT n.id FROM mobile_notifications n
       JOIN clients c ON c.id=n.client_id AND c.salon_id=$3
       WHERE n.id=$1 AND n.client_id=$2`,
      [req.params.notificationId, req.client.clientId, req.client.salonId]
    );

    if (!notification) {
      return res.status(404).json({ error: 'Уведомление не найдено' });
    }

    await db.query(
      `UPDATE mobile_notifications SET read=TRUE WHERE id=$1 AND client_id=$2
       AND EXISTS (SELECT 1 FROM clients c WHERE c.id=client_id AND c.salon_id=$3)`,
      [req.params.notificationId, req.client.clientId, req.client.salonId]
    );

    res.json({ success: true });

  } catch (e) {
    logger.error(`Mark notification read error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Register FCM token for push notifications
router.post('/fcm-token', mobileAuth, async (req, res) => {
  try {
    const { fcmToken } = req.body;

    if (!fcmToken) {
      return res.status(400).json({ error: 'Укажите FCM token' });
    }

    await db.query(
      `INSERT INTO mobile_fcm_tokens (client_id, token, created_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (client_id) DO UPDATE SET token=$2`,
      [req.client.clientId, fcmToken]
    );

    res.json({ success: true });

  } catch (e) {
    logger.error(`Register FCM token error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Get client prescriptions list
router.get('/prescriptions', mobileAuth, async (req, res) => {
  try {
    const rows = await db.any(
      `SELECT
        p.id,
        p.created_at as "createdAt",
        p.notes,
        u.name as "specialistName",
        u.position as "specialistPosition",
        COUNT(i.id)::int as "itemsCount"
       FROM home_care_prescriptions p
       LEFT JOIN users u ON u.id = p.specialist_id AND u.salon_id=p.salon_id
       LEFT JOIN home_care_items i ON i.prescription_id = p.id
       WHERE p.client_id = $1
         AND p.salon_id = $2
       GROUP BY p.id, u.name, u.position
       ORDER BY p.created_at DESC`,
      [req.client.clientId, req.client.salonId]
    );
    res.json({ success: true, prescriptions: rows });
  } catch (e) {
    logger.error(`Get prescriptions error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Get single prescription detail
router.get('/prescriptions/:id', mobileAuth, async (req, res) => {
  try {
    const prescriptionId = parseInt(req.params.id, 10);
    if (isNaN(prescriptionId)) return res.status(400).json({ error: 'Invalid id' });

    const p = await db.oneOrNone(
      `SELECT
        p.id,
        p.created_at as "createdAt",
        p.notes,
        p.start_date AS "startDate",
        p.end_date AS "endDate",
        u.name as "specialistName",
        u.position as "specialistPosition"
       FROM home_care_prescriptions p
       LEFT JOIN users u ON u.id = p.specialist_id AND u.salon_id=p.salon_id
       WHERE p.id = $1 AND p.client_id = $2 AND p.salon_id = $3`,
      [prescriptionId, req.client.clientId, req.client.salonId]
    );
    if (!p) return res.status(404).json({ error: 'Назначение не найдено' });

    const items = await db.any(
      `SELECT
         i.id,
         i.time_of_day  AS "timeOfDay",
         i.category,
         i.product_name AS "productName",
         i.instructions,
         i.sort_order   AS "sortOrder",
         i.days_of_week AS "daysOfWeek",
         CASE
           WHEN i.time_of_day IN ('morning','evening','additional')
            AND EXISTS (
              SELECT 1 FROM home_care_completions c
               WHERE c.item_id = i.id
                 AND c.client_id = $2
                 AND c.completion_date = CURRENT_DATE
            )
           THEN true ELSE false
         END AS "completedToday"
       FROM home_care_items i
       JOIN home_care_prescriptions cp ON cp.id=i.prescription_id AND cp.salon_id=$3 AND cp.client_id=$2
       WHERE i.prescription_id = $1
       ORDER BY i.sort_order`,
      [prescriptionId, req.client.clientId, req.client.salonId]
    );
    res.json({ success: true, prescription: { ...p, items } });
  } catch (e) {
    logger.error(`Get prescription detail error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Get price list
const PRICE_LIST_URL = 'https://raw.githubusercontent.com/Zumrudin/peri-clinic/main/price-list.json';
let priceListCache = null;
let priceListCachedAt = null;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

router.get('/price-list', mobileAuth, async (req, res) => {
  try {
    const now = Date.now();
    if (priceListCache && priceListCachedAt && (now - priceListCachedAt) < CACHE_TTL_MS) {
      return res.json({ success: true, ...priceListCache });
    }

    const response = await fetch(PRICE_LIST_URL);
    if (!response.ok) throw new Error(`GitHub fetch failed: ${response.status}`);

    const data = await response.json();
    priceListCache = data;
    priceListCachedAt = now;

    res.json({ success: true, ...data });
  } catch (e) {
    logger.error(`Get price list error: ${safeErrorCode(e)}`);
    if (priceListCache) return res.json({ success: true, ...priceListCache });
    res.status(500).json({ error: 'Не удалось загрузить прайс-лист' });
  }
});

// Get specialists (staff_members with show_in_app=TRUE and is_active=TRUE)
router.get('/specialists', mobileAuth, async (req, res) => {
  try {
    const baseUrl = `${req.protocol}://${req.get('host')}`;

    const rows = await db.any(
      `SELECT id, name, specialization, bio,
              custom_photo_url, avatar_url, display_order
       FROM staff_members
       WHERE salon_id = $1
         AND show_in_app = TRUE
         AND is_active   = TRUE
       ORDER BY display_order ASC NULLS LAST, name ASC`,
      [req.client.salonId]
    );

    const specialists = rows.map((r) => {
      let photoUrl = null;
      if (r.custom_photo_url && r.custom_photo_url.trim()) {
        photoUrl = r.custom_photo_url.startsWith('http')
          ? r.custom_photo_url
          : `${baseUrl}${r.custom_photo_url}`;
      } else if (r.avatar_url && r.avatar_url.trim()) {
        photoUrl = r.avatar_url;
      }
      return {
        id: r.id,
        name: r.name,
        specialization: r.specialization,
        bio: r.bio,
        photoUrl,
        displayOrder: r.display_order,
      };
    });

    res.json({ success: true, specialists });

  } catch (e) {
    logger.error(`Get specialists error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// GET /api/mobile/client/portfolio/categories
// Returns published, non-empty categories scoped to client's salon
router.get('/portfolio/categories', mobileAuth, async (req, res) => {
  try {
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const rows = await db.any(
      `SELECT c.id, c.title, c.cover_photo_url,
              (SELECT COUNT(*)::int FROM portfolio_items i
               WHERE i.salon_id=c.salon_id AND i.category_id=c.id) AS items_count
       FROM portfolio_categories c
       WHERE c.salon_id = $1
         AND c.is_published = TRUE
         AND c.cover_photo_url <> ''
       ORDER BY c.display_order ASC, c.id ASC`,
      [req.client.salonId]
    );
    const categories = rows
      .filter(r => r.items_count > 0)
      .map(r => ({
        id: r.id,
        title: r.title,
        coverPhotoUrl: absolutizeUrl(baseUrl, r.cover_photo_url),
        itemsCount: r.items_count,
      }));
    res.json({ success: true, categories });
  } catch (e) {
    logger.error(`Get portfolio categories error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// GET /api/mobile/client/portfolio/categories/:id
router.get('/portfolio/categories/:id', mobileAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    const baseUrl = `${req.protocol}://${req.get('host')}`;

    const cat = await db.oneOrNone(
      `SELECT id, title FROM portfolio_categories
       WHERE id=$1 AND salon_id=$2 AND is_published = TRUE`,
      [id, req.client.salonId]
    );
    if (!cat) return res.status(404).json({ error: 'Категория не найдена' });

    const rows = await db.any(
      `SELECT i.id, i.title, i.description,
              i.photo_after_url, i.photo_before_url,
              s.id AS staff_id, s.name AS staff_name,
              s.custom_photo_url, s.avatar_url
       FROM portfolio_items i
       LEFT JOIN staff_members s ON s.id=i.staff_id AND s.salon_id=i.salon_id
       WHERE i.salon_id = $1 AND i.category_id = $2
       ORDER BY i.display_order ASC, i.id ASC`,
      [req.client.salonId, id]
    );

    const items = rows.map(r => {
      let staffPhoto = null;
      if (r.staff_id) {
        const raw = (r.custom_photo_url && r.custom_photo_url.trim()) || r.avatar_url || null;
        staffPhoto = absolutizeUrl(baseUrl, raw);
      }
      return {
        id: r.id,
        title: r.title,
        description: r.description,
        photoAfterUrl:  absolutizeUrl(baseUrl, r.photo_after_url),
        photoBeforeUrl: absolutizeUrl(baseUrl, r.photo_before_url),
        specialist: r.staff_id ? {
          id: r.staff_id, name: r.staff_name, photoUrl: staffPhoto,
        } : null,
      };
    });

    res.json({ success: true, category: { id: cat.id, title: cat.title }, items });
  } catch (e) {
    logger.error(`Get portfolio category error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// GET /api/mobile/client/portfolio/by-staff/:staffId
router.get('/portfolio/by-staff/:staffId', mobileAuth, async (req, res) => {
  try {
    const staffId = parseInt(req.params.staffId, 10);
    if (!staffId) return res.status(400).json({ error: 'invalid staffId' });
    const baseUrl = `${req.protocol}://${req.get('host')}`;

    // verify staff belongs to client's salon
    const staff = await db.oneOrNone(
      `SELECT id FROM staff_members WHERE id=$1 AND salon_id=$2 AND is_active=TRUE`,
      [staffId, req.client.salonId]
    );
    if (!staff) return res.status(404).json({ error: 'Сотрудник не найден' });

    const rows = await db.any(
      `SELECT i.id, i.title, i.description,
              i.photo_after_url, i.photo_before_url,
              c.id AS category_id, c.title AS category_title
       FROM portfolio_items i
       JOIN portfolio_categories c
         ON c.id = i.category_id AND c.salon_id = i.salon_id
       WHERE i.staff_id = $1 AND i.salon_id = $2 AND c.is_published = TRUE
       ORDER BY i.created_at DESC, i.id DESC`,
      [staffId, req.client.salonId]
    );

    const items = rows.map(r => ({
      id: r.id,
      title: r.title,
      description: r.description,
      photoAfterUrl:  absolutizeUrl(baseUrl, r.photo_after_url),
      photoBeforeUrl: absolutizeUrl(baseUrl, r.photo_before_url),
      category: { id: r.category_id, title: r.category_title },
    }));
    res.json({ success: true, items });
  } catch (e) {
    logger.error(`Get portfolio by-staff error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// ─────────────────────────────────────────────────────────────
// Daily Care Checklist — Today
// ─────────────────────────────────────────────────────────────
router.get('/today-checklist', mobileAuth, async (req, res) => {
  try {
    const rows = await db.any(
      `SELECT
         i.id,
         i.time_of_day                       AS "timeOfDay",
         i.product_name                      AS "productName",
         i.instructions,
         i.sort_order                        AS "sortOrder",
         p.id                                AS "prescriptionId",
         EXISTS (
           SELECT 1 FROM home_care_completions c
            WHERE c.item_id = i.id
              AND c.client_id = $1
              AND c.completion_date = CURRENT_DATE
         )                                   AS completed
       FROM home_care_items i
       JOIN home_care_prescriptions p ON p.id = i.prescription_id
       WHERE p.client_id = $1 AND p.salon_id = $2
         AND i.time_of_day IN ('morning','evening','additional')
         AND CURRENT_DATE BETWEEN p.start_date
                              AND COALESCE(p.end_date, '9999-12-31'::date)
         AND (
           i.days_of_week IS NULL
           OR cardinality(i.days_of_week) = 0
           OR (EXTRACT(ISODOW FROM CURRENT_DATE)::int - 1) = ANY(i.days_of_week)
         )
       ORDER BY
         CASE i.time_of_day
           WHEN 'morning'    THEN 1
           WHEN 'evening'    THEN 2
           WHEN 'additional' THEN 3
         END,
         i.sort_order`,
      [req.client.clientId, req.client.salonId]
    );

    const sections = { morning: [], evening: [], additional: [] };
    let completedCount = 0;
    for (const r of rows) {
      const sec = r.timeOfDay;
      if (!sections[sec]) continue;
      sections[sec].push({
        id:             r.id,
        productName:    r.productName,
        instructions:   r.instructions,
        completed:      r.completed,
        prescriptionId: r.prescriptionId,
      });
      if (r.completed) completedCount += 1;
    }

    res.json({
      success: true,
      date: new Date().toISOString().slice(0, 10),
      sections,
      summary: { total: rows.length, completed: completedCount },
    });
  } catch (e) {
    logger.error(`Today checklist error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// POST /api/mobile/client/today-checklist/items/:itemId/complete
// Mark today's item as done. Idempotent.
router.post('/today-checklist/items/:itemId/complete', mobileAuth, async (req, res) => {
  try {
    const itemId = parseInt(req.params.itemId, 10);
    if (!Number.isInteger(itemId)) {
      return res.status(400).json({ error: 'Bad itemId' });
    }

    // Get prescription and item schedule in one query
    const row = await db.oneOrNone(
      `SELECT i.id, i.time_of_day, i.days_of_week,
              p.client_id, p.start_date, p.end_date
         FROM home_care_items i
         JOIN home_care_prescriptions p ON p.id = i.prescription_id
        WHERE i.id = $1 AND p.salon_id=$2`,
      [itemId, req.client.salonId]
    );
    if (!row) return res.status(404).json({ error: 'Item not found' });
    if (row.client_id !== req.client.clientId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!['morning', 'evening', 'additional'].includes(row.time_of_day)) {
      return res.status(400).json({ error: 'Item is not in checklist' });
    }

    // Course period check
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const start = new Date(row.start_date); start.setHours(0, 0, 0, 0);
    const end   = row.end_date ? new Date(row.end_date) : null;
    if (end) end.setHours(0, 0, 0, 0);
    if (today < start || (end && today > end)) {
      return res.status(400).json({ error: 'Out of course period' });
    }

    // Day-of-week check
    const isodow = ((today.getDay() + 6) % 7); // 0=Mon..6=Sun
    const days = row.days_of_week;
    const fitsDay =
      !days || days.length === 0 || days.length === 7 || days.includes(isodow);
    if (!fitsDay) {
      return res.status(400).json({ error: 'Not scheduled for today' });
    }

    await db.query(
      `INSERT INTO home_care_completions (item_id, client_id, completion_date)
       SELECT $1, $2, CURRENT_DATE
       WHERE EXISTS (SELECT 1 FROM home_care_items i
                     JOIN home_care_prescriptions p ON p.id=i.prescription_id
                     WHERE i.id=$1 AND p.client_id=$2 AND p.salon_id=$3)
       ON CONFLICT (item_id, client_id, completion_date) DO NOTHING`,
      [itemId, req.client.clientId, req.client.salonId]
    );

    res.json({ success: true, completed: true });
  } catch (e) {
    logger.error(`Mark complete error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// DELETE /api/mobile/client/today-checklist/items/:itemId/complete
// Unmark today's item. Cannot affect past dates.
router.delete('/today-checklist/items/:itemId/complete', mobileAuth, async (req, res) => {
  try {
    const itemId = parseInt(req.params.itemId, 10);
    if (!Number.isInteger(itemId)) {
      return res.status(400).json({ error: 'Bad itemId' });
    }
    // Confirm item belongs to this client's prescription (no foreign deletion)
    const owns = await db.oneOrNone(
      `SELECT 1 FROM home_care_items i
         JOIN home_care_prescriptions p ON p.id = i.prescription_id
        WHERE i.id = $1 AND p.client_id = $2 AND p.salon_id=$3`,
      [itemId, req.client.clientId, req.client.salonId]
    );
    if (!owns) return res.status(403).json({ error: 'Forbidden' });

    await db.query(
      `DELETE FROM home_care_completions c
        USING home_care_items i, home_care_prescriptions p
        WHERE c.item_id = $1 AND c.client_id = $2 AND c.completion_date = CURRENT_DATE
          AND i.id=c.item_id AND p.id=i.prescription_id AND p.client_id=$2 AND p.salon_id=$3`,
      [itemId, req.client.clientId, req.client.salonId]
    );

    res.json({ success: true, completed: false });
  } catch (e) {
    logger.error(`Unmark complete error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// GET /api/mobile/client/prescriptions/:id/adherence
// Heatmap data for the patient (no items_for_day breakdown).
router.get('/prescriptions/:id/adherence', mobileAuth, async (req, res) => {
  try {
    const presc = await db.oneOrNone(
      `SELECT id, start_date, end_date
         FROM home_care_prescriptions
        WHERE id = $1 AND client_id = $2 AND salon_id=$3`,
      [req.params.id, req.client.clientId, req.client.salonId]
    );
    if (!presc) return res.status(404).json({ error: 'Назначение не найдено' });

    const days = await db.any(
      `WITH days AS (
         SELECT generate_series(
           $1::date,
           LEAST(COALESCE($2::date, CURRENT_DATE), CURRENT_DATE),
           '1 day'::interval
         )::date AS d
       )
       SELECT
         d.d AS date,
         (
           SELECT COUNT(*)::int FROM home_care_items i
            WHERE i.prescription_id = $3
              AND i.time_of_day IN ('morning','evening','additional')
              AND (i.days_of_week IS NULL
                   OR cardinality(i.days_of_week) = 0
                   OR (EXTRACT(ISODOW FROM d.d)::int - 1) = ANY(i.days_of_week))
         ) AS expected,
         (
           SELECT COUNT(*)::int FROM home_care_completions c
            JOIN home_care_items i ON i.id = c.item_id
            WHERE i.prescription_id = $3
              AND c.client_id      = $4
              AND c.completion_date = d.d
              AND i.time_of_day IN ('morning','evening','additional')
         ) AS completed
       FROM days d
       ORDER BY d.d`,
      [presc.start_date, presc.end_date, presc.id, req.client.clientId]
    );

    const totals = days.reduce(
      (acc, d) => ({ expected: acc.expected + d.expected, completed: acc.completed + d.completed }),
      { expected: 0, completed: 0 }
    );
    const adherencePct = totals.expected === 0
      ? null
      : Math.round((100 * totals.completed) / totals.expected);

    res.json({
      success: true,
      prescription: {
        id:           presc.id,
        startDate:    presc.start_date,
        endDate:      presc.end_date,
        adherencePct,
        completed:    totals.completed,
        expected:     totals.expected,
      },
      days,
    });
  } catch (e) {
    logger.error(`Patient adherence error: ${safeErrorCode(e)}`);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

module.exports = router;
