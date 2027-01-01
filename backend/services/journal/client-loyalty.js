'use strict';
// Local balances, passes and masked certificate data for the visit card.
const { db } = require('../../db');
const passes = require('../abonements/journal');
const clientSummary = require('./client-summary');
const m = require('./model');

const HISTORY_LIMIT = 200;
// Статусы YClients, после которых сертификат уже не используется.
const INACTIVE_SLUG = /expired|used|finish|closed|block|cancel|deactiv|archiv/i;

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const day = v => (v ? String(v).slice(0, 10) : null);
const pastDay = (date, todayKey) => !!date && date < todayKey;
function mskToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(now);
}

function cardView(c, linkedCardId) {
  return {
    kind: 'card',
    id: num(c?.id),
    number: c?.number != null ? String(c.number) : null,
    title: String(c?.type?.title || 'Карта лояльности'),
    network: c?.salon_group?.title ? String(c.salon_group.title) : null,
    balance: num(c?.balance) ?? 0,
    points: num(c?.points) ?? 0,
    maxDiscountPercent: num(c?.max_discount_percent) ?? 0,
    maxDiscountAmount: num(c?.max_discount_amount) ?? 0,
    soldAmount: num(c?.sold_amount) ?? 0,
    paidAmount: num(c?.paid_amount) ?? 0,
    visits: num(c?.visits_count) ?? 0,
    programs: (Array.isArray(c?.programs) ? c.programs : []).map(p => String(p?.title || p?.name || '')).filter(Boolean),
    linked: linkedCardId != null && num(c?.id) === Number(linkedCardId),
    active: true,
    history: null,
  };
}

function certificateView(c, todayKey) {
  const expires = day(c?.expiration_date);
  const balance = num(c?.balance) ?? 0;
  const slug = String(c?.status?.slug || '');
  return {
    kind: 'certificate',
    id: num(c?.id),
    number: c?.number != null ? String(c.number) : null,
    title: String(c?.type?.title || 'Сертификат'),
    status: c?.status?.title ? String(c.status.title) : null,
    created: day(c?.created_date),
    expires,
    balance,
    nominal: num(c?.default_balance) ?? num(c?.type?.balance),
    appliesTo: c?.type?.item_type?.title ? String(c.type.item_type.title) : null,
    active: balance > 0 && !pastDay(expires, todayKey) && !INACTIVE_SLUG.test(slug),
  };
}

const HISTORY_SQL = `SELECT yclients_card_id, txn_date, created_at, amount, title, type FROM loyalty_card_transactions
  WHERE salon_id=$1 AND client_id=$2 ORDER BY COALESCE(txn_date, created_at) DESC NULLS LAST, id DESC LIMIT ${HISTORY_LIMIT}`;
const LINKED_CARD_SQL = 'SELECT yclients_card_id FROM clients WHERE salon_id=$1 AND id=$2';

// Операции карты — только те, что записаны за этой картой; строки без id карты
// принадлежат привязанной карте программы салона (так их пишет loyalty.js).
function historyFor(card, rows, linkedCardId) {
  return rows.filter(r => r.yclients_card_id != null
    ? Number(r.yclients_card_id) === card.id
    : linkedCardId != null && card.id === Number(linkedCardId))
    .map(r => {
      const at = r.txn_date || r.created_at;
      return { date: at ? mskToday(new Date(at)) : null, title: String(r.title || (Number(r.amount) >= 0 ? 'Начисление' : 'Списание')), amount: Number(r.amount) || 0 };
    });
}

async function load(salonId, query = {}, deps = {}) {
  const { client, ph } = await clientSummary.resolveClient(salonId, query);
  if (!client && query.ycClientId) m.fail('Клиент не найден.', 404);
  const todayKey = mskToday(deps.now || new Date());
  const errors = {};
  let cards = [], certificates = [];
  if (client) {
    try {
      const linked = await db.oneOrNone(LINKED_CARD_SQL, [salonId, client.id]);
      if (linked?.yclients_card_id != null || client.bonus_balance != null) {
        const card = cardView({ id: linked?.yclients_card_id, balance: client.bonus_balance,
          visits_count: client.visits_count }, linked?.yclients_card_id);
        card.history = historyFor(card, await db.any(HISTORY_SQL, [salonId, client.id]), linked?.yclients_card_id);
        cards.push(card);
      }
    } catch {
      cards = null;
      errors.cards = 'Не удалось загрузить баланс.';
    }
    if (deps.viewCertificates) {
      try {
        const result = await require('../certificates').forClient(require('../../db').pool, salonId, null, { id: client.id });
        certificates = result.items.map(item => certificateView({
          id: item.id, number: item.code, balance: item.balance, status: { slug: item.status },
          created_date: mskToday(new Date(item.soldAt)), expiration_date: item.expiresOn,
        }, todayKey));
      } catch {
        certificates = null;
        errors.certificates = 'Не удалось загрузить сертификаты.';
      }
    }
  }

  let abonements = [];
  if (client && deps.localPasses) {
    try {
      abonements = await passes.forClient(salonId, client.id, todayKey);
    } catch {
      abonements = null;
      errors.abonements = 'Не удалось загрузить локальные абонементы.';
    }
  }

  return { clientId: client?.id ?? null, name: client?.name || null, phone: ph, cards, abonements, certificates, errors };
}

module.exports = { load, cardView, certificateView, historyFor, HISTORY_SQL, LINKED_CARD_SQL };
