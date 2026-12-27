'use strict';
// IO-слой экономики процедур. SQL экспортируется ради живого EXPLAIN
// (scripts/economics-explain.js) — ГОТЧА проекта: EXPLAIN с литералами не
// ловит вывод типов параметров. Загрузчики отчёта — ниже (задача 11).
const { db } = require('../../db');
const config = require('../../config');
const { safely } = require('../../utils/safely');
const { receiptUnitPrice } = require('./price');
const { createLogger } = require('../../logger');
const logger = createLogger('EconomicsStore');

const TXN_COLS = [
  'document_id', 'type_id', 'type_title', 'good_id', 'good_title', 'storage_id', 'unit_title',
  'operation_unit_type', 'amount', 'cost_per_unit', 'cost', 'discount', 'record_id', 'service_id',
  'service_title', 'master_id', 'supplier_title', 'create_date', 'last_change_date', 'raw',
];

/**
 * Апсерт строки goods_transactions. status 'delete' ставит deleted_at (строка
 * остаётся — форензика), create/update снимают его, только если событие НОВЕЕ
 * удаления (сверка вернула живую строку после удаления).
 * Защита от порядка: вебхук и ночная сверка приходят в произвольном порядке, и
 * старый снимок не должен перетирать новый. Колонки перезаписываются, только если
 * входящий last_change_date >= сохранённого (NULL с любой стороны — как раньше,
 * перезапись). delete сохраняет метку даже для ещё неизвестной строки; на конфликте
 * меняет только даты удаления/изменения, сохраняя бизнес-поля;
 * явно устаревшая дата изменения отклоняется. Признака удаления в строке API
 * /storages/transactions нет (проверено по raw на деве 19.10.2026: ключи
 * amount…unit, ни deleted, ни status), поэтому сверка удалений не видит —
 * только вебхук goods_operations_* status=delete.
 * @param {number} salonId
 * @param {object} row — результат goods-events.parseGoodsOperation/parseTransaction
 * @param {{status:'create'|'update'|'delete', source:'webhook'|'reconcile'|'backfill', deletedAt?:string}} opts
 */
async function upsertGoodsTransaction(salonId, row, opts) {
  const { status, source } = opts;
  if (status === 'delete') {
    const result = await db.query(`INSERT INTO goods_transactions
      (salon_id, yclients_txn_id, amount, deleted_at, last_change_date, source, raw)
      VALUES ($1, $2, 0, COALESCE($4::timestamptz, $3::timestamptz, NOW()), $3::timestamptz, $5, '{"_tombstone":true}'::jsonb)
      ON CONFLICT (salon_id, yclients_txn_id) DO UPDATE SET
        deleted_at = COALESCE(goods_transactions.deleted_at, EXCLUDED.deleted_at),
        last_change_date = COALESCE(EXCLUDED.last_change_date, goods_transactions.last_change_date), updated_at = NOW()
      WHERE EXCLUDED.last_change_date IS NULL OR goods_transactions.last_change_date IS NULL
        OR EXCLUDED.last_change_date >= goods_transactions.last_change_date
      RETURNING yclients_txn_id, ${TXN_COLS.join(', ')}, deleted_at`,
    [salonId, row.yclients_txn_id, row.last_change_date || null, opts.deletedAt || null, source]);
    const stored = result.rows[0] || null;
    // An older delete has no side effects. An unknown ID persists as a deleted marker
    // so a delayed create cannot resurrect it without a newer change timestamp.
    if (stored && config.STOCK_LEDGER !== 'false') await safely('stock ingest', () =>
      require('../stock/ledger').ingestMirrored(salonId, stored, { status: 'delete', source, deletedAt: stored.deleted_at }),
    'движение склада не записано');
    return { deleted: !!stored, row: stored };
  }
  const deletedAt = null;
  const vals = TXN_COLS.map(c => (c === 'raw' ? JSON.stringify(row.raw || {}) : (row[c] === undefined ? null : row[c])));
  const params = [salonId, row.yclients_txn_id, ...vals, source, deletedAt];
  const colList = TXN_COLS.join(', ');
  const placeholders = TXN_COLS.map((c, i) => `$${i + 3}${c === 'raw' ? '::jsonb' : ''}`).join(', ');
  const nSrc = TXN_COLS.length + 3;
  const nDel = TXN_COLS.length + 4;
  const T = 'goods_transactions';
  const fresh = `(EXCLUDED.last_change_date IS NULL OR ${T}.last_change_date IS NULL OR EXCLUDED.last_change_date >= ${T}.last_change_date)`;
  const sets = [...TXN_COLS, 'source'].map(c => `${c} = CASE ${c === 'last_change_date' ? `WHEN ${T}.deleted_at IS NOT NULL AND EXCLUDED.last_change_date IS NULL THEN ${T}.last_change_date ` : ''}WHEN ${fresh} THEN EXCLUDED.${c} ELSE ${T}.${c} END`).join(',\n      ');
  const delSet = `CASE WHEN ${T}.deleted_at IS NULL THEN NULL
        WHEN EXCLUDED.last_change_date > GREATEST(${T}.deleted_at, ${T}.last_change_date) THEN NULL
        ELSE ${T}.deleted_at END`;
  const sql = `
    INSERT INTO goods_transactions (salon_id, yclients_txn_id, ${colList}, source, deleted_at)
    VALUES ($1, $2, ${placeholders}, $${nSrc}, $${nDel}::timestamptz)
    ON CONFLICT (salon_id, yclients_txn_id) DO UPDATE SET
      ${sets},
      updated_at = NOW(),
      deleted_at = ${delSet}
  `;
  await db.query(sql, params);
  // Леджер склада получает ИТОГОВУЮ строку после апсерта: защита от порядка (last_change_date) и
  // удалений живёт здесь, и зеркало склада обязано ей следовать, а не входящему событию (ревью задачи 4).
  if (config.STOCK_LEDGER !== 'false') await safely('stock ingest', async () => {
    const stored = await db.oneOrNone(`SELECT yclients_txn_id, ${TXN_COLS.join(', ')}, deleted_at FROM goods_transactions WHERE salon_id=$1 AND yclients_txn_id=$2`, [salonId, row.yclients_txn_id]);
    if (!stored) return null;
    return require('../stock/ledger').ingestMirrored(salonId, stored, { status: stored.deleted_at ? 'delete' : 'update', source, deletedAt: stored.deleted_at });
  }, 'движение склада не записано');
  return { deleted: false };
}

