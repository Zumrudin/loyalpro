'use strict';
jest.mock('./db', () => ({ db: { one: jest.fn(), oneOrNone: jest.fn(), query: jest.fn() }, pool: {} }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
jest.mock('./logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn(async () => {}) }));
const { db } = require('./db');
const { ycGet } = require('./services/yclients');
const { currentClient, refreshNameFromRecord } = require('./services/yclients-client-identity');
const { processRecordEvent } = require('./services/loyalty');
const salon = { id: 7, yclients_company_id: 70 };
const stored = { id: 12, name: 'Old Synthetic' };
const embedded = { id: 18, name: 'Given', surname: 'Family', patronymic: 'Middle' };
beforeEach(() => {
  jest.resetAllMocks();
  ycGet.mockResolvedValue(embedded);
  db.one.mockResolvedValue({ ...stored, name: 'Family Given Middle' });
  db.query.mockResolvedValue({ rows: [] });
});
test.each([
  [embedded, 'Family Given Middle'],
  [{ id: 18, name: 'Renamed Given Middle', surname: '', patronymic: '' }, 'Renamed Given Middle'],
])('record mismatch refreshes authoritative identity only: %j', async (live, expected) => {
  ycGet.mockResolvedValue(live);
  await refreshNameFromRecord(salon, stored, embedded);
  const [sql, params] = db.one.mock.calls[0];
  expect(sql).toContain('WHERE salon_id=$1 AND yclients_client_id=$2');
  expect(sql).not.toMatch(/bonus_balance|total_spent|visits_count|phone=|birthday=/);
  expect(params.slice(0, 3)).toEqual([7, 18, expected]);
  expect(JSON.parse(params[3])).toEqual({ name: live.name, surname: live.surname, patronymic: live.patronymic, display_name: '' });
});
test('matching or missing identity needs no external request or write', async () => {
  await refreshNameFromRecord(salon, { ...stored, name: 'Family Given Middle' }, embedded);
  await refreshNameFromRecord(salon, stored, { id: 18 });
  expect(ycGet).not.toHaveBeenCalled();
  expect(db.one).not.toHaveBeenCalled();
});
test.each([null, { id: 19, name: 'Other Synthetic' }, { id: 18 }])('invalid upstream identity never writes: %j', async live => {
  ycGet.mockResolvedValue(live);
  await expect(refreshNameFromRecord(salon, stored, embedded)).rejects.toThrow('invalid_client_response');
  expect(db.one).not.toHaveBeenCalled();
});
test('invalid ID does not reach the provider', async () => {
  await expect(currentClient(salon, '../other')).rejects.toThrow('invalid_client_id');
  expect(ycGet).not.toHaveBeenCalled();
});
test.each([false, true])('unpaid record event refreshes name; provider failure=%s does not block record persistence', async failed => {
  db.oneOrNone.mockImplementation(async sql => sql.includes('FROM clients') ? stored : null);
  if (failed) ycGet.mockRejectedValue(new Error('synthetic unavailable'));
  await processRecordEvent({ status: 'update', data: { id: 30, date: '2030-01-01 10:00:00', attendance: 0, client: embedded } }, salon, {});
  expect(ycGet).toHaveBeenCalledWith(salon, '/client/70/18');
  expect(db.one.mock.calls.some(([sql]) => sql.includes('INSERT INTO records'))).toBe(true);
  expect(db.one.mock.calls.some(([sql]) => sql.includes('UPDATE clients SET name'))).toBe(!failed);
});
