'use strict';

const local = require('./services/notifications/local-events');

const visit = { id: 501, datetime: '2099-12-30T12:00:00+03:00', staff_id: 7,
  client: {id: 20}, services: [{id: 3}], attendance: 0 };
const moved = '2099-12-30T13:00:00+03:00';

function queryFor(overrides = {}) {
  const handlers = {
    notification_settings: [{source_version: 4}],
    journal_outbox: [],
    journal_record_prefs: [{notify_client: false}],
    clients: [{id: 11, yclients_client_id: 20, name: 'Test client'}],
    staff_members: [{yclients_staff_id: 7, name: 'Test staff'}],
    notification_local_events: [],
    ...overrides,
  };
  return jest.fn(async sql => {
    if (sql.includes('UPDATE notification_jobs')) return { rows: [], rowCount: 1 };
    const table = /(?:FROM|INTO) ([a-z_]+)/.exec(sql)?.[1];
    if (!handlers[table]) throw new Error('Unexpected query');
    return { rows: handlers[table] };
  });
}
const patch = (data) => ({ kind: 'patch', patch: data });

test('an accepted move stores the previous and current visit at the local source version', async () => {
  const query = queryFor();
  await local.enqueue(2, {id: 90}, {recordId: 501, overlay: patch({datetime: moved}), beforeRecord: visit}, query);
  const [sql, [salonId, outboxId, version, snapshot]] = query.mock.calls.at(-1);
  expect(sql).toMatch(/INSERT INTO notification_local_events/);
  expect([salonId, outboxId, version]).toEqual([2, 90, 4]);
  expect(JSON.parse(snapshot)).toMatchObject({
    status: 'update',
    data: { id: 501, datetime: moved, staff: {name: 'Test staff'}, local_client_id: 11, notify_client: false },
    previous: {id: 501, datetime: visit.datetime},
  });
});

test('same time in a different format, price-only edits and comments do not generate events', async () => {
  const query = queryFor();
  await local.enqueue(2, {id: 90}, {recordId: 501, beforeRecord: visit,
    overlay: patch({datetime: '2099-12-30T09:00:00Z', services: [{id: 3, cost: 100}], comment: 'Synthetic'})}, query);
  expect(query).not.toHaveBeenCalled();
});

test('YC source and off mode leave no local event', async () => {
  const query = queryFor({notification_settings: []});
  await local.enqueue(2, {id: 90}, {recordId: 501, overlay: patch({datetime: moved}), beforeRecord: visit}, query);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).toMatch(/event_source='loyalpro' AND mode IN \('live','shadow'\)/);
});

test('a saved unsent create and delete refer to the same negative ID', async () => {
  const query = queryFor({journal_outbox: [{steps: [{kind: 'create', params: {notifyClient: false}}]}]});
  await local.enqueue(2, {id: 89}, {overlay: {kind: 'create', date: '2099-12-30', time: '12:00',
    duration: 30, staffId: 7, client: {localId: 11}, notify_client: false, record_labels: [{id: 17}]}}, query);
  expect(JSON.parse(query.mock.calls.at(-1)[1][3])).toMatchObject({status: 'create', data: {
    id: -89, notify_client: false, local_client_id: 11, record_labels: [{id: 17}],
  }});
  await local.enqueue(2, {id: 90}, {createOutboxId: 89, beforeRecord: {...visit, id: -89},
    overlay: patch({deleted: true})}, query);
  expect(JSON.parse(query.mock.calls.at(-1)[1][3])).toMatchObject({status: 'delete', data: {
    id: -89, notify_client: false, deleted: true,
  }});
});

test('reconciliation sees an imported past record moved forward and an unsent local booking', async () => {
  const query = queryFor({
    records: [{yclients_record_id: 501, raw_payload: {...visit, datetime: '2020-12-30T12:00:00+03:00'}}],
    journal_outbox: [
      {id: 88, status: 'queued', yclients_record_id: 501, overlay: patch({datetime: moved})},
      {id: 89, status: 'queued', steps: [{kind: 'create', params: {notifyClient: false}}], overlay: {
        kind: 'create', date: '2099-12-30', time: '12:00', duration: 30, staffId: 7,
      }},
    ],
  });
  const result = await local.future(2, query);
  expect(result).toMatchObject([{id: 501, datetime: moved}, {id: -89, notify_client: false}]);
  expect(query.mock.calls[1][1]).toEqual([2, [501]]);
});

test('past visit count includes local arrivals and excludes reassigned visits and the current alias', async () => {
  const localRecord = { ...visit, id: -89, local_client_id: 11 };
  const query = queryFor({
    records: [
      {yclients_record_id: 501, client_id: 11, raw_payload: {attendance: 1}},
      {yclients_record_id: 502, client_id: 11, raw_payload: {attendance: 1}},
      {yclients_record_id: 503, client_id: 11, status: 'completed', raw_payload: {}},
    ],
    journal_outbox: [
      {id: 88, status: 'queued', yclients_record_id: 502, overlay: patch({client: {localId: 12}})},
      {id: 89, status: 'done', yclients_record_id: 501, overlay: {kind: 'create'}},
      {id: 90, status: 'queued', overlay: {kind: 'create', client: {localId: 11}, attendance: 1}},
      {id: 91, status: 'queued', overlay: {kind: 'create', client: {localId: 12}, attendance: 1}},
    ],
  });
  expect(await local.pastVisitsCount(2, localRecord, query)).toBe(2);
  expect(query.mock.calls[1][1]).toEqual([2, 11, 20, []]);
});

test('a local opt-out cancels existing pending jobs even with local enrollment disabled', async () => {
  const query = queryFor({notification_settings: [], journal_outbox: [{
    record_id: 501, outbox: [{id: 90, status: 'queued', yclients_record_id: 501, overlay: patch({notify_client: false})}],
  }]});
  await local.enqueue(2, {id: 90}, {recordId: 501, beforeRecord: visit, overlay: patch({notify_client: false})}, query);
  expect(query.mock.calls.some(([sql, params]) => sql.includes('UPDATE notification_jobs') &&
    params[0] === 2 && params[1] === 501)).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO notification_local_events'))).toBe(false);
});
