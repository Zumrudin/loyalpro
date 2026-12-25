'use strict';

// Company users include contact details and permissions. Retain only the
// display name and its YClients ID, never the full directory response.
function displayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return /^[\p{L}][\p{L}\p{M} .’'\-]{0,159}$/u.test(name) ? name : null;
}

function userId(raw) {
  if (!['string', 'number'].includes(typeof raw) || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function directory(rows) {
  return rows.flatMap(row => {
    const name = displayName(row?.name);
    const id = userId(row?.id);
    return name && id ? [{ id, name }] : [];
  });
}

module.exports = { directory, displayName, userId };
