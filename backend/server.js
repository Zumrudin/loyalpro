// ============================================================
// LoyalPro — Backend Server v5.0 (modular)
// ============================================================
const config  = require('./config');
const { pool, db } = require('./db');
const { runMigrations } = require('./migrations');
const { reconcileDaily, closeStaleSyncRuns } = require('./services/yclients-reconcile');
const finOps = require('./services/finance-ops');
const { syncGoodsCategories } = require('./services/home-care');
const { syncGoodsCatalog }    = require('./services/yclients-goods-catalog');
const { syncStaffData, syncGoodsSales } = require('./services/staff');
const { refreshSegments }   = require('./services/segments');
const { processS3Orphans }  = require('./services/patient-portfolio');
const { startBroadcastWorker } = require('./services/broadcast');
const { startNotificationWorker } = require('./services/notifications');
const s3                    = require('./services/s3');
const mountRoutes = require('./routes/index');
const { REPORT_ONLY_CSP } = require('./routes/csp-report');
const { createLogger } = require('./logger');
const logger = createLogger('Server');
const cronLogger = createLogger('Cron');
const { safeErrorCode } = require('./utils/safe-error');

const express  = require('express');
const cors     = require('cors');
const cron     = require('node-cron');
const path     = require('path');
const helmet   = require('helmet');

const app = express();

// Trust only the configured reverse proxy. The default accepts XFF from local
// nginx, while a direct remote connection cannot choose the rate-limit key.
app.set('trust proxy', config.TRUST_PROXY);

// Security headers
// Patient photo cases отдают thumbnails из S3 через presigned URL — добавляем
// origin из S3_ENDPOINT в img-src, чтобы CSP не блокировал отрисовку.
const s3ImgOrigin = (() => {
  try { return config.S3_ENDPOINT ? new URL(config.S3_ENDPOINT).origin : null; }
  catch { return null; }
})();
const imgSrc = ["'self'", "data:", "blob:"];
if (s3ImgOrigin) imgSrc.push(s3ImgOrigin);
// Аватары мастеров на дашборде специалиста отдаются напрямую с CDN YClients.
imgSrc.push('https://assets.yclients.com');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy-Report-Only', REPORT_ONLY_CSP);
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "cdn.jsdelivr.net"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      styleSrc:  ["'self'", "'unsafe-inline'"],
      imgSrc,
      connectSrc: ["'self'"],
      fontSrc:   ["'self'", "data:"],
    },
  },
  // HSTS: 1 year, include subdomains. Prevents SSL-strip on first request after
  // the browser has visited at least once.
  hsts: { maxAge: 31536000, includeSubDomains: true },
}));

const defaultOrigins = [
  config.FRONTEND_URL,
  'http://89.22.233.73',
  'http://89.22.233.73:8081',
  'http://89.125.92.223',
  'http://89.125.92.223:3001',
  'http://localhost:8081',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:8081',
  'http://127.0.0.1:3001',
  'http://127.0.0.1',
  'https://zumrudin.ru',
  'https://dev.zumrudin.ru',
  'https://forma.zumrudin.ru', // публичная форма заявки на справку (iframe-встройка в Wix)
];
// Use ALLOWED_ORIGINS env var if provided (comma-separated), otherwise fall back to defaults
const allowedOrigins = config.ALLOWED_ORIGINS || defaultOrigins;

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      const error = new Error('Origin not allowed');
      error.code = 'CORS_FORBIDDEN';
      callback(error);
    }
  },
  credentials: true,
}));
// NOTE: No manual app.options('*', ...) handler — cors() middleware handles OPTIONS preflight correctly.
// This public endpoint has its own small parser, before the general 2 MB JSON parser.
app.use(require('./routes/csp-report'));
app.use(express.json({ limit: '2mb' }));
// Статика фронтенда. ETag и Last-Modified ВКЛЮЧЕНЫ намеренно: на проде nginx
// накрывает .js/.css своим `expires`, и без валидаторов закэшированный файл
// невозможно перепроверить — браузер обязан верить копии до конца срока. Так
// правки фронта доезжали до людей неделями (инцидент с nav.js и «Заботой»), а
// битая копия в кэше телефона жила бы вечно. С ETag браузер шлёт If-None-Match
// и получает пустой 304. HTML по-прежнему no-store: index.html обязан быть
// свежим, иначе он сошлётся на несуществующие версии ассетов.
// Gateway media is private chat data. Keep this deny before express.static:
// authenticated delivery is handled by /api/chat/attachments/:messageId.
// nginx must apply the same rule and must not serve this directory directly.
app.use((req, res, next) => {
  let decoded;
  try { decoded = path.posix.normalize(decodeURIComponent(req.path)); }
  catch { return res.status(400).end(); }
  if (/^\/uploads\/gateway(?:\/|$)/i.test(decoded)) return res.status(404).end();
  next();
});
app.use(express.static(path.join(__dirname, '../frontend'), { etag: true, lastModified: true, setHeaders: (res, filePath) => { if (filePath.endsWith('.html')) { res.setHeader('Cache-Control', 'no-store'); } } }));

