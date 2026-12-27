'use strict';

const numbers = require('./numbers');
const { isDeepStrictEqual } = require('util');
const rules = require('./rules');
const {todayMsk:today} = require('../../utils/period');

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
function id(value) {
  if (!['string','number'].includes(typeof value) || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647)
    fail('Некорректный идентификатор.');
  return Number(value);
}
function label(value, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f]/.test(value))
    fail('Проверьте заполнение текстового поля.');
  return value.trim();
}
function found(result) {
  if (!result.rows.length) fail('Объект не найден.', 404);
  return result.rows[0];
}

const serviceSql = `SELECT s.id,s.title,g.id AS "categoryId",g.title AS category FROM service_catalog s
  LEFT JOIN service_categories g ON g.salon_id=s.salon_id AND g.id=s.category_id
  WHERE s.salon_id=$1 AND s.active`;
async function catalog(c, salon) {
  const groups = await c.query('SELECT id,title FROM abonement_groups WHERE salon_id=$1 AND NOT archived ORDER BY title,id',[salon]);
  const types = await c.query('SELECT id,group_id,definition,archived FROM abonement_types WHERE salon_id=$1 ORDER BY archived,definition->>\'title\',id',[salon]);
  const services = await c.query(serviceSql + ' ORDER BY s.title,s.id',[salon]);
  return { groups:groups.rows, services:services.rows,
    types:types.rows.map(r => ({ ...r.definition, id:r.id, groupId:r.group_id, archived:r.archived })) };
}
async function group(c, salon, key, body) {
  if (key && body.archived === true) {
    found(await c.query('UPDATE abonement_groups SET archived=true WHERE salon_id=$1 AND id=$2 RETURNING id',[salon,key]));
    await c.query('UPDATE abonement_types SET group_id=NULL WHERE salon_id=$1 AND group_id=$2',[salon,key]);
    return {id:key};
  }
  const title = label(body.title);
  return found(key
    ? await c.query('UPDATE abonement_groups SET title=$3 WHERE salon_id=$1 AND id=$2 AND NOT archived RETURNING id',[salon,key,title])
    : await c.query('INSERT INTO abonement_groups(salon_id,title) VALUES($1,$2) RETURNING id',[salon,title]));
}
async function resolveServices(c,salon,type) {
  if (!Array.isArray(type.services) || !type.services.length || type.services.length > 1000)
    fail('Выберите от 1 до 1000 услуг.');
  const ids = type.services.map(s => id(s?.id));
  const result = await c.query(serviceSql+' AND s.id=ANY($2::int[]) FOR SHARE OF s',[salon,ids]);
  const names = new Map(result.rows.map(r => [r.id,r]));
  if (names.size !== ids.length) fail('Есть недоступные или повторяющиеся услуги.');
  return rules.normalizeType({...type, services:type.services.map((s,i) => {
    const row = names.get(ids[i]);
    if (s.poolId != null && (!row.categoryId || s.poolId !== 'category:'+row.categoryId))
      fail('Услуга не входит в выбранную категорию.');
    return {id:ids[i],title:row.title,limit:s.limit,poolId:s.poolId};
  })});
}
async function addMissingServices(c,salon,key,actor,services) {
  const day = today();
  const {rows} = await c.query(`SELECT id,state FROM abonement_passes
    WHERE salon_id=$1 AND type_id=$2 ORDER BY id FOR UPDATE`,[salon,key]);
  const changes = [];
  for (const {id,state} of rows) {
    if (state.type.mode !== 'shared' || !['active','issued'].includes(rules.status(state,day))) continue;
    const existing = new Set(state.type.services.map(s=>s.id));
    const added = services.filter(s=>!existing.has(s.id));
    if (added.length) changes.push({id,added});
  }
  if (!changes.length) return 0;
  // Update only the service list. Keep the original terms and balance intact.
  const result = await c.query(`WITH updated AS (
    UPDATE abonement_passes p SET state=jsonb_set(p.state,'{type,services}',(p.state#>'{type,services}') || x.added)
    FROM jsonb_to_recordset($3::jsonb) AS x(id int,added jsonb)
    WHERE p.salon_id=$1 AND p.type_id=$2 AND p.id=x.id
    RETURNING p.salon_id,p.id,x.added
  )
  INSERT INTO abonement_events(salon_id,pass_id,actor_id,payload)
    SELECT salon_id,id,$4,jsonb_build_object('kind','services_added','services',added) FROM updated`,
    [salon,key,JSON.stringify(changes),actor]);
  return result.rowCount;
}
async function saveType(c,salon,key,body,actor) {
  const apply = body.applyToExisting === true;
  if (apply && (!key || body.mode !== 'shared')) fail('Добавить услуги можно только для типа с общим балансом.');
  if (key && typeof body.archived === 'boolean' && Object.keys(body).length === 1)
    return found(await c.query('UPDATE abonement_types SET archived=$3 WHERE salon_id=$1 AND id=$2 RETURNING id',[salon,key,body.archived]));
  const type = await resolveServices(c,salon,body);
  const {groupId, ...definition} = type;
  if (groupId != null) found(await c.query('SELECT id FROM abonement_groups WHERE salon_id=$1 AND id=$2 AND NOT archived FOR SHARE',[salon,id(groupId)]));
  const params = [salon,groupId,definition];
  if (!key) return found(await c.query('INSERT INTO abonement_types(salon_id,group_id,definition) VALUES($1,$2,$3) RETURNING id',params));
  const old = found(await c.query('SELECT definition,archived FROM abonement_types WHERE salon_id=$1 AND id=$2 FOR UPDATE',[salon,key]));
  if (apply && (old.archived || old.definition.mode !== 'shared')) fail('Обновите список типов абонементов.',409);
  if ((await c.query('SELECT 1 FROM abonement_passes WHERE salon_id=$1 AND type_id=$2 LIMIT 1',[salon,key])).rowCount) {
    const before = old.definition;
    const ids = new Map(definition.services.map(s=>[s.id,s.poolId]));
    if (before.mode !== definition.mode || before.services.some(s=>!ids.has(s.id) || ids.get(s.id) !== s.poolId) ||
        (before.mode === 'split' && ids.size !== before.services.length))
      fail('После выпуска нельзя удалить услугу, изменить режим или расширить раздельный баланс. Создайте новый тип.',409);
  }
  const saved = found(await c.query('UPDATE abonement_types SET group_id=$2,definition=$3 WHERE salon_id=$1 AND id=$4 RETURNING id',[...params,key]));
  if (apply) saved.updatedPasses = await addMissingServices(c,salon,key,id(actor),definition.services);
  return saved;
}

