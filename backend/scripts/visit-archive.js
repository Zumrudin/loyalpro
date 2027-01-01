'use strict';
// Run from the backend directory, with a private, non-web-accessible output directory.
// PGOPTIONS='-c default_transaction_read_only=on' node scripts/visit-archive.js SALON FROM_MONTH THROUGH_MONTH DIR
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { setTimeout: sleep } = require('node:timers/promises');
const positive = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;
function check(ok) { if (!ok) throw new Error('archive_validation'); }

function validate(salon, record, expected) {
  check(positive(record.id) && Number(record.id) === Number(expected));
  check(positive(salon.yclients_company_id) && Number(record.company_id) === Number(salon.yclients_company_id));
  check(Array.isArray(record.documents));
  for (const doc of record.documents) {
    check(positive(doc.id) && Number(doc.company_id) === Number(salon.yclients_company_id));
    check(!doc.record_id || Number(doc.record_id) === Number(record.id) ||
      (positive(doc.visit_id) && Number(doc.visit_id) === Number(record.visit_id)));
  }
}

async function enrich(salon, row, yc, request) {
  validate(salon, row, row.id);
  const detail = await request(() => yc.getRecord(salon, row.id, { includeConsumables: true }));
  validate(salon, detail, row.id);
  check(String(detail.last_change_date) === String(row.last_change_date));
  const sales = [];
  const ids = new Set(detail.documents.filter(d => Number(d.type_id) === 7).map(d => Number(d.id)));
  for (const id of ids) {
    const sale = await request(() => yc.getSale(salon, id));
    check(sale.state.payment_transactions.every(p => Number(p.document_id) === id || Number(p.attendance_document_id) === id));
    sales.push({ id, state: sale.state, payment_methods: sale.payment_methods });
  }
  return { detail, sales };
}

async function request(fn) {
  for (let attempt = 0; ; attempt++) {
    await sleep(350);
    try { return await fn(); } catch (e) {
      if (attempt >= 4 || !(e.status === 429 || e.status >= 500 || ['ETIMEDOUT','ECONNRESET','ECONNABORTED'].includes(e.code))) throw e;
      await sleep(5000 * 2 ** attempt);
    }
  }
}

function months(start, end) {
  for (const value of [start, end]) check(/^20\d\d-(0[1-9]|1[012])$/.test(value));
  check(start <= end);
  const list = [];
  for (let month = start; month <= end;) {
    const next = new Date(month + '-01T00:00:00Z');
    next.setUTCMonth(next.getUTCMonth() + 1);
    list.push([month + '-01', new Date(+next - 86400000).toISOString().slice(0, 10)]);
    month = next.toISOString().slice(0, 7);
  }
  return list;
}

async function run(db, yc, [id, from, through, root]) {
  check(positive(id) && path.isAbsolute(root));
  const stat = fs.lstatSync(root);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  check((await db.one('SHOW transaction_read_only')).transaction_read_only === 'on');
  const salon = await db.one('SELECT * FROM salons WHERE id=$1 AND is_active', [Number(id)]);
  check(salon && positive(salon.yclients_company_id));
  const company = Number(salon.yclients_company_id);
  async function snapshot(key, fetch) {
    const file = path.join(root, [salon.id, company, key].join('-') + '.json.gz');
    if (!fs.existsSync(file)) {
      check(fs.statfsSync(root).bavail * fs.statfsSync(root).bsize > 2 ** 31);
      const data = await fetch();
      const bytes = zlib.gzipSync(JSON.stringify({ salonId: salon.id, company, at: new Date(), data }));
      fs.writeFileSync(file + '.partial', bytes, { mode: 0o600 });
      fs.renameSync(file + '.partial', file);
    }
    const saved = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
    check(saved.salonId === salon.id && saved.company === company);
    return saved.data;
  }
  const seen = new Set(), ranges = months(from, through);
  for (const [a,b] of ranges) {
    const rows = await snapshot(a, async () => {
      const result = await request(() => yc.records(salon, a, b));
      for (const r of result) validate(salon, r, r.id);
      return result;
    });
    for (const row of rows) {
      validate(salon, row, row.id);
      check(!seen.has(Number(row.id)));
      seen.add(Number(row.id));
    }
    console.log('list', a, rows.length, seen.size);
  }
  let done = 0, gaps = 0, consecutive = 0, sales = 0;
  for (const [a] of ranges) {
    const rows = await snapshot(a, () => { throw Error('missing'); });
    for (const row of rows) {
      let result;
      try {
        result = await snapshot('detail-' + Number(row.id), () => enrich(salon, row, yc, request));
      } catch (e) {
        if (e.status === 401 || e.status === 403 || e.status === 429 || e.code || ++consecutive >= 5) throw e;
        gaps++;
        continue;
      }
      validate(salon, result.detail, row.id);
      consecutive = 0;
      sales += result.sales.length;
      if (++done % 100 === 0) console.log('progress', done, sales, gaps);
    }
    console.log('details', a, done, sales, gaps);
  }
  console.log('finished', seen.size, done, sales, gaps);
  if (gaps) process.exitCode = 2;
}

module.exports = { run, months, enrich };
if (require.main === module) {
  process.umask(0o077);
  require('dotenv').config({ quiet: true });
  const { db, pool } = require(path.resolve('db'));
  run(db, require(path.resolve('services/journal/yclients')), process.argv.slice(2))
    .catch(e => { console.log('stopped', Number(e.status) || 'validation_or_io'); process.exitCode = 1; })
    .finally(() => pool.end());
}
