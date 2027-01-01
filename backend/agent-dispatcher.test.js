'use strict';

jest.useFakeTimers();

// Логгер не инжектится через deps — перехватываем сам модуль createLogger:
// погашенный черновик обязан попадать в лог (иначе разбор инцидента упирается
// в «неизвестно, что модель написала» — прод 2026-08-06, 79200255591).
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('./logger', () => ({ createLogger: () => mockLogger }));

const dispatcher = require('./services/agent/dispatcher');

const meta = { phone: '79001112233', channel: 'whatsapp', messageId: 'm1' };

function deps(overrides = {}) {
  return {
    debounceMs: 1000,
    settings: { isAllowed: jest.fn(async () => ({ allow: true, reason: 'ok' })) },
    orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Здравствуйте!'], escalated: false })) },
    send: jest.fn(async () => {}),
    // Журнал авторства ходит в БД — в юнит-тесте подменяем (иначе pg тянет
    // реальное соединение и падает после teardown).
    authorship: { remember: jest.fn() },
    toolEvents: { markDelivered: jest.fn() },
    escalate: jest.fn(async () => ({ escalated: true })),
    ...overrides,
  };
}

beforeEach(() => {
  dispatcher._reset();
  jest.clearAllTimers();
  // Логгер общий на файл — без чистки поиск строки по подстроке находит запись
  // предыдущего теста (и тест зеленеет/краснеет по чужому ходу).
  for (const fn of Object.values(mockLogger)) fn.mockClear();
});

test('серия из двух сообщений в окне дебаунса → один прогон', async () => {
  const d = deps();
  dispatcher.enqueue(1, 'k', meta, d);
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, 'Здравствуйте!');
});

// Стилевой слой (reply-style) стоит в обёртке send ПЕРВЫМ: журнал авторства
// хэширует отправленный текст, и эхо мессенджера принесёт именно его.
test('стилевой слой: markdown убран и «вы» с заглавной до отправки и журнала авторства', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Да, **15:30** свободно, записать вас?'], escalated: false })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledWith(meta, 'Да, 15:30 свободно, записать Вас?');
  expect(d.authorship.remember).toHaveBeenCalledWith(1, 'k', 'Да, 15:30 свободно, записать Вас?', 'agent');
});

test('process кладёт salonId в meta — defaultSend шлёт по аккаунту ЭТОГО салона', async () => {
  const d = deps();
  const m = { phone: '79001112233', channel: 'whatsapp', messageId: 'm1' };
  dispatcher.enqueue(7, 'k7', m, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][0]).toMatchObject({ salonId: 7, phone: '79001112233' });
});

test('гейт запретил → прогон не запускается', async () => {
  const d = deps({ settings: { isAllowed: jest.fn(async () => ({ allow: false, reason: 'whitelist' })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
  expect(d.send).not.toHaveBeenCalled();
});

test('несколько реплик отправляются по очереди', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['раз', 'два'] })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(2);
  expect(d.send).toHaveBeenNthCalledWith(1, meta, 'раз');
  expect(d.send).toHaveBeenNthCalledWith(2, meta, 'два');
});

test('групповой чат → прогона нет, даже если в meta есть номер участника', async () => {
  const d = deps();
  const groupMeta = { ...meta, channel: 'tdlib', chatId: '-1003759304044' };
  // Ключ диалога = номер участника (так его считает вебхук) — раньше это уводило
  // Милу в ЛИЧНУЮ переписку с этим участником.
  dispatcher.enqueue(1, '79001112233', groupMeta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.settings.isAllowed).not.toHaveBeenCalled();
  expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
  expect(d.send).not.toHaveBeenCalled();
});

test('групповой ключ диалога → process молчит (второй уровень защиты)', async () => {
  const d = deps();
  await expect(dispatcher.process(1, 'g:-1003759304044', meta, d)).resolves.toBeUndefined();
  expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
  expect(d.send).not.toHaveBeenCalled();
});

test('гейт проверяется по телефону из meta', async () => {
  const d = deps();
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.settings.isAllowed).toHaveBeenCalledWith(1, '79001112233');
});

test('гейт бросил исключение → process не реджектит, прогона нет (C1)', async () => {
  const d = deps({ settings: { isAllowed: jest.fn(async () => { throw new Error('db down'); }) } });
  // process должен проглотить ошибку и НЕ реджектить (иначе unhandledRejection → падение процесса)
  await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
  expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
});

test('эскалация с текстом → объявление о переводе доставляется (де-эскалация)', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Передаю вас администратору 🤍'], escalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, 'Передаю Вас администратору 🤍');
});

test('эскалация без текста → дефолтная фраза перевода (страховка от молчания)', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, expect.stringContaining('администратор'));
});

test('эскалация с пустой (пробельной) репликой → дефолтная фраза перевода (страховка)', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['   '], escalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, expect.stringContaining('администратор'));
});

test('эскалация с репликой БЕЗ упоминания администратора → фраза перевода добавляется', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Спасибо, что предупредили!'], escalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(2);
  expect(d.send).toHaveBeenNthCalledWith(1, meta, 'Спасибо, что предупредили!');
  expect(d.send).toHaveBeenNthCalledWith(2, meta, expect.stringContaining('администратору'));
});

test('эскалация с репликой, где перевод уже объявлен → ничего не добавляем', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Передаю ваш диалог администратору клиники — он подключится с минуты на минуту 🤍'], escalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
});

test('уже-эскалированный диалог → бот молчит, не переотправляет фразу перевода (регрессия)', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: true, alreadyEscalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(1);
  expect(d.send).not.toHaveBeenCalled();
});

