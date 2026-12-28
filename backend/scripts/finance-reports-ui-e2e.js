'use strict';

// Actual UI assets with synthetic API only, loopback origin, no DB/provider access.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert/strict');
const puppeteer = require('puppeteer');
async function main() {
  const assets = path.resolve(__dirname, '../../frontend');
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end('<div id="finWorkspacePanel"></div><script>window.TOKEN="synthetic";window.notify=(m)=>window.lastNotice=m;window.navTo=()=>{};window.api=async(method,url,body)=>{window.calls.push({method,url,body});if(url.includes("filter-options"))return {staff:[],goods:[],services:[],counterparties:[]};if(url.includes("references"))return {articles:[]};if(url.split("?")[0].endsWith("/accounts"))return {accounts:[]};if(url.includes("reports/options"))return {services:[],goods:[]};if(url.includes("drilldown"))return {rows:[window.doc],total:1};if(url.includes("documents"))return {rows:[window.doc],total:1};if(url.includes("files"))return {rows:[]};return {journalDaily:{total:100,abonementRefunds:37500},group:"day",rows:[{key:"2026-12-01",month:"2026-12",article:"services",count:1,income:100,expense:0,net:100}],summary:{income:100,expense:0,net:100},note:"Synthetic"};};window.calls=[];window.doc={id:1,date:"2026-12-01",number:"ST-1",recipient:"Synthetic",article:"Sale",amount:100,status:"posted",visitId:123,items:[{title:"<img src=x onerror=alert(1)>"}]};</script><script src="/js/pages/finance-reports.js"></script><script src="/js/pages/finance-exchange-ui.js"></script>');
    }
    const file = path.join(assets, req.url);
    if (!file.startsWith(assets + path.sep)) {
      res.statusCode = 403;
      return res.end();
    }
    try {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.end(fs.readFileSync(file));
    } catch (_) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.evaluate(() => fnReportsRender('period'));
    await page.waitForSelector('[data-report-row]');
    await page.click('[data-report-row]');
    await page.waitForSelector('#fnReportDetail table');
    assert.equal(await page.$eval('#fnReportDetail img', () => true).catch(() => false), false);
    assert.equal(await page.evaluate(() => fnReportTrailingYear('2026-12-18')), '2025-12-19');
    assert.equal(await page.evaluate(() => fnReportTrailingYear('2024-02-29')), '2023-03-01');
    await page.evaluate(() => fnReportsRender('pnl'));
    await page.waitForSelector('[data-report-row]');
    assert.equal(await page.$eval('#fnReportForm', e => e.elements.from.value), await page.evaluate(() => fnReportTrailingYear(new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Moscow'
    }).format(new Date()))));
    await page.evaluate(() => fnReportsRender('documents'));
    await page.waitForSelector('[data-report-visit]');
    assert.equal(await page.$eval('#fnReportResult', e => e.textContent.includes('<img')), true, 'document contents visible');
    await page.setViewport({
      width: 390,
      height: 844
    });
    await page.evaluate(() => fnReportsRender('day-summary'));
    await page.waitForSelector('[data-report-row]');
    assert.equal(await page.$eval('#fnReportForm', e => e.textContent.includes('Открыть день в журнале')), true, 'journal shortcut visible');
    assert.match(await page.$eval('#fnReportSummary',e=>e.textContent.replace(/\s/g,'')),/Поступиливкассу.*100.*Возвратыабонементов.*37500/);
    await page.evaluate(() => fnExchangeRender('import'));
    await page.waitForSelector('#fnExchangeUpload');
    await page.click('#fnExchangePreview');
    assert.equal(await page.evaluate(() => window.lastNotice), 'Выберите XLSX-файл.');
    await page.evaluate(() => fnExchangeRender('files'));
    await page.waitForFunction(() => document.querySelector('#fnExchangeFiles').textContent.includes('Файлов пока нет'));
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => window.calls.some(c => c.method !== 'GET')), false);
    console.log('PASS: reports, exact drilldown, document contents/XSS, mobile/day journal link, import validation, author file history; synthetic API only.');
  } finally {
    if (browser) await browser.close();
    await new Promise(r => server.close(r));
  }
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
