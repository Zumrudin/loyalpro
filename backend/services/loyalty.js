// ============================================================
// Loyalty & Sync Service
// ============================================================
const { db } = require('../db');
const { ycGet, ycPost, ycGetClientCards, ycGetClientCardsStrict } = require('./yclients');
const { buildClientFio } = require('../utils/client-name');
const { refreshNameFromRecord } = require('./yclients-client-identity');
const { createLogger } = require('../logger');
const logger = createLogger('Sync');
const { recordRevenueOperation } = require('./revenue');
const bonusLedger = require('./bonus-ledger');
const cashbackOps = require('./cashback-operations');

const { isRateLimitError } = require('./yclients-retry');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Пауза перед повтором страницы /records на «Превышен лимит запросов». Текст
// YClients «через 0/1 секунд» врёт — лимит МИНУТНЫЙ: на проде 47 прогонов подряд
// (26.06–25.09.2026) падали на 11–15-й странице, и ретрай 3 с / 6 с не помог ни разу.
const RECORDS_LIMIT_WAIT_MS = 60_000;

async function getLoyaltySettings(salonId) {
  const row = await db.oneOrNone('SELECT * FROM loyalty_settings WHERE salon_id=$1', [salonId]);
  if (!row) return null;
  if (typeof row.levels === 'string') row.levels = JSON.parse(row.levels);
  if (typeof row.service_cashback === 'string') row.service_cashback = JSON.parse(row.service_cashback);
  return row;
}

function getLevel(totalSpent, levels) {
  const sorted = [...levels].sort((a, b) => b.minSpent - a.minSpent);
  return sorted.find(l => totalSpent >= l.minSpent) || sorted[sorted.length - 1];
}

function calcBonus(visitAmount, serviceIds, level, serviceCashback) {
  let pct = level.cashback || 5;
  if (serviceCashback && serviceIds?.length) {
    const overrides = serviceIds.map(id => serviceCashback[String(id)]).filter(p => p !== undefined);
    if (overrides.length) pct = Math.max(pct, ...overrides);
  }
  return { pct, bonus: Math.floor(visitAmount * pct / 100) };
}

function getRecordCost(ycr) {
  if (ycr.cost !== undefined && ycr.cost !== null) return parseFloat(ycr.cost) || 0;
  if (Array.isArray(ycr.services) && ycr.services.length > 0) {
    return ycr.services.reduce((sum, s) => sum + parseFloat(s.cost_to_pay ?? s.cost ?? s.amount ?? 0), 0);
  }
  return 0;
}

function getRecordStatus(ycr) {
  if (ycr.deleted) return 'deleted';
  if (ycr.status_id !== undefined && ycr.status_id !== null) {
    const sid = parseInt(ycr.status_id);
    if (sid === 4) return 'completed';
    if (sid === 3) return 'arrived';
    if (sid === 2) return 'confirmed';
    if (sid === 5) return 'cancelled';
    if (sid === 6) return 'no_show';
    if (sid === 7) return 'deleted';
    return 'waiting';
  }
  const att = ycr.attendance !== undefined ? parseInt(ycr.attendance) : undefined;
  if (att === 1) return 'arrived';
  if (att === 2) return 'confirmed';
  if (att === -1) return 'no_show';
  if (att === 0) return 'waiting';
  if (ycr.visit_attendance === 1) return 'completed';
  if (ycr.confirmed === 1) return 'confirmed';
  return 'waiting';
}

async function hasRedemption(salonId, clientId, recordId, date) {
  return db.oneOrNone(`SELECT 1 FROM loyalty_card_transactions t
    WHERE t.salon_id=$1 AND t.client_id=$2 AND t.amount<0
      AND (t.record_id=$3 OR (t.record_id IS NULL AND $4::date IS NOT NULL AND t.txn_date::date=$4::date))
      AND NOT EXISTS (SELECT 1 FROM cashback_operations op WHERE op.salon_id=t.salon_id
        AND op.loyalty_txn_id=t.id AND op.kind='reversal')
    LIMIT 1`, [salonId, clientId, recordId, String(date || '').split(' ')[0] || null]);
}

async function denyCashback(salonId, recordId) {
  await db.query(`UPDATE records SET bonus_processed=TRUE,bonus_accrued=0
    WHERE salon_id=$1 AND id=$2 AND bonus_accrued=0`, [salonId, recordId]);
  return { state: 'rejected' };
}

