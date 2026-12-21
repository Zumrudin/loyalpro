'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const flush = () => new Promise(resolve => setImmediate(resolve));
const terminal = { id: 'terminal-1', name: 'Тестовая касса' };
const devices = [terminal.name];

function setup(result) {
  const status = {};
  const terminalStatus = {};
  const terminalSettings = { hidden: true };
  const fieldset = {};
  const terminalSelect = {
    replaceChildren(option) { this.options = [option]; },
    add(option) { this.options.push(option); },
  };
  const saveTerminal = {};
  const elements = {
    fieldset,
    '[role=status]': status,
    '[data-picker]': {},
    '[data-secret]': {},
    '[data-terminal-settings]': terminalSettings,
    '[data-terminal-status]': terminalStatus,
  };
  const form = {
    elements: { token: { value: '' }, terminalId: terminalSelect, saveTerminal, checkConnection: {} },
    querySelector: key => elements[key],
  };
  const api = jest.fn().mockResolvedValue(result);
  const context = vm.createContext({
    document: { createElement: () => form },
    Option: function (text, value) { Object.assign(this, { text, value }); },
    api,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages/finance-fiscal.js'), 'utf8'), context);
  context.finEvotorSettings();
  return { api, form, fieldset, status, terminalStatus, terminalSettings, terminalSelect, saveTerminal };
}

test('reopening Evotor settings renders the saved terminal without submitting a token or terminal', async () => {
  const { api, status, terminalStatus, terminalSelect, saveTerminal } = setup({
    devices, terminals: [terminal], selectedTerminal: { ...terminal, available: true },
  });
  await flush();
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('POST', '/api/finance/kkm/evotor/check', {});
  expect(status.textContent).toBe('Связь подтверждена');
  expect(terminalStatus.textContent).toBe('Касса филиала: Тестовая касса');
  expect(terminalSelect.value).toBe(terminal.id);
  expect(saveTerminal.disabled).toBe(true);
});

test('a single terminal requires an explicit selection and save even after a token update', async () => {
  const result = { devices, terminals: [terminal], selectedTerminal: null };
  const { api, form, status, terminalSelect, saveTerminal } = setup(result);
  await flush();
  form.onsubmit({ preventDefault() {} });
  await flush();
  expect(status.textContent).toMatch(/^Токен сохранён\./);
  expect(form.elements.token.value).toBe('');
  expect(terminalSelect.value).toBe('');
  expect(saveTerminal.disabled).toBe(true);
  await saveTerminal.onclick();
  expect(api).toHaveBeenCalledTimes(2);
  terminalSelect.value = terminal.id;
  terminalSelect.onchange();
  expect(saveTerminal.disabled).toBe(false);
  expect(api).toHaveBeenCalledTimes(2);
  api.mockResolvedValueOnce({ ...result, selectedTerminal: { ...terminal, available: true } });
  await saveTerminal.onclick();
  expect(api).toHaveBeenLastCalledWith('PUT', '/api/finance/kkm/evotor/terminal', { terminalId: terminal.id });
  expect(status.textContent).toBe('Касса филиала сохранена.');
  expect(saveTerminal.disabled).toBe(true);
});

test('a missing saved terminal leaves the list unselected and disambiguates matching names', async () => {
  const replacement = { ...terminal, id: 'terminal-2' };
  const { api, status, terminalStatus, fieldset, terminalSelect, saveTerminal } = setup({
    devices,
    terminals: [terminal, replacement],
    selectedTerminal: { ...terminal, id: 'terminal-missing', available: false },
  });
  await flush();
  expect(api).toHaveBeenCalledTimes(1);
  expect(terminalStatus.textContent).toMatch(/недоступна/);
  expect(terminalSelect.value).toBe('');
  expect(saveTerminal.disabled).toBe(true);
  expect(terminalSelect.options.map(option => option.text)).toEqual([
    'Выберите кассу', 'Тестовая касса (terminal-1)', 'Тестовая касса (terminal-2)',
  ]);
  terminalSelect.value = replacement.id;
  terminalSelect.onchange();
  api.mockRejectedValueOnce(new Error('Касса больше недоступна'));
  await saveTerminal.onclick();
  expect(status.textContent).toBe('Касса больше недоступна');
  expect(terminalStatus.textContent).toMatch(/недоступна/);
  expect(fieldset.disabled).toBe(false);
  expect(saveTerminal.disabled).toBe(false);
});

test('legacy connection responses keep the existing status and hide the terminal picker', async () => {
  const { status, terminalSettings } = setup({ devices });
  await flush();
  expect(status.textContent).toBe('Касса найдена: Тестовая касса');
  expect(terminalSettings.hidden).toBe(true);
});

test('Evotor settings render without a disconnected KKM Server warning', async () => {
  const panel = { isConnected: true, append: jest.fn() };
  const ctx = vm.createContext({ api: async () => ({ evotorEnabled: true, configured: false, rows: [] }) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages/finance-fiscal.js'), 'utf8'), ctx);
  ctx.finEvotorSettings = () => 'Evotor settings';
  await ctx.finFiscalRender(panel);
  expect(panel.append.mock.calls).toEqual([['Evotor settings']]);
});
