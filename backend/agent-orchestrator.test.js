'use strict';

// Мокаем логгер (тот же модуль, что резолвит '../../logger' из orchestrator.js)
// чтобы проверять, что вызовы инструментов реально логируются — logger не
// инжектится через deps, поэтому перехватываем сам модуль createLogger.
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('./logger', () => ({ createLogger: () => mockLogger }));

// Оркестратор провайдер-агностичен: мокаем provider.createMessage, реальный
// toolResultMessages берём из aitunnel-провайдера (формат {role:'tool'}).
const realProvider = require('./services/agent/providers/aitunnel');
const orchestrator = require('./services/agent/orchestrator');
const replyGuardMod = require('./services/agent/reply-guard');

// Журнал tool-цикла (agent_tool_events) ходит в БД — во всех тестах он застабан,
// иначе существующие сценарии полезли бы в реальную базу.
function makeToolEventsStub() {
  const buffers = [];
  return {
    buffers,
    mod: {
      createBuffer: jest.fn(() => {
        const buf = { turnId: `turn-${buffers.length + 1}`, push: jest.fn(), flush: jest.fn(async () => {}) };
        buffers.push(buf);
        return buf;
      }),
      loadRecent: jest.fn(async () => []),
    },
  };
}

function makeDeps(overrides = {}) {
  return {
    provider: {
      createMessage: jest.fn(),
      toolResultMessages: realProvider.toolResultMessages,
      ...overrides.provider,
    },
    registry: {
      schemas: [{ name: 'get_available_slots' }, { name: 'escalate_to_operator' }, { name: 'create_booking' }],
      handlers: {
        get_available_slots: jest.fn(async () => ({ slots: [{ time: '10:00' }] })),
        escalate_to_operator: jest.fn(async () => ({ escalated: true, reason: 'жалоба' })),
        create_booking: jest.fn(async () => ({ created: true, record_id: 999 })),
        ...(overrides.handlers || {}),
      },
    },
    history: {
      loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: 'привет' }], watermark: 100 })),
      hasIncomingAfter: jest.fn(async () => false),
      // Дефолт «мы этому пациенту уже отвечали»: блок ПЕРВОГО ОБРАЩЕНИЯ не
      // должен всплывать в сценариях, которые про него ничего не утверждают.
      hasEverAnswered: jest.fn(async () => true),
      ...overrides.history,
    },
    state: {
      getOrCreate: jest.fn(async () => ({ status: 'bot' })),
      setWatermark: jest.fn(async () => {}),
      ...overrides.state,
    },
    identity: {
      resolveClient: jest.fn(async () => null),
      ...overrides.identity,
    },
    toolEvents: (overrides.toolEvents && overrides.toolEvents.mod) || makeToolEventsStub().mod,
    toolMemory: {
      renderMemory: jest.fn(() => ({ lines: [], dropped: 0 })),
      ...(overrides.toolMemory || {}),
    },
    // Сверка записей пациента с CRM (только при известном номере) ходит в
    // YClients — во всех тестах застабана, иначе ход полез бы в сеть и в БД.
    listBookings: {
      run: jest.fn(async () => ({ bookings: [] })),
      ...(overrides.listBookings || {}),
    },
    // Индекс прайс-листов ходит в БД и в YClients. Стаб «прайсов нет» —
    // дефолт для всех сценариев, которые про них ничего не утверждают.
    priceListData: { loadPriceIndex: jest.fn(async () => null), ...overrides.priceListData },
    // Заголовки статей КБ для медицинского предвызова ходят в БД — стаб
    // «статей нет»: процедура не определится, блока не будет.
    rag: { listArticleTitles: jest.fn(async () => []), ...overrides.rag },
  };
}

// Нормализованные ответы провайдера (не сырой формат SDK).
const textResp = (t) => ({ text: t, toolCalls: [], stopReason: 'stop', assistantMsg: { role: 'assistant', content: t } });
const toolResp = (name, input, id = 'c1', text = '') => ({
  text,
  toolCalls: [{ id, name, input }],
  stopReason: 'tool_calls',
  assistantMsg: { role: 'assistant', content: text || null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
});

describe('передача администратору при ошибке локального журнала', () => {
  const unavailable = { error: 'Ошибка чтения журнала', schedule_unavailable: true };
  function journalDeps(overrides, promptVersion = 'v1') {
    const deps = makeDeps(overrides);
    deps.config = { AGENT_PROMPT_VERSION: promptVersion };
    return deps;
  }

  test('сбой подбора останавливает пакет инструментов до записи', async () => {
    const deps = journalDeps({
      handlers: { get_available_slots: jest.fn(async () => unavailable) },
    });
    const response = toolResp('get_available_slots', { service_yc_id: -3, date: '2027-01-05' });
    response.toolCalls.push({ id: 'later', name: 'create_booking', input: {} });
    deps.provider.createMessage.mockResolvedValueOnce(response);

    const out = await orchestrator.runDialog(2, 'synthetic-schedule-failure', { deps });

    expect(out).toMatchObject({ replies: [], escalated: true, sideEffect: true });
    expect(deps.registry.handlers.escalate_to_operator).toHaveBeenCalledTimes(1);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });

  test('сбой предвызова графика передаёт вопрос администратору без запроса к модели', async () => {
    const deps = journalDeps({
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Анна работает завтра?' }], watermark: 100,
      })) },
      handlers: {
        list_staff: jest.fn(async () => ({ staff: [{ yc_id: 7, name: 'Анна' }] })),
        get_available_dates: jest.fn(async () => unavailable),
      },
    }, 'v2');
    const out = await orchestrator.runDialog(2, 'synthetic-preflight-failure', { deps });

    expect(out).toMatchObject({ replies: [], escalated: true, sideEffect: true });
    expect(deps.registry.handlers.escalate_to_operator).toHaveBeenCalledTimes(1);
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['list_client_bookings', { error: 'Ошибка чтения журнала', review_required: true }],
    ['get_client_visit_history', { error: 'Ошибка чтения журнала', review_required: true }],
    ['reschedule_booking', unavailable],
  ])(
    'ошибка явного запроса %s передаёт ход администратору',
    async (name, result) => {
      const deps = journalDeps({
        handlers: { [name]: jest.fn(async () => result) },
      });
      deps.provider.createMessage.mockResolvedValueOnce(toolResp(name, {}));

      const out = await orchestrator.runDialog(2, 'synthetic-journal-failure', { deps });

      expect(out).toMatchObject({ replies: [], escalated: true, sideEffect: true });
      expect(deps.registry.handlers.escalate_to_operator).toHaveBeenCalledTimes(1);
      expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    }
  );

  test('неясный результат переноса передаётся диспетчеру для ручной проверки', async () => {
    const deps = journalDeps({
      handlers: { reschedule_booking: jest.fn(async () => ({ error: 'Неизвестный результат', review_required: true })) },
    });
    const response = toolResp('reschedule_booking', {});
    response.toolCalls.push({ id: 'later', name: 'create_booking', input: {} });
    deps.provider.createMessage.mockResolvedValueOnce(response);

    const out = await orchestrator.runDialog(2, 'synthetic-move-review', { deps });

    expect(out).toMatchObject({ replies: [], bookingReviewRequired: true, sideEffect: true });
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.registry.handlers.escalate_to_operator).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });
});

describe('контекстные приглашения: реальный оркестратор, синтетическая история', () => {
  const NOW = Date.parse('2026-10-09T20:00:00+03:00');
  const { STEP_QUESTION } = require('./services/agent/booking-interest');
  const kb = { found: true, context: 'Чистка лица\nПроцедура включает очищение кожи и завершающий уход.' };
  const base = [
    { direction: 'incoming', text: 'Расскажите про чистку лица', msg_ts: NOW / 1000 - 180 },
    { direction: 'outgoing', text: 'Процедура включает очищение кожи.', authored_by: 'agent', msg_ts: NOW / 1000 - 150 },
  ];
  function setup(patient = 'А пилинг входит?', prior = base) {
    const conversation = [...prior, { direction: 'incoming', text: patient, msg_ts: NOW / 1000 }];
    const snapshot = () => ({ conversation, watermark: NOW / 1000,
      messages: conversation.map(r => ({ role: r.direction === 'incoming' ? 'user' : 'assistant', content: r.text })) });
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => snapshot()) },
      handlers: { search_knowledge_base: jest.fn(async () => kb) },
    });
    deps.config = { ...require('./config'), AGENT_PRICE_FOLLOWTHROUGH: true,
      AGENT_CONTEXTUAL_BOOKING_OFFERS: true, AGENT_SERVICE_FACT_PREFETCH: true };
    return { deps, conversation, snapshot };
  }
  function answer(deps, text = 'Пилинг оплачивается отдельно.') {
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('search_knowledge_base', { query: 'чистка' }))
      .mockResolvedValueOnce(textResp(text));
  }

  test('интерес → ответ и одно приглашение → ещё один ценовой вопрос без повторения', async () => {
    const { deps, conversation } = setup();
    answer(deps);
    const first = await orchestrator.runDialog(2, 'synthetic-interest', { deps, nowMs: NOW });
    expect(first.replies).toEqual([`Пилинг оплачивается отдельно. ${STEP_QUESTION}`]);
    conversation.push({ direction: 'outgoing', text: first.replies[0], authored_by: 'agent', msg_ts: NOW / 1000 + 5 },
      { direction: 'incoming', text: 'А сколько у вас стоит чистка?', msg_ts: NOW / 1000 + 10 });
    // Even if the model repeats the generic invitation, preserve just the answer.
    deps.provider.createMessage.mockResolvedValueOnce(textResp(`Чистка стоит 6 500 ₽. ${STEP_QUESTION}`));
    const next = await orchestrator.runDialog(2, 'synthetic-interest', { deps, nowMs: NOW + 10000 });
    expect(next.replies.join('\n')).toContain('6 500 ₽');
    expect(next.replies.join('\n')).not.toContain(STEP_QUESTION);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.registry.handlers.get_available_slots).not.toHaveBeenCalled();
    expect(deps.history.loadTranscript).toHaveBeenCalledWith(2, 'synthetic-interest', expect.any(Object));
  });

  test('разговорная цена с первого хода запускает справку и приглашение', async () => {
    const { deps } = setup('Сколько у вас будет стоить чистка лица?', []);
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Чистка стоит 6 500 ₽.'));
    const out = await orchestrator.runDialog(2, 'synthetic-price', { deps, nowMs: NOW });
    expect(out.replies.join('\n')).toContain(STEP_QUESTION);
    expect(deps.registry.handlers.search_knowledge_base).toHaveBeenCalledWith(2, expect.any(Object), expect.any(Object));
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });

  test.each(['Какая подготовка нужна?', 'Сколько стоит чистка при беременности?', 'Подумаю, а пилинг входит?'])
  ('медицинский вопрос или сомнение не получает автоматическую продажу: %s', async patient => {
    const { deps } = setup(patient);
    answer(deps, 'Этот вопрос решает врач после осмотра.');
    const out = await orchestrator.runDialog(2, 'synthetic-sensitive', { deps, nowMs: NOW });
    expect(out.replies.join('\n')).not.toContain(STEP_QUESTION);
  });

  test('запись в CRM исключает инициативное предложение', async () => {
    const { deps } = setup();
    deps.listBookings.run.mockResolvedValue({ bookings: [{ record_id: 123, datetime: '2026-10-10T14:00:00+03:00', services: ['Чистка'] }] });
    answer(deps);
    const out = await orchestrator.runDialog(2, 'synthetic-booked', { deps, nowMs: NOW, ctx: { phone: 'synthetic-client' } });
    expect(out.replies).toEqual(['Пилинг оплачивается отдельно.']);
  });

  test('отказ во время генерации проверяется по новой истории', async () => {
    const { deps, snapshot } = setup();
    const before = snapshot();
    const after = { ...before,
      messages: [...before.messages, { role: 'user', content: 'Пока не нужно, я просто узнаю' }],
      conversation: [...before.conversation, { direction: 'incoming', text: 'Пока не нужно, я просто узнаю', msg_ts: NOW / 1000 + 1 }],
    };
    deps.history.loadTranscript.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    deps.history.hasIncomingAfter.mockResolvedValueOnce(true).mockResolvedValue(false);
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Пилинг оплачивается отдельно.'))
      .mockResolvedValueOnce(textResp('Хорошо, отвечу на Ваши вопросы.'));
    const out = await orchestrator.runDialog(2, 'synthetic-regeneration', { deps, nowMs: NOW });
    expect(out.replies).toEqual(['Хорошо, отвечу на Ваши вопросы.']);
    expect(deps.history.loadTranscript).toHaveBeenCalledTimes(2);
  });

  test('флаг выключает многоходовую дописку, цена управляется отдельно', async () => {
    const { deps } = setup();
    deps.config.AGENT_CONTEXTUAL_BOOKING_OFFERS = false;
    answer(deps);
    const out = await orchestrator.runDialog(2, 'synthetic-disabled', { deps, nowMs: NOW });
    expect(out.replies).toEqual(['Пилинг оплачивается отдельно.']);
  });

  test('эскалация не получает предложение записи', async () => {
    const { deps } = setup();
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('escalate_to_operator', { reason: 'synthetic escalation' }))
      .mockResolvedValueOnce(textResp('Вам поможет администратор.'));
    const out = await orchestrator.runDialog(2, 'synthetic-escalation', { deps, nowMs: NOW });
    expect(out.escalated).toBe(true);
    expect(out.replies.join('\n')).not.toContain(STEP_QUESTION);
  });
});

describe('chain booking incident: truthful staff and enforced choice', () => {
  const seqOffers = require('./services/agent/sequential-offers');
  afterEach(() => seqOffers._reset());
  const rawBooking = { record_id: 909090, datetime: '2026-10-01T15:30:00+03:00',
    services: ['Первая услуга', 'Вторая услуга'], staff_yc_id: 8, staff_name: 'Мария' };

  test('existing visits: book_chain asks for transfer consent, then moves original IDs', async () => {
    const bookChain = require('./services/agent/tools/book-chain');
    const nowMs = Date.parse('2026-09-30T10:00:00Z');
    const chain = [
      { service_yc_id: 101, service_title: 'Услуга А', staff_yc_id: 7, staff_name: 'Анна', datetime: '2026-10-02T15:00:00+03:00', seance_length: 1800 },
      { service_yc_id: 102, service_title: 'Услуга Б', staff_yc_id: 8, staff_name: 'Мария', datetime: '2026-10-02T15:30:00+03:00', seance_length: 1800 },
    ];
    seqOffers.remember(1, 'k', { o1: { booking_mode: 'separate_records', chain } }, { nowMs });
    const writes = { prepareCreate: jest.fn(), saveCreates: jest.fn(),
      prepareMove: jest.fn(async (_salon, input) => ({ session: { recordId: input.recordId } })),
      saveMoves: jest.fn(async (_salon, moves) => ({ records: moves.map(({ session }) => ({ record_id: session.recordId })) })) };
    let messages = [{ role: 'assistant', content: '2 октября: 15:00 у Анны, затем 15:30 у Марии. Записать?' },
      { role: 'user', content: 'Да' }];
    const deps = makeDeps({
      handlers: { book_chain: (salon, input, ctx) => bookChain.run(salon, input, ctx, writes) },
      history: { loadTranscript: jest.fn(async () => ({ messages, watermark: 100 })) },
      listBookings: { run: jest.fn(async () => ({ bookings: chain.map((l, i) => ({
        ...l, record_id: 501 + i, service_yc_ids: [l.service_yc_id], services: [l.service_title],
        datetime: l.datetime.replace('10-02', '10-01'),
      })) })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1' }));
    const opts = { deps, nowMs, ctx: { phone: '70000000000' } };
    const pending = await orchestrator.runDialog(1, 'k', opts);
    expect(pending.replies.join('\n')).toContain('Перенести существующие записи');
    expect(writes.prepareMove).not.toHaveBeenCalled();
    expect(writes.prepareCreate).not.toHaveBeenCalled();
    messages = [...messages, { role: 'assistant', content: pending.replies.join('\n') }, { role: 'user', content: 'Да' }];
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1' }));
    const moved = await orchestrator.runDialog(1, 'k', opts);
    expect(moved.writeSucceeded).toBe(true);
    expect(moved.replies.join('\n')).toContain('Записи перенесены');
    expect(writes.prepareMove.mock.calls.map(c => c[1].recordId)).toEqual([501, 502]);
    expect(writes.prepareCreate).not.toHaveBeenCalled();
    expect(writes.saveCreates).not.toHaveBeenCalled();
  });

  test('blocked transfer stops a batch before a fallback create_booking', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      reschedule_blocked: true, error: 'Исходные записи неоднозначны',
    })) } });
    const response = toolResp('book_chain', { option_id: 'o1' });
    response.toolCalls.push({ id: 'fallback', name: 'create_booking', input: {} });
    deps.provider.createMessage.mockResolvedValueOnce(response);
    const result = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(result.bookingFailed).toBe(true);
    expect(result.replies.join('\n')).toContain('Новые записи не созданы');
  });

  test.each([false, true])('real book_chain: enforces intended specialists (correct first choice=%s)', async correctFirstChoice => {
    const bookChain = require('./services/agent/tools/book-chain');
    const first = { service_yc_id: 101, service_title: 'Первая услуга', staff_yc_id: 7, staff_name: 'Анна',
      datetime: '2026-10-01T15:00:00+03:00', seance_length: 1800 };
    const second = { ...first, service_yc_id: 102, service_title: 'Вторая услуга', staff_yc_id: 8, staff_name: 'Мария',
      datetime: '2026-10-01T15:30:00+03:00' };
    seqOffers.remember(1, 'k', {
      o5: { booking_mode: 'single_record', chain: [{ ...first, staff_yc_id: 8, staff_name: 'Мария' }, second] },
      o13: { booking_mode: 'separate_records', chain: [first, second] },
    }, { nowMs: Date.parse('2026-09-30T10:00:00Z') });
    const writes = {
      prepareCreate: jest.fn(async (_salon, input) => ({ draft: { serviceYcId: input.service_yc_id } })),
      saveCreates: jest.fn(async (_salon, drafts) => ({ results: drafts.map(draft => ({ created: true, record_id: draft.serviceYcId })) })),
    };
    let messages = [{ role: 'assistant', content: '01.10: 15:00 у Анны, затем 15:30 у Марии. Записать?' },
      { role: 'user', content: 'Да' }];
    const deps = makeDeps({
      handlers: { book_chain: (salon, input, ctx) => bookChain.run(salon, input, ctx, writes) },
      history: { loadTranscript: jest.fn(async () => ({ messages, watermark: 100 })) },
    });
    if (!correctFirstChoice) {
      deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o5' }));
      const rejected = await orchestrator.runDialog(1, 'k', { deps, nowMs: Date.parse('2026-09-30T10:00:00Z') });
      expect(writes.prepareCreate).not.toHaveBeenCalled();
      expect(rejected.replies.join('\n')).toContain('Подтвердите');
      messages = messages.concat([{ role: 'assistant', content: rejected.replies.join('\n') }, { role: 'user', content: 'Да' }]);
    }
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o13' }));
    const booked = await orchestrator.runDialog(1, 'k', { deps, nowMs: Date.parse('2026-09-30T10:00:00Z') });
    expect(writes.prepareCreate.mock.calls.map(c => c[1].staff_yc_id)).toEqual([7, 8]);
    expect(writes.saveCreates).toHaveBeenCalledTimes(1);
    expect(booked.writeSucceeded).toBe(true);
    expect(booked.replies.join('\n')).toContain('Анна');
    expect(booked.replies.join('\n')).toContain('Мария');
    expect(booked.replies.join('\n')).not.toMatch(/Уточним|Подтвердите/);
    expect(deps.provider.createMessage.mock.calls[0][0].system.includes('o13 —')).toBe(true);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(correctFirstChoice ? 1 : 2);
  });

  test.each([false, true])('staff clarification uses live CRM facts without LLM (CRM failure=%s)', async failed => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: [
        { role: 'assistant', content: 'Вы записаны к Анне и Марии.' },
        { role: 'user', content: 'Ты меня к Анне записала?' },
      ], watermark: 100 })) },
      listBookings: { run: jest.fn(async () => failed ? { error: 'unavailable' } : { bookings: [rawBooking] }) },
    });
    const out = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79990000000' } });
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    expect(deps.listBookings.run).toHaveBeenCalledWith(1, {}, expect.objectContaining({ clientPhone: '79990000000' }));
    const text = out.replies.join('\n');
    expect(text).not.toContain('Анне');
    expect(text).not.toContain('909090');
    if (failed) expect(text).toContain('Не удалось проверить');
    else { expect(text).toContain('Мария'); expect(text).toContain('Первая услуга, Вторая услуга'); }
    expect(out.sideEffect).toBe(false);
  });

  test.each([
    'Мне нужна ещё одна отдельная запись к Анне. Прежнюю запись сохраните.',
    'Подтверждаю дополнительную запись к Анне. Прежнюю запись оставляем.',
  ])('additional request reaches the provider instead of a CRM status shortcut: %s', async content => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content }], watermark: 100 })) },
      listBookings: { run: jest.fn(async () => ({ bookings: [rawBooking] })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce({ text: 'На какую дату нужен дополнительный визит?', toolCalls: [] });
    const out = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: 'test-owner' } });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.replies.join('\n')).toContain('дополнительный визит');
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
  });

  test.each(['Да', 'Да, дополнительный визит 2 октября в 15:00. Запись на 1 октября не переносим.'])
  ('unstructured additional consent requires a server proposal: %s', async patientText => {
    const guard = require('./services/agent/booking-write-guard');
    const write = jest.fn(async () => ({ created: true, record_id: 900 }));
    const old = { ...rawBooking, service_yc_ids: [101], datetime: '2026-10-01T15:00:00+03:00' };
    const deps = makeDeps({
      handlers: { create_booking: async (salon, input, ctx) => guard.creationRejection(input, ctx) || write(salon, input) },
      history: { loadTranscript: jest.fn(async () => ({ messages: [
        { role: 'user', content: 'Хочу дополнительный визит к Анне' },
        { role: 'assistant', content: 'Запись на 1 октября не переносим. Дополнительный визит 2 октября в 15:00. Записать?' },
        { role: 'user', content: patientText },
      ], watermark: 100 })) },
      listBookings: { run: jest.fn(async () => ({ bookings: [old] })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('create_booking', {
      service_yc_id: 101, staff_yc_id: 7, datetime: '2026-10-02T15:00:00+03:00', patient_confirmed: true,
    })).mockResolvedValueOnce({ text: 'Дополнительная запись оформлена.', toolCalls: [] });
    const out = await orchestrator.runDialog(1, 'k', {
      deps, nowMs: Date.parse('2026-09-30T10:00:00Z'), ctx: { phone: 'test-owner' },
    });
    expect(write).not.toHaveBeenCalled();
    expect(out.writeSucceeded).toBe(false);
    expect(out.followupStopReason).toBe('booking_confirmation_required');
    expect(old.datetime).toBe('2026-10-01T15:00:00+03:00');
  });

  test('rejected chain stops a batch before a fallback create_booking can bypass it', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      error: 'unconfirmed', needs_confirmation: true, matching_option_ids: ['o13'], records: [],
    })) } });
    seqOffers.remember(1, 'k', { o13: { chain: [
      { ...rawBooking, service_title: 'Первая услуга', staff_name: 'Анна', staff_yc_id: 7 },
      { ...rawBooking, service_title: 'Вторая услуга', datetime: '2026-10-01T16:00:00+03:00' },
    ] } });
    const response = toolResp('book_chain', { option_id: 'o5' });
    response.toolCalls.push({ id: 'c2', name: 'create_booking', input: {} });
    deps.provider.createMessage.mockResolvedValueOnce(response);
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.replies.join('\n')).toContain('Подтвердите');
    expect(out.replies.join('\n')).toContain('Анна');
    expect(out.replies.join('\n')).toContain('Мария');
    expect(out.sideEffect).toBe(false);
    expect(out.bookingFailed).toBe(false);
    expect(out.falseSuccess).toBe(false);
  });

  test('unmatched proposal recovers the selected full offer and stops followups', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      error: 'unconfirmed', needs_confirmation: true, matching_option_ids: [], records: [],
    })) } });
    seqOffers.remember(1, 'k', { selected: { chain: [
      { ...rawBooking, service_title: 'Первая услуга', staff_name: 'Анна', staff_yc_id: 7 },
      { ...rawBooking, service_title: 'Вторая услуга', datetime: '2026-10-01T16:00:00+03:00' },
    ] } });
    const response = toolResp('book_chain', { option_id: 'selected', patient_confirmed: true });
    response.toolCalls.push({ id: 'fallback', name: 'create_booking', input: {} });
    deps.provider.createMessage.mockResolvedValueOnce(response);
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies.join(' ')).toContain('Первая услуга');
    expect(out.replies.join(' ')).toContain('Вторая услуга');
    expect(out.replies.join(' ')).not.toContain('на какую дату');
    expect(out.followupStopReason).toBe('booking_confirmation_required');
    expect(out.conversationComplete).toBe(false);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
  });

  test('successful chain confirmation comes from tool facts without a model rewrite', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      booked_all: true, records: [rawBooking],
    })) } });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o5' }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.replies.join('\n')).toContain('Мария');
    expect(out.replies.join('\n')).toContain('Первая услуга, Вторая услуга');
    expect(out.writeSucceeded).toBe(true);
  });
});