/** Цена последнего поступления товара → yclients_goods_catalog.last_receipt_price/at. */
async function refreshLastReceipt(salonId, goodId) {
  const cat = await db.oneOrNone(
    'SELECT unit_equals FROM yclients_goods_catalog WHERE salon_id=$1 AND yclients_good_id=$2', [salonId, goodId]);
  const last = await db.oneOrNone(
    `SELECT create_date, amount, cost, operation_unit_type FROM goods_transactions
     WHERE salon_id=$1 AND good_id=$2 AND type_id=3 AND deleted_at IS NULL AND amount > 0
     ORDER BY create_date DESC NULLS LAST, yclients_txn_id DESC LIMIT 1`, [salonId, goodId]);
  const price = last ? receiptUnitPrice(last, cat && cat.unit_equals) : null;
  const at = last ? last.create_date : null;
  await db.query(
    `UPDATE yclients_goods_catalog SET last_receipt_price=$3, last_receipt_at=$4, updated_at=NOW()
     WHERE salon_id=$1 AND yclients_good_id=$2`, [salonId, goodId, price, at]);
  return { price, at };
}

/** Для всех товаров салона с приходами (ночной проход после сверки). */
async function refreshAllLastReceipts(salonId) {
  const goods = await db.any(
    `SELECT DISTINCT good_id FROM goods_transactions WHERE salon_id=$1 AND type_id=3 AND deleted_at IS NULL AND good_id IS NOT NULL`, [salonId]);
  let n = 0;
  for (const g of goods) {
    try { await refreshLastReceipt(salonId, Number(g.good_id)); n++; }
    catch (e) { logger.warn(`refreshLastReceipt good=${g.good_id}: ${e.message}`); }
  }
  return n;
}

/**
 * Апсерт экономических колонок товара. Таблица общая с «Домашним уходом»
 * (services/yclients-goods-catalog.js ведёт category_id/category_title/title/
 * article/last_seen_at/is_archived, routes/home-care.js показывает всё NOT
 * is_archived), а /goods без category_id отдаёт и расходники. Поэтому:
 * НОВАЯ строка, вставленная экономикой, — is_archived=TRUE (в выпадашку
 * специалистов не попадает; синк home-care, встретив товар в своей категории,
 * сам поставит is_archived=FALSE и категорию). На конфликте — только свои
 * колонки; title обновляется лишь у строки без категории (её ведёт экономика),
 * last_seen_at не трогается — по нему home-care архивирует пропавшие из категории.
 */
async function upsertCatalogGood(salonId, g) {
  await db.query(`
    INSERT INTO yclients_goods_catalog (salon_id, yclients_good_id, title, unit, service_unit, unit_equals,
      actual_cost, unit_actual_cost, stock, sale_price, barcode, unit_id, service_unit_id, critical_amount, desired_amount,
      comment, loyalty_abonement_type_id, loyalty_certificate_type_id, yc_last_change_date, is_archived, last_seen_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, TRUE, NOW(), NOW())
    ON CONFLICT (salon_id, yclients_good_id) DO UPDATE SET
      title = CASE WHEN yclients_goods_catalog.category_id IS NULL AND EXCLUDED.title <> '' THEN EXCLUDED.title ELSE yclients_goods_catalog.title END,
      unit = EXCLUDED.unit, service_unit = EXCLUDED.service_unit, unit_equals = EXCLUDED.unit_equals,
      actual_cost = EXCLUDED.actual_cost, unit_actual_cost = EXCLUDED.unit_actual_cost, stock = EXCLUDED.stock,
      sale_price = EXCLUDED.sale_price, barcode = EXCLUDED.barcode, unit_id = EXCLUDED.unit_id,
      service_unit_id = EXCLUDED.service_unit_id, critical_amount = EXCLUDED.critical_amount,
      desired_amount = EXCLUDED.desired_amount, comment = EXCLUDED.comment,
      loyalty_abonement_type_id = EXCLUDED.loyalty_abonement_type_id,
      loyalty_certificate_type_id = EXCLUDED.loyalty_certificate_type_id,
      yc_last_change_date = EXCLUDED.yc_last_change_date,
      updated_at = NOW()
  `, [salonId, g.good_id, g.title || '', g.unit, g.service_unit, g.unit_equals, g.actual_cost, g.unit_actual_cost, JSON.stringify(g.stock || []),
    g.sale_price ?? null, g.barcode ?? null, g.unit_id ?? null, g.service_unit_id ?? null, g.critical_amount ?? null, g.desired_amount ?? null,
    g.comment ?? null, g.loyalty_abonement_type_id ?? null, g.loyalty_certificate_type_id ?? null, g.yc_last_change_date ?? null]);
}

// ── Техкарты и привязки ─────────────────────────────────────────────────────

/** Импорт карты YClients: UPSERT по (salon_id, yc_card_id). Возвращает id (или null). */
async function upsertTechCard(salonId, card) {
  const r = await db.oneOrNone(`
    INSERT INTO tech_cards (salon_id, yc_card_id, title, items, source, synced_at, updated_at)
    VALUES ($1, $2, $3, $4::jsonb, 'yclients', NOW(), NOW())
    ON CONFLICT (salon_id, yc_card_id) WHERE yc_card_id IS NOT NULL DO UPDATE SET
      title = EXCLUDED.title, items = EXCLUDED.items, synced_at = NOW(), updated_at = NOW()
    RETURNING id`, [salonId, card.yc_card_id, card.title, JSON.stringify(card.items || [])]);
  return r ? r.id : null;
}

