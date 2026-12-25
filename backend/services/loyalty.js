// ============================================================
// Loyalty & Sync Service
// ============================================================
const { pool, db } = require('../db');
const { ycGet, ycPost, ycGetClientCards, ycGetClientCardsStrict, ycAccrueCard } = require('./yclients');
const { buildClientFio } = require('../utils/client-name');
const { refreshNameFromRecord } = require('./yclients-client-identity');
const { createLogger } = require('../logger');
const logger = createLogger('Sync');
const { recordRevenueOperation } = require('./revenue');
const finOps = require('./finance-ops');
const bonusLedger = require('./bonus-ledger');

// Журнал финансовых операций (finance_operations): после вставки проводки в
// loyalty_card_transactions. Сбой не ломает денежный путь — safely() логирует, ночная сверка добирает.
const trackLct = (res, hints) => {
  const row = res && res.rows && res.rows[0];
  return row ? finOps.safely('loyalty-txn', () => finOps.recordLoyaltyTxn(row, hints)) : null;
};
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

async function processCompletedRecord(recordId, clientId, ycRec, salonId, settings) {
  const visitDate = String(ycRec.date || '').split(' ')[0] || null;

  // Skip if client paid with bonuses (redemption transaction exists)
  const redemptionCheck = await db.oneOrNone(
    `SELECT 1 FROM loyalty_card_transactions
     WHERE client_id=$1 AND salon_id=$2 AND amount<0
     AND (record_id=$3 OR (record_id IS NULL AND $4::date IS NOT NULL AND txn_date::date=$4::date))
     LIMIT 1`,
    [clientId, salonId, recordId, visitDate]
  );
  if (redemptionCheck) {
    logger.info(`processCompletedRecord: skip record=${recordId} — redemption found`);
    await db.query('UPDATE records SET bonus_processed=TRUE,bonus_accrued=0 WHERE id=$1', [recordId]);
    return 0;
  }

  // Skip if any service has a manual discount applied
  const services = ycRec.services || [];
  const hasDiscount = services.some(s => parseFloat(s.discount || 0) > 0 || parseFloat(s.cost_to_pay ?? s.cost ?? 0) < parseFloat(s.cost || 0));
  if (hasDiscount) {
    logger.info(`processCompletedRecord: skip record=${recordId} — discount detected`);
    await db.query('UPDATE records SET bonus_processed=TRUE,bonus_accrued=0 WHERE id=$1', [recordId]);
    return 0;
  }

  const pg = await pool.connect();
  try {
    await pg.query('BEGIN');
    const client = (await pg.query('SELECT * FROM clients WHERE id=$1 FOR UPDATE', [clientId])).rows[0];
    if (!client) { await pg.query('ROLLBACK'); return 0; }

    // Skip if client has no loyalty card (business rule: card required for cashback)
    if (!client.yclients_card_id) {
      await pg.query('ROLLBACK');
      logger.info(`processCompletedRecord: skip record=${recordId} — client ${clientId} has no loyalty card`);
      await db.query('UPDATE records SET bonus_processed=TRUE,bonus_accrued=0 WHERE id=$1', [recordId]);
      return 0;
    }

    const cost     = getRecordCost(ycRec);
    const newSpent = parseFloat(client.total_spent || 0) + cost;
    const level    = getLevel(newSpent, settings.levels);
    const svcIds   = (ycRec.services || []).map(s => s.id);
    const { pct, bonus } = calcBonus(cost, svcIds, level, settings.service_cashback);
    const accrual  = settings.bonuses_enabled === false ? 0 : bonus;

    await pg.query(
      `UPDATE clients SET
         bonus_balance = bonus_balance + $1,
         total_spent   = total_spent + $2,
         visits_count  = visits_count + 1,
         loyalty_level = $3,
         last_visit_at = $4,
         updated_at    = NOW()
       WHERE id = $5`,
      [accrual, cost, level.key, ycRec.date || new Date(), clientId]
    );

    let accrualTxn = null;
    if (accrual > 0) {
      accrualTxn = await pg.query(
        `INSERT INTO loyalty_card_transactions
           (salon_id,client_id,yclients_card_id,type,amount,
            balance_after,title,record_id,txn_date,created_at)
         VALUES ($1,$2,
           (SELECT yclients_card_id FROM clients WHERE id=$3),
           'accrual',$4,$5,$6,$7,NOW(),NOW()) RETURNING *`,
        [salonId, clientId, clientId, accrual,
         client.bonus_balance + accrual,
         `Кэшбэк ${pct}% за визит #${ycRec.id}`,
         recordId]
      );
    }

    await pg.query(
      'UPDATE records SET bonus_accrued=$1,cashback_pct=$2,bonus_processed=TRUE WHERE id=$3',
      [accrual, accrual > 0 ? pct : 0, recordId]
    );

    await pg.query('COMMIT');
    await trackLct(accrualTxn, { origin: 'loyalpro' });
    return accrual;
  } catch (e) {
    await pg.query('ROLLBACK');
    logger.error(`processRecord: ${e.message}`);
    return 0;
  } finally {
    pg.release();
  }
}

