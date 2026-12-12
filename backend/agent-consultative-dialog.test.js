'use strict';

const { getConsultativeTurn, renderConsultativeReply } = require('./services/agent/consultative-dialog');

const now = 1800000000000;
const initial = 'Помогите выбрать процедуру';
const type = 'sample';
const matcher = text => text.includes('тестовое направление') ? type : null;
const turn = (text, conversation = [], extra = {}) => getConsultativeTurn({
  patientLastText: text, conversation, nowMs: now, matchRequestType: matcher, ...extra,
});
const discovery = renderConsultativeReply(turn(initial));
const comparison = 'тестовое направление, не знаю, как их сравнить';
const priority = renderConsultativeReply(turn(comparison));
function exchange(text, question = discovery, first = initial) {
  return [
    { direction: 'incoming', text: first, msg_ts: now / 1000 - 20 },
    { direction: 'outgoing', authored_by: 'agent', text: question, msg_ts: now / 1000 - 10 },
    { direction: 'incoming', text, msg_ts: now / 1000 },
  ];
}
const options = [
  { title: 'Вариант А', facts: [{ attribute: 'price', text: '100 ₽.' }, { attribute: 'duration', text: '20 минут.' }] },
  { title: 'Вариант Б', facts: [{ attribute: 'price', text: '200 ₽.' }] },
];

test('a broad request gets one discovery and the answer determines the final facts', () => {
  expect(turn(initial).kind).toBe('clarify');
  const price = 'тестовое направление, важна цена';
  const time = 'тестовое направление, важна длительность визита';
  const priceTurn = turn(price, exchange(price));
  const timeTurn = turn(time, exchange(time));
  expect(priceTurn).toMatchObject({ kind: 'overview', requestType: type, aspect: 'price' });
  expect(timeTurn).toMatchObject({ kind: 'overview', requestType: type, aspect: 'duration' });
  expect(renderConsultativeReply(priceTurn, options)).toBe('«Вариант А» — 100 ₽.\n«Вариант Б» — 200 ₽.');
  expect(renderConsultativeReply(timeTurn, options)).toBe('«Вариант А» — 20 минут.\n«Вариант Б» — Сколько времени займёт визит, подскажет администратор.');
});
test('a sufficient request receives verified facts on the first turn', () => {
  const request = turn('Помогите выбрать, тестовое направление, важна длительность');
  expect(renderConsultativeReply(request, options.slice(0, 1))).toBe('«Вариант А» — 20 минут.');
});
test('a short preference can inherit an approved topic from the same exchange', () => {
  const text = 'Важнее длительность визита';
  const rows = exchange(text, priority, comparison);
  expect(turn(text, rows)).toMatchObject({ requestType: type, aspect: 'duration' });
  for (const change of [
    { authored_by: 'operator' }, { authored_by: 'system' }, { msg_ts: 0 },
    { msg_ts: now / 1000 - 7 * 3600 }, { text: 'Какой день Вам удобен?' },
  ]) {
    expect(turn(text, [rows[0], { ...rows[1], ...change }, rows[2]])).toBeNull();
  }
});
test('an unrelated new subject cannot inherit the previous approved type', () => {
  const text = 'У другого направления важнее цена';
  const rows = exchange(text, priority, comparison);
  expect(turn(text, rows)).toBeNull();
});
test('when no row is approved, never name an option or promise a consultation', () => {
  const text = 'Хочу сравнить варианты другого направления';
  const reply = renderConsultativeReply(turn(text, exchange(text)));
  expect(reply).toContain('позову администратора');
  expect(reply).not.toMatch(/консультаци|сведени|данных/iu);
});
test.each(['Помогите подобрать удобное время', 'Запишите меня', 'Нет, спасибо', 'Подумаю', 'У меня аллергия, важна цена',
  'Трудно дышать', 'Можно ли мне процедуру?', 'Где вы находитесь?', 'Я передумала',
])('competing intent wins over discovery: %s', text => {
  expect(turn(text, exchange(text))).toBeNull();
});
test('a stop topic and a change to an unrelated question defer to the standard flow', () => {
  expect(turn('тестовое направление', [], { stopTopics: ['направление'] })).toBeNull();
  expect(turn('Кто работает завтра?', exchange('Кто работает завтра?'))).toBeNull();
});

test('the same delivered priority question yields different relevant replies to short answers', () => {
  expect(turn(comparison)).toMatchObject({ kind: 'clarify', requestType: type });
  const replyTo = text => renderConsultativeReply(turn(text, exchange(text, priority, comparison)), options);
  expect(replyTo('Цена')).toContain('100 ₽.');
  expect(replyTo('Цена')).not.toContain('20 минут.');
  expect(replyTo('Длительность визита')).toContain('20 минут.');
  expect(replyTo('Длительность визита')).not.toContain('100 ₽.');
});

test('recent sensitive context and a topic change defer to standard routing', () => {
  const text = 'тестовое направление, важна цена';
  const context = [{ direction: 'incoming', msg_ts: now / 1000 - 120, text: 'У меня аллергия' }, ...exchange(text)];
  expect(turn(text, context)).toBeNull();
  const stopped = [{ ...context[0], text: 'особая тема' }, ...exchange(text)];
  expect(turn(text, stopped, { stopTopics: ['особая тема'] })).toBeNull();
  expect(turn('У меня другой вопрос', exchange('У меня другой вопрос'))).toBeNull();
});

test('both requested attributes retain the approved subject and indicate a missing value', () => {
  const text = 'Цена и длительность визита';
  const request = turn(text, exchange(text, priority, comparison));
  expect(request).toMatchObject({ requestType: type, aspect: 'both' });
  const reply = renderConsultativeReply(request, options);
  expect(reply).toContain('100 ₽. 20 минут.');
  expect(reply).toContain('200 ₽. Сколько времени займёт визит, подскажет администратор.');
});

test('a configured topic with examples defers a matching example', () => {
  expect(turn('Помогите выбрать процедуру, тестовое направление', [], {
    stopTopics: ['Особая тема: тестовое направление, другой пример'],
  })).toBeNull();
});

test('recognized request and brief priority may both carry a question mark', () => {
  expect(turn('Учебный запрос?', [], { matchRequestType: () => type })).toMatchObject({ kind: 'overview', requestType: type });
  const reply = turn('Цена?', exchange('Цена?', priority, comparison));
  expect(reply).toMatchObject({ kind: 'overview', requestType: type, aspect: 'price' });
});
