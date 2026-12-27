'use strict';
const {run}=require('../services/service-catalog-arrange');
const {pool}=require('../db');
const [mode='preview',fingerprint,backupPath]=process.argv.slice(2);
run({mode,fingerprint,backupPath}).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error('Catalog arrangement failed:',e.message);process.exitCode=1;}).finally(()=>pool.end());
