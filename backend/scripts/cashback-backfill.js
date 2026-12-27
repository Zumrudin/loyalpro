#!/usr/bin/env node
'use strict';
// Доначисление кэшбэка за оплаченные визиты, которые боевой путь не начислил.
//
// Исторические визиты без решения или с открытой нулевой строкой периода
// отключённых бонусов. Как и старые журналы, утилита относится к салону 1.
//
// Запуск (прод, из каталога релиза, под пользователем loyalpro, TZ мск):
//   node scripts/cashback-backfill.js --from 2026-11-03 --to 2026-11-08            (сухой прогон)
//   node scripts/cashback-backfill.js --from … --to … --journal <файл.jsonl> --write  (начисление)
//   --only <id,id>            только эти записи YClients
//   --read-journals <a,b>     журналы прошлых прогонов (по умолчанию — два прогона 2026 года)
//   --enabled-at <ISO>        момент включения bonuses_enabled (по умолчанию — момент запуска)
//   --levels '<json>'         уровни вместо loyalty_settings.levels
//
// Правила начисления строже боевого кода: paid_full=1 и attendance 1|2; ни одной услуги со
// скидкой (discount>0 или cost_to_pay<cost); цена ниже прайса (first_cost>cost) — в ручной
// разбор (решение владельца 04.11); оплата бонусами по YClients /visit/details
// (is_loyalty_withdraw) — отказ; только карта типа салона; уровень — по тратам ДО визита.
// Комментарий транзакции — как у боевого начисления: «Кэшбэк N% за визит #<record>».
//
// Перед вызовом CRM используется та же защита, что и у живых событий.
// Журнал без подтверждения требует ручной сверки. В нём нет карточек и ответов CRM.
const path = require('path');
const B = path.resolve(__dirname, '..');
process.chdir(B);
require('dotenv').config({ path: path.join(B, '.env') });
const fs = require('fs');
const { db } = require('../db');
const yc = require('../services/yclients');
const cashback = require('../services/cashback-operations');
const { getLevel, upsertRecordFromYc, linkClientCard, denyCashback } = require('../services/loyalty');
const { upsertClientFromYc } = require('../services/client-upsert');

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const FROM = arg('--from', null);
const TO = arg('--to', null);
const WRITE = args.includes('--write');
const ONLY = arg('--only', '') ? new Set(arg('--only').split(',').map(String)) : null;
const JOURNAL = arg('--journal', null);
const DEFAULT_OLD_JOURNALS = [
  '/srv/loyalpro/restore/cashback-backfill-20261104.jsonl',
  '/srv/loyalpro/restore/cashback-backfill-20261108.jsonl',
].join(',');
const READ_JOURNALS = [JOURNAL, ...arg('--read-journals', DEFAULT_OLD_JOURNALS).split(',')]
  .map(s => (s || '').trim()).filter(Boolean);
// Строка finances_log processed=FALSE, cashback 0, созданная РАНЬШЕ этого момента, — след
// «bonuses DISABLED»: боевой путь её больше не трогает (повторный вебхук уходит в duplicate).
// Живая заявка боевого пути выглядит иначе (cashback_amount=-1) и не трогается никогда.
const ENABLED_AT = arg('--enabled-at', new Date().toISOString());

if (!FROM || !TO) { console.error('нужны --from YYYY-MM-DD и --to YYYY-MM-DD'); process.exit(2); }
if (WRITE && !JOURNAL) { console.error('для --write нужен --journal <файл.jsonl>'); process.exit(2); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

function readJournals() {
  const m = new Map();
  for (const file of READ_JOURNALS) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const j = JSON.parse(line);
      if (j.salon_id != null && Number(j.salon_id) !== 1) continue;
      if (!m.has(String(j.record))) m.set(String(j.record), new Set());
      m.get(String(j.record)).add(j.stage);
    }
  }
  return m;
}
function journal(o) { fs.appendFileSync(JOURNAL, JSON.stringify({ ts: new Date().toISOString(), salon_id: 1, ...o }) + '\n', { mode: 0o600 }); }

async function fetchRecords(salon) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const part = await yc.ycGet(salon, `/records/${salon.yclients_company_id}`,
      { start_date: FROM, end_date: TO, count: 200, page });
    out.push(...part);
    if (part.length < 200) break;
    await sleep(400);
  }
  return out;
}