async function processCompletedRecord(recordId, clientId, ycRec, salonId, settings, countersImported = false) {
  const services = ycRec.services || [];
  const cost = getRecordCost(ycRec);
  if (!settings || settings.bonuses_enabled === false || cost <= 0 || !ycRec.id) return 0;
  if (Number(ycRec.paid_full) !== 1 || services.some(s => Number(s.discount) > 0 ||
      Number(s.cost_to_pay ?? s.cost) < Number(s.cost)) ||
      await hasRedemption(salonId, clientId, recordId, ycRec.date)) {
    if (Number(ycRec.paid_full) === 1) await denyCashback(salonId, recordId);
    return 0;
  }
  const client = await db.oneOrNone('SELECT * FROM clients WHERE salon_id=$1 AND id=$2', [salonId, clientId]);
  if (!client?.yclients_card_id) return 0;
  const level = getLevel(Number(client.total_spent || 0) + (countersImported ? 0 : cost), settings.levels);
  const { pct, bonus } = calcBonus(cost, services.map(s => s.id), level, settings.service_cashback);
  if (bonus <= 0) return 0;
  if (countersImported) await db.query(`UPDATE records SET cashback_counters_imported=TRUE
    WHERE salon_id=$1 AND id=$2 AND client_id=$3 AND NOT cashback_counters_imported`, [salonId, recordId, clientId]);
  const result = await cashbackOps.apply({ id: salonId }, ycRec.id, {
    kind: 'accrual', channel: 'local', localId: recordId, clientId, cardId: client.yclients_card_id,
    data: ycRec, countVisit: !countersImported, amount: bonus, pct, paid: cost, levelKey: level.key,
  });
  return result.amount || 0;
}

async function cancelRecordBonuses(recordId, _clientId, salonId, data = {}) {
  const record = await db.oneOrNone('SELECT yclients_record_id FROM records WHERE salon_id=$1 AND id=$2', [salonId, recordId]);
  if (!record) return;
  const salon = await db.oneOrNone('SELECT * FROM salons WHERE id=$1', [salonId]);
  if (salon) return revertCashback(record.yclients_record_id, salon, null, data);
}

// ── Общие куски синка ─────────────────────────────────────────────────────────
// Вынесены из runSync 25.09.2026, потому что появился второй потребитель — ночная
// сверка (services/yclients-reconcile.js). Правило одно; копия SQL в двух местах
// молча разъехалась бы.

// Upsert записи YClients в `records` (без начисления — деньги решает вызывающий).
// Возвращает { id, status, inserted, prev } (prev — прежняя строка при UPDATE)
// либо null, если у объекта нет id.
// YClients record webhooks never carry technical_break_duration (null or no
// key), while GET /record and REST /records do (live run 13.11.2026). A webhook
// arriving seconds after the journal worker stored the live record would wipe
// the break, and the window sync would not repair it (same last_change_date).
// So a missing/null incoming value keeps the stored one; an explicit value
// (including 0) wins. Shared by every writer of records.raw_payload.
function keepTechnicalBreak(incoming, storedBreak) {
  if (incoming == null || incoming.technical_break_duration != null) return incoming;
  const kept = storedBreak == null || storedBreak === '' ? null : Number(storedBreak);
  if (kept == null || !Number.isFinite(kept)) return incoming;
  return { ...incoming, technical_break_duration: kept };
}