test('сообщение во время прогона → ровно один повторный прогон, лишнего от таймера нет (I1)', async () => {
  const d = deps();
  let runs = 0;
  d.orchestrator.runDialog = jest.fn(async () => {
    runs += 1;
    if (runs === 1) dispatcher.enqueue(1, 'k', meta, d);   // новое входящее во время 1-го прогона
    return { replies: [`r${runs}`] };
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);   // debounce → прогон 1 (внутри придёт msg2 → rerun)
  await jest.advanceTimersByTimeAsync(5000);   // прокрутить дальше любого возможного лишнего таймера
  // Прогон 1 + один повторный по rerun = 2. Никакого третьего от заново взведённого таймера.
  expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(2);
});

// ── Инвариант: агент НИКОГДА не оставляет клиента без ответа ──
// Инцидент 2026-07-19: оркестратор вернул replies=[], цикл send прошёл по нулю
// элементов, клиент завис навсегда (watermark уже сдвинут — ретрая не будет).
test('оркестратор вернул ноль реплик → отправляется страховочное сообщение', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: false })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);
  // Обещание «администратор подключится» должно быть правдой: диалог реально уходит человеку.
  expect(d.escalate).toHaveBeenCalledTimes(1);
  expect(d.escalate.mock.calls[0][0]).toBe(1);
  expect(d.escalate.mock.calls[0][1]).toBe('k');
});

test('реплики из пробелов считаются пустым ответом → страховочное сообщение', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['  ', ''], escalated: false })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);
});

test('create_booking провалился, бот не эскалировал → принудительный перевод, не «секундочку»', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
    { replies: ['Секундочку, уточняю детали 🤍'], escalated: false, bookingFailed: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.escalate).toHaveBeenCalledTimes(1);                 // диалог реально уходит человеку
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);   // клиент получил перевод, а не заглушку
});

test('booking провалился, но бот ПЕРЕИГРАЛ (предложил другое время) → доставляем, НЕ переводим', async () => {
  const reoffer = 'К сожалению, 14:00 только что заняли. Могу предложить 15:00 или 16:00 — что удобнее?';
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => (
      { replies: [reoffer], escalated: false, bookingFailed: true, bookingFailRecoverable: true })) },
    priorBookingFailure: jest.fn(async () => false),   // первый провал в серии
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.escalate).not.toHaveBeenCalled();           // на человека НЕ переводим
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, reoffer);  // пациент получил переигровку
});

test('booking провалился, переигровка есть, но это ПОВТОРНЫЙ провал → всё равно перевод', async () => {
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => (
      { replies: ['Могу предложить 15:00'], escalated: false, bookingFailed: true, bookingFailRecoverable: true })) },
    priorBookingFailure: jest.fn(async () => true),    // в серии уже был провал
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.escalate).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);
});

test('booking провалился, НО бот уже сам эскалировал → без двойного перевода', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
    { replies: ['Передаю администратору 🤍'], escalated: true, bookingFailed: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, 'Передаю администратору 🤍');
});

test('прогон упал с ошибкой → клиент всё равно получает сообщение', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => { throw new Error('provider timeout'); }) } });
  await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);
  expect(d.escalate).toHaveBeenCalledTimes(1);
});

test('падение самой отправки не роняет process (C1)', async () => {
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => { throw new Error('provider timeout'); }) },
    send: jest.fn(async () => { throw new Error('chatpush 500'); }),
  });
  await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
});

test('эскалация тоже упала (БД недоступна) → клиент всё равно получает сообщение', async () => {
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: false })) },
    escalate: jest.fn(async () => { throw new Error('db down'); }),
  });
  await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
  expect(d.send).toHaveBeenCalledTimes(1);
});

test('диалог уже у оператора → молчим, страховочное сообщение НЕ шлём', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
    { replies: [], escalated: true, alreadyEscalated: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).not.toHaveBeenCalled();
});

// Инцидент 2026-07-24: запись создана, но добивочный вызов LLM упал → сегодня диалог
// уходил на оператора при УЖЕ созданной брони. Оркестратор теперь отдаёт правдивое
// подтверждение с флагом degradedAfterWrite (escalated:false, writeSucceeded → falseSuccess:false,
// bookingFailed:false). Инвариант: подтверждение доставляется КЛИЕНТУ, эскалации НЕТ.
test('деградация после успешной записи → подтверждение доставлено, эскалации нет', async () => {
  const confirm = 'Готово! Записала Ирину на 27 июля в 19:30 ✅ Будем ждать 🤍';
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
    { replies: [confirm], escalated: false, sideEffect: true, degradedAfterWrite: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, confirm);
  expect(d.escalate).not.toHaveBeenCalled();
});

// ── Серия сообщений: устаревший черновик не отправляется ──
// Инцидент 2026-07-31: сообщение пришло в последние секунды прогона (после
// stale-check оркестратора) → черновик отправлялся, а повторный прогон отвечал
// на серию ещё раз — клиент получал два почти одинаковых ответа с приветствием.
test('новое сообщение до отправки (без side-effect) → черновик выброшен, один общий ответ', async () => {
  const d = deps();
  let runs = 0;
  d.orchestrator.runDialog = jest.fn(async () => {
    runs += 1;
    if (runs === 1) dispatcher.enqueue(1, 'k', meta, d);   // новое входящее во время 1-го прогона
    return { replies: [`r${runs}`] };
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(2);
  // Черновик r1 не ушёл: клиент получил ровно один ответ — из повторного прогона.
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledWith(meta, 'r2');
});

test('ход с side-effect (запись создана) НЕ выбрасывается даже при новом сообщении', async () => {
  const d = deps();
  let runs = 0;
  d.orchestrator.runDialog = jest.fn(async () => {
    runs += 1;
    if (runs === 1) {
      dispatcher.enqueue(1, 'k', meta, d);
      return { replies: ['Записала вас на 20:00'], sideEffect: true };
    }
    return { replies: [`r${runs}`] };
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  // Подтверждение реальной записи обязано дойти, потом ответ на новое сообщение.
  expect(d.send).toHaveBeenCalledTimes(2);
  expect(d.send).toHaveBeenNthCalledWith(1, meta, 'Записала Вас на 20:00');
  expect(d.send).toHaveBeenNthCalledWith(2, meta, 'r2');
});

test('успешно отправленная реплика запоминается в pending-replies (для транскрипта)', async () => {
  const pending = require('./services/agent/pending-replies');
  pending._reset();
  const d = deps();
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(pending.peek(1, 'k').map(e => e.text)).toEqual(['Здравствуйте!']);
});

test('упавшая отправка НЕ запоминается в pending-replies', async () => {
  const pending = require('./services/agent/pending-replies');
  pending._reset();
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => ({ replies: ['ответ'] })) },
    send: jest.fn(async () => { throw new Error('chatpush 500'); }),
  });
  await dispatcher.process(1, 'k', meta, d);
  expect(pending.peek(1, 'k').map(e => e.text)).not.toContain('ответ');
});

