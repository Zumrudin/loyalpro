'use strict';
jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-test-secret' }));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
const { db } = require('./db');
const h = require('./services/journal/history');
const base = { id: 8, datetime: '2026-11-12T10:00:00+03:00', staff: { id: 1, name: 'Юлия' }, staff_id: 1, seance_length: 3600, attendance: 0,
  services: [{ id: 7, title: 'Чистка', amount: 1, cost: 3000 }], comment: '', custom_color: '', record_labels: [], paid_full: 0, deleted: false,
  client: { name: 'Анна', phone: '79200255591', email: 'a@b.c' } };
beforeEach(() => jest.clearAllMocks());

describe('diffRecords', () => {
  test('no previous state → no changes (creation)', () => expect(h.diffRecords(null, base)).toEqual([]));
  test('time, master, services, length, status, comment, colour, labels, payment, deletion', () => {
    const next = { ...base, datetime: '2026-11-12T12:30:00+03:00', staff: { id: 2, name: 'Пери' }, staff_id: 2, seance_length: 4500, attendance: 2,
      services: [{ id: 7, title: 'Чистка', amount: 2, cost: 6000 }], comment: 'Позвонить', custom_color: 'F4A0A0',
      record_labels: [{ id: 3, title: 'VIP' }], paid_full: 1, deleted: true };
    expect(h.diffRecords(base, next).map(c => [c.label, c.from, c.to])).toEqual([
      ['Время', '12.11 10:00', '12.11 12:30'], ['Специалист', 'Юлия', 'Пери'], ['Услуги, количество, цена и скидка', 'Чистка — 3000 ₽', 'Чистка ×2 — 6000 ₽'],
      ['Длительность', '60 мин', '75 мин'], ['Статус', 'Ожидание', 'Подтвердил'], ['Комментарий', null, 'Позвонить'],
      ['Цвет', null, '#f4a0a0'], ['Метки', null, 'VIP'], ['Оплата', 'не оплачено', 'оплачено'], ['Удалена', 'нет', 'да'],
    ]);
  });
  test('client phone and email never appear', () => {
    const out = h.diffRecords(base, { ...base, client: { name: 'Другая', phone: '79000000000', email: 'x@y.z' } });
    expect(out).toEqual([{ field: 'client', label: 'Клиент', from: 'Анна', to: 'Другая' }]);
    expect(JSON.stringify(out)).not.toMatch(/79000000000|x@y\.z|79200255591|a@b\.c/);
  });
});

