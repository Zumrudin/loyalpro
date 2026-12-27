'use strict';
const { createHash, randomBytes } = require('node:crypto');
jest.mock('./services/finance-manual', () => ({
  FinanceInputError: class extends Error {constructor(msg, status = 400) { super(msg); this.status = status; }},
}));
jest.mock('./services/evotor-connection', () => ({check: jest.fn()}));
const evotor = require('./services/evotor-connection');
const pilot = require('./services/evotor-pilot');
const lines = [{barcode:'1234567890123',quantity:2,price:'1.00'}];
const session = () => {
  const secret = randomBytes(16).toString('hex');
  return { secret, code:createHash('sha256').update(secret).digest('hex').slice(0,16).toUpperCase() };
};
beforeEach(() => evotor.check.mockImplementation(async salonId => ({selectedTerminal:{id:'fixture-'+salonId,name:'Тестовая касса',available:true}})));
test('draft scoped to owner and paired terminal, retry stable, expiry enforced',async()=>{
  const {secret,code} = session();
  const result = await pilot.prepare(1,{code,lines});
  expect(await pilot.prepare(1,{code,lines})).toEqual(result);
  await expect(pilot.prepare(2,{code,lines})).rejects.toMatchObject({status:409});
  await expect(pilot.receive(secret,'fixture-2')).rejects.toMatchObject({status:403});
  expect(await pilot.receive(secret,'fixture-1')).toMatchObject({...result,items:lines});
  evotor.check.mockResolvedValueOnce({selectedTerminal:null});
  await expect(pilot.receive(secret,'fixture-1')).rejects.toMatchObject({status:409});
  jest.spyOn(Date,'now').mockReturnValue(Date.now()+610000);
  try {await expect(pilot.receive(secret,'fixture-1')).rejects.toMatchObject({status:404});}
  finally {Date.now.mockRestore();}
});
test('rejects invalid quantities, duplicate lines and absent selection',async()=>{
  const {code}=session();
  await expect(pilot.prepare(1,{code,lines:[...lines,...lines]})).rejects.toMatchObject({status:400});
  await expect(pilot.prepare(1,{code,lines:[{...lines[0],quantity:-1}]})).rejects.toMatchObject({status:400});
  evotor.check.mockResolvedValueOnce({selectedTerminal:null});
  await expect(pilot.prepare(1,{code,lines})).rejects.toMatchObject({status:409});
});
test('marked pilot preserves GS and requires a compatible receiver and matching GTIN', async () => {
  const { secret, code } = session();
  const item = {barcode:'1234567890123', quantity:1, price:'1.00', mark:'010123456789012321sample\x1d91TEST\x1d92fixture'};
  await pilot.prepare(1, {code, lines:[item]});
  await expect(pilot.receive(secret, 'fixture-1')).rejects.toMatchObject({status:409});
  expect((await pilot.receive(secret, 'fixture-1', 1)).items).toEqual([item]);
  await expect(pilot.prepare(1, {code, lines:[{...item, barcode:'9999999999999'}]})).rejects.toMatchObject({status:400});
});
test('mixed draft keeps both lines and requires compatible terminal; a service cannot carry a mark', async () => {
  const { secret, code } = session();
  const service = {kind:'service', name:'Тестовая услуга', quantity:1, price:'2.00'};
  const basket = [service, {...lines[0], quantity:1}];
  const order = await pilot.prepare(21, {code, lines:basket});
  await expect(pilot.prepare(21, {code, lines:basket})).resolves.toEqual(order);
  await expect(pilot.receive(secret, 'fixture-21', 1)).rejects.toMatchObject({status:409});
  await expect(pilot.receive(secret, 'fixture-22', 2)).rejects.toMatchObject({status:403});
  await expect(pilot.receive(secret, 'fixture-21', 2)).resolves.toMatchObject({...order,items:basket});
  await expect(pilot.prepare(21, {code, lines:[{...service, mark:'fixture'}]})).rejects.toMatchObject({status:400});
});
