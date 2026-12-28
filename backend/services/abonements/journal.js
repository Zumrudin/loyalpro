'use strict';
const { db } = require('../../db');
const { todayMsk } = require('../../utils/period');
const { view } = require('./store');

const labels = {issued:'Выпущен',active:'Активен',expired:'Срок истёк',exhausted:'Использован',
  cancelled:'Аннулирован',frozen:'Приостановлен'};

async function forClient(salonId, clientId, day = todayMsk()) {
  const rows = await db.any(`SELECT id,number,state FROM abonement_passes
    WHERE salon_id=$1 AND client_id=$2 ORDER BY id DESC`, [salonId, clientId]);
  return rows.map(row=>{
    const pass = view(row,day);
    const united = pass.type.mode === 'shared';
    const values = Object.values(pass.remaining);
    const groups = new Map();
    for (const service of pass.type.services) {
      const key = service.poolId ?? service.id;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(service.title);
    }
    return {
      kind:'abonement',id:'local-'+pass.id,number:pass.number,title:pass.type.title,
      network:'LoyalPro',created:pass.issuedOn,activated:pass.activatedOn,expires:pass.expiresOn,
      status:labels[pass.status],active:['issued','active'].includes(pass.status),frozen:pass.status==='frozen',
      expirationType:pass.type.activation==='first'?'При первом посещении':'При выпуске',
      balance:values.includes(null)?'безлимит':values.reduce((sum,n)=>sum+n,0),united,
      services:Array.from(groups,([key,names])=>({service:names.join(', '),
        category:typeof key==='string'?'Общий остаток группы':'',count:pass.remaining[united?'shared':key]??'безлимит'}))
    };
  });
}

async function current(salonId, clientId, day) {
  return (await forClient(salonId, clientId, day)).filter(a => a.active || a.frozen);
}

module.exports = {forClient, current};
