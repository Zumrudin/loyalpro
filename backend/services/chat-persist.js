'use strict';
// Персист исходящих касаний в chatpush_messages вне обычного эхо-пути.
// Вынесено из routes/chat.js (Task 10, «Отдел заботы») без изменения логики —
// используется и ручной отправкой оператора (routes/chat.js), и care-воркером
// (services/care/worker.js).
const { db } = require('../db');
const config = require('../config');
const { phoneMatchCandidates, dialogKey } = require('./chat');
// Признак группы берём ШИРОКИЙ (`agent/group-chat`, ловит и WhatsApp-jid
// «@g.us»/«@broadcast»), а не узкий `chat.isGroupChatId`: тот зеркалит
// DIALOG_KEY_SQL и выражение индекса, расширять его нельзя. Здесь важно не
// разнести по «номеру чата» переписку, где номер у каждого сообщения свой.
const { isGroupChatId } = require('./agent/group-chat');
const chatpush = require('./chatpush');
const chatEvents = require('./chat-events');
const pendingReplies = require('./agent/pending-replies');
const { createLogger } = require('../logger');
const logger = createLogger('Chat');

// Сохранить исходящее в WhatsApp СРАЗУ при отправке + запушить в SSE.
// Chatpush перестал слать эхо наших WhatsApp-отправок (см. services/chatpush) —
// без этого сообщение живёт лишь оптимистичным пузырём и пропадает после
// перезагрузки. tdlib/max эхо шлют исправно, их сохраняет вебхук — не трогаем.
// external_message_id = api:<delivery_id>: если эхо вернётся, вебхук дедупит по
// нему (chatpush.deliveryIdFromWhatsappEchoId). Эхо СВОЕГО шлюза может прийти РАНЬШЕ этого персиста — вебхук кладёт его под
// тот же ключ api:<delivery_id>; ON CONFLICT тогда лишь поправляет authored_by.
// authoredBy — кто автор строки (`agent` | `operator` | `system` | null). До
// 09.08.2026 персист его не выставлял вовсе, потому что им пользовались только
// пути, чьё эхо всё равно приходило и проставляло автора само. Реплики Милы в
// WhatsApp такого эха могут не дождаться (инцидент 2026-08-09): вебхук на нашей
// же строке уходит в ветку дедупа и до classify не доходит, поэтому автора
// обязан проставить сам отправитель — иначе в «Чате» ответ бота неотличим от
// строки со сбоем классификации.
async function persistWhatsappOutgoing(salonId, { delivery, phone, chatId, text, msgType, fileUrl, mimeType, authoredBy = null }) {
  if (!salonId || !delivery || delivery.id == null) return;
  let clientId = null;
  try {
    const cands = phoneMatchCandidates(phone);
    if (cands.length) {
      const row = await db.oneOrNone(
        'SELECT id FROM clients WHERE salon_id=$1 AND phone = ANY($2) LIMIT 1', [salonId, cands]);
      clientId = row?.id || null;
    }
  } catch (e) { logger.warn(`client match failed for ${phone}: ${e.message}`); }

  const ts = Math.floor(Date.now() / 1000);
  const externalId = chatpush.ownOutgoingExternalId(delivery.id);
  const ins = await db.query(
    `INSERT INTO chatpush_messages
       (salon_id, client_id, customer_id, channel, direction, external_message_id,
        msg_type, text, file_url, mime_type, phone, chat_id, msg_ts, authored_by)
     VALUES ($1,$2,$3,'whatsapp','outgoing',$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (salon_id, external_message_id) DO UPDATE SET authored_by = EXCLUDED.authored_by
       WHERE EXCLUDED.authored_by IS NOT NULL AND chatpush_messages.authored_by IS DISTINCT FROM EXCLUDED.authored_by
     RETURNING id, (xmax = 0) AS inserted`,
    [salonId, clientId, config.CHATPUSH.customerId, externalId,
     msgType, text || '', fileUrl, mimeType, phone, chatId, ts, authoredBy]
  );
  // inserted=false — строку первым положило эхо шлюза: автора поправили, но в SSE она уже ушла.
  if (ins.rowCount > 0 && ins.rows[0].inserted !== false) {
    pendingReplies.acknowledge(salonId, dialogKey({ phone, chat_id: chatId }), [{ text, msg_ts: ts }]);
    chatEvents.emit(salonId, {
      type: 'message',
      dialogKey: dialogKey({ phone, chat_id: chatId }),
      message: {
        id: ins.rows[0].id, direction: 'outgoing', channel: 'whatsapp',
        msg_type: msgType, text: text || '',
        file_url: fileUrl, mime_type: mimeType, sender_name: null, msg_ts: ts,
      },
    });
  }
}

