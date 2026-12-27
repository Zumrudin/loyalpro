'use strict';
const crypto=require('crypto');
const manifest=require('../catalog/peri-arrange-20261118.json');
const {pool}=require('../db');
const sourceKey='peri-website-20261117';
const tables={categories:'service_categories',services:'service_catalog',assignments:'service_staff_assignments',photos:'service_category_price_photos',aliases:'service_category_aliases',memberships:'service_category_memberships'};
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const hash=value=>crypto.createHash('sha256').update(canonical(value)).digest('hex');
async function state(c,salonId){const out={};for(const [key,table] of Object.entries(tables)){const order=key==='assignments'?'service_id,staff_member_id':key==='memberships'?'service_id,category_id':key==='aliases'?'legacy_key':'id';out[key]=(await c.query(`SELECT * FROM ${table} WHERE salon_id=$1 ORDER BY ${order}`,[salonId])).rows;}return out;}
function buildPlan(before,nodeIds,m=manifest){
 const ids={...nodeIds},keys=new Set(Object.keys(ids));
 for(const n of m.nodes){if(keys.has(n.key)||!keys.has(n.parent))throw Error('Invalid new category');keys.add(n.key);}
 for(const key of Object.keys(nodeIds)){const cat=before.categories.find(c=>Number(c.id)===Number(ids[key]));if(!cat||cat.archived)throw Error('Original taxonomy changed');}
 const archivedIds=Object.keys(m.archive).map(k=>Number(ids[k]));
 const moves=m.services.map(s=>{const matches=before.services.filter(x=>String(x.yclients_id)===s.yclientsId);if(matches.length!==1||matches[0].title!==s.title||Number(matches[0].category_id)!==Number(ids[s.from])||!keys.has(s.to))throw Error('Service mapping changed');return {id:Number(matches[0].id),to:s.to};});
 if(new Set(moves.map(s=>s.id)).size!==moves.length)throw Error('Duplicate service');
 const moving=new Set(moves.map(s=>s.id));
 if(before.services.some(s=>archivedIds.includes(Number(s.category_id))&&!moving.has(Number(s.id))))throw Error('Unmapped service');
 if(before.categories.some(c=>!c.archived&&archivedIds.includes(Number(c.parent_id))&&!archivedIds.includes(Number(c.id))))throw Error('Unmapped child category');
 // No old-branch photo or secondary reference may silently disappear.
 if(before.photos.some(p=>archivedIds.includes(Number(p.category_id)))||before.memberships.some(p=>archivedIds.includes(Number(p.category_id))))throw Error('Old branch has references requiring explicit mapping');
 for(const target of Object.values(m.archive))if(!keys.has(target))throw Error('Invalid alias destination');
 for(const key of Object.keys(m.rename))if(!ids[key])throw Error('Missing rename category');
 return {fingerprint:hash(before),manifestHash:hash(m),moves,archivedIds};
}
function verify(before,after,plan,ids,m=manifest){
 const stable=s=>{const {category_id,version,updated_at,...rest}=s;return rest;};
 if(hash(before.services.map(stable))!==hash(after.services.map(stable)))throw Error('Service values changed');
 for(const key of ['assignments','photos','memberships'])if(hash(before[key])!==hash(after[key]))throw Error('Preserved relations changed');
 for(const move of plan.moves)if(Number(after.services.find(s=>Number(s.id)===move.id)?.category_id)!==Number(ids[move.to]))throw Error('Destination mismatch');
 const active=after.categories.filter(c=>!c.archived),activeIds=new Set(active.map(c=>Number(c.id)));
 if(after.services.some(s=>s.category_id!=null&&!activeIds.has(Number(s.category_id))))throw Error('Service in archived category');
 if(after.aliases.some(a=>!activeIds.has(Number(a.category_id))))throw Error('Alias in archived category');
 if(active.some(c=>c.parent_id!=null&&!activeIds.has(Number(c.parent_id))))throw Error('Orphan category');
 if(plan.archivedIds.some(id=>activeIds.has(id)))throw Error('Old branch visible');
 const paths=new Set();for(const cat of active){const path=String(cat.parent_id||0)+'/'+cat.title;if(paths.has(path))throw Error('Duplicate sibling category');paths.add(path);}
 const unmoved=before.services.filter(s=>!plan.moves.some(m=>m.id===Number(s.id)));
 for(const s of unmoved)if(hash(s)!==hash(after.services.find(x=>x.id===s.id)))throw Error('Unrelated service changed');
 if(after.categories.length!==before.categories.length+m.nodes.length)throw Error('Category count changed');
}
async function run({salonId=1,mode='preview',fingerprint,backupPath}={}){
 if(salonId!==1||!['preview','rehearse','apply'].includes(mode))throw Error('Unsupported scope or mode');
 const c=await pool.connect();try{
  await c.query(mode==='preview'?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
  await c.query("SET LOCAL lock_timeout='5s'");await c.query("SET LOCAL statement_timeout='30s'");
  if(mode!=='preview')await c.query('SELECT pg_advisory_xact_lock(17292,$1)',[salonId]);
  const prior=(await c.query('SELECT id FROM service_taxonomy_runs WHERE salon_id=$1 AND source_key=$2',[salonId,manifest.sourceKey])).rows[0];
  if(prior){await c.query('ROLLBACK');return {alreadyApplied:true,id:prior.id};}
  const original=(await c.query('SELECT snapshot FROM service_taxonomy_runs WHERE salon_id=$1 AND source_key=$2',[salonId,sourceKey])).rows[0];
  if(!original)throw Error('Missing initial taxonomy');
  const before=await state(c,salonId),ids={...original.snapshot.nodeIds},plan=buildPlan(before,ids);
  const summary={fingerprint:plan.fingerprint,movedServices:plan.moves.length,archivedCategories:plan.archivedIds.length,newCategories:manifest.nodes.length,services:before.services.length,assignments:before.assignments.length,photos:before.photos.length};
  if(mode==='preview'){await c.query('ROLLBACK');return summary;}
  if(fingerprint!==plan.fingerprint)throw Error('Stale preview');
  if(mode==='apply'){
   if(!backupPath)throw Error('Backup required');
   require('fs').writeFileSync(backupPath,JSON.stringify({salonId,manifest,plan,before,nodeIds:ids}),{mode:0o600,flag:'wx'});
  }
  for(const [i,n] of manifest.nodes.entries()){
   const r=await c.query('INSERT INTO service_categories(salon_id,title,parent_id,display_order) VALUES($1,$2,$3,$4) RETURNING id',[salonId,n.title,ids[n.parent],100+i]);ids[n.key]=Number(r.rows[0].id);
  }
  for(const move of plan.moves)await c.query('UPDATE service_catalog SET category_id=$3,version=version+1,updated_at=NOW() WHERE salon_id=$1 AND id=$2',[salonId,move.id,ids[move.to]]);
  for(const [key,title] of Object.entries(manifest.rename))await c.query('UPDATE service_categories SET title=$3 WHERE salon_id=$1 AND id=$2',[salonId,ids[key],title]);
  for(const [key,target] of Object.entries(manifest.archive)){
   await c.query('UPDATE service_category_aliases SET category_id=$3 WHERE salon_id=$1 AND category_id=$2',[salonId,ids[key],ids[target]]);
   await c.query('INSERT INTO service_category_aliases(salon_id,legacy_key,category_id) VALUES($1,$2,$3) ON CONFLICT(salon_id,legacy_key) DO UPDATE SET category_id=EXCLUDED.category_id',[salonId,'k'+ids[key],ids[target]]);
   await c.query('UPDATE service_categories SET archived=TRUE WHERE salon_id=$1 AND id=$2',[salonId,ids[key]]);
  }
  const after=await state(c,salonId);verify(before,after,plan,ids);
  const id=crypto.randomUUID();
  await c.query('INSERT INTO service_taxonomy_runs(id,salon_id,source_key,snapshot) VALUES($1,$2,$3,$4)',[id,salonId,manifest.sourceKey,JSON.stringify({before,plan,manifest,nodeIds:ids,afterFingerprint:hash(after)})]);
  await c.query(mode==='apply'?'COMMIT':'ROLLBACK');
  return {...summary,id,mode,visibleCategories:after.categories.filter(c=>!c.archived).length,verified:true};
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
module.exports={buildPlan,verify,run,hash,state};