const LINK_SOURCES = new Set(['manual', 'lookup', 'learned']);
// Ранг источника в SQL — зеркало tech-cards.SOURCE_RANK (manual > lookup > learned).
const rankSql = (col) => `(CASE ${col} WHEN 'manual' THEN 0 WHEN 'lookup' THEN 1 ELSE 2 END)`;

/**
 * Привязка услуга(+сотрудник) → техкарта. Перезапись — только источником НЕ
 * МЛАДШЕ существующего: manual перетирает всё, lookup — lookup/learned,
 * learned — только learned. Иначе ночное обучение по факту затирало бы
 * найденную в YClients или выбранную владельцем карту.
 */
async function upsertServiceTechCard(salonId, { serviceYcId, staffYcId = null, techCardId, source }) {
  if (!LINK_SOURCES.has(source)) throw new Error(`upsertServiceTechCard: неизвестный source ${source}`);
  await db.query(`
    INSERT INTO service_tech_cards (salon_id, service_yc_id, staff_yc_id, tech_card_id, source, updated_at)
    VALUES ($1, $2, $3, $4, $5, NOW())
    ON CONFLICT (salon_id, service_yc_id, COALESCE(staff_yc_id, 0)) DO UPDATE SET
      tech_card_id = EXCLUDED.tech_card_id, source = EXCLUDED.source, updated_at = NOW()
    WHERE ${rankSql('service_tech_cards.source')} >= ${rankSql('EXCLUDED.source')}`,
  [salonId, serviceYcId, staffYcId, techCardId, source]);
}

/** Map String(yc_card_id) → tech_cards.id. */
async function listTechCardIdsByYc(salonId) {
  const rows = await db.any('SELECT id, yc_card_id FROM tech_cards WHERE salon_id=$1 AND yc_card_id IS NOT NULL', [salonId]);
  return new Map(rows.map(r => [String(r.yc_card_id), r.id]));
}

// Состоявшиеся записи дня со списаниями, у которых хоть одна пара (услуга, сотрудник)
// ещё не привязана ни к одной техкарте, — кандидаты на record_consumables.
const RECORDS_TO_LEARN_SQL = `
    SELECT r.yclients_record_id AS record_id, (r.staff->>'id')::bigint AS staff_yc_id
    FROM records r
    WHERE r.salon_id = $1 AND r.visit_date = $2::date AND r.raw_payload->>'attendance' = '1'
      AND COALESCE(r.status,'') <> 'deleted'
      AND EXISTS (SELECT 1 FROM goods_transactions t WHERE t.salon_id = r.salon_id AND t.record_id = r.yclients_record_id AND t.type_id = 2 AND t.deleted_at IS NULL)
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.services) = 'array' THEN r.services ELSE '[]'::jsonb END) s
        WHERE NOT EXISTS (SELECT 1 FROM service_tech_cards l WHERE l.salon_id = r.salon_id
          AND l.service_yc_id = (s->>'id')::bigint AND (l.staff_yc_id IS NULL OR l.staff_yc_id = (r.staff->>'id')::bigint)))
    ORDER BY r.yclients_record_id LIMIT $3`;

async function listRecordsToLearn(salonId, day, limit) {
  return db.any(RECORDS_TO_LEARN_SQL, [salonId, day, limit]);
}

// Дни периода с состоявшимися визитами, у которых НИ У ОДНОЙ записи нет живого
// списания (type_id 2) — пробел загрузки, а не «не списали» (дев, октябрь 2026:
// вебхуки до выката ветки обрабатывал старый код, сверка changed_after=−2 дня дыру
// 01–16.10 не закрывала никогда). Тот же признак, что has_consumables в calc:
// связь списания с записью по record_id (idx_goods_txn_record), а не по дате операции.
// Выдача — 'YYYY-MM-DD', свежие сверху.
const GAP_DAYS_SQL = `
    SELECT to_char(r.visit_date, 'YYYY-MM-DD') AS day, count(*)::int AS visits
    FROM records r
    WHERE r.salon_id = $1 AND r.visit_date BETWEEN $2::date AND $3::date
      AND r.raw_payload->>'attendance' = '1' AND COALESCE(r.status,'') <> 'deleted'
      AND COALESCE(r.raw_payload->>'deleted', 'false') <> 'true'
    GROUP BY r.visit_date
    HAVING bool_and(NOT EXISTS (SELECT 1 FROM goods_transactions t WHERE t.salon_id = r.salon_id
      AND t.record_id = r.yclients_record_id AND t.type_id = 2 AND t.deleted_at IS NULL))
    ORDER BY r.visit_date DESC`;

async function listWriteoffGapDays(salonId, from, to) {
  const rows = await db.any(GAP_DAYS_SQL, [salonId, from, to]);
  return rows.map(r => ({ day: r.day, visits: Number(r.visits) || 0 }));
}

// ── Загрузчики отчёта (задача 11) ────────────────────────────────────────────
// Форма выхода — ровно вход calc.buildRows/report.js: числа уже приведены
// (pg отдаёт bigint/numeric строками), даты — 'YYYY-MM-DD' по Москве.

const DEFAULT_SETTINGS = Object.freeze({
  payroll_multiplier: 1.3, pay_base_includes_bonuses: false, allocation_driver: 'minutes', usn_rate: 15, acquiring: Object.freeze({}),
});

