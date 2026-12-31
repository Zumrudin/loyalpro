'use strict';

const { createHash } = require('node:crypto');
const { db } = require('../db');
const { FinanceInputError, amountDecimal, paymentKey } = require('./finance-manual');
const commands = {
  status: 'GetDataKKT',
  open: 'OpenShift',
  close: 'CloseShift',
  report: 'XReport',
  collection: 'PaymentCash',
  sale: 'RegisterCheck',
  refund: 'RegisterCheck',
  correction: 'RegisterCheck',
};
const fail = (text, status, code) => {
  throw new FinanceInputError(text, status, code);
};
function device(salonId, raw = process.env.FINANCE_KKM_DEVICES) {
  if (!raw) return null;
  let all;
  try {
    all = JSON.parse(raw);
  } catch {
    fail('Неверная конфигурация ККМ.', 503, 'device_config');
  }
  const cfg = all?.[salonId];
  if (!cfg) return null;
  let url;
  try {
    url = new URL(cfg.url);
  } catch {
    fail('Неверный адрес ККМ.', 503, 'device_config');
  }
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !Number.isSafeInteger(cfg.number) ||
    cfg.number < 1
  )
    fail('Проверьте адрес и номер устройства.', 503, 'device_config');
  if (
    Object.entries(all).some(([id, other]) => {
      if (id === String(salonId) || other?.number !== cfg.number) return false;
      try {
        return new URL(other.url).origin === url.origin;
      } catch {
        return false;
      }
    })
  )
    fail('ККМ назначена нескольким филиалам.', 503, 'device_config');
  return { ...cfg, url: new URL('/Execute', url).href };
}
async function send(cfg, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.username)
    headers.Authorization =
      'Basic ' + Buffer.from(cfg.username + ':' + (cfg.password || '')).toString('base64');
  const response = await fetch(cfg.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('device_unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('device_response_limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function providerId(salonId, key) {
  return createHash('sha256')
    .update('loyalpro-kkm/' + salonId + '/' + key)
    .digest('hex')
    .slice(0, 40);
}
function outcome(result, id, lookup = false) {
  if (lookup) {
    for (let depth = 0; depth < 4 && result?.Command === 'GetRezult'; depth++) {
      if (result.Status !== 0 || !result.Rezult) return 'unknown';
      result = result.Rezult;
    }
  }
  if (result?.IdCommand !== id) return 'unknown';
  if (result.Status === 0) return 'completed';
  if (result.Status === 2) return 'failed';
  return 'unknown';
}
async function history(salonId) {
  const cfg = device(salonId);
  const rows = await db.any(
    'SELECT command_id,action,state,created_at,reviewed_at FROM finance_fiscal_commands WHERE salon_id=$1 ORDER BY created_at DESC LIMIT 50',
    [salonId],
  );
  return {
    configured: !!cfg,
    provider: cfg ? 'ККМ-Сервер' : null,
    actions: cfg ? Object.keys(commands) : [],
    rows,
  };
}
async function submit(user, body) {
  const cfg = device(user.salonId);
  if (!cfg) fail('Для филиала не настроена ККМ.', 409, 'device_missing');
  const action = body?.action;
  if (!Object.hasOwn(commands, action)) fail('Неизвестная команда.', 400, 'invalid_action');
  const key = paymentKey(body.key);
  const amount = action === 'collection' ? amountDecimal(body.amount) : null;
  const check =
    commands[action] === 'RegisterCheck'
      ? await require('./finance-fiscal-receipt').fiscalReceipt(user, action, body, cfg)
      : null;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([action, amount, check && {payload:check.payload,documentId:check.documentId}]))
    .digest('hex');
  const cashier = await db.oneOrNone('SELECT name FROM users WHERE salon_id=$1 AND id=$2 AND is_active', [
    user.salonId,
    user.userId,
  ]);
  if (!cashier?.name) fail('Не задано имя кассира.', 409, 'cashier_missing');
  const identity = createHash('sha256')
    .update(cfg.url + '|' + cfg.number)
    .digest('hex');
  const saved = await db.oneOrNone(
    `INSERT INTO finance_fiscal_commands(salon_id,user_id,command_id,action,request_hash,device_hash,state,document_id)
    SELECT $1,$2,$3,$4,$5,$6,'submitting',$7
    WHERE $7::bigint IS NULL OR EXISTS (SELECT 1 FROM stock_documents WHERE salon_id=$1 AND id=$7
      AND status='posted' AND date_trunc('milliseconds',updated_at)=date_trunc('milliseconds',$8::timestamptz)
      FOR UPDATE)
    ON CONFLICT DO NOTHING RETURNING command_id`,
    [user.salonId, user.userId, key, action, fingerprint, identity, check?.documentId || null, check?.updatedAt || null],
  );
  if (!saved) {
    const prior = await db.oneOrNone(
      'SELECT state,request_hash FROM finance_fiscal_commands WHERE salon_id=$1 AND command_id=$2',
      [user.salonId, key],
    );
    if (prior?.request_hash === fingerprint) return { id: key, state: prior.state };
    fail('Проверьте результат предыдущей команды перед новой операцией.', 409, 'command_conflict');
  }
  const remoteId = providerId(user.salonId, key);
  const payload = {
    Command: commands[action],
    IdCommand: remoteId,
    NumDevice: cfg.number,
    Timeout: 8,
    ...check?.payload,
  };
  if (action !== 'status') {
    payload.CashierName = cashier.name;
    if (amount) payload.Amount = Number(amount);
  }
  let state = 'unknown';
  let shift = null;
  try {
    const response = await send(cfg, payload);
    state = outcome(response, remoteId);
    if (state === 'completed' && action === 'status' && Number.isSafeInteger(response.SessionNumber))
      shift = response.SessionNumber;
  } catch {
    /* An uncertain response requires a provider status lookup. */
  }
  await db.query(
    "UPDATE finance_fiscal_commands SET state=$3 WHERE salon_id=$1 AND command_id=$2 AND state='submitting'",
    [user.salonId, key, state],
  );
  return { id: key, state, shift };
}
async function reconcile(salonId, key) {
  paymentKey(key);
  const row = await db.oneOrNone(
    'SELECT state,device_hash FROM finance_fiscal_commands WHERE salon_id=$1 AND command_id=$2',
    [salonId, key],
  );
  if (!row) fail('Команда не найдена.', 404, 'not_found');
  if (['completed', 'failed'].includes(row.state)) return { id: key, state: row.state };
  const cfg = device(salonId);
  if (
    !cfg ||
    createHash('sha256')
      .update(cfg.url + '|' + cfg.number)
      .digest('hex') !== row.device_hash
  )
    fail('Изменилась привязка устройства.', 409, 'device_changed');
  let state = 'unknown';
  try {
    state = outcome(
      await send(cfg, { Command: 'GetRezult', IdCommand: providerId(salonId, key) }),
      providerId(salonId, key),
      true,
    );
  } catch {}
  if (state !== 'unknown')
    await db.query(
      "UPDATE finance_fiscal_commands SET state=$3 WHERE salon_id=$1 AND command_id=$2 AND state IN ('unknown','submitting')",
      [salonId, key, state],
    );
  return { id: key, state };
}
async function review(user, key, body) {
  paymentKey(key);
  if (user.role !== 'owner') fail('Сверку подтверждает владелец.', 403, 'forbidden');
  if (
    !['completed', 'failed'].includes(body?.state) ||
    typeof body.reference !== 'string' ||
    !body.reference.trim() ||
    body.reference.length > 120
  )
    fail('Укажите подтверждённое состояние и основание сверки.', 400, 'review_invalid');
  const row = await db.oneOrNone(
    `UPDATE finance_fiscal_commands SET state=$3,reviewed_by=$4,reviewed_at=NOW(),review_reference=$5
    WHERE salon_id=$1 AND command_id=$2 AND (state='unknown' OR (state='submitting' AND created_at<NOW()-INTERVAL '2 minutes'))
    RETURNING state`,
    [user.salonId, key, body.state, user.userId, body.reference.trim()],
  );
  if (!row) fail('Команда уже обработана или ещё выполняется.', 409, 'state_changed');
  return row;
}
module.exports = { history, submit, reconcile, review, device, outcome };
