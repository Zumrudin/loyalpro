'use strict';
jest.mock('./db', () => ({ pool: {} }));
const { restore, confirmationPhone } = require('./services/messaging/restore-max-contact');
const target = { salonId: 1, accountId: 15, peerId: '123', confirmationMessageId: 20 };
function fixture(overrides = {}) {
  const data = { accounts: [{ id: 15 }], messages: [{ text: 'Synthetic +7 (000) 000-00-00' }],
    history: [{ phone: '70000000000', client_id: 7 }], clients: [{ id: 7 }], peers: [{ chat_id: '123' }],
    mappings: [], state: [], followups: [], ...overrides };
  const c = { release: jest.fn(), query: jest.fn(async (sql) => {
    const routes = [['FROM messenger_accounts', 'accounts'], ['SELECT text FROM chatpush_messages', 'messages'],
      ['SELECT DISTINCT phone, client_id', 'history'], ['SELECT id FROM clients', 'clients'],
      ['SELECT DISTINCT chat_id', 'peers'], ['SELECT phone,user_id', 'mappings'],
      ['SELECT status,dirty,collected', 'state'], ['SELECT id FROM agent_followups', 'followups']];
    for (const [pattern, key] of routes) if (sql.includes(pattern)) return { rows: data[key] };
    if (sql.startsWith('INSERT')) return { rows: [{ account_id: 15 }], rowCount: 1 };
    return { rows: [] };
  }) };
  return { c, deps: { pool: { connect: async () => c } } };
}
test('dry-run validates evidence without writing', async () => {
  const { c, deps } = fixture();
  expect(await restore(target, deps)).toEqual({ eligible: true, mode: 'dry_run', alreadyPresent: false, inserted: false });
  expect(c.query.mock.calls[0][0]).toBe('BEGIN READ ONLY');
  expect(c.query.mock.calls.some(([sql]) => /^INSERT|^UPDATE|^DELETE|^LOCK/.test(sql))).toBe(false);
  expect(c.release).toHaveBeenCalled();
});
test('apply is additive, locked, tenant scoped and idempotent', async () => {
  const { c, deps } = fixture();
  expect((await restore({ ...target, apply: true }, deps)).inserted).toBe(true);
  expect(c.query.mock.calls.find(([sql]) => sql.includes('FROM messenger_accounts'))[1]).toEqual([1, 15]);
  expect(c.query.mock.calls.find(([sql]) => sql.startsWith('INSERT'))[0]).toContain('ON CONFLICT DO NOTHING');
  expect(c.query.mock.calls.some(([sql]) => sql.includes('SHARE ROW EXCLUSIVE'))).toBe(true);
  const again = fixture({ mappings: [{ phone: '70000000000', user_id: 123 }] });
  expect((await restore({ ...target, apply: true }, again.deps)).alreadyPresent).toBe(true);
  expect(again.c.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});
test.each([
  ['account_not_active', { accounts: [] }],
  ['confirmation_missing_or_ambiguous', { messages: [] }],
  ['confirmation_missing_or_ambiguous', { messages: [{ text: 'no phone' }] }],
  ['history_conflict', { history: [] }],
  ['history_conflict', { history: [{ phone: '70000000001', client_id: 7 }] }],
  ['client_conflict', { clients: [{ id: 7 }, { id: 8 }] }],
  ['client_conflict', { history: [{ phone: '70000000000', client_id: 8 }] }],
  ['peer_conflict', { peers: [{ chat_id: '456' }] }],
  ['mapping_conflict', { mappings: [{ phone: '70000000000', user_id: 456 }] }],
  ['mapping_conflict', { mappings: [{ phone: '70000000001', user_id: 123 }] }],
  ['dialog_requires_review', { state: [{ status: 'escalated', dirty: false }] }],
  ['dialog_requires_review', { state: [{ status: 'bot', dirty: true }] }],
  ['dialog_requires_review', { state: [{ status: 'bot', collected: { booking: 'synthetic' } }] }],
  ['followup_requires_review', { followups: [{ id: 1 }] }],
])('%s refuses without writes and rolls back', async (code, data) => {
  const { c, deps } = fixture(data);
  await expect(restore({ ...target, apply: true }, deps)).rejects.toMatchObject({ code });
  expect(c.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  expect(c.query.mock.calls.at(-1)[0]).toBe('ROLLBACK');
  expect(c.release).toHaveBeenCalled();
});
test('invalid tenant/group/confirmation target is rejected before connecting', async () => {
  for (const delta of [{ salonId: 0 }, { peerId: '-123' }, { peerId: 'x' }, { confirmationMessageId: NaN }]) {
    await expect(restore({ ...target, ...delta })).rejects.toMatchObject({ code: 'invalid_target' });
  }
});
test('confirmation parser does not choose between multiple numbers', () => {
  expect(confirmationPhone('70000000000, 70000000001')).toBeNull();
  expect(confirmationPhone('Synthetic 8 (000) 000-00-00')).toBe('70000000000');
});

test('delivery recovery requires provider identity plus historical confirmation and updates one row', async () => {
  const { c, deps } = fixture();
  const original = c.query.getMockImplementation();
  c.query.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM chatpush_messages m JOIN gateway_deliveries')) return { rows: [{ phone: '70000000000', message_phone: null, client_id: null }] };
    if (sql.startsWith('UPDATE chatpush_messages')) return { rowCount: 1 };
    return original(sql, params);
  });
  const t = { salonId: 1, accountId: 15, peerId: '123', deliveryMessageId: 25 };
  expect(await restore(t, deps)).toMatchObject({ messagesToRepair: 1, updated: 0 });
  expect(c.query.mock.calls.some(([sql]) => /^INSERT|^UPDATE|^LOCK/.test(sql))).toBe(false);
  expect(await restore({ ...t, apply: true }, deps)).toMatchObject({ messagesToRepair: 1, updated: 1 });
  const update = c.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE chatpush_messages'));
  expect(update[1]).toEqual([1, 25, 15, '123', '70000000000', 7]);
});

test('delivery recovery rejects missing evidence and mixed confirmation modes', async () => {
  const { c, deps } = fixture();
  await expect(restore({ salonId: 1, accountId: 15, peerId: '123', deliveryMessageId: 25 }, deps))
    .rejects.toMatchObject({ code: 'confirmation_missing_or_ambiguous' });
  await expect(restore({ ...target, deliveryMessageId: 25 }, deps)).rejects.toMatchObject({ code: 'invalid_target' });
  expect(c.query.mock.calls.some(([sql]) => /^INSERT|^UPDATE/.test(sql))).toBe(false);
});
