'use strict';

// Ручная отправка из «Чата» (routes/chat.js): адресация получателя и
// отложенная проверка судьбы доставки. Инцидент 2026-09-18 (tdlib 5245186003,
// номер скрыт): маршрут ответил ok, Chatpush через минуту поставил
// «Невозможно доставить» (status_id 5), и об этом не узнал никто — ни лог, ни
// админка. Повтор того же текста с reply_to последнего входящего дошёл.

jest.useFakeTimers();

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('./logger', () => ({ createLogger: () => mockLogger }));
const mockDb = { oneOrNone: jest.fn(), any: jest.fn(async () => []), query: jest.fn(async () => ({ rows: [] })) };
jest.mock('./db', () => ({ db: mockDb, pool: {} }));
const mockTransport = { getDeliveryStatus: jest.fn(async () => ({ status: { status_id: 2, description: 'Отправлено' } })), sendMessage: jest.fn(), sendFile: jest.fn() };
jest.mock('./services/messaging/transport', () => mockTransport);

const router = require('./routes/chat');
const { _internals } = router;
const { resolveRecipient, scheduleDeliveryCheck, DELIVERY_STATUS_UNDELIVERABLE } = _internals;

beforeEach(() => {
  jest.clearAllMocks();
  jest.clearAllTimers();
});

describe('resolveRecipient', () => {
  test('входящее в том же канале → phone, chat_id и reply_to (id последнего входящего)', async () => {
    mockDb.oneOrNone.mockResolvedValueOnce({ phone: null, chat_id: '5245186003', reply_to: '48124395520' });
    const r = await resolveRecipient(1, '5245186003', 'tdlib');
    expect(r).toEqual({ phone: null, chat_id: '5245186003', reply_to: '48124395520' });
    expect(mockDb.oneOrNone).toHaveBeenCalledTimes(1);
  });

  test('в этом канале клиент не писал → фолбэк по номеру БЕЗ chat_id и БЕЗ reply_to', async () => {
    mockDb.oneOrNone
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ phone: '79001112233', chat_id: '385578542', reply_to: '111' });
    const r = await resolveRecipient(1, '79001112233', 'whatsapp');
    expect(r).toEqual({ phone: '79001112233', chat_id: null, reply_to: null });
  });

  test.each(['whatsapp', 'max'])('первое сообщение через %s по карточке своего салона', async channel => {
    const key = '7' + '0'.repeat(10);
    mockDb.oneOrNone.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ phone: key });
    expect(await resolveRecipient(42, key, channel)).toEqual({ phone: key, chat_id: null, reply_to: null });
    expect(mockDb.oneOrNone.mock.calls[2][0]).toMatch(/FROM clients WHERE salon_id = \$1/);
    expect(mockDb.oneOrNone.mock.calls[2][1][0]).toBe(42);
  });

  test('личный диалог с исходящим без карточки и без входящих', async () => {
    const key = '7' + '0'.repeat(10);
    mockDb.oneOrNone.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ phone: key });
    expect(await resolveRecipient(42, key, 'whatsapp')).toEqual({ phone: key, chat_id: null, reply_to: null });
    const [sql, args] = mockDb.oneOrNone.mock.calls[2];
    expect(sql).toMatch(/FROM chatpush_messages WHERE salon_id = \$1/);
    expect(sql).toContain("direction = 'outgoing'");
    expect(sql).toContain('phone = $3');
    expect(args[2]).toBe(key);
  });

  test('входящих нет вовсе → null', async () => {
    mockDb.oneOrNone.mockResolvedValue(null);
    expect(await resolveRecipient(1, 'x', 'tdlib')).toBeNull();
  });
});

