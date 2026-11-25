'use strict';
const { validateInput, briefReply } = require('./scripts/agent-consent-dialog-live');

test('live replay validates bounded sequential inputs and keeps consecutive messages grouped', () => {
  expect(validateInput({ turns: ['Здравствуйте', ['Нужны две услуги', 'У одного специалиста']] }))
    .toEqual([['Здравствуйте'], ['Нужны две услуги', 'У одного специалиста']]);
  for (const data of [null, { turns: [] }, { turns: [null] }, { turns: [''] }, { turns: Array(31).fill('x') }]) {
    expect(() => validateInput(data)).toThrow();
  }
});
test('report extracts behavior without persisting messages or names', () => {
  const report = briefReply('Анна: процедуры А и Б. Подскажите, как к Вам обращаться и номер телефона?', ['Анна']);
  expect(report).toMatchObject({ asksPhone: true, asksName: true, asksConfirmation: false, maxFullStaffMentions: 1 });
  expect(JSON.stringify(report)).not.toContain('Анна');
  expect(JSON.stringify(report)).not.toContain('процедуры');
});
