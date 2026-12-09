// ============================================================
// Chatpush Webhook — приём входящих сообщений
// ------------------------------------------------------------
// Chatpush шлёт сюда события (whatsapp_incoming_msg, tdlib_incoming_msg,
// whatsapp_status_msg, log_in/out, …). Регистрируем URL как:
//   https://<host>/chatpush/webhook?key=<CHATPUSH_WEBHOOK_SECRET>
// (см. services/chatpush.createWebhook). Секрет едет в `?key=` — Chatpush не
// подписывает тело, поэтому сверяем ключ из URL, как в YClients-вебхуке.
//
// Второй маунт того же роутера — для НАШЕГО шлюза (gateway/):
//   https://<host>/gateway/webhook?key=<GATEWAY_WEBHOOK_SECRET>
// Шлюз шлёт события в том же формате Chatpush, `payload.customer_id` =
// messenger_accounts.id. Провайдер определяется по точке монтирования
// (providerOf), секрет у каждого свой, салон — по реестру messenger_accounts.
//
// Фаза 1: принимаем и СОХРАНЯЕМ всё (chatpush_events + chatpush_messages).
// Авто-ответ — только если CHATPUSH_AGENT_ENABLED=true (по умолчанию выкл).
//
// Монтируется ДО JWT-guard (routes/index.js), рядом с /yclients.
// ВНИМАНИЕ: один и тот же экземпляр роутера смонтирован на /chatpush И /gateway —
// любой новый маршрут, добавленный сюда, становится доступен под ОБОИМИ путями.
// ============================================================
const router = require('express').Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db } = require('../db');
const chatpush = require('../services/chatpush');
const { phoneMatchCandidates, dialogKey: chatDialogKey } = require('../services/chat');
const chatEvents = require('../services/chat-events');
const dispatcher = require('../services/agent/dispatcher');
const groupChat = require('../services/agent/group-chat');
const authorship = require('../services/outgoing-authorship');
const pendingReplies = require('../services/agent/pending-replies');
const dialogState = require('../services/agent/dialog-state');
const chatPersist = require('../services/chat-persist');
const followupQueue = require('../services/agent/followup-queue');
const accounts = require('../services/messaging/accounts');
const notifyReplies = require('../services/notifications/replies');

// Текстовые типы разных каналов: WhatsApp/MAX → 'text', tdlib/Telegram → 'formattedText'.
const AGENT_TEXT_TYPES = new Set(['text', 'formattedText']);
const { createLogger } = require('../logger');
const logger = createLogger('ChatpushWebhook');
const { safeErrorCode } = require('../utils/safe-error');
const securityStatus = require('../services/webhook-security-status');
const rateLimitConfig = config.WEBHOOK_RATE_LIMIT || {};
const limiterOptions = {
  windowMs: rateLimitConfig.windowMs || 60_000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    securityStatus.record(providerOf(req), 'rate_limited');
    return res.status(429).json({ error: 'too many requests' });
  },
};
const webhookIpLimiter = rateLimit({ ...limiterOptions, limit: rateLimitConfig.ipLimit || 240 });
const webhookAccountLimiter = rateLimit({
  ...limiterOptions,
  limit: rateLimitConfig.accountLimit || 120,
  keyGenerator: req => {
    const provider = providerOf(req);
    const body = req.body || {};
    const customerId = body.payload?.instance?.customer_id ?? body.payload?.customer_id ?? 'unknown';
    return `${provider}:${customerId}`;
  },
});

/**
 * Провайдер — из точки монтирования: тот же роутер стоит на /chatpush и /gateway
 * (routes/index.js). У каждого свой секрет и своя строка «кто прислал» в
 * messenger_accounts (provider, external_id).
 */
function providerOf(req) {
  return String(req.baseUrl || '').startsWith('/gateway') ? 'gateway' : 'chatpush';
}

/**
 * Сверить общий секрет СВОЕГО провайдера из `?key=` (timing-safe).
 * Пустой секрет — ошибка конфигурации для обоих провайдеров; неподписанные
 * события не принимаются и не создают побочных эффектов.
 */