describe('runDialog', () => {
  test.each(['v1', 'v2'])('%s: вложение без подписи просит текст, ограничения идут в system', async version => {
    const incoming = require('./services/agent/incoming-content');
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({
      messages: [{ role: 'user', content: incoming.transcriptText('image', '') }], watermark: 100,
    })) } });
    deps.config = { ...require('./config'), AGENT_PROMPT_VERSION: version, AGENT_CATALOG_IN_PROMPT: false };
    const reply = 'Не могу прочитать содержимое вложения. Напишите, пожалуйста, ваш вопрос текстом.';
    deps.provider.createMessage.mockResolvedValue(textResp(reply));
    const out = await orchestrator.runDialog(2, 'synthetic-attachment', { deps });
    expect(out.replies).toEqual([reply]);
    expect(deps.provider.createMessage.mock.calls[0][0].system).toContain(incoming.PROMPT);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.state.setWatermark).toHaveBeenCalledWith(2, 'synthetic-attachment', 100);
  });

  test('AGENT_PROMPT_VERSION=v2 выбирает компактный сценарный промпт без изменения tool-цикла', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Сколько стоит чистка и можно записаться завтра?' }],
          watermark: 100,
        })),
      },
    });
    deps.config = { ...require('./config'), AGENT_PROMPT_VERSION: 'v2', AGENT_CATALOG_IN_PROMPT: false };
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Стоимость уточню по услуге. На какой день посмотреть время?'));

    const out = await orchestrator.runDialog(1, 'k', { deps });

    expect(out.replies).toHaveLength(1);
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).toContain('СЦЕНАРИИ ЭТОГО СООБЩЕНИЯ: booking, price.');
    expect(system).toContain('ТЕКУЩИЙ КОНТЕКСТ:');
    expect(system).not.toContain('СЦЕНАРИЙ 3 — Отмена и перенос записи:');
    expect(deps.provider.createMessage.mock.calls[0][0].tools).toBe(deps.registry.schemas);
  });

  test('v2 вопрос о графике названного мастера отвечает по YClients без LLM и услуги', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Пери работает завтра?' }], watermark: 100,
        })),
      },
      handlers: {
        list_staff: jest.fn(async () => ({ staff: [{ yc_id: 1910274, name: 'Гаджиева Пери' }] })),
        get_available_dates: jest.fn(async () => ({
          schedule: [{ date: '2026-09-01', hours: [{ from: '10:00', to: '19:00' }] }],
        })),
      },
    });
    deps.config = { ...require('./config'), AGENT_PROMPT_VERSION: 'v2', AGENT_CATALOG_IN_PROMPT: false };

    const out = await orchestrator.runDialog(1, 'k', {
      deps, nowMs: Date.UTC(2026, 7, 19, 9, 0, 0),
    });

    expect(out.replies).toEqual(['Завтра Гаджиева Пери не принимает. Ближайший рабочий день — 1 сентября.']);
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    expect(deps.registry.handlers.get_available_dates).toHaveBeenCalledWith(1, {
      staff_yc_id: 1910274, date_from: '2026-08-20', date_to: '2026-09-19',
    });
  });

  test('«мастер не работает» не уходит пациенту как «всё занято»', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [], staff_name: 'Гаджиева Пери', staff_not_working: true,
          staff_next_working_date: '2026-09-01',
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', {
        staff_yc_id: 1910274, service_yc_id: 17987378, date: '2026-08-20',
      }))
      .mockResolvedValueOnce(textResp('У Пери всё расписано на завтра.'));

    const out = await orchestrator.runDialog(1, 'k', { deps });

    expect(out.replies).toEqual(['Гаджиева Пери в этот день не принимает. Ближайший рабочий день — 1 сентября.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  test('только текст → возвращает реплику, инструменты не звались', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Чем помочь?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-18' });
    expect(out.replies).toEqual(['Здравствуйте! Чем помочь?']);
    expect(out.escalated).toBe(false);
    expect(out.sideEffect).toBe(false);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(deps.state.setWatermark).toHaveBeenCalledWith(1, 'k', 100);
  });

  test('tool_call → выполняет инструмент с ctx.dialogKey, скармливает результат, финализирует', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 55, service_yc_id: 7, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00. Записать?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233' } });
    expect(deps.registry.handlers.get_available_slots)
      .toHaveBeenCalledWith(1, { staff_yc_id: 55, service_yc_id: 7, date: '2026-07-20' },
        { dialogKey: 'k', clientPhone: '79001112233', clientName: null, nowMs: expect.any(Number),
          channel: null, priceIndex: null, attachments: [], previousAssistantText: '',
          recentConversation: expect.any(Array), priorChainOffers: {},
          additionalProposalId: null, requireStructuredAdditional: true, patientWatermark: 100,
          liveBookings: [], rescheduleRequested: false,
          // patientText — текст сообщений пациента для generic-booking-guard в
          // create_booking (сверка «называл ли пациент препарат»).
          patientText: expect.any(String),
          // patientLastText — ПОСЛЕДНЕЕ сообщение пациента: get_available_slots
          // продвигает названное в нём свободное время в offer_slots (2026-09-16).
          patientLastText: expect.any(String),
          // patientRecentTexts — недавние сообщения ПАЦИЕНТА (текущее последним):
          // короткая память для половины дня, когда текущее само не даёт сигнала
          // (инцидент 2026-09-19, ход 6).
          patientRecentTexts: expect.any(Array),
          // recentDialogText — хвост диалога для гейта согласия reschedule_booking;
          // slotEvidence — старты, реально возвращённые слот-инструментами (2026-09-19).
          recentDialogText: expect.any(String),
          slotEvidence: expect.objectContaining({ has: expect.any(Function), add: expect.any(Function) }) });
    expect(out.replies).toContain('Свободно 10:00. Записать?');
    expect(out.sideEffect).toBe(false);
    const secondCallMessages = deps.provider.createMessage.mock.calls[1][0].messages;
    const toolTurn = secondCallMessages[secondCallMessages.length - 1];
    expect(toolTurn.role).toBe('tool');
    expect(toolTurn.tool_call_id).toBe('c1');
  });

  test('escalate_to_operator → escalated:true и цикл останавливается', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('escalate_to_operator', { reason: 'жалоба' }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.escalated).toBe(true);
    expect(out.sideEffect).toBe(true);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });

  // Регресс: book_chain partial + escalate_to_operator в одном ходе — модель пишет
  // честный отчёт («чистку записала, консультация не встала») И зовёт эскалацию
  // ОДНИМ ответом. Раньше text уходил в никуда: реплика пушится в replies ТОЛЬКО
  // когда toolCalls пуст (строка «if (!resp.toolCalls.length)» выше), а после
  // escalate цикл сразу прерывается — текстового хода больше не будет. Диспетчер
  // получал replies:[] и слал только generic DEFAULT_HANDOVER_TEXT, клиент никогда
  // не узнавал, что часть цепочки УЖЕ забронирована.
  test('escalate_to_operator с текстом в том же ходе → текст доходит в replies (честный отчёт при передаче администратору)', async () => {
    const deps = makeDeps();
    const text = 'Чистку записала на 14:00, консультация не встала — передаю администратору';
    deps.provider.createMessage.mockResolvedValueOnce(
      toolResp('escalate_to_operator', { reason: 'partial' }, 'c1', text));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.escalated).toBe(true);
    expect(out.replies).toContain(text);
  });

  // Regression-guard: без текста рядом с вызовом (обычная молчаливая эскалация)
  // replies по-прежнему пуст — диспетчер сам подставляет DEFAULT_HANDOVER_TEXT.
  test('escalate_to_operator БЕЗ текста в том же ходе → replies остаётся пустым', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('escalate_to_operator', { reason: 'жалоба' }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.escalated).toBe(true);
    expect(out.replies).toEqual([]);
  });

  test('create_booking вернул ошибку → bookingFailed:true (диспетчер переведёт на человека)', async () => {
    const deps = makeDeps({ handlers: { create_booking: jest.fn(async () => ({ invalid_args: true, error: 'выдуманный id' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x', client_phone: '7' }))
      .mockResolvedValueOnce(textResp('Секундочку, уточняю детали 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(true);
    // Пустая отписка «секундочку» без перепроверки слотов и без конкретного времени —
    // НЕ переигровка: диспетчер обязан перевести на человека.
    expect(out.bookingFailRecoverable).toBe(false);
    expect(out.sideEffect).toBe(false);
  });

  test('провал записи → бот перепроверил слоты и предложил другое время → bookingFailRecoverable:true', async () => {
    const deps = makeDeps({ handlers: { create_booking: jest.fn(async () => ({ created: false, error: 'Выбранное время недоступно.' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x', client_phone: '7' }))
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 2, date: '2026-07-30' }, 'c2'))
      .mockResolvedValueOnce(textResp('К сожалению, это время только что заняли. Могу предложить 15:00 или 16:00 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(true);
    expect(out.bookingFailRecoverable).toBe(true);   // перепроверила слоты + назвала конкретное время
  });

  test('провал записи → бот соврал об успехе («записала») → НЕ переигровка (falseSuccess гейтит)', async () => {
    const deps = makeDeps({ handlers: { create_booking: jest.fn(async () => ({ created: false, error: 'Выбранное время недоступно.' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x', client_phone: '7' }))
      .mockResolvedValueOnce(textResp('Готово, записала вас на 16:00 ✅'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(true);
    expect(out.falseSuccess).toBe(true);
    expect(out.bookingFailRecoverable).toBe(false);
  });

  test('create_booking успех → bookingFailed:false', async () => {
    const deps = makeDeps();   // дефолтный create_booking → { created:true, record_id:999 }
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x', client_phone: '7' }))
      .mockResolvedValueOnce(textResp('Записала вас, всё готово ✨'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(false);
    expect(out.sideEffect).toBe(true);
  });

  // Инцидент 2026-08-06 (79037504378): после успешной записи Мила дописала
  // «Наш адрес: 2-й Троицкий переулок, 6Ас4» — адрес выдуман, а
  // search_knowledge_base за ход не вызывался ни разу.
  describe('адрес клиники без источника', () => {
    const FAKE = 'Отлично, записала вас на ботулинотерапию на завтра, 7 августа, в 11:30.\n\nНаш адрес: 2-й Троицкий переулок, 6Ас4. Будем ждать вас! 🤍';
    const KB_HIT = { found: true, chunks: [{ title: 'Информация о клинике',
      text: 'Адрес: г. Москва, ул. Генерала Белова, д. 28, к. 3 (метро Домодедовская)' }] };

    test('вымышленный адрес вырезан, подтверждение записи сохранено', async () => {
      const deps = makeDeps();
      deps.provider.createMessage
        .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x' }))
        .mockResolvedValueOnce(textResp(FAKE));
      const out = await orchestrator.runDialog(1, 'k', { deps });
      expect(out.replies.join('\n')).not.toMatch(/Троицкий/);
      expect(out.replies.join('\n')).toMatch(/записала вас на ботулинотерапию/);
      expect(out.falseSuccess).toBe(false);
    });

    test('адрес из статьи базы знаний, прочитанной в этом ходе, проходит', async () => {
      const deps = makeDeps({ handlers: { search_knowledge_base: jest.fn(async () => KB_HIT) } });
      deps.registry.schemas.push({ name: 'search_knowledge_base' });
      deps.provider.createMessage
        .mockResolvedValueOnce(toolResp('search_knowledge_base', { query: 'адрес клиники, как добраться' }))
        .mockResolvedValueOnce(textResp('Мы находимся по адресу: г. Москва, ул. Генерала Белова, д. 28, к. 3 — это метро Домодедовская.'));
      const out = await orchestrator.runDialog(1, 'k', { deps });
      expect(out.replies).toEqual(['Мы находимся по адресу: г. Москва, ул. Генерала Белова, д. 28, к. 3 — это метро Домодедовская.']);
    });

    test('реплика была ОДНИМ адресом, а запись оформлена → детерминированное подтверждение вместо тишины', async () => {
      const deps = makeDeps();
      deps.provider.createMessage
        .mockResolvedValueOnce(toolResp('create_booking', {
          staff_yc_id: 1, service_yc_id: 2, datetime: '2026-08-07T11:30:00+03:00' }))
        .mockResolvedValueOnce(textResp('Ждём вас по адресу: 2-й Троицкий переулок, 6Ас4!'));
      const out = await orchestrator.runDialog(1, 'k', { deps });
      expect(out.replies.join('\n')).not.toMatch(/Троицкий/);
      expect(out.replies.length).toBe(1);
      expect(out.replies[0]).toMatch(/11:30/);
    });
  });

  test('book_chain booked_all → writeSucceeded: реплика «записала» не считается ложным успехом', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      booked_all: true,
      records: [{ record_id: 555, service_title: 'Чистка', datetime: '2026-07-30T14:00:00+03:00' }],
    })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1', comment: 'чистка+консультация' }))
      .mockResolvedValueOnce(textResp('Записала вас на обе процедуры, ждём! ✅'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.falseSuccess).toBe(false);
    expect(out.bookingFailed).toBe(false);
    expect(out.sideEffect).toBe(true);
  });

  test('book_chain провал без partial → bookingFailed', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      booked_all: false, partial: false, failed_at: 'svc101', error: 'занято', records: [],
    })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1', comment: 'к' }))
      .mockResolvedValueOnce(textResp('Секундочку, уточняю детали 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(true);
  });

  test('book_chain частичный успех (partial) → sideEffect+bookingFailed, falseSuccess подавлен (writeSucceeded)', async () => {
    const deps = makeDeps({ handlers: { book_chain: jest.fn(async () => ({
      booked_all: false, partial: true, failed_at: 'svc102',
      records: [{ record_id: 555, service_title: 'Чистка', datetime: '2026-07-30T14:00:00+03:00' }],
      error: 'вторую занято', hint: 'скажи честно',
    })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1', comment: 'к' }))
      .mockResolvedValueOnce(textResp('Записала вас на чистку, а по второй процедуре предложу другое время 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.sideEffect).toBe(true);        // partial → ход нельзя выбросить перегенерацией
    expect(out.bookingFailed).toBe(true);     // bookingErrored && !bookingSucceeded
    expect(out.falseSuccess).toBe(false);     // writeSucceeded подавляет ложный успех, хотя реплика «записала вас»
  });

  test('диалог уже escalated → ничего не делаем', async () => {
    const deps = makeDeps({ state: { getOrCreate: jest.fn(async () => ({ status: 'escalated' })) } });
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.escalated).toBe(true);
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
  });

  test('вернули боту после эскалации (status=bot + escalated_reason) → в промпт идёт анти-ре-эскалация', async () => {
    const deps = makeDeps({
      state: { getOrCreate: jest.fn(async () => ({ status: 'bot', escalated_reason: 'прошлый негатив' })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Конечно, помогу с записью!'));
    await orchestrator.runDialog(1, 'k', { deps });
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).toMatch(/ВЕРНУЛ ТЕБЕ АДМИНИСТРАТОР/i);
  });

  test('клиент найден по номеру → имя идёт в промпт и в toolCtx (create_booking подставит номер сам)', async () => {
    const deps = makeDeps({ identity: { resolveClient: jest.fn(async () => ({ id: 5, name: 'Анна', givenName: 'Анна', phone: '+79001112233' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00. Записать?'));
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233' } });
    expect(deps.identity.resolveClient).toHaveBeenCalledWith(1, '79001112233');
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).toMatch(/ИДЕНТИФИКАЦИЯ ПАЦИЕНТА/);
    expect(sentSystem).toContain('Анна');
    expect(deps.registry.handlers.get_available_slots)
      .toHaveBeenCalledWith(1, expect.anything(), expect.objectContaining({ clientName: 'Анна', clientPhone: '79001112233' }));
  });

  test('визиты пациента из identity уходят в промпт (инцидент 2026-11-09, паспорт повторной клиентке)', async () => {
    const deps = makeDeps({ identity: { resolveClient: jest.fn(async () => ({
      id: 4180, name: 'Мазеина Анастасия Алексеевна', givenName: 'Анастасия', phone: '+79082417232',
      visits: 2, lastVisitAt: new Date('2026-06-08T08:40:00Z') })) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Перенесла на 13:00.'));
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79082417232' } });
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).toContain('состоявшихся визитов: 2, последний — 8 июня 2026 г.');
  });

  test('в промпт уходит только ЛИЧНОЕ имя, в запись — ФИО целиком', async () => {
    // Инцидент 2026-08-04: пациентке «Вихарева Мария Андреевна» Мила написала
    // «Мария Андреевна, …» — в промпт уходило ФИО из карточки целиком.
    const deps = makeDeps({ identity: { resolveClient: jest.fn(async () => (
      { id: 5, name: 'Вихарева Мария Андреевна', givenName: 'Мария', phone: '+79133850883' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00. Записать?'));
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79133850883' } });
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).toContain('Мария');
    expect(sentSystem).not.toContain('Андреевна');
    expect(sentSystem).not.toContain('Вихарева');
    // В карточку записи YClients уходит полное ФИО — там оно и нужно.
    expect(deps.registry.handlers.get_available_slots)
      .toHaveBeenCalledWith(1, expect.anything(),
        expect.objectContaining({ clientName: 'Вихарева Мария Андреевна' }));
  });

  test('имя из карточки не распознано (телефон вместо имени) → ветка «имени не знаем»', async () => {
    const deps = makeDeps({ identity: { resolveClient: jest.fn(async () => (
      { id: 6, name: '79265303607', givenName: null, phone: '+79265303607' })) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79265303607' } });
    expect(deps.provider.createMessage.mock.calls[0][0].system)
      .toMatch(/как могу к вам обращаться/i);
  });

  test('резолвинг клиента упал (нет БД) → ход не падает, работаем без имени', async () => {
    const deps = makeDeps({ identity: { resolveClient: jest.fn(async () => { throw new Error('no db'); }) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    const out = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233' } });
    expect(out.replies).toEqual(['Здравствуйте!']);
  });

  test('канал без номера → resolveClient не зовётся, промпт просит уточнить имя как у нового', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps });   // ctx без phone
    expect(deps.identity.resolveClient).not.toHaveBeenCalled();
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).toMatch(/как.*обращаться/i);
  });

  test('обычный диалог (bot, без escalated_reason) → блока анти-ре-эскалации НЕТ', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps });
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).not.toMatch(/ВЕРНУЛ ТЕБЕ АДМИНИСТРАТОР/i);
  });

  test('новое входящее во время прогона без side-effect → черновик выброшен, перегенерация', async () => {
    let calls = 0;
    const deps = makeDeps({ history: { hasIncomingAfter: jest.fn(async () => (++calls === 1)) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('ответ про маникюр'))
      .mockResolvedValueOnce(textResp('ответ про педикюр'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['ответ про педикюр']);
    expect(deps.history.loadTranscript).toHaveBeenCalledTimes(2);
  });

  test('защитный лимит итераций: бесконечный tool_call не зацикливается', async () => {
    const deps = makeDeps();
    // Аргументы РАЗНЫЕ на каждой итерации: одинаковые обрывает более ранний
    // guard залипания (MAX_IDLE_ITERS), и тест мерил бы уже не лимит итераций.
    let n = 0;
    deps.provider.createMessage.mockImplementation(async () => toolResp(
      'get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: `2026-07-${20 + (n++)}` }));
    await orchestrator.runDialog(1, 'k', { deps });
    // MAX_ITERS вызовов в цикле + 1 добивочный без инструментов (реплик-то нет).
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(orchestrator.MAX_ITERS + 1);
  });

  // Инцидент 2026-08-05: диалог, возобновлённый через неделю, был неотличим от
  // продолжающегося, и Мила не поздоровалась.
  test('транскрипт грузится с метками времени, граница переписки уходит в промпт', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '[05.08 08:47] доброе утро' }],
          watermark: 100,
          session: { newSession: true, gapText: '7 дней' },
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! 🤍'));
    await orchestrator.runDialog(1, 'k', { deps });

    expect(deps.history.loadTranscript.mock.calls[0][2]).toMatchObject({ withTime: true });
    const { system } = deps.provider.createMessage.mock.calls[0][0];
    expect(system).toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
    expect(system).toContain('7 дней назад');
  });

  test('без границы переписки блока в промпте нет', async () => {
    const deps = makeDeps();   // дефолтный loadTranscript отдаёт транскрипт без session
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Есть окошко в 18:30'));
    await orchestrator.runDialog(1, 'k', { deps });
    // withTime безусловен: промпт ВСЕГДА описывает формат метки [дд.мм чч:мм],
    // и транскрипт без меток сделал бы это описание ложью.
    expect(deps.history.loadTranscript.mock.calls[0][2]).toMatchObject({ withTime: true });
    const { system } = deps.provider.createMessage.mock.calls[0][0];
    expect(system).not.toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
  });

  test('при новой переписке приветствие не считается повтором (reply-guard молчит)', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [
            { role: 'assistant', content: '[29.07 09:44] Записала вас на 29 июля' },
            { role: 'user', content: '[05.08 08:47] доброе утро' },
          ],
          watermark: 100,
          session: { newSession: true, gapText: '7 дней' },
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Чем могу помочь?'));
    await orchestrator.runDialog(1, 'k', { deps });
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('repeat_greeting');
  });

  test('внутри одной переписки повторное приветствие всё ещё ловится reply-guard', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [
            { role: 'assistant', content: '[05.08 08:40] Здравствуйте! Я Мила' },
            { role: 'user', content: '[05.08 08:47] хочу записаться' },
          ],
          watermark: 100,
          session: { newSession: false, gapText: null },
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Чем могу помочь?'));
    await orchestrator.runDialog(1, 'k', { deps });
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('repeat_greeting');
  });

  // Инцидент 2026-08-06 (79165370505): первое в истории обращение, Мила
  // ответила по делу без приветствия и без представления. Признак первого
  // обращения детерминированный: в транскрипте нет НИ ОДНОЙ своей реплики
  // (ловит свежую pending-отправку) И в БД нет ни одного исходящего за всю
  // историю диалога (ловит всё, что не влезло в окно LIMIT 20).
  test('первое обращение → блок ПЕРВОЕ ОБРАЩЕНИЕ в промпте', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '[06.08 08:27] Доброе утро! Можете записать меня?' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Я Мила'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.history.hasEverAnswered).toHaveBeenCalledWith(1, 'k');
    expect(deps.provider.createMessage.mock.calls[0][0].system).toContain('ПЕРВОЕ ОБРАЩЕНИЕ');
  });

  test('мы уже отвечали в этом диалоге → блока нет', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '[06.08 08:27] я снова к вам' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => true),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Конечно, слушаю вас'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('ПЕРВОЕ ОБРАЩЕНИЕ');
  });

  // Своя реплика в транскрипте — вопрос закрыт без похода в БД: лишний запрос
  // на КАЖДОМ ходу живого диалога не нужен.
  test('своя реплика в транскрипте → в БД не ходим и блока нет', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [
            { role: 'assistant', content: '[06.08 08:28] Есть 16:00' },
            { role: 'user', content: '[06.08 08:29] да' },
          ],
          watermark: 100,
          session: { newSession: false, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Записала вас'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.history.hasEverAnswered).not.toHaveBeenCalled();
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('ПЕРВОЕ ОБРАЩЕНИЕ');
  });

  // Признак первого обращения — новый запрос в БД на пути, который до него
  // работал. Сбой не должен ронять ход: без блока Мила отвечает как раньше,
  // а с исключением пациент не получил бы вообще ничего.
  test('сбой проверки первого обращения не роняет ход (fail-open, блока нет)', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Доброе утро!' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => { throw new Error('db down'); }),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Чем помочь?'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['Здравствуйте! Чем помочь?']);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('ПЕРВОЕ ОБРАЩЕНИЕ');
  });

  // Промпт-блока мало: на живом пробнике ветка известного пациента с отказом
  // по времени дала приветствие 1 раз из 3 (scripts/agent-greeting-probe.js).
  // Дописываем детерминированно — как блок актуальных записей бьёт память.
  test('первое обращение без приветствия → приветствие дописывается к реплике', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Доброе утро! Запишите меня на 12.08 в 16:00' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
      },
      identity: { resolveClient: jest.fn(async () => ({ id: 1, name: 'Тестова Юлия', givenName: 'Юлия', phone: '79165370505' })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('К сожалению, 16:00 занято — есть 18:30.'));
    const out = await orchestrator.runDialog(1, 'k', {
      deps, salonName: 'PERI CLINIC', ctx: { phone: '79165370505' },
    });
    expect(out.replies[0]).toBe(
      'Здравствуйте, Юлия!🤍\nЭто Мила, виртуальный администратор PERI CLINIC.\n\n'
      + 'К сожалению, 16:00 занято — есть 18:30.');
  });

  test('первое обращение С приветствием от модели → реплика не трогается', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Доброе утро!' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Я Мила. Чем помочь?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies).toEqual(['Здравствуйте! Я Мила. Чем помочь?']);
  });

  test('не первое обращение → приветствие не дописывается', async () => {
    const deps = makeDeps();   // hasEverAnswered → true
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Есть окошко в 18:30'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies).toEqual(['Есть окошко в 18:30']);
  });

  test('первое обращение без приветствия в ответе → reply-guard пишет missing_greeting', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '[06.08 08:27] Доброе утро! Можете записать меня?' }],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(
      textResp('Да, на 12 августа есть свободное время. Записать вас?'));
    await orchestrator.runDialog(1, 'k', { deps });
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('missing_greeting');
  });

  test('newSession без измеренного разрыва: приветствие всё ещё считается повтором', async () => {
    // Без gapText блок «НАЧАЛО НОВОЙ ПЕРЕПИСКИ» не рендерится (system-prompt.js),
    // то есть приветствие промптом НЕ предписано — глушить guard не за что.
    mockLogger.warn.mockClear();
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [
            { role: 'assistant', content: '[05.08 08:40] Здравствуйте! Я Мила' },
            { role: 'user', content: '[05.08 08:47] хочу записаться' },
          ],
          watermark: 100,
          session: { newSession: true, gapText: null },
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Чем могу помочь?'));
    await orchestrator.runDialog(1, 'k', { deps });
    const sentSystem = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sentSystem).not.toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('repeat_greeting');
  });

  // Метка времени реплики — не предложенное пациенту время: reply-guard иначе
  // считал бы разрешённым любое время отправки сообщения.
  test('время из метки транскрипта не становится разрешённым для reply-guard', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '[05.08 08:47] хочу записаться' }],
          watermark: 100,
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Могу предложить 08:47'));
    await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-05', now: '07:00' });
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('unknown_time');
  });

  // Метка стоит в начале каждой ассистентской реплики транскрипта и работает
  // как образец: промпт-запрета «не пиши её» недостаточно.
  test('метку времени из ответа модели пациент не получает', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(
      textResp('[05.08 09:12] Здравствуйте! Есть окошко в 18:30'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['Здравствуйте! Есть окошко в 18:30']);
  });

  test('обычная реплика проходит без изменений', async () => {
    const deps = makeDeps();
    const text = 'Здравствуйте!\nПодскажите, на какой день удобно?';
    deps.provider.createMessage.mockResolvedValueOnce(textResp(text));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual([text]);
  });

  // Ради этого сборка промпта и перенесена внутрь цикла: граница переписки
  // известна только после загрузки транскрипта, и на второй попытке она своя.
  test('перегенерация пересобирает промпт со свежей границей переписки', async () => {
    let loads = 0;
    let checks = 0;
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => (++loads === 1
          ? { messages: [{ role: 'user', content: 'привет' }], watermark: 100,
            session: { newSession: false, gapText: null } }
          : { messages: [{ role: 'user', content: 'привет' }], watermark: 101,
            session: { newSession: true, gapText: '7 дней' } })),
        hasIncomingAfter: jest.fn(async () => (++checks === 1)),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('ответ про маникюр'))
      .mockResolvedValueOnce(textResp('ответ про педикюр'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
    expect(deps.provider.createMessage.mock.calls[1][0].system).toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
  });
});

// ── Логирование вызовов инструментов (Task 13: «в логах виден вызов book_chain») ──
describe('логирование tool-вызовов', () => {
  beforeEach(() => { mockLogger.info.mockClear(); mockLogger.warn.mockClear(); mockLogger.error.mockClear(); });

  test('успешный вызов инструмента логируется через logger.info: имя, длительность, префикс диалога', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00.'));
    await orchestrator.runDialog(1, 'k', { deps });
    const call = mockLogger.info.mock.calls.find(([msg]) => msg.includes('tool get_available_slots'));
    expect(call).toBeTruthy();
    expect(call[0]).toMatch(/^dialog k: tool get_available_slots\(.+\) \d+ms ok/);
  });

  // Разбор инцидента 2026-07-31 упёрся в отсутствие аргументов в логе: по нему
  // нельзя было понять, с какой услугой модель спрашивала слоты.
  test('лог вызова содержит аргументы инструмента (для разбора инцидентов)', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1914276, service_yc_id: 9536496, date: '2026-08-04' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00.'));
    await orchestrator.runDialog(1, 'k', { deps });
    const call = mockLogger.info.mock.calls.find(([msg]) => msg.includes('tool get_available_slots'));
    expect(call[0]).toContain('staff_yc_id=1914276');
    expect(call[0]).toContain('service_yc_id=9536496');
    expect(call[0]).toContain('date=2026-08-04');
  });

  test('успешная запись логирует record_id, но НЕ телефон клиента (PII)', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking',
        { staff_yc_id: 1, service_yc_id: 2, datetime: '2026-07-30T10:30:00+03:00', client_phone: '79001234567' }))
      .mockResolvedValueOnce(textResp('Готово ✅'));
    await orchestrator.runDialog(1, 'k', { deps });
    const call = mockLogger.info.mock.calls.find(([msg]) => msg.includes('tool create_booking'));
    expect(call).toBeTruthy();
    expect(call[0]).toContain('record_id=999');
    expect(call[0]).not.toContain('79001234567');
  });

  test('провалившийся инструмент (исключение) — старое logger.error не задваивается новым logger.info', async () => {
    const deps = makeDeps({
      handlers: { get_available_slots: jest.fn(async () => { throw new Error('boom'); }) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Секундочку 🤍'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    expect(mockLogger.info.mock.calls.some(([msg]) => msg.includes('tool get_available_slots'))).toBe(false);
  });

  test('лог не превышает разумную длину (нет дампа всего результата)', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: Array.from({ length: 200 }, (_, i) => ({ time: `${String(i % 24).padStart(2, '0')}:00`, extra: 'x'.repeat(50) })),
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Есть окошки.'));
    await orchestrator.runDialog(1, 'k', { deps });
    const call = mockLogger.info.mock.calls.find(([msg]) => msg.includes('tool get_available_slots'));
    expect(call).toBeTruthy();
    expect(call[0].length).toBeLessThan(300);
  });
});

// ── Регресс: немой ход (инцидент 2026-07-19, диалог 79200255591) ──
// Flash Lite отдаёт tool_calls с пустым content. Мультизапрос (2 услуги × 2 пациента)
// упёрся в MAX_ITERS=6, цикл вышел с replies=[] — клиент не получил НИЧЕГО.
describe('исчерпание лимита tool-итераций', () => {
  test('7 подряд tool-итераций укладываются в лимит и дают ответ', async () => {
    const deps = makeDeps();
    // Даты РАЗНЫЕ: одинаковые аргументы — это залипание, его обрывает
    // MAX_IDLE_ITERS, а тут проверяется длинная ОСМЫСЛЕННАЯ серия вызовов.
    for (let i = 0; i < 7; i++) {
      deps.provider.createMessage.mockResolvedValueOnce(
        toolResp('get_available_slots', { date: `2026-07-2${i}` }, `c${i}`));
    }
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Свободно в 16:00 или 18:30.'));

    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-19' });

    expect(out.replies).toEqual(['Свободно в 16:00 или 18:30.']);
    expect(out.exhausted).toBeFalsy();
  });

  test('лимит исчерпан без единой реплики → добивочный вызов БЕЗ инструментов даёт ответ', async () => {
    // Времена ответа — из выдачи инструмента: иначе цикл линта (2026-09-19) счёл бы
    // их выдумкой и подменил бы реплику запасным текстом.
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => ({ slots: [{ time: '16:00' }, { time: '18:30' }] })) } });
    deps.provider.createMessage.mockImplementation(async ({ tools }) => {
      if (!tools || tools.length === 0) return textResp('Завтра есть окошки в 16:00 и 18:30.');
      return toolResp('get_available_slots', { date: '2026-07-20' });
    });

    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-19' });

    expect(out.replies).toEqual(['Завтра есть окошки в 16:00 и 18:30.']);
    expect(out.exhausted).toBe(true);
    // Добивочный вызов идёт с пустым списком инструментов — модель обязана ответить прозой.
    const lastArgs = deps.provider.createMessage.mock.calls.at(-1)[0];
    expect(lastArgs.tools).toEqual([]);
  });

  test('даже добивочный вызов молчит → ход помечен exhausted, реплик нет', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockImplementation(async ({ tools }) => {
      if (!tools || tools.length === 0) return textResp('');
      return toolResp('get_available_slots', { date: '2026-07-20' });
    });

    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-19' });

    expect(out.replies).toEqual([]);
    expect(out.exhausted).toBe(true);
  });

  test('промежуточный нарратив на tool-ходах НЕ идёт клиенту → добивочный вызов даёт реальный ответ', async () => {
    // Раньше филлер «Секунду, уточняю…» на каждом tool-ходе считался репликой и
    // спамил клиента. Теперь пациенту уходит ТОЛЬКО финальная реплика (ход без
    // инструментов); филлер отбрасывается, и добивочный вызов даёт нормальный ответ.
    // Время в реплике — из выдачи инструмента (дефолтный хендлер отдаёт 10:00):
    // с 10.08.2026 выдуманное время требует корректирующего довызова, и фикстура
    // с «16:00 и 18:30» мерила бы уже не нарратив, а срабатывание guard'а.
    const deps = makeDeps();
    // Дата у каждого вызова своя — иначе серию оборвёт guard залипания
    // (MAX_IDLE_ITERS), и до лимита итераций дело не дойдёт.
    let n = 0;
    deps.provider.createMessage.mockImplementation(async ({ tools }) => {
      if (!tools || tools.length === 0) return textResp('Завтра свободно в 10:00.');
      return toolResp('get_available_slots', { date: `2026-07-${20 + (n++)}` }, 'c1', 'Секунду, уточняю…');
    });

    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-19' });

    expect(out.replies).toEqual(['Завтра свободно в 10:00.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(orchestrator.MAX_ITERS + 1);
  });
});

// Инцидент 2026-07-24: create_booking успешно создал запись, но следующий вызов
// LLM (за подтверждающей фразой) упал 421 → диалог ушёл на оператора при УЖЕ
// созданной брони. Если запись сделана, а провайдер потом падает — не роняем ход,
// а отдаём детерминированное подтверждение (без LLM) и НЕ эскалируем.
describe('runDialog — деградация после успешной записи', () => {
  test('провайдер падает ПОСЛЕ успешного create_booking → детерминированное подтверждение, без эскалации', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking',
        { staff_yc_id: 1, service_yc_id: 2, datetime: '2026-07-27T19:30:00+03:00', client_name: 'Ирина' }))
      .mockRejectedValueOnce(Object.assign(new Error('421 отсутствует поле usage'), { status: 421 }));

    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-24' });

    expect(out.degradedAfterWrite).toBe(true);
    expect(out.escalated).toBe(false);
    expect(out.sideEffect).toBe(true);
    expect(out.replies).toHaveLength(1);
    expect(out.replies[0]).toMatch(/Ирина/);
    expect(out.replies[0]).toMatch(/27 июля/);
    expect(out.replies[0]).toMatch(/19:30/);
  });

  test('провайдер падает БЕЗ успешной записи → исключение пробрасывается (эскалация как раньше)', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    await expect(orchestrator.runDialog(1, 'k', { deps, today: '2026-07-24' })).rejects.toThrow('boom');
  });
});

// ── reply-guard в оркестраторе (инцидент 2026-07-28: выдуманное 14:00; утечка
// внутренней кухни правила 9). Жёсткие нарушения → один корректирующий довызов,
// время/стиль → только лог (меряем шум неделю). ──
describe('reply-guard в оркестраторе (2026-07-29)', () => {
  test('жёсткое нарушение (слово-табу) → один корректирующий довызов, отдаётся переписанная реплика', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Посмотрела в нашем прайсе, чистка 6500 ₽'))
      .mockResolvedValueOnce(textResp('Чистка лица стоит 6500 ₽'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-29', now: '09:00' });
    expect(out.replies).toEqual(['Чистка лица стоит 6500 ₽']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    // Корректирующий довызов — без инструментов.
    const fixArgs = deps.provider.createMessage.mock.calls[1][0];
    expect(fixArgs.tools).toEqual([]);
  });

  test('переписанная реплика всё ещё грязная → второй довызов; грязная и после него — отдаём как есть', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('В нашем прайсе чистка 6500'))
      .mockResolvedValueOnce(textResp('Смотрю прайс — 6500'))
      .mockResolvedValueOnce(textResp('По прайсу — 6500'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-29', now: '09:00' });
    // Слово-табу — не выдумка о времени: запасной текст не подставляется,
    // доставляется последняя переписанная реплика (2026-09-19: довызовов до двух).
    expect(out.replies).toEqual(['По прайсу — 6500']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
  });

  test('корректирующий довызов упал → отдаём исходную реплику как есть (без throw)', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Посмотрела в нашем прайсе, чистка 6500 ₽'))
      .mockRejectedValueOnce(new Error('421 boom'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-29', now: '09:00' });
    expect(out.replies).toEqual(['Посмотрела в нашем прайсе, чистка 6500 ₽']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  // 10.08.2026: unknown_time переведён из лога в жёсткие. Инцидент 79166524647 —
  // «на вторник, 18 августа, есть время в 12:00 и 14:30» на дату, которую тул в
  // тот ход вообще не спрашивали. Замер по проду: за весь лог (91 ход) проверка
  // сработала дважды, и оба раза на выдуманном времени — ложных не было.
  test('unknown_time → корректирующий довызов, отдаётся переписанная реплика', async () => {
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => ({ slots: [{ time: '14:30' }] })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-07-30' }))
      .mockResolvedValueOnce(textResp('могу предложить 15:00'))
      .mockResolvedValueOnce(textResp('свободно только в 14:30'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-29', now: '09:00' });
    expect(out.replies).toEqual(['свободно только в 14:30']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    // Инструкция довызова обязана говорить ПРО ВРЕМЯ: прежний текст про
    // «внутренние термины и идентификаторы» на выдуманном времени бессмыслен —
    // модель не поймёт, что именно переписывать.
    const fixMsg = deps.provider.createMessage.mock.calls[2][0].messages.slice(-1)[0].content;
    expect(fixMsg).toMatch(/врем/i);
    expect(fixMsg).toContain('15:00');
  });

  test('время, названное клиентом в истории, не считается unknown_time', async () => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: 'хочу на 15:00' }], watermark: 100 })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Хорошо, 15:00 вам подходит?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-29', now: '09:00' });
    expect(out.replies).toEqual(['Хорошо, 15:00 вам подходит?']);
    // Нет ретрая: только исходный вызов.
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });
});

// ── Инцидент 2026-08-10 (79166524647): окна чужого мастера выданы за окна
// запрошенного. У Гаджиевой Пери отпуск — get_available_slots вернул пустые
// slots и alternative_staff с окнами Астемира Боташева, а Мила написала «у
// главного врача Пери Исамудиновны … есть окошки в 11:00 и 15:30». Времена
// Астемира лежали в allowedTimes, поэтому старая проверка молчала. ──
describe('reply-guard: чужое время приписано запрошенному мастеру (2026-08-10)', () => {
  const VACANT = {
    slots: [], staff_name: 'Гаджиева Пери', staff_not_working: true,
    alternative_staff: [{ staff_yc_id: 5708379, name: 'Астемир Боташев', slots: [{ time: '11:00' }, { time: '15:30' }], offer_slots: [{ time: '17:30' }] }],
  };
  const slotsCall = () => toolResp('get_available_slots', { staff_yc_id: 1910274, service_yc_id: 900, date: '2026-08-17' });

  test('назван только мастер без окон → корректирующий довызов с его именем', async () => {
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => VACANT) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(slotsCall())
      .mockResolvedValueOnce(textResp('У Пери Исамудиновны есть окошки в 11:00 и 15:30.'))
      .mockResolvedValueOnce(textResp('У Пери в этот день приёма нет, но записать можно к Астемиру на 17:30.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-10', now: '09:00' });
    expect(out.replies).toEqual(['У Пери в этот день приёма нет, но записать можно к Астемиру на 17:30.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    const fixMsg = deps.provider.createMessage.mock.calls[2][0].messages.slice(-1)[0].content;
    expect(fixMsg).toContain('Гаджиева Пери');
  });

  test('назван владелец окон → довызова нет, реплика уходит как есть', async () => {
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => VACANT) } });
    const good = 'У Пери в этот день приёма нет. Эту процедуру ведёт и Астемир Боташев — у него свободно в 11:00.';
    deps.provider.createMessage
      .mockResolvedValueOnce(slotsCall())
      .mockResolvedValueOnce(textResp(good));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-10', now: '09:00' });
    expect(out.replies).toEqual([good]);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  // Мастер с окнами в «пустые» попасть не должен: иначе честный ответ «у
  // Астемира свободно в 11:00» сам себя объявит нарушением.
  test('у запрошенного мастера окна ЕСТЬ → проверка молчит', async () => {
    const deps = makeDeps({
      handlers: { get_available_slots: jest.fn(async () => ({
        slots: [{ time: '11:00' }], offer_slots: [{ time: '11:00' }], staff_name: 'Гаджиева Пери',
      })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(slotsCall())
      .mockResolvedValueOnce(textResp('У Пери свободно в 11:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-10', now: '09:00' });
    expect(out.replies).toEqual(['У Пери свободно в 11:00.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  // Тот же водораздел, что у staff_options: мастер без окон в ветке выбора
  // специалиста — такой же «пустой», его имя тоже нельзя клеить к чужому времени.
  test('staff_options: мастер без окон в выдаче тоже считается пустым', async () => {
    const deps = makeDeps({
      handlers: { get_available_slots: jest.fn(async () => ({
        staff_options: [
          { staff_yc_id: 1910274, name: 'Гаджиева Пери', slots: [], offer_slots: [] },
          { staff_yc_id: 5708379, name: 'Астемир Боташев', slots: [{ time: '11:00' }], offer_slots: [{ time: '11:00' }] },
        ],
      })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { service_yc_id: 900, date: '2026-08-17' }))
      .mockResolvedValueOnce(textResp('У Гаджиевой Пери свободно в 11:00.'))
      .mockResolvedValueOnce(textResp('Свободное время в 11:00 есть у Астемира Боташева.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-10', now: '09:00' });
    expect(out.replies).toEqual(['Свободное время в 11:00 есть у Астемира Боташева.']);
  });
});

// ── Свободное время без проверки инструментом (инцидент 2026-09-15, 79775546186) ──
// Ночью пациентка спросила, верна ли её запись на 12:15 (устно обещанная живым
// администратором тремя днями раньше). Мила ответила «есть свободное окошко на
// 12:15» БЕЗ единого вызова get_available_slots — allowedTimes у старой
// проверки легализовал бы «12:15», потому что оно уже звучало в истории чата.
// verifiedTimes сверяется только с фактами ЭТОГО хода, поэтому такую реплику
// теперь ловит unverified_offer.
describe('reply-guard: свободное время без проверки инструментом (2026-09-15)', () => {
  test('ноль вызовов инструментов, время предложено как свободное → корректирующий довызов', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp(
        'У главного врача Пери Исамудиновны как раз есть свободное окошко на 12:15. Давайте я запишу вас?'))
      .mockResolvedValueOnce(textResp(
        'Подскажите, пожалуйста, на какое время вам удобно — сейчас проверю свободные слоты.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-15', now: '00:10' });
    expect(out.replies).toEqual([
      'Подскажите, пожалуйста, на какое время вам удобно — сейчас проверю свободные слоты.',
    ]);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fixMsg = deps.provider.createMessage.mock.calls[1][0].messages.slice(-1)[0].content;
    expect(fixMsg).toContain('12:15');
    expect(fixMsg).toMatch(/подтвержд/i);
    expect(deps.provider.createMessage.mock.calls[1][0].tools).toEqual([]);
  });

  test('то же время подтверждено вызовом инструмента в этом ходе → нарушения нет', async () => {
    const deps = makeDeps({
      handlers: { get_available_slots: jest.fn(async () => ({
        slots: [{ time: '12:15' }], offer_slots: [{ time: '12:15' }],
      })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-09-15' }))
      .mockResolvedValueOnce(textResp('Есть свободное окошко на 12:15. Записать вас?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-15', now: '00:10' });
    expect(out.replies).toEqual(['Есть свободное окошко на 12:15. Записать вас?']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });
});

// ── Придуманная причина отказа в записи (тот же инцидент, вторая половина) ──
// create_booking упал с «время недоступно, причина неизвестна» и явным запретом
// утверждать «слот только что заняли». Через 4 минуты, БЕЗ повторного вызова
// инструмента, Мила всё равно написала «пока мы вели переписку… уже заняли».
describe('reply-guard: придуманная причина отказа (2026-09-15)', () => {
  test('«пока мы вели переписку… заняли» без нового вызова инструмента → корректирующий довызов', async () => {
    // Как в инциденте: create_booking упал ходом раньше (свежая строка журнала) —
    // «это время недоступно» в исправленной реплике подкреплено этим провалом.
    const stub = makeToolEventsStub();
    stub.mod.loadRecent = jest.fn(async () => [{
      tool: 'create_booking', input: { datetime: '2026-09-15T12:15:00+03:00' },
      result: { created: false, error: 'Выбранное время недоступно' }, is_error: true, delivered: true, age_ms: 4 * 60 * 1000,
    }]);
    const deps = makeDeps({ toolEvents: stub });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp(
        'Елена, я понимаю ваше желание попасть именно в это время. К сожалению, ' +
        'пока мы вели переписку, окошко на 12:15 уже заняли.'))
      .mockResolvedValueOnce(textResp(
        'К сожалению, это время уже недоступно. Могу предложить другое — на какое время вам посмотреть?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-15', now: '00:17' });
    expect(out.replies).toEqual([
      'К сожалению, это время уже недоступно. Могу предложить другое — на какое время вам посмотреть?',
    ]);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fixMsg = deps.provider.createMessage.mock.calls[1][0].messages.slice(-1)[0].content;
    expect(fixMsg).toMatch(/причин/i);
  });

  // Точное воспроизведение боевого хода 14962: create_booking падает с
  // offer_slots, ответ нейтральный («то окошко уже занято» + офер ИЗ offer_slots)
  // — без единой выдуманной причины. Не должен ловиться ни unverified_offer
  // (клауза-скоуп), ни fabricated_unavailability_reason.
  test('провал create_booking, нейтральный ответ с offer_slots — нарушения нет', async () => {
    const deps = makeDeps({
      // «12:15» уже фигурировало в переписке (как в бою — пациентка сама
      // называла это время), поэтому unknown_time его не тронет: тест
      // изолированно проверяет ИМЕННО новые unverified_offer/fabricated_reason.
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Запишите меня, пожалуйста, на 15 сентября в 12.15' }],
        watermark: 100,
      })) },
      handlers: {
        create_booking: jest.fn(async () => ({
          created: false,
          error: 'Записать на это время не удалось. Причина неизвестна — не выдумывай её.',
          offer_slots: [{ time: '13:30' }, { time: '17:30' }],
          slot_unavailable: true,
        })),
      },
    });
    const reply = 'Елена, да, я вижу эту переписку. К сожалению, то окошко на 12:15 уже занято.\n\n' +
      'Но у Пери Исамудиновны сегодня есть время на 13:30 или 17:30. Записать вас на одно из этих времён?';
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking',
        { staff_yc_id: 1910274, service_yc_id: 15394054, datetime: '2026-09-15T12:15:00+03:00' }))
      .mockResolvedValueOnce(textResp(reply));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-15', now: '00:12' });
    expect(out.replies).toEqual([reply]);
    // Ровно 2 вызова провайдера: без корректирующего довызова reply-guard'а.
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });
});

// ── Плотная запись (§8 docs/superpowers/specs/2026-08-06-agent-slot-density-design.md):
// модель называет время из полного slots МИМО подобранного offer_slots — только
// лог (offer_bypass), никакого корректирующего довызова. ──
describe('reply-guard: offer_bypass (плотная запись, только лог)', () => {
  beforeEach(() => { mockLogger.warn.mockClear(); });

  test('время из slots, но НЕ из offer_slots и НЕ названное пациентом → лог offer_bypass, реплика доставлена как есть', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '15:00' }],
          offer_slots: [{ time: '14:00' }],
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Могу предложить 15:00'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    // Реплика доставлена как есть, без корректирующего довызова: 1 tool-итерация + 1 финал = 2 вызова.
    expect(out.replies).toEqual(['Могу предложить 15:00']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('offer_bypass');
    expect(guardLogs.join(' ')).toContain('15:00');
  });

  // Свободный день (правка 07.08): времени в ответе быть не должно ВООБЩЕ — только
  // вопрос о половине дня. Тоже лишь метрика: реплику не глушим, иначе повторим
  // дефект анти-ложь-guard'а 04.08 на честном подтверждении времени пациента.
  test('free_day, а модель назвала время → лог free_day_time, реплика доставлена', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '11:30' }],
          offer_slots: [], free_day: true,
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Могу записать на 11:00'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toEqual(['Могу записать на 11:00']);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).toContain('free_day_time');
  });

  test('free_day и вопрос про половину дня без времени → лога нет', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '11:30' }],
          offer_slots: [], free_day: true,
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Свободное время есть в течение дня. В какой половине дня вам удобнее?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toHaveLength(1);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('free_day_time');
  });

  test('время из offer_slots — не offer_bypass', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '14:00' }],
          offer_slots: [{ time: '14:00' }],
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Могу предложить 14:00'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toEqual(['Могу предложить 14:00']);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('offer_bypass');
  });

  test('пациент сам назвал время вне offer_slots — подтверждение НЕ offer_bypass', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '15:00' }],
          offer_slots: [{ time: '14:00' }],
        })),
      },
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'а можно на 15:00?' }], watermark: 100,
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Хорошо, 15:00 вам подходит?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toEqual(['Хорошо, 15:00 вам подходит?']);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('offer_bypass');
  });

  test('offer_slots за ход не было вовсе — проверка выключена, время из slots не логируется как offer_bypass', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({ slots: [{ time: '11:00' }, { time: '15:00' }] })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Могу предложить 15:00'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toEqual(['Могу предложить 15:00']);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('offer_bypass');
  });

  // Второе разрешение правила «КАКОЕ ВРЕМЯ ПРЕДЛАГАТЬ ПЕРВЫМ»: пациент попросил
  // время СЛОВАМИ («а можно пораньше?»), без цифр — самый частый разговорный
  // паттерн. Без patientAskedOtherTime такой ход систематически ловился бы как
  // offer_bypass, хотя ответ полностью соответствует правилу.
  test('пациент попросил пораньше СЛОВАМИ → offer_bypass не пишется', async () => {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({
          slots: [{ time: '11:00' }, { time: '15:00' }],
          offer_slots: [{ time: '14:00' }],
        })),
      },
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'а можно пораньше?' }], watermark: 100,
        })),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 1, date: '2026-08-07' }))
      .mockResolvedValueOnce(textResp('Тогда 11:00, подойдёт?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-08-06', now: '09:00' });
    expect(out.replies).toEqual(['Тогда 11:00, подойдёт?']);
    const guardLogs = mockLogger.warn.mock.calls.filter(([msg]) => String(msg).includes('reply-guard'));
    expect(guardLogs.join(' ')).not.toContain('offer_bypass');
  });
});

