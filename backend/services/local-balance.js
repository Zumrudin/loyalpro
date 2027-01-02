'use strict';

// With an opening entry the primary ledger already includes local payments.
// bonus_balance is an integer. Retain only the rounding difference from the
// last local card snapshot so later integer adjustments remain authoritative.
const movements = `
  CASE WHEN clients.yclients_card_id IS NULL THEN 0
       ELSE COALESCE(clients.yclients_card_balance - round(clients.yclients_card_balance),0) END
  + (SELECT COALESCE(SUM(f.amount),0) FROM finance_operations f
    JOIN journal_outbox o ON o.id=f.outbox_id AND o.salon_id=f.salon_id
    WHERE f.salon_id=clients.salon_id AND f.client_id=clients.id AND f.method='bonus'
      AND f.status='confirmed' AND o.overlay->>'localVisit'='true') AS local_bonus_delta,
  EXISTS (SELECT 1 FROM finance_operations o WHERE o.salon_id=clients.salon_id
    AND o.client_id=clients.id AND o.kind='bonus_opening') AS ledger_open,
  EXISTS (SELECT 1 FROM cashback_operations co WHERE co.salon_id=clients.salon_id
    AND co.client_id=clients.id AND co.state IN ('pending','sending','external_confirmed','unknown','review')) AS unresolved`;

function balance(row) {
  if (!row || row.bonus_balance == null || row.unresolved) return null;
  const primary = row.ledger_open && require('./bonus-ledger').isPrimary();
  const amount = Number(row.bonus_balance) + (primary ? 0 : Number(row.local_bonus_delta ?? 0));
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) / 100 : null;
}

const columns = 'bonus_balance,' + movements;
function present(row) {
  row.bonus_balance = balance(row);
  row.yclients_card_balance = row.bonus_balance;
  delete row.local_bonus_delta;
  delete row.ledger_open;
  delete row.unresolved;
  return row;
}
module.exports = {columns, movements, balance, present};