// Состоявшиеся визиты периода: attendance=1, не удалены (у YClients удалённая
// запись может держать attendance=1 — отсюда обе проверки). Мастер — из staff,
// запасной путь raw_payload.staff_id. Списания бонусов по записи — LATERAL по
// частичному индексу idx_lct_salon_record. ГОТЧА: loyalty_card_transactions.record_id
// — это ВНУТРЕННИЙ records.id (его ставит loyalty.linkCardTransactionsToRecords),
// у части старых строк — yclients_record_id (так же сверяет дашборд, routes/api.js);
// сравнение только с yclients_record_id не находило на деве ни одного списания.
// «Отмена кэшбэка за визит #N» (loyalty.revertCashback) тоже type='redemption' с
// record_id — это наш откат начисления, а не оплата визита бонусами; исключается
// тем же признаком, что у дашборда (routes/api.js: title ILIKE '%отмена%').
const RECORDS_SQL = `
  SELECT r.yclients_record_id AS record_id,
         to_char(r.visit_date, 'YYYY-MM-DD') AS visit_date,
         COALESCE(NULLIF(r.staff->>'id',''), NULLIF(r.raw_payload->>'staff_id',''))::bigint AS staff_yc_id,
         COALESCE(r.staff->>'name', r.specialist_name, '') AS staff_name,
         COALESCE(NULLIF(r.raw_payload->>'seance_length','')::int, 0) AS seance_length,
         COALESCE(r.services, '[]'::jsonb) AS services,
         COALESCE(b.bonus_redeemed, 0) AS bonus_redeemed
  FROM records r
  LEFT JOIN LATERAL (
    SELECT SUM(ABS(t.amount)) AS bonus_redeemed FROM loyalty_card_transactions t
    WHERE t.salon_id = r.salon_id AND t.record_id IN (r.id, r.yclients_record_id) AND t.type = 'redemption'
      AND COALESCE(t.title, '') NOT ILIKE '%отмена%'
  ) b ON TRUE
  WHERE r.salon_id = $1 AND r.visit_date BETWEEN $2::date AND $3::date
    AND r.raw_payload->>'attendance' = '1'
    AND COALESCE(r.status, '') <> 'deleted'
    AND COALESCE(r.raw_payload->>'deleted', 'false') <> 'true'
  ORDER BY r.visit_date, r.yclients_record_id`;

const CONSUMABLES_SQL = `
  SELECT t.record_id, t.service_id, t.good_id, t.good_title, t.amount, t.cost, t.cost_per_unit, t.unit_title
  FROM goods_transactions t WHERE t.salon_id = $1 AND t.type_id = 2 AND t.deleted_at IS NULL
    AND t.record_id = ANY($2::bigint[])
  ORDER BY t.record_id, t.yclients_txn_id`;

// service_id — услуга, за которую платили (sold_item_id YClients): у вебхука лежит в
// raw_payload.data, у старой выгрузки из API (source='api_backfill') — на верхнем уровне.
const PAYMENTS_SQL = `
  SELECT yclients_record_id AS record_id, amount, account_title,
    substring(COALESCE(raw_payload->'data'->>'sold_item_id', raw_payload->>'sold_item_id') FROM '^[0-9]{1,18}$')::bigint AS service_id
  FROM revenue_operations WHERE salon_id = $1 AND category = 'services' AND yclients_record_id = ANY($2::bigint[])`;

// Приходы до конца дня $3 по Москве: create_date — timestamptz, граница считается
// явно, а не через TimeZone сессии пула.
const RECEIPTS_SQL = `
  SELECT good_id, create_date, amount, cost, operation_unit_type
  FROM goods_transactions WHERE salon_id = $1 AND type_id = 3 AND deleted_at IS NULL AND amount > 0
    AND good_id = ANY($2::bigint[])
    AND create_date < (($3::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow')
  ORDER BY good_id, create_date DESC`;

const CATALOG_SQL = `
  SELECT requested.good_id, c.title, c.unit, c.service_unit, c.unit_equals, c.actual_cost, c.unit_actual_cost, c.last_receipt_price, c.last_receipt_at
  FROM unnest($2::bigint[]) AS requested(good_id) JOIN yclients_goods_catalog c ON c.salon_id = $1
    AND ((requested.good_id > 0 AND c.yclients_good_id = requested.good_id)
      OR (requested.good_id < 0 AND c.id = -requested.good_id))`;

const OVERRIDES_SQL = `SELECT good_id, unit_price, note FROM goods_price_overrides WHERE salon_id = $1`;
const CARDS_SQL = `SELECT id, yc_card_id, title, items, source, synced_at, updated_at FROM tech_cards WHERE salon_id = $1`;
const LINKS_SQL = `SELECT service_yc_id, staff_yc_id, tech_card_id, source, updated_at FROM service_tech_cards WHERE salon_id = $1`;
const PAY_SCHEMES_SQL = `SELECT id, title, note, lines FROM pay_schemes WHERE salon_id = $1 ORDER BY title, id`;
const PAY_ASSIGNMENTS_SQL = `
  SELECT id, staff_yc_id, scheme_id, to_char(valid_from, 'YYYY-MM-DD') AS valid_from, to_char(valid_to, 'YYYY-MM-DD') AS valid_to, note
  FROM pay_scheme_assignments WHERE salon_id = $1 ORDER BY staff_yc_id, valid_from NULLS FIRST, id`;
function normScheme(r) { return { id: Number(r.id), title: r.title || '', note: r.note, lines: Array.isArray(r.lines) ? r.lines : [] }; }
function normAssignment(r) { return { id: Number(r.id), staff_yc_id: toInt(r.staff_yc_id), scheme_id: Number(r.scheme_id), valid_from: r.valid_from || null, valid_to: r.valid_to || null, note: r.note === undefined ? null : r.note }; }
const SETTINGS_SQL = `SELECT payroll_multiplier, pay_base_includes_bonuses, allocation_driver, usn_rate, acquiring FROM economics_settings WHERE salon_id = $1`;
const FIXED_SQL = `
  SELECT id, category, title, amount_month, to_char(month_from, 'YYYY-MM-DD') AS month_from, to_char(month_to, 'YYYY-MM-DD') AS month_to, note
  FROM fixed_costs WHERE salon_id = $1 ORDER BY month_from, id`;
