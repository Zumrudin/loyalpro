'use strict';
// Run from backend: node scripts/import-visit-archive.js SALON PRIVATE_DIR FROM_MONTH THROUGH_MONTH EXPECTED [--stage|--publish]
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { buildEntry, allocate } = require('../services/visit-archive');
const { months } = require('./visit-archive');
function check(ok, code) { if (!ok) throw new Error(code); }
const cents = v => Math.round(Number(v)*100);
const positive = v => Number.isSafeInteger(+v) && +v > 0;
function snapshot(file, salon) {
  const stat=fs.lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o077),'unsafe_file');
  const data=JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
  check(+data.salonId===salon.id && +data.company===+salon.yclients_company_id,'wrong_tenant');
  return data;
}

function prepare(salon, root, ranges, catalog, expected) {
  const company=Number(salon.yclients_company_id), prefix=salon.id+'-'+company+'-';
  const entries=[], records=new Map(), finance=new Map(), owners=new Map(), documents=new Set();
  const supplement=path.join(root,'catalog.gz');
  if (fs.existsSync(supplement)) {
    for (const [id,title] of snapshot(supplement,salon).found) catalog.set(+id,title);
  }
  const stats={partial:0, references:0, unknownConsumables:0, cash:0, loyalty:{}, missing:0, mismatches:0, extra:0};
  for (const [day] of ranges) {
    const report=snapshot(path.join(root,'finance',prefix+day+'.gz'),salon);
    for(const t of report.rows) {
      check(positive(t.id) && !finance.has('cash-'+t.id),'duplicate_cash');
      finance.set('cash-'+t.id,t);
    }
    for (const row of snapshot(path.join(root,prefix+day+'.json.gz'),salon).data) {
      check(positive(row.id) && +row.company_id===company && !records.has(+row.id),'wrong_record');
      const file=path.join(root,prefix+'detail-'+Number(row.id)+'.json.gz');
      const partial=!fs.existsSync(file);
      const data=partial ? snapshot(path.join(root,'partial',Number(row.id)+'.gz'),salon) : snapshot(file,salon).data;
      if (partial) { check(+data.record===+row.id,'partial_identity');stats.partial++; }
      const d=partial ? row : data.detail;
      check(+d.id===+row.id && +d.company_id===company && String(d.client?.id)===String(row.client?.id) &&
        String(d.visit_id)===String(row.visit_id),'inconsistent_identity');
      const docs=new Set(d.documents.filter(doc=>+doc.type_id===7 && +doc.company_id===company).map(doc=>+doc.id));
      for(const sale of data.sales) {
        check(docs.delete(+sale.id) && !documents.has(+sale.id),'wrong_document');
        documents.add(+sale.id);
        for (const p of sale.state.loyalty_transactions) check(+p.document_id===+sale.id,'loyalty_document');
        for (const p of sale.state.payment_transactions) check(+p.document_id===+sale.id || +p.attendance_document_id===+sale.id,'cash_document');
      }
      check(!docs.size,'missing_document');
      for(const c of d.consumables || []) {
        c.title=c.title || catalog.get(+c.good_id);
        if (!c.title) { c.title='Расходный материал'; stats.unknownConsumables++; }
      }
      const entry=buildEntry(d,data.sales,partial);
      check(entry.at && entry.at.slice(0,4)>='2000','date_missing');
      const client=positive(d.client?.id) ? +d.client.id : null;
      for(const p of entry.payments) {
        check(!owners.has(p.id) || owners.get(p.id)===client,'shared_client_conflict');
        owners.set(p.id,client); stats.references++;
      }
      records.set(entry.recordId,{client,entry});entries.push(entry);
    }
  }
  check(records.size===expected,'unexpected_count');
  const chosen=allocate(entries,finance);
  for (const [key,{p,e}] of chosen) {
    if(p._type) {
      stats.loyalty[p._type]=(stats.loyalty[p._type]||0)+1;
    } else {
      stats.cash++;
      const t=finance.get(key);
      if(!t) stats.missing++;
      else if(cents(t.amount)!==cents(p.amount) || +t.account!==+p._account) stats.mismatches++;
      if(!t || cents(t.amount)!==cents(p.amount) || +t.account!==+p._account) e.partial=true;
    }
  }
  for(const [key,t] of finance) {
    if(!chosen.has(key) && records.has(+t.record)) {
      stats.extra++;
      records.get(+t.record).entry.partial=true;
    }
  }
  return {rows:[...records.values()],stats:{...stats,records:records.size,documents:documents.size,operations:chosen.size}};
}