describe('AGENT_CATALOG_IN_PROMPT', () => {
  test('флаг + блок собрался → каталог в system, реестр catalogMode (без list_services)', async () => {
    const deps = makeDeps();
    deps.registry = undefined;                          // пусть оркестратор выберет сам
    deps.config = { AGENT_CATALOG_IN_PROMPT: true };
    deps.catalogBlock = { buildSafe: jest.fn(async () => 'КАТАЛОГ УСЛУГ КЛИНИКИ (…):\n7|Ботокс|60|5000||55') };
    deps.provider.createMessage.mockResolvedValue({ text: 'Здравствуйте!', toolCalls: [], assistantMsg: { role: 'assistant', content: 'Здравствуйте!' } });

    await orchestrator.runDialog(1, 'dlg', { deps });

    expect(deps.catalogBlock.buildSafe).toHaveBeenCalledWith(1);
    const call = deps.provider.createMessage.mock.calls[0][0];
    expect(call.system).toContain('КАТАЛОГ УСЛУГ КЛИНИКИ');
    expect(call.system).toContain('ИСТОЧНИК КАТАЛОГА УСЛУГ');
    const names = call.tools.map(t => t.name);
    expect(names).not.toContain('list_services');
    expect(names).toContain('get_service_masters');
  });

  test('флаг есть, но блок не собрался (null) → штатный legacy: list_services в схемах, каталога в system нет', async () => {
    const deps = makeDeps();
    deps.registry = undefined;
    deps.config = { AGENT_CATALOG_IN_PROMPT: true };
    deps.catalogBlock = { buildSafe: jest.fn(async () => null) };
    deps.provider.createMessage.mockResolvedValue({ text: 'Здравствуйте!', toolCalls: [], assistantMsg: { role: 'assistant', content: 'Здравствуйте!' } });

    await orchestrator.runDialog(1, 'dlg', { deps });

    const call = deps.provider.createMessage.mock.calls[0][0];
    expect(call.system).not.toContain('КАТАЛОГ УСЛУГ КЛИНИКИ');
    expect(call.tools.map(t => t.name)).toContain('list_services');
  });

  test('флаг выключен → buildSafe даже не зовётся', async () => {
    const deps = makeDeps();
    deps.config = { AGENT_CATALOG_IN_PROMPT: false };
    deps.catalogBlock = { buildSafe: jest.fn() };
    deps.provider.createMessage.mockResolvedValue({ text: 'Здравствуйте!', toolCalls: [], assistantMsg: { role: 'assistant', content: 'Здравствуйте!' } });

    await orchestrator.runDialog(1, 'dlg', { deps });

    expect(deps.catalogBlock.buildSafe).not.toHaveBeenCalled();
  });

  test('buildSafe бросает исключение → ход не падает, legacy: list_services в схемах, каталога в system нет', async () => {
    const deps = makeDeps();
    deps.registry = undefined;
    deps.config = { AGENT_CATALOG_IN_PROMPT: true };
    deps.catalogBlock = { buildSafe: jest.fn(async () => { throw new Error('boom'); }) };
    deps.provider.createMessage.mockResolvedValue({ text: 'Здравствуйте!', toolCalls: [], assistantMsg: { role: 'assistant', content: 'Здравствуйте!' } });

    const out = await orchestrator.runDialog(1, 'dlg', { deps });

    expect(out.replies).toEqual(['Здравствуйте!']);
    const call = deps.provider.createMessage.mock.calls[0][0];
    expect(call.system).not.toContain('КАТАЛОГ УСЛУГ КЛИНИКИ');
    expect(call.tools.map(t => t.name)).toContain('list_services');
  });
});