// Our client for a YClients record when the caller did not resolve one: by
// yclients_client_id, then by phone (last 10 digits, exactly one match). null
// = unknown — the UPDATE then keeps the stored client_id (review 13.11.2026:
// the journal worker may store a record before its client exists; a client
// changed in the journal must move the link to the new client).
async function resolveRecordClientId(salonId, ycClient) {
  if (!ycClient) return null;
  if (ycClient.id != null) {
    const c = await db.oneOrNone('SELECT id FROM clients WHERE salon_id=$1 AND yclients_client_id=$2', [salonId, ycClient.id]);
    if (c && c.id) return c.id;
  }
  const digits = String(ycClient.phone || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const rows = await db.any(
    "SELECT id FROM clients WHERE salon_id=$1 AND right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=$2 LIMIT 2",
    [salonId, digits.slice(-10)]);
  return Array.isArray(rows) && rows.length === 1 ? rows[0].id : null;
}

async function reconcilePaperRecord(salonId, recordId, previousClientId) {
  const folders = require('./paper-folders');
  await folders.safely(async () => {
    await folders.reconcileRecord(salonId, recordId);
    if (previousClientId) await folders.reconcile(salonId, previousClientId, { removed: true });
  });
}

// A partial record update can carry the new time without the service lines.
const mirrorPayload = `CASE WHEN $6::jsonb IS NULL
  THEN $2::jsonb || jsonb_build_object('services', COALESCE(raw_payload->'services', services::jsonb, '[]'::jsonb))
  ELSE $2::jsonb END`;

function mirrorAmount(record) {
  return record.cost != null || Array.isArray(record.services) ? getRecordCost(record) : null;
}

async function upsertRecordFromYc(salonId, ycr, dbClientId, source) {
  if (!ycr || ycr.id == null) return null;
  const status  = getRecordStatus(ycr);
  const recCost = getRecordCost(ycr);
  const visitDate = String(ycr.date || '').split(' ')[0] || null;
  const row = await db.oneOrNone(
    "SELECT id,status,bonus_processed,client_id,raw_payload->'technical_break_duration' AS prev_break FROM records WHERE salon_id=$1 AND yclients_record_id=$2",
    [salonId, ycr.id]
  );
  let prev = null;
  if (row) {
    const { prev_break: prevBreak, ...rest } = row;
    prev = rest;
    ycr = keepTechnicalBreak(ycr, prevBreak);
  }
  if (prev) {
    const clientId = dbClientId || await resolveRecordClientId(salonId, ycr.client);
    await db.query(
      `UPDATE records SET status=$1, raw_payload=${mirrorPayload}, amount=COALESCE($3, amount),
       visit_datetime=$4, visit_date=$5,
       services=COALESCE($6::jsonb, services), staff=$7, client_id=COALESCE($8, client_id),
       yclients_client_id=COALESCE($10, yclients_client_id), updated_at=NOW() WHERE id=$9 AND salon_id=$11`,
      [status, JSON.stringify(ycr), mirrorAmount(ycr), ycr.date || null, visitDate,
       Array.isArray(ycr.services) ? JSON.stringify(ycr.services) : null, JSON.stringify(ycr.staff || []),
       clientId || null, prev.id, ycr.client?.id ?? null, salonId]
    );
    await reconcilePaperRecord(salonId, prev.id, clientId && Number(clientId) !== Number(prev.client_id) ? prev.client_id : null);
    return { id: prev.id, status, inserted: false, prev };
  }
  const ins = await db.one(
    `INSERT INTO records
       (salon_id,yclients_record_id,client_id,yclients_client_id,
        visit_date,visit_datetime,amount,services,staff,status,source,raw_payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (salon_id,yclients_record_id) DO NOTHING RETURNING id`,
    [salonId, ycr.id, dbClientId || null, ycr.client?.id || null,
     visitDate, ycr.date || null, recCost,
     JSON.stringify(ycr.services || []), JSON.stringify(ycr.staff || []),
     status, source || 'sync', JSON.stringify(ycr)]
  );
  if (!ins?.id) {
    const raced = await db.oneOrNone('SELECT id,status,bonus_processed,client_id FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salonId, ycr.id]);
    return raced ? { id: raced.id, status, inserted: false, prev: raced } : null;
  }
  await reconcilePaperRecord(salonId, ins.id);
  return { id: ins?.id ?? null, status, inserted: true, prev: null };
}

// last_visit_at клиентов салона из records. Salons rarely use status_id=4
// ('completed') — most close visits at status_id=3 ('arrived'); both mean the
// client actually showed up.
async function refreshLastVisitAt(salonId) {
  await db.query(`
    UPDATE clients c
    SET last_visit_at = sub.last_visit, updated_at = NOW()
    FROM (
      SELECT client_id, MAX(visit_datetime) AS last_visit
      FROM   records
      WHERE  salon_id = $1 AND status IN ('completed','arrived') AND client_id IS NOT NULL
      GROUP  BY client_id
    ) sub
    WHERE c.id = sub.client_id AND c.salon_id = $1
  `, [salonId]);
}

// Привязка транзакций карты без record_id к записи клиента по дате визита.
async function linkCardTransactionsToRecords(dbClientId, salonId) {
  await db.query(`
    UPDATE loyalty_card_transactions lct
    SET record_id = sub.record_id
    FROM (
      SELECT DISTINCT ON (lct2.id)
             lct2.id AS txn_id,
             r.id    AS record_id
      FROM   loyalty_card_transactions lct2
      JOIN   records r
        ON   r.client_id  = lct2.client_id
        AND  r.salon_id   = lct2.salon_id
        AND  r.visit_date  = lct2.txn_date::date
      WHERE  lct2.client_id  = $1 AND lct2.salon_id = $2
        AND  lct2.record_id  IS NULL
        AND  lct2.txn_date   IS NOT NULL
        AND  r.visit_date    IS NOT NULL
        AND  r.status        IN ('completed','confirmed')
      ORDER BY lct2.id, r.visit_datetime DESC
    ) sub
    WHERE lct.id = sub.txn_id AND lct.salon_id = $2
  `, [dbClientId, salonId]);
}

async function runSync(salon, syncType, userId) {
  const log = await db.one(
    `INSERT INTO sync_logs (salon_id,sync_type,status,initiated_by)
     VALUES ($1,$2,'running',$3) RETURNING id`,
    [salon.id, syncType, userId || null]
  );
  let cs = 0, rs = 0, ba = 0, nc = 0;

  try {
    const settings = await getLoyaltySettings(salon.id);
    const endDate   = new Date().toISOString().split('T')[0];
    const syncDays  = parseInt(process.env.SYNC_DAYS || '730');
    const startDate = new Date(Date.now() - syncDays * 86400000).toISOString().split('T')[0];
    logger.info('loyalty_fetch_records');

    let allRecs = [], rPage = 1;
    for (;;) {
      let chunk = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          chunk = await ycGet(salon, `/records/${salon.yclients_company_id}`, {
            start_date: startDate, end_date: endDate, page: rPage, count: 200
          });
          break;
        } catch (e) {
          logger.info(`loyalty_records_page_failed page=${rPage} attempt=${attempt}`);
          if (attempt >= 3) throw e;
          await sleep(isRateLimitError(e) ? RECORDS_LIMIT_WAIT_MS : 3000 * attempt);
        }
      }
      if (!chunk?.length) break;
      allRecs = allRecs.concat(chunk);
      logger.info(`loyalty_records_page page=${rPage} records=${allRecs.length}`);
      if (chunk.length < 200) break;
      rPage++;
      await sleep(300);
    }
    logger.info(`loyalty_records_fetched records=${allRecs.length}`);

    const recordsByClient = {};
    const orphanRecords = [];
    for (const rec of allRecs) {
      const cid = rec.client?.id;
      if (cid) {
        if (!recordsByClient[cid]) recordsByClient[cid] = [];
        recordsByClient[cid].push(rec);
      } else {
        orphanRecords.push(rec);
      }
    }
    logger.info(`loyalty_indexed clients=${Object.keys(recordsByClient).length} orphans=${orphanRecords.length}`);
    await sleep(2000);

    logger.info('loyalty_fetch_clients');
    let page = 1, allIds = [];
    for (;;) {
      let chunk = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const ids = await ycPost(salon, `/company/${salon.yclients_company_id}/clients/search`, {
            page, count: 25, filters: []
          });
          chunk = Array.isArray(ids) ? ids : [];
          break;
        } catch (e) {
          logger.info(`loyalty_clients_page_failed page=${page} attempt=${attempt}`);
          if (attempt < 3) await sleep(3000 * attempt);
          else throw e;
        }
      }
      if (!chunk.length) break;
      allIds = allIds.concat(chunk.map(i => i.id));
      if (chunk.length < 25) break;
      page++;
      await sleep(300);
    }
    logger.info(`loyalty_clients_fetched clients=${allIds.length}`);

    logger.info('loyalty_process_clients');
    let retryCount = 0;
    const MAX_RETRIES = 3;

    for (let idx = 0; idx < allIds.length; idx++) {
      const ycClientId = allIds[idx];
      await sleep(400);

      try {
        const ycc = await ycGet(salon, `/client/${salon.yclients_company_id}/${ycClientId}`);
        if (!ycc) continue;

        const fullName = buildClientFio(ycc);
        const phone        = ycc.phone || null;
        const totalSpent   = parseFloat(ycc.spent || ycc.paid || 0);
        const visitsCount  = parseInt(ycc.visits || 0);
        // last_change_date is "last edit" (incl. fresh bookings) — NOT a visit date.
        // Use last_visit_date; the bulk update from records refines this.
        const lastVisitAt  = ycc.last_visit_date ? new Date(ycc.last_visit_date) : null;

        const clientRecords = recordsByClient[ycc.id] || [];
        const importedVisits = clientRecords.filter(r => Number(r.paid_full) === 1 && !r.deleted).map(r => r.id);
        // The CRM totals already include these visits, even if a card write is still in flight.
        if (importedVisits.length) await db.query(`UPDATE records SET cashback_counters_imported=TRUE
          WHERE salon_id=$1 AND yclients_record_id=ANY($2::bigint[]) AND NOT cashback_counters_imported`,
        [salon.id, importedVisits]);
        const ex = await db.oneOrNone(
          'SELECT id FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
          [salon.id, ycc.id]
        );
        let dbClientId;
        if (ex) {
          dbClientId = ex.id;
          await db.query(
            `UPDATE clients SET
               name=$1, phone=$2, email=$3, birthday=$4, yclients_data=$5,
               total_spent=$6, visits_count=$7, last_visit_at=$8,
               synced_at=NOW(), updated_at=NOW()
             WHERE id=$9 AND salon_id=$10`,
            [fullName, phone, ycc.email||null, ycc.birth_date||null, JSON.stringify(ycc),
             totalSpent, visitsCount, lastVisitAt, ex.id, salon.id]
          );
        } else {
          const ins = await db.one(
            `INSERT INTO clients
               (salon_id, yclients_client_id, name, phone, email, birthday,
                total_spent, visits_count, last_visit_at, yclients_data, synced_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
             ON CONFLICT (salon_id, yclients_client_id) DO UPDATE SET synced_at=NOW()
             RETURNING id`,
            [salon.id, ycc.id, fullName, phone, ycc.email||null, ycc.birth_date||null,
             totalSpent, visitsCount, lastVisitAt, JSON.stringify(ycc)]
          );
          dbClientId = ins?.id;
          if (!dbClientId) {
            const found = await db.oneOrNone('SELECT id FROM clients WHERE salon_id=$1 AND yclients_client_id=$2', [salon.id, ycc.id]);
            dbClientId = found?.id;
          }
          nc++;
        }
        cs++;

        if (salon.yclients_card_type_id && dbClientId && !await cashbackOps.needsReview(salon.id, dbClientId)) {
          try {
            const version = await cashbackOps.cardVersion(salon.id, dbClientId);
            const cards = await ycGetClientCards(salon, ycc.id);
            const card = cards.find(c => c.type?.id === salon.yclients_card_type_id
                                      || String(c.type?.id) === String(salon.yclients_card_type_id));
            if (card) {
              const paid = Number(card.paid_amount || card.sold_amount || totalSpent || 0);
              const level = settings?.levels && paid > 0 ? getLevel(paid, settings.levels).key : null;
              await cashbackOps.saveReading(salon.id, dbClientId, version, card, level);
            }
          } catch (cardErr) { /* not critical */ }
        }

        let clientRecs = 0, clientBonus = 0;

        for (const ycr of clientRecords) {
          const recCost = getRecordCost(ycr);
          const up = await upsertRecordFromYc(salon.id, ycr, dbClientId || null, 'sync');
          if (!up) continue;
          const { id: recId, status, inserted, prev } = up;
          if (inserted) clientRecs++;
          if (status === 'completed' && (inserted || !prev.bonus_processed)
              && dbClientId && settings && recCost > 0) {
            clientBonus += await processCompletedRecord(recId, dbClientId, ycr, salon.id, settings, true);
          }
          if (!inserted && ['cancelled', 'deleted'].includes(status)) {
            await cancelRecordBonuses(recId, dbClientId, salon.id, ycr);
          }
        }

        rs += clientRecs;
        ba += clientBonus;

        if (dbClientId) await linkCardTransactionsToRecords(dbClientId, salon.id);

        retryCount = 0;
        if (cs % 25 === 0 || clientRecs > 0 || clientBonus > 0) {
          logger.info(`loyalty_progress clients=${cs} total=${allIds.length} records=${rs}`);
        }

      } catch (e) {
        const msg = e.message || '';
        if (msg.includes('429')) {
          logger.warn('loyalty_rate_limited');
          await sleep(10000);
          if (retryCount < MAX_RETRIES) { retryCount++; idx--; } else { retryCount = 0; logger.warn('loyalty_retries_exhausted'); }
        } else if (msg.includes('socket hang up') || msg.includes('ECONNRESET')
                || msg.includes('ETIMEDOUT') || msg.includes('ECONNREFUSED')) {
          logger.warn('loyalty_network_retry');
          await sleep(5000);
          if (retryCount < MAX_RETRIES) { retryCount++; idx--; } else { retryCount = 0; logger.warn('loyalty_retries_exhausted'); }
        } else {
          retryCount = 0;
          logger.info('loyalty_client_skipped');
        }
      }
    }

    if (orphanRecords.length > 0) {
      logger.info(`loyalty_orphans records=${orphanRecords.length}`);
      for (const ycr of orphanRecords) {
        const up = await upsertRecordFromYc(salon.id, ycr, null, 'sync');
        if (up?.inserted) rs++;
      }
    }

    logger.info('loyalty_refresh_visits');
    await refreshLastVisitAt(salon.id);

    await db.query(
      `UPDATE sync_logs SET status='success',clients_synced=$1,records_synced=$2,
       bonuses_accrued=$3,new_clients=$4,finished_at=NOW() WHERE id=$5 AND salon_id=$6`,
      [cs, rs, ba, nc, log.id, salon.id]
    );
    logger.info(`loyalty_done clients=${cs} records=${rs} new=${nc}`);
    return { ok: true, clientsSynced: cs, recordsSynced: rs, bonusesAccrued: ba, newClients: nc };

  } catch (e) {
    await db.query(
      `UPDATE sync_logs SET status='error',error_message=$1,finished_at=NOW() WHERE id=$2 AND salon_id=$3`,
      ['loyalty_sync_failed', log.id, salon.id]
    );
    throw e;
  }
}

