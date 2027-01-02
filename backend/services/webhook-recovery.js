'use strict';
// Quarantined inbox entries must never be replayed after retirement.
async function retired() { throw Object.assign(new Error('Обмен отключён.'), {status:410}); }
module.exports = { refreshClient: retired, recoverSalon: retired, tick: retired };