// Модель видит option_id только в результате инструмента ТОГО хода, а транскрипт
// пересобирается из текстов сообщений — на следующем ходу («давайте первый») id
// потерян. Живые варианты подкладываем в волатильный хвост промпта.
describe('активные варианты стыковки в системном промпте', () => {
  const seqOffers = require('./services/agent/sequential-offers');
  const CHAIN = [
    { service_yc_id: 101, service_title: 'Чистка', staff_yc_id: 7, staff_name: 'Юлия',
      datetime: '2026-07-30T10:30:00+03:00', seance_length: 3600 },
    { service_yc_id: 202, service_title: 'Консультация', staff_yc_id: 12, staff_name: 'Астемир',
      datetime: '2026-07-30T12:00:00+03:00', seance_length: 1800 },
  ];

  const NOW = Date.parse('2026-07-30T09:00:00+03:00');   // до стартов CHAIN

  beforeEach(() => seqOffers._reset());
  afterEach(() => { jest.restoreAllMocks(); seqOffers._reset(); });

  test('есть живые варианты диалога → их option_id и время попали в system', async () => {
    seqOffers.remember(1, 'k', {
      o1: { chain: CHAIN, booking_mode: 'separate_records' },
      o2: { chain: [CHAIN[0]], booking_mode: 'single_record' },
    });
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Оформляю?'));

    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });

    const sys = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sys).toContain('АКТИВНЫЕ ВАРИАНТЫ СТЫКОВКИ');
    expect(sys).toContain('o1 — 30.07: 10:30 «Чистка» (Юлия) → 12:00 «Консультация» (Астемир)');
    expect(sys).toContain('o2 — 30.07: 10:30 «Чистка» (Юлия)');
  });

  test('вариантов нет → блока в промпте нет', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('АКТИВНЫЕ ВАРИАНТЫ СТЫКОВКИ');
  });

  test('варианты чужого диалога не подмешиваются', async () => {
    seqOffers.remember(1, 'other', { o1: { chain: CHAIN } });
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('АКТИВНЫЕ ВАРИАНТЫ СТЫКОВКИ');
  });

  test('протухшие варианты (часы берём из opts.nowMs) в промпт не идут', async () => {
    seqOffers.remember(1, 'k', { o1: { chain: CHAIN } }, { nowMs: 1000 });
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: 1000 + seqOffers.TTL_MS + 1 });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('АКТИВНЫЕ ВАРИАНТЫ СТЫКОВКИ');
  });

  test('старт, который уже прошёл, в промпт не попадает (часы — opts.nowMs)', async () => {
    const at = Date.parse('2026-07-30T10:45:00+03:00');           // кэш свежий, TTL ни при чём
    seqOffers.remember(1, 'k', {
      o1: { chain: [CHAIN[0]] },                                   // старт 10:30 — уже прошёл
      o2: { chain: [CHAIN[1]] },                                   // старт 12:00 — впереди
    }, { nowMs: at });
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));

    await orchestrator.runDialog(1, 'k', { deps, nowMs: at + 60 * 1000 });

    const sys = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sys).toContain('o2 — 30.07: 12:00 «Консультация» (Астемир)');
    expect(sys).not.toContain('o1 —');
  });

  test('оформленный book_chain вариант больше не рекламируется', async () => {
    seqOffers.remember(1, 'k', { o1: { chain: [CHAIN[0]] }, o2: { chain: [CHAIN[1]] } });
    seqOffers.markBooked(1, 'k', 'o1');
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));

    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });

    const sys = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sys).toContain('o2 —');
    expect(sys).not.toContain('o1 —');
  });

  test('peek упал → ход не ломается, просто без блока', async () => {
    jest.spyOn(seqOffers, 'peek').mockImplementation(() => { throw new Error('boom'); });
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));

    const out = await orchestrator.runDialog(1, 'k', { deps });

    expect(out.replies).toEqual(['Здравствуйте!']);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('АКТИВНЫЕ ВАРИАНТЫ СТЫКОВКИ');
  });
});

describe('журнал инструментов (tool-events/tool-memory)', () => {
  test('каждый tool-вызов буферизуется, попытка флашится с delivered=null, turnId в результате', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 55, service_yc_id: 7, date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Свободно 10:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    const buf = te.buffers[0];
    expect(buf.push).toHaveBeenCalledWith('get_available_slots',
      { staff_yc_id: 55, service_yc_id: 7, date: '2026-07-20' },
      { slots: [{ time: '10:00' }] }, false);
    expect(buf.flush).toHaveBeenCalledWith(null);
    expect(out.turnId).toBe('turn-1');
  });

  test('выжимка журнала уходит в системный промпт', async () => {
    const te = makeToolEventsStub();
    te.mod.loadRecent.mockResolvedValue([{ tool: 'x', age_ms: 1000 }]);
    const deps = makeDeps({
      toolEvents: te,
      toolMemory: { renderMemory: jest.fn(() => ({ lines: ['[сегодня 10:00] называла цены — «Чистка»: Юлия 5 000 ₽'], dropped: 0 })) },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('ок'));
    await orchestrator.runDialog(1, 'k', { deps });
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).toContain('ЖУРНАЛ ТВОИХ ДЕЙСТВИЙ В ПРЕДЫДУЩИХ ХОДАХ');
    expect(system).toContain('Юлия 5 000 ₽');
    // Рендереру уходят именно строки loadRecent и часы хода: без nowMs гейт
    // свежести посчитал бы все слот-выдачи устаревшими.
    expect(deps.toolEvents.loadRecent).toHaveBeenCalledWith(1, 'k');
    expect(deps.toolMemory.renderMemory).toHaveBeenCalledWith(
      [{ tool: 'x', age_ms: 1000 }], { nowMs: expect.any(Number) });
  });

  // Аварийный рычаг AGENT_TOOL_MEMORY=false: память меняет поведение модели в
  // КАЖДОМ ходе и включена сразу для всех салонов — выключать её откатом кода
  // (или переименованием таблицы, которую migrations.js вернёт на рестарте)
  // нельзя. Гасится ровно ЧТЕНИЕ в промпт, запись журнала продолжается.
  describe('флаг AGENT_TOOL_MEMORY', () => {
    test('выключен → loadRecent не зовётся и блока в промпте нет', async () => {
      const te = makeToolEventsStub();
      const deps = makeDeps({
        toolEvents: te,
        toolMemory: { renderMemory: jest.fn(() => ({ lines: ['[сегодня 10:00] что-то'], dropped: 0 })) },
      });
      deps.config = { AGENT_TOOL_MEMORY: false };
      deps.provider.createMessage
        .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }))
        .mockResolvedValueOnce(textResp('ок'));
      const out = await orchestrator.runDialog(1, 'k', { deps });
      expect(out.replies).toEqual(['ок']);
      expect(deps.toolEvents.loadRecent).not.toHaveBeenCalled();
      expect(deps.toolMemory.renderMemory).not.toHaveBeenCalled();
      expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('ЖУРНАЛ ТВОИХ ДЕЙСТВИЙ');
      // Форензика не зависит от флага: журнал хода всё равно пишется.
      expect(te.buffers[0].push).toHaveBeenCalledWith('get_available_slots', { date: 'd' }, { slots: [{ time: '10:00' }] }, false);
      expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
    });

    test('включён → блок на месте (по умолчанию флаг включён)', async () => {
      const te = makeToolEventsStub();
      te.mod.loadRecent.mockResolvedValue([{ tool: 'x', age_ms: 1000 }]);
      const deps = makeDeps({
        toolEvents: te,
        toolMemory: { renderMemory: jest.fn(() => ({ lines: ['[сегодня 10:00] называла цены'], dropped: 0 })) },
      });
      deps.config = { AGENT_TOOL_MEMORY: true };
      deps.provider.createMessage.mockResolvedValueOnce(textResp('ок'));
      await orchestrator.runDialog(1, 'k', { deps });
      expect(deps.toolEvents.loadRecent).toHaveBeenCalledWith(1, 'k');
      expect(deps.provider.createMessage.mock.calls[0][0].system).toContain('ЖУРНАЛ ТВОИХ ДЕЙСТВИЙ');
      // Дефолт конфига — включено: тот же ход без deps.config ведёт себя так же.
      expect(require('./config').AGENT_TOOL_MEMORY).toBe(true);
    });
  });

  test('сбой loadRecent не роняет ход — промпт без блока (fail-open)', async () => {
    const te = makeToolEventsStub();
    te.mod.loadRecent.mockRejectedValue(new Error('db down'));
    const deps = makeDeps({ toolEvents: te });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('ок'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['ок']);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain('ЖУРНАЛ ТВОИХ ДЕЙСТВИЙ');
  });

  test('перегенерация: выброшенная попытка флашится с delivered=false, доставленная — с null', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.history.hasIncomingAfter = jest.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValue(false);
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }, 'c1'))
      .mockResolvedValueOnce(textResp('черновик'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }, 'c2'))
      .mockResolvedValueOnce(textResp('финальный ответ'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['финальный ответ']);
    expect(te.buffers).toHaveLength(2);
    expect(te.buffers[0].flush).toHaveBeenCalledWith(false);
    // Страховочный флаш обёртки добирает ТОЛЬКО актуальный буфер: вердикт
    // выброшенного черновика не должен переписываться вторым вызовом.
    expect(te.buffers[0].flush).toHaveBeenCalledTimes(1);
    expect(te.buffers[1].flush).toHaveBeenCalledWith(null);
    expect(out.turnId).toBe('turn-2');
  });

  test('провайдер упал без записи → flush(null) успевает до проброса исключения', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }))
      .mockRejectedValueOnce(new Error('LLM down'));
    await expect(orchestrator.runDialog(1, 'k', { deps })).rejects.toThrow('LLM down');
    expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
  });

  // Не из плана: выходы, которые НЕ прикрыты явным флашем, — их добирает
  // страховочный flush(null) в finally обёртки runDialog. Именно эту страховку
  // и закрепляют два теста ниже (падения БД в хвосте попытки).
  test('падение hasIncomingAfter → буфер попытки всё равно флашится', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.history.hasIncomingAfter = jest.fn(async () => { throw new Error('db down'); });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }))
      .mockResolvedValueOnce(textResp('ок'));
    await expect(orchestrator.runDialog(1, 'k', { deps })).rejects.toThrow('db down');
    expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
  });

  test('падение setWatermark → буфер попытки всё равно флашится', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.state.setWatermark = jest.fn(async () => { throw new Error('db down'); });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: 'd' }))
      .mockResolvedValueOnce(textResp('ок'));
    await expect(orchestrator.runDialog(1, 'k', { deps })).rejects.toThrow('db down');
    expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
  });

  // Пустой транскрипт — ранний возврат ДО первого tool-вызова: буфер там ещё не
  // создан (turnId в ответе нет — так и задумано, вердикт диспетчеру не нужен).
  test('пустой транскрипт → буфер не создаётся вовсе', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.history.loadTranscript = jest.fn(async () => ({ messages: [], watermark: 100 }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual([]);
    expect(out.turnId).toBeUndefined();
    expect(te.buffers).toHaveLength(0);
  });

  test('добивочный вызов упал без записи → flush(null) до проброса', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.provider.createMessage.mockImplementation(async ({ tools }) => {
      if (!tools || tools.length === 0) throw new Error('LLM down');
      return toolResp('get_available_slots', { date: 'd' });
    });
    await expect(orchestrator.runDialog(1, 'k', { deps })).rejects.toThrow('LLM down');
    expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
  });

  // Самая ценная строка журнала для разбора инцидента — та, где инструмент упал.
  test('обработчик инструмента БРОСИЛ → событие в буфере с isError=true', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({
      toolEvents: te,
      handlers: { get_available_slots: jest.fn(async () => { throw new Error('boom'); }) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { date: '2026-07-20' }))
      .mockResolvedValueOnce(textResp('Секундочку 🤍'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(te.buffers[0].push).toHaveBeenCalledWith(
      'get_available_slots', { date: '2026-07-20' }, { error: 'boom' }, true);
  });

  test('деградация после успешной записи → ход доходит до штатного флаша, запись в буфере', async () => {
    const te = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: te });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking',
        { staff_yc_id: 1, service_yc_id: 2, datetime: '2026-07-27T19:30:00+03:00', client_name: 'Ирина' }))
      .mockRejectedValueOnce(Object.assign(new Error('421 boom'), { status: 421 }));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-07-24' });
    expect(out.degradedAfterWrite).toBe(true);
    expect(te.buffers[0].push).toHaveBeenCalledWith(
      'create_booking', expect.objectContaining({ staff_yc_id: 1 }), { created: true, record_id: 999 }, false);
    expect(te.buffers[0].flush).toHaveBeenCalledWith(null);
    expect(out.turnId).toBe('turn-1');
  });
});

// Промпт получает сверенные с журналом записи текущего пациента.
describe('блок актуальных записей в промпте', () => {
  const HEAD = 'АКТУАЛЬНЫЕ ЗАПИСИ ПАЦИЕНТА (сверено с журналом клиники';
  const NOW = Date.parse('2026-08-04T23:40:00+03:00');
  const phone = String(7 * 10 ** 10);
  const REC = {
    datetime: '2026-08-05T12:00:00+03:00',
    services: ['Услуга'], staff_name: 'Специалист',
  };
  const sysOf = (deps) => deps.provider.createMessage.mock.calls[0][0].system;

  async function run(overrides, ctx = { phone }) {
    const deps = makeDeps(overrides);
    deps.config = { AGENT_PROMPT_VERSION: 'v1' };
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    await orchestrator.runDialog(1, 'k', { deps, ctx, nowMs: NOW });
    return deps;
  }

  test.each([
    ['Есть ли время для записи к врачу завтра?', []],
    ['К кому я записана и можно ли пораньше?', [{ ...REC, record_id: -42 }]],
  ])('модель получает контекст поиска без автоматического ответа на %s', async (content, bookings) => {
    const deps = await run({
      history: { loadTranscript: async () => ({ messages: [{ role: 'user', content }], watermark: 100 }) },
      listBookings: { run: jest.fn(async () => ({ bookings })) },
    });
    expect(sysOf(deps)).toContain(HEAD);
    expect(sysOf(deps)).toContain('Поиск свободного времени');
    expect(deps.provider.createMessage.mock.calls[0][0].messages.at(-1).content).toContain(content);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
  });

  test.each([42, -42])('запись пациента с идентификатором %s попала в промпт', async recordId => {
    const deps = await run({ listBookings: { run: jest.fn(async () => ({ bookings: [{ ...REC, record_id: recordId }] })) } });
    expect(sysOf(deps)).toContain(HEAD);
    expect(sysOf(deps)).toContain(`05.08 (ср) 12:00 — Услуга, мастер Специалист [record_id ${recordId}]`);
    expect(deps.listBookings.run).toHaveBeenCalledWith(1, {}, { clientPhone: phone, nowMs: NOW });
  });

  // Главное: пустой результат сверки — это УТВЕРЖДЕНИЕ «записей нет», которое
  // перебивает журнал, а не отсутствие информации.
  test('записей нет → блок всё равно есть и говорит «НЕТ»', async () => {
    const deps = await run({ listBookings: { run: jest.fn(async () => ({ bookings: [] })) } });
    expect(sysOf(deps)).toContain(HEAD);
    expect(sysOf(deps)).toMatch(/Будущих записей у пациента сейчас НЕТ/);
  });

  test('канал без номера → сверки нет, блока нет', async () => {
    const deps = await run({}, {});
    expect(sysOf(deps)).not.toContain(HEAD);
    expect(deps.listBookings.run).not.toHaveBeenCalled();
  });

  test('ошибка чтения журнала → fail-open: ход идёт, блока нет (а не «записей нет»)', async () => {
    for (const stub of [
      jest.fn(async () => { throw new Error('ETIMEDOUT'); }),
      jest.fn(async () => ({ bookings: [], error: 'Не удалось получить записи: 502' })),
      jest.fn(async () => ({ bookings: [], error: 'Ошибка чтения журнала' })),
    ]) {
      const deps = await run({ listBookings: { run: stub } });
      expect(sysOf(deps)).not.toContain(HEAD);
    }
  });

  test('клиент не найден в локальном журнале → актуальных записей нет', async () => {
    const deps = await run({ listBookings: { run: jest.fn(async () => ({ bookings: [], reason: 'client_not_found' })) } });
    expect(sysOf(deps)).toMatch(/Будущих записей у пациента сейчас НЕТ/);
  });
});

// Вежливое завершение переписки: круг взаимных благодарностей (инцидент
// 2026-08-06, 79165370505). Проверяем, что ход обрывается ДО провайдера —
// платный вызов на «Всегда пожалуйста» не нужен.
describe('runDialog: молчание на завершающей вежливости', () => {
  const closingTranscript = [
    { role: 'user', content: 'Спасибо!' },
    { role: 'assistant', content: 'Пожалуйста! Рада была помочь. 🤍' },
    { role: 'user', content: 'Благодарю!И Вам🌹' },
  ];

  test('чистая благодарность после чистого прощания → silent, провайдер не звался', async () => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: closingTranscript, watermark: 100 })) },
    });
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.silent).toBe(true);
    expect(out.replies).toEqual([]);
    expect(out.escalated).toBe(false);
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    // Ватермарк двигать обязательно: иначе то же сообщение будет обрабатываться заново.
    expect(deps.state.setWatermark).toHaveBeenCalledWith(1, 'k', 100);
  });

  test('содержательное сообщение → ход идёт как обычно', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [
            { role: 'user', content: 'Спасибо!' },
            { role: 'assistant', content: 'Всегда пожалуйста! ✨' },
            { role: 'user', content: 'А перенесите меня на 17:00' },
          ],
          watermark: 100,
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Сейчас посмотрю.'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.silent).toBeFalsy();
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });
});

describe('прайс-листы в картинках', () => {
  const INDEX = require('./services/agent/price-list').buildIndex({
    categories: [{ id: 12, title: 'Лазерная эпиляция' }],
    subcats: [],
    photos: [{ id: 1, yc_category_id: 12, subcategory_id: null, file_url: '/uploads/a.jpg', file_name: 'a.jpg', mime_type: 'image/jpeg' }],
    priceListUrl: 'https://peri.ru/price',
  });

  test('вложения инструмента возвращаются ходом и канал доезжает до toolCtx', async () => {
    const deps = makeDeps({
      handlers: {
        send_price_list: jest.fn(async (salonId, input, ctx) => {
          ctx.attachments.push({ nodeKey: 'c12', category: 'Лазерная эпиляция', fileUrl: '/uploads/a.jpg', fileName: 'a.jpg', mimeType: 'image/jpeg' });
          return { attached: true, photos: 1 };
        }),
      },
      priceListData: { loadPriceIndex: jest.fn(async () => INDEX) },
    });
    deps.registry.schemas.push({ name: 'send_price_list' });
    deps.provider.createMessage
      .mockResolvedValueOnce({ text: '', toolCalls: [{ id: 't1', name: 'send_price_list', input: { category: 'c12' } }], assistantMsg: {} })
      .mockResolvedValueOnce({ text: 'Отправляю прайс', toolCalls: [], assistantMsg: {} });

    const res = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233', channel: 'whatsapp' } });
    expect(res.attachments).toHaveLength(1);
    expect(res.sideEffect).toBe(false);   // отправки не было — ход можно выбросить
    const toolCtx = deps.registry.handlers.send_price_list.mock.calls[0][2];
    expect(toolCtx.channel).toBe('whatsapp');
    expect(toolCtx.priceIndex).toBe(INDEX);
  });

  test('перегенерация выбрасывает вложения вместе с черновиком', async () => {
    const deps = makeDeps({
      handlers: {
        send_price_list: jest.fn(async (salonId, input, ctx) => {
          ctx.attachments.push({ nodeKey: 'c12', category: 'Лазерная эпиляция', fileUrl: '/uploads/a.jpg', fileName: 'a.jpg', mimeType: 'image/jpeg' });
          return { attached: true, photos: 1 };
        }),
      },
      priceListData: { loadPriceIndex: jest.fn(async () => INDEX) },
    });
    deps.registry.schemas.push({ name: 'send_price_list' });
    // Первая попытка: инструмент сработал, но пока думали — пришло входящее.
    deps.history.hasIncomingAfter
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    deps.provider.createMessage
      .mockResolvedValueOnce({ text: '', toolCalls: [{ id: 't1', name: 'send_price_list', input: { category: 'c12' } }], assistantMsg: {} })
      .mockResolvedValueOnce({ text: 'Черновик', toolCalls: [], assistantMsg: {} })
      .mockResolvedValueOnce({ text: 'Финальный ответ', toolCalls: [], assistantMsg: {} });

    const res = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233', channel: 'whatsapp' } });
    expect(res.replies).toEqual(['Финальный ответ']);
    expect(res.attachments).toHaveLength(0);   // фото первой попытки не уехали
  });

  test('сбой загрузки прайсов не роняет ход', async () => {
    const deps = makeDeps({
      priceListData: { loadPriceIndex: jest.fn(async () => { throw new Error('db down'); }) },
    });
    deps.provider.createMessage.mockResolvedValueOnce({ text: 'Здравствуйте', toolCalls: [], assistantMsg: {} });
    const res = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79001112233', channel: 'whatsapp' } });
    expect(res.replies).toEqual(['Здравствуйте']);
  });

  test('send_price_list не объявлен side-effect-инструментом', () => {
    const src = require('fs').readFileSync(require.resolve('./services/agent/orchestrator'), 'utf8');
    const m = /SIDE_EFFECT_TOOLS = new Set\(\[([\s\S]*?)\]\)/.exec(src);
    expect(m).toBeTruthy();
    expect(m[1]).not.toContain('send_price_list');
  });
});

