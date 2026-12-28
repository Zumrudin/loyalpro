'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
const nav = fs.readFileSync(path.join(__dirname, '../core/nav.js'), 'utf8');
const utils = fs.readFileSync(path.join(__dirname, '../core/utils.js'), 'utf8');
for (const role of ['owner', 'admin', 'specialist', 'admin_cashier', 'unknown']) {
  test(`module menus and direct-link visibility for ${role}`, () => {
    const items = [...html.matchAll(/class="tn" data-p="(economics|broadcasts|abonements)" data-roles="([^"]+)"/g)].map(m => ({ dataset: { p: m[1], roles: m[2] }, style: {}, classList: { add() {}, remove() {} } }));
    assert.equal(items.filter(x => x.dataset.p === 'economics').length, 2);
    assert.equal(items.filter(x => x.dataset.p === 'broadcasts').length, 2);
    const ctx = vm.createContext({ ME: { role, abonementAccess: { viewAbonements: true } }, window: { addEventListener() {} }, document: { addEventListener() {},
      // Группы и заголовки секций бокового меню (Ivory & Brass) заглушке не нужны.
      getElementById: () => null,
      querySelectorAll(s) {
        if (/nav-grp|nav-sec-t|data-mobile-nav/.test(s)) return [];
        const page = s.match(/data-p="([^"]+)"/)?.[1];
        return page ? items.filter(x => x.dataset.p === page) : items;
      },
      querySelector: s => items.find(x => s.includes(`data-p="${x.dataset.p}"`)),
    } });
    vm.runInContext(utils, ctx);
    vm.runInContext(nav, ctx);
    ctx.applyRoleNav(role);
    const allowed = ['owner', 'admin'].includes(role);
    for (const item of items) assert.equal(item.style.display !== 'none', allowed || (item.dataset.p === 'abonements' && role === 'admin_cashier'));
    for (const page of ['economics', 'broadcasts']) assert.equal(ctx._navAllowed(page), allowed);
    assert.equal(ctx._navAllowed('abonements'), allowed || role === 'admin_cashier');
    ctx.ME.abonementAccess = { sellAbonement:true, refundAbonement:true, adjustAbonement:true };
    ctx.applyRoleNav(role);
    assert.equal(ctx._navAllowed('abonements'), false);
  });
}
