const router    = require('express').Router();
const path      = require('path');
const fs        = require('fs');
const puppeteer = require('puppeteer');
const axios     = require('axios');
const { db, withTransaction } = require('../db');
const { adherenceDays } = require('../services/home-care-adherence');
const { auth, requireRole } = require('../middleware/auth');
const visitLink = require('../services/journal/prescription-visit');
const { isBlacklisted }              = require('../services/yclients-goods-catalog');
const { buildHomeCareHtml, BRAND_CONFIG } = require('../homecare-template');
const config = require('../config');
const { createLogger } = require('../logger');
const logger = createLogger('HomeCare');
const transport = require('../services/messaging/transport');
const authorship = require('../services/outgoing-authorship');
const { persistWhatsappOutgoing } = require('../services/chat-persist');
const hcSend = require('../services/home-care-send');

const { getAppointmentAccess } = require('../services/appointment-access');
const { redactPhones } = require('../services/journal/access');

function prescriptionAccess(edit = false) {
  return async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      req.appointmentAccess = await getAppointmentAccess(req.user);
      if (!req.appointmentAccess.viewPrescription || (edit && !req.appointmentAccess.editPrescription)) {
        return res.status(403).json({ error: 'Нет права на это действие с листом назначения.' });
      }
    } catch {
      return res.status(503).json({ error: 'Не удалось проверить права сотрудника.' });
    }
    next();
  };
}
const viewSheet = prescriptionAccess();
const editSheet = prescriptionAccess(true);
const forEmployee = (req, data) => req.appointmentAccess.viewPhone ? data : redactPhones(data);

// PostgreSQL DATE represents a calendar day. A JS Date would serialize
// Moscow midnight as the previous UTC day when the editor reads it.
const courseDates = "to_char(p.start_date,'YYYY-MM-DD') AS start_date, to_char(p.end_date,'YYYY-MM-DD') AS end_date";
const journalRole = requireRole('owner', 'admin', 'admin_cashier', 'specialist');

async function visitScope(req) {
  const policy = await require('../services/journal-access').getJournalAccess(req.user);
  if (!policy.showPhones) req.appointmentAccess = {...req.appointmentAccess, viewPhone:false};
  return require('../services/journal/scope').resolve(req.user.salonId,policy);
}

