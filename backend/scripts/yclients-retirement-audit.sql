-- Read-only. Bind the salon ID from trusted operations context.
-- Compare the same salon before/after switching, without exporting any identities.
SELECT
  (SELECT count(*) FROM clients WHERE salon_id=$1) AS profiles,
  (SELECT sum(bonus_balance) FROM clients WHERE salon_id=$1) AS base_bonuses,
  (SELECT count(*) FROM records WHERE salon_id=$1) AS historic_records,
  (SELECT count(*) FROM journal_outbox WHERE salon_id=$1 AND overlay->>'kind'='create'
    AND overlay->>'localVisit'='true' AND status<>'cancelled') AS local_creates,
  (SELECT count(*) FROM journal_outbox WHERE salon_id=$1 AND status IN ('queued','running','failed')
    AND overlay->>'localVisit' IS DISTINCT FROM 'true') AS legacy_packages,
  (SELECT count(*) FROM home_care_prescriptions WHERE salon_id=$1) AS sheets,
  (SELECT count(*) FROM home_care_prescriptions p LEFT JOIN clients c
    ON c.id=p.client_id AND c.salon_id=p.salon_id
    WHERE p.salon_id=$1 AND p.client_id IS NOT NULL AND c.id IS NULL) AS missing_clients,
  (SELECT count(*) FROM webhook_work WHERE salon_id=$1 AND state<>'done') AS held_events,
  (SELECT count(*) FROM cashback_operations WHERE salon_id=$1
    AND state NOT IN ('confirmed','rejected')) AS unresolved_rewards,
  (SELECT count(*) FROM stock_movements WHERE salon_id=$1) AS movements,
  (SELECT sum(qty_base) FROM stock_movements WHERE salon_id=$1) AS movement_checksum,
  (SELECT sum(amount) FROM finance_operations WHERE salon_id=$1 AND status='confirmed'
    AND method='bonus') AS bonus_postings,
  (SELECT sum(amount) FROM finance_operations WHERE salon_id=$1 AND status='confirmed'
    AND method IN ('cash','card')) AS payment_postings
