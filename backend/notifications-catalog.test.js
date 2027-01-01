'use strict';

jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/yclients', () => { throw new Error('Внешний каталог недоступен'); });
jest.mock('./services/chatpush', () => ({}));

const { db } = require('./db');
const { evaluateRule, getServiceCategoryMap } = require('./services/notifications/rules');
const { dictionaries } = require('./services/notifications/catalog');

const salon = { id: 8 };
const current = [
  { id: '41', title: 'Историческая услуга', category_id: '-70', legacy_category_id: '13' },
  { id: '-42', title: 'Локальная услуга', category_id: '-70', legacy_category_id: null },
];
const persisted = [{
  id: 41, title: 'Старое название', category_id: 13,
}, {
  id: 43, title: 'Историческая услуга из журнала', category_id: 14,
}];

beforeEach(() => {
  jest.clearAllMocks();
  db.any.mockImplementation(async sql => sql.includes('FROM service_catalog') ? current : [
    { id: '-70', title: 'Текущая категория' },
    { id: '13', title: 'Историческая категория' },
  ]);
  db.oneOrNone.mockResolvedValue({ payload: persisted });
});

test('предыдущие потребители карты сохраняют прежний идентификатор категории', async () => {
  expect(await getServiceCategoryMap(salon)).toEqual(new Map([
    ['41', '13'], ['43', '14'], ['-42', '-70'],
  ]));
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('WHERE c.salon_id = $1'), [8]);
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id = $1'), [8]);
});

test('планирование использует прежнюю и текущую привязки и принимает локальные идентификаторы', async () => {
  const storage = { any: jest.fn(async () => current), oneOrNone: jest.fn(async () => ({ payload: persisted })) };
  const map = await getServiceCategoryMap(salon, { includeCurrent: true, storage });
  const condition = id => ({ items: [{ type: 'category', ids: [id] }] });
  expect(evaluateRule(condition(13), { categoryIds: map.get('41') })).toBe(true);
  expect(evaluateRule(condition(-70), { categoryIds: map.get('41') })).toBe(true);
  expect(evaluateRule(condition(-70), { categoryIds: map.get('-42') })).toBe(true);
  expect(evaluateRule({ items: [{ type: 'service', ids: ['-42'] }] }, { serviceIds: [-42] })).toBe(true);
  expect(db.any).not.toHaveBeenCalled();
  expect(storage.any).toHaveBeenCalledWith(expect.any(String), [8]);
});

test('пикеры показывают локальные и исторические идентификаторы и названия', async () => {
  expect(await dictionaries(8)).toEqual({
    categories: [
      { id: -70, title: 'Текущая категория' },
      { id: 13, title: 'Историческая категория' },
      { id: 14, title: 'Категория 14' },
    ],
    services: [
      { id: 41, title: 'Историческая услуга', category_id: -70 },
      { id: 43, title: 'Историческая услуга из журнала', category_id: 14 },
      { id: -42, title: 'Локальная услуга', category_id: -70 },
    ],
  });
});

test('старые потребители получают пустую карту при сбое, планирование узнаёт об ошибке', async () => {
  db.any.mockRejectedValueOnce(new Error('synthetic read failure'));
  await expect(getServiceCategoryMap(salon)).resolves.toEqual(new Map());
  db.any.mockRejectedValueOnce(new Error('synthetic read failure'));
  await expect(getServiceCategoryMap(salon, { includeCurrent: true })).rejects.toThrow('synthetic read failure');
});