async function sendPrescriptionPush(salonId, clientId, prescriptionId) {
  try {
    const row = await db.oneOrNone(
      `SELECT mt.token
         FROM mobile_fcm_tokens mt
         JOIN clients c ON c.id = mt.client_id AND c.salon_id = $1
        WHERE mt.client_id = $2`,
      [salonId, clientId]
    );
    if (!row?.token) return;
    await axios.post('https://exp.host/--/api/v2/push/send', {
      to: row.token,
      title: 'Новое назначение',
      body: 'Врач добавил назначения по вашему визиту. Нажмите, чтобы открыть.',
      data: { prescriptionId },
      sound: 'default',
    }, { headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    logger.error('Failed to send prescription push:', e.message);
  }
}

// ── Helpers ───────────────────────────────────────────────────
function toAbsUrl(relUrl) {
  if (!relUrl) return null;
  if (/^https?:\/\//.test(relUrl)) return relUrl;
  try {
    const filePath = path.join(__dirname, '../../frontend', relUrl);
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath);
      const ext  = path.extname(filePath).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
      return `data:${mime};base64,${data.toString('base64')}`;
    }
  } catch (_) {}
  return `http://localhost:${config.PORT}${relUrl}`;
}

async function loadTemplateConfig(salonId, salonName) {
  const row = await db.one(
    `SELECT template_logo_url, template_wm_url, template_accent_color, template_bg_color,
            template_text_color, template_logo_line1, template_logo_line2, template_subtitle,
            template_contact_phone, template_contact_web, template_contact_social
     FROM salons WHERE id=$1`, [salonId]
  ).catch(() => null);
  const parts = (salonName || '').trim().split(/\s+/);
  const base = { ...BRAND_CONFIG, logoLine1: parts[0] || 'PERI', logoLine2: parts.slice(1).join(' ') || 'CLINIC' };
  if (!row) return base;
  return {
    ...base,
    ...(row.template_logo_line1 && { logoLine1: row.template_logo_line1 }),
    ...(row.template_logo_line2 != null && { logoLine2: row.template_logo_line2 }),
    ...(row.template_subtitle   && { subtitle: row.template_subtitle }),
    ...(row.template_accent_color && { accentColor: row.template_accent_color }),
    ...(row.template_bg_color   && { bgColor: row.template_bg_color }),
    ...(row.template_text_color && { textColor: row.template_text_color }),
    ...(row.template_logo_url   && { logoImageUrl: toAbsUrl(row.template_logo_url) }),
    ...(row.template_wm_url     && { wmImageUrl:   toAbsUrl(row.template_wm_url) }),
    ...(row.template_contact_phone  && { contactPhone: row.template_contact_phone }),
    ...(row.template_contact_web    && { contactWeb: row.template_contact_web }),
    ...(row.template_contact_social && { contactSocial: row.template_contact_social }),
  };
}

// ── Поиск клиентов для пикера в home-care UI ──────────────────
// Аналог /api/clients?search=... но под /api/home-care/* — поэтому доступен
// и роли specialist (в SPECIALIST_ALLOWED_PREFIXES /api/clients не входит).
// ВАЖНО: маршрут объявлен ДО всех `/:id` (иначе Express уведёт сюда что угодно).
router.get('/clients-search', auth, viewSheet, async (req, res) => {
  try {
    const q = (req.query.search || req.query.q || '').trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 10, 50);
    if (!q || q.length < 2) return res.json({ clients: [] });
    const phoneDigits = q.replace(/\D/g, '');
    const params = [req.user.salonId, '%' + q + '%'];
    let where = `salon_id = $1 AND name ILIKE $2`;
    if (req.appointmentAccess.viewPhone && phoneDigits.length >= 3) {
      params.push('%' + phoneDigits + '%');
      where = `salon_id = $1 AND (name ILIKE $2 OR REGEXP_REPLACE(COALESCE(phone,''), '\\D', '', 'g') ILIKE $3)`;
    }
    params.push(limit);
    const rows = await db.any(
      `SELECT id, name, phone, last_visit_at FROM clients
       WHERE ${where}
       ORDER BY last_visit_at DESC NULLS LAST, name
       LIMIT $${params.length}`,
      params
    );
    res.json({ clients: forEmployee(req, rows) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Catalog ───────────────────────────────────────────────────
router.get('/products', auth, async (req, res) => {
  try {
    const { search = '', limit = 10 } = req.query;
    const cap = parseInt(limit) || 10;
    // Pull 3× cap to compensate for client-side blacklist filter
    const rows = await db.any(
      `SELECT title, COALESCE(yclients_good_id,-id) AS id, COALESCE(local_category,category_title) AS category_title
         FROM yclients_goods_catalog
        WHERE salon_id = $1
          AND NOT is_archived AND stock_active
          AND title IS NOT NULL AND trim(title) != ''
          AND ($2 = '' OR title ILIKE '%' || $2 || '%')
        ORDER BY lower(trim(title)), title
        LIMIT $3`,
      [req.user.salonId, search, cap * 3]
    );
    const filtered = rows
      .filter(r => !isBlacklisted(r.category_title))
      .slice(0, cap)
      .map(({ title, id }) => ({ title, id }));   // shape preserved
    res.json(filtered);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function localServices(salonId, search) {
  return db.any(`SELECT s.id, s.title, s.price_min, s.price_max, COALESCE(c.title,'Без категории') AS category
    FROM service_catalog s LEFT JOIN service_categories c
      ON c.salon_id=s.salon_id AND c.id=s.category_id AND NOT c.archived
    WHERE s.salon_id=$1 AND s.active AND s.title ILIKE '%'||$2||'%'
    ORDER BY category,s.title,s.id`, [salonId, search]);
}

router.get('/services', auth, async (req, res) => {
  try {
    const rows = await localServices(req.user.salonId, req.query.search || '');
    res.json(rows.slice(0, parseInt(req.query.limit) || 10).map(({id,title}) => ({id,title})));
  } catch { res.status(500).json({error: 'Не удалось загрузить услуги.'}); }
});

router.get('/service-tree', auth, async (req, res) => {
  try {
    const rows = await localServices(req.user.salonId, req.query.search || '');
    const groups = new Map();
    for (const row of rows) {
      const cat = row.category;
      if (!groups.has(cat)) groups.set(cat, {cat, items: [], prices: Object.create(null)});
      const group = groups.get(cat);
      group.items.push(row.title);
      const price = hcSend.servicePrice(row);
      if (price != null) group.prices[row.title] = price;
    }
    res.json([...groups.values()]);
  } catch { res.status(500).json({error: 'Не удалось загрузить услуги.'}); }
});

router.post('/sync-goods-categories', auth, (_req,res) => res.sendStatus(410));

router.get('/product-tree', auth, async (req, res) => {
  try {
    const { search = '' } = req.query;
    const salonId = req.user.salonId;
    const rows = await db.any(
      `SELECT title,
              COALESCE(NULLIF(trim(COALESCE(local_category,category_title)), ''), 'Без категории') AS cat
         FROM yclients_goods_catalog
        WHERE salon_id = $1
          AND NOT is_archived AND stock_active
          AND title IS NOT NULL AND trim(title) != ''
          AND ($2 = '' OR lower(title) LIKE '%' || lower($2) || '%')
        ORDER BY lower(trim(title))
        LIMIT 1000`,
      [salonId, search]
    );
    const grouped = Object.create(null);
    for (const r of rows) {
      if (isBlacklisted(r.cat)) continue;
      if (!grouped[r.cat]) grouped[r.cat] = [];
      grouped[r.cat].push(r.title);
    }
    const result = Object.entries(grouped)
      .sort(([a], [b]) => a.localeCompare(b, 'ru'))
      .map(([cat, items]) => ({ cat, items }));
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Prescriptions CRUD ────────────────────────────────────────
function parseOptionalId(value) {
  if (value == null || value === '') return null;
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+$/.test(String(value))) return undefined;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : undefined;
}

router.get('/journal-context', auth, journalRole, viewSheet, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const rawId = req.query.record_id;
    const id = typeof rawId === 'string' && /^-?\d+$/.test(rawId) ? Number(rawId) : 0;
    if (!Number.isSafeInteger(id) || id === 0) {
      return res.status(400).json({ error: 'Некорректный идентификатор записи.' });
    }
    const { salonId } = req.user;
    const scope = await visitScope(req);
    const queuedId = id < 0 ? -id : null;
    let journalId = id;
    if (queuedId) {
      const context = await visitLink.localVisit(db, salonId, queuedId, undefined, true, scope);
      if (!context.mapped) return res.json(forEmployee(req, context));
      journalId = context.mapped;
    }

    const context = await visitLink.historical(db, salonId, journalId, {mapped: !!queuedId, scope});
    res.json(forEmployee(req, context));
  } catch (e) {
    return visitError(res, e);
  }
});

function visitError(res, e) {
  if (e.code === 'journal_forbidden') return res.status(403).json({error:'Нет доступа к визиту.'});
  return res.status(e.prescriptionStatus || 500).json({error: e.prescriptionStatus ? e.message : 'Не удалось обработать лист назначения.'});
}

function allowPrescriptionList(req, res, next) {
  if (req.query.current_record_id !== undefined || req.query.current_journal_record_id !== undefined) return journalRole(req, res, next);
  next();
}

router.get('/', auth, allowPrescriptionList, viewSheet, async (req, res) => {
  try {
    const { search = '', page = 1, limit = 20 } = req.query;
    const clientId = parseOptionalId(req.query.client_id);
    const recordId = parseOptionalId(req.query.current_record_id);
    const createId = visitLink.createId(req.query.current_journal_record_id);
    if (req.query.current_journal_record_id !== undefined && (!createId || !clientId || recordId)) {
      return res.status(400).json({error: 'Проверьте ссылку на визит.'});
    }
    if ((req.query.client_id !== undefined && !clientId)
        || (req.query.current_record_id !== undefined && (!recordId || !clientId))) {
      return res.status(400).json({ error: 'Некорректный идентификатор клиента или записи.' });
    }
    const { salonId } = req.user;
    const scope = createId || recordId ? await visitScope(req) : null;
    if (createId) await visitLink.localVisit(db, salonId, createId, clientId, false, scope);
    if (recordId) await visitLink.historical(db, salonId, recordId, {expectedClient:clientId, scope});
    const where = `p.salon_id=$1 AND ($2='' OR c.name ILIKE '%'||$2||'%' ${req.appointmentAccess.viewPhone ? "OR c.phone ILIKE '%'||$2||'%'" : ''})
                   AND ($3::int IS NULL OR c.id=$3)`;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const rows = await db.any(
      `SELECT p.id, p.created_at, p.updated_at, p.notes,
              ${courseDates}, r.id AS record_id, -p.journal_create_id AS journal_record_id,
              c.id as client_id, c.name as client_name, c.phone as client_phone,
              u.name as specialist_name, u.position as specialist_position,
              (
                WITH days AS (
                  SELECT generate_series(
                    p.start_date,
                    LEAST(COALESCE(p.end_date, CURRENT_DATE), CURRENT_DATE),
                    '1 day'::interval
                  )::date AS d
                ),
                expected AS (
                  SELECT COUNT(*) AS n
                    FROM days d
                    JOIN home_care_items i ON i.prescription_id = p.id
                                          AND i.time_of_day IN ('morning','evening','additional')
                   WHERE i.days_of_week IS NULL
                      OR cardinality(i.days_of_week) = 0
                      OR (EXTRACT(ISODOW FROM d.d)::int - 1) = ANY(i.days_of_week)
                ),
                done AS (
                  SELECT COUNT(*) AS n
                    FROM home_care_completions c2
                    JOIN home_care_items i ON i.id = c2.item_id
                   WHERE i.prescription_id = p.id
                     AND i.time_of_day IN ('morning','evening','additional')
                     AND c2.client_id = p.client_id
                     AND c2.completion_date BETWEEN
                           p.start_date AND
                           LEAST(COALESCE(p.end_date, CURRENT_DATE), CURRENT_DATE)
                )
                SELECT CASE
                         WHEN (SELECT n FROM expected) = 0 THEN NULL
                         ELSE ROUND(100.0 * (SELECT n FROM done) / (SELECT n FROM expected))::int
                       END
              ) AS adherence_pct
       FROM home_care_prescriptions p
       LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       LEFT JOIN records r ON r.id=p.record_id AND r.salon_id=p.salon_id
       LEFT JOIN users u ON u.id=p.specialist_id AND u.salon_id=p.salon_id
       WHERE ${where}
       ORDER BY CASE WHEN ${createId ? "p.journal_create_id" : "r.id"}=$4 THEN 0 ELSE 1 END, p.created_at DESC, p.id DESC LIMIT $5 OFFSET $6`,
      [salonId, search, clientId, createId || recordId, parseInt(limit), offset]
    );
    const total = await db.one(
      `SELECT COUNT(*) FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       WHERE ${where}`,
      [salonId, search, clientId]
    );
    res.json({ rows: forEmployee(req, rows), total: parseInt(total.count) });
  } catch (e) { return visitError(res, e); }
});

router.get('/:id/preview', auth, viewSheet, async (req, res) => {
  try {
    const p = await db.oneOrNone(
      `SELECT p.*, c.name as client_name, c.phone as client_phone, u.name as specialist_name, u.position as specialist_position, s.name as salon_name
       FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       LEFT JOIN users u ON u.id=p.specialist_id AND u.salon_id=p.salon_id LEFT JOIN salons s ON s.id=p.salon_id
       WHERE p.id=$1 AND p.salon_id=$2`, [req.params.id, req.user.salonId]
    );
    if (!p) return res.status(404).json({ error: 'Not found' });
    const items = await db.any('SELECT * FROM home_care_items WHERE prescription_id=$1 ORDER BY time_of_day, sort_order', [req.params.id]);
    const tmpl = await loadTemplateConfig(req.user.salonId, p.salon_name);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildHomeCareHtml(forEmployee(req, { ...p, items }), tmpl));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Собирает PDF назначения салона. null — назначения нет (или чужой салон).
// title — заголовок документа (вкладка браузера / свойства PDF).
async function renderPrescriptionPdf(salonId, id, { title, viewPhone = true } = {}) {
  const p = await db.oneOrNone(
    `SELECT p.*, c.name as client_name, c.phone as client_phone, u.name as specialist_name, u.position as specialist_position, s.name as salon_name
     FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
     LEFT JOIN users u ON u.id=p.specialist_id AND u.salon_id=p.salon_id LEFT JOIN salons s ON s.id=p.salon_id
     WHERE p.id=$1 AND p.salon_id=$2`, [id, salonId]
  );
  if (!p) return null;
  const items = await db.any('SELECT * FROM home_care_items WHERE prescription_id=$1 ORDER BY time_of_day, sort_order', [id]);
  const prescription = viewPhone ? { ...p, items } : redactPhones({ ...p, items });
  const tmpl = await loadTemplateConfig(salonId, prescription.salon_name);
  const html = buildHomeCareHtml(prescription, tmpl);
  let browser;
  try {
    browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'], headless: true });
    const pg = await browser.newPage();
    await pg.setContent(html, { waitUntil: 'load', timeout: 30000 });
    if (title) await pg.evaluate((t) => { document.title = t; }, title);
    await pg.evaluate(() => new Promise(r => setTimeout(r, 1200)));
    const pdfData = await pg.pdf({ format: 'A4', printBackground: true, margin: { top:'10mm', bottom:'12mm', left:'13mm', right:'13mm' } });
    return { prescription, pdf: Buffer.isBuffer(pdfData) ? pdfData : Buffer.from(pdfData) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

router.get('/:id/pdf', auth, viewSheet, async (req, res) => {
  try {
    const r = await renderPrescriptionPdf(req.user.salonId, req.params.id, req.appointmentAccess);
    if (!r) return res.status(404).json({ error: 'Not found' });
    const clientName = (r.prescription.client_name || 'назначение').replace(/[^а-яёa-z0-9_\- ]/gi,'').slice(0,30);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('Домашний уход — ' + clientName)}.pdf`);
    res.send(r.pdf);
  } catch (e) {
    logger.error('PDF generation failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── «Лист назначения» в мессенджер клиента ────────────────────
// Последнее личное входящее клиента по каждому каналу (группы отсечены).
async function loadLastIncoming(salonId, phone) {
  const variants = hcSend.phoneVariants(phone);
  if (!variants.length) return [];
  return db.any(
    `SELECT DISTINCT ON (channel) channel, phone, chat_id, msg_ts
       FROM chatpush_messages
      WHERE salon_id = $1 AND direction = 'incoming' AND phone = ANY($2)
        AND channel IN ('whatsapp','tdlib','max')
        AND COALESCE(chat_id,'') NOT LIKE '-%'
      ORDER BY channel, msg_ts DESC NULLS LAST, id DESC`, [salonId, variants]);
}

async function loadSendOptions(salonId, id) {
  const p = await db.oneOrNone(
    `SELECT p.id, c.name AS client_name, c.phone AS client_phone
       FROM home_care_prescriptions p LEFT JOIN clients c ON c.id = p.client_id AND c.salon_id = p.salon_id
      WHERE p.id = $1 AND p.salon_id = $2`, [id, salonId]);
  if (!p) return null;
  const opts = hcSend.channelOptions(p.client_phone, await loadLastIncoming(salonId, p.client_phone));
  return { ...opts, clientName: p.client_name || null, phone: p.client_phone || null };
}

// GET /:id/send-options — какие мессенджеры доступны для клиента назначения.
router.get('/:id/send-options', auth, viewSheet, async (req, res) => {
  try {
    const o = await loadSendOptions(req.user.salonId, req.params.id);
    if (!o) return res.status(404).json({ error: 'Назначение не найдено' });
    res.json({
      clientName: forEmployee(req, o.clientName), phone: req.appointmentAccess.viewPhone ? o.phone : '***********', defaultChannel: o.defaultChannel,
      configured: transport.configured(),
      channels: o.channels.map(c => ({ channel: c.channel, label: c.label, available: c.available, reason: c.reason })),
    });
  } catch (e) {
    logger.error(`send-options failed: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// POST /:id/send {channel} — PDF назначения файлом «Лист назначения».
// Авторство 'system' ДО отправки: эхо подписи иначе читалось бы ответом
// администратора и ставило Милу на паузу (как у автоуведомлений).
router.post('/:id/send', auth, editSheet, async (req, res) => {
  try {
    const salonId = req.user.salonId;
    const channel = String((req.body && req.body.channel) || '').trim();
    const o = await loadSendOptions(salonId, req.params.id);
    if (!o) return res.status(404).json({ error: 'Назначение не найдено' });
    const opt = o.channels.find(c => c.channel === channel);
    if (!opt) return res.status(400).json({ error: 'Выберите мессенджер' });
    if (!opt.available) return res.status(422).json({ error: opt.reason || 'Мессенджер недоступен' });
    if (!transport.configured()) return res.status(503).json({ error: 'Мессенджеры клиники не подключены' });

    const r = await renderPrescriptionPdf(salonId, req.params.id, { title: hcSend.CAPTION });
    if (!r) return res.status(404).json({ error: 'Назначение не найдено' });

    const key = opt.params.phone || opt.params.tdlib_user_id || o.dialogKey;
    await authorship.remember(salonId, key, hcSend.CAPTION, 'system');
    const delivery = await transport.sendFile(salonId, {
      fileName: hcSend.FILE_NAME, caption: hcSend.CAPTION, type: 'document', ...opt.params,
    }, r.pdf, 'application/pdf');
    logger.info(`prescription ${req.params.id} sent ${channel} to ${key}: delivery=${delivery && delivery.id} (${r.pdf.length} b) by user ${req.user.userId || req.user.id || '?'}`);
    if (channel === 'whatsapp') {
      try {
        await persistWhatsappOutgoing(salonId, {
          delivery, phone: opt.params.phone, chatId: null, text: hcSend.CAPTION,
          msgType: 'document', fileUrl: null, mimeType: 'application/pdf', authoredBy: 'system',
        });
      } catch (e) { logger.error(`persist whatsapp outgoing failed: ${e.message}`); }
    }
    res.json({ ok: true, channel, label: opt.label, deliveryId: delivery && delivery.id, status: delivery && delivery.status_description });
  } catch (e) {
    logger.error(`prescription send failed: ${e.message}`);
    res.status(502).json({ error: 'Не удалось отправить: ' + e.message });
  }
});

// Register the legacy static path first, retaining its sheet permissions.
require('./home-care-template-settings').registerSettings(router, '/template-settings', [viewSheet], [editSheet]);

router.get('/:id', auth, viewSheet, async (req, res) => {
  try {
    const p = await db.oneOrNone(
      `SELECT p.*, ${courseDates}, c.name as client_name, c.phone as client_phone, u.name as specialist_name, u.position as specialist_position, s.name as salon_name
       FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       LEFT JOIN users u ON u.id=p.specialist_id AND u.salon_id=p.salon_id LEFT JOIN salons s ON s.id=p.salon_id
       WHERE p.id=$1 AND p.salon_id=$2`, [req.params.id, req.user.salonId]
    );
    if (!p) return res.status(404).json({ error: 'Not found' });
    const items = await db.any('SELECT * FROM home_care_items WHERE prescription_id=$1 ORDER BY time_of_day, sort_order', [req.params.id]);
    res.json(forEmployee(req, { ...p, items }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', auth, journalRole, editSheet, async (req, res) => {
  try {
    const { client_id, face_procedures, body_procedures, hair_procedures, vitamins, notes, items = [], record_id, start_date, end_date } = req.body;
    const clientId = parseOptionalId(client_id);
    const recordId = parseOptionalId(record_id);
    const createId = visitLink.createId(req.body.journal_record_id);
    if (createId === undefined || (createId && (!clientId || recordId)) || clientId === undefined || recordId === undefined || !Array.isArray(items)) {
      return res.status(400).json({ error: 'Invalid client_id, record_id or items' });
    }
    const startDateValue = start_date || new Date().toISOString().slice(0, 10);
    const endDateValue   = end_date || null;
    function normalizeDays(raw) {
      if (!Array.isArray(raw)) return null;
      const cleaned = [...new Set(raw
        .map(n => parseInt(n, 10))
        .filter(n => Number.isInteger(n) && n >= 0 && n <= 6))]
        .sort((a, b) => a - b);
      // Empty or all 7 days = daily (NULL in DB)
      if (cleaned.length === 0 || cleaned.length === 7) return null;
      return cleaned;
    }
    const scope = recordId || createId ? await visitScope(req) : null;
    const p = await withTransaction(async client => {
      if (clientId) {
        const check = await client.query('SELECT id FROM clients WHERE id=$1 AND salon_id=$2', [clientId, req.user.salonId]);
        if (!check.rows[0]) return null;
      }
      if (recordId || createId) await visitLink.checkWrite(client, req.user.salonId, {recordId, createId, scope}, clientId);
      const createdResult = await client.query(
        `INSERT INTO home_care_prescriptions
         (salon_id, client_id, specialist_id, face_procedures, body_procedures,
          hair_procedures, vitamins, notes, record_id, start_date, end_date, journal_create_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [
        req.user.salonId, clientId, req.user.userId,
        face_procedures || null, body_procedures || null,
        hair_procedures || null, vitamins || null, notes || null,
        recordId, startDateValue, endDateValue, createId,
        ]
      );
      const created = createdResult.rows[0];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        await client.query(
        `INSERT INTO home_care_items
           (prescription_id, time_of_day, category, product_name, instructions, sort_order, days_of_week, price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [created.id, it.time_of_day, it.category, it.product_name, it.instructions || null, i, normalizeDays(it.days_of_week), hcSend.itemPrice(it)]
        );
      }
      return created;
    });
    if (!p) return res.status(404).json({ error: 'Client or record not found' });
    if (clientId) sendPrescriptionPush(req.user.salonId, clientId, p.id);
    res.json({ id: p.id });
  } catch (e) { return visitError(res, e); }
});

router.put('/:id', auth, journalRole, editSheet, async (req, res) => {
  try {
    const { client_id, face_procedures, body_procedures, hair_procedures, vitamins, notes, items = [], record_id, start_date, end_date } = req.body;
    const clientId = parseOptionalId(client_id);
    const requestedRecordId = parseOptionalId(record_id);
    const prescriptionId = parseOptionalId(req.params.id);
    const requestedCreateId = visitLink.createId(req.body.journal_record_id);
    if (requestedCreateId === undefined || (requestedCreateId && requestedRecordId) || prescriptionId == null || clientId === undefined || requestedRecordId === undefined || !Array.isArray(items)) {
      return res.status(400).json({ error: 'Invalid client_id, record_id or items' });
    }
    const startDateValue = start_date || new Date().toISOString().slice(0, 10);
    const endDateValue   = end_date || null;
    function normalizeDays(raw) {
      if (!Array.isArray(raw)) return null;
      const cleaned = [...new Set(raw
        .map(n => parseInt(n, 10))
        .filter(n => Number.isInteger(n) && n >= 0 && n <= 6))]
        .sort((a, b) => a - b);
      // Empty or all 7 days = daily (NULL in DB)
      if (cleaned.length === 0 || cleaned.length === 7) return null;
      return cleaned;
    }
    // An omitted link can retain a saved visit. Resolve policy before taking
    // the transaction connection and enforce it only for linked sheets.
    const scope = await visitScope(req).catch(e => {
      if (e.code === 'journal_forbidden') return {limited:true,check:()=>{throw e;}};
      throw e;
    });
    const updated = await withTransaction(async client => {
      const existing = await client.query('SELECT id, record_id, journal_create_id, client_id FROM home_care_prescriptions WHERE id=$1 AND salon_id=$2 FOR UPDATE', [prescriptionId, req.user.salonId]);
      if (!existing.rows[0]) return false;
      const createId = req.body.journal_record_id === undefined ? existing.rows[0].journal_create_id : requestedCreateId;
      if (existing.rows[0].journal_create_id && (Number(existing.rows[0].client_id) !== clientId ||
          Number(existing.rows[0].journal_create_id) !== Number(createId))) return false;
      const recordId = record_id === undefined ? existing.rows[0].record_id : requestedRecordId;
      if (clientId) {
        const check = await client.query('SELECT id FROM clients WHERE id=$1 AND salon_id=$2', [clientId, req.user.salonId]);
        if (!check.rows[0]) return false;
      }
      if (createId && (recordId || !clientId)) return false;
      if (recordId || createId) await visitLink.checkWrite(client, req.user.salonId, {recordId, createId, scope}, clientId);
      await client.query(
      `UPDATE home_care_prescriptions
          SET client_id=$1, face_procedures=$2, body_procedures=$3,
              hair_procedures=$4, vitamins=$5, notes=$6, record_id=$7,
              start_date=$8, end_date=$9, journal_create_id=$12, updated_at=NOW()
        WHERE id=$10 AND salon_id=$11`,
      [
        clientId, face_procedures || null, body_procedures || null,
        hair_procedures || null, vitamins || null, notes || null,
        recordId, startDateValue, endDateValue, prescriptionId, req.user.salonId, createId,
      ]
      );
      await client.query('DELETE FROM home_care_items WHERE prescription_id=$1', [prescriptionId]);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        await client.query(
        `INSERT INTO home_care_items
           (prescription_id, time_of_day, category, product_name, instructions, sort_order, days_of_week, price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [prescriptionId, it.time_of_day, it.category, it.product_name, it.instructions || null, i, normalizeDays(it.days_of_week), hcSend.itemPrice(it)]
        );
      }
      return true;
    });
    if (!updated) return res.status(404).json({ error: 'Prescription, client or record not found' });
    res.json({ ok: true });
  } catch (e) { return visitError(res, e); }
});

router.delete('/:id', auth, editSheet, async (req, res) => {
  try {
    await db.query('DELETE FROM home_care_prescriptions WHERE id=$1 AND salon_id=$2', [req.params.id, req.user.salonId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/home-care/:id/adherence-history[?date=YYYY-MM-DD]
// Heatmap data for admin: per-day expected/completed for the course range.
// If `date` query is given, also returns items_for_day for that date.
router.get('/:id/adherence-history', auth, viewSheet, async (req, res) => {
  try {
    const presc = await db.oneOrNone(
      `SELECT id, salon_id, client_id, start_date, end_date
         FROM home_care_prescriptions
        WHERE id = $1 AND salon_id = $2`,
      [req.params.id, req.user.salonId]
    );
    if (!presc) return res.status(404).json({ error: 'Назначение не найдено' });

    const itemsCount = await db.one(
      `SELECT COUNT(*)::int AS n FROM home_care_items i
         JOIN home_care_prescriptions p ON p.id=i.prescription_id AND p.salon_id=$2
        WHERE i.prescription_id = $1
          AND time_of_day IN ('morning','evening','additional')`,
      [presc.id, req.user.salonId]
    );

    const days = await adherenceDays(presc, req.user.salonId, presc.client_id);

    const response = {
      prescription: {
        id: presc.id,
        start_date: presc.start_date,
        end_date:   presc.end_date,
        items_count: itemsCount.n,
      },
      days,
    };

    if (req.query.date) {
      const dateStr = String(req.query.date);
      // YYYY-MM-DD only; do not trust input
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ error: 'Неверный формат date (нужно YYYY-MM-DD)' });
      }
      response.items_for_day = await db.any(
        `SELECT
           i.id,
           i.time_of_day,
           i.product_name,
           i.instructions,
           CASE WHEN c.id IS NOT NULL THEN true ELSE false END AS completed,
           c.completed_at
         FROM home_care_items i
         JOIN home_care_prescriptions p ON p.id=i.prescription_id AND p.salon_id=$4
         LEFT JOIN home_care_completions c
                ON c.item_id  = i.id
               AND c.client_id = $1
               AND c.completion_date = $2::date
         WHERE i.prescription_id = $3
           AND i.time_of_day IN ('morning','evening','additional')
           AND (i.days_of_week IS NULL
                OR cardinality(i.days_of_week) = 0
                OR (EXTRACT(ISODOW FROM $2::date)::int - 1) = ANY(i.days_of_week))
         ORDER BY
           CASE i.time_of_day
             WHEN 'morning' THEN 1
             WHEN 'evening' THEN 2
             WHEN 'additional' THEN 3
           END,
           i.sort_order`,
        [presc.client_id, dateStr, presc.id, req.user.salonId]
      );
    }

    res.json(forEmployee(req, { success: true, ...response }));
  } catch (e) {
    console.error('[Adherence history error]', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
