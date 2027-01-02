'use strict';
// Чтение бонусной карты для напоминания Милы о себе. Инвариант тот же, что у
// напоминаний о повторном визите: пациент не должен прочитать про бонусы,
// которых у него нет — любой сбой даёт status:'unavailable', а НЕ «карты нет».
jest.mock('./db', () => ({ db: { oneOrNone: jest.fn() } }));
const cb = require('./services/card-balance');

const SALON = { id: 1, yclients_company_id: 100, yclients_card_type_id: 7 };
const PHONE = '79200255591';

describe('pickSalonCard', () => {
  test('карта строго типа салона, тай-брейк по балансу', () => {
    const cards = [
      { id: 1, balance: 900, type: { id: 8 } },
      { id: 2, balance: 100, type: { id: '7' } },
      { id: 3, balance: 250, type: { id: 7 } },
    ];
    expect(cb.pickSalonCard(cards, 7)).toEqual({ id: 3, balance: 250 });
  });
  test('нет карты нужного типа → null; мусор → null', () => {
    expect(cb.pickSalonCard([{ id: 1, balance: 5, type: { id: 8 } }], 7)).toBe(null);
    expect(cb.pickSalonCard(null, 7)).toBe(null);
    expect(cb.pickSalonCard([{ balance: 5, type: { id: 7 } }], 7)).toBe(null); // без id
  });
});

describe('readCardBalance', () => {
  test('local account needs no external company, card or type', async () => {
    const read = jest.fn(async () => ({bonus_balance:45}));
    expect(await cb.readCardBalance({id:1}, PHONE, read)).toEqual({status:'ok', balance:45, cardId:null});
    expect(read).toHaveBeenCalledWith(1,expect.any(String));
  });
  test.each([[null,'no_client'],[{bonus_balance:0},'no_card'],[{bonus_balance:0,local_card_at:new Date()},'ok']])
    ('distinguishes accounts %#',async (row,status) => {
      expect(await cb.readCardBalance(SALON,PHONE,async () => row)).toMatchObject({status});
    });
  test('missing phone and storage failures do not imply no card',async () => {
    const read = jest.fn(async () => { throw Error(); });
    expect(await cb.readCardBalance(SALON,'',read)).toMatchObject({status:'unavailable'});
    expect(read).not.toHaveBeenCalled();
    expect(await cb.readCardBalance(SALON,PHONE,read)).toMatchObject({status:'unavailable'});
  });
});
