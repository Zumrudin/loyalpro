'use strict';
// ============================================================
// LoyalPro Gateway — Chatpush-совместимый API поверх TDLib / Baileys / веб-протокола MAX (контракт: план
// docs/superpowers/plans/2026-10-08-telegram-gateway-multitenant.md, раздел
// «Контракт шлюза»). Публичный API: Bearer = messenger_accounts.token;
// внутренний (/internal/*): заголовок X-Gateway-Secret. Слушает ТОЛЬКО
// 127.0.0.1 — наружу шлюз не светится, бэкенд ходит локально.
// createApp(deps) — фабрика без listen/TDLib/БД ради тестов.
// ============================================================
const express = require('express');
const multer = require('multer');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EXT_BY_MIME, safeExt } = require('./lib/telegram-client');
const { bearerOf, internalOk, chatpushError } = require('./lib/http-auth');
const { ALERT_SEND_FAILED } = require('./lib/deliveries');
const { createLogger } = require('./logger');
const logger = createLogger('Server');

// Дефолтные зависимости грузятся ЛЕНИВО и только те, что не подменены:
// config бросает без .env, а registry тянет TDLib и пул БД — тестам это не нужно.
const DEFAULT_LOADERS = {
  config: () => require('./config'),
  repo: () => require('./lib/accounts-repo'),
  registry: () => require('./lib/registry'),
  deliveries: () => require('./lib/deliveries'),
  mapper: () => require('./lib/mapper'),
};

const DEFAULT_UPLOAD_LIMIT = 50 * 1024 * 1024;
const TMP_SAFETY_MS = 30 * 60 * 1000;     // страховка, если TDLib так и не подтвердил отправку
const AUTH_STATES = new Set(['starting', 'wait_phone', 'wait_code', 'wait_password', 'wait_qr', 'ready', 'logged_out', 'error']);
const CONNECTION_REASONS = { connected: null, connecting: 'connection_connecting', disconnected: 'connection_disconnected', unknown: 'connection_unknown' };
const DESTINATION_REASONS = new Set(['group_forbidden', 'sender_unavailable', 'topic_required', 'topic_unavailable', 'destination_unknown']);

function positiveInt(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d{0,9}$/.test(String(value))) return null;
  const n = Number(value);
  return n <= 2147483647 ? n : null;
}

function destinationOf(input) {
  const rawChat = input?.chatId;
  if (!['string', 'number'].includes(typeof rawChat) || !/^-[1-9]\d{0,15}$/.test(String(rawChat))) return null;
  const chatId = Number(rawChat);
  const topicId = input.topicId == null ? null : positiveInt(input.topicId);
  if (!Number.isSafeInteger(chatId) || (input.topicId != null && topicId === null)) return null;
  return { chatId, topicId };
}

function healthSnapshot(authState, connection, runtimePresent) {
  const connectionState = Object.hasOwn(CONNECTION_REASONS, connection?.connectionState) ? connection.connectionState : 'unknown';
  const reasonCode = !runtimePresent ? 'runtime_missing' : connection?.reasonCode === 'transport_stale' ? 'transport_stale' : CONNECTION_REASONS[connectionState];
  const iso = ms => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
  return {
    runtimePresent, authState: AUTH_STATES.has(authState) ? authState : 'unknown', connectionState,
    checkedAt: new Date().toISOString(), connectionChangedAt: iso(connection?.connectionChangedAt),
    lastTransportAckAt: iso(connection?.lastTransportAckAt), reasonCode, source: runtimePresent ? 'runtime' : 'database',
  };
}

