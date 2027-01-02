const router = require('express').Router();
const path   = require('path');
const fs     = require('fs');
const multer = require('multer');
const { db } = require('../db');
const { auth, requireRole } = require('../middleware/auth');
const { imageFileFilter, validateImageBuffer } = require('../utils/upload-validator');

const SALON_SETTINGS_FIELDS = Object.freeze([
  'id', 'name', 'city', 'timezone', 'logo_url',
  'yclients_company_id', 'yclients_card_type_id', 'yclients_card_type_name', 'yclients_chain_id',
  'yclients_partner_configured', 'yclients_user_configured',
  'yclients_web_session_configured', 'yclients_webhook_configured',
  'plan', 'max_users',
]);
const SALON_SETTINGS_SELECT = `
  SELECT id,name,city,timezone,logo_url,
    yclients_company_id,yclients_card_type_id,yclients_card_type_name,yclients_chain_id,
    (yclients_partner_token IS NOT NULL AND yclients_partner_token<>'') AS yclients_partner_configured,
    (yclients_user_token IS NOT NULL AND yclients_user_token<>'') AS yclients_user_configured,
    (yclients_web_cookie IS NOT NULL AND yclients_web_cookie<>'') AS yclients_web_session_configured,
    (yclients_webhook_secret IS NOT NULL AND yclients_webhook_secret<>'') AS yclients_webhook_configured,
    plan,max_users
  FROM salons WHERE id=$1`;
const OWNER_INTEGRATION_FIELDS = [
  'yclients_company_id', 'yclients_card_type_id', 'yclients_card_type_name', 'yclients_web_cookie',
];

function salonSettingsDto(row) {
  if (!row) return null;
  return Object.fromEntries(SALON_SETTINGS_FIELDS.map(field => [field, row[field]]));
}

const uploadsDir = path.join(__dirname, '../../frontend/uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// memoryStorage — валидируем содержимое до записи на диск (см. app-settings.js)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: imageFileFilter,
});

router.get('/', auth, async (req, res) => {
  try {
    const salon = await db.one(SALON_SETTINGS_SELECT, [req.user.salonId]);
    if (!salon) return res.status(404).json({ error: 'Салон не найден' });
    return res.json(salonSettingsDto(salon));
  } catch (e) {
    return res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

router.put('/', auth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    if (req.user.role !== 'owner' && OWNER_INTEGRATION_FIELDS.some(field => Object.hasOwn(req.body, field))) {
      return res.status(403).json({ error: 'Настройки интеграции изменяет только владелец' });
    }
    if (OWNER_INTEGRATION_FIELDS.some(field => Object.hasOwn(req.body, field))) return res.status(410).json({error:'Обмен отключён.'});
    const { name, city, timezone } = req.body;
    await db.query('UPDATE salons SET name=$1,city=$2,timezone=$3,updated_at=NOW() WHERE id=$4',
      [name, city, timezone, req.user.salonId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// ── Логотип филиала (используется как favicon веб-интерфейса) ──
// GET — публичный (в config.API_PUBLIC): favicon нужен до логина.
// Салон определяется как в app-settings: ?salon=N → минимальный id (single-tenant default).
router.get('/logo', async (req, res) => {
  try {
    const q = parseInt(req.query.salon, 10);
    let salonId = Number.isFinite(q) && q > 0 ? q : null;
    if (!salonId) {
      const fallback = await db.oneOrNone('SELECT id FROM salons ORDER BY id LIMIT 1');
      salonId = fallback?.id || null;
    }
    if (!salonId) return res.json({ logoUrl: null });
    const row = await db.oneOrNone('SELECT logo_url FROM salons WHERE id=$1', [salonId]);
    res.json({ logoUrl: row?.logo_url || null });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

router.post('/logo', auth, requireRole('owner', 'admin'), (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: 'Не удалось загрузить файл' });
    if (!req.file) return res.status(400).json({ error: 'Файл не загружен' });

    const v = validateImageBuffer(req.file.buffer, req.file.originalname);
    if (!v.ok) return res.status(400).json({ error: v.error });

    const salonId = req.user.salonId;
    let absPath = null;
    try {
      const filename = `salon_logo_${salonId}_${Date.now()}${v.ext}`;
      absPath = path.join(uploadsDir, filename);
      fs.writeFileSync(absPath, req.file.buffer);
      const logoUrl = `/uploads/${filename}`;

      const old = await db.oneOrNone('SELECT logo_url FROM salons WHERE id=$1', [salonId]);
      await db.query(
        'UPDATE salons SET logo_url=$1, updated_at=NOW() WHERE id=$2',
        [logoUrl, salonId]
      );
      if (old?.logo_url && old.logo_url.startsWith('/uploads/')) {
        fs.unlink(path.join(uploadsDir, path.basename(old.logo_url)), () => {});
      }
      res.json({ ok: true, logoUrl });
    } catch (e) {
      if (absPath) { try { fs.unlinkSync(absPath); } catch (_) {} }
      res.status(500).json({ error: 'Внутренняя ошибка сервера' });
    }
  });
});

router.delete('/logo', auth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    const salonId = req.user.salonId;
    const old = await db.oneOrNone('SELECT logo_url FROM salons WHERE id=$1', [salonId]);
    await db.query('UPDATE salons SET logo_url=NULL, updated_at=NOW() WHERE id=$1', [salonId]);
    if (old?.logo_url && old.logo_url.startsWith('/uploads/')) {
      fs.unlink(path.join(uploadsDir, path.basename(old.logo_url)), () => {});
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

// ── Webhook shared-secret management ────────────────────────────
// GET returns only configuration state. Rotation is retired.
// YClients does not provide body HMAC signatures.
router.get('/webhook-secret', auth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    const row = await db.oneOrNone(
      'SELECT yclients_webhook_secret FROM salons WHERE id=$1',
      [req.user.salonId]
    );
    res.json({ configured: !!row?.yclients_webhook_secret });
  } catch (e) { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
});

router.post('/webhook-secret', auth, requireRole('owner'), (_req,res) => res.status(410).json({error:'Обмен отключён.'}));

router.post('/yclients-auth', auth, requireRole('owner'), (_req,res) => res.status(410).json({error:'Обмен отключён.'}));

module.exports = router;