function search(q) {
  return q == null || q === '' ? '' : label(q,100);
}
async function clients(c,salon,q) {
  const term = search(q);
  if (!term) return {clients:[]};
  const result = await c.query(`SELECT id,name FROM clients WHERE salon_id=$1
    AND (strpos(lower(name),lower($2))>0 OR id::text=$2) ORDER BY name,id LIMIT 30`,[salon,term]);
  return { clients:result.rows };
}
const passSql = `FROM abonement_passes p JOIN clients c ON c.salon_id=p.salon_id AND c.id=p.client_id
  WHERE p.salon_id=$1`;
function view(row, day) {
  const state = rules.materialize(row.state, day);
  return {...state, id:row.id, number:row.number, clientId:row.client_id, clientName:row.name,
    status:rules.status(state,day), source:row.external_id == null ? 'local' : 'yclients'};
}
async function passes(c,salon,{q,offset=0}) {
  if (!/^\d{1,9}$/.test(String(offset))) fail('Некорректная страница.');
  const filter = passSql + ` AND ($2='' OR strpos(lower(p.number),lower($2))>0
    OR strpos(lower(c.name),lower($2))>0 OR strpos(lower(p.state->'type'->>'title'),lower($2))>0)`;
  const args = [salon,search(q)];
  const rows = await c.query('SELECT p.*,c.name '+filter+' ORDER BY p.id DESC LIMIT 50 OFFSET $3',[...args,Number(offset)]);
  const total = await c.query('SELECT count(*) '+filter,args);
  const day = today();
  return {passes:rows.rows.map(r=>view(r,day)),total:Number(total.rows[0].count)};
}
async function detail(c,salon,key) {
  const params = [salon,key];
  const row = found(await c.query('SELECT p.*,c.name '+passSql+' AND p.id=$2 FOR SHARE OF p',params));
  const events = await c.query(`SELECT occurred_at,actor_id,payload FROM abonement_events
    WHERE salon_id=$1 AND pass_id=$2 ORDER BY occurred_at DESC,id DESC`,params);
  return {pass:view(row,today()),events:events.rows.map(r=>({...r.payload,occurredAt:r.occurred_at,actorId:r.actor_id}))};
}

