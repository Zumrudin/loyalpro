jest.mock('./db', () => ({ db: { any: jest.fn() } }));
const {db} = require('./db');
const archive = require('./services/journal/calendar-archive');
test('archive is historical and limited to client history roles', () => {
  expect(archive.eligible({role:'admin'},'2021-01-01')).toBe(true);
  expect(archive.eligible({role:'specialist'},'2021-01-01')).toBe(false);
  expect(archive.eligible({role:'owner'},'2999-01-01')).toBe(false);
});
test('scoped grid excludes mirrored records, payments and unauthorized staff', async () => {
  const scope = {ids:[7],earliest:'2021-01-02',date:()=>true,visible:r=>r.staffId===7};
  db.any.mockResolvedValue([7,8].map(staff_id => ({id:12, staff_id, client_id:3, titles:['A'],
    visit_at:new Date('2021-01-01T22:00:00Z'),status:'Пришёл',payments:[42]})));
  const records = await archive.load(1,'2021-01-01','2021-01-03',scope);
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('r.salon_id=a.salon_id AND r.yclients_record_id=a.yclients_record_id'),
    [1,'2021-01-02','2021-01-03',expect.any(String),['7']]);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({date:'2021-01-02',time:'01:00',attendance:1,archiveClientId:3});
  expect(records[0]).not.toHaveProperty('payments');
  expect(archive.missingStaff([],records.concat(records))).toHaveLength(1);
  expect(archive.missingStaff([{id:7}],records)).toEqual([]);
});
