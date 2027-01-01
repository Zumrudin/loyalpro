'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() } }));
jest.mock('./services/journal/yclients', () => ({ getStaffSchedule: jest.fn(), setStaffSchedule: jest.fn() }));
const { db } = require('./db');
const yc = require('./services/journal/yclients');
const worker = require('./services/journal/outbox-worker');

test.each(['queued', 'running', 'failed'])('worker leaves legacy %s schedules untouched', async status => {
  const row = { id: 21, salon_id: 3, schedule_key: '5:2030-04-01', released_at: new Date(), status,
    steps: [{ kind: 'schedule', state: 'pending' }], overlay: { kind: 'schedule' } };
  expect(await worker.processPackage(row)).toBe(false);
  expect(await worker.tick()).toBe(false);
  expect(await worker.recoverRunning()).toBe(false);
  expect(await worker.start()).toBe(false);
  expect(await worker.kick()).toBe(false);
  expect(db.oneOrNone).not.toHaveBeenCalled();
  expect(db.any).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
  expect(yc.getStaffSchedule).not.toHaveBeenCalled();
  expect(yc.setStaffSchedule).not.toHaveBeenCalled();
});
