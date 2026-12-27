'use strict';
const { view } = require('./store');

const labels = {issued:'Выпущен',active:'Активен',expired:'Срок истёк',exhausted:'Использован',
  cancelled:'Аннулирован',frozen:'Приостановлен'};

function combine(rows,remote,day) {
  const mirrored = new Set(rows.filter(r=>r.external_id != null).map(r=>String(r.external_id)));
  const local = rows.map(row=>{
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
  return [...local,...(remote || []).filter(r=>!mirrored.has(String(r.id)))];
}
module.exports = {combine};
