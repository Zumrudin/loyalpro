'use strict';

const { withTransaction } = require('../db');
const { FinanceInputError, positiveId, normalize, RECIPIENTS, resolveArticle } = require('./finance-manual');
const cashboxes = require('./finance-cashboxes');

const fail = (message, status, code) => { throw new FinanceInputError(message, status, code); };

async function audit(q, salonId, userId, op, action, document) {
  await q(`INSERT INTO finance_operation_changes(salon_id,operation_id,user_id,action,previous)
    VALUES($1,$2,$3,$4,$5)`, [salonId,op.id,userId,action,{ operation: op, document }]);
}
async function transferPair(q, salonId, op) {
  const { rows } = await q('SELECT * FROM finance_operations WHERE salon_id=$1 AND transfer_id=$2 ORDER BY amount FOR UPDATE', [salonId,op.transfer_id]);
  if (rows.length !== 2 || rows.some(row => row.status !== 'confirmed') || Number(rows[0].amount) >= 0 ||
      Number(rows[0].amount) !== -Number(rows[1].amount))
    fail('Перевод требует проверки целостности.', 409, 'incomplete_document');
  return rows;
}
async function editTransfer(q, salonId, userId, op, body, access) {
  const data = cashboxes.transferFields(body);
  const pair = await transferPair(q,salonId,op);
  const from = await cashboxes.find(salonId,data.from,q);
  const to = await cashboxes.find(salonId,data.to,q);
  for (const [index,account] of [from,to].entries()) {
    cashboxes.assertScope(access,pair[index].account_id,pair[index].occurred_at);
    cashboxes.assertScope(access,account.id,data.occurredAt);
    await cashboxes.assertCanPostAt(q,salonId,pair[index].account_id,pair[index].occurred_at);
    await cashboxes.assertCanPostAt(q,salonId,account.id,data.occurredAt);
    await audit(q,salonId,userId,pair[index],'edit');
  }
  await q('UPDATE finance_transfers SET from_account_id=$3,to_account_id=$4 WHERE salon_id=$1 AND id=$2',
    [salonId,op.transfer_id,from.id,to.id]);
  await require('./finance-ops').updateCashboxTransfer(q, { salonId, transferId: op.transfer_id, ids: pair.map(row => row.id), ...data, from, to });
}
async function change(salonId, userId, id, action, b = {}, access) {
  positiveId(id);
  if (!Number.isInteger(b?.revision) || b.revision < 0 || b.revision >= 2147483647) fail('Обновите карточку операции.');
  return withTransaction(async client => {
    const q = client.query.bind(client);
    await cashboxes.lockTenant(q, salonId);
    await cashboxes.actor(q, salonId, userId, access, action);
    const { rows: [op] } = await q('SELECT * FROM finance_operations WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salonId,id]);
    if (!op) fail('Операция не найдена.', 404, 'not_found');
    cashboxes.assertScope(access,op.account_id,op.occurred_at);
    const history = op.external_operation_id && ['yclients','backfill'].includes(op.origin)
      ? (await q(`SELECT payload FROM finance_external_operations WHERE salon_id=$1 AND id=$2
          AND yclients_operation_id=$3 AND localized_at IS NOT NULL AND status='active'`,
        [salonId,op.external_operation_id,op.yclients_operation_id])).rows[0] : null;
    if (!history && (op.origin !== 'staff' || (!op.manual_document_id && !op.transfer_id)))
      fail('Эта операция управляется из своего источника.', 409, 'source_managed');
    if (op.status === 'cancelled' && action === 'cancel') return { id, revision: op.revision };
    if (op.status !== 'confirmed' || op.revision !== b.revision)
      fail('Операция уже изменилась. Откройте карточку ещё раз.', 409, 'stale_operation');
    if (history) {
      const pending = await q(`SELECT 1 FROM finance_external_refund_requests
        WHERE salon_id=$1 AND (source_id=$2 OR reversal_id=$2) AND closed_at IS NULL LIMIT 1`, [salonId,id]);
      if (pending.rowCount) fail('Операция связана с внешним возвратом.', 409, 'refund_unavailable');
    }
    if (history || op.manual_document_id) await require('./finance-refunds').assertUnrefunded(q, salonId, { operationId: id });
    const { rows: [document] } = op.manual_document_id
      ? await q('SELECT * FROM finance_manual_documents WHERE salon_id=$1 AND id=$2 FOR UPDATE', [salonId,op.manual_document_id])
      : { rows: [] };
    if (op.manual_document_id && !document) fail('Документ операции отсутствует.', 409, 'incomplete_document');
    await cashboxes.assertCanPostAt(q, salonId, op.account_id, op.occurred_at);
    if (action === 'cancel') {
      const pair = op.transfer_id ? await transferPair(q,salonId,op) : [op];
      for (const row of pair) {
        cashboxes.assertScope(access,row.account_id,row.occurred_at);
        await cashboxes.assertCanPostAt(q, salonId, row.account_id, row.occurred_at);
        await audit(q, salonId, userId, row, action, document);
      }
      if (history) await require('./finance-ops').updateHistoryPayment(q, op, history.payload, null);
      await require('./finance-ops').cancelStaffOperations(q, salonId, pair.map(row => row.id));
    } else if (op.transfer_id) {
      await editTransfer(q,salonId,userId,op,b,access);
    } else {
      const input = normalize({ ...b, idempotencyKey: document?.idempotency_key || require('crypto').randomUUID() });
      cashboxes.assertScope(access,input.accountId,input.occurredAt);
      const account = await cashboxes.find(salonId, input.accountId, q);
      await cashboxes.assertCanPostAt(q, salonId, account.id, input.occurredAt);
      const def = RECIPIENTS[input.recipientType];
      const { rows: [recipient] } = await q(`SELECT id,name FROM ${def.table}
        WHERE salon_id=$1 AND id=$2${def.active} FOR SHARE`, [salonId,input.recipientId]);
      if (!recipient) fail('Получатель не найден в этом салоне.');
      const article = await resolveArticle(salonId,input.articleId,q,input.articleId === document?.article_code);
      if (!article) fail('Статья платежа недоступна в этом салоне.');
      if (history && op.yclients_record_id && op.client_id &&
          (input.recipientType !== 'client' || Number(op.client_id) !== input.recipientId))
        fail('Нельзя изменить клиента связанного визита.', 409, 'visit_client_mismatch');
      if (history && Number(op.amount) !== 0 && (Number(op.amount) < 0) !== (article.direction === 'expense'))
        fail('Выберите статью с тем же направлением платежа.', 409, 'direction_mismatch');
      const signedAmount = article.direction === 'expense' ? '-' + input.amount : input.amount;
      await audit(q, salonId, userId, op, action, document);
      let saved;
      if (!document) {
        saved = await require('./finance-manual').insertDocument(q, salonId, userId, input, account, article, recipient, signedAmount);
      } else {
        saved = (await q(`UPDATE finance_manual_documents
        SET article_code=$3,account_id=$4,account_title=$5,method=$6,recipient_type=$7,
        client_id=$8,staff_member_id=$9,counterparty_id=$10,recipient_name=$11,occurred_at=$12,amount=$13,comment=$14
        WHERE salon_id=$1 AND id=$2 RETURNING *`,
      [salonId,document.id,article.id,account.id,account.title,account.method,input.recipientType,
        input.recipientType === 'client' ? recipient.id : null,input.recipientType === 'staff' ? recipient.id : null,
        input.recipientType === 'counterparty' ? recipient.id : null,recipient.name || 'Без имени',input.occurredAt,signedAmount,input.comment])).rows[0];
      }
      const finance = require('./finance-ops');
      if (history) await finance.updateHistoryPayment(q, op, history.payload, saved, article.title);
      else await finance.updateManualPayment(q, id, saved, article.title);
    }
    return { id, revision: op.revision + 1 };
  });
}
module.exports = { audit, change, checkOpening: cashboxes.assertCanPostAt };
