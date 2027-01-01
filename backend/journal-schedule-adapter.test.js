'use strict';
jest.mock('./services/yclients', () => ({ ycGet: jest.fn() }));
const { ycGet } = require('./services/yclients');
const yc = require('./services/journal/yclients');

test.each(['getStaffSchedule', 'setStaffSchedule'])('old adapter method %s fails before external access', async method => {
  await expect(yc[method]({ id: 3, yclients_company_id: 77 }, { staffId: 5, date: '2030-04-01', slots: [] }))
    .rejects.toMatchObject({ status: 410, code: 'journal_sync_disabled' });
  expect(ycGet).not.toHaveBeenCalled();
});
