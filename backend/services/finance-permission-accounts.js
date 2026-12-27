'use strict';

const cashboxes = require('./finance-cashboxes');

async function listPermissionAccounts(client, salonId) {
  const rows = await cashboxes.available(salonId, client.query.bind(client));
  return rows.map(({ id, title }) => ({ id, title }));
}

module.exports = { listPermissionAccounts };