// Номер клиента может стать известен ПОСРЕДИ переписки: в Telegram/MAX он скрыт,
// пока клиент не пришлёт его текстом (и не попадёт в клиентскую базу) — после
// этого Chatpush начинает слать его в событиях. Ключ диалога («phone, иначе
// chat_id») из-за этого прыгает, и одна переписка выглядит в «Чате» как ДВА
// диалога: начало под chat_id, продолжение под номером (на проде так было
// расщеплено 6 чатов, инцидент 2026-08-10). Как только номер известен,
// дописываем его СТАРЫМ строкам того же чата — вся история собирается под одним
// ключом. Только ЛИЧНЫЕ чаты: в группе `phone` — это номер УЧАСТНИКА, у каждого
// сообщения свой, общего «номера чата» там нет и ключ всё равно строится от
// chat_id. Best-effort: вызывающий не должен падать из-за косметики.
async function adoptPhoneForChat(salonId, chatId, phone, scope = null) {
  const cid = String(chatId || '').trim();
  const ph = String(phone || '').trim();
  if (!salonId || !cid || !ph || isGroupChatId(cid)) return 0;
  // MAX gateway identity is local to this account/channel. Do not adopt a
  // colliding ID from Telegram, a previous provider, or another MAX account.
  if (scope) {
    if (scope.channel !== 'max' || scope.provider !== 'gateway' || !Number.isSafeInteger(Number(scope.accountId)) || Number(scope.accountId) <= 0) return 0;
    const r = await db.query(`UPDATE chatpush_messages m SET phone=$3
      WHERE m.salon_id=$1 AND m.chat_id=$2 AND (m.phone IS NULL OR m.phone='')
        AND m.channel='max' AND m.provider='gateway' AND m.customer_id=$4
        AND NOT EXISTS (SELECT 1 FROM chatpush_messages other
          WHERE other.salon_id=$1 AND other.chat_id=$2 AND other.channel='max'
            AND NULLIF(other.phone,'') IS NOT NULL AND other.phone<>ALL($5))
        AND NOT EXISTS (SELECT 1 FROM agent_dialogs d WHERE d.salon_id=$1
          AND d.dialog_key=ANY($6) AND (d.status IS DISTINCT FROM 'bot' OR d.dirty
            OR COALESCE(d.collected,'{}'::jsonb)<>'{}'::jsonb))
        AND NOT EXISTS (SELECT 1 FROM agent_followups f WHERE f.salon_id=$1
          AND f.dialog_key=ANY($6) AND f.status='scheduled')`,
    [salonId, cid, ph, Number(scope.accountId), phoneMatchCandidates(ph), [cid, ph]]);
    return r.rowCount || 0;
  }
  const r = await db.query(
    `UPDATE chatpush_messages SET phone = $3
      WHERE salon_id = $1 AND chat_id = $2 AND (phone IS NULL OR phone = '')`,
    [salonId, cid, ph]);
  return r.rowCount || 0;
}

module.exports = { persistWhatsappOutgoing, adoptPhoneForChat };
