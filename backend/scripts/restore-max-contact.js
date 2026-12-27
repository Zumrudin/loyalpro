'use strict';

// Run in the selected backend cwd; credentials stay in the environment.
// Explicit --salon= --account= --peer= --confirmation-message=; dry-run default.
require('dotenv').config({ quiet: true });
const { restore } = require('../services/messaging/restore-max-contact');
const { pool } = require('../db');
const options = Object.fromEntries(process.argv.slice(2).map(s => s.replace(/^--/, '').split('=')));
const allowed = new Set(['salon', 'account', 'peer', 'confirmation-message', 'delivery-message', 'apply']);
(async () => {
  if (Object.keys(options).some(k => !allowed.has(k)) || options.apply !== undefined
      || process.argv.slice(2).some(s => !/^--(?:apply|[a-z-]+=[^=]+)$/.test(s))) throw Error('invalid_options');
  const result = await restore({ salonId: Number(options.salon), accountId: Number(options.account),
    peerId: options.peer,
    confirmationMessageId: options['confirmation-message'] === undefined ? undefined : Number(options['confirmation-message']),
    deliveryMessageId: options['delivery-message'] === undefined ? undefined : Number(options['delivery-message']),
    apply: Object.prototype.hasOwnProperty.call(options, 'apply') });
  console.log(JSON.stringify(result));
})().catch(e => {
  // Never output SQL, parameters, message text, phones, or arbitrary errors.
  const codes = new Set(['invalid_target', 'account_not_active', 'confirmation_missing_or_ambiguous',
    'history_conflict', 'client_conflict', 'peer_conflict', 'mapping_conflict',
    'dialog_requires_review', 'followup_requires_review', 'mapping_changed']);
  console.error(JSON.stringify({ ok: false, reason: codes.has(e.code) ? e.code : 'recovery_failed' }));
  process.exitCode = 1;
}).finally(() => pool.end());
