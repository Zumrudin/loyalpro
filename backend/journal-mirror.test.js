'use strict';
const mirror = require('./services/journal/mirror');
test.each(['syncWindow','storeLive','markDeleted'])('disabled mirror rejects %s before any I/O', async name => {
  await expect(mirror[name]()).rejects.toMatchObject({code:'local_journal'});
});
test('calendar math remains available to local consumers', () => {
  expect(mirror.shiftDate('2028-03-01',-1)).toBe('2028-02-29');
});