async function cancelRecordBonuses(recordId, clientId, salonId) {
  const record = await db.oneOrNone('SELECT * FROM records WHERE id=$1', [recordId]);
  if (!record?.bonus_accrued || record.bonus_accrued <= 0) return;
  const client = await db.oneOrNone('SELECT * FROM clients WHERE id=$1', [clientId]);
  if (!client) return;
  const deduct = Math.min(record.bonus_accrued, client.bonus_balance);
  await db.query('UPDATE clients SET bonus_balance=bonus_balance-$1,updated_at=NOW() WHERE id=$2', [deduct, clientId]);
  await trackLct(await db.query(
    `INSERT INTO loyalty_card_transactions
       (salon_id,client_id,yclients_card_id,type,amount,
        balance_after,title,record_id,txn_date,created_at)
     VALUES ($1,$2,
       (SELECT yclients_card_id FROM clients WHERE id=$3),
       'redemption',$4,$5,$6,$7,NOW(),NOW()) RETURNING *`,
    [salonId, clientId, clientId, -deduct,
     client.bonus_balance - deduct,
     'Отмена начисления', recordId]
  ), { origin: 'loyalpro' });
  await db.query(
    'UPDATE records SET bonus_processed=FALSE,bonus_accrued=0,status=$1 WHERE id=$2',
    ['cancelled', recordId]
  );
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
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [salonId, ycr.id, dbClientId || null, ycr.client?.id || null,
     visitDate, ycr.date || null, recCost,
     JSON.stringify(ycr.services || []), JSON.stringify(ycr.staff || []),
     status, source || 'sync', JSON.stringify(ycr)]
  );
  if (ins?.id) await reconcilePaperRecord(salonId, ins.id);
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
async function linkCardTransactionsToRecords(dbClientId) {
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
      WHERE  lct2.client_id  = $1
        AND  lct2.record_id  IS NULL
        AND  lct2.txn_date   IS NOT NULL
        AND  r.visit_date    IS NOT NULL
        AND  r.status        IN ('completed','confirmed')
      ORDER BY lct2.id, r.visit_datetime DESC
    ) sub
    WHERE lct.id = sub.txn_id
  `, [dbClientId]);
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
    logger.info(`── Step 1: Fetching ALL records ${startDate} → ${endDate} ──`);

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
          logger.info(`Records page ${rPage} attempt ${attempt} failed: ${e.message}`);
          if (attempt >= 3) throw e;
          await sleep(isRateLimitError(e) ? RECORDS_LIMIT_WAIT_MS : 3000 * attempt);
        }
      }
      if (!chunk?.length) break;
      allRecs = allRecs.concat(chunk);
      logger.info(`Records page ${rPage}: ${chunk.length} (total: ${allRecs.length})`);
      if (chunk.length < 200) break;
      rPage++;
      await sleep(300);
    }
    logger.info(`Total records fetched: ${allRecs.length}`);

    if (allRecs.length > 0) {
      const sample = allRecs[0];
      logger.info(`Sample record keys: ${Object.keys(sample).join(', ')}`);
      logger.info(`Sample record status fields: status_id=${sample.status_id} attendance=${sample.attendance} visit_attendance=${sample.visit_attendance} deleted=${sample.deleted} confirmed=${sample.confirmed}`);
      logger.info(`Sample record → getRecordStatus = "${getRecordStatus(sample)}" | date="${sample.date}" cost=${sample.cost} computed_cost=${getRecordCost(sample)} services=${Array.isArray(sample.services)?sample.services.length:'none'}`);
    }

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
    logger.info(`Records indexed: ${Object.keys(recordsByClient).length} clients, ${orphanRecords.length} without client`);
    await sleep(2000);

    logger.info(`── Step 2: Collecting client IDs ──`);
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
          logger.info(`Client IDs page ${page} attempt ${attempt} failed: ${e.message}`);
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
    logger.info(`Total client IDs: ${allIds.length}`);

    logger.info(`── Step 3: Processing clients one-by-one ──`);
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
             WHERE id=$9`,
            [fullName, phone, ycc.email||null, ycc.birth_date||null, JSON.stringify(ycc),
             totalSpent, visitsCount, lastVisitAt, ex.id]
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

        if (salon.yclients_card_type_id && dbClientId) {
          try {
            const cards = await ycGetClientCards(salon, ycc.id);
            const card = cards.find(c => c.type?.id === salon.yclients_card_type_id
                                      || String(c.type?.id) === String(salon.yclients_card_type_id));
            if (card) {
              const cardBalance = parseFloat(card.balance || 0);
              const paidAmount  = parseFloat(card.paid_amount || card.sold_amount || totalSpent || 0);
              await db.query(
                `UPDATE clients SET yclients_card_id=$1, yclients_card_number=$2, updated_at=NOW() WHERE id=$3`,
                [card.id, card.number || card.loyalty_card_number || null, dbClientId]
              );
              // Без BONUS_LEDGER_PRIMARY — обе колонки = карта (как было); с ним — только показание.
              await bonusLedger.setCardReading(dbClientId, cardBalance);
              if (settings?.levels && paidAmount > 0) {
                const lvl = getLevel(paidAmount, settings.levels);
                await db.query('UPDATE clients SET loyalty_level=$1 WHERE id=$2', [lvl.key, dbClientId]);
              }
            }
          } catch (cardErr) { /* not critical */ }
        }

        const clientRecords = recordsByClient[ycc.id] || [];
        let clientRecs = 0, clientBonus = 0;

        for (const ycr of clientRecords) {
          const recCost = getRecordCost(ycr);
          const up = await upsertRecordFromYc(salon.id, ycr, dbClientId || null, 'sync');
          if (!up) continue;
          const { id: recId, status, inserted, prev } = up;
          if (inserted) clientRecs++;
          if (status === 'completed' && (inserted || !prev.bonus_processed)
              && dbClientId && settings && recCost > 0) {
            clientBonus += await processCompletedRecord(recId, dbClientId, ycr, salon.id, settings);
          }
          if (!inserted && status === 'cancelled' && prev.bonus_processed && dbClientId) {
            await cancelRecordBonuses(recId, dbClientId, salon.id);
          }
        }

        rs += clientRecs;
        ba += clientBonus;

        if (dbClientId) await linkCardTransactionsToRecords(dbClientId);

        retryCount = 0;
        if (cs % 25 === 0 || clientRecs > 0 || clientBonus > 0) {
          logger.info(`${cs}/${allIds.length} ${fullName}: records=${clientRecs} bonus=${clientBonus} (total: r=${rs} b=${ba})`);
        }

      } catch (e) {
        const msg = e.message || '';
        if (msg.includes('429')) {
          logger.warn(`429 rate limit, waiting 10s...`);
          await sleep(10000);
          if (retryCount < MAX_RETRIES) { retryCount++; idx--; } else { retryCount = 0; logger.warn(`Max retries for ${ycClientId}, skipping`); }
        } else if (msg.includes('socket hang up') || msg.includes('ECONNRESET')
                || msg.includes('ETIMEDOUT') || msg.includes('ECONNREFUSED')) {
          logger.warn(`Network error for ${ycClientId}: ${msg}, retrying in 5s...`);
          await sleep(5000);
          if (retryCount < MAX_RETRIES) { retryCount++; idx--; } else { retryCount = 0; logger.warn(`Max retries for ${ycClientId}, skipping`); }
        } else {
          retryCount = 0;
          logger.info(`Skip client ${ycClientId}: ${msg}`);
        }
      }
    }

    if (orphanRecords.length > 0) {
      logger.info(`Processing ${orphanRecords.length} orphan records (no client)...`);
      for (const ycr of orphanRecords) {
        const up = await upsertRecordFromYc(salon.id, ycr, null, 'sync');
        if (up?.inserted) rs++;
      }
    }

    logger.info('Updating last_visit_at from records...');
    await refreshLastVisitAt(salon.id);

    await db.query(
      `UPDATE sync_logs SET status='success',clients_synced=$1,records_synced=$2,
       bonuses_accrued=$3,new_clients=$4,finished_at=NOW() WHERE id=$5`,
      [cs, rs, ba, nc, log.id]
    );
    logger.info(`✓ Done: clients=${cs} records=${rs} bonuses=${ba} new=${nc}`);
    return { ok: true, clientsSynced: cs, recordsSynced: rs, bonusesAccrued: ba, newClients: nc };

  } catch (e) {
    await db.query(
      `UPDATE sync_logs SET status='error',error_message=$1,finished_at=NOW() WHERE id=$2`,
      [e.message, log.id]
    );
    throw e;
  }
}

