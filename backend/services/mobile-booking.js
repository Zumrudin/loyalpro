'use strict';
const crypto = require('crypto');
const config = require('../config');
const { withTransaction } = require('../db');
const journal = require('./journal');
const model = require('./journal/model');
const visits = require('./mobile-visits');
const sessions = require('./journal/sessions');
const sources = require('./journal/sources');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::00(?:\.0{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/;

function operationId(sessionToken, salonId, clientId, bookingId, newDateTime, requested) {
  if (requested != null) {
    if (!UUID.test(String(requested))) model.fail('Некорректный ключ операции.');
    return String(requested).toLowerCase();
  }
  const digest = crypto.createHmac('sha256', config.JWT_SECRET)
    .update(JSON.stringify(['mobile-reschedule', sessionToken, salonId, clientId, String(bookingId), newDateTime]))
    .digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function slots(client, bookingId, date) {
  model.dateKey(date);
  const visit = await visits.one(client, bookingId);
  if (!['waiting','confirmed'].includes(visit.status) || visit.at.ms <= Date.now()) model.fail('Запись нельзя перенести.',409);
  const salon = await journal.salonFor(client.salonId);
  return journal.availability(salon, {date, staffId:Number(visit.record.staff_id)}, visit.record, sources.local(salon))
    .then(({slots,duration}) => ({slots,duration}));
}

async function change(client, bookingId, action, at, requestedKey, now) {
  const request = {clientId:client.clientId, bookingId:model.nonZeroId(bookingId), action, target:at?.ms ?? null};
  const hash = model.fingerprint(request);
  if (requestedKey != null && !UUID.test(String(requestedKey))) model.fail('Некорректный ключ операции.');
  return withTransaction(async conn => {
    const query = conn.query.bind(conn);
    await sessions.lockSalon(conn, client.salonId);
    const visit = await visits.one(client,bookingId,query);
    const key = operationId(client.sessionToken,client.salonId,client.clientId,bookingId,
      [action, at?.ms, visit.record._sync?.outboxId || null],requestedKey);
    const previous = (await query('SELECT request_hash FROM journal_outbox WHERE salon_id=$1 AND session_id=$2',[client.salonId,key])).rows[0];
    if (previous && previous.request_hash !== hash) model.fail('Ключ операции уже использован.',409);
    const status = action === 'cancel' ? 'no_show' : 'confirmed';
    const result = action === 'move' ? {recordId:Number(bookingId),dateTime:new Date(at.ms).toISOString()} : {status};
    if (at ? visit.at.ms === at.ms : visit.status === status) return {...result,duplicate:true};
    if (previous) model.fail('После этой операции запись изменилась. Обновите карточку.',409);
    if (!['waiting','confirmed'].includes(visit.status) || visit.at.ms <= now) model.fail('Запись нельзя изменить в текущем статусе.',409);
    if (action === 'confirm' && visit.at.ms-now > 86400000) model.fail('Подтверждение доступно только за 24 часа до визита.',409);
    const id = model.nonZeroId(visit.row.journal_id);
    const session = sessions.parseSession({sessionId:key, recordId:id, ...(at
      ? {move:{date:at.date,time:at.time,staffId:Number(visit.record.staff_id)}} : {status:action})});
    const {overlay,steps,audit,beforeRecord} = await sessions.validate(client.salonId,session);
    const stored = require('./journal/audit').attach(overlay,audit,{name:'Клиент'});
    const { rows } = await query(`INSERT INTO journal_outbox(salon_id,session_id,request_hash,yclients_record_id,create_outbox_id,status,steps,overlay)
      VALUES($1,$2,$3,$4,$5,'queued',$6,$7) RETURNING id`,[client.salonId,key,hash,id>0?id:null,id<0?-id:null,
      JSON.stringify(steps.map(step=>({...step,state:'done'}))),JSON.stringify({...stored,localVisit:true})]);
    await require('./notifications/local-events').enqueue(client.salonId, rows[0], {
      recordId: id > 0 ? id : null, createOutboxId: id < 0 ? -id : null, overlay, beforeRecord,
    }, query);
    return {...result,duplicate:false};
  });
}
async function reschedule(client, bookingId, newDateTime, requestedOperationId, now = Date.now()) {
  if (typeof newDateTime !== 'string' || !DATETIME.test(newDateTime)) model.fail('Укажите новую дату и время.');
  const at = model.moscowParts(newDateTime);
  if (!at || at.ms <= now) model.fail('Новое время визита должно быть в будущем.');
  return change(client,bookingId,'move',at,requestedOperationId,now);
}
async function attendance(client, bookingId, action, key) {
  if (!['confirm','cancel'].includes(action)) model.fail('Некорректное действие.');
  const result = await change(client,bookingId,action,null,key,Date.now());
  const folders = require('./paper-folders');
  await folders.safely(() => folders.reconcile(client.salonId,client.clientId));
  return result;
}
module.exports = { reschedule, attendance, slots, operationId };
