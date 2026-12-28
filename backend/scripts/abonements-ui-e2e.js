'use strict';
// Local staff shell with intercepted synthetic API responses. No backend connection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');
const root = path.resolve(__dirname,'../../frontend');
const original = fs.readFileSync(path.join(root,'index.html'),'utf8');
const scripts = ['core/utils','core/api','core/nav','core/static-events','core/ui-events','pages/abonements'];
const shell = original.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace('</body>',
  '<script>function showLbar(){} function financeMenuVisible(){return true} let ME={role:"owner"};</script>'+
  scripts.map(s=>'<script src="/js/'+s+'.js"></script>').join('')+
  '<script>document.getElementById("loginScreen").style.display="none";document.getElementById("app").style.display="flex";applyRoleNav(ME.role);</script></body>');
const origin = 'https://abonements.test';
async function main() {
  const browser = await puppeteer.launch({headless:true,executablePath:process.env.CHROME_PATH||'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    const page = await browser.newPage();
    await page.setViewport({width:1280,height:900});
    const errors = [], writes = [], retries = [];
    const catalog = {groups:[],types:[],services:[
      {id:6,title:'Pladuo',category:'Pladuo',categoryId:3},
      {id:7,title:'Тест <img src=x>',category:'RSL',categoryId:4},
      {id:8,title:'Скульптурирование',category:'RSL',categoryId:4},
      {id:9,title:'Лицо',category:'HELEO',categoryId:5},
      {id:10,title:'Спина',category:'HELEO',categoryId:5}
    ]};
    let pass = null, history = [], firstUse = true;
    page.on('pageerror', e=>errors.push(e.message));
    await page.setRequestInterception(true);
    page.on('request', async req=>{
      const u = new URL(req.url());
      if (u.origin!==origin) return req.abort();
      const p = u.pathname;
      if (p==='/') return req.respond({contentType:'text/html',body:shell});
      if (/^\/(css|js|img|fonts)\//.test(p)) {
        const file = path.join(root,p);
        if (!fs.existsSync(file)) return req.respond({status:404});
        return req.respond({contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream',body:fs.readFileSync(file)});
      }
      if (!p.startsWith('/api/')) return req.respond({status:204});
      const json = (data,status=200)=>req.respond({status,contentType:'application/json',body:JSON.stringify(data)});
      if (req.method()==='GET') {
        if (p==='/api/finance/refunds/abonements/3') return json({version:'test',title:pass.type.title,number:pass.number,
          clientName:pass.clientName,cost:54000,amount:37500,lines:[{title:'RSL',quantity:3,price:5500,total:16500}],
          tenders:[{method:'card',amount:37500}]});
        if (p==='/api/abonements/catalog') return json(catalog);
        if (p==='/api/abonements/clients') return json({clients:[{id:9,name:'Учебный клиент'}]});
        if (p==='/api/abonements/passes') return json({passes:pass?[pass]:[],total:pass?1:0});
        if (p==='/api/abonements/passes/3') return json({pass,events:history});
      } else {
        const d = JSON.parse(req.postData());
        writes.push(p);
        if (p==='/api/finance/refunds/abonements/3') {
          assert.equal(d.version,'test'); assert.match(d.requestId,/^[0-9a-f-]{36}$/);
          pass.status='cancelled'; pass.remaining={'category:5':0,'10':0};
          history.unshift({kind:'refund',amount:37500,occurredAt:new Date().toISOString()});
          return json({id:3,amount:37500});
        }
        if (p.endsWith('/groups')) { catalog.groups.push({id:1,title:d.title}); return json({id:1}); }
        if (p.endsWith('/types/2')) {
          assert.equal(d.applyToExisting,true);
          assert.equal(req.method(),'PATCH');
          return json({id:2,updatedPasses:2});
        }
        if (p.endsWith('/types')) { catalog.types.push({...d,id:2,archived:false}); return json({id:2}); }
        if (p.endsWith('/passes')) {
          assert.equal(d.clientId,9); assert.equal(d.typeId,2);
          pass = {id:3,clientId:9,clientName:'Учебный клиент',type:catalog.types[0],source:'local',issuedOn:'2026-12-01',
            activatedOn:'2026-12-01',expiresOn:'2026-12-31',remaining:{shared:3},freezeUsed:0,status:'active',number:'У-01'};
          history = [{kind:'issue',occurredAt:'2026-12-01T10:00:00Z'}];
          return json({id:3});
        }
        if (p.endsWith('/3/actions')) {
          assert.equal(d.kind,'use'); assert.equal(d.serviceId,7); assert.equal(d.quantity,1);
          retries.push(d.requestId);
          if (firstUse) { firstUse=false; return json({error:'Повторите запрос'},503); }
          pass.remaining.shared = 2;
          history.unshift({kind:'use',quantity:1,serviceId:7,actorId:19,occurredAt:'2026-12-02T10:00:00Z'});
          return json({id:3});
        }
      }
      errors.push('Неожиданный запрос '+p); return json({},404);
    });
    await page.goto(origin,{waitUntil:'networkidle0'});
    const click = async(selector)=>{ await page.waitForSelector(selector,{visible:true}); await page.click(selector); };
    const closeWait = ()=>page.waitForFunction(()=>!document.getElementById('abDialog').open);
    for (const role of ['specialist','admin_cashier','admin','owner']) {
      const actual = await page.evaluate(r=>{
        ME.role=r;
        ME.abonementAccess = r === 'specialist' ? {} : {sellAbonement:true, redeemAbonement:true,
          viewAbonements:true,refundAbonement:true, undoAbonement:true, adjustAbonement:true,
          manageAbonementTypes:r!=='admin_cashier', manageAbonementGroups:r!=='admin_cashier'};
        applyRoleNav(r);
        return [_navAllowed('abonements'),...Array.from(document.querySelectorAll('.tn[data-p="abonements"]'),el=>el.style.display!=='none')];
      },role);
      assert.deepEqual(actual,Array(3).fill(role!=='specialist'),role);
      if (['admin','admin_cashier'].includes(role)) {
        const visibility = await page.evaluate(()=>{
          const check = () => {
            applyRoleNav(ME.role);
            return [_navAllowed('abonements'), ...Array.from(document.querySelectorAll('.tn[data-p="abonements"]'),el=>el.style.display!=='none')];
          };
          ME.abonementAccess.viewAbonements=false;
          const denied=check();
          ME.abonementAccess={viewAbonements:true};
          return [denied,check()];
        });
        assert.deepEqual(visibility,[[false,false,false],[true,true,true]]);
      }
    }
    await click('#mainNav [data-p="abonements"]');
    await click('[data-ab="catalog"]');
    await click('[data-ab="group"]');
    await page.type('#abForm [name=title]','Группа А');
    await click('#abSave'); await closeWait();
    await click('[data-ab="type"]');
    assert(await page.$eval('#abApplyExisting',el=>el.hidden));
    await page.type('#abForm [name=title]','Учебный курс');
    await page.type('#abForm [name=price]','150');
    await page.select('#abForm [name=groupId]','1');
    const checked = ()=>page.$$eval('[data-service]:checked',els=>els.map(el=>Number(el.dataset.service)).sort((a,b)=>a-b));
    assert.deepEqual(await checked(),[]);
    await click('[data-all="4"]');
    await click('[data-all="5"]');
    assert.deepEqual(await checked(),[7,8,9,10]);
    await click('[data-all="5"]');
    await page.type('[data-filter]','спина');
    await click('[data-service="10"]');
    assert.deepEqual(await checked(),[7,8,10]);
    assert(await page.$eval('[data-all="5"]',el=>el.indeterminate));
    await page.$eval('[data-filter]',el=>{el.value='';el.dispatchEvent(new Event('input'));});
    await page.select('#abForm [name=mode]','split');
    await click('[name=pool_4]');
    assert.equal(await page.$eval('[name=limit_7]',el=>el.disabled),true);
    assert.equal(await page.$eval('[name=poolLimit_4]',el=>el.disabled),false);
    await page.select('#abForm [name=mode]','shared');
    await page.evaluate(()=>{
      document.querySelector('#abForm [name=duration]').value='';
      document.querySelector('#abForm [name=limit]').value='';
    });
    await click('#abSave');
    await page.waitForFunction(()=>document.getElementById('abError').textContent.includes('безлимитных'));
    assert.equal(writes.length,1);
    await page.type('#abForm [name=duration]','1');
    await page.type('#abForm [name=limit]','3');
    await click('#abSave'); await closeWait();
    assert.deepEqual(catalog.types[0].services.map(s=>s.id).sort((a,b)=>a-b),[7,8,10]);
    await click('[data-ab="type"][data-id="2"]');
    assert.deepEqual(await checked(),[7,8,10]);
    assert(await page.$eval('[data-all="4"]',el=>el.checked));
    assert(await page.$eval('[data-all="3"]',el=>!el.checked && !el.indeterminate));
    assert(await page.$eval('[data-all="5"]',el=>el.indeterminate));
    await page.setViewport({width:390,height:844});
    assert(await page.$eval('#abDialog',el=>el.scrollWidth<=el.clientWidth+1));
    await page.select('#abForm [name=mode]','split');
    assert(await page.$eval('#abApplyExisting',el=>el.hidden));
    await page.select('#abForm [name=mode]','shared');
    page.once('dialog',d=>d.dismiss());
    await click('#abApplyExisting');
    assert.equal(writes.length,2);
    assert(await page.$eval('#abDialog',el=>el.open));
    page.once('dialog',d=>d.accept());
    await click('#abApplyExisting'); await closeWait();
    await page.waitForFunction(()=>document.getElementById('abStatus').textContent.includes('Обновлено абонементов: 2'));
    await page.setViewport({width:1280,height:900});
    await click('[data-ab="passes"]');
    await click('[data-ab="issue"]');
    await page.select('#abForm [name=typeId]','2');
    await page.type('#abForm [name=clientSearch]','Учебный');
    await page.waitForSelector('[name=clientId] option[value="9"]');
    await page.select('#abForm [name=clientId]','9');
    await click('#abSave'); await closeWait();
    await click('[data-ab="action"][data-id="use"]');
    await page.select('#abForm [name=serviceId]','7');
    await click('#abSave');
    await page.waitForFunction(()=>document.getElementById('abError').textContent.includes('Повторите'));
    await page.evaluate(()=>{ const f=document.getElementById('abForm'); f.requestSubmit(); f.requestSubmit(); });
    await closeWait(); await page.waitForSelector('.ab-detail dd');
    assert.equal(retries.length,2);
    assert.equal(retries[0],retries[1]);
    assert.match(retries[0],/^[0-9a-f-]{36}$/);
    assert.match(await page.$eval('#abBody',el=>el.textContent),/Сотрудник № 19/);
    assert.equal(await page.$('#abBody img'),null);
    await page.setViewport({width:390,height:844});
    const overflow = await page.$eval('#abBody',el=>el.scrollWidth-el.clientWidth);
    assert(overflow<=1,'Мобильная карточка в границах экрана');
    pass.type = {...pass.type,mode:'split',services:[{id:7,title:'Услуга А',poolId:'category:5'},{id:8,title:'Услуга Б',poolId:'category:5'},{id:10,title:'Услуга В'}]};
    pass.remaining = {'category:5':0,'10':2};
    await click('[data-ab="passes"]');
    await click('[data-ab="pass"]');
    await page.waitForSelector('.ab-detail');
    assert.match(await page.$eval('.ab-detail',el=>el.textContent),/Общий остаток группы · Услуга А, Услуга Б0/);
    await click('[data-ab="action"][data-id="use"]');
    assert.deepEqual(await page.$$eval('[name=serviceId] option',els=>els.map(el=>el.value)),['10']);
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{
      ME.role='admin_cashier';
      ME.abonementAccess={adjustAbonement:true,viewAbonements:true,refundAbonement:true};
      applyRoleNav(ME.role);
    });
    await click('[data-ab="passes"]');
    await page.waitForSelector('[data-ab="refundMode"]');
    assert.equal(await page.$('[data-ab="issue"]'),null);
    assert(await page.$eval('[data-ab="catalog"]',el=>el.hidden));
    await click('[data-ab="pass"]');
    await page.waitForSelector('[data-id="adjust"]');
    assert.deepEqual(await page.$$eval('[data-ab="action"]',els=>els.map(el=>el.dataset.id)),['adjust']);
    await click('[data-ab="passes"]');
    await click('[data-ab="refundMode"]');
    await click('[data-ab="quote"]');
    await page.waitForSelector('#abDialog[open]');
    assert.match(await page.$eval('#abFields',el=>el.textContent.replace(/\s/g,'')),/3×5500.*16500.*37500/);
    await page.keyboard.press('Escape');
    assert(!writes.some(p=>p.includes('refunds')));
    await click('[data-ab="quote"]');
    await click('#abSave'); await closeWait();
    await page.waitForFunction(()=>document.getElementById('abBody').textContent.includes('Аннулирован'));
    assert.equal(writes.filter(p=>p.includes('refunds')).length,1);
    await page.evaluate(()=>showLogin());
    assert.equal(await page.$eval('#abBody',el=>el.childElementCount),0);
    assert.equal(await page.$eval('#abDialog',el=>el.open),false);
    assert.deepEqual(errors,[]);
    console.log('PASS: role menus, catalog and category selection, unlimited validation, issue, history, retained requestId, duplicate submit, escaped titles and mobile layout.');
  } finally { await browser.close(); }
}
main().catch(e=>{ console.error(e); process.exitCode=1; });