// Гейт — предохранитель пилота (whitelist). Если он упал, мы НЕ знаем, можно ли
// писать этому номеру → fail-closed: молчим, несмотря на инвариант «не молчать».
test('гейт упал → страховочное сообщение НЕ шлём (fail-closed)', async () => {
  const d = deps({ settings: { isAllowed: jest.fn(async () => { throw new Error('db down'); }) } });
  await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
  expect(d.send).not.toHaveBeenCalled();
  expect(d.escalate).not.toHaveBeenCalled();
});

// Пауза «отвечал администратор» снимается на ОТКРЫТИИ окна расписания. Без
// этого красный диалог не вернулся бы боту никогда: на проде админы отвечают
// из приложения Chatpush, и за неделю так помечается ≈24% диалогов.
describe('снятие паузы оператора на открытии окна', () => {
  const withWindow = (minutes, dialogState) => deps({
    settings: { isAllowed: jest.fn(async () => ({ allow: true, reason: 'ok', minutesSinceWindowStart: minutes })) },
    dialogState,
  });

  test('внутри окна — пробуем снять паузу, дальше обычный прогон', async () => {
    const dialogState = { resumeOperatorPauseIfWindowReopened: jest.fn(async () => true) };
    const d = withWindow(180, dialogState);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(dialogState.resumeOperatorPauseIfWindowReopened).toHaveBeenCalledWith(1, 'k', 180);
    expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(1);
  });

  test('вне окна (null) — паузу не трогаем', async () => {
    const dialogState = { resumeOperatorPauseIfWindowReopened: jest.fn(async () => false) };
    const d = withWindow(null, dialogState);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(dialogState.resumeOperatorPauseIfWindowReopened).not.toHaveBeenCalled();
  });

  test('сбой снятия паузы не роняет ход', async () => {
    const dialogState = { resumeOperatorPauseIfWindowReopened: jest.fn(async () => { throw new Error('db down'); }) };
    const d = withWindow(10, dialogState);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.orchestrator.runDialog).toHaveBeenCalledTimes(1);
  });
});

// ── Вердикт delivered для журнала tool-цикла ──
// Смысл: факты, которых пациент НЕ видел, не должны всплыть в памяти следующего
// хода как «уже сказанное». true — только когда реплики МОДЕЛИ реально ушли.
describe('вердикт delivered для журнала инструментов', () => {
  test('реплики отправлены → markDelivered(turnId, true)', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['ответ'], escalated: false, turnId: 't1' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t1', true);
  });

  test('ложный успех: реплика погашена → markDelivered(turnId, false)', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Готово, перенесла!'], falseSuccess: true, escalated: false, turnId: 't2' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t2', false);
  });

  // Разбор инцидента 2026-08-06 (79200255591) упёрся в то, что текста погашенной
  // реплики нет НИГДЕ: guard логировал только факт, а в БД черновики не ложатся.
  // Пишем в лог сам текст (с видом утверждения) — это единственный след.
  test('ложный успех: текст погашенной реплики и вид утверждения попадают в лог', async () => {
    const draft = 'Я вижу, что вы уже записаны\nна 7 августа в 12:00 🤍';
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
      { replies: [draft], falseSuccess: true, falseSuccessKind: 'booked', escalated: false, turnId: 't9' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    const line = mockLogger.warn.mock.calls.map(c => String(c[0])).find(t => t.includes('гашу ложь'));
    expect(line).toContain('booked');
    // Перевод строки схлопнут: многострочная реплика не должна рвать лог.
    expect(line).toContain('Я вижу, что вы уже записаны на 7 августа в 12:00');
  });

  test('без turnId (ранние выходы runDialog) — вердикт не пишется', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['ответ'], escalated: false })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).not.toHaveBeenCalled();
  });

  test('эскалация с репликой → true (клиент реплику видел)', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Передаю администратору'], escalated: true, turnId: 't3' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t3', true);
  });

  test('эскалация БЕЗ реплик модели (только страховочная фраза) → false', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: true, turnId: 't4' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).toHaveBeenCalledTimes(1);   // ушёл детерминированный текст диспетчера
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t4', false);
  });

  test('диалог уже у оператора (бот молчит) → false', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], escalated: true, alreadyEscalated: true, turnId: 't5' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t5', false);
  });

  // Исчерпанный tool-цикл: модель текста не дала, пациенту ушла только
  // детерминированная страховка → фактов хода он не видел.
  test('ход без реплик модели (страховка + эскалация) → false', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
      { replies: [], escalated: false, exhausted: true, turnId: 't9' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).toHaveBeenCalledTimes(1);                     // только silentFallbackText
    expect(d.send.mock.calls[0][1]).toMatch(/администратор/i);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t9', false);
  });

  test('восстановимый провал записи: переигровка доставлена → true', async () => {
    const d = deps({
      orchestrator: { runDialog: jest.fn(async () => (
        { replies: ['Могу предложить 15:00'], escalated: false, bookingFailed: true, bookingFailRecoverable: true, turnId: 't6' })) },
      priorBookingFailure: jest.fn(async () => false),
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t6', true);
  });

  test('провал записи без переигровки: реплика погашена переводом → false', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
      { replies: ['Секундочку 🤍'], escalated: false, bookingFailed: true, turnId: 't7' })) } });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t7', false);
  });

  test('устаревший черновик (rerun) выброшен → false для того хода', async () => {
    const d = deps();
    let runs = 0;
    d.orchestrator.runDialog = jest.fn(async () => {
      runs += 1;
      if (runs === 1) dispatcher.enqueue(1, 'k', meta, d);
      return { replies: [`r${runs}`], turnId: `t${runs}` };
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.toolEvents.markDelivered).toHaveBeenNthCalledWith(1, 't1', false);
    expect(d.toolEvents.markDelivered).toHaveBeenNthCalledWith(2, 't2', true);
  });

  // Отправка бросила на середине серии: часть реплик ушла, часть нет. Пишем
  // false — консервативно. Показать в памяти факт, которого пациент не видел,
  // хуже, чем повторить уже сказанное; к тому же ход всё равно уходит человеку.
  test('отправка упала на середине → вердикт всё равно пишется, и он false', async () => {
    const d = deps({
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['раз', 'два'], turnId: 't8' })) },
      send: jest.fn(async (m, text) => { if (text === 'два') throw new Error('chatpush 500'); }),
    });
    await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
    expect(d.toolEvents.markDelivered).toHaveBeenCalledWith('t8', false);
  });

  test('прогон упал целиком (turnId неизвестен) → вердикт не пишется', async () => {
    const d = deps({ orchestrator: { runDialog: jest.fn(async () => { throw new Error('provider timeout'); }) } });
    await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
    expect(d.toolEvents.markDelivered).not.toHaveBeenCalled();
  });
});