async function claimRecordProcessing(salonId, ycRecordId, clientId) {
  const r = await db.query(
    `INSERT INTO finances_log (salon_id, yclients_record_id, client_id, event_status, cashback_amount, processed)
     VALUES ($1, $2, $3, 'create', -1, FALSE)
     ON CONFLICT (yclients_record_id) DO NOTHING`,
    [salonId, ycRecordId, clientId]
  );
  return r.rowCount === 1;
}

async function popCashbackAmount(ycRecordId) {
  const r = await db.query(
    `DELETE FROM finances_log WHERE yclients_record_id=$1 RETURNING cashback_amount, client_id, salon_id`,
    [ycRecordId]
  );
  if (!r.rows.length) return null;
  return r.rows[0];
}

async function getCashbackByRecord(ycRecordId) {
  return db.oneOrNone(`SELECT cashback_amount FROM finances_log WHERE yclients_record_id=$1`, [ycRecordId]);
}

async function revertCashback(ycRecordId, salon, clientYcId) {
  const popped = await popCashbackAmount(ycRecordId);
  if (!popped) { logger.info(`nothing to revert for record=${ycRecordId}`); return; }
  const cashbackAmount = parseFloat(popped.cashback_amount);
  if (cashbackAmount <= 0) { logger.info(`skip revert record=${ycRecordId} amount=${cashbackAmount}`); return; }

  const client = await db.oneOrNone(
    'SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
    [salon.id, clientYcId]
  );
  if (!client) { logger.info(`client not found yclients_id=${clientYcId}`); return; }

  const deduct = Math.min(cashbackAmount, parseFloat(client.bonus_balance || 0));
  if (client.yclients_card_id && deduct > 0) {
    try {
      await ycAccrueCard(salon, client.yclients_card_id, -deduct,
        `Отмена кэшбэка по записи #${ycRecordId}`);
      await bonusLedger.bumpCardReading(client.id, -deduct).catch(e => logger.warn(`card reading bump: ${e.message}`));
    } catch (e) { logger.error(`Revert card deduct error: ${e.message}`); }
  }

  await db.query(
    'UPDATE clients SET bonus_balance=GREATEST(0,bonus_balance-$1),updated_at=NOW() WHERE id=$2',
    [deduct, client.id]
  );

  const dbRecord = await db.oneOrNone('SELECT id FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
  await trackLct(await db.query(
    `INSERT INTO loyalty_card_transactions
       (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
     VALUES ($1,$2,(SELECT yclients_card_id FROM clients WHERE id=$3),'redemption',$4,$5,$6,$7,NOW(),NOW()) RETURNING *`,
    [salon.id, client.id, client.id, -deduct,
     Math.max(0, client.bonus_balance - deduct),
     `Отмена кэшбэка за визит #${ycRecordId}`,
     dbRecord?.id || ycRecordId]
  ), { origin: 'loyalpro' });
  logger.info(`reverted ${deduct} for client ${client.name}, record #${ycRecordId}`);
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
     WHERE id=$6`,
    [card.id, cardNumber, paidAmount, visitsCount, level?.key || client.loyalty_level, client.id]
  );
  // Без BONUS_LEDGER_PRIMARY: bonus_balance = yclients_card_balance = карта (прежнее правило,
  // ::numeric внутри). С флагом — только показание, баланс из журнала (входящий остаток при первом чтении).
  return bonusLedger.setCardReading(client.id, cardBalance);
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

  if (!ycRecordId || !clientYcId) return;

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
    catch (_) { logger.warn(`client identity refresh failed salon=${salon.id}`); }
  }

  let record = await db.oneOrNone('SELECT * FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
  const previousClientId = record?.client_id;
  if (!record) {
    record = await db.one(
      `INSERT INTO records
         (salon_id,yclients_record_id,client_id,yclients_client_id,
          visit_date,visit_datetime,amount,services,staff,status,source,raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'webhook',$11) RETURNING *`,
      [salon.id, ycRecordId, client?.id||null, clientYcId,
       String(data.date||'').split(' ')[0]||null, data.date||null,
       getRecordCost(data), JSON.stringify(data.services||[]),
       JSON.stringify(data.staff||[]), recStatus, JSON.stringify(data)]
    );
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
    await revertCashback(ycRecordId, salon, clientYcId);
    return;
  }

  if (data.paid_full !== 1 || (data.attendance !== 1 && data.attendance !== 2)) {
    logger.info(`skip accrual record=${ycRecordId} paid_full=${data.paid_full} attendance=${data.attendance}`);
    return;
  }

  const claimed = await claimRecordProcessing(salon.id, ycRecordId, client?.id);
  if (!claimed) {
    // Record already processed — on update events re-check if discount appeared and revert cashback if needed
    const existing = await getCashbackByRecord(ycRecordId);
    const alreadyGiven = parseFloat(existing?.cashback_amount || 0);
    if (alreadyGiven > 0) {
      let services = data.services || [];
      if (!services.length) {
        try {
          const ycRecord = await ycGet(salon, `/record/${salon.yclients_company_id}/${ycRecordId}`);
          services = ycRecord.services || [];
        } catch(e) { /* ignore */ }
      }
      const hasDiscountNow = services.some(s => parseFloat(s.discount||0) > 0 || parseFloat(s.cost_to_pay ?? s.cost ?? 0) < parseFloat(s.cost||0));
      const hasRedemption = await db.oneOrNone(
        `SELECT 1 FROM loyalty_card_transactions
         WHERE client_id=$1 AND amount<0
         AND (record_id=$2 OR (record_id IS NULL AND $3::date IS NOT NULL AND txn_date::date=$3::date))
         LIMIT 1`,
        [client?.id, record?.id, String(data.date || '').split(' ')[0] || null]
      );
      if (hasDiscountNow || hasRedemption) {
        logger.info(`update detected discount/redemption — reverting cashback record=${ycRecordId}`);
        await revertCashback(ycRecordId, salon, clientYcId);
      }
      return;
    } else if (existing && existing.cashback_amount === 0) {
      // Previous attempt denied — delete stale lock so this event can be re-evaluated
      await db.query('DELETE FROM finances_log WHERE yclients_record_id=$1', [ycRecordId]);
      logger.info(`retry: removed stale denial lock for record=${ycRecordId}`);
      // Re-claim so we fall through to accrual logic below
      const reClaimed = await claimRecordProcessing(salon.id, ycRecordId, client?.id);
      if (!reClaimed) { logger.info(`retry claim failed record=${ycRecordId}`); return; }
    } else {
      logger.info(`duplicate record=${ycRecordId} existing_cashback=${existing?.cashback_amount}`);
      return;
    }
  }

  try {
    let services = data.services || [];
    if (!services.length) {
      try {
        const ycRecord = await ycGet(salon, `/record/${salon.yclients_company_id}/${ycRecordId}`);
        services = ycRecord.services || [];
      } catch(e) { logger.info(`ycGet failed: ${e.message}`); }
    }

    // Карты в нашей БД нет — спросить YClients прямо сейчас (см. linkClientCard).
    // Сбой вызова уходит в catch ниже: заявка finances_log освобождается, следующий
    // вебхук по записи повторит попытку — отказ НЕ терминальный.
    let freshlyLinked = false;
    if (!client.yclients_card_id) {
      const linked = await linkClientCard(salon, client, settings);
      if (linked) {
        client = linked;
        freshlyLinked = true;
        logger.info(`record=${ycRecordId} linked card ${client.yclients_card_id} to client ${client.id} on accrual`);
      }
    }

    // Check for redemption: by record_id OR unlinked (record_id IS NULL) on same visit date
    let hasRedemptionTx = await db.oneOrNone(
      `SELECT 1 FROM loyalty_card_transactions
       WHERE client_id=$1 AND amount<0
       AND (record_id=$2 OR (record_id IS NULL AND $3::date IS NOT NULL AND txn_date::date=$3::date))
       LIMIT 1`,
      [client?.id, record?.id, String(data.date || '').split(' ')[0] || null]
    );
    if (!hasRedemptionTx && freshlyLinked) {
      hasRedemptionTx = await visitPaidWithBonuses(salon, ycRecordId, data.visit_id);
      if (hasRedemptionTx) logger.info(`record=${ycRecordId} paid with bonuses per YClients visit/details (freshly linked card)`);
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
      logger.info(`record=${ycRecordId} services unavailable — using record-level cost=${paidAmount}`);
    }

    logger.info(`record=${ycRecordId} hasDiscount=${hasDiscount} hasRedemption=${!!hasRedemptionTx} paidAmount=${paidAmount}`);

    if (hasDiscount || hasRedemptionTx || paidAmount <= 0) {
      await db.query('UPDATE finances_log SET cashback_amount=0,processed=TRUE WHERE yclients_record_id=$1', [ycRecordId]);
      logger.info(`denied record=${ycRecordId} (hasDiscount=${hasDiscount} hasRedemption=${!!hasRedemptionTx} paidAmount=${paidAmount})`);
      return;
    }

    if (settings && settings.bonuses_enabled === false) {
      await db.query('UPDATE finances_log SET cashback_amount=0,processed=FALSE WHERE yclients_record_id=$1', [ycRecordId]);
      logger.info(`bonuses DISABLED — logged only for record=${ycRecordId}`);
      return;
    }

    const level = getLevel(parseFloat(client.total_spent || 0), settings.levels);
    const { pct, bonus: cashback } = calcBonus(paidAmount, services.map(s=>s.id), level, settings.service_cashback);

    if (cashback <= 0) {
      await db.query('UPDATE finances_log SET cashback_amount=0,processed=TRUE WHERE yclients_record_id=$1', [ycRecordId]);
      return;
    }

    if (!client.yclients_card_id) {
      await db.query('UPDATE finances_log SET cashback_amount=0,processed=TRUE WHERE yclients_record_id=$1', [ycRecordId]);
      logger.info(`skip accrual record=${ycRecordId} — client ${client.id} has no loyalty card`);
      return;
    }

    if (client.yclients_card_id && salon.yclients_card_type_id) {
      try {
        await ycAccrueCard(salon, client.yclients_card_id, cashback, `Кэшбэк ${pct}% за визит #${ycRecordId}`);
        await bonusLedger.bumpCardReading(client.id, cashback).catch(e2 => logger.warn(`card reading bump: ${e2.message}`));
      } catch(e) {
        // The real YClients write failed — do NOT fall through to crediting bonus_balance
        // locally, or our DB permanently diverges from the client's actual card (incident
        // 2026-09-16: a swallowed error here left a client 277+305₽ short and, via the FinOp
        // balance-reconciliation path below, caused a phantom "redemption" that then denied
        // her NEXT visit's cashback too). ycAccrueCard has no idempotency key (same caveat as
        // reminders/bonus.js), so we deliberately do NOT auto-retry — a retry risks a real
        // double-credit if the call actually succeeded server-side despite a client-side
        // error/timeout. Terminal-deny instead and surface loudly for manual reconciliation.
        logger.error(`Card accrual error record=${ycRecordId} client=${client.id} cashback=${cashback} — NOT credited locally, needs manual check: ${e.message}`);
        await db.query('UPDATE finances_log SET cashback_amount=0,processed=TRUE WHERE yclients_record_id=$1', [ycRecordId]);
        return;
      }
    }

    // Свежепривязанная карта: linkClientCard уже положил в total_spent card.paid_amount,
    // а он к этому моменту ВКЛЮЧАЕТ текущую оплату (FinOp-вебхуки приходят раньше record
    // update) — прибавлять paidAmount второй раз значило бы удвоить траты и завысить
    // уровень кэшбэка на следующем визите.
    // То же с visits_count: card.visits_count уже считает этот визит.
    const spentDelta = freshlyLinked ? 0 : paidAmount;
    const visitsDelta = freshlyLinked ? 0 : 1;
    await db.query(
      `UPDATE clients SET bonus_balance=bonus_balance+$1, total_spent=total_spent+$2,
       visits_count=visits_count+$6, loyalty_level=$3, last_visit_at=$4, updated_at=NOW() WHERE id=$5`,
      [cashback, spentDelta, level.key, data.date || new Date(), client.id, visitsDelta]
    );

    await trackLct(await db.query(
      `INSERT INTO loyalty_card_transactions
         (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
       VALUES ($1,$2,(SELECT yclients_card_id FROM clients WHERE id=$3),'accrual',$4,$5,$6,$7,NOW(),NOW()) RETURNING *`,
      [salon.id, client.id, client.id, cashback,
       client.bonus_balance + cashback,
       `Кэшбэк ${pct}% за визит #${ycRecordId}`, record.id]
    ), { origin: 'loyalpro' });

    await db.query(
      'UPDATE finances_log SET cashback_amount=$1, cashback_pct=$2, paid_amount=$3, processed=TRUE WHERE yclients_record_id=$4',
      [cashback, pct, paidAmount, ycRecordId]
    );

    // Mark record as bonus_processed so runSync doesn't accrue cashback a second time
    await db.query(
      'UPDATE records SET bonus_processed=TRUE, bonus_accrued=$1, cashback_pct=$2 WHERE salon_id=$3 AND yclients_record_id=$4',
      [cashback, pct, salon.id, ycRecordId]
    );

    logger.info(`Accrued ${cashback} (${pct}%) for client ${client.name}, record #${ycRecordId}`);

  } catch(e) {
    await db.query('DELETE FROM finances_log WHERE yclients_record_id=$1 AND cashback_amount=-1', [ycRecordId]);
    throw e;
  }
}

