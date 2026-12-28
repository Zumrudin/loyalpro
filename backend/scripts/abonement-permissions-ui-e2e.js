'use strict';
// Local editor, synthetic users and in-memory save only.
const assert = require('node:assert/strict');
const path = require('node:path');
const puppeteer = require('puppeteer');
const {labels,grantable} = require('../services/abonement-access');

async function main() {
  const browser = await puppeteer.launch({headless:true,executablePath:process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    for (const [role,count] of [['admin',8],['admin_cashier',6],['specialist',0]]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(4000);
      const errors = [];
      page.on('pageerror', e=>errors.push(e.message));
      for (const file of ['core/utils','pages/staff-permissions'])
        await page.addScriptTag({path:path.resolve(__dirname,'../../frontend/js/'+file+'.js')});
      await page.evaluate(({role,labels,allowed})=>{
        window.ME={role:'owner'};
        window.ROLE_LABEL={};
        window.notify=()=>{};
        const user={role,id:2,name:'Сотрудник'};
        const policy={actions:allowed,accounts:null,historyDays:null};
        const actions=Object.entries(labels).map(([key,title])=>({key,title}));
        window.api=async (method,url,payload)=>{
          if(method==='PUT') {window.saved=payload;return {};}
          if(url.endsWith('/catalog')) return {users:[user],templates:[],accounts:[],
            categories:[{key:'abonements',title:'Абонементы',actions}]};
          return {user,version:1,policy,baseline:policy,allowedAbonementActions:allowed};
        };
        openStaffPermissions(2);
      },{role,labels,allowed:grantable(role)});
      await page.waitForSelector('[data-sp="categories"]');
      const group='[data-expand="abonements"]';
      assert.equal(Boolean(await page.$(group)),count>0);
      if (count) {
        await page.click(group);
        assert.equal((await page.$$('[data-action]:checked')).length,count);
        await page.click('[data-action="undoAbonement"]');
        assert.equal(await page.$eval('[data-action="redeemAbonement"]',el=>el.checked),true);
        await page.click('[data-sp="save"]');
        await page.waitForFunction(()=>window.saved);
        assert.deepEqual(await page.evaluate(()=>saved.policy.actions),grantable(role).filter(k=>k!=='undoAbonement'));
      }
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('PASS: role ceilings and independent undo toggle in the staff editor');
  } finally {await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
