// backend/services/cert-amount.js
'use strict';

// Сумма по локально учтённым операциям.
async function sumServicePaymentsForYear({ db, salonId, clientId, year }) {
  if (!clientId) return 0;

  const row = await db.one(
    `SELECT COALESCE(SUM(amount),0) AS total FROM (
       SELECT amount FROM revenue_operations
        WHERE salon_id=$1 AND client_id=$2 AND category='services'
          AND EXTRACT(YEAR FROM operation_date)=$3
       UNION ALL
       SELECT f.amount FROM finance_operations f
         JOIN journal_outbox o ON o.salon_id=f.salon_id AND o.id=f.outbox_id
        WHERE f.salon_id=$1 AND f.client_id=$2 AND f.status='confirmed'
          AND f.origin='journal' AND f.revenue_operation_id IS NULL
          AND o.overlay->>'localVisit'='true' AND f.method IN ('cash','card')
          AND f.kind IN ('visit_payment','payment_reversal')
          AND EXTRACT(YEAR FROM f.op_date)=$3
     ) payments`,
    [salonId, clientId, year]);
  return Number(row.total) || 0;
}

// Кэш сумм для списка заявок: живой расчёт дорогой, а список открывают часто.
// Генерация/предзаполнение справки кэш НЕ используют — там всегда свежий расчёт.
const _amtCache = new Map(); // key 'salon:client:year' → { at, val }
const AMT_TTL_MS = 5 * 60 * 1000;
async function sumServicePaymentsCached(args) {
  const key = `${args.salonId}:${args.clientId}:${args.year}`;
  const now = Date.now();
  const hit = _amtCache.get(key);
  if (hit && now - hit.at < AMT_TTL_MS) return hit.val;
  const val = await sumServicePaymentsForYear(args);
  _amtCache.set(key, { at: now, val });
  return val;
}

module.exports = { sumServicePaymentsForYear, sumServicePaymentsCached };
