'use strict';

const { spawn } = require('node:child_process');
const mailbox = /^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
function exportMessage(email, origin, id) {
  if (
    typeof email !== 'string' ||
    /[\r\n]/.test(email) ||
    !mailbox.test(email) ||
    !/^[1-9]\d{0,14}$/.test(String(id))
  )
    throw new Error('invalid_recipient');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_origin');
  url.search = '';
  url.hash = 'finance/export/' + id;
  return [
    'To: ' + email,
    'Subject: LoyalPro - finance export',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Ваша выгрузка финансовых операций готова. Для скачивания войдите в LoyalPro под своей учётной записью.',
    url.href,
    '',
  ].join('\r\n');
}
function deliver(message) {
  // The host mail transfer agent owns delivery/retry after accepting the message.
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/sbin/sendmail', ['-i', '-t'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 10000,
    });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('delivery_unknown'))));
    child.stdin.on('error', reject);
    child.stdin.end(message);
  });
}
module.exports = { exportMessage, deliver };