function verifySecret(req) {
  const provider = providerOf(req);
  const secret = provider === 'gateway'
    ? config.MESSAGING_GATEWAY.webhookSecret
    : config.CHATPUSH.webhookSecret;
  if (typeof secret !== 'string' || !secret.trim()) {
    return { ok: false, status: 503, reason: `${provider} secret not configured` };
  }

  const provided = typeof req.query.key === 'string' ? req.query.key : '';
  if (!provided) return { ok: false, reason: 'missing key' };

  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return { ok: false, reason: 'key mismatch' };
  return crypto.timingSafeEqual(a, b)
    ? { ok: true, mode: 'verified' }
    : { ok: false, reason: 'key mismatch' };
}

/**
 * Найти клиента салона по номеру телефона входящего/исходящего сообщения.
 * Возвращает clients.id или null (номера нет / клиент не найден / нет салона).
 * Точное сравнение по вариантам формата (phoneMatchCandidates) → индекс.
 */
async function matchClientId(salonId, phone) {
  if (!salonId || !phone) return null;
  const candidates = phoneMatchCandidates(phone);
  if (!candidates.length) return null;
  try {
    const row = await db.oneOrNone(
      'SELECT id FROM clients WHERE salon_id=$1 AND phone = ANY($2) LIMIT 1',
      [salonId, candidates]
    );
    return row?.id || null;
  } catch (e) {
    logger.warn(`client match failed: ${safeErrorCode(e)}`);
    return null;
  }
}

router.use(webhookIpLimiter);
router.use(webhookAccountLimiter);

