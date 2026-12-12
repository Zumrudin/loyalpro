'use strict';
const { audit, PAIRS } = require('./scripts/stock-tenant-audit');
function query({ database = 'loyalpro_test', mismatch = 0 } = {}) {
  return jest.fn(async sql => {
    if (sql.includes('current_database()')) return { rows: [{ name: database }] };
    if (sql.includes('FROM salons')) return { rows: [{ id: 1 }, { id: 2 }] };
    if (sql.includes('count(*)')) return { rows: [{ mismatches: mismatch }] };
    return { rows: [] };
  });
}
test('default audit is read-only and counts all six pairs for each salon', async () => {
  const q = query(); const report = await audit(q);
  expect(report.counts).toEqual(Object.fromEntries(PAIRS.map(p => [p.constraint, 0])));
  expect(report.validated).toBe(false);
  expect(q).toHaveBeenCalledWith('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const counts = q.mock.calls.filter(([sql]) => sql.includes('count(*)'));
  expect(counts).toHaveLength(12);
  for (const [sql, params] of counts) {
    expect(sql).toMatch(/c.salon_id = \$1/);
    expect(sql).toMatch(/p.salon_id IS DISTINCT FROM c.salon_id/);
    expect([1,2]).toContain(params[0]);
  }
  expect(q.mock.calls.some(([sql]) => sql.includes('VALIDATE CONSTRAINT'))).toBe(false);
});
test('validate checks database and zero counts before all constraints in one transaction', async () => {
  const q = query(); expect((await audit(q, { validate: true })).validated).toBe(true);
  const calls = q.mock.calls.map(([sql]) => sql);
  expect(calls.filter(sql => sql.includes('VALIDATE CONSTRAINT'))).toHaveLength(6);
  expect(calls.findIndex(sql => sql.includes('VALIDATE CONSTRAINT')))
    .toBeGreaterThan(calls.map(sql => sql.includes('count(*)')).lastIndexOf(true));
  expect(calls.at(-1)).toBe('COMMIT');
});
test.each([
  { database: 'other_database', mismatch: 0 }, { database: 'loyalpro_test', mismatch: 1 },
])('validate refuses unsafe conditions: %j', async options => {
  const q = query(options);
  await expect(audit(q, { validate: true })).rejects.toThrow();
  expect(q.mock.calls.some(([sql]) => sql.includes('VALIDATE CONSTRAINT'))).toBe(false);
  expect(q).toHaveBeenCalledWith('ROLLBACK');
});
test('validation failure rolls back all previous validation', async () => {
  const base = query();
  const q = jest.fn(async (sql, params) => {
    if (sql.includes('VALIDATE CONSTRAINT')) throw new Error('Тестовый сбой');
    return base(sql, params);
  });
  await expect(audit(q, { validate: true })).rejects.toThrow('Тестовый сбой');
  expect(q).toHaveBeenCalledWith('ROLLBACK');
  expect(q).not.toHaveBeenCalledWith('COMMIT');
});
