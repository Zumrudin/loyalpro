'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Real installed Winston/rotator, isolated process: uncaught stream errors must
// fail this test instead of being intercepted by Jest's exception handlers.
function run(body, { mode = '', root = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loyalpro-log-test-'));
  const script = `
    const fs = require('fs');
    const path = require('path');
    const winston = require('winston');
    require('winston-daily-rotate-file');
    const loadLogger = () => require(${JSON.stringify(process.env.LOGGER_UNDER_TEST || './logger')});
    ${root ? 'process.getuid = () => 0;' : 'process.getuid = () => 1001;'}
    ${body}
  `;
  try {
    return spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, LOYALPRO_LOG_DIR: dir, LOYALPRO_LOG_MODE: mode },
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('real file stream failure preserves later console output and process', () => {
  const r = run(`
    const date = new Date().toLocaleDateString('sv-SE', {timeZone: process.env.TZ});
    fs.mkdirSync(path.join(process.env.LOYALPRO_LOG_DIR, 'error-' + date + '.log'));
    const logger = loadLogger().createLogger('synthetic');
    setTimeout(() => { logger.info('still-running'); logger.error('still-logging'); }, 80);
    setTimeout(() => process.exit(0), 160);
  `);
  expect(r.status).toBe(0);
  expect(r.stdout + r.stderr).toContain('still-running');
  expect(r.stderr).toContain('file_transport_failed');
  expect(r.stderr).not.toContain('EISDIR');
});

test('healthy file logging still persists entries', () => {
  const r = run(`
    const logger = loadLogger().createLogger('synthetic');
    logger.info('persisted-synthetic-entry');
    setTimeout(() => {
      const files = fs.readdirSync(process.env.LOYALPRO_LOG_DIR).filter(f => f.startsWith('app-'));
      const saved = files.some(f => fs.readFileSync(path.join(process.env.LOYALPRO_LOG_DIR, f), 'utf8').includes('persisted-synthetic-entry'));
      process.exit(saved ? 0 : 5);
    }, 80);
  `);
  expect(r.status).toBe(0);
});

test.each(['EACCES', 'ENOSPC'])('runtime %s disables failed transport without losing console', code => {
  const r = run(`
    const logger = loadLogger().createLogger('synthetic');
    const transport = logger.transports.find(t => t.logStream);
    transport.logStream.emit('error', Object.assign(new Error('sensitive-detail'), {code: '${code}'}));
    transport.logStream.emit('error', new Error('sensitive-detail'));
    logger.info('survived');
    setTimeout(() => process.exit(0), 60);
  `);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('survived');
  expect(r.stderr).not.toContain('sensitive-detail');
  expect(r.stderr.match(/file_transport_failed/g)).toHaveLength(1);
});

test('Winston transport error cannot reattach the failed transport', () => {
  const r = run(`
    const logger = loadLogger().createLogger('synthetic');
    const transport = logger.transports.find(t => t.logStream);
    transport.emit('error', new Error('private-detail'));
    transport.emit('error', new Error('private-detail'));
    if (logger.transports.includes(transport)) process.exit(4);
    logger.info('survived');
    setTimeout(() => process.exit(0), 60);
  `);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('survived');
  expect(r.stderr).not.toContain('private-detail');
});

test.each([{root: true}, {mode: 'console'}])('administrative/console imports create no log files: %j', options => {
  const r = run(`
    const logger = loadLogger().createLogger('synthetic');
    logger.info('console-only');
    if (logger.transports.length !== 1) process.exit(3);
    setTimeout(() => {
      if (fs.readdirSync(process.env.LOYALPRO_LOG_DIR).length) process.exit(2);
      process.exit(0);
    }, 60);
  `, options);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('console-only');
});

test('constructor failure falls back to console', () => {
  const r = run(`
    winston.transports.DailyRotateFile = class { constructor() { throw new Error('private-path'); } };
    loadLogger().createLogger('synthetic').info('survived');
  `);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('survived');
  expect(r.stderr).not.toContain('private-path');
});

// In the root-run CI/container, reproduce the exact permission failure using
// a real unprivileged uid and a root-owned 0644 file in a disposable directory.
const rootTest = process.getuid && process.getuid() === 0 ? test : test.skip;
rootTest('real EACCES after dropping privileges does not terminate process', () => {
  const r = run(`
    const source = fs.readFileSync(${JSON.stringify(process.env.LOGGER_UNDER_TEST || path.join(__dirname, 'logger.js'))}, 'utf8');
    // Warm lazy dependency resolution before losing access to /root.
    const warm = loadLogger().createLogger('synthetic-warm');
    warm.info('warm');
    for (const t of warm.transports) t.close?.();
    const date = new Date().toLocaleDateString('sv-SE', {timeZone: process.env.TZ});
    fs.chmodSync(process.env.LOYALPRO_LOG_DIR, 0o777);
    fs.writeFileSync(path.join(process.env.LOYALPRO_LOG_DIR, 'error-' + date + '.log'), '', {mode: 0o644});
    process.setgroups([]); process.setgid(65534); process.setuid(65534);
    const loaded = {exports: {}};
    new Function('require', 'module', '__dirname', source)(require, loaded, process.env.LOYALPRO_LOG_DIR);
    const logger = loaded.exports.createLogger('synthetic');
    setTimeout(() => logger.info('survived-real-permissions'), 80);
    setTimeout(() => process.exit(0), 160);
  `);
  if (r.status !== 0) throw new Error(r.stderr);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('survived-real-permissions');
  expect(r.stderr).toContain('file_transport_failed');
});

test('Sync emits only technical codes to console and both rotating files, even for Error stacks', () => {
  const r = run(`
    const logger = loadLogger().createLogger('Sync');
    logger.info('loyalty_accrued');
    logger.error('loyalty_card_review', { stack: 'PRIVATE_STACK' });
    logger.error(new Error('PRIVATE_ERROR'));
    logger.warn('PRIVATE_NAME');
    for (const t of logger.transports.filter(t => t.logStream)) {
      t.once('finish', () => {
        const name = fs.readdirSync(process.env.LOYALPRO_LOG_DIR).find(f => f.startsWith(path.basename(t.filename).split('-')[0] + '-'));
        const contents = fs.readFileSync(path.join(process.env.LOYALPRO_LOG_DIR, name), 'utf8');
        console.log('file-checked', contents.includes('loyalty_card_review'), contents.includes('PRIVATE_'));
      });
      t.close();
    }
  `);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('loyalty_accrued');
  expect(r.stderr).toContain('loyalty_card_review');
  expect(r.stdout + r.stderr).not.toContain('PRIVATE_');
  expect(r.stdout.match(/file-checked true false/g)).toHaveLength(2);
});
