'use strict';
const { db } = require('../../db');
const m = require('./model');

async function list(salon, client, deleteUser = null) {
  if (!await db.oneOrNone('SELECT id FROM clients WHERE salon_id=$1 AND id=$2', [salon, client])) m.fail('Клиент не найден.', 404);
  const entries = await db.any(`SELECT author, created_at AS "createdAt", body,
    CASE WHEN source_key LIKE ('local:' || $3::text || ':%') THEN id::text END AS "removeKey"
    FROM patient_card_comments
    WHERE salon_id=$1 AND client_id=$2 AND body<>'' ORDER BY created_at,id`, [salon, client, deleteUser]);
  return { entries };
}

async function add(salon, client, user, input) {
  const body = typeof input?.body === 'string' && input.body.trim();
  if (!body || body.length > 10000) m.fail('Введите комментарий длиной до 10 000 символов.');
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(input.requestId)) m.fail('Некорректный идентификатор.');
  const result = await db.oneOrNone(`INSERT INTO patient_card_comments (salon_id,client_id,source_key,author,body)
    SELECT c.salon_id,c.id,$4,u.name,$5 FROM clients c JOIN users u ON u.salon_id=c.salon_id
    WHERE c.salon_id=$1 AND c.id=$2 AND u.id=$3
    ON CONFLICT(salon_id,client_id,source_key) DO UPDATE SET source_key=EXCLUDED.source_key
    WHERE patient_card_comments.body=EXCLUDED.body RETURNING id`, [salon,client,user,'local:'+user+':'+input.requestId,body]);
  if (!result) m.fail('Комментарий не сохранён.', 409);
  return { id: result.id };
}

// Retain the request key so a delayed POST cannot recreate a deleted entry.
async function remove(salon, client, user, key) {
  if (!/^[1-9]\d{0,18}$/.test(key)) m.fail('Некорректный комментарий.');
  const result = await db.oneOrNone(`UPDATE patient_card_comments SET body=''
    WHERE salon_id=$1 AND client_id=$2 AND id=$3 AND source_key LIKE ('local:' || $4::text || ':%')
    RETURNING id`, [salon, client, key, user]);
  if (!result) m.fail('Комментарий не найден.', 404);
  return { ok: true };
}

async function importClient() {
  m.fail('Импорт отключён.', 410, 'yclients_retired');
}
module.exports = { list, add, remove, importClient };