async function verifyDestination(client, destination) {
  const unknown = { verified: false, reasonCode: 'destination_unknown' };
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(unknown), 8000); });
    const result = await Promise.race([client.verifyAlertDestination(destination.chatId, destination.topicId), timeout]);
    if (result?.verified === true) return { verified: true };
    return DESTINATION_REASONS.has(result?.reasonCode) ? { verified: false, reasonCode: result.reasonCode } : unknown;
  } catch (_) {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

// Query-параметры Chatpush: dispatch_routing[] — массив; qs() бэкенда кодирует `k[]=v`.
// Нет в query — берём из тела (длинный текст не влезает в строку запроса).
// Объект (qs extended: `text[a]=b`) — не значение, а мусор: undefined.
function q(req, name) {
  let v = req.query[name];
  if (v === undefined && req.body && typeof req.body === 'object') v = req.body[name];
  if (Array.isArray(v)) v = v[0];
  if (v == null || typeof v === 'object') return undefined;
  return String(v);
}

// Имя файла уходит в Telegram как имя документа, поэтому его сохраняем — но без
// путей, управляющих символов и «чужих» расширений: расширение не из EXT_BY_MIME
// получает хвост по фактическому MIME (evil.html + image/jpeg → evil.html.jpg).
// Имя файла для Telegram (идёт собеседнику как имя документа, НЕ в наш
// публичный каталог — XSS-риска тут нет, поэтому своё расширение документа
// сохраняем: pptx/zip из «Чата» не должны приезжать как deck.pptx.bin).
// Расширение по MIME добавляем только когда своего нет. Режем СТЕМ, не имя
// целиком, чтобы длинное имя не теряло расширение.
function safeFileName(name, mimeType) {
  let n = String(name || '')
    .replace(/[\/\\]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\w.\- а-яА-ЯёЁ()]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim();
  let ext = path.extname(n).toLowerCase();
  if (!/^\.[a-z0-9]{1,8}$/.test(ext)) ext = '';
  let stem = ext ? n.slice(0, -ext.length) : n;
  stem = stem.slice(0, 100).replace(/[. ]+$/, '');
  if (!stem) stem = 'file';
  if (!ext) ext = safeExt(mimeType);
  return stem + ext;
}

function removeTmp(file) {
  fs.rm(file, { force: true }, () => { fs.rmdir(path.dirname(file), () => {}); });
}

// Остатки прошлых запусков (процесс упал до подтверждения отправки).
function sweepTmp(dir, maxAgeMin = 60) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch (_) { return 0; }
  const cutoff = Date.now() - maxAgeMin * 60 * 1000;
  let removed = 0;
  for (const e of entries) {
    const p = path.join(dir, e);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
    } catch (_) { /* исчез между readdir и stat */ }
  }
  return removed;
}

