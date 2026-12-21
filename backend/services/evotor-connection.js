'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { FinanceInputError, positiveId } = require('./finance-manual');

const pendingWrites = new Map();

function salonPath(salonId) {
  const dir = process.env.FINANCE_EVOTOR_SECRET_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new FinanceInputError('Подключение Эвотора недоступно.', 503);
  return path.join(dir, String(positiveId(salonId)));
}

async function readToken(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') throw new FinanceInputError('Токен для филиала ещё не сохранён.', 409);
    throw e;
  }
}

async function fetchTerminals(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(token))
    throw new FinanceInputError('Проверьте значение токена.');
  let devices;
  try {
    const response = await fetch('https://api.evotor.ru/api/v1/inventories/devices/search', {
      headers: { 'X-Authorization': token },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if ([401, 403].includes(response.status))
      throw new FinanceInputError('Эвотор отклонил доступ. Проверьте токен и установку приложения.', 422);
    if (!response.ok) throw new Error();
    devices = await response.json();
    if (!Array.isArray(devices) || devices.some(d => typeof d?.uuid !== 'string' || !d.uuid))
      throw new Error();
  } catch (e) {
    if (e instanceof FinanceInputError) throw e;
    throw new FinanceInputError('Не удалось получить список касс Эвотора.', 502);
  }
  return devices.map(d => ({ id: d.uuid, name: typeof d.name === 'string' && d.name ? d.name : 'Эвотор' }));
}

async function writePrivateFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    await fs.writeFile(temp, value, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function readSelection(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function findTerminal(terminals, terminalId) {
  const matches = terminals.filter(terminal => terminal.id === terminalId);
  return matches.length === 1 ? matches[0] : null;
}

function connectionStatus(terminals, selection) {
  const current = selection && findTerminal(terminals, selection.id);
  return {
    devices: terminals.map(terminal => terminal.name),
    terminals,
    selectedTerminal: selection && {
      id: selection.id,
      name: current?.name ?? selection.name,
      available: !!current,
    },
  };
}

// Keep token replacement and terminal selection in order for the same branch.
async function writeInOrder(base, operation) {
  const previous = pendingWrites.get(base);
  const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
  pendingWrites.set(base, next);
  try {
    return await next;
  } finally {
    if (pendingWrites.get(base) === next) pendingWrites.delete(base);
  }
}

async function check(salonId, candidate) {
  const base = salonPath(salonId);
  const tokenFile = base + '.token';
  const selectionFile = base + '.terminal.json';
  if (candidate === undefined) {
    const terminals = await fetchTerminals(await readToken(tokenFile));
    return connectionStatus(terminals, await readSelection(selectionFile));
  }
  return writeInOrder(base, async () => {
    const terminals = await fetchTerminals(candidate);
    const selection = await readSelection(selectionFile);
    await writePrivateFile(tokenFile, candidate);
    return connectionStatus(terminals, selection);
  });
}

async function selectTerminal(salonId, terminalId) {
  const base = salonPath(salonId);
  if (typeof terminalId !== 'string' || terminalId.trim() === '')
    throw new FinanceInputError('Выберите кассу Эвотора.');
  return writeInOrder(base, async () => {
    const terminals = await fetchTerminals(await readToken(base + '.token'));
    const terminal = findTerminal(terminals, terminalId);
    if (!terminal) throw new FinanceInputError('Выбранная касса недоступна для подключения.', 422);
    await writePrivateFile(base + '.terminal.json', JSON.stringify(terminal));
    return connectionStatus(terminals, terminal);
  });
}

module.exports = { check, selectTerminal };
