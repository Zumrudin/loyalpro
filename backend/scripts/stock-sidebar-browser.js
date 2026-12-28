'use strict';
// Actual shell and real stock/economics loaders. Every request is intercepted;
// synthetic responses only, with non-GET traffic rejected before it can leave.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const root = path.resolve(__dirname, '../../frontend');
const original = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const tabs = ['storages','goods','tech-cards','docs','inventory','labels','reports','settings'];
const labels = ['Склады','Товары','Технологические карты','Складские операции','Инвентаризация','Печать товарных ценников','Отчеты','Настройки'];
const scripts = ['js/core/utils.js','js/core/api.js','js/core/static-events.js','js/core/ui-events.js','js/core/dynamic-events.js','js/core/nav.js','js/core/sidebar.js', 'js/pages/economics-table.js','js/pages/economics.js', ...[...original.matchAll(/<script src="(js\/pages\/stock[^"?]*\.js)[^"]*"><\/script>/g)].map(m=>m[1])];
function shell(role) {
  return original.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace('<html lang="ru">','<html lang="ru" data-skin="ivory">').replace('</head>','<style>*{animation:none!important;transition:none!important}</style></head>').replace('</body>',`<script>localStorage.setItem('lp_tk','synthetic');function showLbar(){};let ME={role:${JSON.stringify(role)}};function notify(){};function financeMenuVisible(){return true};function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}function escAttr(v){return esc(v);}window.__prints=0;window.print=()=>{window.__prints++;window.__printSnapshot={printing:document.body.classList.contains('stock-printing'),labels:document.querySelectorAll('#stockPrintArea .stock-price-label').length};};</script>${scripts.map(s=>`<script src="/${s}"></script>`).join('')}<script>document.getElementById('loginScreen').style.display='none';document.getElementById('app').style.display='flex';applyRoleNav(ME.role);sidebarInit();if(_navAllowed('stock'))navTo('stock',{keepHash:true});</script></body>`);
}
async function main() {
  const browser = await puppeteer.launch({headless:true,executablePath:process.env.CHROME_PATH||'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});
  const errors=[],writes=[],unexpected=[],screenshots=[];
  try {
    for (const role of ['owner','admin','specialist','admin_cashier']) {
      const page=await browser.newPage();
      await page.setViewport({width:1440,height:1000});
      page.on('pageerror',e=>errors.push(`${role}: ${e.message}`));
      await page.setRequestInterception(true);
      page.on('request',req=>{
        const u=new URL(req.url());
        if(req.method()!=='GET'){writes.push(u.pathname);return req.abort();}
        if(u.origin!=='https://stock-sidebar.test')return req.abort();
        const send=(data,type='application/json')=>req.respond({status:200,contentType:type,body:typeof data==='string'?data:JSON.stringify(data)});
        if(u.pathname==='/')return send(shell(role),'text/html');
        if(/^\/(js|css|fonts|img)\//.test(u.pathname)){
          const file=path.join(root,u.pathname);
          if(!fs.existsSync(file))return req.respond({status:404});
          return req.respond({status:200,contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream',body:fs.readFileSync(file)});
        }
        if(u.pathname==='/api/stock/dictionaries')return send({storages:[{id:1,title:'Учебный склад'}],units:[{id:1,title:'шт'}],accounts:[{id:11,title:'Учебная касса'}],suppliers:[],staff:[],categories:[]});
        if(u.pathname==='/api/stock/goods')return send({goods:[{id:1,title:'Синтетический крем',local_sale_price:123,stock_active:true,unit:'шт',balances:[]}]});
        if(u.pathname==='/api/stock/goods/1')return send({good:{id:1,title:'Синтетический крем',local_sale_price:123,unit:'шт',balances:[]},balances:[],openings:[],receipts:[],techCards:[],movements:{movements:[],total:0}});
        if(u.pathname==='/api/stock/documents/1')return send({id:1,kind:'receipt',status:'posted',origin:'yclients',lines:[],payments:[]});
        if(u.pathname==='/api/stock/documents')return send({documents:[],total:0});
        if(u.pathname==='/api/stock/operations')return send({operations:[],total:0,page:1,limit:50,summary:{}});
        if(u.pathname==='/api/stock/operations/services')return send({services:[]});
        if(u.pathname==='/api/stock/reports/turnover')return send({rows:[]});
        if(u.pathname==='/api/stock/settings')return send({});
        if(u.pathname==='/api/economics/coverage')return send({services:[]});
        if(u.pathname==='/api/economics/tech-cards')return send({cards:[]});
        if(u.pathname.startsWith('/api/')){unexpected.push(u.pathname);return send({});}
        return req.respond({status:204});
      });
      await page.goto('https://stock-sidebar.test/#stock/goods',{waitUntil:'networkidle0'});
      if(!['owner','admin'].includes(role)){
        assert.equal(await page.evaluate(()=>_navAllowed('stock')),false,`${role} cannot navigate to stock`);
        assert(await page.$$eval('[data-grp="stock"]',els=>els.every(el=>!el.getClientRects().length)),`${role} stock groups hidden`);
        await page.close();continue;
      }
      for(const nav of ['mainNav','mnavList'])assert.deepEqual(await page.$$eval(`#${nav} [data-stock-tab]`,els=>els.map(el=>el.textContent.trim())),labels);
      const choose=async(tab,mobile=false)=>{
        if(mobile)await page.evaluate(()=>openMenu());
        const nav=mobile?'mnavList':'mainNav';
        await page.evaluate(id=>{const g=document.querySelector(`#${id} [data-grp="stock"]`);if(!g.classList.contains('open'))g.querySelector('.nav-grp-t').click();},nav);
        await page.click(`#${nav} [data-stock-tab="${tab}"]`);
        await page.waitForFunction(t=>location.hash==='#stock/'+t && _stock.tab===t && document.getElementById('stockStatus').textContent==='' && document.querySelector('#mainNav .tn.active')?.dataset.stockTab===t,{},tab);
        for(const id of ['mainNav','mnavList'])assert.deepEqual(await page.$$eval(`#${id} .tn.active`,els=>els.map(el=>el.dataset.stockTab)),[tab],`${id}: exactly one active item`);
        assert.equal(await page.$eval('#stockSectionTitle',el=>el.textContent.trim()),labels[tabs.indexOf(tab)]);
        if(mobile)assert.equal(await page.$eval('#mnavDrawer',el=>el.classList.contains('open')),false);
      };
      for(const tab of tabs.filter(t=>role==='owner'||t!=='settings')){console.log(role,tab);await choose(tab);}
      await choose('docs');
      await page.evaluate(() => stockDocumentOpen('receipt'));
      assert.equal(await page.$eval('#stockReceiptPaid', el => el.checked), false);
      await page.click('#stockReceiptPaid');
      await page.select('#stockReceiptAccount','11');
      const draft = await page.evaluate(() => {
        stockReceiptAddGood({id:1,title:'Учебный товар',actual_cost:100},0);
        return stockReceiptDraft();
      });
      assert.equal(draft.isPaid,true);
      assert.equal(draft.accountId,11);
      assert.match(draft.requestId,/^[0-9a-f-]{36}$/);
      await page.evaluate(() => stockDocumentClose());
      await choose('labels');
      await page.waitForSelector('#stockTab-labels [data-label-id]');
      for(const width of [1440,390]){
        await page.setViewport({width,height:width===390?844:1000});
        const layout=await page.$eval('.stock-labels-row',el=>({checkbox:el.querySelector('input').getBoundingClientRect().width,name:el.querySelector('span').getBoundingClientRect().width}));
        assert(layout.checkbox<=24 && layout.name>=100,`readable label selection at ${width}: ${JSON.stringify(layout)}`);
      }
      await page.setViewport({width:1440,height:1000});
      await page.click('#stockTab-labels [data-label-id]');
      await page.click('#stockTab-labels [data-label-action="preview"]');
      assert.equal(await page.$$eval('#stockLabelsPreview .stock-price-label',els=>els.length),1);
      assert(await page.$eval('#stockLabelsPreview',el=>el.textContent.includes('Синтетический крем') && el.textContent.includes('123')));
      await page.screenshot({path:'/tmp/stock-sidebar-'+role+'-labels-preview.png'});
      screenshots.push('/tmp/stock-sidebar-'+role+'-labels-preview.png');
      await page.click('#stockTab-labels [data-label-action="print"]');
      assert.deepEqual(await page.evaluate(()=>({calls:window.__prints,...window.__printSnapshot})),{calls:1,printing:true,labels:1});
      assert.equal(await page.$$eval('#stockPrintArea .stock-price-label',els=>els.length),0);
      await page.emulateMediaType('print');
      await page.evaluate(()=>{stockLabelsPreview(false);document.getElementById('stockPrintArea').innerHTML=stockLabelsMarkup();document.body.classList.add('stock-printing');});
      assert(await page.$eval('#stockPrintArea',el=>getComputedStyle(el).display!=='none'));
      assert(await page.$eval('#app',el=>!el.getClientRects().length),'app chrome hidden for printing');
      if(role==='owner')await page.pdf({path:'/tmp/stock-labels-synthetic.pdf',preferCSSPageSize:true,printBackground:true});
      await page.evaluate(()=>{document.body.classList.remove('stock-printing');document.getElementById('stockPrintArea').innerHTML='';});
      await page.emulateMediaType('screen');
      assert.equal(await page.evaluate(()=>document.body.classList.contains('stock-printing')),false);
      if(role==='admin'){
        assert(await page.$$eval('[data-stock-tab="settings"]',els=>els.every(el=>el.style.display==='none')));
        await page.evaluate(()=>location.hash='stock/settings');
        await page.waitForFunction(()=>document.getElementById('stockTab-settings').textContent.includes('Настройки доступны владельцу'));
        assert.equal(await page.$('#stockSettingsSave'),null);
        assert.equal(await page.$('#mainNav [data-stock-tab="settings"].active'),null);
      }
      for(const [route,active] of [['suppliers','storages'],['turnover','reports'],['balances','reports']]){
        await page.evaluate(r=>location.hash='stock/'+r,route);
        await page.waitForFunction(r=>_stock.tab===r,{},route);
        assert.equal(await page.$eval('#mainNav .tn.active',el=>el.dataset.stockTab),active);
        await page.reload({waitUntil:'networkidle0'});
        assert.equal(await page.evaluate(()=>_stock.tab),route,'deep link survives refresh');
      }
      for(const [route,modal] of [['good/1','stockGoodModal'],['doc/1','stockDocModal']]){
        await page.evaluate(r=>location.hash='stock/'+r,route);
        await page.waitForFunction(id=>document.getElementById(id).open,{},modal);
        await page.reload({waitUntil:'networkidle0'});
        assert(await page.$eval('#'+modal,el=>el.open),'detail deep link survives F5');
        await page.keyboard.press('Escape');
      }
      await choose('goods');await choose('storages');
      await page.goBack({waitUntil:'networkidle0'});
      await page.waitForFunction(()=>_stock.tab==='goods');
      await page.goForward({waitUntil:'networkidle0'});
      await page.waitForFunction(()=>_stock.tab==='storages');
      const toggle=await page.$('#mainNav [data-grp="stock"] > .nav-grp-t');
      await toggle.focus();await page.keyboard.press('Enter');
      assert.equal(await toggle.evaluate(el=>el.getAttribute('aria-expanded')),'false');
      await page.keyboard.press('Space');
      assert.equal(await toggle.evaluate(el=>el.getAttribute('aria-expanded')),'true');
      for(const width of [1440,390])for(const theme of ['light','dark']){
        await page.setViewport({width,height:width===390?844:1000});
        await page.evaluate(t=>{if(t==='dark'){document.documentElement.removeAttribute('data-skin');document.documentElement.dataset.theme='dark';}else{document.documentElement.dataset.skin='ivory';document.documentElement.removeAttribute('data-theme');}},theme);
        await choose('storages',width===390);
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no document horizontal overflow');
        if(width===390)await page.evaluate(()=>openMenu());
        const file=`/tmp/stock-sidebar-${role}-${width}-${theme}.png`;
        await page.screenshot({path:file});screenshots.push(file);
        const group=await page.$((width===390?'#mnavList':'#mainNav')+' [data-grp="stock"]');
        const crop=file.replace('.png','-group.png');if(await group.evaluate(el=>el.getBoundingClientRect().width>0)){await group.screenshot({path:crop});screenshots.push(crop);}
        if(width===390)await page.evaluate(()=>closeMenu());
      }
      await page.close();
    }
    assert.deepEqual(errors,[],'no browser errors');assert.deepEqual(writes,[],'no mutation requests');assert.deepEqual(unexpected,[],'all API routes explicitly mocked');
    console.log(JSON.stringify({result:'PASS',scenarios:'actual loaders, ordered sections, roles, active children, keyboard group, legacy deep links, refresh/history, mobile drawer, themes/overflow',screenshots},null,2));
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
