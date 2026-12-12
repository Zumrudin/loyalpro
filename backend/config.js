// ============================================================
// Configuration & Constants
// ============================================================
require('dotenv').config();

// Route prefixes a `specialist` may reach. `admin_cashier` gets the same set + chat + «Документы» (/api/edocs).
const SPECIALIST_ALLOWED_PREFIXES = ['/api/home-care', '/api/auth', '/api/template-settings', '/api/patient-portfolio', '/api/analytics/staff-dashboard', '/api/medical-cert', '/api/kb', '/api/journal'];

module.exports = {
  // Server
  PORT: process.env.PORT || 3001,
  BIND_HOST: process.env.BIND_HOST || '127.0.0.1',
  REGISTRATION_MODE: process.env.REGISTRATION_MODE || 'invite',
  LLM_PAID_ENABLED: process.env.LLM_PAID_ENABLED !== 'false',

  // Official MAX loyalty bot. Separate from the clinic's MAX user-account gateway.
  // One server-configured bot/salon per process; no tenant ids accepted from updates.
  MAX_LOYALTY_BOT: {
    enabled: process.env.MAX_LOYALTY_BOT_ENABLED === 'true',
    salonId: Number(process.env.MAX_LOYALTY_BOT_SALON_ID || 0),
    token: process.env.MAX_LOYALTY_BOT_TOKEN || '',
    webhookSecret: process.env.MAX_LOYALTY_BOT_WEBHOOK_SECRET || '',
  },

  // Database
  DATABASE_URL: process.env.DATABASE_URL,
  DB_SSL: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,

  // Security — JWT_SECRET MUST be set. Fail fast instead of using an insecure default.
  // A leaked default would let an attacker forge tokens for any user/role.
  JWT_SECRET: (() => {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < 32) {
      throw new Error('JWT_SECRET env var is required and must be at least 32 chars. Refusing to start.');
    }
    return secret;
  })(),

  // YClients API
  YC: 'https://api.yclients.com/api/v1',
  // Explicit per-environment opt-in; disabled unless configured.
  JOURNAL_ACCOUNT_PAYMENTS_ENABLED: process.env.JOURNAL_ACCOUNT_PAYMENTS_ENABLED === 'true',
  JOURNAL_LOCAL_FIRST: process.env.JOURNAL_LOCAL_FIRST !== 'false',
  JOURNAL_OUTBOX: process.env.JOURNAL_OUTBOX !== 'false',
  // Этап 3 спеки 2026-11-12-finance-operations: баланс бонусов = сумма бонусных строк finance_operations
  // (только у клиентов с входящим остатком). По умолчанию выключено.
  BONUS_LEDGER_PRIMARY: process.env.BONUS_LEDGER_PRIMARY === 'true',
  FRONTEND_URL: process.env.FRONTEND_URL || '*',
  TRUST_PROXY: /^\d+$/.test(process.env.TRUST_PROXY || '')
    ? Number(process.env.TRUST_PROXY) : (process.env.TRUST_PROXY || 'loopback'),

  // Knowledge-base AI assistant (Gemini). Dual-key: free первым, paid по fallback на 429.
  // Внимание: как только на Google-проекте включён биллинг, бесплатный тариф на нём
  // исчезает — поэтому нужны ДВА ключа из двух разных проектов.
  KB_GEMINI_KEY_FREE: process.env.KB_GEMINI_KEY_FREE || '',   // проект без биллинга (основной)
  KB_GEMINI_KEY_PAID: process.env.KB_GEMINI_KEY_PAID || '',   // ключ periaiassistent (резерв)
  // gemini-*-latest — алиасы на актуальную модель; gemini-2.5-flash отдаёт 404 новым ключам.
  KB_LLM_MODEL:       process.env.KB_LLM_MODEL       || 'gemini-flash-lite-latest',
  // Эмбеддинги для RAG. text-embedding-004 = 768 значений. Через тот же relay, что и чат.
  KB_EMBED_MODEL: process.env.KB_EMBED_MODEL || 'text-embedding-004',
  // Relay: регион прод-сервера гео-заблокирован Gemini free API ("User location is not
  // supported"). Прод шлёт промпт на dev (в поддерживаемом регионе), тот вызывает Gemini
  // и возвращает ответ. Пусто на dev → прямой вызов Google. Секрет защищает /api/kb/relay.
  KB_GEMINI_RELAY_URL:    process.env.KB_GEMINI_RELAY_URL    || '',
  KB_GEMINI_RELAY_SECRET: process.env.KB_GEMINI_RELAY_SECRET || '',

  RESOURCE_LIMITS: {
    registerIp: Number(process.env.REGISTER_IP_HOURLY_LIMIT || 5),
    registerEmail: Number(process.env.REGISTER_EMAIL_HOURLY_LIMIT || 3),
    relayPerMinute: Number(process.env.KB_RELAY_MINUTE_LIMIT || 120),
    askUserPerMinute: Number(process.env.KB_ASK_USER_MINUTE_LIMIT || 10),
    askSalonPerMinute: Number(process.env.KB_ASK_SALON_MINUTE_LIMIT || 30),
    llmConcurrency: Number(process.env.KB_LLM_CONCURRENCY || 2),
    salonDailyCalls: Number(process.env.KB_SALON_DAILY_CALLS || 100),
    salonMonthlyCalls: Number(process.env.KB_SALON_MONTHLY_CALLS || 2000),
    globalDailyCalls: Number(process.env.KB_GLOBAL_DAILY_CALLS || 5000),
    paidDailyCalls: Number(process.env.LLM_PAID_DAILY_CALLS || 1000),
  },

  WEBHOOK_RATE_LIMIT: {
    windowMs: Number(process.env.WEBHOOK_RATE_WINDOW_MS || 60000),
    ipLimit: Number(process.env.WEBHOOK_RATE_IP_LIMIT || 240),
    accountLimit: Number(process.env.WEBHOOK_RATE_ACCOUNT_LIMIT || 120),
  },

  // Chatpush — мессенджер-платформа (WhatsApp/Telegram/MAX/SMS) для двустороннего
  // диалогового агента. instanceToken — Bearer token инстанса: отправка, приём И
  // регистрация webhooks (для ОДНОГО аккаунта api_key НЕ нужен — подтверждено
  // поддержкой). apiKey — девелоперский мастер-токен, нужен лишь для управления
  // НЕСКОЛЬКИМИ аккаунтами (/developer/v1/*).
  // webhookSecret — свой секрет: регистрируем URL как
  //   https://<host>/chatpush/webhook?key=<secret>  и сверяем ?key= (timing-safe).
  CHATPUSH: {
    apiBase:       process.env.CHATPUSH_API_BASE       || 'https://api.chatpush.ru',
    apiKey:        process.env.CHATPUSH_API_KEY        || '',
    instanceToken: process.env.CHATPUSH_INSTANCE_TOKEN || '',
    webhookSecret: process.env.CHATPUSH_WEBHOOK_SECRET || '',
    // Фаза 1: приём ВСЕХ входящих без авто-ответа. Агент включается флагом.
    agentEnabled:  process.env.CHATPUSH_AGENT_ENABLED === 'true',
    // Single-tenant мэппинг инстанс→салон: customer_id инстанса → salon_id.
    // Позже заменится колонкой salons.chatpush_customer_id.
    customerId:    process.env.CHATPUSH_CUSTOMER_ID ? parseInt(process.env.CHATPUSH_CUSTOMER_ID, 10) : null,
    salonId:       process.env.CHATPUSH_SALON_ID ? parseInt(process.env.CHATPUSH_SALON_ID, 10) : null,
  },

  // Свой шлюз мессенджеров (gateway/). url — внутренний адрес (отправка идёт
  // по Chatpush-совместимому API шлюза), secret — заголовок X-Gateway-Secret
  // для внутреннего API (старт/авторизация аккаунтов), webhookSecret — ?key=
  // у /gateway/webhook, которым шлюз шлёт события в бэкенд. Пусто → шлюз
  // не подключён, подключать Telegram из админки нельзя (503).
  MESSAGING_GATEWAY: {
    url:           process.env.MESSAGING_GATEWAY_URL           || '',
    secret:        process.env.MESSAGING_GATEWAY_SECRET        || '',
    webhookSecret: process.env.GATEWAY_WEBHOOK_SECRET          || '',
  },
  // Independent opt-ins: observe without sending when deliveryEnabled=false.
  MESSENGER_HEALTH: {
    enabled: process.env.MESSENGER_HEALTH_ENABLED === 'true',
    deliveryEnabled: process.env.MESSENGER_HEALTH_DELIVERY_ENABLED === 'true',
    heartbeatSecret: process.env.MESSENGER_HEALTH_HEARTBEAT_SECRET || '',
    heartbeatSalonId: Number(process.env.MESSENGER_HEALTH_HEARTBEAT_SALON_ID || 0),
  },
  // Explicitly bound to one salon AND the configured group; never an implicit ops-chat fallback.
  MESSENGER_HEALTH_FALLBACK: {
    salonId: Number(process.env.MESSENGER_HEALTH_FALLBACK_SALON_ID || 0),
    groupId: process.env.MESSENGER_HEALTH_FALLBACK_GROUP_ID || '',
    topicId: process.env.MESSENGER_HEALTH_FALLBACK_TOPIC_ID || null,
    token: process.env.MESSENGER_HEALTH_FALLBACK_BOT_TOKEN || '',
  },
  // Optional private, loopback-only source for gateway media when the gateway
  // runs outside this release filesystem. Keep empty for the local-file path.
  // The exact origin is deliberately fixed: this endpoint must never become an
  // authenticated SSRF proxy controlled through deployment configuration.
  GATEWAY_FILES_ORIGIN: (() => {
    const value = (process.env.GATEWAY_FILES_ORIGIN || '').trim().replace(/\/+$/, '');
    if (!value) return '';
    if (value !== 'http://127.0.0.1:3103') {
      throw new Error('GATEWAY_FILES_ORIGIN must be exactly http://127.0.0.1:3103');
    }
    return value;
  })(),

  // ── ИИ-агент-администратор (диалог + запись). Движок — Claude tool-calling. ──
  // Ключ Anthropic. Claude не гео-блокируется на dev (Финляндия) — прямой вызов.
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
  AGENT_LLM_MODEL:   process.env.AGENT_LLM_MODEL   || 'claude-opus-4-8',
  // Адрес Telegram Bot API для ВСЕХ отправок бэкенда (рассылки, алерты, OTP) — других мест,
  // где он назван, быть не должно (telegram-api-base.test.js). На проде — релей через дев
  // (Финляндия): канал прод (РФ) → api.telegram.org теряет пакеты (18.10.2026), там
  // http://127.0.0.1:8095 — обратный SSH-туннель tg-relay-tunnel с дева. Пусто → напрямую.
  TELEGRAM_API_BASE: (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, ''),
  // Mobile OTP: один серверно выбранный салон и отдельный ключ HMAC на процесс/бота.
  MOBILE_AUTH: {
    salonId: Number(process.env.MOBILE_SALON_ID || 0),
    otpHashKey: process.env.MOBILE_OTP_HASH_KEY || '',
    requestLimit: Number(process.env.MOBILE_OTP_REQUEST_LIMIT || 5),
    requestWindowMinutes: Number(process.env.MOBILE_OTP_REQUEST_WINDOW_MINUTES || 15),
  },
  // Служебные алерты (services/ops-alert.js). Пусто → только лог ERROR.
  OPS_ALERT_TELEGRAM_TOKEN: process.env.OPS_ALERT_TELEGRAM_TOKEN || '',
  OPS_ALERT_TELEGRAM_CHAT_ID: process.env.OPS_ALERT_TELEGRAM_CHAT_ID || '',
  AGENT_MAX_TOKENS:  process.env.AGENT_MAX_TOKENS ? parseInt(process.env.AGENT_MAX_TOKENS, 10) : 4096,
  // v1 — действующий полный промпт; v2 — компактная сценарная версия.
  // Не принимаем значение из пользовательского ввода: переключение только env.
  AGENT_CONSULTATIVE_GUIDE: process.env.AGENT_CONSULTATIVE_GUIDE === 'true',
  AGENT_PROMPT_VERSION: process.env.AGENT_PROMPT_VERSION === 'v2' ? 'v2' : 'v1',
  // Окно присутствия живого администратора чата (мск): вне окна фразы эскалации
  // не обещают «с минуты на минуту» (services/agent/admin-hours.js).
  AGENT_ADMIN_HOURS: process.env.AGENT_ADMIN_HOURS || '09:00-21:00',
  // Дебаунс серии сообщений (мс) — используется диспетчером в Фазе 2b.
  AGENT_DEBOUNCE_MS: process.env.AGENT_DEBOUNCE_MS ? parseInt(process.env.AGENT_DEBOUNCE_MS, 10) : 5000,
  // Закрытие окна расписания посреди живого диалога (инцидент 2026-09-19):
  // входящее вне окна в диалог, где Мила отвечала не позже N минут назад,
  // переводится на администратора явно (эскалация window_closed + фраза).
  // 0 — выключено. См. services/agent/window-handover.js.
  AGENT_WINDOW_HANDOVER_MIN: process.env.AGENT_WINDOW_HANDOVER_MIN != null
    ? parseInt(process.env.AGENT_WINDOW_HANDOVER_MIN, 10) : 60,
  // User-токен приложения-интеграции LoyalPRO — используется ТОЛЬКО для СОЗДАНИЯ
  // записей, чтобы автор в YClients был «LoyalPRO», а не личная УЗ владельца
  // (иначе created_user_id = владелец yclients_user_token). Чтения слотов/каталога
  // это не трогает. Пусто → запись создаётся под salons.yclients_user_token (как раньше).
  YCLIENTS_INTEGRATION_USER_TOKEN: process.env.YCLIENTS_INTEGRATION_USER_TOKEN || '',

  // ── aitunnel.ru — OpenAI-совместимый агрегатор (обход геоблока, оплата ₽). ──
  // Единая точка для агента (Gemini 3.1 Flash Lite) и базы знаний (чат + эмбеддинги).
  AITUNNEL_API_KEY:     process.env.AITUNNEL_API_KEY     || '',
  AITUNNEL_BASE:        process.env.AITUNNEL_BASE        || 'https://api.aitunnel.ru/v1',
  AITUNNEL_CHAT_MODEL:  process.env.AITUNNEL_CHAT_MODEL  || 'gemini-3.1-flash-lite',
  // Аварийная модель: если основная (обычно Gemini Flash Lite) флапает транзиентно
  // подряд (421 «нет usage», таймаут, 5xx), тот же запрос добивается через неё.
  // Claude тем же ключом всегда отдаёт usage → биллинг-прокси aitunnel не рубит 421.
  // Sonnet, не Haiku: пилот показал Haiku ненадёжным на booking (ложный успех,
  // битые tool-id); fallback редок, цена Sonnet в агрегате пренебрежима. Пусто = выкл.
  AITUNNEL_FALLBACK_MODEL:      process.env.AITUNNEL_FALLBACK_MODEL      || 'claude-sonnet-4.6',
  AITUNNEL_FALLBACK_TIMEOUT_MS: process.env.AITUNNEL_FALLBACK_TIMEOUT_MS
    ? parseInt(process.env.AITUNNEL_FALLBACK_TIMEOUT_MS, 10) : 30000,
  AITUNNEL_EMBED_MODEL: process.env.AITUNNEL_EMBED_MODEL || 'gemini-embedding-001',
  AITUNNEL_EMBED_DIM:   process.env.AITUNNEL_EMBED_DIM ? parseInt(process.env.AITUNNEL_EMBED_DIM, 10) : 3072,

  // ── polza.ai — OpenAI-совместимый агрегатор (наценка ~6%, оплата картой РФ). ──
  // Модели по id вида `anthropic/claude-sonnet-4.6`. Уход с aitunnel после
  // инцидентов 402/421 (план миграции 2026-07-25). usage.cost_rub в ответе есть.
  POLZA_API_KEY:        process.env.POLZA_API_KEY        || '',
  POLZA_BASE:           process.env.POLZA_BASE           || 'https://api.polza.ai/api/v1',
  // Existing installations can still specify the retired Gemini preview.
  POLZA_CHAT_MODEL: process.env.POLZA_CHAT_MODEL === 'google/gemini-2.5-pro-preview'
    ? 'google/gemini-3.1-flash-lite'
    : process.env.POLZA_CHAT_MODEL || 'anthropic/claude-sonnet-4.6',
  // Аварийная модель при персистентном транзиентном сбое основной (429/5xx/сеть).
  // Sonnet 5: tool-calling проверен live 2026-07-26. Пусто = выкл.
  POLZA_FALLBACK_MODEL:      process.env.POLZA_FALLBACK_MODEL      || 'anthropic/claude-sonnet-5',
  POLZA_FALLBACK_TIMEOUT_MS: process.env.POLZA_FALLBACK_TIMEOUT_MS
    ? parseInt(process.env.POLZA_FALLBACK_TIMEOUT_MS, 10) : 30000,
  // Потолок «размышлений» модели на ход. ИЗМЕРЕНО (бенчмарк 2026-08-11,
  // scripts/agent-model-benchmark.js): у gemini-2.5-pro reasoning — 95% ВСЕГО
  // output'а (1705 из 1764 токенов), а видимого текста пациенту 54 токена;
  // это ~57% счёта за то, чего никто не читает. Ограничение до 512 дало ту же
  // модель вдвое дешевле (3.90 → 1.80 ₽/ход) и вдвое быстрее (27.8 → 11.2 с)
  // при идентичном поведении на тестовом наборе (4/4 по валидным кейсам).
  // 0 или пусто = не передавать параметр вовсе (прежнее поведение).
  // ГОТЧА: ручку принимают ТОЛЬКО vertex-роуты (`google/gemini-2.5-pro-preview`,
  // `gemini-3-*`); у прод-роута `google/gemini-2.5-pro` (provider `mie`) её нет,
  // и с ним параметр бесполезен — модель думает по-прежнему.
  POLZA_REASONING_MAX_TOKENS: process.env.POLZA_REASONING_MAX_TOKENS
    ? parseInt(process.env.POLZA_REASONING_MAX_TOKENS, 10) : 512,

  // Провайдер диалогового агента: 'aitunnel' (Gemini) | 'polza' (Claude) | 'anthropic' (прямой, откат).
  AGENT_PROVIDER:       process.env.AGENT_PROVIDER       || 'aitunnel',
  // Каталог услуг в системном промпте вместо инструмента list_services
  // (кэшируемый префикс, ~5× меньше токенов). Откат: убрать env + рестарт.
  AGENT_CATALOG_IN_PROMPT: process.env.AGENT_CATALOG_IN_PROMPT === 'true',
  // Выжимка журнала инструментов («ЖУРНАЛ ТВОИХ ДЕЙСТВИЙ») в системном промпте.
  // По умолчанию ВКЛЮЧЕНА; аварийный рычаг — AGENT_TOOL_MEMORY=false + рестарт:
  // модель перестаёт видеть память, а ЗАПИСЬ журнала в agent_tool_events идёт
  // как обычно (форензика нужна независимо от того, показываем ли выжимку).
  AGENT_TOOL_MEMORY: process.env.AGENT_TOOL_MEMORY !== 'false',
  // Молчание на завершающей вежливости («спасибо» ↔ «пожалуйста» по кругу).
  // По умолчанию ВКЛЮЧЕНО; аварийный рычаг — AGENT_CLOSING_SILENCE=false +
  // рестарт: Мила снова отвечает на каждое входящее, как до 06.08.2026.
  AGENT_CLOSING_SILENCE: process.env.AGENT_CLOSING_SILENCE !== 'false',
  // Оценка визита («5» на автоопрос) детерминированной веткой без LLM.
  // По умолчанию ВКЛЮЧЕНО; аварийный рычаг — AGENT_VISIT_RATING_REPLY=false +
  // рестарт: чистая цифра снова уйдёт в LLM по правилу промпта «ОЦЕНКА ВИЗИТА».
  AGENT_VISIT_RATING_REPLY: process.env.AGENT_VISIT_RATING_REPLY !== 'false',
  // Предвызов базы знаний на короткое «+» (согласие на отбивку об акции):
  // статью ищет код, экономя один полный проход провайдера. Рычаг —
  // AGENT_PROMO_PREFETCH=false + рестарт (модель вызовет КБ сама, как раньше).
  AGENT_PROMO_PREFETCH: process.env.AGENT_PROMO_PREFETCH !== 'false',
  // Предвызов КБ на вопросе о цене / нерешительности (service-fact.js):
  // справка об услуге в хвост промпта и в напоминание о себе. 'false' гасит.
  AGENT_SERVICE_FACT_PREFETCH: process.env.AGENT_SERVICE_FACT_PREFETCH !== 'false',
  // Медицинский вопрос — статью КБ ищет код до ответа модели (medical-kb.js),
  // блок «СВЕДЕНИЯ ИЗ БАЗЫ ЗНАНИЙ ПО ВОПРОСУ ПАЦИЕНТА» в хвосте промпта.
  // 'false' + рестарт гасит; правила промпта флагом НЕ откатываются — без
  // предвызова правило «СНАЧАЛА БАЗА» велит модели искать в базе самой.
  AGENT_MEDICAL_KB_PREFETCH: process.env.AGENT_MEDICAL_KB_PREFETCH !== 'false',
  // Опасный признак после процедуры (кожа побелела, дыхание, зрение, жар…) —
  // перевод на администратора кодом, без базы и без модели. 'false' гасит.
  AGENT_MEDICAL_RED_FLAGS: process.env.AGENT_MEDICAL_RED_FLAGS !== 'false',
  // «Цена → факт → шаг» кодом (price-followthrough.js): к голой цене
  // оркестратор дописывает предложение из справки КБ и вопрос о записи.
  // Промпт-правило пробник провалил 3/3 (07.10.2026). 'false' гасит.
  AGENT_PRICE_FOLLOWTHROUGH: process.env.AGENT_PRICE_FOLLOWTHROUGH !== 'false',
  // Multi-turn interest → one invitation within the recent conversation.
  AGENT_CONTEXTUAL_BOOKING_OFFERS: process.env.AGENT_CONTEXTUAL_BOOKING_OFFERS !== 'false',
  // Сторож доставки реплик Милы: Chatpush принял delivery (meta.status=success),
  // но сообщение так и не ушло в мессенджер — ни статуса, ни эха (инцидент
  // 2026-08-09, 79773115566). По умолчанию ВКЛЮЧЁН; аварийный рычаг
  // AGENT_DELIVERY_WATCHDOG=false + рестарт гасит РОВНО проход-сторож (повтор
  // отправки и перевод на администратора), ЗАПИСЬ журнала отправок идёт всегда —
  // без неё у инцидента снова не будет ни delivery_id, ни текста реплики.
  AGENT_DELIVERY_WATCHDOG: process.env.AGENT_DELIVERY_WATCHDOG !== 'false',
  // Через сколько минут без подтверждения (статус доставки или эхо) реплика
  // считается непрошедшей. Штатно подтверждение приходит за секунды.
  AGENT_DELIVERY_WATCHDOG_MIN: process.env.AGENT_DELIVERY_WATCHDOG_MIN
    ? parseInt(process.env.AGENT_DELIVERY_WATCHDOG_MIN, 10) : 5,
  // Напоминания Милы о себе, когда пациент замолчал («ожидание ответа клиента»).
  // По умолчанию ВКЛЮЧЕНО, но это НЕ значит «салон уже пишет»: включение — это
  // followup_delay1_min > 0 в настройках салона, а дефолт схемы там 0.
  // Аварийный рычаг AGENT_FOLLOWUP=false + рестарт гасит РОВНО отправки (воркер
  // не стартует), строки очереди пишутся всегда — иначе у инцидента не будет
  // журнала.
  AGENT_FOLLOWUP: process.env.AGENT_FOLLOWUP !== 'false',
  // Вердикты ИИ по перепискам: DIALOG_VERDICTS=false гасит РОВНО плановые прогоны
  // (крон 09:45 и 21:30 мск), кнопка «Проанализировать» работает всегда.
  DIALOG_VERDICTS: process.env.DIALOG_VERDICTS !== 'false',
  // Экономика процедур: ночной синк YClients (каталог, техкарты, сверка транзакций).
  // 'false' гасит ТОЛЬКО крон; вебхуки и ручной POST /api/economics/sync работают.
  ECONOMICS_SYNC: process.env.ECONOMICS_SYNC !== 'false',
  // Провайдер базы знаний: 'aitunnel' | 'gemini' (старый релей/прямой вызов, откат).
  KB_PROVIDER:          process.env.KB_PROVIDER          || 'aitunnel',
  // Кто отвечает в «Спросить ИИ» базы знаний: 'agent' — цепочка Милы (прод: GPT через
  // мост → Claude через мост → Польза; дев: Codex → Польза), иначе прежний путь по
  // KB_PROVIDER. Эмбеддинги поиска от этой настройки не зависят (KB_PROVIDER).
  KB_CHAT_PROVIDER:     process.env.KB_CHAT_PROVIDER     || 'agent',

  // CORS — comma-separated list of allowed origins, e.g.:
  // ALLOWED_ORIGINS=http://89.22.233.73,http://89.22.233.73:8081
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
    : null,

  // API Access Control
  API_PUBLIC: ['/api/auth/login', '/api/auth/register', '/api/app-settings', '/api/salon/logo', '/api/kb/relay', '/api/kb/relay/embed'],
  SPECIALIST_ALLOWED_PREFIXES,
  // Администратор-кассир: те же права, что у специалиста, плюс доступ к чату
  // и к «Документам» (/api/edocs — оформление на ресепшене; /api/edocs/admin закрыт ему самим роутером).
  CASHIER_ALLOWED_PREFIXES: [...SPECIALIST_ALLOWED_PREFIXES, '/api/chat', '/api/edocs', '/api/paper-folders'],

  // S3 (patient photo cases — Yandex Object Storage / S3-compatible)
  S3_ENDPOINT: process.env.S3_ENDPOINT,
  S3_REGION: process.env.S3_REGION || 'ru-central1',
  S3_BUCKET: process.env.S3_BUCKET,
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY,
  S3_SECRET_KEY: process.env.S3_SECRET_KEY,
  S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE === 'true',
  S3_URL_TTL_SECONDS: parseInt(process.env.S3_URL_TTL_SECONDS, 10) || 900,

  // «Документы» (F.Doc): ключ AES-256-GCM для паспортных данных и паролей F.Doc —
  // 32 байта в base64 (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
  // Пусто — модуль не сохраняет ни паспорт, ни пароли (503). Потеря ключа = потеря данных.
  EDOCS_ENC_KEY: process.env.EDOCS_ENC_KEY || '',
  // На ДЕМО-стенде F.Doc (demo.*) отправка разрешена только на эти номера: в дев-БД живые
  // пациенты, а демо-контур шлёт настоящие SMS. Через запятую, канон 7XXXXXXXXXX.
  EDOCS_DEMO_PHONES: (process.env.EDOCS_DEMO_PHONES || '79200255591').split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean),
  // Если задан — ЛЮБЫЕ отправки пациентам из «Документов» (комплекты F.Doc, повторы ссылок, анкеты в
  // мессенджер, ручные и автоматические) уходят только на эти номера. Дев: получает реальные вебхуки
  // клиники и держит боевые аккаунты мессенджеров. Прод: НЕ задавать. Через запятую, канон 7XXXXXXXXXX.
  EDOCS_TEST_PHONES: (process.env.EDOCS_TEST_PHONES || '').split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean),
  // Адрес, по которому пациент открывает анкету (`<адрес>/anketa/<токен>`), без «/» в конце.
  // Нужен автоматике: у крона нет запроса, из которого взять адрес.
  EDOCS_PUBLIC_URL: (process.env.EDOCS_PUBLIC_URL || '').trim().replace(/\/+$/, ''),

  // Леджер склада: 'false' отключает входящий хук.
  STOCK_LEDGER: process.env.STOCK_LEDGER,

  // Sync
  SYNC_DAYS: 365,

  // URL политики обработки ПДн для чекбокса согласия (152-ФЗ). Клиника указывает свой.
  CERT_REQUEST_POLICY_URL: process.env.CERT_REQUEST_POLICY_URL || '/privacy-policy.html',

  // Домены, которым разрешено встраивать публичную форму заявки в iframe (Wix и т.п.).
  // Через запятую в env CERT_REQUEST_FRAME_ANCESTORS, иначе дефолт ниже.
  CERT_REQUEST_FRAME_ANCESTORS: (process.env.CERT_REQUEST_FRAME_ANCESTORS
    ? process.env.CERT_REQUEST_FRAME_ANCESTORS.split(',').map(s => s.trim()).filter(Boolean)
    : ['https://*.wixsite.com', 'https://*.editorx.io', 'https://*.wix.com', 'https://*.filesusr.com', 'https://zumrudin.ru', 'https://www.zumrudin.ru', 'https://peri-clinic.ru', 'https://www.peri-clinic.ru']),

  // Medical Certificate КНД 1151156 — clinic defaults
  MEDICAL_CERT_CLINIC: {
    org_name: process.env.MEDCERT_ORG_NAME || 'ООО «КЛИНИКА ЭСТЕТИЧЕСКОЙ МЕДИЦИНЫ «ПЕРИ КЛИНИК»',
    org_inn:  process.env.MEDCERT_ORG_INN  || '9724060392',
    org_kpp:  process.env.MEDCERT_ORG_KPP  || '772401001',
    signer_name: process.env.MEDCERT_SIGNER || 'Гаджиева Пери Исамудиновна',
  },
};
