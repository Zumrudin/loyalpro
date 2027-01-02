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
  (SELECT SUM(f.amount) FROM finance_operations f WHERE f.salon_id=clients.salon_id
    AND f.client_id=clients.id AND f.method='bonus' AND f.status IN ('queued','sending','confirmed')) AS ledger_amount,
  EXISTS (SELECT 1 FROM cashback_operations co WHERE co.salon_id=clients.salon_id
    AND co.client_id=clients.id AND co.state IN ('pending','sending','external_confirmed','unknown','review')) AS unresolved`;

function balance(row) {
  if (!row || row.bonus_balance == null || row.unresolved) return null;
  const primary = row.ledger_open && require('./bonus-ledger').isPrimary();
  // The integer client cache rounds fractional payments. Never spend the rounding difference.
  const amount = primary ? Number(row.ledger_amount ?? row.bonus_balance)
    : Number(row.bonus_balance) + Number(row.local_bonus_delta ?? 0);
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) / 100 : null;
}

const columns = 'bonus_balance,' + movements;
function present(row) {
  row.bonus_balance = balance(row);
  row.yclients_card_balance = row.bonus_balance;
  delete row.local_bonus_delta;
  delete row.ledger_open;
  delete row.ledger_amount;
  delete row.unresolved;
  return row;
}
// For filters, reports and messaging queries with the outer alias c.
function sql() {
  const amount = require('./bonus-ledger').isPrimary()
    ? 'CASE WHEN ledger_open THEN ledger_amount ELSE c.bonus_balance + local_bonus_delta END'
    : 'c.bonus_balance + local_bonus_delta';
  return `(SELECT CASE WHEN NOT unresolved AND available>=0 THEN available END
    FROM (SELECT ${amount} AS available, unresolved
      FROM (SELECT ${movements.replaceAll('clients.', 'c.')}) movements) balance)`;
}

// Local visit payments live in finance_operations. Never mirror them into
// a second financial entry. Negative ids distinguish them in read models.
const history = `(SELECT id,salon_id,client_id,yclients_card_id,txn_date,created_at,amount,title,type,balance_after
    FROM loyalty_card_transactions
  UNION ALL
  SELECT -f.id,f.salon_id,f.client_id,NULL,f.occurred_at,f.occurred_at,f.amount,
    CASE WHEN f.amount<0 THEN 'Списание бонусов за визит' ELSE 'Возврат бонусов за визит' END,
    CASE WHEN f.amount<0 THEN 'redemption' ELSE 'accrual' END,NULL
    FROM finance_operations f JOIN journal_outbox o ON o.id=f.outbox_id AND o.salon_id=f.salon_id
    WHERE f.status='confirmed' AND f.method='bonus' AND f.loyalty_txn_id IS NULL
      AND o.overlay->>'localVisit'='true')`;

module.exports = {sql, history, columns, movements, balance, present};
