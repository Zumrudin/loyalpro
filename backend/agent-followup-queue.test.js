'use strict';

const queue = require('./services/agent/followup-queue');

// Мок пула: собираем вызовы, отдаём заранее подготовленные результаты.
function mockDb(result = { rowCount: 1, rows: [] }) {
  const calls = [];
  return {
    calls,
    any: async () => [],
    query: async (sql, params) => { calls.push({ sql, params }); return result; },
    oneOrNone: async (sql, params) => { calls.push({ sql, params }); return result.rows[0] || null; },
  };
}

const SETTINGS = { followupDelay1Min: 15, followupDelay2Min: 60 };
const META = { phone: '79200255591', channel: 'whatsapp', chatId: null };

describe('schedule', () => {
  test('выключенная фича не пишет в БД вовсе', async () => {
    const db = mockDb();
    const r = await queue.schedule(1, '79200255591', META,
      { followupDelay1Min: 0, followupDelay2Min: 60 }, { db });
    expect(r).toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  test('ставит строку на якорь + первый интервал', async () => {
    const db = mockDb();
    const anchor = new Date('2026-08-11T10:00:00.000Z');
    const ok = await queue.schedule(1, '79200255591', META, SETTINGS, { db, now: anchor });
    expect(ok).toBe(true);
    expect(db.calls).toHaveLength(1);
    const { sql, params } = db.calls[0];
    expect(sql).toMatch(/INSERT INTO agent_followups/);
    // Свежая реплика Милы перезаводит ожидание: якорь и стадия сбрасываются.
    expect(sql).toMatch(/ON CONFLICT/);
    expect(params[1]).toBe('79200255591');
    expect(new Date(params[6]).toISOString()).toBe('2026-08-11T10:15:00.000Z');
  });

  // Перезавод — НОВЫЙ цикл ожидания. Журнал прошлого цикла на живой строке
  // оставлять нельзя: stage=0 при заполненном nudge1_at читается разбором
  // инцидента как «напомнили в текущем цикле», чего не было.
  test('перезавод сбрасывает журнал прошлого цикла', () => {
    const db = mockDb();
    return queue.schedule(1, 'k', META, SETTINGS, { db }).then(() => {
      const { sql } = db.calls[0];
      for (const f of ['nudge1_at=NULL', 'final_at=NULL', 'rendered_text=NULL', 'error=NULL']) {
        expect(sql.replace(/\s+/g, '')).toContain(f.replace(/\s+/g, ''));
      }
    });
  });

  test('turnId хода-якоря пишется в anchor_turn_id и обновляется при перезаводе', async () => {
    const db = mockDb();
    await queue.schedule(1, '79200255591', META, SETTINGS, { db, turnId: 'turn-abc' });
    const { sql, params } = db.calls[0];
    expect(sql).toMatch(/anchor_turn_id/);
    expect(sql).toMatch(/DO UPDATE SET[\s\S]*anchor_turn_id\s*=\s*\$8/);
    // Новый цикл — журнал бонусной фразы прошлого цикла сбрасывается.
    expect(sql).toMatch(/bonus_kind\s*=\s*NULL/);
    expect(sql).toMatch(/bonus_balance\s*=\s*NULL/);
    expect(params[7]).toBe('turn-abc');
  });
  test('без turnId — NULL', async () => {
    const db = mockDb();
    await queue.schedule(1, '79200255591', META, SETTINGS, { db });
    expect(db.calls[0].params[7]).toBe(null);
  });

  test('без dialogKey не пишет ничего', async () => {
    const db = mockDb();
    expect(await queue.schedule(1, '', META, SETTINGS, { db })).toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  test('сбой БД не бросает наружу — ход клиента важнее строки очереди', async () => {
    const db = { any: async () => [], query: async () => { throw new Error('db down'); } };
    await expect(queue.schedule(1, 'k', META, SETTINGS, { db })).resolves.toBe(false);
  });
});

describe('close', () => {
  test('гасит только живую строку и пишет причину', async () => {
    const db = mockDb({ rowCount: 1, rows: [] });
    const ok = await queue.close(1, '79200255591', 'answered', 'client_replied', { db });
    expect(ok).toBe(true);
    const { sql, params } = db.calls[0];
    expect(sql).toMatch(/UPDATE agent_followups/);
    expect(sql).toMatch(/status\s*=\s*'scheduled'/);
    expect(params).toEqual([1, '79200255591', 'answered', 'client_replied']);
  });

  test('неизвестный статус отвергается — опечатка не должна писать мусор', async () => {
    const db = mockDb();
    await expect(queue.close(1, 'k', 'ответили', 'x', { db })).rejects.toThrow(/bad status/);
  });

  test('сбой БД не бросает наружу', async () => {
    const db = { any: async () => [], query: async () => { throw new Error('db down'); } };
    await expect(queue.close(1, 'k', 'answered', 'client_replied', { db })).resolves.toBe(false);
  });
});

describe('shouldAwaitReply', () => {
  const ok = { delivered: true, writeSucceeded: false, escalated: false, silent: false };

  test('обычный ответ Милы → ждём клиента', () => {
    expect(queue.shouldAwaitReply(ok)).toBe(true);
  });

  test('реплики не доставлены → ждать нечего', () => {
    expect(queue.shouldAwaitReply({ ...ok, delivered: false })).toBe(false);
  });

  // Запись оформлена: молчание пациента означает «всё понятно», а не лид.
  test('запись оформлена в этом ходу → не ждём', () => {
    expect(queue.shouldAwaitReply({ ...ok, writeSucceeded: true })).toBe(false);
  });

  test('диалог ушёл на человека → не ждём', () => {
    expect(queue.shouldAwaitReply({ ...ok, escalated: true })).toBe(false);
  });

  // closing.js и высокая оценка визита: Мила сознательно промолчала.
  test('ход решил промолчать → не ждём', () => {
    expect(queue.shouldAwaitReply({ ...ok, silent: true })).toBe(false);
  });

  test('пустой аргумент не роняет вызов', () => {
    expect(queue.shouldAwaitReply()).toBe(false);
  });
});


test('a blocked booking confirmation must not start a reminder loop', () => {
  expect(queue.shouldAwaitReply({ delivered: true, writeSucceeded: false, escalated: false,
    followupStopReason: 'booking_confirmation_required' })).toBe(false);
});

describe('closeByPhone (запись в CRM)', () => {
  test('гасит все scheduled-строки салона по номеру одним UPDATE', async () => {
    const calls = [];
    const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 2, rows: [] }; } };
    const n = await queue.closeByPhone(1, '79200255591', 'booked_in_crm', { db });
    expect(n).toBe(2);
    expect(calls[0].sql).toMatch(/UPDATE agent_followups/);
    expect(calls[0].sql).toMatch(/status\s*=\s*'cancelled'/);
    expect(calls[0].sql).toMatch(/phone\s*=\s*ANY\(\$2/);
    expect(calls[0].sql).toMatch(/status\s*=\s*'scheduled'/);
    expect(calls[0].params[0]).toBe(1);
    expect(calls[0].params[2]).toBe('booked_in_crm');
  });

  test('номер сверяется со ВСЕМИ формами: строка могла лечь сырым meta.phone', async () => {
    for (const input of ['79200255591', '+7 (920) 025-55-91', '89200255591', '9200255591']) {
      const calls = [];
      const db = { query: async (sql, params) => { calls.push(params); return { rowCount: 0, rows: [] }; } };
      await queue.closeByPhone(1, input, 'booked_in_crm', { db });
      expect(calls[0][1]).toEqual(expect.arrayContaining(
        ['79200255591', '+79200255591', '89200255591', '9200255591']));
    }
  });

  test('нероссийский номер — только как есть (и в цифрах), без выдуманных РФ-форм', async () => {
    const calls = [];
    const db = { query: async (sql, params) => { calls.push(params); return { rowCount: 0, rows: [] }; } };
    await queue.closeByPhone(1, '+994501234567', 'x', { db });
    expect(calls[0][1].sort()).toEqual(['+994501234567', '994501234567']);
  });

  test('SSE-событие уходит по КЛЮЧУ ДИАЛОГА каждой погашенной строки, а не по номеру', async () => {
    const chatEvents = require('./services/chat-events');
    const spy = jest.spyOn(chatEvents, 'emitFollowupStatus').mockImplementation(() => {});
    try {
      const db = { query: async () => ({ rowCount: 2, rows: [{ dialog_key: '79200255591' }, { dialog_key: '298342940' }] }) };
      await queue.closeByPhone(1, '79200255591', 'booked_in_crm', { db });
      expect(spy.mock.calls).toEqual([
        [1, '79200255591', 'cancelled', 0],
        [1, '298342940', 'cancelled', 0],
      ]);
    } finally { spy.mockRestore(); }
  });

  test('strict webhook caller can distinguish a failed close from no matches', async () => {
    const db = { query: async () => { throw new Error('test failure'); } };
    await expect(queue.closeByPhone(1, 'synthetic', 'booked_in_crm', { db, strict: true }))
      .rejects.toThrow('test failure');
  });

  test('без номера или салона — 0 и без запроса; сбой БД — 0', async () => {
    const db = { query: async () => { throw new Error('boom'); } };
    expect(await queue.closeByPhone(1, '', 'x', { db })).toBe(0);
    expect(await queue.closeByPhone(null, '79200255591', 'x', { db })).toBe(0);
    expect(await queue.closeByPhone(1, '79200255591', 'x', { db })).toBe(0);
  });
});
