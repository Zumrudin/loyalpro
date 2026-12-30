'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function paymentUi() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', addEventListener() {} });
    return elements.get(id);
  };
  const ctx = vm.createContext({ document: { getElementById: element }, jrEscape: String, jrIcon: String });
  const run = script => vm.runInContext(script, ctx);
  for (const file of ['journal.js', 'journal-payment.js']) {
    run(fs.readFileSync(path.join(__dirname, '../frontend/js/pages', file), 'utf8'));
  }
  ctx.jrRenderPayment = jest.fn();
  ctx.jrCanEditJournal = () => true;
  ctx.jrIcon = String;
  ctx.ME = { role: 'admin' };
  run(`
    journal.session = { sessionId: 'session', recordId: 7 };
    journal.payment = {
      recordId: 7,
      base: { due: 80, certificateAccess: { lookup: true, lookupByOwner: false, undo: true }, methods: [
        { method: 'account', id: 1, title: 'Касса', available: true, limit: 80 }
      ] },
      certificateChoices: [{ id: 1, title: 'Сертификат', available: 80, balance: 100, requiresForfeitConfirmation: true, selectionToken: 'opaque' }]
    };
    journal.payment.data = jrPaymentView(journal.payment.base, journal.session);
  `);
  return { run, ctx, element };
}

test('certificate requires explicit confirmation, leaves a mixed payment remainder and serializes only opaque selection', () => {
  const { run, element } = paymentUi();
  element('jrCertificateAmount0').value = '50';
  run('jrApplyCertificate(0)');
  expect(run('jrSessionPending()')).toBe(false);
  element('jrCertificateForfeit0').checked = true;
  run('jrApplyCertificate(0)');
  expect(run('jrPaymentView(journal.payment.base, journal.session).methods[0].limit')).toBe(30);
  expect(run('jrSessionPending()')).toBe(true);
  expect(run('jrSessionBody().certificates')).toEqual([{ selectionToken: 'opaque', amount: 50, confirmForfeit: true }]);
  run('jrDropCertificate(0)');
  expect(run('jrSessionPending()')).toBe(false);
});

test('only code lookup is shown even with legacy grants and cancellation still checks permission', () => {
  const { run, ctx, element } = paymentUi();
  ctx.jrApi = jest.fn();
  run("journal.payment.base.savedCertificates = [{ id: 1, eventId: 9, title: 'Сертификат', amount: 20 }]");
  run('journal.payment.base.certificateAccess.lookupByOwner = true');
  expect(run('jrPaymentCertificates(journal.payment, journal.session)')).not.toContain('jrCertificateOwner');
  run('journal.payment.base.certificateAccess.lookup = false');
  expect(run('jrPaymentCertificates(journal.payment, journal.session)')).toBe('');
  run('jrLookupCertificates()');
  expect(ctx.jrApi).not.toHaveBeenCalled();
  run('journal.payment.base.certificateAccess.undo = false');
  run('jrUndoCertificate(0)');
  expect(run('jrSessionBody().removeCertificates')).toBeUndefined();
  run('journal.payment.base.certificateAccess.undo = true');
  element('jrCertificateReason').value = 'Ошибочный способ оплаты';
  run('jrUndoCertificate(0)');
  expect(run('jrPaymentView(journal.payment.base, journal.session).due')).toBe(100);
  expect(run('jrSessionBody().removeCertificates')).toEqual([{ eventId: 9, reason: 'Ошибочный способ оплаты' }]);
});

test('lookup sends the supplied code in POST body and clears the field before waiting', async () => {
  const { run, ctx, element } = paymentUi();
  ctx.jrWithBusy = (_, callback) => callback();
  const field = element('jrCertificateCode');
  field.value = ' CODETEST ';
  ctx.jrApi = jest.fn(async (_path, body) => {
    expect(field.value).toBe('');
    expect(run('jrSessionBody()')).toEqual({ sessionId: 'session', recordId: 7 });
    expect(body).toEqual({ code: 'CODETEST' });
    return { certificates: [] };
  });
  await run('jrLookupCertificates()');
  expect(ctx.jrApi).toHaveBeenCalledWith('payments/7/certificates', { code: 'CODETEST' });
  expect(run('jrPaymentCertificates(journal.payment, journal.session)')).toContain('Подходящих сертификатов нет');
});

test('queued new records cannot use certificates even when lookup is offered by the API', () => {
  const { run } = paymentUi();
  run('journal.payment.recordId = -7');
  expect(run('jrPaymentCertificates(journal.payment, journal.session)')).toBe('');
  run('jrApplyCertificate(0)');
  expect(run('jrSessionBody().certificates')).toBeUndefined();
});

test('confirmed certificate is visible without undo permission and appears once with undo permission', () => {
  const { run } = paymentUi();
  run(`
    journal.payment.base.certificateAccess.undo = false;
    journal.payment.base.payments = [{
      method: 'gift_certificate', methodId: '4', title: 'Синтетический', amount: 25, status: 'confirmed'
    }];
  `);
  const visible = () => run('jrPaymentBreakdown(journal.payment.base, journal.session)');
  expect(visible()).toContain('Сертификат · Синтетический');
  expect(visible()).not.toContain('data-review-certificate');
  run(`
    journal.payment.base.certificateAccess.undo = true;
    journal.payment.base.savedCertificates = [{ id: 4, title: 'Синтетический', eventId: 7, amount: 25 }];
  `);
  expect(visible().match(/Сертификат · Синтетический/g)).toHaveLength(1);
  expect(visible()).toContain('data-review-certificate');
});

test('services lookup opens payment, clears the number and waits for explicit application', async () => {
  const { run, ctx, element } = paymentUi();
  const field = element('jrServiceCertificateCode');
  field.value = 'TEST01';
  ctx.jrPayFromCard = jest.fn(async () => true);
  ctx.jrWithBusy = (_, callback) => callback();
  ctx.jrApi = jest.fn(async () => ({ certificates: [{ id: 2, available: 70, balance: 70, linksClient: true, title: 'Подарок' }] }));
  await run('jrServiceCertificatePayment(7)');
  expect(field.value).toBe('');
  expect(ctx.jrPayFromCard).toHaveBeenCalledWith(7);
  expect(ctx.jrApi).toHaveBeenCalledWith('payments/7/certificates', { code: 'TEST01' });
  expect(run('jrPaymentCertificates(journal.payment, journal.session)')).toContain('в карточке клиента');
  expect(run('jrSessionPending()')).toBe(false);
  field.value = 'x';
  await run('jrServiceCertificatePayment(7)');
  expect(ctx.jrApi).toHaveBeenCalledTimes(1);
});