// Serialize FinOp processing per record to prevent duplicate concurrent webhooks.
// pg_advisory_lock is session-scoped, so it must be held on a single dedicated
// connection for the entire duration of fn() — using db.query (which returns the
// connection to the pool immediately) released the lock before fn even started.
async function withRecordLock(ycRecordId, fn) {
  const lockId = Math.abs(parseInt(ycRecordId) % 2147483647);
  const lockClient = await pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [lockId]);
    try {
      return await fn();
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [lockId]);
    }
  } finally {
    lockClient.release();
  }
}

async function processFinancesOperation(payload, salon, { skipRevenueMirror = false } = {}) {
  // Revenue recording: runs for ALL events (including deposits that have no record_id).
  // Wrapped in catch so a revenue write failure never breaks cashback processing.
  if (!skipRevenueMirror) await recordRevenueOperation(payload, salon, 'webhook').catch(e =>
    logger.warn(`recordRevenueOperation failed: ${e.message}`)
  );

  const data = payload.data || {};
  const ycRecordId = data.record_id || data.record?.id;
  const clientYcId = data.client?.id;
  if (!ycRecordId || !clientYcId) return;
  return withRecordLock(ycRecordId, () => _processFinancesOperationLocked(payload, salon));
}

async function _processFinancesOperationLocked(payload, salon) {
  const status = payload.status;
  const data = payload.data || {};
  const ycRecordId = data.record_id || data.record?.id;
  const clientYcId = data.client?.id;

  logger.info(`FinOp status=${status} clientYcId=${clientYcId} ycRecordId=${ycRecordId}`);

  if (status === 'delete') {
    const existingLog = await db.oneOrNone(
      'SELECT id FROM finances_log WHERE yclients_record_id=$1',
      [ycRecordId]
    );
    if (existingLog) {
      await revertCashback(ycRecordId, salon, clientYcId);
      return;
    }
    // No cashback in our system — sync card balance only
    const client = await db.oneOrNone(
      'SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
      [salon.id, clientYcId]
    );
    if (!client || !client.yclients_card_id) return;
    try {
      const cards = await ycGetClientCards(salon, clientYcId);
      const card = cards.find(c => String(c.id) === String(client.yclients_card_id));
      if (!card) return;
      const newBalance = parseFloat(card.balance || 0);
      // BONUS_LEDGER_PRIMARY: база — показание карты (bonus_balance включает очередь журнала).
      const oldBalance = bonusLedger.cardBase(client);
      const delta = newBalance - oldBalance;
      logger.info(`FinOp delete: card balance old=${oldBalance} new=${newBalance} delta=${delta}`);
      if (Math.abs(delta) < 1) return;
      // Deduplication: skip if we already recorded this exact balance sync
      const existingTxn = await db.oneOrNone(
        `SELECT id FROM loyalty_card_transactions WHERE client_id=$1 AND record_id=(SELECT id FROM records WHERE salon_id=$2 AND yclients_record_id=$3 LIMIT 1) AND ABS(amount-$4)<0.01`,
        [client.id, salon.id, ycRecordId, delta]
      );
      if (existingTxn) { logger.info(`FinOp delete: duplicate sync skipped`); return; }
      await bonusLedger.setCardReading(client.id, newBalance, { openingFirst: true });
      const dbRecord = await db.oneOrNone('SELECT id FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);
      const txnType = delta >= 0 ? 'accrual' : 'redemption';
      await trackLct(await db.query(
        `INSERT INTO loyalty_card_transactions
           (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW()) RETURNING *`,
        [salon.id, client.id, client.yclients_card_id, txnType, delta, newBalance,
         delta > 0 ? `Возврат бонусов при отмене оплаты визита #${ycRecordId}` : `Списание бонусов при отмене визита #${ycRecordId}`,
         dbRecord?.id || null]
      ), { origin: 'yclients' });
      logger.info(`FinOp delete: synced balance ${oldBalance} → ${newBalance} for client ${client.name}`);
    } catch(e) { logger.error(`FinOp delete: card sync error: ${e.message}`); }
    return;
  }

  if (status === 'create') {
    const client = await db.oneOrNone(
      'SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
      [salon.id, clientYcId]
    );
    if (!client || !client.yclients_card_id) { logger.info(`FinOp create: no client or card`); return; }
    try {
      const cards = await ycGetClientCards(salon, clientYcId);
      const card = cards.find(c => String(c.id) === String(client.yclients_card_id));
      if (!card) { logger.info(`FinOp create: card not found`); return; }
      const newBalance = parseFloat(card.balance || 0);
      // BONUS_LEDGER_PRIMARY: база — показание карты (bonus_balance включает очередь журнала).
      const oldBalance = bonusLedger.cardBase(client);
      const delta = newBalance - oldBalance;
      logger.info(`FinOp create: card balance old=${oldBalance} new=${newBalance} delta=${delta}`);
      if (Math.abs(delta) < 1) { logger.info(`FinOp create: balance unchanged, skip`); return; }

      const dbRecord = await db.oneOrNone('SELECT id, raw_payload FROM records WHERE salon_id=$1 AND yclients_record_id=$2', [salon.id, ycRecordId]);

      if (delta > 0) {
        // Fix: parse raw_payload (stored as TEXT) before accessing .services
        let rawParsed = {};
        if (dbRecord?.raw_payload) {
          try { rawParsed = typeof dbRecord.raw_payload === 'string' ? JSON.parse(dbRecord.raw_payload) : (dbRecord.raw_payload || {}); } catch {}
        }
        const services = rawParsed.services || [];
        const hasDiscount = services.some(s => parseFloat(s.discount || 0) > 0 || parseFloat(s.cost_to_pay ?? s.cost ?? 0) < parseFloat(s.cost || 0));
        if (hasDiscount) {
          logger.info(`FinOp create: record=${ycRecordId} has manual discount — skipping accrual sync (delta=${delta})`);
          return;
        }

        // Skip if processRecordEvent already handled this record
        const alreadyProcessed = await db.oneOrNone(
          'SELECT id FROM finances_log WHERE yclients_record_id=$1 AND cashback_amount > 0',
          [ycRecordId]
        );
        if (alreadyProcessed) {
          logger.info(`FinOp create: record=${ycRecordId} already processed by record webhook — syncing balance only`);
          await bonusLedger.setCardReading(client.id, newBalance, { openingFirst: true });
          return;
        }

        // Deduplication: skip if identical accrual transaction already exists (concurrent duplicate webhook)
        const existingAccrual = await db.oneOrNone(
          `SELECT id FROM loyalty_card_transactions WHERE client_id=$1 AND type='accrual' AND ABS(amount-$2)<0.01
           AND (record_id=$3 OR record_id=$4::text) AND created_at > NOW()-INTERVAL '30 seconds'`,
          [client.id, delta, dbRecord?.id || null, String(ycRecordId)]
        );
        if (existingAccrual) {
          logger.info(`FinOp create: duplicate accrual for record=${ycRecordId} — skipped`);
          return;
        }
      }

      if (delta < 0) {
        // Deduplication: skip if redemption transaction already recorded
        const existingRedemption = await db.oneOrNone(
          `SELECT id FROM loyalty_card_transactions WHERE client_id=$1 AND title=$2`,
          [client.id, `Списание бонусов при оплате визита #${ycRecordId}`]
        );
        if (existingRedemption) {
          logger.info(`FinOp create: redemption for record=${ycRecordId} already processed — syncing balance only`);
          await bonusLedger.setCardReading(client.id, newBalance, { openingFirst: true });
          return;
        }
      }

      await bonusLedger.setCardReading(client.id, newBalance, { openingFirst: true });
      const txnType = delta >= 0 ? 'accrual' : 'redemption';
      await trackLct(await db.query(
        `INSERT INTO loyalty_card_transactions
           (salon_id,client_id,yclients_card_id,type,amount,balance_after,title,record_id,txn_date,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW()) RETURNING *`,
        [salon.id, client.id, client.yclients_card_id, txnType, delta, newBalance,
         delta < 0 ? `Списание бонусов при оплате визита #${ycRecordId}` : `Начисление бонусов (YClients) #${ycRecordId}`,
         dbRecord?.id || null]
      ), { origin: 'yclients' });
      if (delta < 0) {
        // This redemption row is about to feed hasRedemptionTx and can deny this SAME
        // record's own cashback (incident 2026-09-16: a stale local balance — caused by
        // an earlier silently-failed ycAccrueCard — got misread here as "client paid with
        // bonuses" and blocked a legitimate accrual). We can't reliably tell a genuine
        // checkout redemption apart from balance drift from the data YClients sends us, so
        // log loudly instead of silently trusting it — this is what let the incident go
        // unnoticed for a month.
        logger.warn(`FinOp create: recorded redemption ${delta} for record=${ycRecordId} client=${client.id} — will deny this record's own cashback if not yet decided; verify against real card history if unexpected`);
      }
      logger.info(`FinOp create: synced balance ${oldBalance} → ${newBalance} for client ${client.name}`);

      // Fix Bug 2: if client paid with bonuses (delta<0), revert any prior cashback accrual for this record
      if (delta < 0) {
        const existingCashback = await db.oneOrNone(
          'SELECT cashback_amount FROM finances_log WHERE yclients_record_id=$1 AND cashback_amount > 0',
          [ycRecordId]
        );
        if (existingCashback) {
          logger.info(`FinOp create delta<0: reverting prior cashback for record=${ycRecordId}`);
          await revertCashback(ycRecordId, salon, clientYcId);
        }
      }
    } catch(e) { logger.error(`FinOp create: card sync error: ${e.message}`); }
    return;
  }

  logger.info(`FinOp status=${status} — ignored`);
}

module.exports = {
  sleep,
  getLoyaltySettings, getLevel, calcBonus, getRecordCost, getRecordStatus,
  processCompletedRecord, cancelRecordBonuses,
  runSync, RECORDS_LIMIT_WAIT_MS,
  upsertRecordFromYc, keepTechnicalBreak, refreshLastVisitAt, linkCardTransactionsToRecords,
  claimRecordProcessing, popCashbackAmount, getCashbackByRecord, revertCashback,
  linkClientCard, visitPaidWithBonuses,
  processRecordEvent, processFinancesOperation,
};