// Молчание на завершающей вежливости. Ключевое отличие от «хода без реплик»:
// silent — это РЕШЕНИЕ промолчать, а не отказ, поэтому ни эскалации, ни
// страховочной фразы быть не должно (иначе на «спасибо» пациент получал бы
// «сейчас подключу администратора»).
test('silent → ни отправки, ни эскалации', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [], silent: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.send).not.toHaveBeenCalled();
  expect(d.escalate).not.toHaveBeenCalled();
});

test('ход без реплик и БЕЗ silent → по-прежнему эскалация + страховочный ответ', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => ({ replies: [] })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.escalate).toHaveBeenCalled();
  expect(d.send).toHaveBeenCalledTimes(1);
});

// ============================================================
// Доставка реплики: журнал отправок и своя строка в «Чате».
// Инцидент 2026-08-09 (79773115566): Chatpush вернул meta.status=success, а в
// WhatsApp не ушло ничего. Разбирать было нечем — delivery.id нигде не
// сохранялся, а реплика Милы попадает в «Чат» только эхом, которого не было.
// ============================================================
describe('журнал доставок и своя строка в «Чате»', () => {
  test('каждая отправленная реплика попадает в журнал доставок вместе с delivery', async () => {
    const deliveryLog = { record: jest.fn(async () => 1) };
    const d = deps({
      send: jest.fn(async () => ({ id: 555 })),
      persistOwn: jest.fn(async () => {}),
      deliveryLog,
    });
    await dispatcher.process(1, 'k', meta, d);
    expect(deliveryLog.record).toHaveBeenCalledWith(1, 'k', meta, 'Здравствуйте!', { id: 555 });
  });

  test('своя реплика кладётся в «Чат» тем же ходом', async () => {
    const persistOwn = jest.fn(async () => {});
    const d = deps({ send: jest.fn(async () => ({ id: 555 })), persistOwn, deliveryLog: { record: jest.fn() } });
    await dispatcher.process(1, 'k', meta, d);
    expect(persistOwn).toHaveBeenCalledWith(1, 'k', meta, 'Здравствуйте!', { id: 555 });
  });

  // Обе записи служебные: их сбой не имеет права стоить клиенту ответа и не
  // должен рвать серию на второй реплике.
  test('сбой журнала/персиста не ломает доставку серии', async () => {
    const d = deps({
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['раз', 'два'] })) },
      send: jest.fn(async () => ({ id: 555 })),
      persistOwn: jest.fn(async () => { throw new Error('db down'); }),
      deliveryLog: { record: jest.fn(async () => { throw new Error('db down'); }) },
    });
    await expect(dispatcher.process(1, 'k', meta, d)).resolves.toBeUndefined();
    expect(d.send).toHaveBeenCalledTimes(2);
  });

  test('defaultPersistOwn: WhatsApp — своя строка с авторством agent', async () => {
    const persist = require('./services/chat-persist');
    const spy = jest.spyOn(persist, 'persistWhatsappOutgoing').mockResolvedValue(undefined);
    await dispatcher.defaultPersistOwn(1, 'k', meta, 'текст', { id: 555 });
    expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({
      delivery: { id: 555 }, phone: meta.phone, text: 'текст', authoredBy: 'agent',
    }));
    spy.mockRestore();
  });

  test('defaultPersistOwn: tdlib/max не трогаем — их строку кладёт эхо вебхука', async () => {
    const persist = require('./services/chat-persist');
    const spy = jest.spyOn(persist, 'persistWhatsappOutgoing').mockResolvedValue(undefined);
    await dispatcher.defaultPersistOwn(1, 'k', { ...meta, channel: 'tdlib' }, 'текст', { id: 555 });
    await dispatcher.defaultPersistOwn(1, 'k', meta, 'текст', undefined);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// delivery.id в логе — единственный способ узнать судьбу сообщения постфактум
// (GET /api/v1/delivery/:id). Без него разбор 09.08 упёрся в стену: чужие id
// отдают 404, а свои разрежены среди глобальной нумерации Chatpush.
// Отправка идёт через services/messaging/transport по аккаунту САЛОНА:
// defaultSend читает салон из meta.salonId (process() кладёт его сам).
test('defaultSend пишет delivery_id в лог и шлёт через transport по салону', async () => {
  const transport = require('./services/messaging/transport');
  const spy = jest.spyOn(transport, 'sendMessage').mockResolvedValue({ id: 376412700 });
  try {
    const out = await dispatcher.defaultSend({ ...meta, salonId: 1 }, 'Здравствуйте!');
    expect(out).toEqual({ id: 376412700 });
    expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({ text: 'Здравствуйте!' }));
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('delivery=376412700'));
  } finally {
    spy.mockRestore();
  }
});

test('defaultSend без meta.salonId → null, ERROR в лог, отправки нет', async () => {
  const transport = require('./services/messaging/transport');
  const spy = jest.spyOn(transport, 'sendMessage');
  try {
    const out = await dispatcher.defaultSend({ ...meta, salonId: undefined }, 'Здравствуйте!');
    expect(out).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('salonId'));
  } finally {
    spy.mockRestore();
  }
});