describe('mergeHistory', () => {
  const hook = (at, status, data) => ({ created_at: new Date(at), status, data });
  test('webhooks diffed in order, empty repeats dropped; packages with author and step states; newest first', () => {
    const events = h.mergeHistory([
      hook('2026-11-12T07:00:00Z', 'create', base),
      hook('2026-11-12T07:05:00Z', 'update', base),
      hook('2026-11-12T07:10:00Z', 'update', { ...base, comment: 'Позвонить' }),
    ], [
      { id: 5, user_id: 4, status: 'failed', error_text: 'Время занято', created_at: new Date('2026-11-12T07:07:00Z'),
        steps: [{ kind: 'move', state: 'failed', draftJson: '{"client":{"phone":"79200255591"}}', params: { clientPhone: '79200255591' } }] },
    ], new Map([[4, 'Мария']]));
    expect(events.map(e => [e.source, e.title])).toEqual([
      ['yclients', 'Запись изменена'], ['journal', 'перенос — ошибка передачи'], ['yclients', 'Запись создана'],
    ]);
    expect(events[0].changes).toEqual([{ field: 'comment', label: 'Комментарий', from: null, to: 'Позвонить' }]);
    expect(events[1]).toMatchObject({ author: 'LoyalPro: Мария', status: 'failed', steps: [{ kind: 'move', state: 'failed' }], error: 'Время занято' });
    expect(JSON.stringify(events)).not.toMatch(/79200255591|a@b\.c/);
  });
  test('cancelled package with empty steps does not crash', () => {
    const ev = h.mergeHistory([], [{ id: 1, user_id: 4, status: 'cancelled', steps: [], created_at: new Date('2026-11-12T07:00:00Z') }], new Map());
    expect(ev[0]).toMatchObject({ title: 'Удалена до отправки', steps: [], error: null, author: 'LoyalPro: автор не указан' });
    expect(() => h.mergeHistory([], [{ id: 2, status: 'failed', steps: null, created_at: new Date() }], new Map())).not.toThrow();
  });
  test('drop-only marker package reads as a deleted unsent payment', () => {
    const [e] = h.mergeHistory([], [{ id: 3, status: 'cancelled', steps: [{ kind: 'drop_payment', state: 'done' }], created_at: new Date() }], new Map());
    expect(e.title).toBe('Неотправленная оплата удалена');
  });
  test('legacy package exposes its payment amount before its finance mirror arrives', () => {
    const op = '00000000-0000-4000-8000-000000000101';
    const events = h.mergeHistory([], [{ id: 9, user_id: 4, status: 'queued', created_at: new Date('2026-11-12T07:00:00Z'),
      steps: [{ kind: 'pay', opId: op, state: 'pending', params: { method: 'account', methodId: 6, amount: 1250 } }] }], new Map([[4, 'Мария']]), [],
    [{ operation_id: op, action: 'payment', method: 'account', amount: 1250, state: 'confirmed', created_at: new Date() }]);
    const payment = events.find(e => e.changes.some(c => c.field === 'payment'));
    expect(payment).toMatchObject({ author: 'LoyalPro: Мария', title: 'Оплата сохранена — сохранено' });
    expect(payment.changes).toEqual([{ field: 'payment', label: 'Оплата', from: null, to: '1 250 ₽ · касса #6' }]);
  });
  test('finance status and method are explicit for pending cash and rejected bonus operations', () => {
    const events = h.mergeHistory([], [], new Map(), [], [], [
      { journal_operation_id: 'cash-op', kind: 'visit_payment', method: 'cash', amount: 700, status: 'pending', occurred_at: '2026-11-12T07:00:00Z' },
      { journal_operation_id: 'bonus-op', kind: 'bonus_redemption', method: 'bonus', amount: -200, status: 'rejected', occurred_at: '2026-11-12T07:01:00Z' },
    ]);
    expect(events.map(e => e.title)).toEqual(['Бонусы — не списаны', 'Оплата — ожидает подтверждения']);
    expect(events[0].changes).toEqual([{ field: 'bonus_redemption', label: 'Бонусы', from: null, to: '200 бонусов' }]);
    expect(events[1].changes).toEqual([{ field: 'visit_payment', label: 'Оплата', from: null, to: '700 ₽ · наличные' }]);
  });
  test('local drop and unsent delete are applied locally, not described as sent or cancelled', () => {
    const at = new Date('2026-11-12T07:00:00Z');
    const dropped = { id: 10, status: 'cancelled', steps: [], created_at: at, overlay: { audit: { version: 1, actor: { userId: 4, name: 'Мария' }, events: [{ action: 'drop_payment', changes: [], details: { method: 'account', amount: 50 } }] } } };
    const deleted = { id: 11, status: 'cancelled', create_outbox_id: 7, steps: [], created_at: at, overlay: { kind: 'patch', patch: { deleted: true }, audit: { version: 1, actor: { userId: 4, name: 'Мария' }, events: [{ action: 'delete', changes: [{ field: 'deleted', label: 'Удалена', from: 'нет', to: 'да' }] }] } } };
    const events = h.mergeHistory([], [dropped, deleted]);
    expect(events.map(e => [e.title, e.status])).toEqual([['Неотправленная оплата удалена в LoyalPro', 'local'], ['Несохранённая запись удалена в LoyalPro', 'local']]);
  });
  test('partial payment is paid_full=2; date is the fallback for datetime', () => {
    const d = h.diffRecords({ ...base, paid_full: 0 }, { ...base, paid_full: 2 });
    expect(d).toEqual([{ field: 'paid_full', label: 'Оплата', from: 'не оплачено', to: 'частично' }]);
    const noDt = { ...base, datetime: undefined, date: '2026-11-12 15:00:00' };
    expect(h.diffRecords(base, noDt).map(c => [c.label, c.to])).toEqual([['Время', '12.11 15:00']]);
  });
  test('package event carries errorCode', () => {
    const [e] = h.mergeHistory([], [{ id: 1, status: 'failed', error_code: 'slot_taken', error_text: 'Занято', steps: [], created_at: new Date() }], new Map());
    expect(e).toMatchObject({ error: 'Занято', errorCode: 'slot_taken' });
  });
  test('equal time: newer on top', () => {
    const t = '2026-11-12T07:00:00Z';
    const ev = h.mergeHistory([{ created_at: new Date(t), status: 'update', data: base }, { created_at: new Date(t), status: 'update', data: { ...base, comment: 'a' } }, { created_at: new Date(t), status: 'update', data: { ...base, comment: 'b' } }], [], new Map());
    expect(ev.map(e => e.changes[0]?.to)).toEqual(['b', 'a', undefined]);
  });
  test('cap 200', () => {
    const many = Array.from({ length: 250 }, (_, i) => hook(new Date(Date.UTC(2026, 10, 12, 0, i)).toISOString(), 'update', { ...base, comment: 'c' + i }));
    expect(h.mergeHistory(many, [], new Map())).toHaveLength(200);
  });
});