async function store(client,salon,rows,mode) {
  const args=[salon.id, Number(salon.yclients_company_id)];
  check(['--stage','--publish'].includes(mode),'mode');
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout='3s'");
    const s=await client.query('SELECT id FROM salons WHERE id=$1 AND yclients_company_id::text=$2::text AND is_active FOR SHARE',args);
    check(s.rowCount===1,'salon_changed');
    await client.query('SELECT pg_advisory_xact_lock(753199,$1)',[salon.id]);
    const input=`SELECT $1::integer AS salon_id,$2::bigint AS company_id,(entry->>'recordId')::bigint AS yclients_record_id,
      client AS yclients_client_id,(entry->>'at')::timestamptz AS visit_at,entry
      FROM jsonb_to_recordset($3::jsonb) AS src(client bigint,entry jsonb)`;
    for(let i=0;i<rows.length;i+=250) {
      const params=[...args,JSON.stringify(rows.slice(i,i+250))];
      if(mode==='--stage') await client.query(`INSERT INTO visit_archive
        (salon_id,company_id,yclients_record_id,yclients_client_id,visit_at,entry) ${input} ON CONFLICT DO NOTHING`,params);
      const checkBatch=await client.query(`WITH expected AS (${input})
        SELECT count(*)::int AS n FROM expected e JOIN visit_archive v USING(salon_id,company_id,yclients_record_id)
        WHERE e.yclients_client_id IS NOT DISTINCT FROM v.yclients_client_id AND e.visit_at=v.visit_at AND e.entry=v.entry`,params);
      check(checkBatch.rows[0].n===Math.min(rows.length-i,250),'archive_conflict');
    }
    const count=await client.query('SELECT count(*)::int AS n FROM visit_archive WHERE salon_id=$1 AND company_id=$2',args);
    check(count.rows[0].n===rows.length,'unexpected_existing_records');
    if(mode==='--publish') await client.query(`UPDATE visit_archive a SET published=true
      WHERE a.salon_id=$1 AND a.company_id=$2 AND NOT published AND a.yclients_client_id IS NOT NULL
      AND (SELECT count(*) FROM clients c WHERE c.salon_id=a.salon_id AND c.yclients_client_id=a.yclients_client_id)=1
      AND NOT EXISTS (SELECT 1 FROM records r LEFT JOIN clients c ON c.salon_id=r.salon_id AND c.id=r.client_id
        WHERE r.salon_id=a.salon_id AND r.yclients_record_id=a.yclients_record_id AND
        (r.client_id IS NOT NULL AND c.yclients_client_id IS DISTINCT FROM a.yclients_client_id
         OR r.yclients_client_id IS NOT NULL AND r.yclients_client_id<>a.yclients_client_id))`,args);
    await client.query('COMMIT');
  } catch(e) { await client.query('ROLLBACK');throw e; }
}

async function main(pool,[id,root,from,to,expected,mode='--check']) {
  check(positive(id) && positive(expected) && path.isAbsolute(root) && ['--check','--stage','--publish'].includes(mode),'arguments');
  const st=fs.lstatSync(root);
  check(st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o077),'private_directory');
  const client=await pool.connect();
  try {
    const salon=(await client.query('SELECT id,yclients_company_id FROM salons WHERE id=$1 AND is_active',[+id])).rows[0];
    check(salon && positive(salon.yclients_company_id),'salon');
    const catalog=await client.query('SELECT yclients_good_id,title FROM yclients_goods_catalog WHERE salon_id=$1',[salon.id]);
    const {rows,stats}=prepare(salon,root,months(from,to),new Map(catalog.rows.map(g=>[+g.yclients_good_id,g.title])),+expected);
    console.log(JSON.stringify(stats));
    if(mode!=='--check') {
      check(!stats.mismatches && !stats.missing && !stats.extra,'unreconciled_cash');
      await store(client,salon,rows,mode);
      console.log('verified',mode,rows.length);
    }
  } finally {client.release();}
}
module.exports={store,prepare};
if(require.main===module) {
  require('dotenv').config({quiet:true});
  const {pool}=require('../db');
  main(pool,process.argv.slice(2)).catch(e=>{
    console.error('stopped',/^[a-z_]+$/.test(e.message)?e.message:e.code||'invalid_input');process.exitCode=1;
  }).finally(()=>pool.end());
}
