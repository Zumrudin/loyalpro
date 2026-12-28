'use strict';

const {isDeepStrictEqual} = require('node:util');
const {db} = require('../../db');
const m = require('../journal/model');
const {recordEvent} = require('./store');

function changed() {
  m.fail('Списание по абонементу изменилось. Откройте оплату заново.',409,'abonement_changed');
}

function parse(item) {
  if (typeof item?.version!=='string' || !/^[a-f0-9]{64}$/.test(item.version)) m.fail('Обновите список списаний.');
  return {passId:m.positiveId(item.passId),version:item.version};
}

function restoreLine(line,use) {
  const restored = {...line};
  delete restored.abonementTitle;
  for (const key of ['cost','first_cost','cost_to_pay','discount','manual_cost']) delete restored[key];
  if (use.original_price) return {...restored,...use.original_price};
  // Legacy uses stored the discounted line amount and retained the gross on the visit.
  const gross = Number(line.first_cost), cost = Number(use.amount);
  return {...restored,first_cost:gross,cost,cost_to_pay:cost,
    discount:gross>cost ? Math.round((gross-cost)/gross*10000)/100 : 0};
}

async function preview(salon,ctx,selection=[]) {
  const services = [...(ctx.record.services || [])];
  const saved = [], changes = [];
  if (!ctx.syncedAlias && !ctx.record.deleted && Number(ctx.record.attendance)!==-1 && services.some(s=>s.abonementTitle)) {
    const uses = await db.any(`SELECT a.pass_id,a.event_id,a.quantity,a.service_id,a.amount,
      e.payload->'originalPrice' AS original_price,e.payload->>'lineId' AS line_id
      FROM abonement_visit_uses a JOIN abonement_events e ON e.salon_id=a.salon_id AND e.id=a.event_id AND e.pass_id=a.pass_id
      WHERE a.salon_id=$1 AND a.record_id=$2 ORDER BY a.pass_id,a.event_id`,[salon,ctx.recordId]);
    const owners = await require('./visit').candidates(salon,ctx.record);
    for (const row of owners) {
      const group = uses.filter(u=>u.pass_id===row.id);
      if (!group.length || row.state.cancelled) continue;
      const lines = group.map(use=>{
        const mapping = row.mapping?.find(v=>v.id===use.service_id);
        const id = Number(use.line_id ?? mapping?.external ?? -mapping?.id);
        const matches = services.filter(s=>Number(s.id)===id);
        const line = matches[0];
        if (matches.length!==1 || line.abonementTitle!==row.state.type.title || Number(line.cost)!==0 ||
            Number(line.amount ?? line.quantity ?? 1)!==use.quantity) return null;
        return line;
      });
      if (lines.includes(null) || new Set(lines).size!==group.length) continue;
      const version = m.fingerprint([ctx.recordId,row.id,row.client_id,group,lines]);
      const choice = selection.find(x=>x.passId===row.id);
      saved.push({passId:row.id,title:row.state.type.title,number:row.number,version,
        quantity:group.reduce((n,u)=>n+u.quantity,0),amount:group.reduce((n,u)=>n+Math.round(u.amount*100),0)/100});
      if (!choice) continue;
      if (choice.version!==version) changed();
      group.forEach((use,i)=>{ services[services.indexOf(lines[i])] = restoreLine(lines[i],use); });
      changes.push({row,group});
    }
  }
  if (changes.length!==selection.length) changed();
  return {services,saved,changes};
}

function restoreBalance(state,group) {
  if (state.cancelled) changed();
  const remaining = {...state.remaining};
  for (const use of group) {
    const service = state.type.services.find(s=>s.id===use.service_id);
    if (!service) changed();
    const key = state.type.mode==='shared' ? 'shared' : service.poolId ?? service.id;
    if (remaining[key]===null) continue;
    remaining[key] += use.quantity;
    if (!Number.isSafeInteger(remaining[key])) changed();
  }
  return {...state,remaining};
}

async function commit(client,salon,actor,recordId,plan) {
  for (const {row,group} of plan.changes) {
    const locked = (await client.query('SELECT state FROM abonement_passes WHERE salon_id=$1 AND id=$2 AND client_id=$3 FOR UPDATE',
      [salon,row.id,row.client_id])).rows[0];
    if (!locked || !isDeepStrictEqual(locked.state,row.state)) changed();
    const state = restoreBalance(locked.state,group);
    for (const use of group) {
      // Only the active link is released. The original event and its reversal stay in history.
      const result = await client.query(`DELETE FROM abonement_visit_uses
        WHERE salon_id=$1 AND record_id=$2 AND pass_id=$3 AND event_id=$4 AND service_id=$5 AND quantity=$6`,
        [salon,recordId,row.id,use.event_id,use.service_id,use.quantity]);
      if (result.rowCount!==1) changed();
      await recordEvent(client,salon,row.id,actor,{kind:'undo_use',recordId,serviceId:use.service_id,
        quantity:use.quantity,amount:Number(use.amount),originalEventId:use.event_id,reason:'Визит № '+recordId});
    }
    await client.query('UPDATE abonement_passes SET state=$3 WHERE salon_id=$1 AND id=$2',[salon,row.id,state]);
  }
}
module.exports = {parse,preview,commit,restoreBalance};
