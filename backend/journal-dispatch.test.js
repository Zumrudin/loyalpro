'use strict';
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), query: jest.fn(), any: jest.fn() } }));
const { db } = require('./db');
const dispatch = require('./services/journal/dispatch');

test.each(['summary', 'preview', 'release', 'progress'])('disabled dispatch %s never inspects or releases stored days', async method => {
  await expect(dispatch[method](3, { from: '2030-04-01', to: '2030-04-01' }))
    .rejects.toMatchObject({ status: 410, code: 'journal_sync_disabled' });
  expect(db.any).not.toHaveBeenCalled();
  expect(db.oneOrNone).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});