test('defaultSend: MAX без телефона адресуется по max_user_id из chatId', async () => {
  const transport = require('./services/messaging/transport');
  const spy = jest.spyOn(transport, 'sendMessage').mockResolvedValue({ id: 55303820 });
  try {
    const out = await dispatcher.defaultSend(
      { salonId: 1, phone: null, channel: 'max', messageId: 'm-max-1', chatId: '55303820' },
      'Здравствуйте!'
    );
    expect(out).toEqual({ id: 55303820 });
    expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({
      text: 'Здравствуйте!',
      dispatchRouting: ['max'],
      max_user_id: '55303820',
      replyToMessageId: 'm-max-1',
    }));
    expect(spy.mock.calls[0][1]).not.toHaveProperty('phone');
  } finally {
    spy.mockRestore();
  }
});

describe('фото прайса', () => {
  const ATT = [{ nodeKey: 'c12', category: 'Лазерная эпиляция', fileUrl: '/uploads/a.jpg', fileName: 'a.jpg', mimeType: 'image/jpeg' }];
  const withFiles = (over) => deps({
    sendFile: jest.fn(async () => ({ id: 7 })),
    persistOwnFile: jest.fn(async () => {}),
    ...over,
  });

  test('обычный ход: сначала текст, потом фото', async () => {
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Отправляю прайс'], attachments: ATT, escalated: false })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).toHaveBeenCalledWith(meta, 'Отправляю прайс');
    expect(d.sendFile).toHaveBeenCalledTimes(1);
    expect(d.sendFile.mock.calls[0][1]).toMatchObject({ fileUrl: '/uploads/a.jpg' });
  });

  test('ложный успех: реплика погашена — фото тоже не уходит', async () => {
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({
        replies: ['Я вас записала'], attachments: ATT,
        falseSuccess: true, falseSuccessKind: 'booked', escalated: false,
      })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.sendFile).not.toHaveBeenCalled();
  });

  test('сбой отправки файла не роняет ход — текст уже доставлен', async () => {
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Отправляю прайс'], attachments: ATT, escalated: false })) },
      sendFile: jest.fn(async () => { throw new Error('chatpush 502'); }),
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).toHaveBeenCalledWith(meta, 'Отправляю прайс');
    expect(mockLogger.warn.mock.calls.some(c => /фото прайса/.test(c[0]))).toBe(true);
  });

  // Инцидент 2026-09-07 (79165944414, MAX): Chatpush ответил 422 на ОБА файла,
  // реплика «отправила вам цены» уже доставлена — пациентка осталась с пустым
  // чатом и через полчаса написала «Не удалось».
  test('ни одно фото не ушло → досылаем фразу со ссылкой на прайс', async () => {
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({
        replies: ['Отправляю цены'], attachments: ATT,
        priceListUrl: 'https://example.ru/ceny', escalated: false,
      })) },
      sendFile: jest.fn(async () => { throw new Error('Chatpush send_file 422: {"errors":["x"]}'); }),
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    const texts = d.send.mock.calls.map(c => c[1]);
    expect(texts[0]).toBe('Отправляю цены');
    expect(texts[1]).toContain('https://example.ru/ceny');
    expect(texts[1]).toMatch(/не отправилось/i);
  });

  test('часть фото ушла → страховочной фразы нет (картинка у пациента есть)', async () => {
    const two = [ATT[0], { ...ATT[0], fileUrl: '/uploads/b.jpg', fileName: 'b.jpg' }];
    let call = 0;
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({
        replies: ['Отправляю цены'], attachments: two,
        priceListUrl: 'https://example.ru/ceny', escalated: false,
      })) },
      sendFile: jest.fn(async () => {
        call += 1;
        if (call === 1) throw new Error('Chatpush send_file 422: {}');
        return { id: 7 };
      }),
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send.mock.calls.map(c => c[1])).toEqual(['Отправляю цены']);
  });

  test('канал доезжает до оркестратора: без него send_price_list не знает про файлы', async () => {
    const d = withFiles({
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['ок'], escalated: false })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.orchestrator.runDialog.mock.calls[0][2].ctx)
      .toMatchObject({ phone: meta.phone, channel: 'whatsapp' });
  });
});

