'use strict';

const {isDeepStrictEqual} = require('node:util');
const {db} = require('../../db');
const {todayMsk} = require('../../utils/period');
const m = require('../journal/model');
const rules = require('./rules');

function conflict() {
  m.fail('Абонемент или стоимость услуги изменились. Обновите форму оплаты.',409,'abonement_changed');
}

function parse(item) {
  if (!item || typeof item.version !== 'string' || !/^[a-f0-9]{64}$/.test(item.version))
    m.fail('Обновите список абонементов.');
  return {passId:m.positiveId(item.passId),serviceId:m.positiveId(item.serviceId),version:item.version};
}

// Journal lines use YClients ids or negative local ids. Passes always use local ids.
async function candidates(salon,record) {
  const client = record.client || {};
  let local = Number(client.localId) || null;
  const external = Number(client.id) || null;
  if (!local && !external && /^\+?[1-9]\d{5,14}$/.test(client.phone || '')) {
    const matches = await require('../journal/booking-client').matches(salon,client.phone);
    if (matches.length===1) local = Number(matches[0].id);
  }
  if (!local && !external) return [];
  return db.any(`WITH owner AS (
    SELECT id FROM clients WHERE salon_id=$1 AND ($2::int IS NULL OR id=$2)
      AND ($3::bigint IS NULL OR yclients_client_id=$3)
  )
  SELECT p.id,p.number,p.client_id,p.state,
    (SELECT jsonb_agg(jsonb_build_object('id',s.id,'external',s.yclients_id))
     FROM service_catalog s JOIN salons b ON b.id=s.salon_id
     WHERE s.salon_id=p.salon_id AND s.active AND (s.yclients_id IS NULL OR s.yclients_company_id::text=b.yclients_company_id::text)
       AND s.id IN (SELECT (v->>'id')::int FROM jsonb_array_elements(p.state->'type'->'services') v)) AS mapping
  FROM abonement_passes p JOIN owner ON owner.id=p.client_id
  WHERE p.salon_id=$1 AND (SELECT count(*) FROM owner)=1 ORDER BY p.id`,[salon,local,external]);
}

function options(rows,services,due,day,recordId) {
  const result = [];
  for (const row of rows) {
    if ([row.state.issuedOn,row.state.activatedOn,row.state.frozenOn].some(date=>date && date>day)) continue;
    const state = rules.materialize(row.state,day);
    if (!['active','issued'].includes(rules.status(state,day))) continue;
    for (const service of state.type.services) {
      const match = row.mapping?.find(v=>v.id===service.id);
      if (!match) continue;
      const lines = services.filter(s=>Number(s.id)===Number(match.external ?? -match.id));
      if (lines.length!==1) continue;
      const [line] = lines;
      const quantity = Number(line.amount ?? line.quantity ?? 1);
      const cents = Math.round(Number(line.cost)*100);
      const remaining = state.remaining[state.type.mode==='shared'?'shared':service.poolId ?? service.id];
      if (!Number.isSafeInteger(quantity) || quantity<=0 || !Number.isSafeInteger(cents) || cents<=0 ||
          cents>due || (remaining!==null && !(remaining>=quantity))) continue;
      result.push({passId:row.id,number:row.number,title:state.type.title,serviceId:service.id,
        serviceTitle:line.title || service.title,quantity,amount:cents/100,remaining,
        version:m.fingerprint([recordId,row.id,row.client_id,service.id,line.id,quantity,cents,day,row.original]),
        lineIndex:services.indexOf(line)});
    }
  }
  return result;
}

async function preview(salon,ctx,selection,due,day=todayMsk()) {
  const services = [...(ctx.record.services || [])];
  let cents = Math.round(due*100);
  const rows = !ctx.syncedAlias && cents>0 && services.length && !ctx.record.deleted && Number(ctx.record.attendance)!==-1
    ? (await candidates(salon,ctx.record)).map(row=>({...row,original:row.state})) : [];
  const applied = [], originals = [];
  const available = ()=>options(rows,services,cents,day,ctx.recordId);
  for (const choice of selection) {
    const item = available().find(v=>v.passId===choice.passId && v.serviceId===choice.serviceId && v.version===choice.version);
    if (!item) conflict();
    const row = rows.find(v=>v.id===item.passId);
    row.state = rules.apply(row.state,{kind:'use',serviceId:item.serviceId,quantity:item.quantity},day);
    const line = services[item.lineIndex];
    const gross = Math.max(Number(line.cost),Number(line.first_cost)||0,(Number(line.cost_per_unit)||0)*item.quantity);
    services[item.lineIndex] = {...line,first_cost:gross,discount:100,cost:0,cost_to_pay:0,manual_cost:0,
      abonementTitle:item.title};
    cents -= Math.round(item.amount*100);
    originals.push({lineId:line.id,originalPrice:Object.fromEntries(
      ['cost','first_cost','cost_to_pay','discount','manual_cost'].filter(k=>line[k]!==undefined).map(k=>[k,line[k]]))});
    applied.push(item);
  }
  const at = m.moscowParts(ctx.record.datetime || ctx.record.date);
  return {available:available(),applied,originals,services,day,visitAt:at && new Date(at.ms),
    staffId:ctx.record.staff_id || ctx.record.staff?.id,changed:rows.filter(r=>r.original!==r.state)};
}

async function commit(client,salon,actor,recordId,outboxId,plan) {
  if (!plan.visitAt || todayMsk()!==plan.day) conflict();
  for (const row of plan.changed) {
    const locked = (await client.query(`SELECT state FROM abonement_passes
      WHERE salon_id=$1 AND id=$2 AND client_id=$3 FOR UPDATE`,[salon,row.id,row.client_id])).rows[0];
    if (!locked || !isDeepStrictEqual(locked.state,row.original)) conflict();
    await client.query('UPDATE abonement_passes SET state=$3 WHERE salon_id=$1 AND id=$2',[salon,row.id,row.state]);
  }
  for (const [index,item] of plan.applied.entries()) {
    const payload = {...plan.originals[index],kind:'use',recordId,serviceId:item.serviceId,quantity:item.quantity,amount:item.amount,reason:'Визит № '+recordId};
    const result = await client.query(`INSERT INTO abonement_events(salon_id,pass_id,actor_id,payload)
      VALUES($1,$2,$3,$4) RETURNING id`,[salon,item.passId,actor,payload]);
    const used = await client.query(`INSERT INTO abonement_visit_uses
      (salon_id,record_id,service_id,pass_id,event_id,outbox_id,quantity,amount,op_date,visit_at,staff_yc_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING event_id`,
      [salon,recordId,item.serviceId,item.passId,result.rows[0].id,outboxId,item.quantity,item.amount,plan.day,plan.visitAt,plan.staffId]);
    if (!used.rows.length) conflict();
  }
}

module.exports = {parse,preview,commit,candidates};