function parseAction(body) {
  const {kind} = body;
  if (!['use','freeze','unfreeze','activate','cancel','adjust','extend'].includes(kind)) fail('Неизвестная операция.');
  const action = {kind};
  if (kind === 'use' || kind === 'adjust') {
    if (kind === 'use' || body.serviceId != null) action.serviceId = id(body.serviceId);
    action.quantity = body.quantity;
    if (!Number.isSafeInteger(action.quantity)) fail('Укажите количество.');
  }
  if (kind === 'extend' || (kind === 'freeze' && body.days != null)) action.days = id(body.days);
  if (['cancel','adjust','extend'].includes(kind) || body.reason) action.reason = label(body.reason,300);
  return action;
}
async function issueType(c, salon, typeId) {
  const type = found(await c.query('SELECT definition,group_id FROM abonement_types WHERE salon_id=$1 AND id=$2 AND NOT archived FOR SHARE',[salon,typeId]));
  return resolveServices(c,salon,{...type.definition,groupId:type.group_id});
}
// Serialize manual issue, import and pending sale reservations for a salon and code.
async function numberReserved(c, salon, code) {
  await c.query('SELECT pg_advisory_xact_lock($1,hashtext($2))',[salon,'pass:'+code]);
  return (await numbers.reserved(c,salon,[code])).has(code);
}
async function insertIssuedPass(c, salon, {clientId,typeId,type,number,issuedOn=today(),fromReservation=false}) {
  const state = rules.issue(type,issuedOn);
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = number || numbers.generate();
    if (!fromReservation && await numberReserved(c,salon,code)) {
      if (number) fail('Код уже зарезервирован продажей.',409);
      continue;
    }
    const conflict = number ? '' : ' ON CONFLICT(salon_id,number) DO NOTHING';
    const { rows } = await c.query(`INSERT INTO abonement_passes(salon_id,client_id,type_id,number,state)
      VALUES($1,$2,$3,$4,$5)${conflict} RETURNING id,number`,[salon,clientId,typeId,code,state]);
    if (rows[0]) return rows[0];
  }
  fail('Не удалось выделить номер абонемента. Повторите операцию.',409);
}
async function recordEvent(c, salon, passId, actor, payload, requestId = null) {
  await c.query('INSERT INTO abonement_events(salon_id,pass_id,actor_id,request_id,payload) VALUES($1,$2,$3,$4,$5)',
    [salon,passId,actor,requestId,payload]);
}
async function mutate(c,salon,actor,key,body) {
  const request = body.requestId;
  if (typeof request !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(request)) fail('Нужен идентификатор операции.');
  const payload = key ? parseAction(body) : {kind:'issue',clientId:id(body.clientId),typeId:id(body.typeId),
    number:body.number == null || body.number === '' ? null : label(body.number,100)};
  // Serialize retries even before the pass exists. Other requests lock just the affected pass.
  await c.query('SELECT pg_advisory_xact_lock($1,hashtext(lower($2)))',[salon,request]);
  const prior = (await c.query('SELECT pass_id,payload,actor_id FROM abonement_events WHERE salon_id=$1 AND request_id=$2',[salon,request])).rows[0];
  if (prior) {
    if ((key && key !== prior.pass_id) || prior.actor_id !== actor || !isDeepStrictEqual(prior.payload,payload))
      fail('Идентификатор уже использован для другой операции.',409);
    return {id:prior.pass_id};
  }
  if (key) {
    const row = found(await c.query('SELECT state FROM abonement_passes WHERE salon_id=$1 AND id=$2 FOR UPDATE',[salon,key]));
    const state = rules.apply(row.state,payload,today());
    await c.query('UPDATE abonement_passes SET state=$3 WHERE salon_id=$1 AND id=$2',[salon,key,state]);
  } else {
    found(await c.query('SELECT id FROM clients WHERE salon_id=$1 AND id=$2 FOR KEY SHARE',[salon,payload.clientId]));
    const type = await issueType(c,salon,payload.typeId);
    key = (await insertIssuedPass(c,salon,{...payload,type})).id;
  }
  await recordEvent(c,salon,key,actor,payload,request);
  return {id:key};
}

async function importPass(c,salon,entry) {
  const {externalId,clientId,number,state,events,sourceHash} = entry;
  if (await numberReserved(c,salon,number)) fail('Код уже зарезервирован продажей.',409);
  const inserted = await c.query(`INSERT INTO abonement_passes(salon_id,client_id,number,state,external_id,source_hash)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(salon_id,external_id) DO NOTHING RETURNING id`,
    [salon,clientId,number,state,externalId,sourceHash]);
  if (!inserted.rowCount) {
    const prev = found(await c.query('SELECT source_hash,client_id FROM abonement_passes WHERE salon_id=$1 AND external_id=$2',[salon,externalId]));
    if (prev.source_hash !== sourceHash || Number(prev.client_id) !== Number(clientId)) fail('Изменился исходный снимок абонемента.',409);
    return 'skipped';
  }
  const key = inserted.rows[0].id;
  for (let start=0; start<events.length; start+=500) {
    await c.query(`INSERT INTO abonement_events(salon_id,pass_id,external_id,occurred_at,payload)
      SELECT $1,$2,item->>'externalId',(item->>'occurredAt')::timestamptz,item-'externalId'-'occurredAt'
      FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS history(item,position)
      ORDER BY position`,[salon,key,JSON.stringify(events.slice(start,start+500))]);
  }
  await c.query(`INSERT INTO abonement_events(salon_id,pass_id,payload) VALUES($1,$2,$3)`,
    [salon,key,{kind:'import',asOf:entry.asOf,remaining:state.remaining,activatedOn:state.activatedOn,expiresOn:state.expiresOn,freezeUsed:state.freezeUsed,frozenOn:state.frozenOn}]);
  return 'created';
}

module.exports = { id, catalog, group, saveType, clients, passes, detail, mutate, importPass, view,
  issueType, numberReserved, insertIssuedPass, recordEvent };