// ── Находка C2 ревью: у текстовых defaultSend/defaultPersistOwn есть тесты,
// у файловых близнецов defaultSendFile/defaultPersistOwnFile их не было. ──
describe('defaultSendFile / defaultPersistOwnFile', () => {
  const ATT = { nodeKey: 'c12', category: 'Лазерная эпиляция', fileUrl: '/uploads/a.jpg', fileName: 'a.jpg', mimeType: 'image/jpeg' };

  test('нет meta.salonId → null, ERROR в лог, отправки нет', async () => {
    const transport = require('./services/messaging/transport');
    const sendFileSpy = jest.spyOn(transport, 'sendFile');
    try {
      const out = await dispatcher.defaultSendFile({ ...meta, salonId: undefined }, ATT);
      expect(out).toBeNull();
      expect(sendFileSpy).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('salonId'));
    } finally {
      sendFileSpy.mockRestore();
    }
  });

  test('файла нет на диске → null, WARN в лог, отправки нет', async () => {
    const transport = require('./services/messaging/transport');
    const priceListData = require('./services/agent/price-list-data');
    const readSpy = jest.spyOn(priceListData, 'readPhotoBuffer').mockResolvedValue(null);
    const sendFileSpy = jest.spyOn(transport, 'sendFile');
    try {
      const out = await dispatcher.defaultSendFile({ ...meta, salonId: 1 }, ATT);
      expect(out).toBeNull();
      expect(sendFileSpy).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(ATT.fileUrl));
    } finally {
      readSpy.mockRestore();
      sendFileSpy.mockRestore();
    }
  });

  test('успешный путь → зовёт transport.sendFile по салону с ожидаемой формой аргументов, пишет delivery=<id> в лог', async () => {
    const transport = require('./services/messaging/transport');
    const priceListData = require('./services/agent/price-list-data');
    const buf = Buffer.from('fake-image');
    const readSpy = jest.spyOn(priceListData, 'readPhotoBuffer').mockResolvedValue(buf);
    const sendFileSpy = jest.spyOn(transport, 'sendFile').mockResolvedValue({ id: 999 });
    try {
      const out = await dispatcher.defaultSendFile({ ...meta, salonId: 1 }, ATT);
      expect(out).toEqual({ id: 999 });
      expect(readSpy).toHaveBeenCalledWith(ATT.fileUrl);
      expect(sendFileSpy).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          type: 'image',
          phone: meta.phone,
          fileName: expect.stringMatching(/\.jpg$/),
          dispatchRouting: expect.any(Array),
        }),
        buf,
        ATT.mimeType,
      );
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('delivery=999'));
    } finally {
      readSpy.mockRestore();
      sendFileSpy.mockRestore();
    }
  });

  test('MAX без телефона → файл уходит по max_user_id из chatId', async () => {
    const transport = require('./services/messaging/transport');
    const priceListData = require('./services/agent/price-list-data');
    const buf = Buffer.from('fake-image');
    const readSpy = jest.spyOn(priceListData, 'readPhotoBuffer').mockResolvedValue(buf);
    const sendFileSpy = jest.spyOn(transport, 'sendFile').mockResolvedValue({ id: 1001 });
    try {
      const out = await dispatcher.defaultSendFile(
        { salonId: 1, phone: null, channel: 'max', messageId: 'm-max-1', chatId: '55303820' },
        ATT
      );
      expect(out).toEqual({ id: 1001 });
      expect(sendFileSpy).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          type: 'image',
          max_user_id: '55303820',
          dispatchRouting: ['max'],
        }),
        buf,
        ATT.mimeType,
      );
      expect(sendFileSpy.mock.calls[0][1]).not.toHaveProperty('phone');
    } finally {
      readSpy.mockRestore();
      sendFileSpy.mockRestore();
    }
  });

  test('defaultPersistOwnFile: WhatsApp — своя строка с реальным fileUrl и авторством agent', async () => {
    const persist = require('./services/chat-persist');
    const spy = jest.spyOn(persist, 'persistWhatsappOutgoing').mockResolvedValue(undefined);
    try {
      await dispatcher.defaultPersistOwnFile(1, 'k', meta, ATT, { id: 555 });
      expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({
        delivery: { id: 555 }, phone: meta.phone, fileUrl: ATT.fileUrl,
        mimeType: ATT.mimeType, msgType: 'image', authoredBy: 'agent',
      }));
    } finally { spy.mockRestore(); }
  });

  test('defaultPersistOwnFile: tdlib/max не трогаем — их строку кладёт эхо вебхука', async () => {
    const persist = require('./services/chat-persist');
    const spy = jest.spyOn(persist, 'persistWhatsappOutgoing').mockResolvedValue(undefined);
    try {
      await dispatcher.defaultPersistOwnFile(1, 'k', { ...meta, channel: 'tdlib' }, ATT, { id: 555 });
      await dispatcher.defaultPersistOwnFile(1, 'k', meta, ATT, undefined);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});

// ── Ожидание ответа клиента (agent_followups): проводка в диспетчере ──
// followupQueue инжектится так же, как остальные side-effect зависимости
// выше (settings, orchestrator, send, …) — без этого проводку нельзя
// проверить тестом, и дефект синхронного TypeError (см. коммит выше) поймала
// бы только случайная поломка чужих ассертов, а не тест на саму фичу.
describe('ожидание ответа клиента (followup)', () => {
  const { shouldAwaitReply } = require('./services/agent/followup-queue');

  // Реальный shouldAwaitReply (чистая функция) + застабленный schedule: так
  // тест проверяет РЕАЛЬНУЮ проводку if/then в диспетчере, а не переигранную
  // копию условия.
  function followupDeps(scheduleImpl) {
    return { followupQueue: { shouldAwaitReply, schedule: jest.fn(scheduleImpl || (async () => true)) } };
  }

  // Промис-цепочка в диспетчере — fire-and-forget (без await), поэтому после
  // advanceTimersByTimeAsync добираем оставшиеся микрозадачи явно.
  async function flushMicrotasks() {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }

  test('обычный доставленный ход → followupQueue.schedule вызван с salonId/dialogKey/meta и настройками', async () => {
    const followupSettings = { followupDelay1Min: 15, followupDelay2Min: 60 };
    const d = deps({
      ...followupDeps(),
      settings: {
        isAllowed: jest.fn(async () => ({ allow: true, reason: 'ok' })),
        // Мок повторяет РЕАЛЬНЫЙ интерфейс agentSettings: isAllowed + getSettings.
        getSettings: jest.fn(async () => followupSettings),
      },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.settings.getSettings).toHaveBeenCalledWith(1);
    // Пятым аргументом идёт ЯКОРЬ, снятый в момент ДОСТАВКИ, а не внутри
    // schedule(): между этой точкой и вставкой строки лежит поход в БД за
    // настройками, и ответ клиента, пришедший в это окно, оказался бы СТАРШЕ
    // якоря — воркер не увидел бы входящего «после якоря» и напомнил бы о себе
    // тому, кто уже ответил (находка финального ревью).
    expect(d.followupQueue.schedule).toHaveBeenCalledWith(
      1, 'k', meta, followupSettings, expect.objectContaining({ now: expect.any(Date) }));
  });

  test('turnId хода-якоря уходит в schedule (по нему воркер читает журнал инструментов)', async () => {
    const followupSettings = { followupDelay1Min: 15, followupDelay2Min: 60 };
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => ({ replies: ['Записать вас?'], escalated: false, turnId: 't-9' })) },
      settings: {
        isAllowed: jest.fn(async () => ({ allow: true, reason: 'ok' })),
        getSettings: jest.fn(async () => followupSettings),
      },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).toHaveBeenCalledWith(
      1, 'k', meta, followupSettings, expect.objectContaining({ turnId: 't-9' }));
  });

  test.each(['client_unavailable', 'booking_confirmation_required'])('stop reason %s closes nudges but delivers the clarification', async reason => {
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => ({
        replies: ['Уточните время записи.'], followupStopReason: reason,
        conversationComplete: false, writeSucceeded: false,
      })) },
    });
    d.followupQueue.close = jest.fn(async () => true);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
    expect(d.followupQueue.close).toHaveBeenCalledWith(1, 'k', 'cancelled', reason);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  test('completed confirmation closes waiting and never schedules it again', async () => {
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => ({
        replies: ['Ждём вас!'], conversationComplete: true, writeSucceeded: false,
      })) },
    });
    d.followupQueue.close = jest.fn(async () => true);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
    expect(d.followupQueue.close).toHaveBeenCalledWith(1, 'k', 'cancelled', 'visit_confirmed');
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  test('запись оформлена в этом ходу (writeSucceeded) → followupQueue.schedule НЕ вызван', async () => {
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => (
        { replies: ['Готово, записала вас!'], escalated: false, writeSucceeded: true })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
  });

  test('эскалация → followupQueue.schedule НЕ вызван', async () => {
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => (
        { replies: ['Передаю вас администратору 🤍'], escalated: true })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
  });

  // silent всегда идёт с replies:[] (closing.js/высокая оценка визита не дают
  // текста) — поэтому deliveredReplies тут и так false ещё до проверки silent
  // в shouldAwaitReply. Комбинация delivered:true + silent:true в реальном
  // коде диспетчера недостижима (silent-ветка deliverReplies не зовёт), так
  // что этот тест проверяет ровно то, что происходит на боевом пути.
  test('silent (молчание на вежливости) → followupQueue.schedule НЕ вызван', async () => {
    const d = deps({
      ...followupDeps(),
      orchestrator: { runDialog: jest.fn(async () => ({ replies: [], silent: true })) },
    });
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
  });

  // Синхронный TypeError (settings без getSettings — переименованный метод,
  // старый мок) обязан уйти в лог, а НЕ проехать мимо .catch() общим catch()
  // process() (тот шлёт клиенту лишнее «передаю администратору» поверх уже
  // доставленного ответа). Ревью нашло это дефектом первой версии guard'а.
  test('settings.getSettings недоступен (переименован/забыт в моке) → лог, без лишнего сообщения клиенту', async () => {
    const d = deps({ ...followupDeps() });   // deps().settings — только isAllowed, getSettings нет
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(d.followupQueue.schedule).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledTimes(1);   // только штатный ответ модели, без страховки
    expect(mockLogger.warn.mock.calls.some(c =>
      /ожидание ответа не поставлено/.test(String(c[0])) && /getSettings/.test(String(c[0]))
    )).toBe(true);
  });
});

