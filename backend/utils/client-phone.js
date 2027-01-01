'use strict';

// Match the whole number. Only domestic numbers have national/trunk variants.
function clientPhoneVariants(value) {
  if (typeof value !== 'string' || value.length > 32) return [];
  const raw = value.trim();
  if (!/^\+?[\d ().-]+$/.test(raw)) return [];
  const digits = raw.replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(digits)) return [];
  if (/^7\d{10}$/.test(digits) || (!raw.startsWith('+') && /^8?\d{10}$/.test(digits))) {
    const local = digits.slice(-10);
    return ['7' + local, '8' + local, local];
  }
  return [digits];
}

module.exports = { clientPhoneVariants };