router.post('/webhook', async (req, res) => {
  const t0 = Date.now();

  const sig = verifySecret(req);
  if (!sig.ok) {
    securityStatus.record(providerOf(req), sig.status === 503 ? 'not_configured'
      : sig.reason === 'missing key' ? 'missing_key' : 'invalid_key');
    return res.status(sig.status || 401).json({ error: sig.status === 503 ? 'webhook not configured' : 'invalid key' });
  }

  const provider = providerOf(req);
  securityStatus.record(provider, 'accepted');
  const body = req.body || {};
  const msg = chatpush.parseMessageEvent(body);          // сообщение (in/out) или null
  // Плоская форма (tdlib, наш шлюз — в т.ч. НЕ-сообщения: статусы) кладёт
  // customer_id прямо в payload.
  const customerId = body.payload?.instance?.customer_id ?? body.payload?.customer_id ?? msg?.customerId ?? null;
  // Салон — по реестру messenger_accounts (provider, external_id); у Chatpush
  // при отсутствии строки — прежний env-фолбэк (accounts.resolveSalon).
  let salonId = null;
  if (provider === 'gateway') {
    // Свой шлюз повторяет вебхук при не-2xx: салон резолвим ДО ответа, сбой БД →
    // 503 (повтор), неизвестный аккаунт → 200 + WARN (повтор не поможет).
    try { salonId = await accounts.resolveSalon('gateway', customerId, { strict: true }); }
    catch (e) { logger.error(`gateway webhook: salon lookup failed (${safeErrorCode(e)}) — 503`); return res.status(503).json({ error: 'retry' }); }
  }

  // ACK немедленно — Chatpush (как и YClients) ретраит при таймауте.
  res.json({ ok: true });

  if (provider !== 'gateway') salonId = await accounts.resolveSalon('chatpush', customerId);

  // 1) СЫРОЙ лог любого события — до обработки.
  let eventId = null;
  try {
    const row = await db.one(
      `INSERT INTO chatpush_events (salon_id, customer_id, type, direction, external_message_id, phone, payload, provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [salonId, customerId, body.type || null, msg?.direction || null,
       msg?.messageId || null, msg?.phone || null, JSON.stringify(body), provider]
    );
    eventId = row?.id || null;
  } catch (e) {
    logger.error(`event log failed: ${safeErrorCode(e)}`);
  }

  // Салон не определён — событие осталось в сыром логе, но сообщение не
  // разбираем: строка chatpush_messages с NULL-салоном не дедупится
  // (ON CONFLICT (salon_id, …) с NULL не срабатывает) и задваивалась бы на
  // каждом повторе; агенту без салона отвечать некуда.
  if (salonId == null) {
    // Служебные события Chatpush (message_status и т.п.) исторически приходят без
    // customer_id и салона — это штатно, WARN на каждое было бы шумом; для
    // СООБЩЕНИЙ и для любого события шлюза это признак битой настройки аккаунта.
    const line = `unknown account: ${provider}/${customerId} type=${body.type} — событие сохранено без салона, сообщение не разбираем`;
    if (provider === 'chatpush' && !msg) logger.debug(line); else logger.warn(line);
    if (eventId) {
      try { await db.query('UPDATE chatpush_events SET processed=TRUE WHERE id=$1', [eventId]); } catch {}
    }
    return;
  }

  // Переключение канала (Chatpush ↔ свой шлюз): пока прежний провайдер ещё
  // залогинен в тот же Telegram, его события тоже резолвятся в салон, и одно
  // входящее легло бы в переписку и к агенту ДВАЖДЫ. Сообщение разбираем
  // только от провайдера АКТИВНОЙ строки канала; сбой реестра — fail-open
  // (кэш credentialsFor 60 с — допустимое окно).
  if (msg) {
    const ch = chatpush.replyRoutingFor(msg.channel);
    const active = await accounts.credentialsFor(salonId, ch).catch(() => null);
    if (active && active.provider !== provider) {
      logger.info(`skip ${provider} ${msg.channel} message: канал салона ${salonId} обслуживает ${active.provider} (аккаунт #${active.id}) — событие сохранено, сообщение не разбираем`);
      if (eventId) {
        try { await db.query('UPDATE chatpush_events SET processed=TRUE WHERE id=$1', [eventId]); } catch {}
      }
      return;
    }
  }

  try {
    // Вставилось ли НОВОЕ сообщение (а не дубль ретрая) — гейтит авто-ответ ниже.
    let storedNew = false;
    // 2) Нормализованное сообщение (входящее И исходящее-эхо) — вся переписка.
    if (msg && msg.messageId) {
      // Наши исходящие в WhatsApp сохраняются сразу при отправке (routes/chat.js),
      // т.к. Chatpush перестал слать по ним эхо. Если эхо всё же придёт — дедупим
      // по delivery_id, зашитому в id (`_d<delivery>THISISBOT`), чтобы не задвоить.
      if (msg.channel === 'whatsapp' && msg.direction === 'outgoing' && salonId) {
        // Chatpush кладёт delivery_id и в payload, и в id эха (`_d<id>THISISBOT`);
        // наш шлюз — только в payload (id у него 'g<n>', регэксп его не ловит).
        // Событие уже записано в chatpush_events выше — сторож доставки его видит.
        const dId = msg.deliveryId || chatpush.deliveryIdFromWhatsappEchoId(msg.messageId);
        if (dId) {
          const dup = await db.oneOrNone(
            'SELECT 1 FROM chatpush_messages WHERE salon_id=$1 AND external_message_id=$2',
            [salonId, chatpush.ownOutgoingExternalId(dId)]);
          if (dup) {
            logger.debug(`skip echo of own whatsapp send (delivery ${dId})`);
            if (eventId) await db.query('UPDATE chatpush_events SET processed=TRUE WHERE id=$1', [eventId]);
            return;
          }
        }
      }
      // Сматчить клиента по номеру телефона, чтобы в чате показывать имя из
      // клиентской базы. Точное сравнение по вариантам формата → индекс
      // idx_clients_phone. Номер клиента одинаков для in/out, поэтому весь
      // диалог привязывается к клиенту независимо от направления.
      const clientId = await matchClientId(salonId, msg.phone);
      // Кто автор исходящего: наша отправка (Мила/автоуведомление) или человек,
      // набравший текст прямо в приложении Chatpush. Эхо у них одинаковое —
      // различаем по журналу собственных отправок (services/outgoing-authorship).
      // viaApi: через инстанс Chatpush пишет не только LoyalPro — автоуведомления
      // YClients уходят тем же каналом, и без этого признака они были неотличимы
      // от живого администратора (инцидент 2026-08-04: «Вы записаны на прием…»
      // после записи Милы ставило её же диалог на паузу).
      // provider: у эха СВОЕГО шлюза delivery_id есть только у наших отправок,
      // автоуведомления YClients (идут через Chatpush, видны TDLib как чужая
      // сессия) классификатор узнаёт по шаблонам салона (инцидент 2026-10-12).
      const authoredBy = msg.direction === 'outgoing'
        ? await authorship.classify(salonId, msg.text, { viaApi: !!msg.deliveryId, provider }) : null;
      // Эхо СВОЕГО шлюза по WhatsApp приходит сразу после sock.sendMessage — может
      // обогнать персист отправителя (api:<delivery_id>, services/chat-persist).
      // Кладём эхо под ТОТ ЖЕ ключ: кто бы ни пришёл вторым, он упирается в
      // UNIQUE (salon_id, external_message_id), а не задваивает сообщение.
      const externalId = (provider === 'gateway' && msg.channel === 'whatsapp' && msg.direction === 'outgoing' && msg.deliveryId)
        ? chatpush.ownOutgoingExternalId(msg.deliveryId) : msg.messageId;
      const ins = await db.query(
        `INSERT INTO chatpush_messages
           (salon_id, client_id, customer_id, channel, direction, external_message_id, reply_to_message_id,
            msg_type, text, file_url, mime_type, sender_name, phone, chat_id, msg_ts, authored_by, provider)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (salon_id, external_message_id) DO NOTHING
         RETURNING id`,
        [salonId, clientId, customerId, msg.channel, msg.direction, externalId, msg.replyToMessageId,
         msg.type, msg.text, msg.fileUrl, msg.mimeType, msg.senderName, msg.phone, msg.chatId, msg.timestamp,
         authoredBy, provider]
      );
      storedNew = ins.rowCount > 0;
      if (storedNew && msg.direction === 'outgoing') {
        pendingReplies.acknowledge(salonId, chatDialogKey({ phone: msg.phone, chat_id: msg.chatId }),
          [{ text: msg.text, msg_ts: msg.timestamp }]);
      }
      logger.info(`stored ${msg.direction} ${msg.channel} message salon=${salonId} client=${clientId ? 'linked' : 'unlinked'}`);

      // Номер клиента стал известен посреди переписки (Telegram/MAX скрывают его,
      // пока клиент не пришлёт сам) — подтягиваем его к прежним строкам этого
      // чата, иначе одна переписка живёт в «Чате» двумя диалогами: начало под
      // chat_id, продолжение под номером.
      if (storedNew && salonId && msg.phone && msg.chatId) {
        await chatPersist.adoptPhoneForChat(salonId, msg.chatId, msg.phone,
          provider === 'gateway' && msg.channel === 'max' ? { channel: 'max', provider, accountId: customerId } : null)
          .then(n => { if (n) logger.info(`adopted client phone for ${n} previous messages salon=${salonId}`); })
          .catch(e => logger.warn(`adopt phone for chat failed salon=${salonId}: ${safeErrorCode(e)}`));
      }

      // Клиент ответил — ожидание закрыто. Гасим ЗДЕСЬ, а не только в воркере:
      // чип в «Чате» обязан погаснуть сразу, не дожидаясь тика. Второй рубеж —
      // перепроверка «нет входящих после anchor_at» в самом воркере: она
      // закрывает гонку «ответил ровно в момент отправки», которую этот вход
      // закрыть не может.
      if (storedNew && salonId && msg.direction === 'incoming' && !groupChat.isGroupMessage(msg)) {
        const waitKey = (msg.phone && msg.phone.trim()) || msg.chatId;
        if (waitKey) {
          await followupQueue.close(salonId, waitKey, 'answered', 'client_replied')
            .then(closed => { if (closed) chatEvents.emitFollowupStatus(salonId, waitKey, 'answered', 0); })
            .catch(e => logger.warn(`followup close failed: ${safeErrorCode(e)}`));
        }
      }

      // Человек ответил клиенту сам (мимо админки, прямо из приложения) —
      // дальше диалог ведёт он: Мила молчит до кнопки «Вернуть боту».
      // Инцидент 2026-08-04: администратор четверо суток вёл переписку из MAX,
      // Мила вклинилась ночью и оформила запись на выдуманную услугу.
      if (storedNew && salonId && authoredBy === 'operator') {
        const pauseKey = (msg.phone && msg.phone.trim()) || msg.chatId;
        if (pauseKey && !groupChat.isGroupMessage(msg)) {
          await dialogState.pauseForOperator(salonId, pauseKey)
            .then(() => logger.info(`agent paused salon=${salonId}: ответил оператор (сообщение из приложения)`))
            .catch(e => logger.error(`pause on operator reply failed: ${safeErrorCode(e)}`));
        }
      }

      // Живое обновление страницы «Чат»: пушим сохранённое сообщение (вкл.
      // исходящее-эхо — так на странице появляются ответы бота и оператора).
      // Форма message — как у строк GET /dialogs/:key/messages.
      if (storedNew && salonId) {
        chatEvents.emit(salonId, {
          type: 'message',
          dialogKey: chatDialogKey({ phone: msg.phone, chat_id: msg.chatId }),
          message: {
            id: ins.rows[0].id,
            direction: msg.direction, channel: msg.channel,
            msg_type: msg.type, text: msg.text,
            file_url: /^\/uploads\/gateway\//.test(String(msg.fileUrl || ''))
              ? `/api/chat/attachments/${ins.rows[0].id}` : msg.fileUrl,
            mime_type: msg.mimeType,
            sender_name: msg.senderName, msg_ts: msg.timestamp,
          },
        });
      }
    } else {
      logger.debug(`non-message event type=${body.type} stored (event only)`);
    }

    if (eventId) {
      await db.query('UPDATE chatpush_events SET processed=TRUE WHERE id=$1', [eventId]);
    }

    // 3а) Ответ на НАШЕ уведомление («Подтверждаю» после напоминания, цифра после опроса)
    //    обрабатывается детерминированно и Миле не достаётся: иначе пациент получил бы два
    //    ответа — наш и её. Только по НОВОМУ входящему (storedNew: повтор вебхука не должен
    //    обработать ответ дважды). Внутри — режим live (в off/shadow ответы ведёт Chatpush и
    //    модуль возвращает {handled:false}), двухчастное условие «последнее исходящее — наше
    //    напоминание/опрос» и атомарный захват job'а от повторов. Не зависит от флага агента:
    //    Мила может быть выключена, а подтверждение визита всё равно должно дойти до YClients.
    //    Свой try: сбой модуля не должен лишить пациента ответа Милы (и не попасть в
    //    chatpush_events.error — сообщение сохранено штатно).
    let notifyHandled = false;
    if (storedNew && salonId && msg && msg.direction === 'incoming') {
      try {
        const r = await notifyReplies.handleIncoming(salonId, msg);
        notifyHandled = !!(r && r.handled);
        if (notifyHandled) logger.info(`notify reply: ${r.kind}${r.rating ? ' ' + r.rating : ''} — Мила не вызывается`);
      } catch (e) {
        logger.error(`notify reply failed: ${safeErrorCode(e)} — ход уходит Миле`);
      }
    }

    // 3) Авто-ответ агента — при глобальном флаге (env kill-switch) И только на
    //    ВХОДЯЩЕЕ текстовое сообщение. Гейт допуска (per-salon вкл/выкл + бело/чёрный
    //    список), дебаунс серии, ReAct-цикл и отправка — внутри диспетчера.
    //    Групповые чаты Мила игнорирует полностью (см. services/agent/group-chat.js):
    //    ключ диалога — `phone || chat_id`, а в группе Chatpush шлёт номер УЧАСТНИКА,
    //    поэтому без этого гейта сообщение из рабочей группы уводило Милу в ЛИЧНУЮ
    //    переписку с этим участником. Сообщение при этом сохранено и видно в «Чате» —
    //    в группе отвечает только человек.
    if (
      !notifyHandled &&
      config.CHATPUSH.agentEnabled &&
      storedNew &&
      msg && msg.direction === 'incoming' &&
      AGENT_TEXT_TYPES.has(msg.type) && (msg.text || '').trim()
    ) {
      if (groupChat.isGroupMessage(msg)) {
        logger.info(`skip agent: групповой чат (${msg.channel}) salon=${salonId} — Мила отвечает только в личной переписке`);
      } else {
        const dialogKey = (msg.phone && msg.phone.trim()) || msg.chatId;
        if (dialogKey) {
          dispatcher.enqueue(salonId, dialogKey, {
            phone: msg.phone,
            channel: msg.channel,
            messageId: msg.messageId,
            chatId: msg.chatId,
            chatType: msg.chatType,
            // Текст последнего входящего — решению о переводе при закрытии окна
            // (window-handover: «Спасибо» переводить не надо).
            text: msg.text,
          });
        }
      }
    }
  } catch (e) {
    logger.error(`ERROR: ${safeErrorCode(e)}`);
    if (eventId) {
      try { await db.query('UPDATE chatpush_events SET error=$1 WHERE id=$2', [e.message, eventId]); } catch {}
    }
  }
});

module.exports = router;
module.exports.verifySecret = verifySecret;
module.exports.providerOf = providerOf;