test('принудительный перевод после провала записи логирует погашенный черновик (переводы строк схлопнуты)', async () => {
  const d = deps({ orchestrator: { runDialog: jest.fn(async () => (
    { replies: ['Чтобы закрепить время,\nподскажите номер 🤍'], escalated: false, bookingFailed: true })) } });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  const line = mockLogger.warn.mock.calls.map(c => String(c[0])).find(s => /принудительный перевод/.test(s));
  expect(line).toBeDefined();
  expect(line).toContain('Чтобы закрепить время, подскажите номер 🤍');
});

// ── Закрытие окна расписания посреди живого диалога (инцидент 2026-09-19) ────
// 79651442032: в 09:32 (окно до 09:30) «Удобнее, если перезвонит администратор»
// → gate skip (outside-schedule), ни эскалации, ни фразы, ни подсветки.
describe('gate outside-schedule → перевод живого диалога', () => {
  const NOW = Date.now();
  function history(at, text, incoming = []) {
    return { lastAgentReply: jest.fn(async () => ({ at, text })), incomingTextsAfter: jest.fn(async () => incoming) };
  }
  function wdeps(over = {}) {
    return deps({
      settings: { isAllowed: jest.fn(async () => ({ allow: false, reason: 'outside-schedule' })) },
      dialogState: { get: jest.fn(async () => ({ status: 'bot' })) },
      history: history(NOW - 3 * 60 * 1000, 'Подскажите, на какое время Вас записать?'),
      pendingReplies: { peek: jest.fn(() => []) },
      windowHandoverMin: 60,
      ...over,
    });
  }
  const m = { ...meta, text: 'Удобнее, если перезвонит администратор. Здесь просто тратить время.' };

  test('бот отвечал 3 минуты назад → эскалация window_closed + фраза перевода, прогона нет', async () => {
    const d = wdeps();
    dispatcher.enqueue(1, 'k', m, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
    expect(d.escalate).toHaveBeenCalledWith(1, 'k', 'window_closed');
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send.mock.calls[0][1]).toMatch(/Передаю Ваш вопрос администратору/);
  });

  test('реплика Милы 5 часов назад → тишина, как раньше', async () => {
    const d = wdeps({ history: history(NOW - 5 * 60 * 60 * 1000, 'Подскажите, на какое время Вас записать?') });
    dispatcher.enqueue(1, 'k', m, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.escalate).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  test('выключено (windowHandoverMin 0) → тишина', async () => {
    const d = wdeps({ windowHandoverMin: 0 });
    dispatcher.enqueue(1, 'k', m, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).not.toHaveBeenCalled();
  });

  test('«Спасибо» вне окна → тишина (чистая вежливость)', async () => {
    const d = wdeps();
    dispatcher.enqueue(1, 'k', { ...meta, text: 'Спасибо' }, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.escalate).not.toHaveBeenCalled();
  });

  test('другая причина гейта (whitelist) — ветка не трогается', async () => {
    const d = wdeps({ settings: { isAllowed: jest.fn(async () => ({ allow: false, reason: 'not-whitelisted' })) } });
    dispatcher.enqueue(1, 'k', m, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.dialogState.get).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  // Инцидент 07.11.2026 (79292633336): «Ок» в 09:37 на «записала Вас… До встречи!»
  // из 09:09 уходил в «Передаю Ваш вопрос администратору».
  const booked = 'Татьяна, записала Вас на фотоомоложение лица к Астемиру Алексеевичу в четверг, 12 ноября, в 10:30. До встречи!';

  test('«Ок» после «записала… До встречи!» → тишина, без эскалации', async () => {
    const d = wdeps({ history: history(NOW - 29 * 60 * 1000, booked, ['Ок']) });
    dispatcher.enqueue(1, 'k', { ...meta, text: 'Ок' }, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.escalate).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
    expect(d.orchestrator.runDialog).not.toHaveBeenCalled();
  });

  test('«Ок» на вопрос Милы — согласие → перевод', async () => {
    const d = wdeps({ history: history(NOW - 2 * 60 * 1000, 'В 10:30 свободно. Записать Вас?', ['Ок']) });
    dispatcher.enqueue(1, 'k', { ...meta, text: 'Ок' }, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.escalate).toHaveBeenCalledWith(1, 'k', 'window_closed');
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  test('свежая реплика Милы ещё не в БД (эхо опаздывает) → берётся из pending-replies', async () => {
    const d = wdeps({
      history: history(NOW - 29 * 60 * 1000, booked, ['Ок']),
      pendingReplies: { peek: jest.fn(() => [{ text: 'Могу добавить консультацию в 11:00.', ts: Math.floor(NOW / 1000) - 60 }]) },
    });
    dispatcher.enqueue(1, 'k', { ...meta, text: 'Ок' }, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(d.pendingReplies.peek).toHaveBeenCalledWith(1, 'k', expect.any(Number));
    expect(d.escalate).toHaveBeenCalledWith(1, 'k', 'window_closed');
  });
});

describe('additional proposal delivery', () => {
  const proposals = require('./services/agent/additional-proposals');
  afterEach(() => proposals._reset());
  function setup(sendFailure = false) {
    const nowMs = Date.now();
    const ctx = { patientWatermark: nowMs / 1000 + 5, dialogKey: 'k', nowMs, clientPhone: 'test-owner', liveBookings: [] };
    const p = proposals.prepare(1, ctx, { service_yc_id: 101, staff_yc_id: 7, datetime: '2099-10-18T17:00:00+03:00' }, 'Синтетическое предложение дополнительного визита. Оформить?');
    const d = deps({ persistOwn: jest.fn(async () => {}), deliveryLog: { record: jest.fn(async () => {}) },
      followupQueue: { shouldAwaitReply: () => false }, send: jest.fn(async () => ({ id: 'synthetic-receipt' })), orchestrator: { runDialog: jest.fn(async () => ({ replies: [p.text], additionalProposalId: p.id })) },
      ...(sendFailure ? { send: jest.fn(async () => { throw new Error('synthetic delivery failure'); }) } : {}) });
    return { ctx, p, d };
  }
  test('successful send activates the exact proposal', async () => {
    const { ctx, p, d } = setup();
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(proposals.offered(1, { ...ctx, previousAssistantText: p.text }).id).toBe(p.id);
  });
  // Стилевой слой (reply-style) применяется к списку ДО markSent: транскрипт
  // хранит то, что реально ушло, и offered() сверяет с ним deliveredText.
  test('реплика с markdown и «вы» вокруг предложения: markSent получает финальный стиль, предложение активно', async () => {
    const { ctx, p, d } = setup();
    d.orchestrator.runDialog = jest.fn(async () => ({
      replies: [`Конечно, **вот** предложение. ${p.text} Если вы согласны — подтвердите.`],
      additionalProposalId: p.id,
    }));
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    const sentText = d.send.mock.calls[0][1];
    expect(sentText).toBe(`Конечно, вот предложение. ${p.text} Если Вы согласны — подтвердите.`);
    expect(proposals.offered(1, { ...ctx, previousAssistantText: sentText }).id).toBe(p.id);
  });
  test('missing delivery receipt never activates the draft', async () => {
    const { ctx, p, d } = setup();
    d.send.mockResolvedValue(null);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(proposals.offered(1, { ...ctx, previousAssistantText: p.text })).toBeNull();
  });
  test('failed send never activates the draft', async () => {
    const { ctx, p, d } = setup(true);
    dispatcher.enqueue(1, 'k', meta, d);
    await jest.advanceTimersByTimeAsync(1000);
    expect(proposals.offered(1, { ...ctx, previousAssistantText: p.text })).toBeNull();
  });
});

test('402 провайдера → алерт ровно один раз без PII, перевод на администратора выполнен', async () => {
  const opsAlert = { isPaymentError: require('./services/ops-alert').isPaymentError, notify: jest.fn(async () => true) };
  const d = deps({
    opsAlert,
    orchestrator: { runDialog: jest.fn(async () => { throw Object.assign(new Error('402 Недостаточно средств'), { status: 402 }); }) },
  });
  await dispatcher.process(1, 'dialog-key-xyz', meta, d);
  expect(opsAlert.notify).toHaveBeenCalledTimes(1);
  const [key, text] = opsAlert.notify.mock.calls[0];
  expect(key).toBe('provider_402');
  expect(text).not.toContain('dialog-key-xyz');
  expect(text).not.toContain(meta.phone);
  expect(d.escalate).toHaveBeenCalled();
});

test('не-платёжная ошибка провайдера → алерта нет', async () => {
  const opsAlert = { isPaymentError: require('./services/ops-alert').isPaymentError, notify: jest.fn(async () => true) };
  const d = deps({
    opsAlert,
    orchestrator: { runDialog: jest.fn(async () => { throw new Error('ECONNRESET'); }) },
  });
  await dispatcher.process(1, 'k', meta, d);
  expect(opsAlert.notify).not.toHaveBeenCalled();
});

test('unverified booking goes to staff without a draft, retry or followup', async () => {
  const d = deps({
    orchestrator: { runDialog: jest.fn(async () => ({
      replies: ['UNVERIFIED_DRAFT'], bookingReviewRequired: true, bookingFailed: true,
      bookingFailRecoverable: true, followupStopReason: 'booking_review_required',
    })) },
    followupQueue: { shouldAwaitReply: () => false, close: jest.fn(), schedule: jest.fn() },
  });
  dispatcher.enqueue(1, 'k', meta, d);
  await jest.advanceTimersByTimeAsync(1000);
  expect(d.escalate).toHaveBeenCalledWith(1, 'k', expect.stringMatching(/проверьте.*журнале/i));
  expect(d.escalate).toHaveBeenCalledTimes(1);
  expect(d.send).toHaveBeenCalledTimes(1);
  expect(d.send.mock.calls[0][1]).not.toContain('UNVERIFIED_DRAFT');
  expect(d.followupQueue.close).toHaveBeenCalledWith(1, 'k', 'cancelled', 'booking_review_required');
  expect(d.followupQueue.schedule).not.toHaveBeenCalled();
});
