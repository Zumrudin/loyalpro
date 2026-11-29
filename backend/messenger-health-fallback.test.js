'use strict';
const { createFallback } = require('./services/messenger-health-fallback');
const settings = { salonId: 71, groupId: '-9001', token: 'synthetic-test-token' };
function setup(patch = {}, handler) {
  const post = jest.fn(handler || (async (url) => {
    if (url.endsWith('/getMe')) return { data: { ok: true, result: { id: 18, is_bot: true } } };
    if (url.endsWith('/getChat')) return { data: { ok: true, result: { id: -9001, type: 'supergroup', is_forum: true } } };
    if (url.endsWith('/getChatMember')) return { data: { ok: true, result: { status: 'administrator' } } };
    return { data: { ok: true, result: { message_id: 25, chat: { id: -9001 } } } };
  }));
  return { post, api: createFallback({ settings: { ...settings, ...patch }, apiBase: 'http://synthetic.invalid', post }) };
}
test('binds exactly salon, group and topic before any network access', async () => {
  const { api, post } = setup();
  expect(api.isConfigured(71, '-9001')).toBe(true);
  for (const args of [[72, '-9001'], [71, '-9002'], [71, '-9001', 5]]) {
    await expect(api.verifyDestination(...args)).rejects.toMatchObject({ code: 'fallback_unavailable', definite: true });
  }
  expect(post).not.toHaveBeenCalled();
});
test('validates own membership and sends to explicitly bound topic', async () => {
  const { api, post } = setup({ topicId: '5' });
  expect(await api.send(71, '-9001', 'Synthetic monitoring event', 5)).toEqual({ status: 'confirmed', id: '25' });
  expect(post.mock.calls[2][1]).toEqual({ chat_id: '-9001', user_id: 18 });
  expect(post.mock.calls[3][1]).toMatchObject({ chat_id: '-9001', message_thread_id: 5 });
  expect(post.mock.calls[3][2]).toMatchObject({ maxRedirects: 0, timeout: 8000 });
});
test('membership denial never sends, safe error strips provider data', async () => {
  const { api, post } = setup({}, async url => {
    if (url.endsWith('/getMe')) return { data: { ok: true, result: { id: 18, is_bot: true } } };
    if (url.endsWith('/getChat')) return { data: { ok: true, result: { id: -9001, type: 'supergroup' } } };
    return { data: { ok: true, result: { status: 'left' } } };
  });
  await expect(api.send(71, '-9001', 'Synthetic event')).rejects.toMatchObject({ code: 'fallback_forbidden' });
  expect(post.mock.calls).toHaveLength(3);
});
test('ambiguous send cannot be safely replayed', async () => {
  const { api, post } = setup();
  const handler = post.getMockImplementation();
  post.mockImplementation(async (...args) => {
    if (args[0].endsWith('/sendMessage')) throw new Error('sensitive provider detail');
    return handler(...args);
  });
  await expect(api.send(71, '-9001', 'Synthetic event')).rejects.toMatchObject({ message: 'fallback_unknown', definite: false });
  expect(post.mock.calls.filter(x => x[0].endsWith('/sendMessage'))).toHaveLength(1);
});
test('429 is definite rejection with bounded retry delay', async () => {
  const { api, post } = setup();
  const handler = post.getMockImplementation();
  post.mockImplementation(async (...args) => {
    if (args[0].endsWith('/sendMessage')) throw { response: { status: 429, data: { ok: false, error_code: 429, parameters: { retry_after: 300 } } } };
    return handler(...args);
  });
  await expect(api.send(71, '-9001', 'Synthetic event')).rejects.toMatchObject({ code: 'fallback_rate_limited', definite: true, retryAfterSeconds: 300 });
});
test.each([408, 429, 502])('intermediary HTTP %i is not proof of non-delivery', async status => {
  const { api, post } = setup();
  const handler = post.getMockImplementation();
  post.mockImplementation(async (...args) => {
    if (args[0].endsWith('/sendMessage')) throw { response: { status, data: 'proxy response' } };
    return handler(...args);
  });
  await expect(api.send(71, '-9001', 'Synthetic event')).rejects.toMatchObject({ code: 'fallback_unknown', definite: false });
});
test('read-only verification failure remains safe to retry', async () => {
  const { api } = setup({}, async () => { throw new Error('network detail'); });
  await expect(api.verifyDestination(71, '-9001')).rejects.toMatchObject({ code: 'fallback_unavailable', definite: true });
});
