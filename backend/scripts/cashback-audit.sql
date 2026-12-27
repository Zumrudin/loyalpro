-- Read-only. Bind $1 to one server-selected salon. Results contain aggregates only.
-- A legacy row without a matching cycle is a review candidate, not proof of a loss.
WITH postings AS (
  SELECT o.kind, o.state, o.amount, o.reversal_requested, o.source_amount,
         (r.id IS NULL OR t.record_id IS DISTINCT FROM r.id
          OR t.client_id IS DISTINCT FROM o.client_id OR t.amount IS DISTINCT FROM o.amount
          OR f.client_id IS DISTINCT FROM o.client_id OR f.amount IS DISTINCT FROM o.amount
          OR f.method IS DISTINCT FROM 'bonus' OR f.status IS DISTINCT FROM 'confirmed'
          OR f.yclients_record_id IS DISTINCT FROM o.yclients_record_id) AS mismatch
    FROM cashback_operations o
    LEFT JOIN records r ON r.salon_id=o.salon_id AND r.yclients_record_id=o.yclients_record_id
    LEFT JOIN loyalty_card_transactions t ON t.salon_id=o.salon_id AND t.id=o.loyalty_txn_id
    LEFT JOIN finance_operations f ON f.salon_id=o.salon_id AND f.loyalty_txn_id=o.loyalty_txn_id
   WHERE o.salon_id=$1
), balances AS (
  SELECT c.bonus_balance, c.yclients_card_balance, SUM(f.amount) AS ledger_total,
         COALESCE(SUM(f.amount) FILTER (WHERE f.status='confirmed'), 0) AS confirmed_total
    FROM clients c JOIN finance_operations f ON f.salon_id=c.salon_id AND f.client_id=c.id
   WHERE c.salon_id=$1 AND f.method='bonus' AND f.status IN ('confirmed','sending','queued')
   GROUP BY c.id, c.bonus_balance, c.yclients_card_balance
  HAVING BOOL_OR(f.kind='bonus_opening')
), legacy AS (
  SELECT 1 FROM finances_log l
   WHERE l.salon_id=$1
     AND (NOT l.processed OR l.cashback_amount<>0 OR l.event_status='backfill_claim')
     AND NOT EXISTS (
       SELECT 1 FROM cashback_operations o WHERE o.salon_id=l.salon_id
         AND o.yclients_record_id=l.yclients_record_id AND o.kind='accrual' AND o.cycle=1
         AND o.state='confirmed' AND o.client_id=l.client_id AND o.amount=l.cashback_amount
     )
)
SELECT COUNT(*) FILTER (WHERE state='confirmed' AND kind='accrual') AS accruals,
       COUNT(*) FILTER (WHERE state='confirmed' AND kind='reversal') AS reversals,
       COALESCE(SUM(amount) FILTER (WHERE state='confirmed'), 0) AS net,
       COUNT(*) FILTER (WHERE state='confirmed' AND mismatch) AS posting_mismatches,
       COUNT(*) FILTER (WHERE state='confirmed' AND kind='reversal' AND -amount<source_amount) AS partial_reversals,
       COUNT(*) FILTER (WHERE state NOT IN ('confirmed','rejected') OR reversal_requested) AS unresolved,
       (SELECT COUNT(*) FROM balances) AS balances_checked,
       (SELECT COUNT(*) FROM balances WHERE bonus_balance IS DISTINCT FROM ledger_total) AS balance_mismatches,
       (SELECT COUNT(*) FROM balances WHERE yclients_card_balance IS NOT NULL
           AND yclients_card_balance<>confirmed_total) AS card_differences,
       (SELECT COUNT(*) FROM legacy) AS legacy_unmatched,
       (SELECT COUNT(*) FROM records r WHERE r.salon_id=$1 AND r.bonus_accrued>0
           AND NOT EXISTS (SELECT 1 FROM cashback_operations o WHERE o.salon_id=r.salon_id
             AND o.yclients_record_id=r.yclients_record_id AND o.kind='accrual' AND o.state='confirmed'
             AND o.amount=r.bonus_accrued AND o.client_id=r.client_id)) AS unmatched_record_accruals
  FROM postings;
