'use strict';
jest.mock('./db', () => ({ db: { any: jest.fn(), query: jest.fn() } }));
jest.mock('./services/journal/overlay', () => ({ applyOverlay: records => records }));
const { db } = require('./db');
const { day } = require('./services/paper-folders');

test.each([
  [0, null, false, undefined, true],
  [2, '2029-01-01', false, true, false],
  [1, null, false, true, true],
  [0, null, true, true, false],
  [2, null, false, undefined, false],
])('day classifies history safely: count=%s last=%s attendance=%s flag=%s', async (visits, last, attended, flag, expected) => {
  jest.resetAllMocks();
  db.any.mockResolvedValueOnce([{ yclients_record_id: 42, client_id: 7, visit_datetime: '2030-01-02T09:00:00Z', status: 'confirmed', raw_payload: { client: { id: 70, is_new: flag } } }])
    .mockResolvedValueOnce([{ client_id: 7, number: 24 }])
    .mockResolvedValueOnce([{ id: 7, salon_id: 9, yclients_client_id: 70, visits_count: visits, last_visit_at: last }]);
  db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValue({ rows: attended ? [{ exists: 1 }] : [] });
  const result = await day(9, '2030-01-02');
  expect(result.items).toHaveLength(1);
  expect(result.items[0].isPrimary).toBe(expected);
  for (const [sql, params] of [...db.any.mock.calls, ...db.query.mock.calls]) {
    expect(sql).toMatch(/salon_id\s*=\s*\$1/);
    expect(params[0]).toBe(9);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
  }
  expect(db.any.mock.calls[2][0]).toContain('salon_id,visits_count,last_visit_at');
});
