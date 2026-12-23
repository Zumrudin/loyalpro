const router    = require('express').Router();
const path      = require('path');
const fs        = require('fs');
const multer    = require('multer');
const puppeteer = require('puppeteer');
const axios     = require('axios');
const { db, withTransaction } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { ycGet } = require('../services/yclients');
const { getTreeCache, setTreeCache } = require('../services/yclients');
const { syncGoodsCategories }        = require('../services/home-care');
const { isBlacklisted }              = require('../services/yclients-goods-catalog');
const { buildHomeCareHtml, BRAND_CONFIG } = require('../homecare-template');
const config = require('../config');
const { createLogger } = require('../logger');
const logger = createLogger('HomeCare');
const transport = require('../services/messaging/transport');
const authorship = require('../services/outgoing-authorship');
const { persistWhatsappOutgoing } = require('../services/chat-persist');
const hcSend = require('../services/home-care-send');
const { applyOverlay } = require('../services/journal/overlay');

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

const journalRole = requireRole('owner', 'admin', 'admin_cashier', 'specialist');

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

// ── Multer upload (for template images) ──────────────────────
const { imageFileFilter, validateImageBuffer } = require('../utils/upload-validator');

const uploadsDir = path.join(__dirname, '../../frontend/uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// memoryStorage so we validate buffer before disk write. SVG removed (XSS vector).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: imageFileFilter,
});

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
      `SELECT title, yclients_good_id AS id, category_title
         FROM yclients_goods_catalog
        WHERE salon_id = $1
          AND NOT is_archived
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

router.get('/services', auth, async (req, res) => {
  try {
    const { search = '', limit = 10 } = req.query;
    res.json(await db.any(
      `SELECT DISTINCT ON (lower(trim(svc->>'title'))) svc->>'title' AS title, (svc->>'id')::text AS id
       FROM records r, jsonb_array_elements(COALESCE(r.services,'[]'::jsonb)) svc
       WHERE r.salon_id=$1 AND svc->>'title' IS NOT NULL AND trim(svc->>'title')!=''
         AND ($2='' OR svc->>'title' ILIKE '%'||$2||'%')
       ORDER BY lower(trim(svc->>'title')), svc->>'title' LIMIT $3`,
      [req.user.salonId, search, parseInt(limit)]
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/service-tree', auth, async (req, res) => {
  try {
    const { search = '' } = req.query;
    const salonId = req.user.salonId;
    if (!search) {
      const cached = getTreeCache(salonId);
      if (cached?.services) return res.json(cached.services);
    }
    const salon = await db.one('SELECT * FROM salons WHERE id=$1', [salonId]);
    let grouped = {};
    const prices = {};
    if (salon.yclients_company_id && salon.yclients_user_token) {
      const cats = await ycGet(salon, `/service_categories/${salon.yclients_company_id}`);
      const catMap = {};
      for (const c of (cats || [])) catMap[c.id] = c.title;
      const services = await ycGet(salon, `/services/${salon.yclients_company_id}`);
      // Цены — из management-каталога (там ВСЕ услуги, booking-каталог отдаёт
      // только онлайн-записываемые); не ответил — берём цены booking-каталога.
      const mgmt = await ycGet(salon, `/company/${salon.yclients_company_id}/services/`, {}).catch(() => null);
      const priceByTitle = hcSend.priceIndex(Array.isArray(mgmt) ? mgmt : [], services || []);
      for (const s of (services || [])) {
        if (!s.title) continue;
        if (search && !s.title.toLowerCase().includes(search.toLowerCase())) continue;
        const cat = catMap[s.category_id] || 'Без категории';
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push(s.title);
        const pr = priceByTitle.get(hcSend.titleKey(s.title));
        if (pr != null) { if (!prices[cat]) prices[cat] = {}; prices[cat][s.title] = pr; }
      }
    } else {
      const { rows } = await db.query(
        `SELECT DISTINCT ON (lower(trim(svc->>'title'))) svc->>'title' AS title
         FROM records r, jsonb_array_elements(COALESCE(r.services,'[]'::jsonb)) svc
         WHERE r.salon_id=$1 AND svc->>'title' IS NOT NULL AND trim(svc->>'title')!=''
           AND ($2='' OR svc->>'title' ILIKE '%'||$2||'%')
         ORDER BY lower(trim(svc->>'title'))`,
        [salonId, search]
      );
      grouped['Услуги'] = rows.map(r => r.title);
    }
    const result = Object.entries(grouped).sort(([a],[b])=>a.localeCompare(b,'ru')).map(([cat,items])=>({cat,items,prices:prices[cat]||{}}));
    if (!search) setTreeCache(salonId, 'services', result);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/sync-goods-categories', auth, async (req, res) => {
  try {
    const salon = await db.one('SELECT * FROM salons WHERE id=$1', [req.user.salonId]);
    if (!salon.yclients_company_id || !salon.yclients_user_token)
      return res.status(400).json({ error: 'YClients не подключён' });
    res.json(await syncGoodsCategories(salon));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/product-tree', auth, async (req, res) => {
  try {
    const { search = '' } = req.query;
    const salonId = req.user.salonId;
    if (!search) {
      const cached = getTreeCache(salonId);
      if (cached?.products) return res.json(cached.products);
    }
    const rows = await db.any(
      `SELECT title,
              COALESCE(NULLIF(trim(category_title), ''), 'Без категории') AS cat
         FROM yclients_goods_catalog
        WHERE salon_id = $1
          AND NOT is_archived
          AND title IS NOT NULL AND trim(title) != ''
          AND ($2 = '' OR lower(title) LIKE '%' || lower($2) || '%')
        ORDER BY lower(trim(title))
        LIMIT 1000`,
      [salonId, search]
    );
    const grouped = {};
    for (const r of rows) {
      if (isBlacklisted(r.cat)) continue;
      if (!grouped[r.cat]) grouped[r.cat] = [];
      grouped[r.cat].push(r.title);
    }
    const result = Object.entries(grouped)
      .sort(([a], [b]) => a.localeCompare(b, 'ru'))
      .map(([cat, items]) => ({ cat, items }));
    if (!search) setTreeCache(salonId, 'products', result);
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
    const queuedId = id < 0 ? -id : null;
    let journalId = id;
    const pending = 'Запись ещё не синхронизирована. Повторите после отправки в YClients.';
    if (queuedId) {
      const row = await db.oneOrNone(
        `SELECT yclients_record_id FROM journal_outbox
          WHERE salon_id=$1 AND id=$2 AND overlay->>'kind'='create'
            AND (status<>'cancelled' OR yclients_record_id IS NOT NULL)`, [salonId, queuedId]);
      if (!row) return res.status(404).json({ error: 'Запись не найдена.' });
      if (row.yclients_record_id == null) return res.status(409).json({ error: pending });
      journalId = row.yclients_record_id;
    }

    const record = await db.oneOrNone(
      `SELECT r.id AS record_id, c.id AS client_id, c.name AS client_name,
              c.yclients_client_id AS client_yclients_id,
              CASE WHEN r.raw_payload IS NULL THEN r.yclients_client_id::text
                   ELSE r.raw_payload#>>'{client,id}' END AS record_yclients_client_id,
              r.raw_payload->>'last_change_date' AS last_change_date
         FROM records r LEFT JOIN clients c ON c.id=r.client_id AND c.salon_id=r.salon_id
        WHERE r.salon_id=$1 AND r.yclients_record_id=$2 AND r.status IS DISTINCT FROM 'deleted'`, [salonId, journalId]);
    if (!record) return queuedId
      ? res.status(409).json({ error: pending })
      : res.status(404).json({ error: 'Запись не найдена в ЛоялПро.' });
    if (!record.client_id || !Number(record.record_yclients_client_id)) {
      return res.status(404).json({ error: 'У записи нет синхронизированного клиента.' });
    }

    // The mirror can retain an old local client_id while a client change is in flight.
    // Use the same overlay as the journal card and check its identity before opening prescriptions.
    const base = { id: journalId, client: { id: record.record_yclients_client_id }, last_change_date: record.last_change_date };
    const changes = await db.any(
      `SELECT id, status, yclients_record_id, overlay, created_at, updated_at FROM journal_outbox
        WHERE salon_id=$1 AND yclients_record_id=$2 AND overlay->>'kind'='patch'
          AND (overlay->'patch' ? 'client' OR overlay->'patch'->>'deleted'='true')
          AND (status IN ('queued','running','failed') OR (status='done' AND updated_at>NOW()-interval '5 minutes'))`,
      [salonId, journalId]);
    const [current] = applyOverlay([base], changes);
    if (current.deleted) return res.status(404).json({ error: 'Запись не найдена.' });
    if (String(current.client?.id) !== String(record.client_yclients_id)
        || String(base.client.id) !== String(record.client_yclients_id)) {
      return res.status(409).json({ error: 'Клиент записи ещё не синхронизирован. Обновите карточку после синхронизации.' });
    }
    const { client_id, client_name, record_id } = record;
    res.json(forEmployee(req, { client_id, client_name, record_id }));
  } catch {
    res.status(500).json({ error: 'Не удалось загрузить данные записи.' });
  }
});

function allowPrescriptionList(req, res, next) {
  if (req.query.current_record_id !== undefined) return journalRole(req, res, next);
  next();
}

router.get('/', auth, allowPrescriptionList, viewSheet, async (req, res) => {
  try {
    const { search = '', page = 1, limit = 20 } = req.query;
    const clientId = parseOptionalId(req.query.client_id);
    const recordId = parseOptionalId(req.query.current_record_id);
    if ((req.query.client_id !== undefined && !clientId)
        || (req.query.current_record_id !== undefined && (!recordId || !clientId))) {
      return res.status(400).json({ error: 'Некорректный идентификатор клиента или записи.' });
    }
    const { salonId } = req.user;
    if (recordId) {
      res.set('Cache-Control', 'no-store');
      const record = await db.oneOrNone(
        `SELECT id FROM records WHERE salon_id=$1 AND id=$2 AND client_id=$3 AND status IS DISTINCT FROM 'deleted'`,
        [salonId, recordId, clientId]);
      if (!record) return res.status(404).json({ error: 'Запись клиента не найдена.' });
    }
    const where = `p.salon_id=$1 AND ($2='' OR c.name ILIKE '%'||$2||'%' ${req.appointmentAccess.viewPhone ? "OR c.phone ILIKE '%'||$2||'%'" : ''})
                   AND ($3::int IS NULL OR c.id=$3)`;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const rows = await db.any(
      `SELECT p.id, p.created_at, p.updated_at, p.notes,
              p.start_date, p.end_date, r.id AS record_id,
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
       ORDER BY CASE WHEN r.id=$4 THEN 0 ELSE 1 END, p.created_at DESC, p.id DESC LIMIT $5 OFFSET $6`,
      [salonId, search, clientId, recordId, parseInt(limit), offset]
    );
    const total = await db.one(
      `SELECT COUNT(*) FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       WHERE ${where}`,
      [salonId, search, clientId]
    );
    res.json({ rows: forEmployee(req, rows), total: parseInt(total.count) });
  } catch (e) { res.status(500).json({ error: e.message }); }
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

router.get('/:id', auth, viewSheet, async (req, res) => {
  try {
    const p = await db.oneOrNone(
      `SELECT p.*, c.name as client_name, c.phone as client_phone, u.name as specialist_name, u.position as specialist_position, s.name as salon_name
       FROM home_care_prescriptions p LEFT JOIN clients c ON c.id=p.client_id AND c.salon_id=p.salon_id
       LEFT JOIN users u ON u.id=p.specialist_id AND u.salon_id=p.salon_id LEFT JOIN salons s ON s.id=p.salon_id
       WHERE p.id=$1 AND p.salon_id=$2`, [req.params.id, req.user.salonId]
    );
    if (!p) return res.status(404).json({ error: 'Not found' });
    const items = await db.any('SELECT * FROM home_care_items WHERE prescription_id=$1 ORDER BY time_of_day, sort_order', [req.params.id]);
    res.json(forEmployee(req, { ...p, items }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', auth, editSheet, async (req, res) => {
  try {
    const { client_id, face_procedures, body_procedures, hair_procedures, vitamins, notes, items = [], record_id, start_date, end_date } = req.body;
    const clientId = parseOptionalId(client_id);
    const recordId = parseOptionalId(record_id);
    if (clientId === undefined || recordId === undefined || !Array.isArray(items)) {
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
    const p = await withTransaction(async client => {
      if (clientId) {
        const check = await client.query('SELECT id FROM clients WHERE id=$1 AND salon_id=$2', [clientId, req.user.salonId]);
        if (!check.rows[0]) return null;
      }
      if (recordId) {
        const check = await client.query(
          'SELECT id FROM records WHERE id=$1 AND salon_id=$2 AND ($3::int IS NULL OR client_id IS NULL OR client_id=$3)',
          [recordId, req.user.salonId, clientId]
        );
        if (!check.rows[0]) return null;
      }
      const createdResult = await client.query(
        `INSERT INTO home_care_prescriptions
         (salon_id, client_id, specialist_id, face_procedures, body_procedures,
          hair_procedures, vitamins, notes, record_id, start_date, end_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
        req.user.salonId, clientId, req.user.userId,
        face_procedures || null, body_procedures || null,
        hair_procedures || null, vitamins || null, notes || null,
        recordId, startDateValue, endDateValue,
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', auth, editSheet, async (req, res) => {
  try {
    const { client_id, face_procedures, body_procedures, hair_procedures, vitamins, notes, items = [], record_id, start_date, end_date } = req.body;
    const clientId = parseOptionalId(client_id);
    const requestedRecordId = parseOptionalId(record_id);
    const prescriptionId = parseOptionalId(req.params.id);
    if (prescriptionId == null || clientId === undefined || requestedRecordId === undefined || !Array.isArray(items)) {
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
    const updated = await withTransaction(async client => {
      const existing = await client.query('SELECT id, record_id FROM home_care_prescriptions WHERE id=$1 AND salon_id=$2 FOR UPDATE', [prescriptionId, req.user.salonId]);
      if (!existing.rows[0]) return false;
      const recordId = record_id === undefined ? existing.rows[0].record_id : requestedRecordId;
      if (clientId) {
        const check = await client.query('SELECT id FROM clients WHERE id=$1 AND salon_id=$2', [clientId, req.user.salonId]);
        if (!check.rows[0]) return false;
      }
      if (recordId) {
        const check = await client.query(
          'SELECT id FROM records WHERE id=$1 AND salon_id=$2 AND ($3::int IS NULL OR client_id IS NULL OR client_id=$3)',
          [recordId, req.user.salonId, clientId]
        );
        if (!check.rows[0]) return false;
      }
      await client.query(
      `UPDATE home_care_prescriptions
          SET client_id=$1, face_procedures=$2, body_procedures=$3,
              hair_procedures=$4, vitamins=$5, notes=$6, record_id=$7,
              start_date=$8, end_date=$9, updated_at=NOW()
        WHERE id=$10 AND salon_id=$11`,
      [
        clientId, face_procedures || null, body_procedures || null,
        hair_procedures || null, vitamins || null, notes || null,
        recordId, startDateValue, endDateValue, prescriptionId, req.user.salonId,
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', auth, editSheet, async (req, res) => {
  try {
    await db.query('DELETE FROM home_care_prescriptions WHERE id=$1 AND salon_id=$2', [req.params.id, req.user.salonId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Template Settings ─────────────────────────────────────────
router.get('/template-settings', auth, async (req, res) => {
  try {
    res.json(await db.oneOrNone(
      `SELECT template_logo_url, template_wm_url, template_accent_color, template_bg_color,
              template_text_color, template_logo_line1, template_logo_line2, template_subtitle,
              template_contact_phone, template_contact_web, template_contact_social
       FROM salons WHERE id=$1`, [req.user.salonId]
    ) || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/template-settings', auth, async (req, res) => {
  try {
    const { template_accent_color, template_bg_color, template_text_color,
            template_logo_line1, template_logo_line2, template_subtitle,
            template_contact_phone, template_contact_web, template_contact_social } = req.body;
    await db.query(
      `UPDATE salons SET template_accent_color=$1,template_bg_color=$2,template_text_color=$3,
       template_logo_line1=$4,template_logo_line2=$5,template_subtitle=$6,
       template_contact_phone=$7,template_contact_web=$8,template_contact_social=$9 WHERE id=$10`,
      [template_accent_color, template_bg_color, template_text_color,
       template_logo_line1, template_logo_line2, template_subtitle,
       template_contact_phone, template_contact_web, template_contact_social, req.user.salonId]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/template-settings/upload/:type', auth, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });

    const type = req.params.type;
    if (!['logo', 'wm'].includes(type)) return res.status(400).json({ error: 'Invalid type' });

    const v = validateImageBuffer(req.file.buffer, req.file.originalname);
    if (!v.ok) return res.status(400).json({ error: v.error });

    const col = type === 'logo' ? 'template_logo_url' : 'template_wm_url';
    let absPath = null;
    try {
      const filename = `salon_${req.user.salonId}_${type}_${Date.now()}${v.ext}`;
      absPath = path.join(uploadsDir, filename);
      fs.writeFileSync(absPath, req.file.buffer);
      const url = `/uploads/${filename}`;
      await db.query(`UPDATE salons SET ${col}=$1 WHERE id=$2`, [url, req.user.salonId]);
      res.json({ ok: true, url });
    } catch (e) {
      if (absPath) { try { fs.unlinkSync(absPath); } catch (_) {} }
      res.status(500).json({ error: e.message });
    }
  });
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
      `SELECT COUNT(*)::int AS n FROM home_care_items
        WHERE prescription_id = $1
          AND time_of_day IN ('morning','evening','additional')`,
      [presc.id]
    );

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
      [presc.start_date, presc.end_date, presc.id, presc.client_id]
    );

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
        [presc.client_id, dateStr, presc.id]
      );
    }

    res.json(forEmployee(req, { success: true, ...response }));
  } catch (e) {
    console.error('[Adherence history error]', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
