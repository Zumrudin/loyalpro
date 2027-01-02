'use strict';
jest.mock('axios');
const axios = require('axios');
const records = require('./services/yclients-records');

test.each(Object.keys(records))('%s refuses stale callers before HTTP', async method => {
  await expect(records[method]({id:1}, 2, {})).rejects.toMatchObject({status:410});
  for (const fn of [axios.get,axios.post,axios.put,axios.delete]) expect(fn).not.toHaveBeenCalled();
});