// ── Представление, когда Мила пишет в диалог ВПЕРВЫЕ (инцидент 2026-08-10) ──
// 79166524647 и 79295059889: обеим пациенткам раньше отвечал живой
// администратор, Мила — ни разу, и в обоих диалогах она не представилась.
// hasEverAnswered в них честно true («разговор был»), поэтому блок ПЕРВОЕ
// ОБРАЩЕНИЕ, где единственно и живёт требование представиться, не рендерился.
describe('представление при первой реплике Милы (2026-08-10)', () => {
  const withHistory = (over = {}) => makeDeps({
    history: {
      loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Перепишите пожалуйста меня к Пери на пятницу' }],
        watermark: 100,
        session: { newSession: true, gapText: '17 дней' },
      })),
      hasEverAnswered: jest.fn(async () => true),
      ...over,
    },
  });

  test('отвечал только администратор → представление дописывается к реплике', async () => {
    const deps = withHistory({ hasAgentEverWritten: jest.fn(async () => false) });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте, Марина! 👋\n\nСейчас проверю.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies).toEqual([
      'Здравствуйте, Марина! 👋\nЭто Мила, виртуальный администратор PERI CLINIC.\n\nСейчас проверю.',
    ]);
  });

  test('Мила в диалоге уже писала → ничего не дописываем', async () => {
    const deps = withHistory({ hasAgentEverWritten: jest.fn(async () => true) });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте, Марина! Сейчас проверю.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies).toEqual(['Здравствуйте, Марина! Сейчас проверю.']);
  });

  // Блок «НАЧАЛО НОВОЙ ПЕРЕПИСКИ» запрещал представляться «второй раз», а
  // первого раза не было — запрет обязан быть условным, иначе промпт спорит
  // с детерминированной допиской.
  test('запрета «представляться второй раз» в промпте нет, пока Мила не писала', async () => {
    const deps = withHistory({ hasAgentEverWritten: jest.fn(async () => false) });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте! Я Мила, виртуальный администратор PERI CLINIC.'));
    await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    const sys = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sys).toContain('НАЧАЛО НОВОЙ ПЕРЕПИСКИ');
    expect(sys).not.toContain('Представляться второй раз');
  });

  // Никто не отвечал вовсе → представление уже приходит вместе с приветствием
  // (ensureGreeting). Второй раз представляться нельзя, и лишний запрос в БД
  // тут не нужен: ответ известен из firstContact.
  test('первое обращение: одно представление и БЕЗ запроса в БД', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: 'Здравствуйте! Хочу записаться' }],
          watermark: 100,
          session: { newSession: false, gapText: null },
        })),
        hasEverAnswered: jest.fn(async () => false),
        hasAgentEverWritten: jest.fn(async () => false),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Конечно, на какую процедуру?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies[0].match(/(?:Я|Это) Мила/g)).toHaveLength(1);
    expect(deps.history.hasAgentEverWritten).not.toHaveBeenCalled();
  });

  // Fail-open в сторону ПРЕЖНЕГО поведения: сбой БД не должен заставлять Милу
  // представляться в каждом сообщении подряд.
  test('сбой проверки не роняет ход и не дописывает представление', async () => {
    const deps = withHistory({ hasAgentEverWritten: jest.fn(async () => { throw new Error('db down'); }) });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте, Марина! Сейчас проверю.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, salonName: 'PERI CLINIC' });
    expect(out.replies).toEqual(['Здравствуйте, Марина! Сейчас проверю.']);
  });
});

// ── Оценка визита: срезанный опрос доезжает до модели (инцидент 2026-08-10) ──
// 79776646672: пациентка ответила «5» на автоматический опрос об оценке визита.
// Все три исходящих в диалоге были служебными и шли подряд в начале окна —
// ведущие assistant-реплики срезаются (Messages API требует user первым), и в
// модель ушла ровно одна строка «5», без вопроса, ответом на который она была.
describe('срезанные сообщения клиники доезжают в промпт (2026-08-10)', () => {
  const SURVEY = 'Просим Вас оценить обслуживание, отправив в ответ сообщение с цифрой от 2 до 5';

  test('leadingClinic из транскрипта попадает в системный промпт', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: '5' }],
          watermark: 100,
          leadingClinic: [SURVEY],
        })),
      },
    });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Спасибо за оценку!'));
    await orchestrator.runDialog(1, 'k', { deps });
    const sys = deps.provider.createMessage.mock.calls[0][0].system;
    expect(sys).toContain('ПРЕДЫДУЩИЕ СООБЩЕНИЯ КЛИНИКИ ЭТОМУ ПАЦИЕНТУ:');
    expect(sys).toContain(SURVEY);
  });

  // Старый инжектор history в тестах и на care-пути поля не отдаёт — ход не
  // должен от этого падать, просто блока нет.
  test('транскрипт без leadingClinic → блока нет, ход цел', async () => {
    const deps = makeDeps();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Здравствуйте!'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['Здравствуйте!']);
    expect(deps.provider.createMessage.mock.calls[0][0].system)
      .not.toContain('ПРЕДЫДУЩИЕ СООБЩЕНИЯ КЛИНИКИ ЭТОМУ ПАЦИЕНТУ:');
  });
});

// Инцидент 2026-08-10 (79166524647, turn 5ef41c78): за один ход 15 вызовов
// get_available_slots, из них 9 — с байт-в-байт одинаковым input (одна дата
// запрошена 7 раз подряд). Промпт-правило «не вызывай инструмент повторно с
// теми же аргументами» модель игнорирует — дедуп обязан быть детерминированным.
describe('дедуп повторных tool-вызовов внутри хода (2026-08-10)', () => {
  const SLOTS_INPUT = { staff_yc_id: 1910274, service_yc_id: 9536676, date: '2026-08-14' };

  test('повтор read-вызова с теми же аргументами → хендлер не исполняется, в результат идёт кэш хода с подсказкой', async () => {
    const events = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: events });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', SLOTS_INPUT, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT }, 'c2'))
      .mockResolvedValueOnce(textResp('Свободно 10:00. Записать?'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toContain('Свободно 10:00. Записать?');
    // Хендлер исполнился РОВНО один раз — второй вызов сожрал бы YClients зря.
    expect(deps.registry.handlers.get_available_slots).toHaveBeenCalledTimes(1);
    // Модель на повтор получает кэш ЭТОГО хода + подсказку «не повторяй, отвечай».
    const thirdCallMessages = deps.provider.createMessage.mock.calls[2][0].messages;
    const repeatTurn = thirdCallMessages[thirdCallMessages.length - 1];
    expect(repeatTurn.role).toBe('tool');
    const repeated = JSON.parse(repeatTurn.content);
    expect(repeated.repeated_call).toBe(true);
    expect(repeated.hint).toMatch(/уже вызывала|не повторяй/i);
    expect(repeated.slots).toEqual([{ time: '10:00' }]);
  });

  test('другие аргументы того же инструмента дедупом не считаются', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', SLOTS_INPUT, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT, date: '2026-08-15' }, 'c2'))
      .mockResolvedValueOnce(textResp('Есть время на 14-е и 15-е.'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.get_available_slots).toHaveBeenCalledTimes(2);
  });

  test('write-инструменты НЕ дедупятся — у них своя идемпотентность в хендлерах', async () => {
    const BOOK = { service_yc_id: 7, staff_yc_id: 55, datetime: '2026-08-14 12:00' };
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', BOOK, 'c1'))
      .mockResolvedValueOnce(toolResp('create_booking', { ...BOOK }, 'c2'))
      .mockResolvedValueOnce(textResp('Записала вас на 12:00.'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.create_booking).toHaveBeenCalledTimes(2);
  });

  test('повтор не пишется в журнал tool-событий (память не задваивается)', async () => {
    const events = makeToolEventsStub();
    const deps = makeDeps({ toolEvents: events });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', SLOTS_INPUT, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT }, 'c2'))
      .mockResolvedValueOnce(textResp('Свободно 10:00.'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(events.buffers[0].push).toHaveBeenCalledTimes(1);
  });

  test('ошибочный результат не кэшируется — повтор после error исполняется заново', async () => {
    const handler = jest.fn(async () => ({ error: 'таймаут YClients' }));
    const deps = makeDeps({ handlers: { get_available_slots: handler } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', SLOTS_INPUT, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT }, 'c2'))
      .mockResolvedValueOnce(textResp('Не получилось, попробуем ещё раз.'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  // Инцидент 2026-09-07 (79165944414): send_price_list(category=s2) повторён по
  // 10 раз ПОДРЯД, лимит из 12 итераций выбит ДВАЖДЫ — пациентка ждала 6 минут,
  // каждый круг оплачен проходом по ~39k-промпту. Подсказку «не повторяй»
  // модель видит и игнорирует, значит обрыв обязан быть детерминированным.
  test('залипание на повторах обрывает tool-цикл, а не выедает лимит итераций', async () => {
    const deps = makeDeps();
    // Модель зовёт один и тот же инструмент бесконечно; текст даёт только
    // добивочный вызов БЕЗ инструментов.
    deps.provider.createMessage.mockImplementation(async ({ tools }) => (
      tools && tools.length
        ? toolResp('get_available_slots', SLOTS_INPUT, 'c')
        : textResp('Свободно 10:00. Записать?')
    ));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['Свободно 10:00. Записать?']);
    // 1 исполненный вызов + MAX_IDLE_ITERS повторов + добивочный вызов.
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2 + orchestrator.MAX_IDLE_ITERS);
    expect(deps.provider.createMessage.mock.calls.length).toBeLessThan(orchestrator.MAX_ITERS);
    expect(deps.registry.handlers.get_available_slots).toHaveBeenCalledTimes(1);
  });

  test('повтор вперемешку с новым вызовом залипанием не считается', async () => {
    const deps = makeDeps();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', SLOTS_INPUT, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT }, 'c2'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT, date: '2026-08-15' }, 'c3'))
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...SLOTS_INPUT }, 'c4'))
      .mockResolvedValueOnce(textResp('Есть время на 14-е и 15-е.'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies).toEqual(['Есть время на 14-е и 15-е.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(5);
  });
});

// ── Оценка визита без LLM (спека 2026-08-10-agent-prompt-to-code-offload) ──
describe('оценка визита («5» на автоопрос)', () => {
  const SURVEY = 'Просим оценить обслуживание цифрой от 2 до 5';

  function ratingDeps(rating, lastAuthor, extra = {}, lastText = SURVEY) {
    return makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({
          messages: [{ role: 'user', content: String(rating) }], watermark: 500 })),
        lastOutgoing: jest.fn(async () => ({ author: lastAuthor, text: lastText })),
      },
      ...extra,
    });
  }

  // Ход обязан уйти в LLM: ватермарк двигает уже штатный путь, а не ветка.
  const llmAnswer = (deps) => deps.provider.createMessage.mockResolvedValue(
    { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Ответ' });

  // 4–5 → МОЛЧИМ тем же контрактом, что closing.js. Благодарность на такую
  // оценку шлёт сама клиника («Спасибо за отличную оценку… дарим 500 бонусов»,
  // по проду 42 случая из 46, задержка ~17 с) — наша ушла бы раньше и съела
  // повод для просьбы об отзыве.
  test.each([4, 5])('«%i» после опроса → молчим, провайдер НЕ вызывается, ватермарк сдвинут', async (rating) => {
    const deps = ratingDeps(rating, 'system');
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    expect(res.replies).toEqual([]);
    expect(res.silent).toBe(true);
    expect(res.escalated).toBe(false);
    expect(res.sideEffect).toBe(false);
    expect(deps.registry.handlers.escalate_to_operator).not.toHaveBeenCalled();
    expect(deps.state.setWatermark).toHaveBeenCalledWith(1, '79001112233', 500);
    // Ход без единого вызова инструмента — запись в журнал заводить не за чем
    // (та же экономия, что у ветки молчания closing.js).
    expect(deps.toolEvents.createBuffer).not.toHaveBeenCalled();
  });

  test('«2» после автоуведомления → извинение + эскалация без LLM', async () => {
    const deps = ratingDeps(2, 'system');
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    expect(deps.registry.handlers.escalate_to_operator).toHaveBeenCalledWith(
      1, { reason: expect.stringContaining('низкая оценка') }, expect.any(Object));
    expect(res.escalated).toBe(true);
    expect(res.replies.join(' ')).toMatch(/администратор/i);
  });

  // Эскалация — УСЛОВИЕ извинения, а не побочный шаг: текст сам объявляет
  // перевод, поэтому диспетчер (ветка res.escalated) ничего не дошлёт и диалог
  // за нас не переведёт. Не записалась — обещать перевод нельзя.
  test('сбой escalate_to_operator → извинение НЕ уходит, ход в LLM, ватермарк не сдвинут', async () => {
    const deps = ratingDeps(2, 'system');
    deps.registry.handlers.escalate_to_operator = jest.fn(async () => { throw new Error('db down'); });
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(res.replies.join(' ')).not.toMatch(/очень жаль/i);
    expect(deps.provider.createMessage).toHaveBeenCalled();
    // Ватермарк тот же самый (его сдвинет штатный конец хода), поэтому сверяем
    // ПОРЯДОК: ветка двигала бы его ДО обращения к провайдеру и уносила бы
    // сообщение в никуда — при провалившейся эскалации это потерянная жалоба.
    expect(deps.state.setWatermark).toHaveBeenCalledTimes(1);
    expect(deps.state.setWatermark.mock.invocationCallOrder[0])
      .toBeGreaterThan(deps.provider.createMessage.mock.invocationCallOrder[0]);
  });

  test('escalate_to_operator вернул не-escalated → тоже отдаём ход модели', async () => {
    const deps = ratingDeps(3, 'system');
    deps.registry.handlers.escalate_to_operator = jest.fn(async () => ({ escalated: false }));
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
  });

  // Под authored_by='system' идут ВСЕ автоуведомления, не только опрос.
  test('system-уведомление без маркеров опроса → ветка молчит, ход в LLM', async () => {
    const deps = ratingDeps(2, 'system', {}, 'Напоминаем о записи завтра в 12:00');
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(deps.registry.handlers.escalate_to_operator).not.toHaveBeenCalled();
  });

  test('последнее исходящее — agent (Мила задавала вопрос) → ветка не срабатывает, ход в LLM', async () => {
    const deps = ratingDeps(5, 'agent');
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Отвечаю по делу' });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalled();
    expect(res.replies).toEqual(['Отвечаю по делу']);
  });

  test('последнее исходящее — operator либо автор неизвестен → ветка молчит', async () => {
    for (const author of ['operator', null]) {
      const deps = ratingDeps(5, author);
      llmAnswer(deps);
      const res = await orchestrator.runDialog(1, 'k', { deps });
      expect(res.replies).toEqual(['Ответ']);
    }
  });

  test('исходящих в диалоге нет вовсе (lastOutgoing → null) → ветка молчит', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '5' }], watermark: 500 })),
        lastOutgoing: jest.fn(async () => null),
      },
    });
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
  });

  test('сбой lastOutgoing → fail-open в LLM', async () => {
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '5' }], watermark: 500 })),
        lastOutgoing: jest.fn(async () => { throw new Error('db down'); }),
      },
    });
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
  });

  test('инжектор history без lastOutgoing → ветка молча пропускается (совместимость)', async () => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '5' }], watermark: 500 })) },
    });
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
  });

  test('AGENT_VISIT_RATING_REPLY=false → ветка выключена', async () => {
    const deps = ratingDeps(5, 'system');
    deps.config = { ...require('./config'), AGENT_VISIT_RATING_REPLY: false };
    llmAnswer(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
  });
});

// ── Предвызов КБ на «+» (спека 2026-08-10-agent-prompt-to-code-offload) ──
describe('предвызов КБ на короткое «+»', () => {
  function promoDeps(lastAuthor, kbResult, text = '+') {
    const kbHandler = jest.fn(async () => kbResult);
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: text }], watermark: 500 })),
        lastOutgoingAuthor: jest.fn(async () => lastAuthor),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Расскажу про акцию' });
    return { deps, kbHandler };
  }

  test('«+» после автоуведомления → КБ вызвана кодом, статья в системном промпте', async () => {
    const { deps, kbHandler } = promoDeps('system',
      { found: true, context: 'Акция августа: скидка 20% на чистки', sources: [] });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).toHaveBeenCalledWith(1, { query: 'спецпредложение месяца, акция' }, expect.any(Object));
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).toContain('СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ МЕСЯЦА (найдена автоматически');
    expect(system).toContain('скидка 20% на чистки');
  });

  test('статья не нашлась → блока нет, ход штатный', async () => {
    const { deps } = promoDeps('system', { found: false, context: '', sources: [] });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).not.toContain('СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ МЕСЯЦА (найдена автоматически');
    expect(res.replies).toEqual(['Расскажу про акцию']);
  });

  test('последнее исходящее — agent («+» может быть согласием на слот) → предвызова нет', async () => {
    const { deps, kbHandler } = promoDeps('agent', { found: true, context: 'x', sources: [] });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('сообщение не «+» → предвызова нет', async () => {
    const { deps, kbHandler } = promoDeps('system', { found: true, context: 'x', sources: [] }, 'а что по акциям?');
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  // Fail-open: сбой КБ или чтения автора не должен стоить пациенту ответа —
  // модель просто позовёт search_knowledge_base сама, как до фичи.
  test('сбой предвызова → ход штатный, без блока', async () => {
    const kbHandler = jest.fn(async () => { throw new Error('rag down'); });
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '+' }], watermark: 500 })),
        lastOutgoingAuthor: jest.fn(async () => 'system'),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Ответ' });
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(deps.provider.createMessage.mock.calls[0][0].system)
      .not.toContain('СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ МЕСЯЦА (найдена автоматически');
  });

  test('инжектор history без lastOutgoingAuthor → ветка молча пропускается', async () => {
    const kbHandler = jest.fn(async () => ({ found: true, context: 'x', sources: [] }));
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '+' }], watermark: 500 })),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Ответ' });
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
    expect(res.replies).toEqual(['Ответ']);
  });

  test('AGENT_PROMO_PREFETCH=false → предвызова нет', async () => {
    const { deps, kbHandler } = promoDeps('system', { found: true, context: 'x', sources: [] });
    deps.config = { ...require('./config'), AGENT_PROMO_PREFETCH: false };
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('предвызов пишется в журнал tool-событий (память следующего хода)', async () => {
    const stub = makeToolEventsStub();
    const { deps } = promoDeps('system', { found: true, context: 'Акция', sources: [] });
    deps.toolEvents = stub.mod;
    await orchestrator.runDialog(1, '79001112233', { deps });
    const pushed = stub.buffers[0].push.mock.calls.map(c => c[0]);
    expect(pushed).toContain('search_knowledge_base');
  });

  // Статья предвызова — легальный источник адреса для address-guard: иначе
  // адрес из статьи об акции вырезался бы как выдумка модели.
  test('адрес из предзагруженной статьи не режется address-guard', async () => {
    const { deps } = promoDeps('system',
      { found: true, context: 'Акция августа. Ждём вас: ул. Генерала Белова, 28 к. 3', sources: [] });
    deps.provider.createMessage.mockResolvedValue({
      assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [],
      text: 'Ждём вас по адресу: ул. Генерала Белова, 28 к. 3' });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(res.replies.join(' ')).toContain('Генерала Белова');
  });
});

// ── Повтор должности срезается детерминированно (спека 2026-08-10) ──
test('повтор должности из прошлой реплики Милы срезается в новой', async () => {
  const deps = makeDeps({
    history: {
      loadTranscript: jest.fn(async () => ({
        messages: [
          { role: 'user', content: 'кто свободен завтра?' },
          { role: 'assistant', content: 'Завтра свободна косметолог-эстетист Юлия.' },
          { role: 'user', content: 'запишите к ней' },
        ],
        watermark: 500,
      })),
    },
  });
  deps.provider.createMessage.mockResolvedValue({
    assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [],
    text: 'Вас примет косметолог-эстетист Юлия, всё передала.' });
  const res = await orchestrator.runDialog(1, 'k', { deps });
  expect(res.replies).toEqual(['Вас примет Юлия, всё передала.']);
});

// Должность, произнесённая АДМИНИСТРАТОРОМ, счётчик Милы не тратит: правило —
// «должность НАЗЫВАЙ один раз», то есть про её собственные реплики. Строки с
// OPERATOR_MARK режутся ПОСТРОЧНО (реплика администратора склеена
// loadTranscript'ом с соседними в один assistant-блок), поэтому первое законное
// упоминание Милы обязано выжить.
test('должность из реплики администратора не глушит первое упоминание Милы', async () => {
  const { OPERATOR_MARK } = require('./services/agent/history');
  const deps = makeDeps({
    history: {
      loadTranscript: jest.fn(async () => ({
        messages: [
          { role: 'user', content: 'кто свободен завтра?' },
          { role: 'assistant',
            content: `${OPERATOR_MARK} Завтра принимает косметолог-эстетист Юлия.\nПодскажу подробнее.` },
          { role: 'user', content: 'а кто это?' },
        ],
        watermark: 500,
      })),
    },
  });
  deps.provider.createMessage.mockResolvedValue({
    assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [],
    text: 'Это косметолог-эстетист Юлия, она ведёт чистки.' });
  const res = await orchestrator.runDialog(1, 'k', { deps });
  expect(res.replies).toEqual(['Это косметолог-эстетист Юлия, она ведёт чистки.']);
});

// ── Follow-up ревью предвызова КБ: источник address-guard, порог релевантности,
//    засев кэша повторов (спека 2026-08-10-agent-prompt-to-code-offload) ──
describe('предвызов КБ: релевантность статьи и источник для address-guard', () => {
  const PROMO_HEAD = 'СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ МЕСЯЦА (найдена автоматически';

  function deps(kbResult, replyText) {
    const kbHandler = jest.fn(async () => kbResult);
    const d = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: '+' }], watermark: 500 })),
        lastOutgoingAuthor: jest.fn(async () => 'system'),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    d.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: replyText });
    return { d, kbHandler };
  }

  // На проде статьи об акции нет ВООБЩЕ, а у retrieveChunks нет порога
  // релевантности — вектор-топ всегда что-нибудь вернёт. Без фильтра каждое «+»
  // вшивало бы чужую статью под заголовком «СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ МЕСЯЦА» да
  // ещё с запретом звать КБ повторно.
  test('заголовок ТОП-чанка про акцию → блок в промпте', async () => {
    const { d } = deps({ found: true, context: 'Акция августа\nСкидка 20% на чистки', sources: [3] }, 'Ответ');
    await orchestrator.runDialog(1, 'k', { deps: d });
    expect(d.provider.createMessage.mock.calls[0][0].system).toContain(PROMO_HEAD);
  });

  test('найдена ЧУЖАЯ статья → блока нет, ход как до фичи', async () => {
    const { d, kbHandler } = deps(
      { found: true, context: 'Лазерная эпиляция: подготовка\nЗа две недели…', sources: [9] }, 'Ответ');
    const res = await orchestrator.runDialog(1, 'k', { deps: d });
    expect(kbHandler).toHaveBeenCalledTimes(1);                       // сходили и отвергли
    expect(d.provider.createMessage.mock.calls[0][0].system).not.toContain(PROMO_HEAD);
    expect(res.replies).toEqual(['Ответ']);
  });

  // JSON.stringify(promoKb) экранирует переводы строк, и литеральная «n»
  // приклеивается к первому слову строки: токен «nгенерала» вместо «генерала»,
  // стем-сверка промахивается — address-guard режет ЛЕГАЛЬНЫЙ адрес из статьи.
  test('адрес в НАЧАЛЕ строки многострочной статьи не вырезается', async () => {
    const { d } = deps(
      { found: true, context: 'Акция месяца: скидка 20%\nГенерала Белова, 28 к. 3 — ждём вас', sources: [] },
      'Ждём вас по адресу: ул. Генерала Белова, 28 к. 3');
    const res = await orchestrator.runDialog(1, 'k', { deps: d });
    expect(res.replies.join(' ')).toContain('Генерала Белова, 28 к. 3');
  });

  // Обратная сторона того же дефекта: числа ОБВЯЗКИ результата (sources —
  // article_id) сверяются точно и легализовали бы выдуманный номер дома.
  test('номер дома, которого нет в тексте статьи, не легализуется обвязкой', async () => {
    const { d } = deps(
      { found: true, context: 'Акция августа. Ждём вас на Генерала Белова', sources: [6] },
      'Расскажу про акцию. Ждём вас: ул. Генерала Белова, д. 6');
    const res = await orchestrator.runDialog(1, 'k', { deps: d });
    const text = res.replies.join(' ');
    expect(text).toContain('Расскажу про акцию');
    expect(text).not.toContain('д. 6');
  });

  // Тот же источник и в tool-цикле: раньше там тоже копился JSON.stringify.
  test('статья, прочитанная САМОЙ моделью, тоже даёт сырой источник', async () => {
    const kbHandler = jest.fn(async () => ({
      found: true, context: 'О клинике\nГенерала Белова, 28 к. 3', sources: [1] }));
    const d = makeDeps({ handlers: { search_knowledge_base: kbHandler } });
    d.provider.createMessage
      .mockResolvedValueOnce(toolResp('search_knowledge_base', { query: 'адрес клиники' }))
      .mockResolvedValueOnce(textResp('Ждём вас по адресу: ул. Генерала Белова, 28 к. 3'));
    const res = await orchestrator.runDialog(1, 'k', { deps: d });
    expect(res.replies.join(' ')).toContain('Генерала Белова, 28 к. 3');
  });

  // Модель может позвать КБ вопреки блоку — второй поход в RAG за тем же
  // ответом не нужен (кэш повторов хода засеян предвызовом).
  test('повторный вызов КБ с тем же запросом не доходит до RAG', async () => {
    const { d, kbHandler } = deps({ found: true, context: 'Акция августа\nСкидка 20%', sources: [] }, 'Ответ');
    d.provider.createMessage
      .mockResolvedValueOnce(toolResp('search_knowledge_base', { query: 'спецпредложение месяца, акция' }))
      .mockResolvedValueOnce(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps: d });
    expect(kbHandler).toHaveBeenCalledTimes(1);                       // только предвызов
    const second = d.provider.createMessage.mock.calls[1][0].messages;
    expect(JSON.stringify(second[second.length - 1])).toContain('repeated_call');
  });

  test('другой запрос к КБ кэшем не перехватывается', async () => {
    const { d, kbHandler } = deps({ found: true, context: 'Акция августа\nСкидка 20%', sources: [] }, 'Ответ');
    d.provider.createMessage
      .mockResolvedValueOnce(toolResp('search_knowledge_base', { query: 'адрес клиники' }))
      .mockResolvedValueOnce(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps: d });
    expect(kbHandler).toHaveBeenCalledTimes(2);
  });
});

