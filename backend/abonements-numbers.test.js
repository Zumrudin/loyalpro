'use strict';

jest.mock('node:crypto', () => ({randomInt:jest.fn()}));
const {randomInt} = require('node:crypto');
const {suggest} = require('./services/abonements/numbers');

test('suggestions skip the draft, pending sales, visit codes, imported passes and repeated draws', async () => {
  const values = [111111,222222,333333,444444,555555,555555,666666,777777];
  randomInt.mockImplementation(()=>values.shift());
  const c = {query:jest.fn()
    .mockResolvedValueOnce({rows:[{number:'222222'},{number:'333333'}]})
    .mockResolvedValueOnce({rows:[{number:'444444'}]})};
  expect(await suggest(c, 9, {count:2,exclude:['111111']})).toEqual({codes:['555555','666666']});
  for (const [sql,params] of c.query.mock.calls) {
    expect(sql).toContain('salon_id=$1');
    expect(params[0]).toBe(9);
    expect(params[1]).not.toContain('111111');
  }
  expect(randomInt).toHaveBeenCalledWith(100000,1000000);
});

test('exhaustion returns a conflict rather than a duplicate',async()=>{
  randomInt.mockReturnValue(123456);
  const c={query:jest.fn().mockResolvedValue({rows:[{number:'123456'}]})};
  await expect(suggest(c,1,{count:1})).rejects.toMatchObject({status:409});
});
