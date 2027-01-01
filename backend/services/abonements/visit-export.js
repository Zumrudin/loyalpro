'use strict';
// Prepare one confirmed client snapshot for the existing importer. All source
// objects must be obtained for the same salon. A visit alone is not ownership.
const units = [null,'day','week','month','year'];
function check(ok,code) { if (!ok) throw Object.assign(Error(code),{code}); }
const positive = n => Number.isSafeInteger(+n) && +n>0;
function prepare({company,chain,pass:p,sale,transactions,services}) {
  check(positive(company) && positive(chain) && +p.type.salon_group_id===+chain,'company');
  check(positive(p.id) && positive(p.owner) && sale && +sale.client===+p.owner && +sale.pass===+p.id &&
    +sale.id===+p.goods_transaction_id && positive(sale.id) && +sale.type===1,'ownership');
  check(!p.is_frozen && p.freeze_period===0 && !p.type.autoactivation_time && !p.is_united_balance_unlimited &&
    p.is_united_balance===p.type.is_united_balance && ['active','created'].includes(p.status.slug),'special_terms');
  const activation = {'При первом посещении':'first','При продаже':'sale'}[p.type.expiration_type_title];
  check(activation && units[p.period_unit_id] && (!p.type.allow_freeze || +p.type.freeze_limit_unit_id===1),'terms');
  const category_services={}, service_limits={}, balances=new Map(), serviceKeys=new Map();
  const linkId = l => l.service ? String(l.service.id) : 'category:'+l.category.id;
  for (const link of p.balance_container.links) {
    const key=linkId(link);
    const members=link.service ? [link.service] : services.filter(s=>+s.category===+link.category.id).map(({id,title})=>({id,title}));
    check(members.length>0,'empty_category');
    if(link.category && !p.is_united_balance) category_services[link.category.id]=members;
    for(const s of members) {
      check(services.some(row=>+row.id===+s.id) && (p.is_united_balance || !serviceKeys.has(+s.id)),'service');
      serviceKeys.set(+s.id,p.is_united_balance?'shared':key);
    }
    if(!p.is_united_balance) {
      const original=p.type.balance_container.links.find(l=>linkId(l)===key);
      check(original && !link.is_unlimited && !original.is_unlimited && positive(original.count),'split_terms');
      service_limits[key]=+original.count;
      balances.set(key,+original.count);
    }
  }
  if(p.is_united_balance) balances.set('shared',+p.type.united_balance_services_count);
  const event={company_id:company,abonement_id:p.id};
  const operations=[{...event,id:sale.id,kind:'issue',occurred_at:p.created_date,amount:sale.cost}];
  for(const t of transactions) {
    check(+t.pass===+p.id && +t.client===+p.owner && positive(t.record),'visit_owner');
    check([9,10].includes(t.type) && serviceKeys.has(+t.service),'visit_service');
    const op={...event,id:t.id,occurred_at:t.at,amount:t.amount,service_id:t.service};
    if(t.type===9) {
      check(positive(t.quantity),'quantity');
      const key=serviceKeys.get(+t.service);
      balances.set(key,balances.get(key)-t.quantity);
      operations.push({...op,kind:'use',quantity:t.quantity});
    } else operations.push({...op,kind:'price'});
  }
  const matches=(key,n)=>Number.isSafeInteger(n)&&n>=0&&balances.get(key)===n;
  check(p.is_united_balance?matches('shared',p.united_balance_services_count):
    p.balance_container.links.every(l=>matches(linkId(l),l.count)),'balance');
  const terms={activation,duration:p.period||null,unit:units[p.period_unit_id],autoDays:null,
    freezeDays:p.type.allow_freeze?p.type.freeze_limit:0,limit:p.is_united_balance?p.type.united_balance_services_count:null,service_limits};
  // Shared balances may list a service both on its own and through a category.
  // Expand their union once. Split pools must never be merged this way.
  const links=p.is_united_balance ? [...serviceKeys.keys()].map(id=>({service:services.find(s=>+s.id===id)})) : p.balance_container.links;
  const snapshot={id:p.id,number:p.number,created_date:p.created_date,activated_date:p.activated_date,
    expiration_date:p.expiration_date,status:{slug:p.status.slug},type:{title:p.type.title,cost:p.type.cost},
    is_frozen:false,is_united_balance:p.is_united_balance,is_united_balance_unlimited:false,
    united_balance_services_count:p.united_balance_services_count,balance_container:{links:links.map(l=>({
      count:l.count,is_unlimited:l.is_unlimited,...(l.service?{service:{id:l.service.id,title:l.service.title}}:{category:{id:l.category.id}})}))}};
  return {row:{company_id:company,client_id:p.owner,history_count:operations.length,terms,snapshot,category_services,
    frozen_on:null,freeze_used:0},operations};
}
module.exports={prepare};
