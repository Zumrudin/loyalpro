'use strict';

const loyalty = require('../local-loyalty');
const { fail } = require('./model');

// Only creates written by this version participate. The parent holds the
// current settlement, each change posts an immutable signed transaction.
async function settle(q, salonId, createId, visit) {
  const keys = [salonId, createId];
  const parent = (await q(`SELECT overlay->'localCashback' AS reward FROM journal_outbox
    WHERE salon_id=$1 AND id=$2 AND yclients_record_id IS NULL
      AND overlay->>'kind'='create' AND overlay->>'localVisit'='true'
      AND overlay ? 'localCashback' FOR UPDATE`, keys)).rows[0];
  if (!parent?.reward) return;
  const prior = parent.reward;
  const {summary, items} = visit.options;
  const eligible = visit.attendance === 1 && summary.total > 0 && summary.due === 0 &&
    !summary.discount && !summary.bonusSpent && !summary.hasAbonement &&
    !items.some(i => i.discountPercent > 0) &&
    Math.round((summary.paidConfirmed + summary.paidQueued) * 100) === Math.round(summary.total * 100) &&
    !visit.options.payments.some(p => p.method === 'gift_certificate');
  if (prior.clientId && Number(prior.clientId) !== Number(visit.clientId)) fail('Сначала отмените оплату исходного клиента.', 409);
  if (eligible && prior.paid === summary.total) return;
  if (!eligible && !prior.paid) return;
  if (!visit.clientId) return;
  const client = await loyalty.lockClient(q, salonId, visit.clientId);
  if (!client) fail('Клиент не найден.', 409);
  const settings = (await q('SELECT levels,service_cashback,bonuses_enabled FROM loyalty_settings WHERE salon_id=$1', [salonId])).rows[0];
  const levels = settings?.levels;
  const paid = eligible ? summary.total : 0;
  const spent = Number(client.total_spent) - (prior.paid || 0) + paid;
  const level = loyalty.levelFor(spent, levels);
  let amount = 0;
  if (eligible && level && settings.bonuses_enabled && loyalty.hasCard(client)) {
    const rates = visit.services.map(s => settings.service_cashback?.[String(s.id)] ?? 0);
    const pct = Math.max(Number(level.cashback ?? 5), ...rates);
    if (pct >= 0 && pct <= 100) amount = Math.floor(Math.round(paid * 100) * pct / 10000);
  }
  const delta = amount - (prior.amount || 0);
  if (client.bonus_balance + delta < 0) fail('Кэшбэк уже использован. Проверьте баланс перед отменой оплаты.', 409);
  if (delta) await loyalty.post(q, salonId, client, delta,
    (delta > 0 ? 'Кэшбэк' : 'Отмена кэшбэка') + ' за визит №' + createId);
  await q(`UPDATE clients SET total_spent=$3, visits_count=COALESCE(visits_count,0)+$4,
    loyalty_level=COALESCE($5,loyalty_level),updated_at=now() WHERE salon_id=$1 AND id=$2`,
  [salonId, client.id, spent, Number(eligible) - Number(!!prior.paid), level?.key]);
  await q(`UPDATE journal_outbox SET overlay=jsonb_set(overlay,'{localCashback}',$3::jsonb)
    WHERE salon_id=$1 AND id=$2`, [...keys, JSON.stringify(eligible ? {clientId:client.id, paid, amount} : {})]);
}

module.exports = {settle};
