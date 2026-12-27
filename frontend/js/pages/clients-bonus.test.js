'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./clients.js'), 'utf8');

function form(quick) {
  const calls = [], notices = [], closed = [];
  const input = { value: '30' }, buttons = [{}, {}];
  const fields = { [quick ? 'qAmt' : 'bma']: input, [quick ? 'qCmt' : 'bmc']: { value: 'test' } };
  let reply, refreshes = 0;
  const ctx = vm.createContext({
    document: { getElementById: id => fields[id], querySelectorAll: () => buttons },
    api: (method, url, body) => new Promise((resolve, reject) => {
      calls.push({ method, url, ...body });
      reply = { resolve, reject };
    }),
    closeModal: id => closed.push(id), fireConfetti() {},
    notify: (message, type) => notices.push({ message, type }),
  });
  vm.runInContext(source, ctx);
  vm.runInContext('bonusTarget = 7', ctx);
  ctx.loadClients = () => { refreshes++; };
  return { calls, notices, closed, input, buttons, get refreshes() { return refreshes; },
    get reply() { return reply; }, submit: sign => quick ? ctx.quickB(7, sign) : ctx.submitBonus(sign) };
}

for (const quick of [true, false]) {
  const modal = quick ? 'clientModal' : 'bonusModal';
  test(modal + ' accepts only positive whole input before applying the sign', async () => {
    const f = form(quick);
    for (const value of ['', '0', '-5', '1.5', '2147483648']) {
      f.input.value = value;
      const request = f.submit(-1);
      assert.equal(f.calls.length, 0);
      await request;
      assert.equal(f.notices.at(-1).type, 'err');
    }
  });

  test(modal + ' sends one debit, keeps input on refusal and displays a confirmed zero', async () => {
    const f = form(quick);
    const first = f.submit(-1);
    f.submit(-1);
    f.submit(1);
    assert.deepEqual(f.calls, [{ method: 'POST', url: '/api/clients/7/bonus', amount: -30, description: 'test' }]);
    assert.ok(f.buttons.every(button => button.disabled));
    f.reply.reject(Object.assign(new Error('Недостаточно бонусов для списания'), { status: 409 }));
    await first;
    assert.deepEqual(f.notices, [{ message: 'Недостаточно бонусов для списания', type: 'err' }]);
    assert.equal(f.input.value, '30');
    assert.ok(f.buttons.every(button => !button.disabled));
    assert.deepEqual(f.closed, []);
    assert.equal(f.refreshes, 0);
    const retry = f.submit(-1);
    f.reply.resolve({ ok: true, newBalance: 0 });
    await retry;
    assert.equal(f.calls.length, 2);
    assert.match(f.notices.at(-1).message, /Списано 30.*Остаток 0/);
    assert.deepEqual(f.closed, [modal]);
    assert.equal(f.refreshes, 1);
  });

  test(modal + ' shows the balance returned with the accrual', async () => {
    const f = form(quick);
    const request = f.submit(1);
    assert.equal(f.calls[0].amount, 30);
    f.reply.resolve({ ok: true, newBalance: 87 });
    await request;
    assert.match(f.notices[0].message, /Начислено 30.*Остаток 87/);
  });
}
