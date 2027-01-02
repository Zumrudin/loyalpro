'use strict';

const loyalty = require('../local-loyalty');
const { response } = require('./protocol');

function createLocal(store, salonId) {
  const { q } = store;
  async function register(phone, name, birthday) {
    await q('BEGIN');
    try {
      await q('SELECT pg_advisory_xact_lock($1::int,$2::int)', [31841,salonId]);
      const previous = await store.registration(phone);
      let client = await loyalty.lookup(salonId, phone, q, true);
      // A prior external write may already have succeeded. Never reissue it.
      if ((previous.stage && previous.stage !== 'done') ||
          (previous.stage === 'done' && (!client || (previous.local
            ? String(client.id) !== previous.clientId
            : !client.yclients_card_id || String(client.yclients_card_id) !== previous.cardId)))) {
        await q('ROLLBACK');
        return {stage:'review'};
      }
      if (!client && !name) { await q('ROLLBACK'); return null; }
      if (!loyalty.hasCard(client) && !name) { await q('ROLLBACK'); return null; }
      if (!client) {
        client = (await q(`INSERT INTO clients(salon_id,name,phone,birthday) VALUES($1,$2,$3,$4)
          RETURNING id,bonus_balance`, [salonId,name,phone,birthday])).rows[0];
      }
      const issue = !previous.stage && !loyalty.hasCard(client);
      const welcome = issue && await loyalty.enabled(q,salonId);
      if (issue) {
        await q(`UPDATE clients SET local_card_at=NOW(), birthday=COALESCE(birthday,$3),updated_at=NOW()
          WHERE salon_id=$1 AND id=$2`, [salonId, client.id, birthday]);
        if (welcome) await loyalty.credit(q, salonId, client, 500, 'Приветственные бонусы за регистрацию в MAX');
      }
      const state = { stage:'done', local:true, clientId:String(client.id), welcome: welcome || !!previous.welcome };
      await store.saveRegistration(phone, state);
      await q('UPDATE max_loyalty_registrations SET synced=TRUE WHERE salon_id=$1 AND phone=$2', [salonId,phone]);
      await q('COMMIT');
      return {...state, welcome};
    } catch (e) { await q('ROLLBACK'); throw e; }
  }

  async function balance(state) {
    const row = await loyalty.lookup(salonId, state.phone, q);
    if (!loyalty.hasCard(row) || (state.local ? state.clientId !== String(row.id)
      : !row.yclients_card_id || state.cardId !== String(row.yclients_card_id))) return null;
    return response(`Ваш баланс: ${row.bonus_balance.toLocaleString('ru-RU')} бонусов`);
  }
  return {register, balance};
}

module.exports = { createLocal };
