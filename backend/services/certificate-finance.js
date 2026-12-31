'use strict';

const { createHash } = require('crypto');
const cashboxes = require('./finance-cashboxes');
const { saleAccount } = require('./finance-payment-defaults');
const { FinanceInputError, positiveId, paymentKey } = require('./finance-manual');
const { recordCertificateSale } = require('./finance-ops');
const { assertUnrefunded, postReversals } = require('./finance-refunds');
const policy = require('./finance-access-policy');

function validatePayment(salonId, userId, id, price, method) {
  [salonId, userId, id].forEach(positiveId);
  if (!Number.isSafeInteger(price) || price <= 0 || price > 10000000 || !['cash', 'card'].includes(method))
    throw new FinanceInputError('Проверьте сумму и способ оплаты сертификата.');
}

async function lockAndAuthorize(q, salonId, userId, action) {
  await cashboxes.lockTenant(q, salonId);
  const { rows: [actor] } = await q(`SELECT u.role,p.policy FROM users u
    LEFT JOIN finance_user_permissions p ON p.salon_id=u.salon_id AND p.user_id=u.id
    WHERE u.salon_id=$1 AND u.id=$2 AND u.is_active AND u.role IN ('owner','admin','admin_cashier') FOR SHARE OF u`, [salonId, userId]);
  // Certificate roles are already authorized by the caller. Apply personal finance limits
  // on top of that grant, including policies that only specify accounts or historyDays.
  const access = actor && actor.role !== 'owner'
    ? policy.resolveAccess({ userId, role: actor.role }, actor.policy ? [{ ...actor.policy, userId }] : [])
    : undefined;
  if (!actor || (access && !policy.can(access, action)))
    throw new FinanceInputError('Недостаточно прав для операции.', 403, 'forbidden');
  return access;
}

async function certificateAccount(q, salonId, method) {
  let account = await saleAccount(salonId, method, q);
  if (!account) {
    let matches = (await cashboxes.available(salonId, q)).filter(row => row.method === method);
    // As in journal payments, YClients acquiring accounts are not payment destinations.
    if (matches.some(row => row.id > 0)) {
      const { rows: [reference] } = await q(
        'SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind=$2', [salonId, 'accounts']);
      const accounts = Array.isArray(reference?.payload) ? reference.payload : [];
      const acquiring = new Set(accounts.filter(row => row?.is_acquiring).map(row => Number(row.id)));
      matches = matches.filter(row => !acquiring.has(row.id));
    }
    if (matches.length !== 1)
      throw new FinanceInputError('Настройте кассу по умолчанию для выбранного способа оплаты.', 409, 'payment_account_unavailable');
    account = matches[0];
  }
  return account;
}

async function recordSale(c, salonId, userId, { id, price, method }) {
  validatePayment(salonId, userId, id, price, method);
  const q = c.query.bind(c);
  const access = await lockAndAuthorize(q, salonId, userId, 'manual');

  const { rows: [certificate] } = await q(
    'SELECT sold_at, buyer_client_id, storage_id, staff_yc_id, type_snapshot FROM gift_certificates WHERE salon_id=$1 AND id=$2 AND method=$3',
    [salonId, id, method]);
  if (!certificate)
    throw new FinanceInputError('Продажа сертификата не найдена.', 409, 'certificate_sale_unavailable');

  const account = await certificateAccount(q, salonId, method);
  cashboxes.assertScope(access, account.id, certificate.sold_at);
  await cashboxes.assertCanPostAt(q, salonId, account.id, certificate.sold_at);

  let stockDocumentId = null;
  if (certificate.storage_id != null) {
    // A non-stock item has a sale document but no physical inventory movement.
    const { rows: [document] } = await q(`INSERT INTO stock_documents
      (salon_id,kind,origin,status,storage_id,client_id,master_staff_yc_id,doc_date,
       comment,total_cost,created_by,posted_at,gift_certificate_id)
      VALUES($1,'sale','loyalpro','posted',$2,$3,$4,$5,$6,$7,$8,NOW(),$9) RETURNING id`,
    [salonId, certificate.storage_id, certificate.buyer_client_id, certificate.staff_yc_id,
      certificate.sold_at, 'Сертификат · ' + certificate.type_snapshot.title, price, userId, id]);
    stockDocumentId = document.id;
  }
  return recordCertificateSale(q, { salonId, userId, id, soldAt: certificate.sold_at, method, price, account,
    clientId: certificate.buyer_client_id ?? null, stockDocumentId });
}

async function recordRefund(c, salonId, userId, { id, price, method, requestId, reason }) {
  validatePayment(salonId, userId, id, price, method);
  const requestKey = paymentKey(requestId);
  if (typeof reason !== 'string' || !reason.trim() || reason.includes('\0') || reason.trim().length > 500)
    throw new FinanceInputError('Укажите причину возврата (до 500 символов).');
  reason = reason.trim();

  const q = c.query.bind(c);
  const access = await lockAndAuthorize(q, salonId, userId, 'refund');
  const { rows: [op] } = await q(`SELECT * FROM finance_operations
    WHERE salon_id=$1 AND gift_certificate_id=$2 FOR UPDATE`, [salonId, id]);
  if (!op || op.kind !== 'certificate_sale' || op.status !== 'confirmed' || op.origin !== 'loyalpro' ||
      op.method !== method || Number(op.amount) !== price || !op.account_id ||
      op.external_operation_id != null || op.revenue_operation_id != null ||
      op.manual_document_id != null)
    throw new FinanceInputError('Подтверждённая оплата сертификата не найдена.', 409, 'certificate_sale_unavailable');

  if (op.stock_document_id != null) {
    const result = await q(`UPDATE stock_documents SET status='cancelled',cancelled_at=NOW(),
      updated_at=NOW(),cancel_reason=$4 WHERE salon_id=$1 AND id=$2 AND gift_certificate_id=$3
      AND kind='sale' AND status='posted' AND origin='loyalpro'`, [salonId, op.stock_document_id, id, reason]);
    if (result.rowCount !== 1) throw new FinanceInputError('Документ продажи изменился.', 409);
  }
  cashboxes.assertScope(access, op.account_id, op.occurred_at);
  await assertUnrefunded(q, salonId, { operationId: op.id });
  const { rows: [{ now }] } = await q('SELECT NOW() AS now');
  cashboxes.assertScope(access, op.account_id, now);
  const hash = createHash('sha256').update(JSON.stringify(['certificate_refund', id, price, method, reason])).digest('hex');
  try {
    return await postReversals(q, { salonId, userId, now, allocations: [{ op, amount: BigInt(price) * 100n }],
      document: null, returnDocument: null, reason, requestKey, hash });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'finance_refunds_salon_id_request_key_key')
      throw new FinanceInputError('Этот ключ уже использован для другого возврата.', 409, 'idempotency_conflict');
    throw error;
  }
}

module.exports = { certificateAccount, recordSale, recordRefund };
