'use strict';
const p = require('./services/finance-access-policy');
const { resolveAccess, normalizePolicy, can, assertCan, canAccessAccount, historyCutoff, sqlScope,
        PolicyError, AccessDeniedError, ALL_ACTIONS, DEFAULT_ROLES } = p;

// 2026-12-18 12:00 UTC = 15:00 по Москве → «сегодня» 2026-12-18.
const NOW = new Date('2026-12-18T12:00:00Z');
const opts = { now: NOW };

const owner = { userId: 1, role: 'owner' };
const admin = { userId: 2, role: 'admin' };
const staff = { userId: 3, role: 'staff' };

describe('default owner/admin', () => {
  test('owner получает полный доступ', () => {
    const a = resolveAccess(owner);
    expect(a.granted).toBe(true);
    expect(a.actions).toEqual([...ALL_ACTIONS]);
    expect(a.accounts).toBeNull();
    expect(a.historyDays).toBeNull();
  });

  test('admin получает полный доступ', () => {
    expect(resolveAccess(admin).granted).toBe(true);
  });

  test('по умолчанию действия разрешены', () => {
    const a = resolveAccess(owner);
    for (const action of ALL_ACTIONS) expect(can(a, action)).toBe(true);
  });

  test('роль вне списка без политики — отказ', () => {
    const a = resolveAccess(staff);
    expect(a.granted).toBe(false);
    expect(can(a, 'view')).toBe(false);
    expect(sqlScope(a).where).toBe('FALSE');
  });

  test('DEFAULT_ROLS содержит owner и admin', () => {
    expect(DEFAULT_ROLES).toEqual(['owner', 'admin']);
  });
});

describe('per-account permissions', () => {
  const policies = [{ userId: 2, accounts: [7, 9] }];
  const a = resolveAccess(admin, policies);

  test('список касс применяется', () => {
    expect(a.accounts).toEqual([7, 9]);
  });

  test('доступ к разрешённой/чужой кассе', () => {
    expect(canAccessAccount(a, 7)).toBe(true);
    expect(canAccessAccount(a, '9')).toBe(true);
    expect(canAccessAccount(a, 8)).toBe(false);
    expect(canAccessAccount(a, null)).toBe(false);
  });

  test('без ограничения — любая касса', () => {
    expect(canAccessAccount(resolveAccess(owner), 123)).toBe(true);
    expect(canAccessAccount(resolveAccess(owner), null)).toBe(true);
  });

  test('пустой массив касс — доступа нет', () => {
    const none = resolveAccess(admin, [{ userId: 2, accounts: [] }]);
    expect(canAccessAccount(none, 7)).toBe(false);
    expect(sqlScope(none).where).toBe('FALSE');
  });

  test('дубликаты и не-строковые id нормализуются', () => {
    const n = normalizePolicy({ accounts: ['7', 7, 9] });
    expect(n.accounts).toEqual([7, 9]);
  });

  test.each([[['abc']], [[1.5]], [[0]], [['7x']], [[' ']]])('некорректный accounts %j бросает PolicyError', bad => {
    expect(() => normalizePolicy({ accounts: bad })).toThrow(PolicyError);
  });
});

describe('bounded history', () => {
  test('historyDays ограничивает глубину истории', () => {
    const a = resolveAccess(admin, [{ userId: 2, historyDays: 30 }]);
    expect(historyCutoff(a, opts)).toBe('2026-11-19');
  });

  test('один день — только сегодня', () => {
    const a = resolveAccess(admin, [{ userId: 2, historyDays: 1 }]);
    expect(historyCutoff(a, opts)).toBe('2026-12-18');
  });

  test('по умолчанию история не ограничена', () => {
    expect(historyCutoff(resolveAccess(owner), opts)).toBeNull();
  });

  test.each([[0], [-5], [1.5], ['x'], [40000]])('некорректный historyDays %j бросает PolicyError', bad => {
    expect(() => normalizePolicy({ historyDays: bad })).toThrow(PolicyError);
  });
});

