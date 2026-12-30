'use strict';

jest.mock('./db', () => ({ db: { query: jest.fn() } }));
const { db } = require('./db');
const { isBlocked, getVisitOptOut, cancelPendingForLocalOptOut, LABEL_OPT_OUT_REASON } = require('./services/notifications/label-opt-out');

const title = 'Не отправлять уведомления';
const directory = [{ id: 8, title }];
const patch = (labels, fields = {}) => ({
  id: 64, yclients_record_id: 23, status: 'queued',
  overlay: { kind: 'patch', patch: { record_labels: labels } }, ...fields,
});

function visit(fields = {}) {
  db.query.mockResolvedValue({ rows: [{ record_id: 23, labels: directory, ...fields }] });
}

beforeEach(() => {
  db.query.mockReset();
  visit();
});

test.each([
  [{ title: '  НЕ отправлять\u00a0уведомления ' }], [{ name: title }], [{ id: 8 }], ['8'], [8],
].map(labels => [labels]))('matches visit labels in supported form %j', async labels => {
  expect(await isBlocked(7, 23, { record_labels: labels })).toBe(true);
});

test.each([
  [null], ['Не отправлять уведомления о переносе'], [{ id: 9, title: 'Отправлять уведомления' }],
].map(labels => [labels]))('ignores unrelated entries %j', async labels => {
  expect(await isBlocked(7, 23, { record_labels: labels })).toBe(false);
});

test('uses the tenant-scoped mirror when the event omits labels', async () => {
  visit({ record_labels: [{ title }] });
  expect(await isBlocked(7, 23, {})).toBe(true);
  expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/r\.salon_id=\$1/), [7, 23]);
});

test('explicit incoming empty labels replace the mirror', async () => {
  visit({ record_labels: [8] });
  expect(await isBlocked(7, 23, { record_labels: [] })).toBe(false);
});

test('the latest local patch overrides mirrored labels if the event omits them', async () => {
  visit({ record_labels: [8], outbox: [patch([], { id: 65 }), patch([8])] });
  expect(await isBlocked(7, 23, {})).toBe(false);
  visit({ outbox: [patch([8], { id: 65 }), patch([])] });
  expect(await isBlocked(7, 23, { record_labels: [] })).toBe(true);
});

test('a local creation and its patches can be checked by the negative id', async () => {
  visit({ record_id: -23, outbox: [
    { id: 23, status: 'queued', overlay: { kind: 'create', record_labels: [8] } },
    patch([8], { yclients_record_id: null, create_outbox_id: 23 }),
  ] });
  expect(await isBlocked(7, -23)).toBe(true);
  expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/o\.salon_id=\$1/), [7, -23]);
});

test('a now-linked local job observes the current external record and local patch', async () => {
  visit({ record_id: 23, record_labels: [], outbox: [patch([8])] });
  expect(await isBlocked(7, -55)).toBe(true);
});

test('an unresolved id from another tenant cannot match', async () => {
  visit({ labels: null, record_labels: [8] });
  expect(await isBlocked(9, 23)).toBe(false);
  expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/ref\.salon_id=\$1/), [9, 23]);
});

test('read errors propagate so the caller can defer sending', async () => {
  db.query.mockRejectedValue(new Error('database unavailable'));
  await expect(isBlocked(7, 23)).rejects.toThrow('database unavailable');
});

test('the reserved local category requires no external directory entry', async () => {
  visit({ labels: null, outbox: [patch([-1])] });
  expect(await getVisitOptOut(7, 23)).toBe(LABEL_OPT_OUT_REASON);
});

test('the local notify flag uses its own reason and a later true clears a saved false', async () => {
  visit({ outbox: [patch([], { overlay: { kind: 'patch', patch: { notify_client: false } } })] });
  expect(await getVisitOptOut(7, 23)).toBe('journal_opt_out');
  visit({ notify_client: false, outbox: [patch([], { overlay: { kind: 'patch', patch: { notify_client: true } } })] });
  expect(await getVisitOptOut(7, 23)).toBeNull();
});

test('the journal preserves the reserved id locally and filters it from YClients record extras', async () => {
  const model = require('./services/journal/model');
  const { appearance, parse } = require('./services/journal/record-edit');
  const { withNotificationLabel } = require('./services/journal/notification-label');
  const edit = parse({ labelIds: [-1, 41] });
  const unrelated = [{ id: 41, title: 'Важный визит' }];
  const raw = await appearance(edit, { labels: () => withNotificationLabel(unrelated) });
  expect(raw.record_labels).toEqual([-1, 41]);
  expect(model.normalizeLabels(raw.record_labels)[0]).toMatchObject({ id: -1, title });
  expect(model.recordExtras(raw).record_labels).toEqual([41]);
  expect(withNotificationLabel(directory)).toEqual(directory);
});

test('a delayed event remains suppressed after a later edit removes its opt-out label', async () => {
  visit({ record_labels: [], outbox: [patch([])] });
  expect(await getVisitOptOut(7, 23, { record_labels: [8] })).toBe(LABEL_OPT_OUT_REASON);
});

test('a negative id can fall back to the event labels without an outbox mapping', async () => {
  visit({ record_id: -23 });
  expect(await getVisitOptOut(7, -23, { record_labels: [8] })).toBe(LABEL_OPT_OUT_REASON);
});

test('a saved opt-out cancels existing pending jobs under both visit ids and preserves test sends', async () => {
  const query = jest.fn()
    .mockResolvedValueOnce({ rows: [{}] })
    .mockResolvedValueOnce({ rows: [{ record_id: 23, labels: directory }] })
    .mockResolvedValueOnce({ rowCount: 2 });
  await expect(cancelPendingForLocalOptOut(7, 23, { record_labels: [8] }, query)).resolves.toBe(2);
  expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('salon_id=$1 FOR UPDATE'), [7]);
  expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining("status='pending' AND (meta->'test')"),
    [7, 23, LABEL_OPT_OUT_REASON]);
  expect(query.mock.calls[2][0]).toContain('SELECT local_id FROM aliases');
});

test('a matching id from another tenant cannot cancel any jobs', async () => {
  const query = jest.fn().mockResolvedValueOnce({ rows: [{}] })
    .mockResolvedValueOnce({ rows: [{ record_id: 23, labels: [] }] });
  await expect(cancelPendingForLocalOptOut(7, 23, { record_labels: [8] }, query)).resolves.toBe(0);
  expect(query).toHaveBeenCalledTimes(2);
});
