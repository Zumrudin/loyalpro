'use strict';
// Exercise the real catalog markup with a synthetic API and no network access.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const read = file => fs.readFileSync(path.resolve(__dirname, '../../frontend', file), 'utf8');
async function run() {
  const browser = await puppeteer.launch({ headless:true, args:['--no-sandbox'], executablePath:process.env.CHROME_BIN });
  try {
    const page = await browser.newPage();
    await page.setOfflineMode(true);
    const html = read('index.html');
    await page.setContent('<style>'+read('css/service-catalog.css')+'</style>'+
      html.slice(html.indexOf('<div class="page" id="page-service-catalog">'), html.indexOf('</dialog>',html.indexOf('id="svcModal"'))+9)+'</div>');
    await page.evaluate(() => {
      window.ME = { role:'admin' };
      window.writes = [];
      window.api = async (method,url,body) => {
        if (method === 'POST') return window.writes.push({url,body});
        if (url === '/api/service-catalog') return {categories:[],staffMembers:[],services:[{id:7,title:'Test',active:true}]};
        return {staff:[],resources:[{id:2,title:'Test',instances:[]}],accounts:[],services:[{id:-7,resources:[]}]};
      };
    });
    await page.addScriptTag({ content:read('js/pages/service-catalog.js') });
    await page.evaluate(() => loadServiceCatalog());
    assert.equal(await page.$eval('#svcDirectories', el=>el.hidden),true);
    await page.evaluate(() => { ME.role='owner'; svcRender(); });
    for (const width of [1440,390]) {
      await page.setViewport({width,height:820});
      await page.click('#svcDirectories');
      await page.waitForSelector('#sdTitle',{visible:true});
      await page.type('#sdTitle','Test');
      assert(await page.$eval('#svcModal', el => el.scrollWidth <= el.clientWidth+1));
      await page.click('#svcSave');
      await page.waitForSelector('#svcModal',{hidden:true});
      await page.click('#svcDirectories');
      await page.select('#sdKind','services');
      await page.click('[name=sdGroup]');
      await page.click('#svcSave');
      await page.waitForSelector('#svcModal',{hidden:true});
    }
    const writes = await page.evaluate(()=>window.writes);
    assert.deepEqual(writes.map(r=>r.url.split('/').pop()),['staff','services','staff','services']);
    assert.deepEqual(writes[1].body.resources,[2]);
    assert.equal(writes[1].body.catalogId,7);
    console.log('Directory access, staff creation and equipment mapping passed at 1440 and 390 px');
  } finally { await browser.close(); }
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