describe('load', () => {
  test('salon-scoped queries; webhooks by record id as text; packages of the record and of its create', async () => {
    db.any.mockImplementation(async sql => {
      if (/FROM stock_movements/.test(sql)) return [];
      if (/FROM webhook_logs/.test(sql)) return [{ created_at: new Date('2026-11-12T07:00:00Z'), status: 'create', data: base }];
      if (/FROM journal_outbox/.test(sql)) return [{ id: 5, user_id: 4, status: 'done', steps: [{ kind: 'create', state: 'done' }], created_at: new Date('2026-11-12T06:59:00Z') }];
      if (/FROM users/.test(sql)) return [{ id: 4, name: 'Мария' }];
      return [];
    });
    const out = await h.load(3, 8);
    expect(out.recordId).toBe(8);
    expect(out.events.map(e => e.author)).toEqual(['Неизвестно (YClients)', 'LoyalPro: Мария']);
    const hooks = db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql));
    expect(hooks[0]).toMatch(/event_type='record'/); expect(hooks[1]).toEqual([3, '8', null]);
    const outbox = db.any.mock.calls.find(([sql]) => /FROM journal_outbox/.test(sql));
    expect(outbox[1]).toEqual([3, 8, null]);
    expect(db.any.mock.calls.find(([sql]) => /FROM users/.test(sql))[1]).toEqual([3, [4]]);
  });
  test('lower bound = record create_date minus one day (Moscow); absent date → no bound', async () => {
    db.any.mockResolvedValue([]);
    db.oneOrNone.mockResolvedValue({ create_date: '2026-11-10 12:00:00' });
    await h.load(3, 8);
    expect(db.oneOrNone.mock.calls[0][0]).toMatch(/FROM records/); expect(db.oneOrNone.mock.calls[0][1]).toEqual([3, 8]);
    const p = db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql))[1];
    expect(p[2].toISOString()).toBe('2026-11-09T09:00:00.000Z');
    db.any.mockClear(); db.oneOrNone.mockResolvedValue({ create_date: '2026-11-10T19:04:08+0300' });
    await h.load(3, 8);
    expect(db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql))[1][2].toISOString()).toBe('2026-11-09T16:04:08.000Z');
    db.any.mockClear(); db.oneOrNone.mockResolvedValue({ create_date: '' });
    await h.load(3, 8);
    expect(db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql))[1][2]).toBeNull();
    db.any.mockClear(); db.oneOrNone.mockRejectedValue(new Error('x'));
    await h.load(3, 8);
    expect(db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql))[1][2]).toBeNull();
    db.oneOrNone.mockReset();
  });
  test('negative id = unsent new record: its packages; webhooks of the created record once known', async () => {
    db.oneOrNone.mockResolvedValue({ yclients_record_id: '900' });
    db.any.mockResolvedValue([]);
    await h.load(3, -5);
    expect(db.oneOrNone.mock.calls[0][1]).toEqual([3, 5]);
    expect(db.any.mock.calls.find(([sql]) => /FROM journal_outbox/.test(sql))[1]).toEqual([3, 900, 5]);
    expect(db.any.mock.calls.find(([sql]) => /FROM webhook_logs/.test(sql))[1]).toEqual([3, '900', null]);
    db.oneOrNone.mockResolvedValue(null);
    await expect(h.load(3, -6)).rejects.toMatchObject({ status: 404 });
  });
});

test('appointment history shows actual posted material write-off and return with their units', () => {
  const rows = [
    { occurred_at: '2026-11-12T10:00:00Z', qty_base: -2, unit: 'мл', title: 'Материал', origin: 'yclients' },
    { occurred_at: '2026-11-12T11:00:00Z', qty_base: 0.5, unit: 'мл', title: 'Материал', origin: 'loyalpro' },
  ];
  expect(h.mergeHistory([], [], new Map(), [], [], [], rows)).toMatchObject([
    { title: 'Расходник возвращён на склад', changes: [{label: 'Материал', from: '0,5 мл'}] },
    { title: 'Расходник списан', changes: [{label: 'Материал', to: '2 мл'}] },
  ]);
});
