'use strict';
// All state and jobs for a local event (or cutover) commit on one connection.
const { AsyncLocalStorage } = require('node:async_hooks');
const { db } = require('../../db');
const scope = new AsyncLocalStorage();
function bound(query, fn) {
  return scope.run({
    query,
    any: async (sql, args) => (await query(sql, args)).rows,
    oneOrNone: async (sql, args) => (await query(sql, args)).rows[0] || null,
  }, fn);
}
const current = () => scope.getStore() || db;
module.exports = { bound, current };