const EQUIPMENT_SQL = `
  SELECT id, name, purchase_price, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date, useful_life_months, residual_pct,
         maintenance_monthly, service_ids, is_active, note
  FROM equipment WHERE salon_id = $1 ORDER BY id`;
const CAPACITY_SQL = `SELECT COALESCE(SUM(work_minutes), 0) AS minutes FROM staff_schedule WHERE salon_id = $1 AND date BETWEEN $2::date AND $3::date`;

const N = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const toInt = N;

function normSettings(s) {
  if (!s) return { ...DEFAULT_SETTINGS, acquiring: {} };
  const usn = N(s.usn_rate);
  return {
    payroll_multiplier: N(s.payroll_multiplier) || DEFAULT_SETTINGS.payroll_multiplier,
    pay_base_includes_bonuses: !!s.pay_base_includes_bonuses,
    allocation_driver: s.allocation_driver === 'visits' ? 'visits' : 'minutes',
    usn_rate: Number.isFinite(usn) ? usn : DEFAULT_SETTINGS.usn_rate,
    acquiring: s.acquiring && typeof s.acquiring === 'object' && !Array.isArray(s.acquiring) ? { ...s.acquiring } : {},
  };
}

function pushTo(map, k, v) { if (!map.has(k)) map.set(k, []); map.get(k).push(v); }

/** Всё, что нужно отчёту за период, одним проходом. Типы приведены к числам. */
async function loadPeriod(salonId, from, to) {
  const recs = await db.any(RECORDS_SQL, [salonId, from, to]);
  const ids = recs.map(r => toInt(r.record_id));
  const [cons, pays] = ids.length
    ? await Promise.all([db.any(CONSUMABLES_SQL, [salonId, ids]), db.any(PAYMENTS_SQL, [salonId, ids])])
    : [[], []];
  const consBy = new Map(); const paysBy = new Map();
  for (const c of cons) pushTo(consBy, toInt(c.record_id), { good_id: toInt(c.good_id), service_id: toInt(c.service_id), amount: N(c.amount), cost: N(c.cost), cost_per_unit: N(c.cost_per_unit) });
  for (const p of pays) pushTo(paysBy, toInt(p.record_id), { amount: N(p.amount), account_title: p.account_title || '', service_id: toInt(p.service_id) });
  const records = recs.map(r => {
    const id = toInt(r.record_id);
    return {
      record_id: id, visit_date: r.visit_date, staff_yc_id: toInt(r.staff_yc_id), staff_name: r.staff_name || '',
      seance_length: Number(r.seance_length) || 0, services: Array.isArray(r.services) ? r.services : [],
      bonus_redeemed: N(r.bonus_redeemed) || 0, consumables: consBy.get(id) || [], payments: paysBy.get(id) || [],
    };
  });

  const [cardRows, linkRows, schemeRows, assignmentRows, settingsRow, fixedRows, eqRows, capRow, overrideRows] = await Promise.all([
    db.any(CARDS_SQL, [salonId]), db.any(LINKS_SQL, [salonId]), db.any(PAY_SCHEMES_SQL, [salonId]), db.any(PAY_ASSIGNMENTS_SQL, [salonId]),
    db.oneOrNone(SETTINGS_SQL, [salonId]), db.any(FIXED_SQL, [salonId]), db.any(EQUIPMENT_SQL, [salonId]),
    db.oneOrNone(CAPACITY_SQL, [salonId, from, to]), db.any(OVERRIDES_SQL, [salonId]),
  ]);
  const cards = new Map(cardRows.map(c => [Number(c.id), { ...c, id: Number(c.id), yc_card_id: toInt(c.yc_card_id), items: (Array.isArray(c.items) ? c.items : []).map(it => it.good_row_id ? { ...it, good_id: -Number(it.good_row_id) } : it) }]));
  const links = linkRows.map(l => ({ ...l, service_yc_id: toInt(l.service_yc_id), staff_yc_id: toInt(l.staff_yc_id), tech_card_id: toInt(l.tech_card_id) }));

  const goodIds = new Set();
  for (const c of cons) if (c.good_id) goodIds.add(toInt(c.good_id));
  for (const card of cards.values()) for (const it of card.items) if (it && Number(it.good_id) !== 0 && Number.isSafeInteger(Number(it.good_id))) goodIds.add(Number(it.good_id));
  const goodList = [...goodIds];
  const [receiptRows, catalogRows] = goodList.length
    ? await Promise.all([db.any(RECEIPTS_SQL, [salonId, goodList, to]), db.any(CATALOG_SQL, [salonId, goodList])])
    : [[], []];
  const receiptsByGood = new Map();
  for (const r of receiptRows) pushTo(receiptsByGood, toInt(r.good_id), { create_date: r.create_date, amount: N(r.amount), cost: N(r.cost), operation_unit_type: toInt(r.operation_unit_type) });
  const catalogByGood = new Map(catalogRows.map(c => [toInt(c.good_id), { ...c, good_id: toInt(c.good_id), unit_equals: N(c.unit_equals), unit_actual_cost: N(c.unit_actual_cost), actual_cost: N(c.actual_cost), last_receipt_price: N(c.last_receipt_price) }]));
  // unit_equals каталога — в каждое списание: calc.writeoffQty пересчитывает amount,
  // записанный YClients в единицах продажи (см. price.writeoffQty).
  for (const r of records) for (const c of r.consumables) {
    const cat = catalogByGood.get(c.good_id);
    c.unit_equals = cat ? cat.unit_equals : null;
  }
  const overridesByGood = new Map(overrideRows.map(o => [toInt(o.good_id), { unit_price: N(o.unit_price), note: o.note }]));

  return {
    from, to, records, cards, links, receiptsByGood, catalogByGood, overridesByGood,
    pay: { schemes: schemeRows.map(normScheme), assignments: assignmentRows.map(normAssignment) },
    settings: normSettings(settingsRow),
    fixedCosts: fixedRows.map(f => ({ ...f, amount_month: N(f.amount_month) })),
    equipment: eqRows.map(e => ({ ...e, purchase_price: N(e.purchase_price), residual_pct: N(e.residual_pct), maintenance_monthly: N(e.maintenance_monthly), service_ids: Array.isArray(e.service_ids) ? e.service_ids.map(Number) : [] })),
    capacityMinutes: capRow ? Number(capRow.minutes) || 0 : 0,
  };
}

