const { randomBytes, createHash } = require('node:crypto');

const { isCalendarDate } = require('../utils/period');

const MAX_AMOUNT = 10_000_000;
const PAGE_SIZE = 50;
const MOSCOW_DATE = "(statement_timestamp() AT TIME ZONE 'Europe/Moscow')::date";
const TYPE_COLUMNS = `id, title, nominal, price, valid_days, single_use, theme, description, archived, allow_edits,
  preprinted, service_ids, category, valid_months, to_char(fixed_expiry, 'YYYY-MM-DD') AS fixed_expiry, min_nominal, max_nominal`;
const ITEM_COLUMNS = `id, type_snapshot, code, balance, method, sold_at, buyer_client_id, owner_client_id, staff_yc_id, storage_id,
  to_char(expires_on, 'YYYY-MM-DD') AS expires_on,
  CASE WHEN refunded THEN 'refunded'
       WHEN balance = 0 THEN 'used'
       WHEN expires_on < ${MOSCOW_DATE} THEN 'expired'
       ELSE 'active' END AS status`;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function integer(value, label, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    fail(400, `${label}: укажите целое число от 1 до ${max}`);
  }
  return value;
}

function id(value) {
  return integer(value, 'Идентификатор', 2_147_483_647);
}

function requestId(value) {
  if (typeof value !== 'string' || value.length !== 36 ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    fail(400, 'Некорректный идентификатор запроса');
  }
  return value.toLowerCase();
}

function normalCode(value = '') {
  if (typeof value !== 'string') fail(400, 'Некорректный код сертификата');
  const code = value.trim();
  if (code && !/^[A-Za-z0-9]{6,32}$/.test(code)) {
    fail(400, 'Код должен содержать от 6 до 32 латинских букв или цифр');
  }
  return code.toUpperCase();
}

function generateCode() {
  return randomBytes(10).toString('hex').toUpperCase();
}

function typeView(row) {
  return {
    id: row.id,
    title: row.title,
    nominal: row.nominal,
    price: row.price,
    validDays: row.valid_days,
    preprinted: row.preprinted,
    serviceIds: (row.service_ids || []).map(Number),
    category: row.category,
    validMonths: row.valid_months,
    expiresOn: row.fixed_expiry,
    minNominal: row.min_nominal,
    maxNominal: row.max_nominal,
    singleUse: row.single_use,
    theme: row.theme,
    description: row.description,
    archived: row.archived,
    allowEdits: row.allow_edits,
  };
}

function maskedCode(code) {
  return code.length < 10 ? '••••' : `••••${code.slice(-4)}`;
}

function itemView(row, fullCode = false) {
  return {
    ...row.type_snapshot,
    id: row.id,
    code: row.owner_client_id ? null : fullCode ? row.code : maskedCode(row.code),
    buyerClientId: row.buyer_client_id,
    ownerClientId: row.owner_client_id,
    staffId: row.staff_yc_id == null ? null : Number(row.staff_yc_id),
    storageId: row.storage_id == null ? null : Number(row.storage_id),
    balance: row.balance,
    status: row.status,
    soldAt: new Date(row.sold_at).toISOString(),
    expiresOn: row.expires_on,
    method: row.method,
  };
}

function operationReason(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || Array.from(reason).length > 300 || reason.includes('\0')) {
    fail(400, 'Укажите причину от 1 до 300 символов');
  }
  return reason;
}

function eventId(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) ||
      BigInt(value) > 9_223_372_036_854_775_807n) {
    fail(400, 'Некорректный идентификатор события');
  }
  return value;
}

// Each operation, its first response, and its side effects share the caller's transaction.
async function replay(c, salon, request, kind, payload) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('gift_certificate:' || $1::integer::text || ':' || $2::uuid::text, 0))", [salon, request]);
  const { rows: [event] } = await c.query(`
    SELECT kind = $3 AND request_payload = $4::jsonb AS matches, result_item
      FROM gift_certificate_events
     WHERE salon_id = $1 AND request_id = $2
  `, [salon, request, kind, payload]);
  if (event && !event.matches) fail(409, 'Идентификатор запроса уже использован для другой операции');
  return event?.result_item;
}

