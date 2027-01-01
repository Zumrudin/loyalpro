'use strict';

// Historical packages remain in the journal. Nothing claims or retries them.
function stop() {}
async function disabled() { return false; }
module.exports = { start: disabled, tick: disabled, kick: disabled, processPackage: disabled, recoverRunning: disabled, stop };
