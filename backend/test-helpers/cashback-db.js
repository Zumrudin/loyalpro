'use strict';

// Unit fixture for the existing card-link and logging tests. Actual constraints,
// transaction boundaries and contention are exercised in the PostgreSQL suites.
module.exports = function wireCashback(db, pool, client) {
  let latest;
  const rows = (...items) => ({ rows: items, rowCount: items.length });
  pool.connect.mockResolvedValue({ query: db.query, release: jest.fn() });
  db.query.mockImplementation(async (sql, args) => {
    if (sql.includes('FROM records WHERE') && sql.includes('FOR UPDATE')) {
      return rows({ id: 55, salon_id: args[0], yclients_record_id: args[1], client_id: client.id });
    }
    if (sql.includes('FROM clients WHERE') && (sql.includes('FOR UPDATE') || sql.includes('SELECT yclients_client_id'))) return rows(client);
    if (sql.includes('SELECT * FROM cashback_operations') && latest) return rows(latest);
    if (sql.includes('INSERT INTO cashback_operations')) {
      const columns = sql.match(/INSERT INTO cashback_operations\s*\(([^)]+)\)/)[1].split(',');
      latest = Object.fromEntries(columns.map((name, i) => [name.trim(), args[i]]));
      return rows(latest);
    }
    if (sql.includes('UPDATE cashback_operations SET state=$5')) {
      latest.state = args[4];
      return rows(latest);
    }
    if (sql.includes("UPDATE cashback_operations SET state='confirmed'")) {
      latest.state = 'confirmed';
      latest.loyalty_txn_id = args[4];
    }
    if (sql.includes('UPDATE clients SET bonus_balance=')) return rows(client);
    if (sql.includes('INSERT INTO loyalty_card_transactions')) {
      return rows({ id: 10, salon_id: args[0], client_id: args[1], amount: args[4] });
    }
    return rows();
  });
};
