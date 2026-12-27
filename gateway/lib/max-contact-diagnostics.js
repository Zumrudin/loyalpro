'use strict';

const crypto = require('crypto');
const { normalizePhone } = require('./mapper');
// Process-local HMAC permits correlation without exposing peer ids or allowing
// dictionary attacks on phone numbers. No payloads or arbitrary error text.
const key = crypto.randomBytes(32);
function phoneState(contact) {
  if (!contact || !Object.prototype.hasOwnProperty.call(contact, 'phone')) return 'absent';
  if (contact.phone == null) return 'null';
  if (contact.phone === '') return 'empty';
  return normalizePhone(String(contact.phone)) ? 'present' : 'invalid';
}
function event(accountId, peerId, source, outcome, contact, error) {
  const ref = crypto.createHmac('sha256', key).update(`${accountId}:${peerId}`).digest('hex').slice(0, 20);
  const errorKind = ['timeout', 'transport_closed'].includes(error?.code) ? error.code : error ? 'other' : null;
  return 'max_contact ' + JSON.stringify({ ref, source, outcome,
    phoneField: phoneState(contact), errorKind,
    // The currently implemented MAX protocol exposes no verified privacy flag.
    // An absent field or request error must never become "hidden by privacy".
    privacy: 'unknown' });
}
module.exports = { event, phoneState };
