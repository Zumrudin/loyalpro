'use strict';

const { readFile } = require('node:fs/promises');
const { ImportError, runImport } = require('../services/abonements/import');

function parseArgs(argv) {
  const result = {apply:false};
  for (let i=0; i<argv.length; i++) {
    const flag = argv[i];
    if (flag === '--apply' && !result.apply) result.apply = true;
    else if (flag === '--salon' && !result.salonId && /^[1-9]\d*$/.test(argv[i+1])) result.salonId = Number(argv[++i]);
    else if (flag === '--file' && !result.file && argv[i+1] && !argv[i+1].startsWith('--')) result.file = argv[++i];
    else throw new ImportError('invalid_arguments');
  }
  if (!result.file || !Number.isSafeInteger(result.salonId) || result.salonId > 2147483647) throw new ImportError('invalid_arguments');
  return result;
}

async function main(argv) {
  const options = parseArgs(argv);
  let input;
  try { input = JSON.parse(await readFile(options.file, 'utf8')); }
  catch { throw new ImportError('unreadable_json'); }
  const {pool,withTransaction} = require('../db');
  try { return await runImport(options.salonId,input,{apply:options.apply,transaction:withTransaction}); }
  finally { await pool.end(); }
}

function reportError(error) {
  if (error instanceof ImportError) return {error:error.code,section:error.section,row:error.row};
  if (error?.code === '40001' || error?.code === '40P01') return {error:'concurrent_change_retry'};
  if (error?.code === '23505' || error?.status === 409) return {error:'source_conflict'};
  return {error:'import_failed'};
}

if (require.main === module) main(process.argv.slice(2))
  .then(result => console.log(JSON.stringify(result)))
  .catch(error => { console.error(JSON.stringify(reportError(error))); process.exitCode = 1; });

module.exports = {parseArgs,reportError};
