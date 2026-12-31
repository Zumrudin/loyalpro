'use strict';
const { db } = require('../../db');
const m = require('./model');
const { ycHeaders } = require('../yclients');
const { YC } = require('../../config');
const axios = require('axios');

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

async function readPage(salon, url, page) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await axios.get(url, { headers: ycHeaders(salon), params: { page, count: 100 }, timeout: 30000 });
      return response.data;
    } catch (error) {
      const status = error.response?.status;
      if (status === 404 && page === 1) return null;
      if (attempt >= 3 || (status && status !== 429 && status < 500)) throw new Error('Comments request failed');
      const retryAfter = Number(error.response?.headers?.['retry-after']);
      const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2 ** attempt;
      if (seconds > 120) throw new Error('Comments import rate limited');
      await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    }
  }
}

async function importClient(salon, client) {
  const source = client.yclients_client_id;
  const url = YC+'/company/'+salon.yclients_company_id+'/clients/'+source+'/comments';
  const seen = new Set();
  for (let page=1; ; page++) {
    const data = await readPage(salon, url, page);
    if (data === null) return null;
    if (!data.success || !Array.isArray(data.data) || !Number.isSafeInteger(Number(data.meta?.count)) || data.meta.count == null) throw new Error('Invalid comments response');
    for (const row of data.data) {
      if (!Number.isSafeInteger(Number(row.id)) || Number(row.id)<=0 || seen.has(String(row.id)) || typeof row.text !== 'string' || !Number.isFinite(Date.parse(row.create_date))) throw new Error('Invalid comment or pagination');
      seen.add(String(row.id));
      await db.query(`INSERT INTO patient_card_comments (salon_id,client_id,source_key,author,created_at,body)
        SELECT salon_id,id,$4,$5,$6,$7 FROM clients WHERE salon_id=$1 AND id=$2 AND yclients_client_id=$3
        ON CONFLICT(salon_id,client_id,source_key) DO UPDATE SET author=EXCLUDED.author,created_at=EXCLUDED.created_at,body=EXCLUDED.body`,
        [salon.id,client.id,source,'yc:'+row.id,row.user?.name || 'Автор не указан',row.create_date,row.text]);
    }
    if (seen.size >= Number(data.meta.count)) return seen.size;
    if (!data.data.length) throw new Error('Incomplete history');
  }
}
module.exports = { list, add, remove, importClient };
