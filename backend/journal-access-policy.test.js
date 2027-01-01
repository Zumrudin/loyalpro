'use strict';

jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), query: jest.fn() } }));
const { db } = require('./db');
const { defaults, resolve, normalize, getJournalAccess, listJournalStaff } = require('./services/journal-access');

test('only owners and administrators start with full journal rights', () => {
  const full = {
    positions: null, staffIds: null, historyDays: null, viewSchedule: true, editSchedule: true,
    showPhones: true, moveRecord: true, showStats: true, showWaitlist: true,
  };
  const denied = {
    positions: [], staffIds: [], historyDays: 0, viewSchedule: false, editSchedule: false,
    showPhones: false, moveRecord: false, showStats: false, showWaitlist: false,
  };
  for (const role of ['owner', 'admin']) expect(resolve(role, null)).toEqual(full);
  for (const role of ['specialist', 'unknown']) expect(resolve(role, null)).toEqual(denied);
  expect(resolve('admin_cashier', null)).toEqual({ ...denied, viewSchedule: true, editSchedule: true });
  expect(resolve('admin_cashier', denied)).toEqual(denied);
  expect(resolve('owner', denied)).toEqual(full);
  expect(resolve('admin', denied)).toEqual(denied);
  expect(resolve('specialist', full)).toEqual(full);
  expect(resolve('unknown', full)).toEqual(denied);
  expect(resolve('admin', { showPhones: true })).toEqual(denied);
});

test('each access check reads the current assignment for the authenticated salon and user', async () => {
  const user = { salonId: 2, userId: 7, role: 'admin_cashier' };
  const restricted = { ...defaults(), positions: ['', 'B'], staffIds: [1, 2], historyDays: 0, showStats: true };
  db.oneOrNone.mockResolvedValueOnce({ journal_policy: restricted }).mockResolvedValueOnce(null);
  expect(await getJournalAccess(user)).toEqual(restricted);
  expect(await getJournalAccess(user)).toEqual(defaults('admin_cashier'));
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringMatching(/salon_id=\$1 AND user_id=\$2/), [2, 7]);
  expect(normalize({ ...restricted, staffIds: [2, 1, 2], positions: ['B', '', 'B'] })).toEqual(restricted);
});

test('staff scope retains distinct positions even when display labels have a common prefix', async () => {
  const title = 'A'.repeat(120);
  db.query.mockResolvedValueOnce({ rows: [{ payload: [
    { id: 1, name: 'One', position: title + '1' },
    { id: 2, name: 'Two', position: { title: title + '2' } },
    { id: 3, name: 'Three', specialization: 'Third' },
    { id: 4, name: 'Four' },
  ] }] });
  const staff = await listJournalStaff(1);
  expect(staff.map(s => s.position)).toEqual([title + '1', title + '2', 'Third', '']);
});

test('legacy assignments retain their previous grid scope and intentional denials', () => {
  const { viewSchedule, ...legacy } = defaults('admin');
  expect(resolve('admin_cashier', { ...legacy, editSchedule: false })).toMatchObject({viewSchedule:true,editSchedule:false});
  expect(resolve('admin', { ...legacy, staffIds: [], positions: [] })).toMatchObject({viewSchedule:false,editSchedule:false});
  expect(normalize({ ...legacy, viewSchedule:false })).toBeNull();
});