async function revertCashback(ycRecordId, salon, _clientYcId, data = {}) {
  // The client on a moved or deleted record can differ from the original recipient.
  return cashbackOps.apply(salon, ycRecordId, { kind: 'reversal', data });
}

// Событийная привязка карты лояльности. Инцидент 2026-09-25 (79166274373): бот
// выдал карту в YClients за 8 минут до оплаты, а clients.yclients_card_id остался
// пустым — связку писал только runSync (падает с 26.06) и ручная кнопка
// «Синхронизировать карту». События о картах YClients не шлёт вовсе (проверено по
// 23k вебхуков: resource ∈ record/client/finances_operation/товары/персонал, поле
// `card` у client-событий всегда пустое), поэтому единственный надёжный момент
// узнать о карте — само начисление. Берёт карты СТРОГИМ вызовом: обычный
// ycGetClientCards глотает сбой в [] и «не ответил» стал бы «карты нет», то есть
// терминальным отказом ровно того класса, что чиним. Возвращает обновлённую строку
// клиента или null («карты типа салона в YClients нет»); при сбое БРОСАЕТ.
async function linkClientCard(salon, client, settings) {
  if (!salon?.yclients_card_type_id || !client?.yclients_client_id) return null;
  const cards = await ycGetClientCardsStrict(salon, client.yclients_client_id);
  const card = cards.find(c => String(c.type?.id) === String(salon.yclients_card_type_id));
  if (!card) return null;

  const cardBalance = parseFloat(card.balance || 0);
  const paidAmount  = parseFloat(card.paid_amount || card.sold_amount || client.total_spent || 0);
  const visitsCount = parseInt(card.visits_count || client.visits_count || 0);
  const cardNumber  = card.number || card.loyalty_card_number || null;
  const level = settings?.levels ? getLevel(paidAmount, settings.levels) : null;

  // bonus_balance — INTEGER, баланс карты бывает дробным (784.89): без явного
  // ::numeric pg выводит тип параметра как integer и падает «invalid input syntax
  // for type integer» — карта не привязывается НИКОГДА, а в начислении это
  // «сбой YClients → повтор на следующем событии» по кругу (поймано живым
  // прогоном ночной сверки 25.09; numeric→integer при присваивании округляется).
  await db.query(
    `UPDATE clients SET yclients_card_id=$1,yclients_card_number=$2,
     total_spent=$3,visits_count=$4,loyalty_level=$5,updated_at=NOW()
     WHERE id=$6 AND salon_id=$7`,
    [card.id, cardNumber, paidAmount, visitsCount, level?.key || client.loyalty_level, client.id, salon.id]
  );
  // Без BONUS_LEDGER_PRIMARY: bonus_balance = yclients_card_balance = карта (прежнее правило,
  // ::numeric внутри). С флагом — только показание, баланс из журнала (входящий остаток при первом чтении).
  return bonusLedger.setCardReading(client.id, cardBalance, { salonId: salon.id });
}

