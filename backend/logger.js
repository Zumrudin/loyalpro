const winston = require('winston');
require('winston-daily-rotate-file');
const path = require('path');

const { combine, timestamp, printf, colorize, errors } = winston.format;

const logsDir = process.env.LOYALPRO_LOG_DIR || path.join(__dirname, 'logs');
// Administrative imports must never create root-owned production log files.
const fileLogging = process.env.LOYALPRO_LOG_MODE !== 'console'
  && (process.env.NODE_ENV !== 'test' || Boolean(process.env.LOYALPRO_LOG_DIR))
  && !(process.getuid && process.getuid() === 0);
const reported = new Set();
const failedTransports = new WeakSet();
function reportFailure(kind) {
  if (reported.has(kind)) return;
  reported.add(kind);
  // Do not include the original error, filename, or application payload.
  process.stderr.write(`loyalpro-logging: ${kind}; console logging remains active\n`);
}

// Sync processes untrusted CRM payloads. Only event codes and aggregate
// counters may reach either transport, never an exception's message or stack.
const syncEvent = /^loyalty_[a-z_]+(?: (?:page|attempt|records|clients|orphans|total|new)=\d+)*$/;
const lineFormat = printf(({ level, message, timestamp, module, stack }) => {
  const mod = module ? `[${module}]` : '';
  const msg = module === 'Sync'
    ? (typeof message === 'string' && syncEvent.test(message) ? message : 'loyalty_redacted')
    : stack || message;
  return `${timestamp} [${level.toUpperCase().padEnd(5)}] ${mod} ${msg}`;
});

const fileTransportOptions = (filename, level) => ({
  filename: path.join(logsDir, filename),
  datePattern: 'YYYY-MM-DD',
  maxSize: '20m',
  maxFiles: '14d',
  level,
  format: combine(
    timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    errors({ stack: true }),
    lineFormat
  ),
});

const sharedTransports = [
  new winston.transports.Console({
    stderrLevels: ['error', 'warn'],
    format: combine(
      colorize({ level: true }),
      timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
      errors({ stack: true }),
      lineFormat
    ),
  }),
];

// One pipeline owns the transports. Child loggers attach metadata without
// piping every module to the same transports and multiplying event listeners.
const rootLogger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  transports: sharedTransports,
});
// Winston forwards transport errors to the parent logger. Handle these locally,
// never through a global uncaughtException handler that could hide other bugs.
rootLogger.on('error', (_error, transport) => {
  // Winston can re-add a removed transport while forwarding its error event.
  if (transport && failedTransports.has(transport)) rootLogger.remove(transport);
  reportFailure('transport_failed');
});

if (fileLogging) {
  for (const [filename, level] of [['app-%DATE%.log', 'info'], ['error-%DATE%.log', 'error']]) {
    let transport;
    let disabled = false;
    const disable = () => {
      if (disabled) return;
      disabled = true;
      reportFailure('file_transport_failed');
      if (transport) {
        failedTransports.add(transport);
        rootLogger.remove(transport);
        try { transport.close(); } catch (_) { /* console remains available */ }
      }
    };
    try {
      transport = new winston.transports.DailyRotateFile(fileTransportOptions(filename, level));
      transport.on('error', disable);
      // daily-rotate-file 5 does not forward all underlying stream errors.
      transport.logStream.on('error', disable);
      rootLogger.add(transport);
    } catch (_) { disable(); }
  }
} else if (process.env.LOYALPRO_LOG_MODE !== 'console' && process.getuid && process.getuid() === 0) {
  reportFailure('root_file_logging_disabled');
}

function createLogger(module) {
  return rootLogger.child({ module });
}

module.exports = { createLogger };
