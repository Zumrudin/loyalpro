'use strict';

jest.mock('./config', () => ({}));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
const { db } = require('./db');
const history = require('./services/journal/history');

const created = '2026-11-18 10:25:31';
const hook = (status, data, at = '2026-11-18T07:25:33Z') => ({ status, data, created_at: at });

function arrange({ hooks = [], record = null, names = [], outbox = [], operations = [] } = {}) {
  db.oneOrNone.mockResolvedValue(record);
  db.any.mockImplementation(async (sql, args) => {
    if (sql.includes('FROM webhook_logs')) return hooks;
    if (sql.includes('FROM journal_outbox')) return outbox;
    if (sql.includes('FROM journal_operations')) return operations;
    if (sql.includes('FROM journal_reference_cache')) {
      expect(sql).toMatch(/salon_id=\$1 AND kind='history_users'/);
      expect(sql).toMatch(/HAVING COUNT\(\*\)=1/);
      return names.filter(row => row.salon === args[0] && args[1].includes(String(row.user_id)));
    }
    return [];
  });
}
beforeEach(() => jest.clearAllMocks());

test('create resolves the YClients account inside the salon, independently of local user and assigned staff IDs', async () => {
  arrange({
    hooks: [hook('create', { created_user_id: 17, staff: { id: 17, name: 'Исполнитель' } })],
    names: [{ salon: 3, user_id: 17, name: 'Оператор' }, { salon: 4, user_id: 17, name: 'Другой' }],
  });
  expect((await history.load(3, 104)).events[0]).toMatchObject({ author: 'YClients: Оператор', source: 'yclients' });
  expect(db.any.mock.calls.find(([sql]) => sql.includes('FROM journal_reference_cache'))[1]).toEqual([3, ['17']]);
  expect(db.any.mock.calls.some(([sql]) => sql.includes('FROM users'))).toBe(false);
});

test.each([
  ['update', { created_user_id: 11, deleted_user_id: 21 }],
  ['delete', { created_user_id: 11, updated_user_id: 21 }],
  ['create', { created_user_id: true }], ['create', { created_user_id: [11] }],
  ['update', { updated_user_id: '0x11' }], ['update', { updated_user_id: 'invalid' }],
])('%s without a valid matching action actor stays unknown', async (status, fields) => {
  arrange({ hooks: [hook(status, {
    ...fields, user_id: 11, staff: { id: 11, name: 'Исполнитель' }, client: { id: 11 },
    documents: [{ user_id: 11 }], actor_name: 'Случайное имя',
  })] });
  expect((await history.load(3, 104)).events[0].author).toBe('Неизвестно (YClients)');
  expect(db.any.mock.calls.some(([sql]) => sql.includes('FROM journal_reference_cache'))).toBe(false);
});

test.each([['update', 'updated_user_id'], ['delete', 'deleted_user_id']])(
  '%s uses only the explicit actor extension for that action', async (status, field) => {
    arrange({
      hooks: [hook(status, { created_user_id: 17, [field]: '19', staff_id: 21 })],
      names: [{ salon: 3, user_id: 19, name: 'Редактор' }],
    });
    expect((await history.load(3, 104)).events[0].author).toBe('YClients: Редактор');
  },
);

test.each([
  { names: [] }, { names: [{ salon: 4, user_id: 17, name: 'Другой' }] },
  { names: [{ salon: 3, user_id: 17, name: 'login@example.invalid' }] },
])(
  'an unavailable or contact-like display name falls back to the actor ID', async ({ names }) => {
    arrange({ hooks: [hook('create', { created_user_id: '17' })], names });
    expect((await history.load(3, 104)).events[0].author).toBe('YClients: пользователь #17');
  },
);

test('imported creation uses the original time and creator, with no fabricated initial values', async () => {
  arrange({
    record: { create_date: created, created_user_id: 17 },
    hooks: [hook('update', { created_user_id: 17, attendance: 1, seance_length: 3600 })],
    names: [{ salon: 3, user_id: 17, name: 'Оператор' }],
  });
  const { events } = await history.load(3, 104);
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ author: 'Неизвестно (YClients)', changes: [] });
  expect(events[1]).toMatchObject({ title: 'Запись создана', at: '2026-11-18T07:25:31.000Z', author: 'YClients: Оператор', changes: [] });
});

test.each([
  { hooks: [hook('create', { created_user_id: 17 })] },
  { operations: [{ action: 'create', operation_id: 'create-op', state: 'done' }] },
  { outbox: [{ overlay: { kind: 'create' }, steps: [{ kind: 'create', state: 'done' }], status: 'done' }] },
  { hooks: Array.from({ length: history.CAP }, () => hook('update', { attendance: 1 })) },
])('existing or truncated history does not gain an inferred creation', async (fixture) => {
  arrange({ ...fixture, record: { create_date: created, created_user_id: 915 } });
  const { events } = await history.load(3, 104);
  expect(events.some(event => event.at === '2026-11-18T07:25:31.000Z')).toBe(false);
});

test.each(['invalid', '', '2026-02-30 11:10:00'])('invalid mirror creation date %p yields no creation event', async stamp => {
  arrange({ record: { create_date: stamp, created_user_id: 17 } });
  expect((await history.load(3, 104)).events).toEqual([]);
});

test('partial status updates preserve earlier details and repeated deletes appear once', async () => {
  const initial = { datetime: '2026-11-18T12:30:00+0300', attendance: 0, staff_id: 7,
    staff: { id: 7, name: 'Исполнитель' }, services: [{ title: 'Услуга' }] };
  arrange({ hooks: [
    hook('delete', { deleted: true }), hook('delete', { deleted: true }),
    hook('update', { attendance: 1 }), hook('update', { attendance: 2 }), hook('create', initial),
  ] });
  const { events } = await history.load(3, 104);
  expect(events.map(e => e.action)).toEqual(['delete', 'update', 'update', 'create']);
  expect(events[1].changes).toEqual([{ field: 'attendance', label: 'Статус', from: 'Подтвердил', to: 'Пришёл' }]);
  expect(events[2].changes.map(c => c.field)).toEqual(['attendance']);
  expect(events[3].changes[0]).toMatchObject({ field: 'datetime', from: null, to: '18.11 12:30' });
});
