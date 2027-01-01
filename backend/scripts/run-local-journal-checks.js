'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

if (process.env.LOYALPRO_OFFLINE_JOURNAL_CHECKS === '1') {
  // Applied only to the Jest child. Even an unexpected database or HTTP
  // client must fail before it can connect.
  require('node:net').Socket.prototype.connect = function blockedConnect() {
    throw new Error('Journal checks run without network access.');
  };
}

module.exports = function runLocalJournalChecks(...suites) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--synthetic')) {
    console.error('Этот сценарий запускает только локальные проверки с синтетическими данными. Запустите без аргументов.');
    process.exitCode = 2;
    return;
  }
  const cwd = path.resolve(__dirname, '..');
  const jest = require.resolve('jest/bin/jest');
  const checked = spawnSync(process.execPath, ['--require', __filename, jest,
    '--runInBand', '--forceExit', '--runTestsByPath', ...suites], {
    cwd, stdio: 'inherit', env: { ...process.env, LOYALPRO_OFFLINE_JOURNAL_CHECKS: '1', LOG_LEVEL: 'error' },
  });
  if (checked.error) {
    console.error('Не удалось запустить локальные проверки журнала.');
    process.exitCode = 1;
    return;
  }
  process.exitCode = checked.status ?? 1;
};
