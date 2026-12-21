'use strict';
jest.mock('./db', () => ({ db: {} }));
jest.mock('./services/journal/reference-cache', () => ({}));
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const service = require('./services/evotor-connection');
const originalFetch = global.fetch;
const originalDir = process.env.FINANCE_EVOTOR_SECRET_DIR;
let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evotor-test-'));
  process.env.FINANCE_EVOTOR_SECRET_DIR = dir;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true, json: async () => [{ uuid: 'fixture-device', name: 'Тестовая касса' }],
  });
});
afterEach(async () => {
  global.fetch = originalFetch;
  if (originalDir === undefined) delete process.env.FINANCE_EVOTOR_SECRET_DIR;
  else process.env.FINANCE_EVOTOR_SECRET_DIR = originalDir;
  await fs.rm(dir, { recursive: true, force: true });
});

test('verified credential is private and scoped to the salon', async () => {
  expect(await service.check(12, 'fixture')).toEqual({
    devices: ['Тестовая касса'],
    terminals: [{ id: 'fixture-device', name: 'Тестовая касса' }],
    selectedTerminal: null,
  });
  expect((await fs.stat(path.join(dir, '12.token'))).mode & 0o777).toBe(0o600);
  await expect(service.check(13)).rejects.toMatchObject({ status: 409 });
  global.fetch.mockResolvedValueOnce({ status: 403 });
  await expect(service.check(12, 'invalid')).rejects.toMatchObject({ status: 422 });
  await service.check(12);
  expect(global.fetch).toHaveBeenLastCalledWith('https://api.evotor.ru/api/v1/inventories/devices/search',
    expect.objectContaining({ headers: { 'X-Authorization': 'fixture' }, redirect: 'error' }));
});
test('disabled integration, invalid tenant or malformed response never save a token', async () => {
  await expect(service.check('../12', 'fixture')).rejects.toMatchObject({ status: 400 });
  global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
  await expect(service.check(12, 'fixture')).rejects.toMatchObject({ status: 502 });
  expect(await fs.readdir(dir)).toEqual([]);
  delete process.env.FINANCE_EVOTOR_SECRET_DIR;
  await expect(service.check(12, 'fixture')).rejects.toMatchObject({ status: 503 });
});

test('selection uses the latest list, stores a private branch setting and leaves other branches unset', async () => {
  await service.check(12, 'fixture');
  await service.check(13, 'fixture');
  global.fetch.mockResolvedValueOnce({
    ok: true, json: async () => [{ uuid: 'first' }, { uuid: 'second', name: 'Вторая касса' }],
  });
  expect(await service.selectTerminal(12, 'second')).toEqual({
    devices: ['Эвотор', 'Вторая касса'],
    terminals: [{ id: 'first', name: 'Эвотор' }, { id: 'second', name: 'Вторая касса' }],
    selectedTerminal: { id: 'second', name: 'Вторая касса', available: true },
  });
  const file = path.join(dir, '12.terminal.json');
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ id: 'second', name: 'Вторая касса' });
  expect((await service.check(13)).selectedTerminal).toBeNull();
  const unavailable = { id: 'second', name: 'Вторая касса', available: false };
  expect((await service.check(12)).selectedTerminal).toEqual(unavailable);
  expect((await service.check(12, 'replacement')).selectedTerminal).toEqual(unavailable);
  global.fetch.mockResolvedValueOnce({
    ok: true, json: async () => [{ uuid: 'second', name: 'Обновлённое имя' }],
  });
  expect((await service.check(12)).selectedTerminal).toEqual({
    id: 'second', name: 'Обновлённое имя', available: true,
  });
});

test('missing, ambiguous and unverifiable selections leave the old choice intact', async () => {
  await service.check(12, 'fixture');
  await service.selectTerminal(12, 'fixture-device');
  await expect(service.selectTerminal(12, {})).rejects.toMatchObject({ status: 400 });
  await expect(service.selectTerminal(13, 'fixture-device')).rejects.toMatchObject({ status: 409 });
  await expect(service.selectTerminal(12, 'unknown')).rejects.toMatchObject({ status: 422 });
  global.fetch.mockResolvedValueOnce({
    ok: true, json: async () => [{ uuid: 'duplicate' }, { uuid: 'duplicate' }],
  });
  await expect(service.selectTerminal(12, 'duplicate')).rejects.toMatchObject({ status: 422 });
  global.fetch.mockRejectedValueOnce(new Error('network failure'));
  await expect(service.selectTerminal(12, 'unknown')).rejects.toMatchObject({ status: 502 });
  expect((await service.check(12)).selectedTerminal).toEqual({
    id: 'fixture-device', name: 'Тестовая касса', available: true,
  });
});

test('selection waits for a concurrent token replacement and validates against the replacement', async () => {
  await service.check(12, 'fixture');
  let finishReplacement;
  global.fetch.mockImplementationOnce(() => new Promise(resolve => { finishReplacement = resolve; }));
  const replacement = service.check(12, 'replacement');
  const selection = service.selectTerminal(12, 'fixture-device');
  await Promise.resolve();
  expect(global.fetch).toHaveBeenCalledTimes(2);
  finishReplacement({ ok: true, json: async () => [] });
  await replacement;
  const selected = await selection;
  expect(global.fetch).toHaveBeenLastCalledWith(expect.any(String),
    expect.objectContaining({ headers: { 'X-Authorization': 'replacement' } }));
  expect(selected.selectedTerminal).toMatchObject({ id: 'fixture-device', available: true });
});
