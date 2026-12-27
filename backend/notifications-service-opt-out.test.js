'use strict';
const { hasServiceOptOut } = require('./services/notifications/service-opt-out');

test.each(['Запрет на отправку', '  ЗАПРЕТ\u00a0НА   ОТПРАВКУ '])('exact service title: %s', title => {
  expect(hasServiceOptOut([{ id: 1001, title: 'Обычная услуга' }, { id: 1002, title }])).toBe(true);
});
test.each([undefined, null, [], {}, [null], [{ id: 1002 }], [{ title: 'Снять запрет на отправку' }], [{ title: 'Запрет на отправку рекомендаций' }]])('does not infer a prohibition from unrelated data: %j', services => {
  expect(hasServiceOptOut(services)).toBe(false);
});
