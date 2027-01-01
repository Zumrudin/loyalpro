'use strict';

// Relative to /api/stock. The visit editor saves all changed services together.
function cashierStockAllowed(method, path) {
  const visit = /^\/records\/-?[1-9]\d*\/consumables$/.test(path);
  if (method === 'PUT') return visit;
  return ['GET', 'HEAD'].includes(method) && (visit || [
    '/catalog-filters', '/goods', '/balances', '/operations', '/operations/services',
  ].includes(path));
}

module.exports = { cashierStockAllowed };