// ── Справочники (роуты /api/economics) ───────────────────────────────────────
// is_archived НЕ фильтруем: upsertCatalogGood вставляет новые товары архивными
// (чтобы «Домашний уход» их не подхватил), а в экономике они нужны все.
async function listGoods(salonId, { search = '', onlyConsumables = false } = {}) {
  const params = [salonId];
  let where = 'c.salon_id = $1';
  if (search) { params.push(`%${String(search).replace(/[\\%_]/g, '\\$&')}%`); where += ` AND c.title ILIKE $${params.length}`; }
  if (onlyConsumables) where += ` AND EXISTS (SELECT 1 FROM goods_transactions t WHERE t.salon_id = c.salon_id AND t.good_id = c.yclients_good_id AND t.type_id = 2 AND t.deleted_at IS NULL)`;
  return db.any(`
    SELECT c.id AS good_row_id, c.yclients_good_id AS good_id, c.title, c.category_title, c.unit, c.service_unit, c.unit_equals, c.actual_cost, c.unit_actual_cost,
           c.last_receipt_price, c.last_receipt_at, o.unit_price AS override_price, o.note AS override_note
    FROM yclients_goods_catalog c
    LEFT JOIN goods_price_overrides o ON o.salon_id = c.salon_id AND o.good_id = c.yclients_good_id
    WHERE ${where} ORDER BY c.title LIMIT 1000`, params);
}
async function listReceipts(salonId, goodId) {
  return db.any(`
    SELECT yclients_txn_id, create_date, amount, cost, cost_per_unit, discount, supplier_title, unit_title, operation_unit_type
    FROM goods_transactions WHERE salon_id = $1 AND good_id = $2 AND type_id = 3 AND deleted_at IS NULL
    ORDER BY create_date DESC LIMIT 100`, [salonId, goodId]);
}
async function setPriceOverride(salonId, goodId, unitPrice, note, userId) {
  if (unitPrice === null) { await db.query('DELETE FROM goods_price_overrides WHERE salon_id=$1 AND good_id=$2', [salonId, goodId]); return; }
  await db.query(`
    INSERT INTO goods_price_overrides (salon_id, good_id, unit_price, note, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, NOW())
    ON CONFLICT (salon_id, good_id) DO UPDATE SET unit_price = EXCLUDED.unit_price, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
  [salonId, goodId, unitPrice, note ? String(note).slice(0, 500) : null, userId || null]);
}
async function listTechCards(salonId) {
  return db.any(`
    SELECT c.id, c.yc_card_id, c.title, c.items, c.source, c.synced_at, c.updated_at,
           (SELECT count(*)::int FROM service_tech_cards l WHERE l.tech_card_id = c.id AND l.salon_id = c.salon_id) AS links
    FROM tech_cards c WHERE c.salon_id = $1 ORDER BY c.source, c.title`, [salonId]);
}
// Signed service keys use a distinct namespace for catalog services with no
// external service. Their technical cards are ordinary salon-owned cards.
async function listCardBindingServices(salonId) {
  return db.any(`WITH catalog AS (
    SELECT c.title, CASE WHEN c.yclients_company_id::text=s.yclients_company_id::text AND c.yclients_id>0
      THEN c.yclients_id ELSE -c.id END AS service_key
    FROM service_catalog c JOIN salons s ON s.id=c.salon_id WHERE c.salon_id=$1 AND c.active)
    SELECT c.title, c.service_key AS service_yc_id, l.tech_card_id, l.source AS link_source
    FROM catalog c LEFT JOIN service_tech_cards l ON l.salon_id=$1 AND l.service_yc_id=c.service_key
      AND l.staff_yc_id IS NULL ORDER BY c.title,c.service_key`, [salonId]);
}
async function localCardServiceExists(salonId, localId) {
  return !!(await db.oneOrNone(`SELECT c.id FROM service_catalog c JOIN salons s ON s.id=c.salon_id
    WHERE c.salon_id=$1 AND c.id=$2 AND (c.yclients_id IS NULL OR c.yclients_company_id::text
      IS DISTINCT FROM s.yclients_company_id::text)`, [salonId, localId]));
}
async function insertManualCard(salonId, card) {
  const r = await db.one(`INSERT INTO tech_cards (salon_id, yc_card_id, title, items, source, updated_at) VALUES ($1, NULL, $2, $3::jsonb, 'manual', NOW()) RETURNING id`,
    [salonId, card.title, JSON.stringify(card.items)]);
  return r ? r.id : null;
}
async function updateManualCard(salonId, id, card) {
  const r = await db.query(`UPDATE tech_cards SET title=$3, items=$4::jsonb, updated_at=NOW() WHERE salon_id=$1 AND id=$2 AND source='manual'`, [salonId, id, card.title, JSON.stringify(card.items)]);
  return r.rowCount > 0;
}
async function deleteManualCard(salonId, id) {
  const r = await db.query(`DELETE FROM tech_cards WHERE salon_id=$1 AND id=$2 AND source='manual'`, [salonId, id]);
  return r.rowCount > 0;
}
async function techCardExists(salonId, id) {
  return !!(await db.oneOrNone('SELECT 1 FROM tech_cards WHERE salon_id=$1 AND id=$2', [salonId, id]));
}
/**
 * Снять РУЧНУЮ привязку услуги (для сотрудника или без него). Выученные/найденные
 * привязки (learned/lookup) не трогаем: ночной проход вернул бы их, а пользователь
 * видел бы «снято». Возвращает число удалённых строк (0 — снимать было нечего).
 */
async function clearServiceTechCard(salonId, serviceYcId, staffYcId) {
  const r = await db.query(`DELETE FROM service_tech_cards WHERE salon_id=$1 AND service_yc_id=$2 AND COALESCE(staff_yc_id,0) = COALESCE($3::bigint,0)
    AND source = 'manual'`, [salonId, serviceYcId, staffYcId]);
  return r.rowCount;
}

// Справочники «Экономики»: сотрудники салона (включая уволенных — на них могут
// ссылаться правила оплаты) и услуги, встречавшиеся в записях за 12 месяцев
// (услуги нет в каталоге YClients — удалена/архивирована, а визиты по ней были).
const DICT_STAFF_SQL = `SELECT yclients_staff_id::bigint AS id, name, specialization, is_active
  FROM staff_members WHERE salon_id = $1 AND yclients_staff_id IS NOT NULL
  ORDER BY is_active DESC, name`;
const RECENT_SERVICES_SQL = `
  SELECT DISTINCT ON (s->>'id') (s->>'id')::bigint AS id, COALESCE(s->>'title', '') AS title,
         CASE WHEN (s->>'category_id') ~ '^[0-9]{1,18}$' THEN (s->>'category_id')::bigint END AS category_id
  FROM records r
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.services) = 'array' THEN r.services ELSE '[]'::jsonb END) s
  WHERE r.salon_id = $1 AND r.visit_date >= (CURRENT_DATE - INTERVAL '12 months')
    AND (s->>'id') ~ '^[0-9]{1,18}$'
  ORDER BY s->>'id', r.visit_date DESC`;
async function listDictionaryStaff(salonId) {
  const rows = await db.any(DICT_STAFF_SQL, [salonId]);
  return rows.map(r => ({ id: Number(r.id), name: r.name || '', specialization: r.specialization || null, is_active: r.is_active !== false }));
}
async function listRecentServices(salonId) {
  const rows = await db.any(RECENT_SERVICES_SQL, [salonId]);
  return rows.map(r => ({ id: Number(r.id), title: r.title || '', category_id: r.category_id != null ? Number(r.category_id) : null }));
}
async function listPaySchemes(salonId) { return (await db.any(PAY_SCHEMES_SQL, [salonId])).map(normScheme); }
async function listPayAssignments(salonId) { return (await db.any(PAY_ASSIGNMENTS_SQL, [salonId])).map(normAssignment); }
async function paySchemeExists(salonId, id) { return !!(await db.oneOrNone('SELECT id FROM pay_schemes WHERE salon_id=$1 AND id=$2', [salonId, id])); }
async function insertPayScheme(salonId, v) {
  const r = await db.one(`INSERT INTO pay_schemes (salon_id, title, note, lines) VALUES ($1,$2,$3,$4::jsonb) RETURNING id`, [salonId, v.title, v.note, JSON.stringify(v.lines)]);
  return r ? Number(r.id) : null;
}
async function updatePayScheme(salonId, id, v) {
  const r = await db.query(`UPDATE pay_schemes SET title=$3, note=$4, lines=$5::jsonb, updated_at=NOW() WHERE salon_id=$1 AND id=$2`, [salonId, id, v.title, v.note, JSON.stringify(v.lines)]);
  return r.rowCount > 0;
}
/** 'assigned' — есть назначения (не удаляем), 'missing' — нет такой схемы, 'deleted'. */
async function deletePayScheme(salonId, id) {
  const c = await db.oneOrNone('SELECT count(*)::int AS n FROM pay_scheme_assignments WHERE salon_id=$1 AND scheme_id=$2', [salonId, id]);
  if (c && Number(c.n) > 0) return 'assigned';
  const r = await db.query('DELETE FROM pay_schemes WHERE salon_id=$1 AND id=$2', [salonId, id]);
  return r.rowCount > 0 ? 'deleted' : 'missing';
}
async function insertPayAssignment(salonId, v) {
  const r = await db.one(`INSERT INTO pay_scheme_assignments (salon_id, staff_yc_id, scheme_id, valid_from, valid_to, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [salonId, v.staff_yc_id, v.scheme_id, v.valid_from, v.valid_to, v.note]);
  return r ? Number(r.id) : null;
}
async function updatePayAssignment(salonId, id, v) {
  const r = await db.query(`UPDATE pay_scheme_assignments SET staff_yc_id=$3, scheme_id=$4, valid_from=$5, valid_to=$6, note=$7, updated_at=NOW() WHERE salon_id=$1 AND id=$2`,
    [salonId, id, v.staff_yc_id, v.scheme_id, v.valid_from, v.valid_to, v.note]);
  return r.rowCount > 0;
}
async function deletePayAssignment(salonId, id) { const r = await db.query('DELETE FROM pay_scheme_assignments WHERE salon_id=$1 AND id=$2', [salonId, id]); return r.rowCount > 0; }
async function getSettings(salonId) { return normSettings(await db.oneOrNone(SETTINGS_SQL, [salonId])); }
async function saveSettings(salonId, v) {
  await db.query(`INSERT INTO economics_settings (salon_id, payroll_multiplier, pay_base_includes_bonuses, allocation_driver, usn_rate, acquiring, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,NOW())
    ON CONFLICT (salon_id) DO UPDATE SET payroll_multiplier=EXCLUDED.payroll_multiplier, pay_base_includes_bonuses=EXCLUDED.pay_base_includes_bonuses,
      allocation_driver=EXCLUDED.allocation_driver, usn_rate=EXCLUDED.usn_rate, acquiring=EXCLUDED.acquiring, updated_at=NOW()`,
  [salonId, v.payroll_multiplier, v.pay_base_includes_bonuses, v.allocation_driver, v.usn_rate, JSON.stringify(v.acquiring)]);
}
/** Кассы салона за 12 месяцев — для формы эквайринга. */
async function listAccounts(salonId) {
  const rows = await db.any(`SELECT account_title, count(*)::int AS n FROM revenue_operations WHERE salon_id=$1 AND category='services'
    AND operation_date >= (CURRENT_DATE - INTERVAL '12 months') AND account_title IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, [salonId]);
  return rows.map(r => ({ title: r.account_title, operations: r.n }));
}


// ── постоянные расходы и аппараты (CRUD для /api/economics) ──
async function listFixedCosts(salonId) { return db.any(FIXED_SQL, [salonId]); }
async function insertFixedCost(salonId, v) {
  const r = await db.one(`INSERT INTO fixed_costs (salon_id, category, title, amount_month, month_from, month_to, note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [salonId, v.category, v.title, v.amount_month, v.month_from, v.month_to, v.note]);
  return r.id;
}
async function updateFixedCost(salonId, id, v) {
  const r = await db.query(`UPDATE fixed_costs SET category=$3, title=$4, amount_month=$5, month_from=$6, month_to=$7, note=$8, updated_at=NOW() WHERE salon_id=$1 AND id=$2`,
    [salonId, id, v.category, v.title, v.amount_month, v.month_from, v.month_to, v.note]);
  return r.rowCount > 0;
}
async function deleteFixedCost(salonId, id) { const r = await db.query('DELETE FROM fixed_costs WHERE salon_id=$1 AND id=$2', [salonId, id]); return r.rowCount > 0; }
/**
 * Скопировать строки, действующие в месяце from, как новые строки месяца to
 * (month_from = month_to = to). Строку, которая УЖЕ действует в to (бессрочную
 * или с month_to ≥ to), не копируем — иначе в to она посчиталась бы дважды; то же
 * для пары категория+название, у которой в to уже есть действующая строка.
 * from == to — ничего. Возвращает число вставленных.
 */
async function copyFixedCosts(salonId, fromMonth, toMonth) {
  if (fromMonth === toMonth) return 0;
  const r = await db.query(`
    INSERT INTO fixed_costs (salon_id, category, title, amount_month, month_from, month_to, note)
    SELECT fc.salon_id, fc.category, fc.title, fc.amount_month, $3::date, $3::date, fc.note FROM fixed_costs fc
    WHERE fc.salon_id = $1 AND fc.month_from <= $2::date AND (fc.month_to IS NULL OR fc.month_to >= $2::date)
      AND NOT (fc.month_from <= $3::date AND (fc.month_to IS NULL OR fc.month_to >= $3::date))
      AND NOT EXISTS (SELECT 1 FROM fixed_costs f2 WHERE f2.salon_id = fc.salon_id AND f2.category = fc.category AND f2.title = fc.title
        AND f2.month_from <= $3::date AND (f2.month_to IS NULL OR f2.month_to >= $3::date))`,
    [salonId, fromMonth, toMonth]);
  return r.rowCount;
}
async function listEquipment(salonId) { return db.any(EQUIPMENT_SQL, [salonId]); }
async function insertEquipment(salonId, v) {
  const r = await db.one(`INSERT INTO equipment (salon_id, name, purchase_price, purchase_date, useful_life_months, residual_pct, maintenance_monthly, service_ids, is_active, note)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING id`,
    [salonId, v.name, v.purchase_price, v.purchase_date, v.useful_life_months, v.residual_pct, v.maintenance_monthly, JSON.stringify(v.service_ids), v.is_active, v.note]);
  return r.id;
}
async function updateEquipment(salonId, id, v) {
  const r = await db.query(`UPDATE equipment SET name=$3, purchase_price=$4, purchase_date=$5, useful_life_months=$6, residual_pct=$7, maintenance_monthly=$8, service_ids=$9::jsonb, is_active=$10, note=$11, updated_at=NOW()
    WHERE salon_id=$1 AND id=$2`, [salonId, id, v.name, v.purchase_price, v.purchase_date, v.useful_life_months, v.residual_pct, v.maintenance_monthly, JSON.stringify(v.service_ids), v.is_active, v.note]);
  return r.rowCount > 0;
}
async function deleteEquipment(salonId, id) { const r = await db.query('DELETE FROM equipment WHERE salon_id=$1 AND id=$2', [salonId, id]); return r.rowCount > 0; }

module.exports = { listFixedCosts, insertFixedCost, updateFixedCost, deleteFixedCost, copyFixedCosts,
  listEquipment, insertEquipment, updateEquipment, deleteEquipment, FIXED_CATEGORIES: require('./fixed-categories').FIXED_CATEGORIES,
  upsertCatalogGood, upsertGoodsTransaction, refreshLastReceipt, refreshAllLastReceipts, TXN_COLS,
  upsertTechCard, upsertServiceTechCard, listTechCardIdsByYc, listRecordsToLearn, RECORDS_TO_LEARN_SQL, listWriteoffGapDays, GAP_DAYS_SQL,
  loadPeriod, normSettings, DEFAULT_SETTINGS, RECORDS_SQL, CONSUMABLES_SQL, PAYMENTS_SQL, RECEIPTS_SQL, CATALOG_SQL,
  OVERRIDES_SQL, CARDS_SQL, LINKS_SQL, PAY_SCHEMES_SQL, PAY_ASSIGNMENTS_SQL, SETTINGS_SQL, FIXED_SQL, EQUIPMENT_SQL, CAPACITY_SQL,
  listGoods, listReceipts, setPriceOverride, listTechCards, listCardBindingServices, localCardServiceExists, insertManualCard, updateManualCard, deleteManualCard, techCardExists,
  clearServiceTechCard, listDictionaryStaff, listRecentServices, DICT_STAFF_SQL, RECENT_SERVICES_SQL, listPaySchemes, listPayAssignments, paySchemeExists, insertPayScheme, updatePayScheme, deletePayScheme, insertPayAssignment, updatePayAssignment, deletePayAssignment, getSettings, saveSettings, listAccounts };