describe('action grants', () => {
  const a = resolveAccess(admin, [{ userId: 2, actions: ['view'] }]);

  test('разрешённое действие проходит', () => {
    expect(can(a, 'view')).toBe(true);
  });

  test('не выданное действие запрещено', () => {
    expect(can(a, 'export')).toBe(false);
    expect(can(a, 'branch-opening')).toBe(false);
  });

  test('assertCan бросает AccessDeniedError с именем действия', () => {
    expect(() => assertCan(a, 'export')).toThrow(AccessDeniedError);
    expect(() => assertCan(a, 'export')).toThrow('Действие не разрешено: export');
    expect(assertCan(a, 'view')).toBeUndefined();
  });

  test('у отказанного доступа нет действий', () => {
    expect(() => assertCan(resolveAccess(staff), 'view')).toThrow(AccessDeniedError);
  });

  test('неизвестное действие в политике бросает PolicyError', () => {
    expect(() => normalizePolicy({ actions: ['hack'] })).toThrow(PolicyError);
  });
});

describe('sqlScope — SQL-хелпер с плейсхолдерами', () => {
  test('полный доступ — пустой скоуп', () => {
    const s = sqlScope(resolveAccess(owner), opts);
    expect(s).toEqual({ where: 'TRUE', params: [], nextIndex: 1 });
  });

  test('фильтр по кассам — ANY с плейсхолдером, значение в params', () => {
    const a = resolveAccess(admin, [{ userId: 2, accounts: [7, 9] }]);
    const s = sqlScope(a, opts);
    expect(s.where).toBe('f.account_id = ANY($1::bigint[])');
    expect(s.params).toEqual([[7, 9]]);
    expect(s.nextIndex).toBe(2);
  });

  test('граница истории — дата плейсхолдером', () => {
    const a = resolveAccess(admin, [{ userId: 2, historyDays: 30 }]);
    const s = sqlScope(a, opts);
    expect(s.where).toBe('f.op_date >= $1::date');
    expect(s.params).toEqual(['2026-11-19']);
  });

  test('оба ограничения в одном фрагменте', () => {
    const a = resolveAccess(admin, [{ userId: 2, accounts: [7], historyDays: 30 }]);
    const s = sqlScope(a, opts);
    expect(s.where).toBe('f.account_id = ANY($1::bigint[]) AND f.op_date >= $2::date');
    expect(s.params).toEqual([[7], '2026-11-19']);
    expect(s.nextIndex).toBe(3);
  });

  test('startIndex продолжает нумерацию существующих параметров', () => {
    // Как в buildWhere finance.js: салон — $1, даты — $2/$3.
    const a = resolveAccess(admin, [{ userId: 2, accounts: [7], historyDays: 30 }]);
    const s = sqlScope(a, { ...opts, startIndex: 4 });
    expect(s.where).toBe('f.account_id = ANY($4::bigint[]) AND f.op_date >= $5::date');
    expect(s.params).toEqual([[7], '2026-11-19']);
    expect(s.nextIndex).toBe(6);
  });

  test('значения не попадают в текст SQL — только плейсхолдеры', () => {
    const a = resolveAccess(admin, [{ userId: 2, accounts: [7, 9], historyDays: 30 }]);
    const s = sqlScope(a, opts);
    expect(s.where).not.toMatch(/[79]/);
    expect(s.where).not.toMatch(/2026-11-19/);
    expect(s.where.match(/\$\d+/g)).toHaveLength(2);
  });

  test('отказанный доступ даёт непроходимый WHERE', () => {
    expect(sqlScope(resolveAccess(staff))).toEqual({ where: 'FALSE', params: [], nextIndex: 1 });
  });

  test('некорректный startIndex бросает PolicyError', () => {
    expect(() => sqlScope(resolveAccess(owner), { startIndex: 0 })).toThrow(PolicyError);
  });
});