function evalServices(services) {
  let paid = 0; const flags = [];
  for (const s of services) {
    const cost = num(s.cost), pay = num(s.cost_to_pay ?? s.cost), disc = num(s.discount), first = num(s.first_cost);
    if (disc > 0 || pay < cost) flags.push('discount');
    else if (first > cost + 0.009) flags.push('price_below_list');
    paid += pay;
  }
  return { paid, flags };
}

(async () => {
  const salon = await db.one('SELECT * FROM salons WHERE id=1');
  const ls = await db.oneOrNone('SELECT levels FROM loyalty_settings WHERE salon_id=$1', [salon.id]);
  let LEVELS = typeof ls?.levels === 'string' ? JSON.parse(ls.levels) : ls?.levels;
  if (arg('--levels')) LEVELS = JSON.parse(arg('--levels'));
  if (!Array.isArray(LEVELS) || !LEVELS.length) throw new Error('уровни не настроены');
  console.log('УРОВНИ', LEVELS.map(l => `${l.key} от ${l.minSpent} → ${l.cashback}%`).join('; '));
  console.log('ПЕРИОД', FROM, '…', TO, WRITE ? '(WRITE)' : '(сухой прогон)',
    'enabled_at', ENABLED_AT);

  const done = readJournals();
  const recs = await fetchRecords(salon);
  const rows = [];
  // Все оплаты клиента внутри окна (и начисляемые, и отклонённые) — уровень по тратам ДО визита.
  const paidByClient = new Map();

  for (const r of recs) {
    const inScope = !ONLY || ONLY.has(String(r.id));
    if (r.deleted) { if (inScope) rows.push({ record: r.id, date: r.date, verdict: 'skip_deleted' }); continue; }
    const paidOk = r.paid_full === 1 && (r.attendance === 1 || r.attendance === 2);
    if (!paidOk) {
      if (inScope) rows.push({ record: r.id, verdict: 'skip_not_paid' });
      continue;
    }
    let services = r.services || [];
    if (!services.length) { services = (await yc.ycGet(salon, `/record/${salon.yclients_company_id}/${r.id}`)).services || []; await sleep(300); }
    const { paid, flags } = evalServices(services);
    if (paid > 0) {
      const k = String(r.client?.id);
      paidByClient.set(k, [...(paidByClient.get(k) || []), { date: r.date, paid, id: r.id }]);
    }
    if (!inScope) continue;

    const row = { record: r.id, date: r.date, client_yc: r.client?.id, paid };
    rows.push(row);

    if (!row.client_yc) { row.verdict = 'MANUAL_no_client'; continue; }
    const existing = await db.oneOrNone(
      `SELECT state FROM cashback_operations WHERE salon_id=$1 AND yclients_record_id=$2
         ORDER BY cycle DESC,kind DESC LIMIT 1`, [salon.id, r.id]);
    if (existing) { row.verdict = existing.state === 'confirmed' ? 'skip_decided' : 'MANUAL_operation'; continue; }
    const fl = await db.oneOrNone(
      `SELECT event_status, processed, cashback_amount::float8 AS cb, created_at
         FROM finances_log WHERE salon_id=$1 AND yclients_record_id=$2`, [salon.id, r.id]);
    if (fl && fl.cb > 0) { row.verdict = 'skip_already_in_db'; continue; }
    if (fl && fl.processed) { row.verdict = 'skip_decided'; continue; }
    if (fl && fl.cb < 0) { row.verdict = 'MANUAL_live_claim'; continue; }
    if (fl && new Date(fl.created_at) >= new Date(ENABLED_AT)) { row.verdict = 'MANUAL_after_enable'; continue; }
    if (fl && (fl.cb !== 0 || fl.event_status !== 'create')) { row.verdict = 'MANUAL_legacy'; continue; }
    const st = done.get(String(r.id));
    if (st?.has('accrued')) { row.verdict = 'skip_already_accrued'; continue; }
    if (st?.has('intent')) { row.verdict = 'MANUAL_intent_without_result'; continue; }

    if (flags.includes('discount')) { row.verdict = 'deny_discount'; continue; }
    if (paid <= 0) { row.verdict = 'deny_zero_paid'; continue; }
    if (flags.length) { row.verdict = 'deny_price_below_list'; continue; }

    if (!r.visit_id) throw new Error(`visit_id нет у записи ${r.id}`);
    const det = await yc.ycGet(salon, `/visit/details/${salon.yclients_company_id}/${r.id}/${r.visit_id}`);
    await sleep(300);
    const withdraw = (det?.loyalty_transactions || []).filter(t => t.is_loyalty_withdraw === true);
    if (withdraw.length) { row.verdict = 'deny_paid_with_bonuses'; continue; }

    const cards = await yc.ycGetClientCardsStrict(salon, r.client.id);
    await sleep(300);
    const card = cards.find(c => String(c.type?.id) === String(salon.yclients_card_type_id));
    if (!card) { row.verdict = 'skip_no_card'; continue; }
    row.card_id = card.id;

    const ycClient = await yc.ycGet(salon, `/client/${salon.yclients_company_id}/${r.client.id}`);
    await sleep(300);
    if (String(ycClient?.id) !== String(row.client_yc)) { row.verdict = 'MANUAL_client_mismatch'; continue; }
    row.ycClient = ycClient;
    row.spent_now = num(ycClient.spent ?? ycClient.paid);
    row.verdict = 'accrue';
  }

  // Уровень — по тратам ДО визита: из текущих трат вычитаем этот и более поздние оплаты окна.
  for (const row of rows.filter(x => x.verdict === 'accrue')) {
    const later = (paidByClient.get(String(row.client_yc)) || []).filter(v => v.date >= row.date);
    row.spent_before = Math.max(0, row.spent_now - later.reduce((s, v) => s + v.paid, 0));
    const lvl = getLevel(row.spent_before, LEVELS);
    row.pct = lvl.cashback;
    row.cashback = Math.floor(row.paid * row.pct / 100);
  }

  const total = rows.reduce((sum, row) => sum + (row.cashback || 0), 0);
  const counts = rows.reduce((m, r) => (m[r.verdict] = (m[r.verdict] || 0) + 1, m), {});
  console.log('ИТОГО', JSON.stringify(counts), 'к начислению', total, '₽', WRITE ? '(WRITE)' : '(сухой прогон)');
  if (!WRITE) return process.exit(0);

  const settings = { levels: LEVELS };
  let reviews = rows.filter(row => row.verdict.startsWith('MANUAL_')).length;
  for (const row of rows) {
    const accrue = row.verdict === 'accrue' && row.cashback > 0;
    if (!accrue && !/^(deny_|skip_no_card)/.test(row.verdict)) continue;
    const data = recs.find(r => r.id === row.record);
    // Do not overwrite a newer mirror or relink a visit from an old snapshot.
    let rec = await db.oneOrNone(
      'SELECT id,client_id,bonus_processed FROM records WHERE salon_id=$1 AND yclients_record_id=$2',
      [salon.id, row.record]);
    if (rec?.bonus_processed) continue;
    let client = await db.oneOrNone('SELECT * FROM clients WHERE salon_id=$1 AND yclients_client_id=$2',
      [salon.id, row.client_yc]);
    if (rec && rec.client_id !== client?.id) { reviews++; continue; }
    if (accrue && !client) client = await upsertClientFromYc(salon.id, row.ycClient, settings);
    if (!rec) rec = await upsertRecordFromYc(salon.id, data, client?.id, 'backfill');
    if (!rec?.id) { reviews++; continue; }
    if (!accrue) {
      await denyCashback(salon.id, rec.id);
      continue;
    }
    if (!client?.yclients_card_id) client = await linkClientCard(salon, client, settings);
    if (!client || String(client.yclients_card_id) !== String(row.card_id)) { reviews++; continue; }
    journal({ record: row.record, stage: 'intent' });
    let result;
    try {
      result = await cashback.apply(salon, row.record, {
        kind: 'accrual', channel: 'card', data, clientId: client.id, localId: rec.id,
        cardId: row.card_id, amount: row.cashback, pct: row.pct, paid: row.paid, countVisit: false,
        backfillBefore: new Date(ENABLED_AT),
      });
    } catch (_) { /* Preserve the intent even when the outcome is unavailable. */ }
    const confirmed = result?.state === 'confirmed' && result.amount > 0 && !result.reviewRequired;
    journal({ record: row.record, stage: confirmed ? 'accrued' : 'review' });
    if (!confirmed) reviews++;
    await sleep(400);
  }
  console.log('Требуется сверка', reviews);
  process.exit(reviews ? 1 : 0);
})().catch(() => { console.error('cashback_backfill_failed'); process.exit(1); });