function createApp(deps = {}) {
  const d = { ...deps };
  for (const [k, load] of Object.entries(DEFAULT_LOADERS)) if (!d[k]) d[k] = load();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  const tmpDir = path.join(d.config.DATA_DIR, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  // Каждый файл — в своём tmp/<hex>/: имя документа сохраняем, коллизий нет.
  const storage = multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(tmpDir, crypto.randomBytes(8).toString('hex'));
      req._uploadDir = dir;
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      cb(null, safeFileName(q(req, 'file_name') || file.originalname, file.mimetype));
    },
  });
  const upload = multer({ storage, limits: { fileSize: d.config.UPLOAD_LIMIT_BYTES || DEFAULT_UPLOAD_LIMIT } });

  // ── Публичный API: Bearer = messenger_accounts.token ─────────────────
  // Сбой БД — 503, а не 401: бэкенд не должен читать это как «токен отозван».
  async function tokenAuth(req, res, next) {
    const token = bearerOf(req);
    let row;
    try { row = token ? await d.repo.byToken(token) : null; }
    catch (e) {
      logger.warn(`проверка токена: ${e.message}`);
      return res.status(503).json(chatpushError('gateway db unavailable'));
    }
    if (!row) return res.status(401).json(chatpushError('unauthorized'));
    req.account = row;
    next();
  }
  // Отправке нужен живой клиент TDLib; статусу доставки — нет (он в БД).
  function requireClient(req, res, next) {
    const client = d.registry.get(req.account.id);
    if (!client) return res.status(422).json(chatpushError('аккаунт не запущен'));
    req.tg = client;
    next();
  }

  const accepted = (id, account) => ({ meta: { status: 'success' }, delivery: { id: `g${id}`, channel: (account && account.channel) || 'tdlib', status: { status_id: 1, description: 'Принято' } } });

  app.post('/api/v1/delivery', tokenAuth, requireClient, async (req, res) => {
    try {
      const text = q(req, 'text') || '';
      if (!text.trim()) return res.status(422).json(chatpushError('пустой text'));
      const id = await req.tg.sendText({ text, phone: q(req, 'phone'), tdlibUserId: q(req, 'tdlib_user_id'), maxUserId: q(req, 'max_user_id'), replyToMessageId: q(req, 'reply_to_message_id') });
      logger.info(`#${req.account.id} delivery g${id} → ${q(req, 'phone') || q(req, 'tdlib_user_id') || q(req, 'max_user_id')}: ${text.slice(0, 60)}`);
      res.json(accepted(id, req.account));
    } catch (e) {
      logger.warn(`#${req.account.id} delivery failed: ${e.message}`);
      res.status(e.status || 500).json(chatpushError(e.message));
    }
  });

  // multer-ошибка (файл больше лимита, битый multipart) — в форме Chatpush, а не HTML Express.
  function uploadFile(req, res, next) {
    upload.single('file')(req, res, (err) => {
      if (!err) return next();
      // multer сам удаляет недописанный файл; пустой каталог — наш.
      if (req._uploadDir) fs.rmdir(req._uploadDir, () => {});
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 422;
      res.status(status).json(chatpushError(err.message));
    });
  }

  app.post('/api/v1/send_file', tokenAuth, requireClient, uploadFile, async (req, res) => {
    const tmp = req.file && req.file.path;
    try {
      if (!tmp) return res.status(422).json(chatpushError('нет файла'));
      const fileName = path.basename(tmp);
      const id = await req.tg.sendFile({ filePath: tmp, fileName, caption: q(req, 'caption') || '', type: q(req, 'type') || 'document', phone: q(req, 'phone'), tdlibUserId: q(req, 'tdlib_user_id'), maxUserId: q(req, 'max_user_id'), mimeType: req.file.mimetype });
      logger.info(`#${req.account.id} send_file g${id} ${fileName}`);
      res.json(accepted(id, req.account));
      // Файл удалит клиент TDLib по SendSucceeded/SendFailed; таймер — страховка.
      setTimeout(() => removeTmp(tmp), TMP_SAFETY_MS).unref();
    } catch (e) {
      // До sendMessage дело не дошло (или он отвергнут) — файл никому не нужен.
      if (tmp) removeTmp(tmp);
      logger.warn(`#${req.account.id} send_file failed: ${e.message}`);
      res.status(e.status || 500).json(chatpushError(e.message));
    }
  });

  app.get('/api/v1/delivery/:id', tokenAuth, async (req, res) => {
    try {
      const id = d.deliveries.parseId(req.params.id);
      if (!id) return res.status(404).json(chatpushError('not found'));
      // Скоуп по аккаунту токена: чужой id неотличим от несуществующего.
      const row = await d.deliveries.get(req.account.id, id);
      if (!row) return res.status(404).json(chatpushError('not found'));
      res.json({ delivery: d.mapper.deliveryStatus(row) });
    } catch (e) {
      logger.warn(`#${req.account.id} delivery status failed: ${e.message}`);
      res.status(500).json(chatpushError(e.message));
    }
  });

  // ── Внутренний API: X-Gateway-Secret ────────────────────────────────
  function internalAuth(req, res, next) {
    if (!internalOk(req, d.config.INTERNAL_SECRET)) return res.status(401).json({ error: 'unauthorized' });
    next();
  }
  const idOf = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : null; };

  app.post('/internal/accounts/:id/start', internalAuth, async (req, res) => {
    const id = idOf(req); if (!id) return res.status(400).json({ error: 'bad id' });
    try { const c = await d.registry.start(id); res.json({ authState: c.authState }); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  app.post('/internal/accounts/:id/auth', internalAuth, async (req, res) => {
    const id = idOf(req); if (!id) return res.status(400).json({ error: 'bad id' });
    const c = d.registry.get(id);
    if (!c) return res.status(404).json({ error: 'аккаунт не запущен' });
    try { res.json(await c.authStep(req.body || {})); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  app.get('/internal/accounts/:id/status', internalAuth, async (req, res) => {
    const id = idOf(req); if (!id) return res.status(400).json({ error: 'bad id' });
    try {
      const c = d.registry.get(id);
      // qr — у WhatsApp и MAX, pairingCode — только у WhatsApp; Telegram получает null.
      if (c) return res.json({ qr: null, pairingCode: null, ...c.status() });
      const row = await d.repo.get(id);
      if (!row) return res.status(404).json({ error: 'not found' });
      res.json({ authState: row.auth_state || 'logged_out', phone: row.phone, displayName: row.display_name, error: row.auth_error, qr: null, pairingCode: null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  function scopedInternal(req, res, next) {
    const accountId = positiveInt(req.params.id);
    const salonId = positiveInt(req.headers['x-gateway-salon-id']);
    if (!accountId || !salonId) return res.status(400).json({ error: 'invalid_scope' });
    req.gatewayScope = { accountId, salonId };
    next();
  }

  function scopedRuntime({ accountId, salonId }) {
    const client = d.registry.get(accountId);
    return Number(client?.account?.salon_id) === salonId ? client : null;
  }

  app.get('/internal/accounts/:id/health', internalAuth, scopedInternal, async (req, res) => {
    const scope = req.gatewayScope;
    try {
      const client = scopedRuntime(scope);
      if (client) return res.json(healthSnapshot(client.authState, client.connectionHealth?.(), true));
      const row = await d.repo.getActiveForSalon(scope.accountId, scope.salonId);
      if (!row) return res.status(404).json({ error: 'account_not_found' });
      res.json(healthSnapshot(row.auth_state, null, false));
    } catch (_) {
      res.status(503).json({ error: 'health_unavailable' });
    }
  });

  async function alertSender(scope) {
    const row = await d.repo.getActiveForSalon(scope.accountId, scope.salonId);
    if (row?.channel !== 'tdlib') return null;
    const client = scopedRuntime(scope);
    return typeof client?.verifyAlertDestination === 'function' ? client : null;
  }

  app.get('/internal/accounts/:id/alert-destination', internalAuth, scopedInternal, async (req, res) => {
    const destination = destinationOf(req.query);
    if (!destination) return res.status(400).json({ error: 'invalid_destination' });
    try {
      const client = await alertSender(req.gatewayScope);
      if (!client) return res.json({ verified: false, reasonCode: 'sender_unavailable' });
      const result = await verifyDestination(client, destination);
      if (scopedRuntime(req.gatewayScope) !== client) return res.json({ verified: false, reasonCode: 'sender_unavailable' });
      res.json(result);
    } catch (_) {
      res.status(503).json({ error: 'destination_unknown' });
    }
  });

  app.post('/internal/accounts/:id/alert-deliveries', internalAuth, scopedInternal, async (req, res) => {
    const destination = destinationOf(req.body);
    const text = req.body?.text;
    if (!destination || typeof text !== 'string' || !text.trim() || text.length > 4096) {
      return res.status(400).json({ error: 'invalid_destination' });
    }
    let client;
    try {
      client = await alertSender(req.gatewayScope);
      if (!client) return res.status(503).json({ error: 'sender_unavailable' });
      const verification = await verifyDestination(client, destination);
      if (!verification.verified) {
        if (['group_forbidden', 'topic_required', 'topic_unavailable'].includes(verification.reasonCode)) {
          return res.status(422).json({ error: 'group_forbidden' });
        }
        return res.status(503).json({ error: 'sender_unavailable' });
      }
      if (scopedRuntime(req.gatewayScope) !== client) return res.status(503).json({ error: 'sender_unavailable' });
    } catch (_) {
      return res.status(503).json({ error: 'sender_unavailable' });
    }
    if (res.destroyed) return;
    try {
      const id = await client.sendText({ text, tdlibUserId: destination.chatId, topicId: destination.topicId, alert: true });
      res.json({ deliveryId: `g${id}` });
    } catch (e) {
      if (e?.code === 'sender_unavailable') return res.status(503).json({ error: e.code });
      if (e?.code === 'group_forbidden') return res.status(422).json({ error: e.code });
      res.status(502).json({ error: 'uncertain' });
    }
  });

  app.get('/internal/accounts/:id/alert-deliveries/:deliveryId', internalAuth, scopedInternal, async (req, res) => {
    const id = d.deliveries.parseId(req.params.deliveryId);
    if (!id) return res.status(404).json({ error: 'delivery_not_found' });
    const { accountId, salonId } = req.gatewayScope;
    try {
      const row = await d.deliveries.getAlert(accountId, salonId, id);
      if (!row) return res.status(404).json({ error: 'delivery_not_found' });
      const status = row.status_id === 1 ? 'accepted'
        : [2, 3, 4].includes(row.status_id) ? 'confirmed'
          : row.status_id === 5 && row.error === ALERT_SEND_FAILED ? 'failed' : 'unknown';
      res.json({ status });
    } catch (_) {
      res.status(503).json({ error: 'delivery_unknown' });
    }
  });

  app.post('/internal/accounts/:id/logout', internalAuth, async (req, res) => {
    const id = idOf(req); if (!id) return res.status(400).json({ error: 'bad id' });
    try { await d.registry.logout(id); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Без авторизации: шлюз слушает только 127.0.0.1, а ответ — лишь id и состояние.
  app.get('/health', (req, res) => res.json({ ok: true, accounts: d.registry.list() }));

  return app;
}

if (require.main === module) {
  const config = require('./config');
  const registry = require('./lib/registry');
  const swept = sweepTmp(path.join(config.DATA_DIR, 'tmp'), 60);
  // Повторно раз в час: после рестарта TDLib досылает отложенное, а связка
  // pendingFiles в памяти уже пуста — такие файлы иначе жили бы до следующего рестарта.
  setInterval(() => { try { sweepTmp(path.join(config.DATA_DIR, 'tmp'), 120); } catch (_) {} }, 60 * 60 * 1000).unref();
  if (swept) logger.info(`sweepTmp: удалено ${swept} старых временных файлов`);
  const app = createApp();
  // maxHeaderSize 64 КБ: text Chatpush-клиент шлёт в query, длинная реплика не влезает в дефолтные 16 КБ.
  const server = http.createServer({ maxHeaderSize: 64 * 1024 }, app);
  server.listen(config.PORT, '127.0.0.1', () => {
    logger.info(`gateway слушает 127.0.0.1:${config.PORT}`);
    registry.startAllActive().catch(e => logger.error(`startAllActive: ${e.message}`));
  });
  // Baileys иногда роняет необработанный reject из своих обработчиков (CB:success и т.п.):
  // без перехвата Node 20+ завершил бы процесс вместе с боевыми Telegram-сессиями.
  process.on('unhandledRejection', (reason) => {
    const e = reason instanceof Error ? reason : new Error(String(reason));
    logger.error(`unhandledRejection: ${e.message}\n${e.stack || ''}`);
  });
  // После uncaughtException состояние процесса не определено — логируем и выходим,
  // pm2 поднимет заново (штатное поведение Node сохраняем).
  process.on('uncaughtException', (e) => {
    try { logger.error(`uncaughtException: ${e && e.message}\n${(e && e.stack) || ''}`); } catch (_) { /* логгер сам упал */ }
    process.exit(1);
  });
  let shuttingDown = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`${sig}: закрываем HTTP и клиентов TDLib`);
      server.close();
      registry.closeAll().finally(() => process.exit(0));
    });
  }
}

module.exports = { createApp, sweepTmp, safeFileName };