// ── Время объявлено занятым, хотя инструмент вернул его свободным (инцидент 2026-09-16) ──
// 79774224184: «Давайте на четверг на 21:30» → get_available_slots вернул 21:30 в
// slots (offer_slots без day_part = [18:00, 13:00]) → Мила: «окошко на 21:30 уже
// занято», перенесла на 18:00. Промпт-правило «названное пациентом время
// подтверждай, если оно есть в slots» проиграно; reply-guard теперь сверяет
// «занято» с выдачей ЭТОГО хода.
describe('reply-guard: ложное «занято» при свободном времени (2026-09-16)', () => {
  const transcript = (text) => ({
    loadTranscript: jest.fn(async () => ({
      messages: [
        { role: 'user', content: 'Добрый день, а можно перенести на четверг? Вечер' },
        { role: 'assistant', content: 'У Юлии есть окошки в 18:00 и 21:30. Перенести к ней?' },
        { role: 'user', content: text },
      ],
      watermark: 100,
    })),
  });
  const slotsResult = () => ({
    slots: ['10:00', '13:00', '18:00', '21:30'].map(t => ({ time: t, datetime: `2026-09-17T${t}:00+03:00` })),
    offer_slots: ['18:00', '13:00'].map(t => ({ time: t, datetime: `2026-09-17T${t}:00+03:00` })),
    source: 'schedule', staff_name: 'Гатауллина Юлия',
  });
  const CALL = { staff_yc_id: 1914276, service_yc_id: 9536759, date: '2026-09-17' };

  test('боевой ход: «21:30 уже занято» при 21:30 в slots → корректирующий довызов', async () => {
    const deps = makeDeps({
      history: transcript('Давайте на четверг на 21:30'),
      handlers: { get_available_slots: jest.fn(async () => slotsResult()) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', CALL))
      .mockResolvedValueOnce(textResp(
        'Виктория, к сожалению, окошко на 21:30 уже занято. Могу предложить на четверг в 18:00 к Юлии. Подойдет это время?'))
      .mockResolvedValueOnce(textResp('Виктория, 21:30 в четверг свободно. Переношу вашу запись к Юлии на это время?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-16', now: '08:23' });
    expect(out.replies).toEqual(['Виктория, 21:30 в четверг свободно. Переношу вашу запись к Юлии на это время?']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    const fixMsg = deps.provider.createMessage.mock.calls[2][0].messages.slice(-1)[0].content;
    expect(fixMsg).toContain('21:30');
    expect(fixMsg).toMatch(/свободн/i);
    expect(deps.provider.createMessage.mock.calls[2][0].tools).toEqual([]);
    // Последнее сообщение пациента доехало до инструмента — источник продвижения.
    expect(deps.registry.handlers.get_available_slots).toHaveBeenCalledWith(1, CALL,
      expect.objectContaining({ patientLastText: 'Давайте на четверг на 21:30' }));
  });

  test('честное подтверждение названного времени — без довызова', async () => {
    const deps = makeDeps({
      history: transcript('Давайте на четверг на 21:30'),
      handlers: { get_available_slots: jest.fn(async () => slotsResult()) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', CALL))
      .mockResolvedValueOnce(textResp('Да, 21:30 в четверг свободно. Переношу вашу запись к Юлии?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-16', now: '08:23' });
    expect(out.replies).toEqual(['Да, 21:30 в четверг свободно. Переношу вашу запись к Юлии?']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  // Запись на это время в ЭТОМ ходе упала (slot_unavailable) — «занято» больше не
  // выдумка: инструмент чтения и инструмент записи разошлись, верим записи.
  test('reschedule_booking на это время упал в том же ходе → «занято» не нарушение', async () => {
    const deps = makeDeps({
      history: transcript('Давайте на четверг на 21:30'),
      handlers: {
        get_available_slots: jest.fn(async () => slotsResult()),
        reschedule_booking: jest.fn(async () => ({
          rescheduled: false, slot_unavailable: true,
          error: 'Перенести на это время не удалось. Причина неизвестна — не выдумывай её.',
        })),
      },
    });
    deps.registry.schemas.push({ name: 'reschedule_booking' });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', CALL, 'c1'))
      .mockResolvedValueOnce(toolResp('reschedule_booking',
        { record_id: 1917477468, datetime: '2026-09-17T21:30:00+03:00', staff_yc_id: 1914276 }, 'c2'))
      .mockResolvedValueOnce(textResp('К сожалению, на 21:30 перенести не получилось. Могу предложить 18:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-16', now: '08:23' });
    expect(out.replies).toEqual(['К сожалению, на 21:30 перенести не получилось. Могу предложить 18:00.']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
  });

  // Инцидент 2026-09-22 (79265824264): стыковка трёх услуг у Пери, 18:00 —
  // законный старт цепочки на запрошенную дату (инструмент ставит его первым в
  // starts и присылает patient_time_free), а модель написала «на 18:00 все три
  // процедуры подряд уже не помещаются». freeTimes раньше собирался ТОЛЬКО из
  // slots get_available_slots — стыковка для guard'а не существовала.
  test('стыковка: «на 18:00 не помещаются» при 18:00 в starts на запрошенную дату → довызов', async () => {
    const seqResult = {
      requested_date: '2026-10-06',
      variants: [{
        type: 'same_staff', date: '2026-10-06', staff: [{ yc_id: 1910274, name: 'Гаджиева Пери' }],
        starts: ['18:00', '13:30', '14:00', '14:30'].map((t, i) => ({
          time: t, option_id: `o${i + 1}`, gap_minutes: 0, booking_mode: 'single_record',
          chain: [{ datetime: `2026-10-06T${t}:00+03:00`, staff_yc_id: 1910274, staff_name: 'Гаджиева Пери', service_yc_id: 1, seance_length: 900 }],
        })),
        offer_times: ['13:30'],
      }],
      patient_time_free: ['18:00'],
      hint: 'Пациент сам назвал время 18:00 — цепочка помещается. Подтверждай.',
    };
    const SEQ_CALL = { date: '2026-10-06', preferred_staff_yc_id: 1910274, services: [{ service_yc_id: 1 }, { service_yc_id: 2 }] };
    const deps = makeDeps({
      history: transcript('Запишите пожалуйста на 18.00. Ботокс глаза и меж бровка , увеличение губ.'),
      handlers: { get_sequential_slots: jest.fn(async () => seqResult) },
    });
    deps.registry.schemas.push({ name: 'get_sequential_slots' });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_sequential_slots', SEQ_CALL))
      .mockResolvedValueOnce(textResp(
        'Ирина, к сожалению, на 18:00 все три процедуры подряд уже не помещаются в расписание. Могу предложить 14:30 или 13:30.'))
      .mockResolvedValueOnce(textResp('Ирина, на 18:00 всё помещается — записываю вас к Пери Исамудиновне на 6 октября в 18:00?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-22', now: '08:34' });
    expect(out.replies).toEqual(['Ирина, на 18:00 всё помещается — записываю вас к Пери Исамудиновне на 6 октября в 18:00?']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    const fixMsg = deps.provider.createMessage.mock.calls[2][0].messages.slice(-1)[0].content;
    expect(fixMsg).toContain('18:00');
    expect(deps.provider.createMessage.mock.calls[2][0].tools).toEqual([]);
  });

  // Два мастера за ход: у одного 21:30 есть, у другого нет — «у Татьяны 21:30
  // занято» законно. Время считается свободным, только если свободно во ВСЕХ
  // одномастерных выдачах хода.
  test('время свободно не во всех одномастерных выдачах хода → не нарушение', async () => {
    const deps = makeDeps({
      history: transcript('Давайте на четверг на 21:30 к Татьяне'),
      handlers: {
        get_available_slots: jest.fn(async (_s, input) => (input.staff_yc_id === 3356928
          ? { slots: [{ time: '18:00' }], offer_slots: [{ time: '18:00' }], staff_name: 'Богатырева Татьяна' }
          : slotsResult())),
      },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { ...CALL, staff_yc_id: 3356928 }, 'c1'))
      .mockResolvedValueOnce(toolResp('get_available_slots', CALL, 'c2'))
      .mockResolvedValueOnce(textResp('У Татьяны на 21:30 занято, но у Юлии 21:30 свободно. Перенести к ней?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, today: '2026-09-16', now: '08:23' });
    expect(out.replies).toEqual(['У Татьяны на 21:30 занято, но у Юлии 21:30 свободно. Перенести к ней?']);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
  });
});

// ── Запись без номера (инцидент 2026-09-18, tdlib 5245186003): create_booking
// вернул needs_phone → номер спрашивает КОД, провала записи нет, второго прохода
// провайдера нет. Раньше любой error create_booking давал bookingFailed, а вопрос
// о номере «переигровкой» не считался → принудительный перевод на человека.
describe('create_booking → needs_phone', () => {
  const NEEDS_PHONE = { needs_phone: true, invalid_args: true, error: 'Нет номера телефона клиента.' };

  test('детерминированный вопрос о номере, один проход провайдера, bookingFailed:false', async () => {
    const deps = makeDeps({
      handlers: { create_booking: jest.fn(async () => NEEDS_PHONE) },
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'давайте на пятницу в 17:30' }], watermark: 100 })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: '2026-09-18T17:30:00+03:00' }))
      .mockResolvedValueOnce(textResp('Секундочку, уточняю детали 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.bookingFailed).toBeFalsy();
    expect(out.bookingFailRecoverable).toBeFalsy();
    expect(out.escalated).toBe(false);
    expect(out.sideEffect).toBe(false);
    expect(out.replies).toHaveLength(1);
    expect(out.replies[0]).toMatch(/номер телефона/);
    expect(out.replies[0]).toContain('18 сентября в 17:30');   // время прозвучало в переписке → разрешено
  });

  test('время из аргументов модели не звучало в ходе → в вопросе о номере его нет', async () => {
    const deps = makeDeps({
      handlers: { create_booking: jest.fn(async () => NEEDS_PHONE) },
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'давайте, записывайте' }], watermark: 100 })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: '2026-09-18T17:30:00+03:00' }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.replies[0]).not.toContain('17:30');
    expect(out.replies[0]).toContain('это время');
  });

  test('needs_phone из book_chain — тот же путь', async () => {
    const deps = makeDeps({
      handlers: { book_chain: jest.fn(async () => ({ ...NEEDS_PHONE, booked_all: false, partial: false, records: [] })) },
    });
    deps.registry.schemas.push({ name: 'book_chain' });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('book_chain', { option_id: 'o1' }));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.bookingFailed).toBeFalsy();
    expect(out.replies[0]).toMatch(/номер телефона/);
  });

  test('обычная ошибка create_booking (без needs_phone) по-прежнему bookingFailed', async () => {
    const deps = makeDeps({ handlers: { create_booking: jest.fn(async () => ({ invalid_args: true, error: 'выдуманный id' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('create_booking', { staff_yc_id: 1, service_yc_id: 2, datetime: 'x', client_phone: '7' }))
      .mockResolvedValueOnce(textResp('Секундочку 🤍'));
    const out = await orchestrator.runDialog(1, 'k', { deps });
    expect(out.bookingFailed).toBe(true);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });
});

// ── Инцидент 2026-09-19 (79651442032): перенос под гейтами кода ─────────────
describe('slot-evidence и перенос записи (инцидент 2026-09-19)', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const slot = (t, date = '2026-09-23') => ({ time: t, datetime: `${date}T${t}:00+03:00`, seance_length: 3000 });
  const rescheduleHandler = jest.fn(async (_s, input, ctx) => {
    // Боевой гейт живёт в самом инструменте; здесь стаб воспроизводит его контракт
    // по ctx.slotEvidence, чтобы проверить, ЧТО оркестратор в него кладёт.
    if (ctx.slotEvidence && !ctx.slotEvidence.has(input.datetime)) {
      return { unverified_slot: true, invalid_args: true, error: 'сначала слоты' };
    }
    return { rescheduled: true, record_id: input.record_id, datetime: input.datetime };
  });

  function mk(overrides = {}) {
    const deps = makeDeps({
      handlers: {
        get_available_slots: jest.fn(async () => ({ slots: [slot('13:30'), slot('17:00')], offer_slots: [slot('13:30')] })),
        reschedule_booking: rescheduleHandler,
        ...(overrides.handlers || {}),
      },
      history: { loadTranscript: jest.fn(async () => ({
        messages: overrides.messages || [{ role: 'user', content: 'Можно перенести на среду?' }], watermark: 100 })) },
      toolEvents: overrides.toolEvents,
    });
    deps.registry.schemas.push({ name: 'reschedule_booking' });
    return deps;
  }

  beforeEach(() => rescheduleHandler.mockClear());

  test('evidence пополняется выдачей слотов ЭТОГО хода: слоты → перенос проходит', async () => {
    const deps = mk();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 2, date: '2026-09-23' }))
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-23T17:00:00+03:00' }, 'c2'))
      .mockResolvedValueOnce(textResp('Перенесла вашу запись на среду, 17:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(rescheduleHandler).toHaveBeenCalledTimes(1);
    expect(out.bookingFailed).toBeFalsy();
    expect(out.falseSuccess).toBe(false);
    expect(out.replies[0]).toMatch(/Перенесла/);
  });

  test('без слот-вызова evidence пуста → hint unverified_slot, это НЕ провал записи', async () => {
    const deps = mk();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-21T10:00:00+03:00' }))
      .mockResolvedValueOnce(textResp('Подскажите, в какой день и половину дня удобнее?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(rescheduleHandler.mock.results[0].value).resolves.toMatchObject({ unverified_slot: true });
    expect(out.bookingFailed).toBeFalsy();
    expect(out.escalated).toBe(false);
  });

  test('свежий журнал (< 30 мин) засевает evidence: слоты показаны ходом раньше — перенос сейчас проходит', async () => {
    const stub = makeToolEventsStub();
    stub.mod.loadRecent = jest.fn(async () => [{
      tool: 'get_available_slots', input: { staff_yc_id: 1 }, result: { slots: [slot('17:00')] },
      is_error: false, delivered: true, age_ms: 5 * 60 * 1000,
    }]);
    const deps = mk({ toolEvents: stub, messages: [
      { role: 'assistant', content: 'Есть 17:00 в среду. Подойдёт?' }, { role: 'user', content: 'да' }] });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-23T17:00:00+03:00' }))
      .mockResolvedValueOnce(textResp('Перенесла на 17:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    await expect(rescheduleHandler.mock.results[0].value).resolves.toMatchObject({ rescheduled: true });
    expect(out.falseSuccess).toBe(false);
  });

  test('протухший журнал (> 30 мин) evidence не засевает', async () => {
    const stub = makeToolEventsStub();
    stub.mod.loadRecent = jest.fn(async () => [{
      tool: 'get_available_slots', input: { staff_yc_id: 1 }, result: { slots: [slot('17:00')] },
      is_error: false, delivered: true, age_ms: 45 * 60 * 1000,
    }]);
    const deps = mk({ toolEvents: stub });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-23T17:00:00+03:00' }))
      .mockResolvedValueOnce(textResp('Уточню расписание — какой день удобен?'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    await expect(rescheduleHandler.mock.results[0].value).resolves.toMatchObject({ unverified_slot: true });
  });

  test('recentDialogText — последние три блока транскрипта без меток времени', async () => {
    const deps = mk({ messages: [
      { role: 'user', content: '[19.09 08:00] старое' },
      { role: 'assistant', content: '[19.09 08:01] совсем старое' },
      { role: 'user', content: '[19.09 08:02] перенесите' },
      { role: 'assistant', content: '[19.09 08:03] Есть 17:00, подойдёт?' },
      { role: 'user', content: '[19.09 08:04] да' },
    ] });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 2, date: '2026-09-23' }))
      .mockResolvedValueOnce(textResp('ок'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    const ctx = deps.registry.handlers.get_available_slots.mock.calls[0][2];
    expect(ctx.recentDialogText).toBe('перенесите\nЕсть 17:00, подойдёт?\nда');
    expect(ctx.recentDialogText).not.toMatch(/\[19\.09/);
  });

  // Инцидент 2026-09-19, ход 6: «Днем не могу» само по себе не сужает половину
  // дня, но дизъюнкция «или утро, или вечер» звучала двумя сообщениями раньше —
  // get_available_slots её находит, только если получает недавние сообщения
  // ПАЦИЕНТА (не Милы) текущим последним.
  test('patientRecentTexts — сообщения пациента, текущее последним, без реплик Милы', async () => {
    const deps = mk({ messages: [
      { role: 'user', content: '[19.09 08:00] Или утро или ближе к вечеру' },
      { role: 'assistant', content: '[19.09 08:01] на вечер тоже всё расписано, 13:30/14:00/14:30' },
      { role: 'user', content: '[19.09 08:02] Нет' },
      { role: 'user', content: '[19.09 08:02] Днем не могу' },
    ] });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 2, date: '2026-09-23' }))
      .mockResolvedValueOnce(textResp('ок'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    const ctx = deps.registry.handlers.get_available_slots.mock.calls[0][2];
    expect(ctx.patientRecentTexts).toEqual([
      'Или утро или ближе к вечеру', 'Нет', 'Днем не могу',
    ]);
  });

  test('отказ YClients на reschedule_booking → bookingFailed (паритет с create_booking)', async () => {
    const deps = mk({ handlers: { reschedule_booking: jest.fn(async () => ({ error: 'Превышен лимит запросов' })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-21T10:00:00+03:00' }))
      .mockResolvedValueOnce(textResp('Посмотрела расписание, на утро понедельника всё расписано.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(out.bookingFailed).toBe(true);
    // Переигровки нет (слоты не перезапрошены, времени в реплике нет) → диспетчер переведёт.
    expect(out.bookingFailRecoverable).toBe(false);
  });

  test('успешный перенос после провала того же хода — не провал (bookingSucceeded)', async () => {
    const h = jest.fn()
      .mockResolvedValueOnce({ error: 'Превышен лимит запросов' })
      .mockResolvedValueOnce({ rescheduled: true, record_id: 5, datetime: '2026-09-23T17:00:00+03:00' });
    const deps = mk({ handlers: { reschedule_booking: h } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-23T17:00:00+03:00' }))
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-23T17:00:00+03:00' }, 'c2'))
      .mockResolvedValueOnce(textResp('Перенесла на 17:00.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(out.bookingFailed).toBe(false);
    expect(out.falseSuccess).toBe(false);
  });

  test('reschedule_booking wrong_service — исходный tool-call путь не ломается (смок-тест)', async () => {
    const deps = mk({ handlers: {
      reschedule_booking: jest.fn(async () => ({ invalid_args: true, wrong_service: true, error: 'слот под другую услугу' })),
    } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-25T16:30:00+03:00' }))
      .mockResolvedValueOnce(textResp('Секунду, уточню ещё раз.'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  // isWriteHint (orchestrator.js) должен знать про wrong_service: без него
  // isError && WRITE_TOOLS.has('reschedule_booking') && !isWriteHint(result)
  // ставит writeErrored=true, а checkUnbackedUnavailability(text, {writeErrored})
  // именно этим флагом ОБХОДИТСЯ (reply-guard.js) — словесное «занято»/«всё
  // расписано» без единого слот-вызова за ход проезжало бы к пациенту
  // непроверенным. За ход не было ни одного get_available_slots и в журнале
  // (loadRecent) пусто, поэтому единственная причина не поймать «занято» —
  // именно writeErrored, выставленный wrong_service.
  //
  // ГОТЧА: боевой reschedule-booking.js всегда кладёт wrong_service ВМЕСТЕ с
  // invalid_args:true (см. isHintResult там же) — а invalid_args САМ ПО СЕБЕ
  // уже входит в isWriteHint и до этого фикса, поэтому результат с ОБОИМИ
  // полями не отличает старую и новую версию функции (проверено: с таким
  // результатом тест зеленел и на отменённом фиксе). Тест намеренно даёт
  // reschedule_booking результат с ОДНИМ wrong_service, без invalid_args, —
  // это изолирует именно новый терм `|| res.wrong_service` в OR-цепочке.
  test('wrong_service НЕ выставляет writeErrored: «занято» без слот-вызова всё равно ловится unbacked_unavailability', async () => {
    const deps = mk({ handlers: {
      reschedule_booking: jest.fn(async () => ({ wrong_service: true, error: 'слот под другую услугу' })),
    } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 5, datetime: '2026-09-25T16:30:00+03:00' }))
      .mockResolvedValueOnce(textResp('На этот день, к сожалению, всё расписано.'))
      .mockResolvedValueOnce(textResp('Уточню варианты и вернусь с точным временем.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    // writeErrored остаётся false → checkUnbackedUnavailability НЕ обходится →
    // жёсткое нарушение → корректирующий довызов (3-й createMessage).
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    expect(out.replies[0]).not.toMatch(/расписано/);
  });
});

describe('reply-guard: «занято» без слот-вызова и повтор отвергнутого (инцидент 2026-09-19)', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');

  test('ход 1: «всё расписано» без единого слот-вызова → корректирующий довызов', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({
      messages: [{ role: 'user', content: 'Можно перенести на пн утро?' }], watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Посмотрела расписание Татьяны, на утро понедельника у неё уже всё расписано.'))
      .mockResolvedValueOnce(textResp('Сейчас уточню расписание. Подскажите, в какую половину дня удобнее?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fix = deps.provider.createMessage.mock.calls[1][0].messages.at(-1).content;
    expect(fix).toMatch(/ни один инструмент/i);
    expect(fix).toMatch(/всё расписано/);
    expect(out.replies[0]).toMatch(/уточню расписание/);
  });

  test('после слот-вызова «всё расписано» — довызова нет', async () => {
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => ({ slots: [] })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 2, date: '2026-09-21' }))
      .mockResolvedValueOnce(textResp('На понедельник, к сожалению, всё расписано. Посмотрим другой день?'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  test('ход 6: отказ пациента + повтор времён прошлой реплики без вызовов → довызов', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({
      messages: [
        { role: 'assistant', content: '[19.09 09:27] Есть 13:30, 14:00 и 14:30. Подходит?' },
        { role: 'user', content: '[19.09 09:27] Нет\nДнем не могу' },
      ], watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Понимаю. Могу предложить среду на 13:30, 14:00 или 14:30.'))
      .mockResolvedValueOnce(textResp('Понимаю. Посмотрим другой день — какой удобен?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fix = deps.provider.createMessage.mock.calls[1][0].messages.at(-1).content;
    expect(fix).toMatch(/только что отказался/);
    expect(fix).toMatch(/13:30, 14:00, 14:30/);
    expect(out.replies[0]).toMatch(/другой день/);
  });
});

// ── Лишний вопрос «на какую процедуру» при одной записи (2026-09-19, 79096664042) ──
describe('reply-guard: лишний вопрос про процедуру при одной активной записи', () => {
  const NOW = Date.parse('2026-09-19T19:01:00+03:00');
  const REC = {
    record_id: 1981003965, datetime: '2026-09-20T17:40:00+03:00',
    services: ['Миотокс 1ед'], staff_name: 'Гаджиева Пери',
  };

  test('«перенесите на пятницу» + вопрос про процедуру → корректирующий довызов', async () => {
    const deps = makeDeps({
      listBookings: { run: jest.fn(async () => ({ bookings: [REC] })) },
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Перенесите, пожалуйста, на пятницу' }], watermark: 100 })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Здравствуйте! Уточните, пожалуйста, на какую процедуру вас записать в пятницу?'))
      .mockResolvedValueOnce(textResp('Здравствуйте! На пятницу вам удобнее в первой или во второй половине дня?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79096664042' }, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fix = deps.provider.createMessage.mock.calls[1][0].messages.at(-1).content;
    expect(fix).toMatch(/на какую процедуру/i);
    expect(fix).toMatch(/1981003965/);
    expect(out.replies[0]).toMatch(/половине дня/);
  });

  test('несколько записей — вопрос «какую именно» не трогаем', async () => {
    const deps = makeDeps({
      listBookings: { run: jest.fn(async () => ({ bookings: [REC, { ...REC, record_id: 2 }] })) },
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Перенесите, пожалуйста, на пятницу' }], watermark: 100 })) },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('У вас несколько записей — уточните, какую именно перенести?'));
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79096664042' }, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
  });
});

// ── Живой прогон 2026-09-19: исправленная реплика повторно не проверялась ────
// Довызов без инструментов убирал выдуманное время и СОЧИНЯЛ новое («суббота
// 26 сентября, 10:00» — у мастера выходной, времени ни в одной выдаче нет).
describe('телеметрия продаж — только исходный черновик (07.10.2026)', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const msgs = [{ role: 'user', content: 'Хочу записаться на чистку на завтра' }];
  const salesWarns = () => mockLogger.warn.mock.calls.map(c => String(c[0]))
    .filter(l => /question_instead_of_offer|price_without_next_step/.test(l));

  test('исходный черновик с вопросом о дне — question_instead_of_offer в логе', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Какой день и половина дня вам удобнее?'));
    await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(salesWarns()).toHaveLength(1);
  });

  test('исправленный довызовом текст («какой день…») телеметрию продаж не раздувает', async () => {
    mockLogger.warn.mockClear();
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Могу предложить 18:00.'))
      .mockResolvedValueOnce(textResp('Какой день и половина дня вам удобнее?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    expect(out.replies[0]).toMatch(/Какой день/);
    expect(mockLogger.warn.mock.calls.some(c => /после довызова 1/.test(String(c[0])))).toBe(false);
    expect(salesWarns()).toEqual([]);
  });
});

describe('reply-guard: повторная проверка после довызова', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const msgs = [{ role: 'assistant', content: 'Есть 13:30 и 14:00.' }, { role: 'user', content: 'Днем не могу' }];

  test('второй довызов, если исправленный текст снова с выдуманным временем', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Могу предложить 18:00 или 18:30.'))
      .mockResolvedValueOnce(textResp('Может быть, субботу 26 сентября? У Татьяны есть окошки утром, например в 10:00.'))
      .mockResolvedValueOnce(textResp('Понимаю. Посмотрим другой день — какой удобен?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    expect(out.replies[0]).toMatch(/другой день/);
  });

  test('после двух довызовов нарушение осталось → детерминированный запасной текст', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Могу предложить 18:00.'))
      .mockResolvedValueOnce(textResp('Тогда 19:00?'))
      .mockResolvedValueOnce(textResp('Или 19:30.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(3);
    expect(out.replies).toHaveLength(1);
    expect(replyGuardMod.extractTimes(out.replies[0])).toEqual([]);
    expect(out.replies[0]).toBe(replyGuardMod.SAFE_FALLBACK_TEXT);
    expect(out.replies[0]).toMatch(/другое время|другого специалиста/);
    expect(out.replies[0]).not.toMatch(/какой день|половина дня/i);
  });

  test('«всё расписано» без вызова в этом ходу, но со СВЕЖЕЙ выдачей слотов в журнале — подкреплено, довызова нет', async () => {
    const stub = makeToolEventsStub();
    stub.mod.loadRecent = jest.fn(async () => [{
      tool: 'get_sequential_slots', input: { date: '2026-09-23' },
      result: { variants: [{ type: 'same_staff', date: '2026-09-23', staff: [], starts: [{ time: '13:30', chain: [] }] }] },
      is_error: false, delivered: true, age_ms: 2 * 60 * 1000,
    }]);
    const deps = makeDeps({ toolEvents: stub, history: { loadTranscript: jest.fn(async () => ({
      messages: [{ role: 'assistant', content: 'Есть 13:30.' }, { role: 'user', content: 'Или утро или ближе к вечеру' }], watermark: 100 })) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Вечером в среду у Татьяны всё расписано, первая запись возможна с 13:30.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.replies[0]).toMatch(/всё расписано/);
  });

  test('get_sequential_slots с preferred_staff_not_working → «всё занято» заменяется фактом графика', async () => {
    const deps = makeDeps({ handlers: { get_sequential_slots: jest.fn(async () => ({
      requested_date: '2026-09-21', variants: [], preferred_staff_not_working: true,
      staff_name: 'Богатырева Татьяна', staff_next_working_date: '2026-09-23',
    })) } });
    deps.registry.schemas.push({ name: 'get_sequential_slots' });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_sequential_slots', { date: '2026-09-21', preferred_staff_yc_id: 1, services: [{ service_yc_id: 1 }, { service_yc_id: 2 }] }))
      .mockResolvedValueOnce(textResp('У Татьяны на утро понедельника всё занято.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    expect(out.replies[0]).toMatch(/не работает|не принимает|выходн/i);
    expect(out.replies[0]).not.toMatch(/всё занято/);
  });
});

describe('продолжение записи: пустые слоты выбранного мастера', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const result = {
    slots: [], staff_name: 'Гатауллина Юлия',
    alternative_staff: [{ staff_yc_id: 2, name: 'Аида',
      slots: [{ time: '15:00', datetime: '2026-09-21T15:00:00+03:00' }],
      offer_slots: [{ time: '15:00', datetime: '2026-09-21T15:00:00+03:00' }] }],
  };
  const history = { loadTranscript: jest.fn(async () => ({ messages: [
    { role: 'user', content: 'Хочу на чистку 21 сентября' },
    { role: 'assistant', content: 'У Юлии 21 сентября свободное время есть в течение дня. Вам удобнее до обеда или после?' },
    { role: 'user', content: 'А после обеда?' },
  ], watermark: 100 })) };

  test('правдивое «свободного времени нет» не уходит в повторные исправления', async () => {
    const reply = 'В среду, 16 декабря, Пери Исамудиновна не принимает, а в пятницу, 18 декабря, свободного времени нет. Посмотреть более поздние даты?';
    const deps = makeDeps({ handlers: { get_available_slots: jest.fn(async () => ({
      slots: [], staff_name: 'Гаджиева Пери',
      alternative_staff: [{ staff_yc_id: 2, name: 'Аида',
        slots: [{ time: '15:00', datetime: '2026-12-16T15:00:00+03:00' }] }],
    })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', { staff_yc_id: 1, service_yc_id: 900, date: '2026-12-18' }))
      .mockResolvedValueOnce(textResp(reply))
      .mockResolvedValueOnce(textResp(reply))
      .mockResolvedValueOnce(textResp(reply));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: Date.parse('2026-12-12T09:00:00+03:00') });
    expect(out.replies).toEqual([reply]);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  });

  test('реальное окно альтернативы доходит без довызовов и повторного вопроса', async () => {
    const deps = makeDeps({ history, handlers: { get_available_slots: jest.fn(async () => result) } });
    deps.config = { ...require('./config'), AGENT_CONSULTATIVE_GUIDE: true };
    const good = 'После обеда у Юлии 21 сентября свободного времени нет. У Аиды есть окошко в 15:00. Записать вас к ней?';
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_available_slots', {
        staff_yc_id: 1, service_yc_id: 900, date: '2026-09-21', day_part: 'afternoon',
      }))
      .mockResolvedValueOnce(textResp(good))
      .mockResolvedValueOnce(textResp('У Аиды 21 сентября есть окошко в 15:00. Записать вас к ней?'))
      .mockResolvedValueOnce(textResp('У Аиды 21 сентября есть окошко в 15:00. Записать вас к ней?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(out.replies).toEqual([good]);
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    expect(deps.registry.handlers.get_available_slots).toHaveBeenCalledWith(1, {
      staff_yc_id: 1, service_yc_id: 900, date: '2026-09-21', day_part: 'afternoon',
    }, expect.any(Object));
    expect(deps.provider.createMessage.mock.calls[0][0].system)
      .toContain('уточнение только половины дня не сбрасывает этот вариант');
  });
});

// Реплика, подменённая кодом (запасной текст / факт графика), — не ответ модели
// о цене: price-followthrough её не трогает (флаг replyReplaced), даже если
// пациент спрашивал цену. Шпион доказывает, что гейт не вызывался вовсе.
describe('price-followthrough не трогает реплику, подменённую кодом', () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const pfMod = require('./services/agent/price-followthrough');
  let spy;
  beforeEach(() => { spy = jest.spyOn(pfMod, 'applyPriceFollowthrough'); });
  afterEach(() => spy.mockRestore());

  test('контроль: обычная реплика о цене проходит через гейт', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({
      messages: [{ role: 'user', content: 'Сколько стоит чистка?' }], watermark: 100 })) } });
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Чистка стоит 6 500 ₽.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(out.replies[0]).toContain(pfMod.STEP_QUESTION);
  });

  test('SAFE_FALLBACK_TEXT → гейт не вызывается', async () => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages: [
      { role: 'assistant', content: 'Есть 13:30 и 14:00.' },
      { role: 'user', content: 'Сколько стоит чистка? Днем не могу' }], watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Чистка стоит 6 500 ₽, могу предложить 18:00.'))
      .mockResolvedValueOnce(textResp('Чистка стоит 6 500 ₽. Тогда 19:00.'))
      .mockResolvedValueOnce(textResp('Чистка стоит 6 500 ₽. Или 19:30.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(out.replies).toEqual([replyGuardMod.SAFE_FALLBACK_TEXT]);
    expect(spy).not.toHaveBeenCalled();
  });

  test('факт графика вместо «всё занято» → гейт не вызывается', async () => {
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({
        messages: [{ role: 'user', content: 'Сколько стоит чистка с пилингом у Татьяны в понедельник?' }], watermark: 100 })) },
      handlers: { get_sequential_slots: jest.fn(async () => ({
        requested_date: '2026-09-21', variants: [], preferred_staff_not_working: true,
        staff_name: 'Богатырева Татьяна', staff_next_working_date: '2026-09-23',
      })) },
    });
    deps.registry.schemas.push({ name: 'get_sequential_slots' });
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('get_sequential_slots', { date: '2026-09-21', preferred_staff_yc_id: 1, services: [{ service_yc_id: 1 }, { service_yc_id: 2 }] }))
      .mockResolvedValueOnce(textResp('Стоит 9 000 ₽, но у Татьяны на понедельник всё занято.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(out.replies[0]).toMatch(/не работает|не принимает|выходн/i);
    expect(spy).not.toHaveBeenCalled();
  });
});

// Второй живой прогон 2026-09-19: staff_name из preferred_staff_not_working делал
// мастера «пустым», и честная реплика «во вторник выходной, в среду к ней 13:30»
// гасилась как чужое время (alien_time_attribution) — вплоть до запасного текста.
test('стыковка: выходной на запрошенную дату + старты мастера на другую дату → его время законно', async () => {
  const NOW = Date.parse('2026-09-19T09:00:00+03:00');
  const deps = makeDeps({ handlers: { get_sequential_slots: jest.fn(async () => ({
    requested_date: '2026-09-22', preferred_staff_not_working: true,
    staff_name: 'Богатырева Татьяна', staff_next_working_date: '2026-09-23',
    variants: [
      { type: 'same_staff', date: '2026-09-23', staff: [{ yc_id: 1, name: 'Богатырева Татьяна' }],
        starts: [{ time: '13:30', chain: [{ datetime: '2026-09-23T13:30:00+03:00', staff_yc_id: 1 }] },
                 { time: '14:00', chain: [{ datetime: '2026-09-23T14:00:00+03:00', staff_yc_id: 1 }] }] },
      { type: 'other_staff', date: '2026-09-22', staff: [{ yc_id: 2, name: 'Гатауллина Юлия' }],
        starts: [{ time: '10:00', chain: [{ datetime: '2026-09-22T10:00:00+03:00', staff_yc_id: 2 }] }] },
    ],
  })) } });
  deps.registry.schemas.push({ name: 'get_sequential_slots' });
  const reply = 'Во вторник, 22 сентября, у Татьяны выходной. Ближайший рабочий день — среда, 23 сентября: могу предложить к ней 13:30 или 14:00. Если принципиален вторник — Юлия в 10:00.';
  deps.provider.createMessage
    .mockResolvedValueOnce(toolResp('get_sequential_slots', { date: '2026-09-22', preferred_staff_yc_id: 1, services: [{ service_yc_id: 1 }, { service_yc_id: 2 }] }))
    .mockResolvedValueOnce(textResp(reply));
  const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
  expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  expect(out.replies).toEqual([reply]);
});

// Третий живой прогон 2026-09-19: «Татьяне на среду, 23 сентября … 10:00» прошло
// плоскую сверку (10:00 было у Юлии на понедельник в журнале). Теперь время
// сверяется по паре «дата + мастер», и довызов получает РЕАЛЬНУЮ выдачу даты.
describe('offer-attribution в оркестраторе: время по паре «дата + мастер»', () => {
  const NOW = Date.parse('2026-09-19T12:50:00+03:00');   // суббота
  const slot = (date, t) => ({ time: t, datetime: `${date}T${t}:00+03:00`, seance_length: 3000 });
  const journal = () => {
    const stub = makeToolEventsStub();
    stub.mod.loadRecent = jest.fn(async () => [
      { tool: 'get_available_slots', input: { staff_yc_id: 3356928, date: '2026-09-21' },
        result: { slots: [], staff_name: 'Богатырева Татьяна', staff_not_working: true,
          alternative_staff: [{ staff_yc_id: 1914276, name: 'Гатауллина Юлия', slots: [slot('2026-09-21', '10:00'), slot('2026-09-21', '10:30')] }] },
        is_error: false, delivered: true, age_ms: 3 * 60 * 1000 },
      { tool: 'get_sequential_slots', input: { date: '2026-09-23', preferred_staff_yc_id: 3356928 },
        result: { variants: [{ type: 'same_staff', date: '2026-09-23', staff: [{ yc_id: 3356928, name: 'Богатырева Татьяна' }],
          starts: ['13:30', '14:00'].map(t => ({ time: t, chain: [{ datetime: `2026-09-23T${t}:00+03:00`, staff_yc_id: 3356928, staff_name: 'Богатырева Татьяна' }] })) }] },
        is_error: false, delivered: true, age_ms: 2 * 60 * 1000 },
    ]);
    return stub;
  };
  const msgs = [{ role: 'assistant', content: 'В понедельник у Татьяны выходной.' }, { role: 'user', content: 'Вт время?' }];
  // Блок памяти в промпте (в бою его рендерит tool-memory из тех же строк журнала):
  // плоский unverified_offer иначе счёл бы 13:30/14:00 неподтверждёнными.
  const memory = { renderMemory: jest.fn(() => ({ lines: ['показала: 21.09 Юлия 10:00, 10:30; 23.09 Татьяна 13:30, 14:00'], dropped: 0 })) };

  test('Татьяна + среда + 10:00 (время Юлии с понедельника) → довызов с реальной выдачей среды', async () => {
    const deps = makeDeps({ toolEvents: journal(), toolMemory: memory, history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Либо к вашему мастеру Татьяне на среду, 23 сентября. У неё есть свободное время, например, в 10:00.'))
      .mockResolvedValueOnce(textResp('К Татьяне на среду, 23 сентября, есть 13:30 или 14:00. Подойдёт?'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    const fix = deps.provider.createMessage.mock.calls[1][0].messages.at(-1).content;
    expect(fix).toMatch(/на ЭТУ дату у ЭТОГО мастера/);
    expect(fix).toMatch(/23\.09 10:00 у Богатырева Татьяна/);
    expect(fix).toMatch(/13:30, 14:00/);
    expect(out.replies[0]).toMatch(/13:30 или 14:00/);
  });

  test('честная реплика — Юлия пн 10:00, Татьяна ср 13:30 — без довызова', async () => {
    const deps = makeDeps({ toolEvents: journal(), toolMemory: memory, history: { loadTranscript: jest.fn(async () => ({ messages: msgs, watermark: 100 })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce(textResp('Во вторник у Татьяны выходной. К Юлии в понедельник в 10:00, либо к Татьяне в среду, 23 сентября, в 13:30.'));
    const out = await orchestrator.runDialog(1, 'k', { deps, nowMs: NOW });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.replies[0]).toMatch(/13:30/);
  });
});

test('trusted completed confirmation is returned without claiming a booking write', async () => {
  const deps = makeDeps({ history: { conversationComplete: jest.fn(async () => true) } });
  deps.provider.createMessage.mockResolvedValue(textResp('Ждём вас!'));
  const out = await orchestrator.runDialog(17, 'synthetic-dialog', { deps });
  expect(out.conversationComplete).toBe(true);
  expect(out.writeSucceeded).toBe(false);
  expect(deps.history.conversationComplete).toHaveBeenCalledWith(17, 'synthetic-dialog');
});

test('illness blocks followups without pretending that a pending cancellation is complete', async () => {
  const deps = makeDeps({ history: { followupStopReason: jest.fn(async () => 'client_unavailable') } });
  deps.provider.createMessage.mockResolvedValue(textResp('Уточните, пожалуйста, время записи.'));
  const out = await orchestrator.runDialog(17, 'synthetic-dialog', { deps });
  expect(out.followupStopReason).toBe('client_unavailable');
  expect(out.conversationComplete).toBe(false);
  expect(out.writeSucceeded).toBe(false);
  expect(out.replies.length).toBeGreaterThan(0);
});

describe('structured additional proposal lifecycle', () => {
  const proposals = require('./services/agent/additional-proposals');
  const nowMs = Date.parse('2026-10-05T09:00:00Z');
  const target = { service_yc_id: 101, staff_yc_id: 7, datetime: '2026-10-18T17:00:00+03:00' };
  const old = { record_id: 501, service_yc_ids: [101], staff_yc_id: 7,
    datetime: '2026-10-09T16:00:00+03:00', services: ['Тестовая услуга'], staff_name: 'Тестовый специалист' };
  const offerText = 'Дополнительный визит: Тестовая услуга, Тестовый специалист, 18.10.2026 в 17:00. Все прежние записи сохраняем. Оформить?';
  afterEach(() => proposals._reset());
  test('prepare ends tool batch; undelivered offer cannot appear as actionable context', async () => {
    const prepare = jest.fn(async (salon, args, ctx) => {
      const p = proposals.prepare(salon, ctx, args, offerText);
      return { proposal_id: p.id, proposal_text: p.text };
    });
    const deps = makeDeps({ handlers: { prepare_additional_booking: prepare },
      listBookings: { run: jest.fn(async () => ({ bookings: [old] })) } });
    const response = toolResp('prepare_additional_booking', target);
    response.toolCalls.push({ id: 'bad', name: 'create_booking', input: { ...target, patient_confirmed: true } });
    deps.provider.createMessage.mockResolvedValueOnce(response);
    const out = await orchestrator.runDialog(1, 'structured', { deps, nowMs, ctx: { phone: 'test-owner' } });
    expect(out.additionalProposalId).toBeTruthy();
    expect(out.replies.join('\n')).toContain(offerText);
    expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
    expect(out.falseSuccess).toBe(false);
    expect(proposals.offered(1, { dialogKey: 'structured', nowMs, clientPhone: 'test-owner', previousAssistantText: out.replies.join('\n') })).toBeNull();
  });
  test('delivered offer reaches prompt and server context on the next patient turn', async () => {
    const ctx = { dialogKey: 'structured', nowMs, clientPhone: 'test-owner', liveBookings: [old], patientWatermark: nowMs / 1000 + 2 };
    const p = proposals.prepare(1, ctx, target, offerText);
    proposals.markSent(1, 'structured', p.id, [offerText], nowMs);
    const guard = require('./services/agent/booking-write-guard');
    const write = jest.fn(async () => ({ created: true, record_id: 900 }));
    const handler = jest.fn(async (salon, args, toolCtx) => {
      const rejection = proposals.rejection(salon, args, toolCtx);
      if (rejection) return rejection;
      return guard.creationRejection(args, guard.withAdditionalProposal(toolCtx, args)) || write();
    });
    const deps = makeDeps({ handlers: { create_booking: handler },
      listBookings: { run: jest.fn(async () => ({ bookings: [old] })) },
      history: { loadTranscript: jest.fn(async () => ({ messages: [
        { role: 'user', content: 'Хочу ещё один визит. Старую запись не переносим.' },
        { role: 'assistant', content: offerText },
        { role: 'user', content: 'Да, старую запись не трогаем' },
      ], watermark: nowMs / 1000 + 2 })) } });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('create_booking', { ...target, proposal_id: p.id, patient_confirmed: true }))
      .mockResolvedValueOnce(textResp('Дополнительная запись оформлена.'));
    const out = await orchestrator.runDialog(1, 'structured', { deps, nowMs, ctx: { phone: 'test-owner' } });
    expect(deps.provider.createMessage.mock.calls[0][0].system).toContain(p.id);
    expect(handler.mock.calls[0][2].additionalProposalId).toBe(p.id);
    expect(write).toHaveBeenCalledTimes(1);
    expect(out.writeSucceeded).toBe(true);
  });
  test('additional confirmation cannot be repurposed to move an existing visit', async () => {
    const ctx = { dialogKey: 'structured', nowMs, clientPhone: 'test-owner', liveBookings: [old] };
    const p = proposals.prepare(1, ctx, target, offerText);
    proposals.markSent(1, 'structured', p.id, [offerText], nowMs);
    const move = jest.fn(async () => ({ rescheduled: true }));
    const deps = makeDeps({ handlers: { reschedule_booking: move },
      listBookings: { run: jest.fn(async () => ({ bookings: [old] })) },
      history: { loadTranscript: jest.fn(async () => ({ messages: [
        { role: 'user', content: 'Нужен дополнительный визит' },
        { role: 'assistant', content: offerText },
        { role: 'user', content: 'Да' },
      ], watermark: nowMs / 1000 + 2 })) } });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('reschedule_booking', { record_id: 501, datetime: target.datetime, patient_confirmed: true }))
      .mockResolvedValueOnce(textResp('Вы подтверждаете дополнительный визит?'));
    const out = await orchestrator.runDialog(1, 'structured', { deps, nowMs, ctx: { phone: 'test-owner' } });
    expect(move).not.toHaveBeenCalled();
    expect(out.writeSucceeded).toBe(false);
    expect(out.followupStopReason).toBe('booking_confirmation_required');
  });
  test('identical rejected write is not executed again in the model loop', async () => {
    const write = jest.fn(async () => ({ needs_confirmation: true, invalid_args: true, error: 'Нужно предложение' }));
    const deps = makeDeps({ handlers: { create_booking: write } });
    deps.provider.createMessage.mockResolvedValueOnce(toolResp('create_booking', target))
      .mockResolvedValueOnce(toolResp('create_booking', target))
      .mockResolvedValueOnce(textResp('Уточните, нужен ли дополнительный визит.'));
    await orchestrator.runDialog(1, 'structured', { deps, nowMs });
    expect(write).toHaveBeenCalledTimes(1);
  });
});

// ── Справка об услуге: предвызов КБ кодом на вопросе о цене (07.10.2026) ──
describe('предвызов КБ: справка об услуге', () => {
  const FACT_HEAD = 'СПРАВКА ОБ УСЛУГЕ (найдена автоматически';
  const CTX = 'Чистка лица\nУльтразвук и механика, уход после процедуры.\nПриём с 10:00 до 21:00.';
  function factDeps(text, kbResult) {
    const kbHandler = jest.fn(async () => kbResult);
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: text }], watermark: 500 })),
        lastOutgoingAuthor: jest.fn(async () => 'agent'),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Ответ' });
    return { deps, kbHandler };
  }

  test('вопрос о цене → КБ вызвана кодом, справка в промпте без ЧЧ:ММ', async () => {
    const { deps, kbHandler } = factDeps('Сколько стоит чистка лица?', { found: true, context: CTX, sources: [] });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).toHaveBeenCalledWith(1, { query: 'Сколько стоит чистка лица?' }, expect.any(Object));
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).toContain(FACT_HEAD);
    const block = system.slice(system.indexOf(FACT_HEAD));
    expect(block).toContain('Ультразвук и механика');
    expect(block).not.toMatch(/10:00/);
  });

  test('справка берётся из третьего подходящего фрагмента, не из общего первого', async () => {
    const { cleaningSearchResult } = require('./services/agent/__fixtures__/kb-real-chunks');
    const { deps, kbHandler } = factDeps('Сколько стоит чистка лица?', { found: true, ...cleaningSearchResult() });
    await orchestrator.runDialog(1, 'synthetic-ranked-facts', { deps });
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    const block = system.slice(system.indexOf(FACT_HEAD));
    expect(block).toContain('Профессиональное очищение кожи');
    expect(block).toContain('Комбинированная чистка лица и спины');
    expect(block).not.toContain('Эстетические процедуры по обновлению');
    expect(kbHandler).toHaveBeenCalledTimes(1);
  });

  test('обзор процедур не попадает ни в справку, ни в готовый ответ', async () => {
    const { REAL } = require('./services/agent/__fixtures__/kb-real-chunks');
    const { deps } = factDeps('Сколько стоит чистка лица?', { found: true, context: REAL.peels, sources: [] });
    const reply = 'Чистка лица стоит 6 500 ₽, длительность около 90 минут. Могу подобрать время для записи.';
    deps.provider.createMessage.mockResolvedValue(textResp(reply));
    const result = await orchestrator.runDialog(1, 'synthetic-service-fact', { deps });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain(FACT_HEAD);
    expect(result.replies).toEqual([reply]);
  });

  test('справка по конкретной услуге доступна модели, цельный ответ сохраняется', async () => {
    const { REAL } = require('./services/agent/__fixtures__/kb-real-chunks');
    const { deps } = factDeps('Сколько стоит чистка лица?', { found: true, context: REAL.cleaning, sources: [] });
    const reply = 'Комбинированная чистка лица — 6 500 ₽. Этапы очищения специалист подбирает по состоянию кожи. Подобрать время?';
    deps.provider.createMessage.mockResolvedValue(textResp(reply));
    const result = await orchestrator.runDialog(1, 'synthetic-service-fact', { deps });
    const system = deps.provider.createMessage.mock.calls[0][0].system;
    expect(system).toContain(FACT_HEAD);
    expect(system).toContain('Профессиональное очищение кожи');
    expect(system).toContain('именно к процедуре, цену которой называешь');
    expect(result.replies).toEqual([reply]);
  });

  test('статья не про услугу из вопроса → блока нет', async () => {
    const { deps } = factDeps('Сколько стоит ботокс?', { found: true, context: CTX, sources: [] });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain(FACT_HEAD);
  });

  test('не вопрос о цене → предвызова нет', async () => {
    const { deps, kbHandler } = factDeps('Запишите на пятницу', { found: true, context: CTX, sources: [] });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('AGENT_SERVICE_FACT_PREFETCH=false → предвызова нет', async () => {
    const { deps, kbHandler } = factDeps('Сколько стоит чистка?', { found: true, context: CTX, sources: [] });
    deps.config = { ...require('./config'), AGENT_SERVICE_FACT_PREFETCH: false };
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('сбой КБ → ход штатный, без блока', async () => {
    const { deps } = factDeps('Сколько стоит чистка?', null);
    deps.registry.handlers.search_knowledge_base = jest.fn(async () => { throw new Error('rag down'); });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain(FACT_HEAD);
  });

  test('зависшая КБ обрывается таймаутом → ход штатный, без блока', async () => {
    const { deps } = factDeps('Сколько стоит чистка?', null);
    deps.registry.handlers.search_knowledge_base = jest.fn(() => new Promise(() => {}));
    deps.serviceFactTimeoutMs = 20;
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(deps.provider.createMessage.mock.calls[0][0].system).not.toContain(FACT_HEAD);
  });

  test('таймаут справки общий с воркером напоминаний', () => {
    const sf = require('./services/agent/service-fact');
    expect(sf.SERVICE_FACT_TIMEOUT_MS).toBe(require('./services/agent/followup-worker').SERVICE_FACT_TIMEOUT_MS);
    expect(sf.SERVICE_FACT_TIMEOUT_MS).toBeLessThanOrEqual(10000);
  });

  test('перегенерация с другим вопросом о цене → справка заменяется, без устаревшей', async () => {
    const CHIST = 'Чистка лица\nУльтразвук и механика, уход после процедуры.';
    const PIL = 'Пилинг\nХимический пилинг ретиноевый, обновляет верхний слой кожи.';
    let loads = 0;
    let checks = 0;
    const kbHandler = jest.fn(async (_s, { query }) => ({ found: true, sources: [],
      context: /пилинг/i.test(query) ? PIL : CHIST }));
    const deps = makeDeps({
      history: {
        loadTranscript: jest.fn(async () => ({ watermark: 100 + loads,
          messages: [{ role: 'user', content: ++loads === 1 ? 'Сколько стоит чистка?' : 'А сколько стоит пилинг?' }] })),
        hasIncomingAfter: jest.fn(async () => (++checks === 1)),
      },
      handlers: { search_knowledge_base: kbHandler },
    });
    deps.provider.createMessage
      .mockResolvedValueOnce({ assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Первый' })
      .mockResolvedValueOnce({ assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Второй' });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).toHaveBeenCalledTimes(2);
    const sys2 = deps.provider.createMessage.mock.calls[1][0].system;
    expect(sys2).toContain('Химический пилинг');
    expect(sys2).not.toContain('Ультразвук и механика');
  });

  test('голая цена + справка → оркестратор дописывает только шаг', async () => {
    const { deps } = factDeps('Сколько стоит чистка лица?', { found: true, context: CTX, sources: [] });
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Чистка лица стоит 6 500 ₽.' });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    const pfMod = require('./services/agent/price-followthrough');
    expect(res.replies).toEqual([`Чистка лица стоит 6 500 ₽. ${pfMod.STEP_QUESTION}`]);
  });

  test('AGENT_PRICE_FOLLOWTHROUGH=false → голая цена уходит как есть', async () => {
    const { deps } = factDeps('Сколько стоит чистка лица?', { found: true, context: CTX, sources: [] });
    deps.config = { ...require('./config'), AGENT_PRICE_FOLLOWTHROUGH: false };
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Чистка лица стоит 6 500 ₽.' });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(res.replies).toEqual(['Чистка лица стоит 6 500 ₽.']);
  });

  test('ход с успешной записью → цена не дописывается', async () => {
    const { deps } = factDeps('Сколько стоит чистка лица?', { found: true, context: CTX, sources: [] });
    deps.registry.handlers.cancel_booking = jest.fn(async () => ({ cancelled: true, record_id: 5 }));
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage
      .mockResolvedValueOnce({ assistantMsg: { role: 'assistant', content: 'ок' }, text: '',
        toolCalls: [{ id: 't1', name: 'cancel_booking', input: { record_id: 5 } }] })
      .mockResolvedValue({ assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Чистка лица стоит 6 500 ₽.' });
    const res = await orchestrator.runDialog(1, '79001112233', { deps });
    expect(res.writeSucceeded).toBe(true);
    expect(res.replies).toEqual(['Чистка лица стоит 6 500 ₽.']);
  });

  test('перегенерация с тем же вопросом → повторного похода в КБ нет', async () => {
    let checks = 0;
    const { deps, kbHandler } = factDeps('Сколько стоит чистка?', { found: true, context: CTX, sources: [] });
    deps.history.hasIncomingAfter = jest.fn(async () => (++checks === 1));
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage.mockResolvedValue(
      { assistantMsg: { role: 'assistant', content: 'ок' }, toolCalls: [], text: 'Ответ' });
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
    expect(kbHandler).toHaveBeenCalledTimes(1);
    expect(deps.provider.createMessage.mock.calls[1][0].system).toContain(FACT_HEAD);
  });

  test('v2-промпт → предвызова нет', async () => {
    const { deps, kbHandler } = factDeps('Сколько стоит чистка?', { found: true, context: CTX, sources: [] });
    deps.config = { ...require('./config'), AGENT_PROMPT_VERSION: 'v2', AGENT_CATALOG_IN_PROMPT: false };
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('справка пишется в журнал tool-событий', async () => {
    const stub = makeToolEventsStub();
    const { deps } = factDeps('Сколько стоит чистка?', { found: true, context: CTX, sources: [] });
    deps.toolEvents = stub.mod;
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(stub.buffers[0].push.mock.calls.map(c => c[0])).toContain('search_knowledge_base');
  });
});

describe('опасный признак после процедуры — перевод кодом, без модели', () => {
  const rfDeps = (text, extra = {}) => makeDeps({
    history: { loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: text }], watermark: 700 })) },
    ...extra,
  });

  test('«побелела кожа» → escalate, готовый текст, провайдер и журнал не трогаются', async () => {
    const deps = rfDeps('После филлера побелела кожа на губе');
    const res = await orchestrator.runDialog(1, '79001112233', { deps, now: '12:00' });
    expect(deps.provider.createMessage).not.toHaveBeenCalled();
    expect(deps.registry.handlers.escalate_to_operator).toHaveBeenCalledWith(
      1, { reason: 'опасный признак после процедуры (skin_blanching)' }, expect.any(Object));
    expect(res).toMatchObject({ escalated: true, sideEffect: true });
    expect(res.replies).toEqual([require('./services/agent/medical-kb').buildRedFlagReply({ adminOff: false })]);
    expect(deps.state.setWatermark).toHaveBeenCalledWith(1, '79001112233', 700);
    expect(deps.toolEvents.createBuffer).not.toHaveBeenCalled();
  });

  test('ночью — вариант с 103/112', async () => {
    const deps = rfDeps('задыхаюсь после укола');
    const res = await orchestrator.runDialog(1, 'k', { deps, now: '23:30' });
    expect(res.replies[0]).toMatch(/103 или 112/);
  });

  test('перевод не записался → ход к модели, ватермарк ставит штатный путь', async () => {
    const deps = rfDeps('После филлера побелела кожа на губе');
    deps.registry.handlers.escalate_to_operator = jest.fn(async () => { throw new Error('db down'); });
    deps.provider.createMessage.mockResolvedValue(textResp('Ответ'));
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalled();
    expect(res.replies).toEqual(['Ответ']);
  });

  test('escalated:false → тоже к модели', async () => {
    const deps = rfDeps('задыхаюсь', { handlers: { escalate_to_operator: jest.fn(async () => ({ escalated: false })) } });
    deps.provider.createMessage.mockResolvedValue(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.provider.createMessage).toHaveBeenCalled();
  });

  test('AGENT_MEDICAL_RED_FLAGS=false → к модели, без эскалации кодом', async () => {
    const deps = rfDeps('задыхаюсь');
    deps.config = { ...require('./config'), AGENT_MEDICAL_RED_FLAGS: false };
    deps.provider.createMessage.mockResolvedValue(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.escalate_to_operator).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalled();
  });

  test('обычная жалоба без опасного признака → к модели', async () => {
    const deps = rfDeps('После Lumecca покраснение 2 дня, это нормально?');
    deps.provider.createMessage.mockResolvedValue(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.registry.handlers.escalate_to_operator).not.toHaveBeenCalled();
    expect(deps.provider.createMessage).toHaveBeenCalled();
  });
});

describe('медицинский вопрос — база знаний предвызовом кода', () => {
  // Название блока упоминается и в правилах «МЕДИЦИНСКИЕ ГРАНИЦЫ» — сам блок
  // узнаём по заголовку с «(найдены», как в agent-system-prompt.test.js.
  const HEAD = 'СВЕДЕНИЯ ИЗ БАЗЫ ЗНАНИЙ ПО ВОПРОСУ ПАЦИЕНТА (найдены';
  const { medicalSearchResult, PROD_TITLES } = require('./services/agent/__fixtures__/kb-medical-chunks');
  const Q1013 = 'Есть ли вообще смысл делать био, если после второй процедуры прошло больше месяца?';

  function medDeps(text, kbResult, { te, titles = PROD_TITLES } = {}) {
    const kbHandler = jest.fn(async () => kbResult);
    const deps = makeDeps({
      history: { loadTranscript: jest.fn(async () => ({ messages: [{ role: 'user', content: text }], watermark: 900 })) },
      handlers: { search_knowledge_base: kbHandler },
      ...(te ? { toolEvents: te } : {}),
    });
    deps.rag = { listArticleTitles: jest.fn(async () => titles) };
    deps.provider.createMessage.mockResolvedValue(textResp('Ответ'));
    return { deps, kbHandler };
  }
  const systemOf = (deps, i = 0) => deps.provider.createMessage.mock.calls[i][0].system;

  test('вопрос 13.10 → КБ вызвана кодом, в промпте статья #16 без чужой статьи', async () => {
    const { deps, kbHandler } = medDeps(Q1013, medicalSearchResult(['bio0', 'laser', 'bio1']));
    await orchestrator.runDialog(1, '79001112233', { deps });
    expect(deps.rag.listArticleTitles).toHaveBeenCalledWith(1);
    expect(kbHandler).toHaveBeenCalledWith(1, { query: Q1013 }, expect.any(Object));
    const block = systemOf(deps).slice(systemOf(deps).indexOf(HEAD));
    expect(block).toContain('статья «Биоревитализация и Мезотерапия»');
    expect(block).toContain('курс из 3–5 процедур с интервалом в 2–4 недели');
    expect(block).not.toContain('Pacer');
    expect(block).not.toMatch(/₽/);
  });

  test('процедура в предыдущем сообщении — запрос «то + последнее»', async () => {
    const { deps, kbHandler } = medDeps('', medicalSearchResult(['bio0']));
    deps.history.loadTranscript = jest.fn(async () => ({ watermark: 900, messages: [
      { role: 'user', content: 'Хочу на биоревитализацию' },
      { role: 'assistant', content: 'Подскажу!' },
      { role: 'user', content: 'А при диабете можно?' },
    ] }));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).toHaveBeenCalledWith(1, { query: 'Хочу на биоревитализацию А при диабете можно?' }, expect.any(Object));
    expect(systemOf(deps)).toContain(HEAD);
  });

  test('найдено не о той процедуре → блока нет', async () => {
    const { deps } = medDeps(Q1013, medicalSearchResult(['laser']));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(systemOf(deps)).not.toContain(HEAD);
  });

  test('процедура не определена → КБ не вызывается', async () => {
    const { deps, kbHandler } = medDeps('у меня бугорок', medicalSearchResult(['lips']));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('не медицинский вопрос → ни заголовков, ни КБ', async () => {
    const { deps, kbHandler } = medDeps('Запишите на пятницу', medicalSearchResult(['bio0']));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.rag.listArticleTitles).not.toHaveBeenCalled();
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test.each([
    ['заголовки упали', (d) => { d.rag.listArticleTitles = jest.fn(async () => { throw new Error('db down'); }); }],
    ['КБ упала', (d) => { d.registry.handlers.search_knowledge_base = jest.fn(async () => { throw new Error('rag down'); }); }],
    ['КБ зависла', (d) => { d.registry.handlers.search_knowledge_base = jest.fn(() => new Promise(() => {})); d.serviceFactTimeoutMs = 20; }],
    ['заголовки зависли', (d) => { d.rag.listArticleTitles = jest.fn(() => new Promise(() => {})); d.serviceFactTimeoutMs = 20; }],
    ['ответ без fragments', (d) => { d.registry.handlers.search_knowledge_base = jest.fn(async () => ({ found: true, context: 'Биоревитализация и Мезотерапия\nтекст', sources: [] })); }],
  ])('%s → ход штатный, без блока', async (_label, breakIt) => {
    const { deps } = medDeps(Q1013, medicalSearchResult(['bio0']));
    breakIt(deps);
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies).toEqual(['Ответ']);
    expect(systemOf(deps)).not.toContain(HEAD);
  });

  test('журнал попытки получает событие search_knowledge_base', async () => {
    const te = makeToolEventsStub();
    const kb = medicalSearchResult(['bio0']);
    const { deps } = medDeps(Q1013, kb, { te });
    await orchestrator.runDialog(1, 'k', { deps });
    expect(te.buffers[0].push).toHaveBeenCalledWith('search_knowledge_base', { query: Q1013 }, kb, false);
  });

  test('модель повторила тот же запрос → второго похода в КБ нет', async () => {
    const { deps, kbHandler } = medDeps(Q1013, medicalSearchResult(['bio0']));
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage
      .mockResolvedValueOnce(toolResp('search_knowledge_base', { query: Q1013 }))
      .mockResolvedValueOnce(textResp('Ответ'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).toHaveBeenCalledTimes(1);
  });

  test('вопрос и о цене, и медицинский → один поиск на справку и сведения', async () => {
    const text = 'Сколько стоит био при беременности?';
    const { deps, kbHandler } = medDeps(text, medicalSearchResult(['bio0', 'bio1']));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).toHaveBeenCalledTimes(1);
    expect(systemOf(deps)).toContain(HEAD);
  });

  test('вопрос и о цене, и медицинский, КБ зависла → второго поиска нет, ход без блока', async () => {
    const text = 'Сколько стоит био при беременности?';
    const { deps } = medDeps(text, null);
    const hung = jest.fn(() => new Promise(() => {}));
    deps.registry.handlers.search_knowledge_base = hung;
    deps.serviceFactTimeoutMs = 20;
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(hung).toHaveBeenCalledTimes(1);
    expect(res.replies).toEqual(['Ответ']);
    expect(systemOf(deps)).not.toContain(HEAD);
  });

  test('перегенерация с тем же вопросом → КБ один раз, блок на обеих попытках', async () => {
    const { deps, kbHandler } = medDeps(Q1013, medicalSearchResult(['bio0']));
    let checks = 0;
    deps.history.hasIncomingAfter = jest.fn(async () => (++checks === 1));
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Первый')).mockResolvedValueOnce(textResp('Второй'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).toHaveBeenCalledTimes(1);
    expect(systemOf(deps, 1)).toContain(HEAD);
  });

  test('перегенерация с ДРУГИМ вопросом → блок пересобран по новому запросу', async () => {
    const Q2 = 'А лазерная эпиляция при ГВ можно?';
    const bio = medicalSearchResult(['bio0']);
    const laser = medicalSearchResult(['laser']);
    const { deps, kbHandler } = medDeps('Кормлю грудью, можно мне био?', bio);
    kbHandler.mockImplementation(async (_s, input) => (/лазер/i.test(input.query) ? laser : bio));
    let loads = 0;
    deps.history.loadTranscript = jest.fn(async () => ({ watermark: 900, messages: [
      { role: 'user', content: ++loads === 1 ? 'Кормлю грудью, можно мне био?' : Q2 },
    ] }));
    let checks = 0;
    deps.history.hasIncomingAfter = jest.fn(async () => (++checks === 1));
    deps.provider.createMessage.mockReset();
    deps.provider.createMessage.mockResolvedValueOnce(textResp('Первый')).mockResolvedValueOnce(textResp('Второй'));
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).toHaveBeenCalledTimes(2);
    expect(kbHandler.mock.calls[1][1].query).toBe(Q2);
    const first = systemOf(deps, 0).slice(systemOf(deps, 0).indexOf(HEAD));
    const second = systemOf(deps, 1).slice(systemOf(deps, 1).indexOf(HEAD));
    expect(first).toContain('Биоревитализация и Мезотерапия');
    expect(second).toContain('Лазерная эпиляция');
    expect(second).not.toContain('курс из 3–5 процедур');
  });

  test('адрес из статьи сведений — законный источник address-guard', async () => {
    const kb = medicalSearchResult(['bio0']);
    kb.context += '\n\nБиоревитализация и Мезотерапия\nАдрес: ул. Генерала Белова, 28 к. 3.';
    kb.fragments.push({ article_id: 16, start: kb.context.lastIndexOf('Биоревитализация'), end: kb.context.length });
    const { deps } = medDeps(Q1013, kb);
    deps.provider.createMessage.mockResolvedValue(textResp('Курс 3–5 процедур. Наш адрес: ул. Генерала Белова, 28 к. 3.'));
    const res = await orchestrator.runDialog(1, 'k', { deps });
    expect(res.replies.join(' ')).toContain('Генерала Белова, 28');
  });

  test('AGENT_MEDICAL_KB_PREFETCH=false → предвызова нет', async () => {
    const { deps, kbHandler } = medDeps(Q1013, medicalSearchResult(['bio0']));
    deps.config = { ...require('./config'), AGENT_MEDICAL_KB_PREFETCH: false };
    await orchestrator.runDialog(1, 'k', { deps });
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('v2 → предвызова нет', async () => {
    const { deps, kbHandler } = medDeps(Q1013, medicalSearchResult(['bio0']));
    deps.config = { ...require('./config'), AGENT_PROMPT_VERSION: 'v2', AGENT_CATALOG_IN_PROMPT: false };
    await orchestrator.runDialog(1, 'k', { deps });
    expect(deps.rag.listArticleTitles).not.toHaveBeenCalled();
    expect(kbHandler).not.toHaveBeenCalled();
  });

  test('ответ мимо сведений → medical_kb_unused в логе reply-guard', async () => {
    const { deps } = medDeps(Q1013, medicalSearchResult(['bio0']));
    deps.provider.createMessage.mockResolvedValue(textResp('Это оценит доктор на приёме.'));
    mockLogger.warn.mockClear();
    await orchestrator.runDialog(1, 'k', { deps });
    expect(mockLogger.warn.mock.calls.some(c => /medical_kb_unused/.test(c[0]))).toBe(true);
  });
});

// Инцидент 2026-10-27 (79299778510): старое автоуведомление «запись перенесена»
// в окне транскрипта взводило rescheduleRequested → book_chain блокировал новую
// запись как перенос.
describe('rescheduleRequested — по сообщениям пациента текущей переписки', () => {
  const ts = iso => Math.floor(Date.parse(iso) / 1000);
  const run = async (messages, conversation) => {
    const deps = makeDeps({ history: { loadTranscript: jest.fn(async () => ({ messages, watermark: 100, conversation })) } });
    deps.provider.createMessage
      .mockResolvedValueOnce({ text: '', toolCalls: [{ id: 't1', name: 'get_available_slots', input: { date: '2026-11-07', service_yc_id: 1 } }], assistantMsg: {} })
      .mockResolvedValueOnce({ text: 'Готово', toolCalls: [], assistantMsg: {} });
    await orchestrator.runDialog(1, 'k', { deps, ctx: { phone: '79299778510', channel: 'tdlib' } });
    return deps.registry.handlers.get_available_slots.mock.calls[0][2];
  };

  test('автоуведомление «Ваша запись перенесена» от 31.08 флаг не взводит', async () => {
    const messages = [
      { role: 'user', content: '[31.08 13:05] Давайте на 12' },
      { role: 'assistant', content: '[31.08 13:05] Ваша запись в «PERI CLINIC» перенесена.\nНовое время записи 01.09.2026 в 12:00' },
      { role: 'user', content: '[27.10 08:33] Добрый день , можно записать на лазер ? 7 ноября' },
      { role: 'assistant', content: '[27.10 08:51] Есть время на 13:00 или 15:30 — какое Вам удобнее?' },
      { role: 'user', content: '[27.10 08:51] 13:00' },
    ];
    const conversation = [
      { direction: 'incoming', msg_ts: ts('2026-08-31T13:05:10+03:00'), text: 'Давайте на 12' },
      { direction: 'outgoing', authored_by: 'system', msg_ts: ts('2026-08-31T13:05:50+03:00'), text: 'Ваша запись в «PERI CLINIC» перенесена.\nНовое время записи 01.09.2026 в 12:00' },
      { direction: 'incoming', msg_ts: ts('2026-10-27T08:33:52+03:00'), text: 'Добрый день , можно записать на лазер ? 7 ноября' },
      { direction: 'outgoing', authored_by: 'agent', msg_ts: ts('2026-10-27T08:51:04+03:00'), text: 'Есть время на 13:00 или 15:30 — какое Вам удобнее?' },
      { direction: 'incoming', msg_ts: ts('2026-10-27T08:51:13+03:00'), text: '13:00' },
    ];
    expect((await run(messages, conversation)).rescheduleRequested).toBe(false);
  });

  test('«перенесите» пациента в текущей переписке, а затем вопрос, — флаг взведён', async () => {
    const messages = [
      { role: 'user', content: '[27.10 08:33] Перенесите мою запись на пятницу' },
      { role: 'assistant', content: '[27.10 08:34] На пятницу есть 12:00 и 15:00' },
      { role: 'user', content: '[27.10 08:35] А в 16 есть?' },
    ];
    const conversation = [
      { direction: 'incoming', msg_ts: ts('2026-10-27T08:33:00+03:00'), text: 'Перенесите мою запись на пятницу' },
      { direction: 'outgoing', authored_by: 'agent', msg_ts: ts('2026-10-27T08:34:00+03:00'), text: 'На пятницу есть 12:00 и 15:00' },
      { direction: 'incoming', msg_ts: ts('2026-10-27T08:35:00+03:00'), text: 'А в 16 есть?' },
    ];
    expect((await run(messages, conversation)).rescheduleRequested).toBe(true);
  });
});

test('chain clarification → contacts → same visit without repeated confirmation', async () => {
  const offers = require('./services/agent/sequential-offers');
  const chainTool = require('./services/agent/tools/book-chain');
  const nowMs = Date.parse('2026-10-01T08:00:00+03:00');
  const key = 'synthetic-contact-flow';
  const chain = [
    { staff_yc_id: 1, staff_name: 'Анна', service_yc_id: 1, service_title: 'Услуга А', datetime: '2026-10-02T15:00:00+03:00', seance_length: 1800 },
    { staff_yc_id: 1, staff_name: 'Анна', service_yc_id: 2, service_title: 'Услуга Б', datetime: '2026-10-02T15:30:00+03:00', seance_length: 1800 },
  ];
  offers.remember(1, key, { one: { booking_mode: 'single_record', chain } }, { nowMs });
  const messages = [
    { role: 'assistant', content: '2 октября у Анны в 15:00: услуга А и услуга Б. Подойдёт?' },
    { role: 'user', content: 'Это днем?' },
    { role: 'assistant', content: 'Да, начало в 15:00.' },
    { role: 'user', content: 'Давайте в 15:00, запишите.' },
  ];
  const journal = {
    prepareCreate: jest.fn(async (_sid, input) => input.client_phone
      ? { draft: { serviceYcId: input.service_yc_id, clientPhone: input.client_phone } }
      : { needs_phone: true, needs_name: true, invalid_args: true }),
    saveCreates: jest.fn(async () => ({ results: [{ created: true, record_id: -100 }] })),
  };
  const deps = makeDeps({
    handlers: { book_chain: (sid, input, ctx) => chainTool.run(sid, input, ctx, journal) },
    history: { loadTranscript: async () => ({ messages, watermark: messages.length }) },
  });
  deps.registry.schemas.push({ name: 'book_chain' });
  deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', { option_id: 'one', patient_confirmed: true }));
  const first = await orchestrator.runDialog(1, key, { deps, nowMs });
  const reply = first.replies.join('\n');
  expect(reply).toMatch(/как к Вам обращаться/);
  expect(reply).toMatch(/номер телефона/);
  expect(reply).not.toMatch(/Подтвердите|Записать\?/);
  expect(reply.match(/Анна/g)).toHaveLength(1);
  expect(reply).not.toContain('15:30');
  expect(first.bookingFailed).toBeFalsy();
  expect(journal.saveCreates).not.toHaveBeenCalled();
  messages.push({ role: 'assistant', content: reply }, { role: 'user', content: 'Тест, номер передан.' });
  deps.provider.createMessage.mockResolvedValueOnce(toolResp('book_chain', {
    option_id: 'one', patient_confirmed: true, client_name: 'Тест', client_phone: '70000000000',
  }));
  const second = await orchestrator.runDialog(1, key, { deps, nowMs });
  expect(second.writeSucceeded).toBe(true);
  expect(journal.saveCreates).toHaveBeenCalledTimes(1);
  expect(deps.provider.createMessage).toHaveBeenCalledTimes(2);
  expect(second.replies.join('\n')).toContain('Услуга А, Услуга Б');
  offers._reset();
});

test.each(['create_booking', 'book_chain', 'reschedule_booking', 'cancel_booking', 'modify_booking_services'])('%s with unknown outcome stops the batch and requests staff review', async name => {
  const handler = jest.fn(async () => ({ review_required: true, error: 'unverified', partial: name === 'book_chain' }));
  const deps = makeDeps({ handlers: { [name]: handler } });
  const batch = toolResp(name, {}, 'first', 'UNVERIFIED_DRAFT');
  batch.toolCalls.push({ id: 'repeat', name: 'create_booking', input: {} });
  deps.provider.createMessage.mockResolvedValueOnce(batch).mockResolvedValue(textResp('UNVERIFIED_DRAFT'));
  const out = await orchestrator.runDialog(1, 'k', { deps });
  expect(out).toMatchObject({ replies: [], bookingReviewRequired: true, bookingFailRecoverable: false,
    sideEffect: true, followupStopReason: 'booking_review_required' });
  expect(handler).toHaveBeenCalledTimes(1);
  if (name === 'book_chain') expect(deps.registry.handlers.create_booking).not.toHaveBeenCalled();
  expect(deps.provider.createMessage).toHaveBeenCalledTimes(1);
});

test('a watermark failure cannot hide the need to verify a booking in CRM', async () => {
  const deps = makeDeps({
    handlers: { create_booking: async () => ({ created: false, review_required: true, error: 'unverified' }) },
    state: { setWatermark: jest.fn().mockRejectedValue(new Error('synthetic storage failure')) },
  });
  deps.provider.createMessage.mockResolvedValueOnce(toolResp('create_booking', {}));
  await expect(orchestrator.runDialog(1, 'k', { deps })).resolves.toMatchObject({
    replies: [], bookingReviewRequired: true, followupStopReason: 'booking_review_required',
  });
});
