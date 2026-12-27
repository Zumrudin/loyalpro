'use strict';

jest.mock('./logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const { runDialog } = require('./services/agent/orchestrator');
const { formatStamp } = require('./services/agent/transcript-time');

const START = Date.parse('2026-12-06T11:00:00+03:00') / 1000;
const SALON_ID = 24;
const LEGACY_REPLY = 'Уточню информацию.';

function createDialog({ links = [], enabled = true, catalog = [] } = {}) {
  const rows = [];
  const deps = {
    config: {
      AGENT_CONSULTATIVE_GUIDE: enabled,
      AGENT_PROMPT_VERSION: 'v1',
      AGENT_PRICE_FOLLOWTHROUGH: true,
      AGENT_CONTEXTUAL_BOOKING_OFFERS: true,
    },
    consultativeFactsDeps: {
      links,
      loadCatalogServices: jest.fn(async () => catalog),
    },
    provider: {
      createMessage: jest.fn(async () => ({
        text: LEGACY_REPLY, toolCalls: [], stopReason: 'stop',
        assistantMsg: { role: 'assistant', content: LEGACY_REPLY },
      })),
    },
    registry: { schemas: [], handlers: {} },
    state: {
      getOrCreate: async () => ({ status: 'bot' }),
      setWatermark: jest.fn(),
    },
    history: {
      hasEverAnswered: async () => true,
      hasIncomingAfter: jest.fn(async () => false),
      loadTranscript: async () => ({
        conversation: rows.slice(),
        messages: rows.map(row => ({
          role: row.direction === 'incoming' ? 'user' : 'assistant',
          content: formatStamp(row.msg_ts) + ' ' + row.text,
        })),
        watermark: rows[rows.length - 1].msg_ts,
      }),
    },
    toolEvents: {
      createBuffer: () => ({ turnId: 'test-turn', push: jest.fn(), flush: jest.fn() }),
    },
    priceListData: { loadPriceIndex: async () => null },
  };
  function append(direction, text) {
    rows.push({ direction, text, msg_ts: START + rows.length, authored_by: direction === 'outgoing' ? 'agent' : null });
  }
  async function ask(text) {
    append('incoming', text);
    const out = await runDialog(SALON_ID, 'synthetic-choice', { deps, nowMs: rows[rows.length - 1].msg_ts * 1000 });
    expect(out.sideEffect).toBe(false);
    expect(out.escalated).toBe(false);
    expect(out.replies).toHaveLength(1);
    append('outgoing', out.replies[0]);
    return out.replies[0];
  }
  return { deps, ask };
}

test('выключенный сценарий сохраняет обычный ответ провайдера и не читает каталог', async () => {
  const { deps, ask } = createDialog({ enabled: false });
  expect(await ask('Помогите выбрать процедуру')).toBe(LEGACY_REPLY);
  expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  expect(deps.consultativeFactsDeps.loadCatalogServices).not.toHaveBeenCalled();
});

const topic = 'Учебное направление';
const pricePreference = topic + ', важнее цена';
const durationPreference = topic + ', важнее длительность визита';
function service(yc_id, title, price, minutes) {
  const values = { duration_min: minutes, price_min: price, price_max: price };
  return { yc_id, title, ...values, staff: [{ ...values }] };
}
const catalog = [service(17, 'Учебный вариант А', 500, 10), service(18, 'Учебный вариант Б', 600, 20)];
const priorityDiscovery = topic + ', не знаю, как их сравнить';
const priceA = 'Учебная цена составляет 500 ₽.';
const durationA = 'Учебный визит длится 10 минут.';
function link(id, facts) {
  return {
    id: 'link-' + id, version: '1', salon_id: SALON_ID, request_type: 'demo',
    definition: 'Синтетическое направление', include: [topic, pricePreference, durationPreference, priorityDiscovery], exclude: [],
    service_id: id, status: 'approved', reviewed_by: 'fixture', reviewed_at: '2026-12-01',
    facts: facts.map(([attribute, catalog_value, text]) => ({
      id: id + '-' + attribute, attribute, catalog_value, text, provenance: { source: 'fixture', fragment: attribute, version: '1' },
    })),
  };
}
const links = [
  link(17, [['price', 500, priceA], ['duration', 10, durationA]]),
  link(18, [['price', 600, 'Учебная цена составляет 600 ₽.']]),
];

test.each([
  ['Цена', priceA, durationA],
  ['Длительность визита', durationA, priceA],
])('реальный второй ход про %s учитывает приоритет после уточнения', async (preference, expected, excluded) => {
  const { ask, deps } = createDialog({ links, catalog });
  expect(await ask(priorityDiscovery)).toMatch(/стоимость или длительность/);
  const reply = await ask(preference);
  expect(reply).toContain(expected);
  expect(reply).not.toContain(excluded);
  expect(reply).toContain('Учебный вариант А');
  expect(reply).toContain('Учебный вариант Б');
  if (preference === 'Длительность визита') expect(reply).toMatch(/Сколько времени займёт визит/);
  expect(reply).not.toMatch(/окошко|подобрать время/iu);
  expect(deps.consultativeFactsDeps.loadCatalogServices).toHaveBeenCalledWith(SALON_ID);
  expect(deps.provider.createMessage).not.toHaveBeenCalled();
  expect(deps.state.setWatermark).toHaveBeenCalledTimes(2);
});

test('пропавшая из каталога услуга приводит к честному ответу об отсутствии сведений', async () => {
  const { ask, deps } = createDialog({ links, catalog: [] });
  const reply = await ask(durationPreference);
  expect(reply).toMatch(/сколько времени займёт визит/iu);
  expect(reply).not.toContain(durationA);
  expect(deps.provider.createMessage).not.toHaveBeenCalled();
});

test('если клиент передумал во время чтения каталога, черновик с вариантами отбрасывается', async () => {
  const { ask, deps } = createDialog({ links, catalog });
  const originalLoad = deps.history.loadTranscript;
  deps.history.hasIncomingAfter.mockResolvedValueOnce(true);
  deps.history.loadTranscript = jest.fn(originalLoad).mockImplementationOnce(originalLoad)
    .mockImplementationOnce(async () => {
      const first = await originalLoad();
      const last = { direction: 'incoming', text: 'Передумала, напишу сама.', msg_ts: first.watermark + 1 };
      return { conversation: [...first.conversation, last], watermark: last.msg_ts,
        messages: [{ role: 'user', content: first.messages[0].content + '\n' + formatStamp(last.msg_ts) + ' ' + last.text }] };
    });
  const reply = await ask(durationPreference);
  expect(reply).toBe(LEGACY_REPLY);
  expect(deps.state.setWatermark).toHaveBeenCalledTimes(1);
  expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
});

describe('справочный ответ по существующей базе знаний и действующему каталогу', () => {
  const request = 'Хочу сравнить форматы учебного визита';
  const fact = 'Учебные форматы различаются по числу демонстраций и порядку знакомства с материалом.';
  const source = 'Учебный вариант А\n' + fact;
  const kb = { found: true, context: source, fragments: [{ article_id: 91, start: 0, end: source.length }] };
  function setup() {
    const { ask, deps } = createDialog({ catalog });
    deps.registry.handlers.search_knowledge_base = jest.fn(async () => kb);
    deps.rag = { serviceLinksForArticles: jest.fn(async () => [{ article_id: 91, entity_yc_id: 17 }]) };
    deps.provider.createMessage.mockResolvedValue({ text: '[0]', toolCalls: [] });
    return { ask, deps };
  }
  test('после уточнения содержание ответа берётся из привязанной статьи этого салона', async () => {
    const { ask, deps } = setup();
    expect(await ask('Помогите выбрать процедуру')).toMatch(/что Вы хотели бы изменить/iu);
    expect(await ask(request)).toBe('«Учебный вариант А» — ' + fact);
    expect(deps.registry.handlers.search_knowledge_base).toHaveBeenCalledWith(SALON_ID, { query: request }, expect.anything());
    expect(deps.rag.serviceLinksForArticles).toHaveBeenCalledWith(SALON_ID, [91]);
    expect(deps.consultativeFactsDeps.loadCatalogServices).toHaveBeenCalledWith(SALON_ID);
    expect(deps.provider.createMessage).toHaveBeenCalledWith(expect.objectContaining({ tools: [],
      system: expect.stringContaining('Совпадение слов или поисковый рейтинг не подтверждают связь') }), expect.anything());
  });
  test('статья без связей может точно назвать действующую услугу в заголовке', async () => {
    const { ask, deps } = setup();
    deps.rag.serviceLinksForArticles.mockResolvedValue([]);
    await ask('Помогите выбрать процедуру');
    expect(await ask(request)).toBe('«Учебный вариант А» — ' + fact);
  });
  test.each(['missing link', 'irrelevant paragraph', 'removed service', 'search failure', 'invented provider answer',
    'provider requests write'])('нет подтверждённого источника или модель не следует контракту — %s', async mode => {
    const { ask, deps } = setup();
    if (mode === 'missing link') {
      deps.rag.serviceLinksForArticles.mockResolvedValue([]);
      const context = 'Статья об учебных форматах\n' + fact;
      deps.registry.handlers.search_knowledge_base.mockResolvedValue({ found: true, context,
        fragments: [{ article_id: 91, start: 0, end: context.length }] });
    }
    if (mode === 'removed service') deps.consultativeFactsDeps.loadCatalogServices.mockResolvedValue([]);
    if (mode === 'irrelevant paragraph') {
      const context = 'Вариант\nНачало программы проходит в отдельном помещении центра.';
      deps.registry.handlers.search_knowledge_base.mockResolvedValue({ found: true, context,
        fragments: [{ article_id: 91, start: 0, end: context.length }] });
    }
    if (mode === 'search failure') deps.registry.handlers.search_knowledge_base.mockRejectedValue(new Error('unavailable'));
    if (mode === 'invented provider answer') deps.provider.createMessage.mockResolvedValue({ text: '[27]', toolCalls: [] });
    if (mode === 'provider requests write') deps.provider.createMessage.mockResolvedValue({ text: '[0]', toolCalls: [{ name: 'create_booking' }] });
    await ask('Помогите выбрать процедуру');
    expect(await ask(request)).toMatch(/позову администратора/iu);
  });
});

test('после широкой цели Мила уточняет, что именно беспокоит, без рассказа о поиске', async () => {
  const { ask } = createDialog();
  await ask('Помогите выбрать процедуру');
  expect(await ask('Хочу более ровный тон кожи')).toBe(
    'Вас больше беспокоят отдельные пятнышки или хочется выровнять тон лица в целом?');
});

test('сравнение двух вариантов передаёт модели отдельные описания из салона без архивной цены', async () => {
  const { ask, deps } = createDialog();
  deps.registry.handlers.search_knowledge_base = jest.fn(async (_salon, { query }) => {
    const context = query + '\n' + (query === 'вариант А' ? 'Первый учебный этап.' : 'Дополнительный учебный этап.') + '\nАрхивная цена 12345 ₽';
    return { found: true, context, fragments: [{ start: 0, end: context.length }] };
  });
  await ask('Чем отличается вариант А от варианта Б?');
  expect(deps.registry.handlers.search_knowledge_base.mock.calls.map(([id, { query }]) => [id, query]))
    .toEqual([[SALON_ID, 'вариант А'], [SALON_ID, 'варианта Б']]);
  const request = deps.provider.createMessage.mock.calls[0][0];
  expect(request.system).toContain('СРАВНЕНИЕ ДВУХ УСЛУГ');
  const evidence = request.messages.at(-1).content;
  expect(evidence).toContain('Первый учебный этап.');
  expect(evidence).toContain('Дополнительный учебный этап.');
  expect(evidence).not.toContain('12345 ₽');
});

test('для варианта с дополнительным этапом Мила ищет и сам этап', async () => {
  const { ask, deps } = createDialog();
  deps.registry.handlers.search_knowledge_base = jest.fn(async () => ({ found: false }));
  await ask('Чем отличается учебный уход от ухода с массажем?');
  expect(deps.registry.handlers.search_knowledge_base.mock.calls.map(([, { query }]) => query))
    .toEqual(['учебный уход', 'ухода с массажем', 'массажем']);
});

test('длительность и этапы одной услуги попадают в ответный контекст вместе', async () => {
  const { ask, deps } = createDialog({ catalog });
  const context = 'Учебный вариант А\nСначала демонстрация, затем самостоятельная работа.';
  deps.registry.handlers.search_knowledge_base = jest.fn(async (_id, {query}) =>
    query === catalog[0].title ? { found: true, context, fragments: [{start: 0, end: context.length}] } : { found: false });
  await ask('Сколько времени занимает Учебный вариант А и что входит в процедуру?');
  expect(deps.registry.handlers.search_knowledge_base).toHaveBeenCalledWith(SALON_ID, {query: catalog[0].title}, expect.anything());
  const call = deps.provider.createMessage.mock.calls[0][0];
  expect(call.system).toContain('ОПИСАНИЕ ПРОЦЕДУРЫ');
  expect(call.messages.at(-1).content).toContain('затем самостоятельная работа');
  expect(call.messages.at(-1).content).toContain('"длительность_мин":10');
});

test.each(['Учебный вариант А', 'Учебный вариант Б'])('контекст доступен для самостоятельного поиска по предыдущей теме %s', async title => {
  const { ask, deps } = createDialog();
  await ask('Меня интересует ' + title);
  await ask('А что туда входит?');
  const req = deps.provider.createMessage.mock.calls.at(-1)[0];
  expect(req.system).toContain('ПРОДОЛЖЕНИЕ РАЗГОВОРА');
  expect(req.messages.map(m => m.content).join(' ')).toContain(title);
  expect(req.messages.at(-1).content).toContain('А что туда входит?');
});