// Оплачен ли визит бонусами — по YClients, а не по нашей loyalty_card_transactions.
// Нужно ровно для СВЕЖЕПРИВЯЗАННОЙ карты: локальной истории списаний у неё нет по
// построению — платёжные вебхуки finances_operation приходят на ~60 мс РАНЬШЕ
// record update paid_full=1 и при пустой связке выходят по «no client or card».
// /visit/details отдаёт списание на кассе как loyalty_transactions[] с
// is_loyalty_withdraw=true (type_id=3 «Списание с карты лояльности»); наши
// начисления через ycAccrueCard там НЕ видны. При сбое БРОСАЕТ: деньги, лучше
// повторить на следующем событии, чем начислить поверх списания.
async function visitPaidWithBonuses(salon, ycRecordId, visitId) {
  if (!visitId) throw new Error(`visit_id отсутствует у записи ${ycRecordId} — не могу проверить оплату бонусами`);
  const details = await ycGet(salon, `/visit/details/${salon.yclients_company_id}/${ycRecordId}/${visitId}`);
  return (details?.loyalty_transactions || []).some(t => t.is_loyalty_withdraw === true);
}

async function processRecordEvent(payload, salon, settings) {
  const status = payload.status;
  const data = status === 'delete' ? { ...(payload.data || {}), deleted: true } : (payload.data || {});
  const ycRecordId = data.id;
  const clientYcId = data.client?.id;

  if (!ycRecordId) return;
  const existing = await db.oneOrNone(cashbackOps.latestSql, [salon.id, ycRecordId]);
  if (cashbackOps.stale(existing, data)) return { state: 'stale' };
  if (!clientYcId) {
    if (status === 'delete' || data.deleted === true) return revertCashback(ycRecordId, salon, null, data);
    return;
  }

  const recStatus = getRecordStatus(data);
  let client = await db.oneOrNone(
    'SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
    [salon.id, clientYcId]
  );

  if (!client) {
    await db.query(
      `INSERT INTO clients (salon_id,yclients_client_id,name,phone,synced_at)
       VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT DO NOTHING`,
      [salon.id, clientYcId, buildClientFio(data.client), data.client?.phone || null]
    );
    client = await db.oneOrNone('SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2', [salon.id, clientYcId]);
  }

  if (client && status !== 'delete' && !data.deleted) {
    try { client = await refreshNameFromRecord(salon, client, data.client); }
    catch (_) { logger.warn('loyalty_identity_refresh_failed'); }
  }

  let record = await db.oneOrNone('SELECT * FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
  const previousClientId = record?.client_id;
  if (!record) {
    record = await db.one(
      `INSERT INTO records
         (salon_id,yclients_record_id,client_id,yclients_client_id,
          visit_date,visit_datetime,amount,services,staff,status,source,raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'webhook',$11)
       ON CONFLICT (salon_id,yclients_record_id) DO NOTHING RETURNING *`,
      [salon.id, ycRecordId, client?.id||null, clientYcId,
       String(data.date||'').split(' ')[0]||null, data.date||null,
       getRecordCost(data), JSON.stringify(data.services||[]),
       JSON.stringify(data.staff||[]), recStatus, JSON.stringify(data)]
    );
    if (!record) record = await db.oneOrNone('SELECT * FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
  } else {
    await db.query(
      `UPDATE records SET status=$1, raw_payload=${mirrorPayload}, amount=COALESCE($3, amount),
       visit_date=$4, visit_datetime=$5,
       services=COALESCE($6::jsonb, services), staff=$7, client_id=COALESCE($9, client_id),
       yclients_client_id=$10, updated_at=NOW() WHERE id=$8 AND salon_id=$11`,
      [recStatus, JSON.stringify(keepTechnicalBreak(data, record.raw_payload?.technical_break_duration)), mirrorAmount(data),
       String(data.date || '').split(' ')[0] || null, data.date || null,
       Array.isArray(data.services) ? JSON.stringify(data.services) : null, JSON.stringify(data.staff || []),
       record.id, client?.id || null, clientYcId, salon.id]
    );
  }

  if (record?.id) await reconcilePaperRecord(salon.id, record.id, Number(client?.id) !== Number(previousClientId) ? previousClientId : null);

  if (status === 'delete' || data.deleted === true) {
    return revertCashback(ycRecordId, salon, clientYcId, data);
  }

  if (data.paid_full !== 1 || (data.attendance !== 1 && data.attendance !== 2)) {
    logger.info('loyalty_accrual_ineligible');
    return;
  }

  if (!client || !record) return { reviewRequired: true };
  if (existing && existing.state !== 'confirmed') return cashbackOps.recover(salon.id, ycRecordId);
  let services = data.services || [];
  if (!services.length) {
    try {
      const ycRecord = await ycGet(salon, `/record/${salon.yclients_company_id}/${ycRecordId}`);
      services = ycRecord.services || [];
    } catch(e) { logger.info('loyalty_record_fetch_failed'); }
  }

  // Карты в нашей БД нет — спросить YClients прямо сейчас (см. linkClientCard).
  let freshlyLinked = false;
  if (!client.yclients_card_id) {
    const linked = await linkClientCard(salon, client, settings);
    if (linked) {
      client = linked;
      freshlyLinked = true;
      logger.info('loyalty_card_linked');
    }
  }

  // Check for redemption: by record_id OR unlinked (record_id IS NULL) on same visit date
  let hasRedemptionTx = await hasRedemption(salon.id, client.id, record.id, data.date);
  if (!hasRedemptionTx && freshlyLinked) {
    hasRedemptionTx = await visitPaidWithBonuses(salon, ycRecordId, data.visit_id);
    if (hasRedemptionTx) logger.info('loyalty_redemption_detected');
  }

  let paidAmount = 0;
  let hasDiscount = false;
  for (const s of services) {
    const cost    = parseFloat(s.cost || 0);
    const costPay = parseFloat(s.cost_to_pay ?? cost);
    const disc    = parseFloat(s.discount || 0);
    if (disc > 0 || costPay < cost) { hasDiscount = true; break; }
    paidAmount += costPay;
  }

  // Fallback: if services array is empty (missing from payload and ycGet failed),
  // use the record-level cost so we don't silently deny a full-price visit
  if (!hasDiscount && paidAmount === 0 && services.length === 0) {
    paidAmount = getRecordCost(data);
    logger.info('loyalty_services_missing');
  }


  if (hasDiscount || hasRedemptionTx) {
    const reverted = await revertCashback(ycRecordId, salon, clientYcId, data);
    if (reverted?.reviewRequired || reverted?.amount) return reverted;
    return denyCashback(salon.id, record.id);
  }
  if (settings?.bonuses_enabled === false || !settings?.levels) return;
  if (!client.yclients_card_id || paidAmount <= 0) return denyCashback(salon.id, record.id);
  const level = getLevel(Number(client.total_spent || 0), settings.levels);
  const { pct, bonus } = calcBonus(paidAmount, services.map(s => s.id), level, settings.service_cashback);
  if (bonus <= 0) return denyCashback(salon.id, record.id);
  return cashbackOps.apply(salon, ycRecordId, {
    kind: 'accrual', channel: salon.yclients_card_type_id ? 'card' : 'local', data,
    localId: record.id, clientId: client.id, cardId: client.yclients_card_id, amount: bonus, pct,
    paid: paidAmount, levelKey: level.key, countVisit: !freshlyLinked,
  });
}

async function processFinancesOperation(payload, salon, { skipRevenueMirror = false } = {}) {
  // Revenue recording: runs for ALL events (including deposits that have no record_id).
  // Wrapped in catch so a revenue write failure never breaks cashback processing.
  if (!skipRevenueMirror) await recordRevenueOperation(payload, salon, 'webhook').catch(e =>
    logger.warn('loyalty_revenue_mirror_failed')
  );

  const data = payload.data || {};
  const ycRecordId = data.record_id || data.record?.id;
  const clientYcId = data.client?.id;
  if (!ycRecordId || !['create','delete'].includes(payload.status)) return;
  const previous = await db.oneOrNone(cashbackOps.latestSql, [salon.id, ycRecordId]);
  if (cashbackOps.stale(previous, data)) return { state: 'stale' };
  if (payload.status === 'delete') {
    const legacy = !previous && await db.oneOrNone(
      'SELECT id FROM finances_log WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
    if (previous || legacy) return revertCashback(ycRecordId, salon, clientYcId, data);
  }
  if (previous && previous.state !== 'confirmed') return cashbackOps.recover(salon.id, ycRecordId);
  if (previous?.reversal_requested) return revertCashback(ycRecordId, salon, null, data);
  if (!clientYcId) return;
  const client = await db.oneOrNone('SELECT *,xmin::text AS version FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
    [salon.id, clientYcId]);
  if (!client?.yclients_card_id) return;
  const cards = await ycGetClientCards(salon, clientYcId);
  const card = cards.find(c => String(c.id) === String(client.yclients_card_id));
  if (!card) return;
  const result = await cashbackOps.observe(salon, data, payload.status, client.id, card, client.version);
  if (result.state === 'confirmed') logger.info(payload.status === 'create' ? 'loyalty_fin_create_synced' : 'loyalty_fin_delete_synced');
  if (result.reverse) return revertCashback(ycRecordId, salon, clientYcId, data);
  return result;
}

module.exports = {
  sleep,
  getLoyaltySettings, getLevel, calcBonus, getRecordCost, getRecordStatus,
  processCompletedRecord, cancelRecordBonuses,
  runSync, RECORDS_LIMIT_WAIT_MS,
  upsertRecordFromYc, keepTechnicalBreak, refreshLastVisitAt, linkCardTransactionsToRecords,
  revertCashback, denyCashback,
  linkClientCard, visitPaidWithBonuses,
  processRecordEvent, processFinancesOperation,
};
