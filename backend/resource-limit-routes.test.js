'use strict';
const express = require('express');
const mockConnect = jest.fn();
const mockAsk = jest.fn();
const localFetch = global.fetch;
const mockProvider = jest.fn();
const mockCounter = jest.fn();

jest.mock('./db', () => ({
  pool: { connect: mockConnect }, db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() },
  withTransaction: fn => fn({ query: mockCounter }),
}));
jest.mock('./config', () => ({
  JWT_SECRET: 's'.repeat(40),
  KB_GEMINI_RELAY_SECRET: 'synthetic-relay-secret',
  KB_GEMINI_KEY_FREE: 'synthetic', KB_GEMINI_KEY_PAID: '', KB_LLM_MODEL: 'synthetic', KB_EMBED_MODEL: 'synthetic',
  RESOURCE_LIMITS: { relayPerMinute: 120, globalDailyCalls: 1 },
}));
jest.mock('./middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { salonId: 11, userId: 5, role: 'owner' }; next(); },
  requireRole: () => (_req, _res, next) => next(),
}));
jest.mock('./services/kb-assistant', () => ({
  ...jest.requireActual('./services/kb-assistant'), ask: mockAsk,
}));
jest.mock('./services/agent-rag', () => ({ reembedArticle: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }) }));

const { db } = require('./db');
const authRouter = require('./routes/auth');
const kbRouter = require('./routes/knowledge-base');
let server;
let baseUrl;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  app.use('/kb', kbRouter);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});
beforeEach(() => {
  jest.clearAllMocks();
  db.one.mockResolvedValue({ count: 1 });
  const usage = new Map();
  mockCounter.mockImplementation(async (sql, [salonId, period, limit]) => {
    if (!sql.includes('INSERT INTO llm_usage_counters')) throw new Error('Unexpected usage query');
    const key = salonId + ':' + period;
    const calls = usage.get(key) || 0;
    if (calls >= limit) return { rows: [] };
    usage.set(key, calls + 1);
    return { rows: [{ calls: calls + 1 }] };
  });
  mockProvider.mockResolvedValue({ ok: true, json: async () => ({
    candidates: [{ content: { parts: [{ text: 'ok' }] } }],
  }) });
  jest.spyOn(global, 'fetch').mockImplementation(mockProvider);
});
afterEach(() => jest.restoreAllMocks());

async function post(path, body, relay = false) {
  return localFetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(relay ? { 'X-Relay-Secret': 'synthetic-relay-secret' } : {}) },
    body: JSON.stringify(body),
  });
}

test('registration rate rejection happens before a DB connection or salon creation', async () => {
  db.one.mockResolvedValueOnce({ count: 1000 });
  const response = await post('/auth/register', {
    salonName: 'Synthetic', email: 'synthetic@example.invalid', password: 'synthetic-password',
  });
  expect(response.status).toBe(429);
  expect(mockConnect).not.toHaveBeenCalled();
});

test('ask rate rejection never reaches the assistant', async () => {
  db.one.mockResolvedValueOnce({ count: 1000 });
  expect((await post('/kb/ask', { question: 'Synthetic question' })).status).toBe(429);
  expect(mockAsk).not.toHaveBeenCalled();
});

test('one relay call consumes the daily budget, the next is rejected before transport', async () => {
  const body = { prompt: { system: 'Synthetic', user: 'Synthetic' } };
  const allowed = await post('/kb/relay', body, true);
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ answer: 'ok' });
  expect(mockProvider).toHaveBeenCalledTimes(1);

  mockProvider.mockClear();
  const rejected = await post('/kb/relay', body, true);
  expect(rejected.status).toBe(429);
  expect(await rejected.json()).toEqual({ error: 'rate_limited' });
  expect(mockProvider).not.toHaveBeenCalled();
  expect(mockCounter.mock.calls.map(([, params]) => params)).toEqual([
    [0, 'global_day', 1], [0, 'global_day', 1],
  ]);
});

test('oversized payloads reach neither the budget nor the provider', async () => {
  expect((await post('/kb/relay', { prompt: { system: 's'.repeat(16001), user: 'Synthetic' } }, true)).status).toBe(400);
  expect((await post('/kb/relay/embed', { text: 'x'.repeat(10001) }, true)).status).toBe(400);
  expect(mockCounter).not.toHaveBeenCalled();
  expect(mockProvider).not.toHaveBeenCalled();
});

test('relay provider failures return no provider response or secret', async () => {
  mockProvider.mockRejectedValue(new Error('synthetic-provider-marker'));
  const response = await post('/kb/relay', { prompt: { system: 'Synthetic', user: 'Synthetic' } }, true);
  expect(response.status).toBe(502);
  expect(mockProvider).toHaveBeenCalledTimes(1);
  const text = await response.text();
  expect(text).not.toContain('synthetic-provider-marker');
  expect(text).not.toContain('synthetic-relay-secret');
});