describe('scheduleDeliveryCheck', () => {
  test('статус «Невозможно доставить» → WARN с delivery id и ключом диалога', async () => {
    const get = jest.fn(async () => ({ id: 390862258, status: { description: 'Невозможно доставить', status_id: DELIVERY_STATUS_UNDELIVERABLE } }));
    scheduleDeliveryCheck(390862258, { key: '5245186003', channel: 'tdlib' }, { getDeliveryStatus: get, delayMs: 1000 });
    expect(get).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    expect(get).toHaveBeenCalledWith(390862258);
    const line = mockLogger.warn.mock.calls.map(c => String(c[0])).find(s => /390862258/.test(s));
    expect(line).toBeDefined();
    expect(line).toMatch(/НЕ ДОСТАВЛЕНО/);
    expect(line).not.toContain('5245186003');
    expect(line).not.toContain('Невозможно доставить');
  });

  test('«Доставлено» → только INFO, без WARN', async () => {
    const get = jest.fn(async () => ({ status: { description: 'Доставлено', status_id: 2 } }));
    scheduleDeliveryCheck(1, { key: 'k', channel: 'tdlib' }, { getDeliveryStatus: get, delayMs: 1000 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.info.mock.calls.map(c => String(c[0])).some(s => /delivery=1\b/.test(s))).toBe(true);
  });

  test('дефолтный getter спрашивает статус через transport у аккаунта, которым ушло (salonId, accountId)', async () => {
    scheduleDeliveryCheck(5, { key: 'k', channel: 'tdlib', salonId: 1, accountId: 9 }, { delayMs: 1000 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(mockTransport.getDeliveryStatus).toHaveBeenCalledWith(1, 'tdlib', 5, { accountId: 9 });
  });

  test('Chatpush не ответил → WARN, исключение наружу не уходит', async () => {
    const get = jest.fn(async () => { throw new Error('timeout'); });
    scheduleDeliveryCheck(2, { key: 'k', channel: 'whatsapp' }, { getDeliveryStatus: get, delayMs: 1000 });
    await jest.advanceTimersByTimeAsync(1000);
    const line = mockLogger.warn.mock.calls.map(c => String(c[0])).find(s => /delivery=2\b/.test(s));
    expect(line).toContain('статус не получен');
    expect(line).not.toContain('timeout');
  });
});

test('manual send failures do not expose provider errors, recipient or message text', async () => {
  mockDb.oneOrNone.mockResolvedValue({ phone: 'synthetic-recipient', chat_id: 'synthetic-chat', reply_to: 'synthetic-reply' });
  mockTransport.sendMessage.mockRejectedValue(new Error('synthetic-upstream-private-marker'));
  const layer = router.stack.find(l => l.route?.path === '/dialogs/:key/send');
  const req = {
    user: { salonId: 1, userId: 7, role: 'owner' },
    params: { key: 'synthetic-dialog' },
    body: { text: 'synthetic-message-content', channel: 'whatsapp' },
  };
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  await layer.route.stack.at(-1).handle(req, res);
  expect(res.status).toHaveBeenCalledWith(502);
  expect(res.json).toHaveBeenCalledWith({ error: 'Не удалось отправить сообщение' });
  expect(JSON.stringify(mockLogger)).not.toContain('synthetic-upstream-private-marker');
  expect(JSON.stringify(mockLogger)).not.toContain('synthetic-recipient');
  expect(JSON.stringify(mockLogger)).not.toContain('synthetic-message-content');
});

test('card links require a stored personal phone and access to client details', async () => {
  const handler = router.stack.find(l => l.route?.path === '/dialogs').route.stack.at(-1).handle;
  const phone = '7' + '0'.repeat(10);
  const rows = [
    { dialog_key: phone, dialog_phone: phone },
    { dialog_key: phone, in_chat_id: phone },
    { dialog_key: 'g:-1', in_phone: phone, dialog_phone: phone },
  ];
  for (const role of ['admin', 'owner', 'admin_cashier']) {
    mockDb.query.mockResolvedValueOnce({ rows });
    const res = { json: jest.fn() };
    await handler({ user: { salonId: 3, role } }, res);
    const { dialogs } = res.json.mock.calls[0][0];
    expect(dialogs.map(d => d.hasClientPhone)).toEqual([role !== 'admin_cashier', false, false]);
    expect(dialogs[0].phone).toBe(phone);
  }
});
