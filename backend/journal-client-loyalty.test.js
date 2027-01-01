'use strict';
jest.mock('./db', () => ({ pool: {}, db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(), ycGetClientCardsStrict: jest.fn(), ycGetClientAbonements: jest.fn(), ycSearchClientIdByPhone: jest.fn() }));
jest.mock('./services/journal/client-summary', () => ({ resolveClient: jest.fn() }));
const { db } = require('./db');
const yc = require('./services/yclients');
const cs = require('./services/journal/client-summary');
const L = require('./services/journal/client-loyalty');
const SALON = { id: 3, yclients_company_id: 77 };
const NOW = new Date('2026-11-13T09:00:00Z');
jest.mock('./services/abonements/journal', () => ({ forClient: jest.fn() }));
jest.mock('./services/certificates', () => ({ forClient: jest.fn() }));
const passes = require('./services/abonements/journal');
const certificates = require('./services/certificates');
beforeEach(() => {
  jest.clearAllMocks();
  cs.resolveClient.mockResolvedValue({ salon: SALON, client: { id: 10, bonus_balance: 42 } });
  db.oneOrNone.mockResolvedValue({ yclients_card_id: 112 });
  db.any.mockResolvedValue([{ yclients_card_id: 112, amount: 2 }, { yclients_card_id: 999, amount: 8 }]);
});
afterEach(() => {
  for (const fn of Object.values(yc)) expect(fn).not.toHaveBeenCalled();
});
test('local card and only its history, without permission for other sections', async () => {
  const result = await L.load(3, {}, { now: NOW });
  expect(result.cards).toMatchObject([{ balance: 42, history: [{ amount: 2 }] }]);
  expect(db.any).toHaveBeenCalledWith(L.HISTORY_SQL, [3, 10]);
  expect(certificates.forClient).not.toHaveBeenCalled();
  expect(passes.forClient).not.toHaveBeenCalled();
});
test('only permitted local certificates and passes, including expired certificates', async () => {
  certificates.forClient.mockResolvedValue({items:[{id:2, soldAt: NOW, expiresOn:'2025-01-01', balance:10}]});
  passes.forClient.mockResolvedValue([{id:4}]);
  const result = await L.load(3, {}, { now: NOW, localPasses:true, viewCertificates:true });
  expect(result.certificates).toMatchObject([{id:2,active:false}]);
  expect(result.abonements).toEqual([{id:4}]);
  expect(certificates.forClient).toHaveBeenCalledWith(expect.anything(),3,null,{id:10});
});
test('no external lookup for unknown client', async () => {
  cs.resolveClient.mockResolvedValue({salon:SALON});
  await expect(L.load(3,{ycClientId:77})).rejects.toMatchObject({status:404});
});
test('local pass failure does not hide card or trigger a fallback', async () => {
  passes.forClient.mockRejectedValue(new Error());
  await expect(L.load(3, {}, {localPasses:true})).resolves.toMatchObject({cards:[{balance:42}],abonements:null});
});