async function recordEvent(c, salon, user, request, kind, payload, item, amount, forfeited, sourceEventId = null) {
  await c.query(`
    INSERT INTO gift_certificate_events
      (salon_id, certificate_id, actor_id, kind, amount, forfeited, request_id, request_payload, result_item, reason, source_event_id, before_value, after_value)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  `, [salon, item.id, user, kind, amount, forfeited, request, payload, item, payload.reason ?? null, sourceEventId,
    payload.beforeValue ?? null, payload.afterValue ?? null]);
}

async function auditCodeAccess(c, salon, user, certificateId, kind) {
  await c.query(`
    INSERT INTO gift_certificate_code_access (salon_id, certificate_id, actor_id, kind)
    VALUES ($1, $2, $3, $4)
  `, [salon, certificateId, user, kind]);
}

const catalog = `FROM service_catalog c JOIN salons s ON s.id=c.salon_id
  LEFT JOIN service_categories g ON g.salon_id=c.salon_id AND g.id=c.category_id
  WHERE c.salon_id=$1 AND c.active AND (c.yclients_id IS NULL OR c.yclients_company_id::text=s.yclients_company_id::text)`;

async function services(c, salon) {
  const { rows } = await c.query(`SELECT c.id, c.title, g.id AS "categoryId", g.title AS category ${catalog} ORDER BY g.title,g.id,c.title,c.id`, [salon]);
  return { services: rows.map(s => ({ ...s, id: Number(s.id) })) };
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const numberHash = (salon, code) => digest([salon, code]);
// Sales and reservations share one namespace, even across types.
const lockNumbers = (c, salon) => c.query('SELECT pg_advisory_xact_lock(31842, $1::int)', [salon]);

async function importNumbers(c, salon, user, body, save) {
  const typeId = id(body.id);
  if (!Array.isArray(body.codes) || !body.codes.length || body.codes.length > 500)
    fail(400, 'Укажите от 1 до 500 номеров');
  const issues = [], seen = new Set();
  const codes = body.codes.map((raw, i) => {
    const code = typeof raw === 'string' && /^[a-zA-Z0-9]{6,32}$/.test(raw.trim()) ? raw.trim().toUpperCase() : '';
    if (!code || seen.has(code)) {
      issues.push({ line: i+1, error: code ? 'Повтор в тираже' : 'Нужно 6–32 латинских буквы или цифры' });
      return null;
    }
    seen.add(code);
    return code;
  });
  const request = save && requestId(body.requestId);
  const fingerprint = digest([salon, typeId, user, codes]);
  if (save) {
    if (issues.length) fail(400, 'Исправьте номера и повторите проверку');
    await lockNumbers(c, salon);
    const { rows: [prior] } = await c.query(
      'SELECT payload_hash, inserted, available FROM gift_certificate_batches WHERE salon_id=$1 AND request_id=$2', [salon, request]);
    if (prior) {
      if (prior.payload_hash !== fingerprint) fail(409, 'Запрос уже использован для другого тиража');
      return { inserted: prior.inserted, available: prior.available };
    }
  }
  const { rows: [type] } = await c.query(`
    SELECT (SELECT count(*)::int FROM gift_certificate_numbers WHERE salon_id=$1 AND type_id=$2 AND certificate_id IS NULL) AS available
    FROM gift_certificate_types WHERE salon_id=$1 AND id=$2 AND preprinted AND NOT archived FOR SHARE`, [salon, typeId]);
  if (!type) fail(409, 'Нужен действующий тип с номерами из тиража');
  const hashes = codes.map(code => numberHash(salon, code));
  const sold = await c.query('SELECT code FROM gift_certificates WHERE salon_id=$1 AND code=ANY($2::text[])', [salon, codes]);
  const reserved = await c.query('SELECT code_hash FROM gift_certificate_numbers WHERE salon_id=$1 AND code_hash=ANY($2::text[])', [salon, hashes]);
  const taken = new Set([...sold.rows.map(r => numberHash(salon, r.code)), ...reserved.rows.map(r => r.code_hash)]);
  hashes.forEach((hash, i) => {
    if (taken.has(hash)) issues.push({ line: i+1, error: 'Номер уже зарегистрирован' });
  });
  if (!save) return { total: codes.length, valid: codes.length - issues.length,
    issues: issues.sort((a,b) => a.line-b.line), available: type.available };
  if (issues.length) fail(409, 'Номера уже заняты. Повторите проверку');
  const available = type.available + codes.length;
  await c.query(`INSERT INTO gift_certificate_batches (salon_id,request_id,type_id,actor_id,payload_hash,inserted,available)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [salon, request, typeId, user, fingerprint, codes.length, available]);
  await c.query(`INSERT INTO gift_certificate_numbers (salon_id,request_id,type_id,code_hash)
    SELECT $1,$2,$3,unnest($4::text[])`, [salon, request, typeId, hashes]);
  return { inserted: codes.length, available };
}
const batchPreview = (c, salon, user, body) => importNumbers(c, salon, user, body, false);
const batch = (c, salon, user, body) => importNumbers(c, salon, user, body, true);

async function types(c, salon) {
  const { rows } = await c.query(`
    SELECT ${TYPE_COLUMNS}, (SELECT count(*)::int FROM gift_certificate_numbers n
      WHERE n.salon_id=$1 AND n.type_id=t.id AND n.certificate_id IS NULL) AS available
    FROM gift_certificate_types t WHERE salon_id = $1 ORDER BY id
  `, [salon]);
  return { types: rows.map(row => ({ ...typeView(row), availableCount: row.available })) };
}

async function createType(c, salon, user, body) {
  const { nominal, price, validDays = null, singleUse = false, theme = 'rose', allowEdits = false } = body;
  const { validMonths = null, expiresOn = null, minNominal = null, maxNominal = null, category = '' } = body;
  if (typeof category !== 'string' || category.length > 80 || category.includes('\0')) fail(400, 'Проверьте категорию');
  if ([validDays, validMonths, expiresOn].filter(v => v != null).length > 1) fail(400, 'Выберите один вариант срока действия');
  if (validMonths != null) integer(validMonths, 'Срок в месяцах', 120);
  if (expiresOn != null && (!isCalendarDate(expiresOn) || expiresOn.startsWith('0000'))) fail(400, 'Проверьте дату окончания');
  if (minNominal != null || maxNominal != null) {
    integer(maxNominal, 'Максимальный номинал', MAX_AMOUNT);
    integer(minNominal, 'Минимальный номинал', maxNominal);
    if (nominal !== minNominal || price !== minNominal) fail(400, 'Начальная цена и номинал должны совпадать с минимумом');
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : body.description;
  if (!title || title.length > 120 || title.includes('\0')) fail(400, 'Укажите название до 120 символов');
  if (description !== undefined &&
      (typeof description !== 'string' || description.length > 2000 || description.includes('\0'))) {
    fail(400, 'Укажите описание до 2000 символов');
  }
  integer(nominal, 'Номинал', MAX_AMOUNT);
  integer(price, 'Цена', MAX_AMOUNT);
  if (validDays !== null) integer(validDays, 'Срок действия', 3650);
  if (typeof singleUse !== 'boolean') fail(400, 'Некорректный признак одноразового сертификата');
  if (typeof allowEdits !== 'boolean') fail(400, 'Некорректный признак редактируемого сертификата');
  if (!['rose', 'forest', 'night'].includes(theme)) fail(400, 'Некорректное оформление');
  const { preprinted = false, serviceIds = [] } = body;
  if (typeof preprinted !== 'boolean' || !Array.isArray(serviceIds) || serviceIds.length > 500)
    fail(400, 'Проверьте параметры тиража и услуг');
  const ids = [...new Set(serviceIds.map(id))].sort((a,b) => a-b);
  if (ids.length) {
    const active = await c.query(`SELECT c.id ${catalog} AND c.id=ANY($2::int[]) FOR SHARE OF c`, [salon, ids]);
    if (active.rows.length !== ids.length) fail(400, 'Выберите действующие услуги салона');
  }
  const { rows: [row] } = await c.query(`
    INSERT INTO gift_certificate_types
      (salon_id, title, nominal, price, valid_days, single_use, theme, description, allow_edits,
       category, valid_months, fixed_expiry, min_nominal, max_nominal, preprinted, service_ids)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
    RETURNING ${TYPE_COLUMNS}
  `, [salon, title, nominal, price, validDays, singleUse, theme, description ?? '', allowEdits,
    category.trim(), validMonths, expiresOn, minNominal, maxNominal, preprinted, ids]);
  return { type: typeView(row) };
}

async function archive(c, salon, user, body) {
  const typeId = id(body.id);
  if (typeof body.archived !== 'boolean') fail(400, 'Некорректный признак архивного типа');
  const { rows: [row] } = await c.query(`
    UPDATE gift_certificate_types SET archived = $3 WHERE salon_id = $1 AND id = $2
    RETURNING ${TYPE_COLUMNS}
  `, [salon, typeId, body.archived]);
  if (!row) fail(404, 'Тип сертификата не найден');
  return { type: typeView(row) };
}

async function suggest(c, salon) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    const { rows } = await c.query(
      `SELECT 1 FROM gift_certificates WHERE salon_id = $1 AND code = $2
       UNION ALL SELECT 1 FROM gift_certificate_numbers WHERE salon_id=$1 AND code_hash=$3`,
      [salon, code, numberHash(salon, code)],
    );
    if (!rows.length) return { code };
  }
  fail(409, 'Не удалось подобрать свободный код');
}

async function list(c, salon, user, { page = 1, query = '', allowReveal = false } = {}) {
  const pageNumber = typeof page === 'string' && /^\d+$/.test(page) ? Number(page) : page;
  integer(pageNumber, 'Страница', 2_147_483_647);
  if (typeof query !== 'string' || query.length > 32 || query.includes('\0')) {
    fail(400, 'Некорректный поисковый запрос');
  }
  const { rows } = await c.query(`
    WITH matching AS (
      SELECT * FROM gift_certificates WHERE salon_id = $1
        AND ($2 = '' OR (owner_client_id IS NULL AND (code = $2 OR
          (length(code) >= 10 AND right(code, 4) = $2) OR ($5 AND strpos(code, $2) > 0))))
    ), totals AS (
      SELECT count(*) AS total FROM matching
    )
    SELECT totals.total, page.*
      FROM totals
      LEFT JOIN LATERAL (
        SELECT ${ITEM_COLUMNS} FROM matching ORDER BY id DESC LIMIT $3 OFFSET $4
      ) page ON true
     ORDER BY page.id DESC
  `, [salon, query.trim().toUpperCase(), PAGE_SIZE, (pageNumber - 1) * PAGE_SIZE, allowReveal === true]);
  return { items: rows.filter((row) => row.id !== null).map((row) => itemView(row)), total: Number(rows[0].total) };
}

async function detail(c, salon, user, body) {
  const { rows: [row] } = await c.query(`
    SELECT ${ITEM_COLUMNS},
           (SELECT jsonb_agg(jsonb_build_object(
               'id', e.id::text, 'kind', e.kind, 'amount', e.amount, 'forfeited', e.forfeited,
               'createdAt', e.created_at, 'actorId', e.actor_id, 'reason', e.reason,
               'visit', COALESCE(e.request_payload->>'visit'='true',false),
               'beforeValue', e.before_value, 'afterValue', e.after_value,
               'sourceEventId', e.source_event_id::text, 'undone', EXISTS (
                 SELECT 1 FROM gift_certificate_events undo
                  WHERE undo.salon_id = e.salon_id AND undo.certificate_id = e.certificate_id
                    AND undo.source_event_id = e.id
               )
             ) ORDER BY e.id)
              FROM gift_certificate_events e
             WHERE e.salon_id = gc.salon_id AND e.certificate_id = gc.id) AS events
      FROM gift_certificates gc
     WHERE gc.salon_id = $1 AND gc.id = $2
  `, [salon, id(body.id)]);
  if (!row) fail(404, 'Сертификат не найден');
  const events = (row.events ?? []).map((event) => ({
    ...event,
    createdAt: new Date(event.createdAt).toISOString(),
  }));
  return { item: { ...itemView(row), refundable: canRefund(row, events.some(({ kind }) => kind === 'adjust')) }, events };
}

async function readCode(c, salon, certificateId) {
  const { rows: [row] } = await c.query(`
    SELECT code FROM gift_certificates WHERE salon_id = $1 AND id = $2 AND owner_client_id IS NULL
  `, [salon, certificateId]);
  if (!row) fail(404, 'Сертификат не найден');
  return row.code;
}

async function reveal(c, salon, user, body) {
  const certificateId = id(body.id);
  const code = await readCode(c, salon, certificateId);
  await auditCodeAccess(c, salon, user, certificateId, 'reveal');
  return { code };
}

async function staffChoices(c, salon) {
  const { rows: [source] } = await c.query(
    "SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind='staff'", [salon]);
  return (Array.isArray(source?.payload) ? source.payload : [])
    .filter(s => s && !s.fired && !s.is_deleted && Number.isSafeInteger(Number(s.id)) && Number(s.id) > 0)
    .map(s => ({ id: Number(s.id), name: String(s.name || '') }));
}

async function saleOptions(c, salon) {
  const staff = await staffChoices(c, salon);
  const { rows } = await c.query(`SELECT id,title FROM stock_storages
    WHERE salon_id=$1 AND is_active AND for_sale ORDER BY title,id`, [salon]);
  return { staff, storages: rows.map(s => ({ ...s, id: Number(s.id) })) };
}

async function clients(c, salon, user, { query }) {
  if (typeof query !== 'string' || query.length > 100 || query.includes('\0')) fail(400, 'Проверьте запрос');
  const term = query.trim();
  if (!term) return { clients: [] };
  const { rows } = await c.query(`SELECT id,name FROM clients WHERE salon_id=$1 AND
    (id::text=$2 OR (length($2)>=2 AND strpos(lower(name),lower($2))>0)) ORDER BY name,id LIMIT 30`, [salon, term]);
  return { clients: rows };
}

async function forClient(c, salon, user, body) {
  const clientId = id(body.id);
  const { rows: [client] } = await c.query('SELECT id,name FROM clients WHERE salon_id=$1 AND id=$2', [salon, clientId]);
  if (!client) fail(404, 'Клиент не найден');
  const { rows } = await c.query(`SELECT ${ITEM_COLUMNS} FROM gift_certificates gc
    WHERE gc.salon_id=$1 AND COALESCE(gc.owner_client_id, (
      SELECT u.client_id FROM gift_certificate_visit_uses u
      WHERE u.salon_id=gc.salon_id AND u.certificate_id=gc.id
        AND u.undo_event_id IS NULL AND u.client_id IS NOT NULL
      ORDER BY u.event_id DESC LIMIT 1
    ), gc.buyer_client_id)=$2
    ORDER BY sold_at DESC,id DESC`, [salon, clientId]);
  return { client, items: rows.map(row => itemView(row)) };
}

function saleFields(body) {
  const values = {};
  for (const key of ['buyerClientId','ownerClientId','staffId','storageId','nominal']) {
    if (body[key] != null) values[key] = integer(body[key], key, key === 'nominal' ? MAX_AMOUNT :
      key.endsWith('ClientId') ? 2147483647 : Number.MAX_SAFE_INTEGER);
  }
  if (body.soldAt != null) {
    if (!body.canBackdate) fail(403, 'Недостаточно прав для изменения даты продажи');
    if (typeof body.soldAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(body.soldAt)
        || !isCalendarDate(body.soldAt.slice(0,10)) || !Number.isFinite(Date.parse(body.soldAt))) fail(400, 'Проверьте время продажи');
    values.soldAt = new Date(body.soldAt).toISOString();
  }
  return values;
}

async function checkSale(c, salon, fields, snapshot) {
  const { buyerClientId, staffId, storageId, nominal, soldAt } = fields;
  if (snapshot.minNominal != null) {
    if (nominal == null || nominal < snapshot.minNominal || nominal > snapshot.maxNominal)
      fail(400, 'Укажите сумму в разрешённом диапазоне');
    snapshot.nominal = snapshot.price = nominal;
  } else if (nominal != null) fail(400, 'Для этого типа задан фиксированный номинал');
  if (buyerClientId) {
    const { rows } = await c.query('SELECT id FROM clients WHERE salon_id=$1 AND id=$2 FOR KEY SHARE', [salon, buyerClientId]);
    if (!rows.length) fail(404, 'Клиент не найден');
  }
  if (staffId && !(await staffChoices(c, salon)).some(s => s.id === staffId)) fail(409, 'Сотрудник недоступен');
  if (storageId) {
    const { rows } = await c.query(`SELECT id FROM stock_storages
      WHERE salon_id=$1 AND id=$2 AND for_sale AND is_active FOR SHARE`, [salon, storageId]);
    if (!rows.length) fail(409, 'Склад для продажи недоступен');
  }
  const { rows: [terms] } = await c.query(`
    WITH input AS (SELECT COALESCE($1::timestamptz,statement_timestamp()) AS sold,
      statement_timestamp() AT TIME ZONE 'Europe/Moscow' AS local_now),
    dates AS (SELECT *,sold AT TIME ZONE 'Europe/Moscow' AS local_sale FROM input)
    SELECT sold, local_sale BETWEEN local_now - interval '1 month' AND local_now AS allowed,
      to_char(COALESCE($2::date, local_sale::date + ($3::int - 1),
        (local_sale::date + make_interval(months => $4::int))::date - 1), 'YYYY-MM-DD') AS expiry,
      $2::date < local_now::date AS expired FROM dates`,
  [soldAt, snapshot.expiresOn, snapshot.validDays, snapshot.validMonths]);
  if (!terms.allowed) fail(400, 'Продажа допустима за последний месяц и не может быть в будущем');
  if (terms.expired) fail(409, 'Срок действия типа истёк');
  return terms;
}

async function sell(c, salon, user, body, checkoutHash) {
  const typeId = id(body.typeId);
  const code = normalCode(body.code);
  const { method } = body;
  if (!['cash', 'card'].includes(method)) fail(400, 'Некорректный способ оплаты');
  const request = requestId(body.requestId);
  const fields = saleFields(body);
  const payload = { typeId, code, method, actorId: user, ...fields };
  if (checkoutHash) payload.checkoutHash = checkoutHash;
  await lockNumbers(c, salon);
  const existing = await replay(c, salon, request, 'sale', payload);
  if (existing) {
    // A retry of a historical sale must never disclose its internal code.
    if (existing.ownerClientId != null) return { item: existing };
    const fullCode = await readCode(c, salon, existing.id);
    if (body.allowReveal === true) await auditCodeAccess(c, salon, user, existing.id, 'sale');
    return { item: { ...existing, code: body.allowReveal === true ? fullCode : maskedCode(fullCode) } };
  }

  if (fields.ownerClientId != null) fail(400, 'Сертификаты выпускаются только по коду. Обновите форму продажи.');
  const { rows: [row] } = await c.query(`
    SELECT ${TYPE_COLUMNS} FROM gift_certificate_types WHERE salon_id = $1 AND id = $2 FOR SHARE
  `, [salon, typeId]);
  if (!row) fail(404, 'Тип сертификата не найден');
  if (row.archived) fail(409, 'Тип сертификата в архиве');
  const { id: _id, archived: _archived, ...snapshot } = typeView(row);
  const terms = await checkSale(c, salon, fields, snapshot);
  const showCode = body.allowReveal === true;

  for (let attempt = 0; attempt < 5; attempt++) {
    if (row.preprinted && !code) fail(400, 'Укажите номер из тиража');
    const candidate = code || generateCode();
    const hash = numberHash(salon, candidate);
    const { rows: [reserved] } = await c.query(
      'SELECT type_id,certificate_id FROM gift_certificate_numbers WHERE salon_id=$1 AND code_hash=$2', [salon, hash]);
    if (row.preprinted ? reserved?.type_id !== typeId || reserved.certificate_id : reserved) {
      if (!code) continue;
      fail(409, 'Номер недоступен для этого типа');
    }
    const { rows: [certificate] } = await c.query(`
      INSERT INTO gift_certificates
        (salon_id, type_id, type_snapshot, code, balance, method, sold_at, buyer_client_id, staff_yc_id, storage_id, expires_on)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (salon_id, code) DO NOTHING
      RETURNING ${ITEM_COLUMNS}
    `, [salon, typeId, snapshot, candidate, snapshot.nominal, method, terms.sold,
      fields.buyerClientId, fields.staffId, fields.storageId, terms.expiry]);
    if (certificate) {
      if (certificate.status === 'expired') fail(409, 'Срок действия уже истёк');
      if (reserved) await c.query(`UPDATE gift_certificate_numbers SET certificate_id=$4
        WHERE salon_id=$1 AND type_id=$2 AND code_hash=$3 AND certificate_id IS NULL`, [salon, typeId, hash, certificate.id]);
      const item = itemView(certificate, showCode);
      await require('./certificate-finance').recordSale(c, salon, user, { id: item.id, price: item.price, method });
      await recordEvent(c, salon, user, request, 'sale', payload, itemView(certificate), item.price, 0);
      if (showCode) await auditCodeAccess(c, salon, user, item.id, 'sale');
      return { item };
    }
    if (code) fail(409, 'Такой код уже используется');
  }
  fail(409, 'Не удалось подобрать свободный код');
}

async function redeem(c, salon, user, body) {
  const certificateId = id(body.id);
  const amount = integer(body.amount, 'Сумма списания', MAX_AMOUNT);
  const request = requestId(body.requestId);
  let requiredCode;
  if (body.allowWithoutCode !== true) {
    if (typeof body.code !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(body.code.trim())) {
      fail(403, 'Укажите полный код сертификата');
    }
    requiredCode = normalCode(body.code);
  }
  const payload = { id: certificateId, amount, actorId: user, confirmForfeit: body.confirmForfeit === true };
  if (body.visit === true) payload.visit = true;
  const existing = await replay(c, salon, request, 'redeem', payload);
  const row = await lockCertificate(c, salon, certificateId);
  if (row.type_snapshot.serviceIds?.length && body.visit !== true) fail(403, 'Сертификат действует только в визите с подходящими услугами');
  if (row.owner_client_id != null) fail(403, 'Списание для этого сертификата недоступно');
  if (requiredCode && row.code !== requiredCode) fail(403, 'Неверный код сертификата');
  if (existing) return { item: existing };
  if (row.status !== 'active') fail(409, 'Сертификат больше не действует');
  if (amount > row.balance) fail(409, 'Сумма списания превышает остаток');
  const remaining = row.balance - amount;
  const forfeited = row.type_snapshot.singleUse ? remaining : 0;
  if (forfeited && !payload.confirmForfeit) fail(409, 'Подтвердите сгорание остатка сертификата');
  const { rows: [updated] } = await c.query(`
    UPDATE gift_certificates SET balance = $3
     WHERE salon_id = $1 AND id = $2 AND (expires_on IS NULL OR expires_on >= ${MOSCOW_DATE})
    RETURNING ${ITEM_COLUMNS}
  `, [salon, certificateId, remaining - forfeited]);
  if (!updated) fail(409, 'Сертификат больше не действует');
  const item = itemView(updated);
  await recordEvent(c, salon, user, request, 'redeem', payload, item, amount, forfeited);
  return { item };
}

async function lockCertificate(c, salon, certificateId) {
  const { rows: [row] } = await c.query(`
    SELECT ${ITEM_COLUMNS} FROM gift_certificates WHERE salon_id = $1 AND id = $2 FOR UPDATE
  `, [salon, certificateId]);
  if (!row) fail(404, 'Сертификат не найден');
  return row;
}

async function undo(c, salon, user, body) {
  const certificateId = id(body.id);
  const sourceEventId = eventId(body.eventId);
  const reason = operationReason(body.reason);
  const request = requestId(body.requestId);
  const payload = { id: certificateId, eventId: sourceEventId, reason, actorId: user };
  if (body.visit === true) payload.visit = true;
  const existing = await replay(c, salon, request, 'undo', payload);
  if (existing) return { item: existing };

  const row = await lockCertificate(c, salon, certificateId);
  if (row.status === 'refunded') fail(409, 'Сертификат уже возвращён');
  const { rows: [source] } = await c.query(`
    SELECT e.amount, e.forfeited, COALESCE(e.request_payload->>'visit'='true',false) AS visit, EXISTS (
      SELECT 1 FROM gift_certificate_events undo
       WHERE undo.salon_id = e.salon_id AND undo.certificate_id = e.certificate_id
         AND undo.source_event_id = e.id
    ) AS undone
      FROM gift_certificate_events e
     WHERE e.salon_id = $1 AND e.certificate_id = $2 AND e.id = $3 AND e.kind = 'redeem'
  `, [salon, certificateId, sourceEventId]);
  if (!source) fail(404, 'Списание не найдено');
  if (source.visit !== (body.visit === true)) fail(409, 'Погашение визита можно отменить только из журнала');
  if (source.undone) fail(409, 'Списание уже отменено');
  const balance = row.balance + source.amount + source.forfeited;
  if (balance > row.type_snapshot.nominal) fail(409, 'Восстановленный баланс превышает допустимую сумму');
  const { rows: [updated] } = await c.query(`
    UPDATE gift_certificates SET balance = $3 WHERE salon_id = $1 AND id = $2
    RETURNING ${ITEM_COLUMNS}
  `, [salon, certificateId, balance]);
  const item = itemView(updated);
  await recordEvent(c, salon, user, request, 'undo', payload, item, source.amount, source.forfeited, sourceEventId);
  return { item };
}

function canRefund(row, adjusted) {
  return row.status !== 'refunded' && row.balance === row.type_snapshot.nominal && !adjusted;
}

async function refund(c, salon, user, body) {
  const certificateId = id(body.id);
  const reason = operationReason(body.reason);
  const request = requestId(body.requestId);
  const payload = { id: certificateId, reason, actorId: user };
  const existing = await replay(c, salon, request, 'refund', payload);
  if (existing) return { item: existing };

  const row = await lockCertificate(c, salon, certificateId);
  const { rows: [history] } = await c.query(`
    SELECT EXISTS (
      SELECT 1 FROM gift_certificate_events WHERE salon_id = $1 AND certificate_id = $2 AND kind = 'adjust'
    ) AS adjusted
  `, [salon, certificateId]);
  if (!canRefund(row, history.adjusted)) fail(409, 'Возврат доступен только для неиспользованного сертификата без корректировок баланса');
  const { rows: [updated] } = await c.query(`
    UPDATE gift_certificates SET refunded = true, balance = 0 WHERE salon_id = $1 AND id = $2
    RETURNING ${ITEM_COLUMNS}
  `, [salon, certificateId]);
  const item = itemView(updated);
  await require('./certificate-finance').recordRefund(c, salon, user, {
    id: certificateId, price: item.price, method: item.method, requestId: request, reason,
  });
  await recordEvent(c, salon, user, request, 'refund', payload, item, item.price, 0);
  return { item };
}


async function correct(c, salon, user, body, kind) {
  const certificateId = id(body.id);
  const request = requestId(body.requestId);
  const balanceChange = kind === 'adjust';
  const beforeValue = balanceChange ? body.expectedBalance : body.expectedExpiresOn;
  const afterValue = balanceChange ? body.balance : body.expiresOn;
  const valid = value => balanceChange
    ? Number.isInteger(value) && value >= 0 && value <= MAX_AMOUNT
    : value === null || (isCalendarDate(value) && !value.startsWith('0000'));
  if (!valid(beforeValue) || !valid(afterValue) || beforeValue === afterValue)
    fail(400, 'Укажите новое корректное значение');
  const payload = { id: certificateId, beforeValue, afterValue, reason: operationReason(body.reason), actorId: user };
  const existing = await replay(c, salon, request, kind, payload);
  if (existing) return { item: existing };

  const row = await lockCertificate(c, salon, certificateId);
  if (row.type_snapshot.allowEdits !== true) fail(403, 'Тип сертификата запрещает ручные изменения');
  if (row.status === 'refunded') fail(409, 'Сертификат уже возвращён');
  if ((balanceChange ? row.balance : row.expires_on) !== beforeValue)
    fail(409, 'Данные изменились. Откройте карточку заново');
  if (balanceChange && afterValue > row.type_snapshot.nominal) fail(400, 'Баланс превышает номинал');
  const column = balanceChange ? 'balance' : 'expires_on';
  const { rows: [updated] } = await c.query(`
    UPDATE gift_certificates SET ${column} = $3 WHERE salon_id = $1 AND id = $2
    RETURNING ${ITEM_COLUMNS}
  `, [salon, certificateId, afterValue]);
  const item = itemView(updated);
  await recordEvent(c, salon, user, request, kind, payload, item, balanceChange ? Math.abs(afterValue - beforeValue) : 0, 0);
  return { item };
}

const adjust = (c, salon, user, body) => correct(c, salon, user, body, 'adjust');
const expiry = (c, salon, user, body) => correct(c, salon, user, body, 'expiry');
module.exports = { services, batchPreview, batch, saleOptions, clients, forClient, types, createType, archive, suggest, list, detail, reveal, sell, redeem, undo, refund, adjust, expiry };