// Explicit route for index.html
app.get('/', (req, res) => {
  // index.html не кэшируем — иначе обновления UI «прилипают» в браузере после
  // деплоя/правок CSS/JS (cache-buster в URL не помогает, пока сам HTML стар).
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// Mount all routes (webhook + API)
app.use('/internal/messenger-health/heartbeat', require('./routes/messenger-health-heartbeat'));
mountRoutes(app);

app.use((err, _req, res, next) => {
  if (err?.code === 'CORS_FORBIDDEN') return res.status(403).json({ error: 'Origin not allowed' });
  next(err);
});

// ============================================================
// CRON JOBS
// ============================================================
cron.schedule('0 10 * * *', async () => {
  cronLogger.info('Birthday bonuses...');
  try {
    const salons = await db.many(
      `SELECT s.*,ls.birthday_bonus,ls.birthday_days_before
       FROM salons s JOIN loyalty_settings ls ON ls.salon_id=s.id
       WHERE s.is_active=TRUE AND ls.birthday_enabled=TRUE`
    );
    for (const salon of salons) {
      const target = new Date();
      target.setDate(target.getDate() + (salon.birthday_days_before || 3));
      const clients = await db.many(
        `SELECT * FROM clients WHERE salon_id=$1
         AND EXTRACT(MONTH FROM birthday)=$2 AND EXTRACT(DAY FROM birthday)=$3`,
        [salon.id, target.getMonth() + 1, target.getDate()]
      );
      for (const c of clients) {
        const already = await db.one(
          `SELECT id FROM bonus_transactions WHERE client_id=$1 AND type='birthday'
           AND EXTRACT(YEAR FROM created_at)=EXTRACT(YEAR FROM NOW())`,
          [c.id]
        );
        if (already) continue;
        const bonus = salon.birthday_bonus || 500;
        await db.query('UPDATE clients SET bonus_balance=bonus_balance+$1 WHERE id=$2', [bonus, c.id]);
        const lctRes = await db.query(
          `INSERT INTO loyalty_card_transactions
             (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,txn_date,created_at)
           VALUES ($1,$2,(SELECT yclients_card_id FROM clients WHERE id=$3),'accrual',$4,$5,'🎂 Подарок на день рождения',NOW(),NOW()) RETURNING *`,
          [salon.id, c.id, c.id, bonus, c.bonus_balance + bonus]
        );
        if (lctRes && lctRes.rows && lctRes.rows[0]) await finOps.safely('bonus-birthday', () => finOps.recordLoyaltyTxn(lctRes.rows[0], { origin: 'loyalpro', kind: 'bonus_accrual' }));
        cronLogger.info(`Birthday: ${c.name} +${bonus}`);
      }
    }
  } catch (e) { cronLogger.error(`Birthday cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Полный runSync из крона УБРАН 25.09.2026 (спека docs/superpowers/specs/
// 2026-09-25-yclients-sync-replacement-design.md): 8 800 запросов и 45 минут
// 8 раз в сутки ради данных, которые и так приходят вебхуками; с 26.06 падал на
// лимите YClients в каждом прогоне и выедал квоту у «Заботы» и Милы. Остался
// ручным (POST /api/sync). Его место — ночная сверка `35 4` ниже.
// Категории товаров — на СВОЕЙ минуте: на `:00` уже стартуют syncStaffData +
// syncGoodsSales (`0 * * * *`), и общий бёрст ронял «Заботу» лимитом в 12:00.
cron.schedule('10 */3 * * *', async () => {
  try {
    const salons = await db.many(
      `SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL AND yclients_user_token IS NOT NULL`
    );
    for (const salon of salons) {
      syncGoodsCategories(salon).catch(e => cronLogger.error(`GoodsCatSync salon=${salon.id}: ${safeErrorCode(e)}`));
    }
  } catch (e) { cronLogger.error(`GoodsCatSync cron: ${safeErrorCode(e)}`); }
});

// Ночная сверка с YClients (services/yclients-reconcile.js): записи за 2 дня по
// changed_after, карточки/карты активных клиентов, last_visit_at. В 04:35 мск в
// YClients никто не ходит; `40 4` заняты чистками БД. Салоны — последовательно,
// а не параллельно: квота YClients общая на инстанс.
cron.schedule('35 4 * * *', async () => {
  try {
    const salons = await db.many(
      `SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL AND yclients_user_token IS NOT NULL`
    );
    for (const salon of salons) {
      try {
        const r = await reconcileDaily(salon);
        cronLogger.info(`reconcile salon=${salon.id}: records=${r.records} clients=${r.clients} errors=${r.clientErrors} lost_webhooks=${r.lost.length}`);
      } catch (e) { cronLogger.error(`reconcile salon=${salon.id}: ${safeErrorCode(e)}`); }
    }
  } catch (e) { cronLogger.error(`reconcile cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Экономика процедур: ночной проход YClients (каталог, техкарты, транзакции,
// привязки) — 5:05 мск, после сверки записей 4:35 и чистки 4:40; ≈33 запроса.
if (config.ECONOMICS_SYNC) {
  cron.schedule('5 5 * * *', async () => {
    try { await require('./services/economics').runNightlyAll(); }
    catch (e) { cronLogger.error(`economics nightly: ${safeErrorCode(e)}`); }
  }, { timezone: 'Europe/Moscow' });
} else {
  cronLogger.warn('ECONOMICS_SYNC=false — ночной синк экономики выключен');
}

// Вердикты ИИ по перепискам (services/dialog-verdicts, спека 2026-10-04): дважды
// в день, ОБА раза вне окна Милы 22:00–09:30 — анализ делит с ней мост dev
// (2 слота), и утренний прогон в 09:45 застаёт мост свободным. Окно отбора
// 36 часов: вчера и сегодня с запасом; диалог-день без новых сообщений с
// прошлого вердикта повторно не отправляется. Салоны последовательно.
const runDialogVerdictsCron = async () => {
  if (!config.DIALOG_VERDICTS) return;
  try {
    const salons = await db.many(`SELECT id FROM salons WHERE is_active=TRUE`);
    const msk = (shift) => new Date(Date.now() + shift * 86400e3).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
    for (const s of salons) {
      try {
        const r = await require('./services/dialog-verdicts/run').runVerdicts(
          { salonId: s.id, from: msk(-2), to: msk(0), trigger: 'cron', sinceHours: 36 });
        const res = await r.done;
        cronLogger.info(`dialog verdicts salon=${s.id}: к анализу=${res.requested} ок=${res.analyzed} сбой=${res.failed} модель=${res.model}`);
      } catch (e) {
        if (e.code === 'RUN_IN_PROGRESS') cronLogger.warn(`dialog verdicts salon=${s.id}: пропуск тика, идёт ручной прогон`);
        else cronLogger.error(`dialog verdicts salon=${s.id}: ${require('./services/dialog-verdicts/errors').safeError(e)}`);
      }
    }
  } catch (e) { cronLogger.error(`dialog verdicts cron: ${require('./services/dialog-verdicts/errors').safeError(e)}`); }
};
cron.schedule('45 9 * * *', runDialogVerdictsCron, { timezone: 'Europe/Moscow' });
cron.schedule('30 21 * * *', runDialogVerdictsCron, { timezone: 'Europe/Moscow' });

// Каталог товаров синхронизируется в СВОЮ минуту, а не вместе с остальными.
// На минуте 0 по одному салону разом стартовали runSync + syncGoodsCategories
// + syncStaffData + syncGoodsSales, и общая квота YClients выедалась до того,
// как каталог доходил до конца списка категорий: хвост категорий падал с
// «Превышен лимит запросов» в КАЖДОМ прогоне (инцидент 2026-08-02).
// (runSync из крона убран 25.09.2026, syncGoodsCategories — на `10 */3`.)
cron.schedule('25 */3 * * *', async () => {
  try {
    const salons = await db.many(
      `SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL AND yclients_user_token IS NOT NULL`
    );
    for (const salon of salons) {
      syncGoodsCatalog(salon).catch(e => cronLogger.error(`GoodsCatalogSync salon=${salon.id}: ${safeErrorCode(e)}`));
    }
  } catch (e) { cronLogger.error(`GoodsCatalogSync cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

cron.schedule('0 * * * *', async () => {
  try {
    const salons = await db.many(
      `SELECT * FROM salons WHERE is_active=TRUE AND yclients_company_id IS NOT NULL AND yclients_user_token IS NOT NULL`
    );
    for (const salon of salons) {
      syncStaffData(salon).catch(e => cronLogger.error(`StaffSync salon=${salon.id}: ${safeErrorCode(e)}`));
      syncGoodsSales(salon.id).catch(e => cronLogger.error(`GoodsSalesSync salon=${salon.id}: ${safeErrorCode(e)}`));
    }
  } catch (e) { cronLogger.error(`StaffSync cron: ${safeErrorCode(e)}`); }
});

cron.schedule('30 * * * *', async () => {
  try {
    const salons = await db.many(`SELECT id FROM salons WHERE is_active=TRUE`);
    for (const s of salons) {
      refreshSegments(s.id).catch(e => cronLogger.error(`Segments cron salon=${s.id}: ${safeErrorCode(e)}`));
    }
  } catch (e) { cronLogger.error(`Segments cron: ${safeErrorCode(e)}`); }
});

// Журнал авторства исходящих (по нему вебхук отличает эхо наших отправок от
// сообщения, набранного администратором вручную) нужен ровно до прихода эха —
// старые строки чистим раз в сутки.
cron.schedule('40 4 * * *', () => {
  require('./services/outgoing-authorship').cleanup();
  // Журнал tool-цикла Милы (agent_tool_events): форензика 30 дней, дальше в мусор.
  require('./services/agent/tool-events').cleanup();
  // Журнал отправок реплик (agent_reply_deliveries) — та же форензика, 30 дней.
  require('./services/agent/delivery-watchdog').cleanup();
});

// Patient photo cases: периодически добиваем S3-удаления, которые не дошли в основном потоке.
cron.schedule('17 3 * * *', async () => {
  try {
    const r = await processS3Orphans(db, s3);
    if (r.processed > 0) cronLogger.info(`s3 orphans: ${JSON.stringify(r)}`);
  } catch (e) { cronLogger.error(`s3 orphans cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Сверка revenue_operations с YClients за последние 7 дней: удаляем операции,
// которые в YClients удалены (переразбивка оплаты), а delete-webhook не дошёл —
// иначе они завышают выручку на дашбордах; и добавляем те, чей create-webhook
// потерялся (с 28.10.2026). Ночью, когда оплаты не проводятся.
cron.schedule('40 4 * * *', async () => {
  try {
    const { reconcileRecentAllSalons } = require('./services/revenue-reconcile');
    const r = await reconcileRecentAllSalons(7);
    if (r.stale > 0 || r.missing > 0) cronLogger.info(`revenue reconcile ${r.from}..${r.to}: удалено зависших=${r.deleted}, добавлено потерянных=${r.added} из ${r.missing}`);
  } catch (e) { cronLogger.error(`revenue reconcile cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Журнал финансовых операций (finance_operations): ночной догон за 7 дней — пакеты журнала,
// кассовые операции YClients и бонусные проводки. После сверки revenue_operations (04:40),
// чтобы удалённые там операции уже не попали в журнал. Те же upsert, что и в хуках; повторный
// проход ничего не дублирует.
cron.schedule('50 4 * * *', async () => {
  try {
    const r = await finOps.reconcile({ days: 7 });
    cronLogger.info(`finance ops reconcile: journal=${r.journal} revenue=${r.revenue} loyalty=${r.loyalty} cancelled=${r.cancelled} errors=${r.errors}`);
  } catch (e) { cronLogger.error(`finance ops reconcile cron: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Вечерний автосброс пауз «отвечал администратор»: на открытии окна расписания
// диалоги, поставленные на паузу ДО окна, возвращаются Миле. Тик, а не разовый
// крон на время старта окна: schedule_start у каждого салона свой и меняется из
// админки, а рестарт процесса не должен стоить салону целой ночи ручной работы.
// Подробности и разбор инцидента — services/agent/operator-pause-sweep.js.
cron.schedule('*/5 * * * *', async () => {
  try {
    await require('./services/agent/operator-pause-sweep').sweepAll();
  } catch (e) { cronLogger.error(`operator pause sweep: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// Сторож доставки реплик Милы: Chatpush отвечает success в момент постановки в
// очередь, и сообщение может не уйти вовсе — ни статуса, ни эха (инцидент
// 2026-08-09). Тик каждые 2 минуты при пороге 5: подтверждение штатно приходит
// за секунды, лишние тики дёшевы (запрос по частичному индексу pending).
// Подробности и разбор — services/agent/delivery-watchdog.js.
cron.schedule('*/2 * * * *', async () => {
  try {
    const r = await require('./services/agent/delivery-watchdog').sweep();
    if (r && (r.retried || r.escalated)) {
      cronLogger.warn(`delivery watchdog: повторов=${r.retried}, переводов на человека=${r.escalated}`);
    }
  } catch (e) { cronLogger.error(`delivery watchdog: ${safeErrorCode(e)}`); }
}, { timezone: 'Europe/Moscow' });

// «Документы» (F.Doc): опрос статусов комплектов — страховка к вебхуку SetStatus и
// докачка подписанных PDF в S3. EDOCS_POLL=false гасит только опрос (вебхук работает).
// Крон — каждую минуту, а КАК ЧАСТО опрашивать комплект, решает SQL (store.DUE_SQL): отправленные
// за 2 часа — раз в минуту (пациент подписывает у стойки — карточка дашборда зеленеет за минуту),
// прочие — раз в 5 минут и реже. Подробности — services/edocs/packages.js (refreshDue).
if (process.env.EDOCS_POLL !== 'false') {
  cron.schedule('* * * * *', async () => {
    try {
      const r = await require('./services/edocs/packages').refreshDue();
      if (r && r.changed) cronLogger.info(`edocs: проверено комплектов=${r.checked}, изменился статус=${r.changed}`);
    } catch (e) { cronLogger.error(`edocs poll: ${safeErrorCode(e)}`); }
  }, { timezone: 'Europe/Moscow' });
}

// «Документы»: автоматика (перед визитом, акт после оплаты, повторы) и устаревание анкет —
// services/edocs/automation.js. По умолчанию у салона выключена (настройки «Автоматизация»);
// EDOCS_AUTOMATION=false гасит крон целиком. Крон ставится при загрузке модуля, а миграции идут ниже,
// при старте: первый тик после выката приходил раньше новых таблиц (дев 25.10.2026: «relation
// "edoc_patient_forms" does not exist») — до конца миграций тики пропускаются.
let edocsSchemaReady = false;
if (process.env.EDOCS_AUTOMATION !== 'false') {
  cron.schedule('* * * * *', async () => {
    if (!edocsSchemaReady) return;
    try {
      const r = await require('./services/edocs/automation').runOnce();
      if (r && (r.previsit || r.act || r.remind || r.errors)) {
        cronLogger.info(`edocs auto: перед визитом=${r.previsit}, акты=${r.act}, повторы=${r.remind}, ошибки салонов=${r.errors}`);
      }
    } catch (e) { cronLogger.error(`edocs auto: ${safeErrorCode(e)}`); }
  }, { timezone: 'Europe/Moscow' });
}

// Журнал записи (local-first, спека 2026-11-10): зеркало записей и кэш
// справочников/графиков освежаются кроном, чтобы журнал читал локальные данные.
// Прогоны одного крона не наслаиваются (процессный guard). В лог — только id
// салона и код ошибки: тексты исключений YClients могут нести данные пациентов.
let journalSchemaReady = false;
let journalWarmUp = null;
if (config.JOURNAL_LOCAL_FIRST) {
  const jMirror = require('./services/journal/mirror');
  const jReference = require('./services/journal/reference-cache');
  const journalSalons = () => db.any('SELECT * FROM salons WHERE yclients_company_id IS NOT NULL AND is_active=TRUE');
  const journalRefresh = async salon => {
    const today = jMirror.todayMsk();
    await jReference.refreshReference(salon);
    await jReference.refreshSchedules(salon, today, jMirror.shiftDate(today, 60));
  };
  const journalSync = kind => salon => { const w = jMirror.windowFor(kind); return jMirror.syncWindow(salon, w.from, w.to); };
  const journalRunning = new Set();
  const journalJob = (name, fn, log) => async () => {
    if (!journalSchemaReady || journalRunning.has(name)) return;
    journalRunning.add(name);
    try {
      for (const salon of await journalSalons()) {
        try { await fn(salon); } catch (e) { log(`journal ${name} salon=${salon.id}: ${e?.code || 'error'} status=${e?.response?.status || e?.status || '-'} ${String(e?.message || '').slice(0, 160)}`); }
      }
    } catch (e) { log(`journal ${name}: ${e?.code || 'error'}`); }
    finally { journalRunning.delete(name); }
  };
  const cronErr = msg => cronLogger.error(msg);
  cron.schedule('*/10 * * * *', journalJob('mirror-near', journalSync('near'), cronErr), { timezone: 'Europe/Moscow' });
  cron.schedule('20 3 * * *', journalJob('mirror-far', journalSync('far'), cronErr), { timezone: 'Europe/Moscow' });
  const refreshJob = journalJob('reference', journalRefresh, cronErr);
  cron.schedule('*/30 * * * *', refreshJob, { timezone: 'Europe/Moscow' });
  // Разовый прогрев при старте — тот же guard, что у крона справочников.
  journalWarmUp = journalJob('reference', journalRefresh, msg => logger.warn(msg));
}

// ============================================================
// START
// ============================================================
const PORT = config.PORT;
pool.connect()
  .then(async client => {
    await runMigrations(client);
    edocsSchemaReady = true;
    journalSchemaReady = true;
    client.release();
    await require('./services/webhook-security-status').validateStartup(db, config)
      .catch(() => logger.warn('Webhook configuration inventory unavailable; authentication remains fail-closed'));
    // Прогон синка/сверки, оборванный рестартом, иначе висит running вечно
    // (27 таких строк на проде с марта 2026).
    for (const salon of await db.any('SELECT id FROM salons')) {
      await require('./services/dialog-verdicts/store').closeStaleRuns(salon.id)
        .catch(() => logger.warn('dialog_verdict_runs: stale run cleanup failed'));
    }
    await closeStaleSyncRuns().then(n => { if (n) logger.warn(`sync_logs: закрыто зависших running=${n}`); })
      .catch(e => logger.warn(`sync_logs: не удалось закрыть зависшие running: ${safeErrorCode(e)}`));
    app.listen(PORT, config.BIND_HOST, () => {
      logger.info(`Server running on port ${PORT}`);
      logger.info('Webhook: POST /yclients/webhook.v2/:companyId');
      logger.info('Register: POST /api/auth/register');
      startBroadcastWorker();
      require('./services/broadcast-messengers/worker').start();
      startNotificationWorker();
      if (config.MESSENGER_HEALTH.enabled) {
        cron.schedule('* * * * *', async () => {
          try { await require('./services/messenger-health').tick(); }
          catch (_) { cronLogger.warn('messenger-health: cycle failed'); }
        }, { timezone: 'Europe/Moscow' });
      }
      require('./services/care/worker').startCareWorker();
      require('./services/reminders/worker').startRemindersWorker();
      require('./services/paper-folders').start();
      require('./services/agent/followup-worker').startFollowupWorker();
      if (config.JOURNAL_OUTBOX) require('./services/journal/outbox-worker').start();
      if (journalWarmUp) journalWarmUp().catch(() => logger.warn('journal warm-up failed'));
    });
  })
  .catch(e => {
    logger.error(`PostgreSQL error: ${safeErrorCode(e)}`);
    app.listen(PORT, config.BIND_HOST, () => logger.warn(`Server started WITHOUT DB on port ${PORT}`));
  });
