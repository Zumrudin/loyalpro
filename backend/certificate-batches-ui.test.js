'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function harness() {
  const elements = new Map();
  function node() {
    return {
      value: '', textContent: '', disabled: false, children: [], setAttribute() {},
      remove() {},
      append(child) { this.children.push(child); },
      replaceChildren(...children) { this.children = children; this.textContent = ''; },
      addEventListener(event, callback) { this[event] = callback; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      focus() {},
      querySelector(key) {
        if (!elements.has(key)) elements.set(key, node());
        return elements.get(key);
      },
    };
  }
  let serial = 0;
  const scope = vm.createContext({
    document: { createElement: node, body: node() },
    crypto: { randomUUID: () => 'synthetic-request-' + ++serial },
    ME: { certificateAccess: { viewCertificates: true, manageCertificateTypes: true, revealCertificateCode: true } },
    api: jest.fn(), notify: jest.fn(),
  });
  const script = path.join(__dirname, '../frontend/js/pages/certificate-batches.js');
  vm.runInContext(fs.readFileSync(script, 'utf8'), scope);
  const el = key => elements.get(key);
  return { scope, el };
}

test('preview normalizes a quoted one-column CSV and retries the same batch after a lost response', async () => {
  const { scope, el } = harness();
  scope.api.mockResolvedValueOnce({ total: 2, valid: 2, issues: [], available: 4 })
    .mockRejectedValueOnce(new Error('Network')).mockResolvedValueOnce({ inserted: 2, available: 6 });
  scope.openCertificateBatch({ id: 8, preprinted: true });
  el('[name=codes]').value = '\uFEFF"Код"\r\n" Test001 "\r\nTEST002';
  await el('[data-batch-preview]').click();
  expect(scope.api).toHaveBeenNthCalledWith(1, 'POST', '/api/certificates/types/8/batch-preview', { codes: ['TEST001', 'TEST002'] });
  await el('[data-batch-import]').click();
  expect(el('[name=codes]').disabled).toBe(true);
  await el('[data-batch-import]').click();
  expect(scope.api.mock.calls[2]).toEqual(scope.api.mock.calls[1]);
  expect(el('[name=codes]').value).toBe('');
});

test('preview issues refer to source line numbers and never display a submitted code', async () => {
  const { scope, el } = harness();
  scope.api.mockResolvedValue({ total: 2, valid: 1, issues: [{ line: 2, error: 'Дубликат TEST001' }], available: 0 });
  scope.openCertificateBatch({ id: 8, preprinted: true });
  el('[name=codes]').value = 'code\nTEST001\n\nTEST001';
  await el('[data-batch-preview]').click();
  const issue = el('[data-batch-issues]').children[0].textContent;
  expect(issue).toContain('Строка 4');
  expect(issue).not.toContain('TEST001');
  expect(el('[data-batch-import]').disabled).toBe(true);
});

test('opening requires every permission and an active preprinted type', () => {
  const { scope, el } = harness();
  scope.ME.certificateAccess.revealCertificateCode = false;
  scope.openCertificateBatch({ id: 8, preprinted: true });
  expect(el('[name=codes]')).toBeUndefined();
  scope.ME.certificateAccess.revealCertificateCode = true;
  scope.openCertificateBatch({ id: 8, preprinted: true, archived: true });
  expect(el('[name=codes]')).toBeUndefined();
});

test('a concurrent import conflict requires a new preview and reset clears confidential input', async () => {
  const { scope, el } = harness();
  scope.api.mockResolvedValueOnce({ total: 1, valid: 1, issues: [], available: 2 })
    .mockRejectedValueOnce({ status: 409 });
  scope.openCertificateBatch({ id: 8, preprinted: true });
  const input = el('[name=codes]');
  input.value = 'TEST001';
  await el('[data-batch-preview]').click();
  await el('[data-batch-import]').click();
  expect(input.disabled).toBe(false);
  expect(el('[data-batch-import]').disabled).toBe(true);
  expect(el('[data-batch-error]').textContent).toContain('Проверьте его ещё раз');
  scope.resetCertificateBatch();
  expect(input.value).toBe('');
});
