'use strict';

const { normalizeType, issue, apply, materialize, status } = require('./services/abonements/rules');

const services = [
  { id: 1, title: 'Услуга А', limit: 3 },
  { id: 2, title: 'Услуга Б', limit: null }
];
const type = {
  title: 'Абонемент', groupId: null, price: 99.95, mode: 'shared', limit: 2, services,
  duration: 10, unit: 'day', activation: 'sale', autoDays: null, freezeDays: 4
};
const today = '2026-02-01';
const use = { kind: 'use', serviceId: 1 };

function fails(fn, code) {
  expect(fn).toThrow(expect.objectContaining({ status: code }));
}

test.each([
  { services: [] }, { services: [services[0], services[0]] }, { limit: 2.5 },
  { duration: null, limit: null }, { mode: 'split', duration: null }, { title: '' },
  { price: -1 }, { price: 1.999 }, { duration: 1000 }, { unit: 'toString' },
  { groupId: '23' }, { freezeDays: -1 }, { activation: 'first', autoDays: -1 }
])('отклоняет некорректный тип %j', patch => {
  fails(() => normalizeType({ ...type, ...patch }), 400);
});

test.each([
  ['2026-02-28', 1, 'month', '2026-03-27'],
  ['2026-02-28', 2, 'month', '2026-04-27'],
  ['2028-02-01', 1, 'month', '2028-02-29'],
  ['2026-01-31', 1, 'month', '2026-03-02'],
  ['2026-12-28', 1, 'week', '2027-01-03'],
  ['2028-02-29', 1, 'year', '2029-02-28'],
  ['2026-03-02', 1, 'day', '2026-03-02']
])('вычисляет включительный срок %s + %i %s', (on, duration, unit, expected) => {
  const state = issue({ ...type, duration, unit }, on);
  expect(state.expiresOn).toBe(expected);
  expect(status(state, expected)).toBe('active');
});

test('проверяет даты без неявного переноса в следующий месяц', () => {
  fails(() => issue(type, '2026-02-29'), 400);
  fails(() => issue(type, '01.02.2026'), 400);
  fails(() => apply(issue(type, today), use, '2026-01-31'), 400);
});

test('активация при первом посещении, общий остаток и возврат после исчерпания', () => {
  const issued = issue({ ...type, activation: 'first', duration: null }, today);
  expect(status(issued, today)).toBe('issued');
  fails(() => apply(issued, { kind: 'freeze' }, today), 409);
  fails(() => apply(issued, { ...use, serviceId: 9 }, today), 400);
  const once = apply(issued, use, '2026-02-14');
  expect(once).toMatchObject({ activatedOn: '2026-02-14', expiresOn: null, remaining: { shared: 1 } });
  expect(issued).toMatchObject({ activatedOn: null, remaining: { shared: 2 } });
  const twice = apply(once, { ...use, serviceId: 2 }, '2026-02-14');
  expect(status(twice, '2026-02-15')).toBe('exhausted');
  fails(() => apply(twice, use, '2026-02-15'), 409);
  const restored = apply(twice, { kind: 'adjust', quantity: 1 }, '2026-02-15');
  expect(status(restored, '2026-02-15')).toBe('active');
  fails(() => apply(restored, { kind: 'adjust', quantity: -2 }, '2026-02-15'), 409);
});

test('автоактивация использует дату порога при запоздалом чтении', () => {
  const state = issue({ ...type, activation: 'first', autoDays: 2 }, today);
  expect(status(state, '2026-02-02')).toBe('issued');
  expect(status(state, '2026-02-03')).toBe('active');
  expect(materialize(state, '2026-05-01')).toMatchObject({ activatedOn: '2026-02-03', expiresOn: '2026-02-12' });
  expect(status(state, '2026-02-13')).toBe('expired');
  fails(() => apply(state, use, '2026-02-13'), 409);
  expect(apply(state, { kind: 'activate' }, today).activatedOn).toBe(today);
});

test('раздельный баланс поддерживает сочетание конечных и безлимитных услуг', () => {
  const issued = issue({ ...type, mode: 'split' }, today);
  const state = apply(issued, { ...use, quantity: 3 }, today);
  expect(state.remaining).toEqual({ 1: 0, 2: null });
  fails(() => apply(state, use, today), 409);
  expect(status(apply(state, { ...use, serviceId: 2 }, today), today)).toBe('active');
  fails(() => apply(state, { kind: 'adjust', serviceId: 2, quantity: 1 }, today), 409);
  fails(() => apply(state, { kind: 'adjust', quantity: 1 }, today), 400);
  const reduced = apply(issued, { kind: 'adjust', quantity: -2, serviceId: 1 }, today);
  expect(reduced.remaining).toEqual({ 1: 1, 2: null });
});

test('досрочная и автоматическая разморозки точно расходуют общий лимит', () => {
  const state = issue(type, today);
  const frozen = apply(state, { kind: 'freeze' }, '2026-02-08');
  expect(status(frozen, '2026-02-11')).toBe('frozen');
  fails(() => apply(frozen, use, '2026-02-09'), 409);
  const thawed = apply(frozen, { kind: 'unfreeze' }, '2026-02-10');
  expect(thawed).toMatchObject({ expiresOn: '2026-02-12', freezeUsed: 2, frozenOn: null });
  fails(() => apply(thawed, { kind: 'freeze', days: 3 }, '2026-02-11'), 409);
  const again = apply(thawed, { kind: 'freeze' }, '2026-02-12');
  const final = materialize(again, '2026-02-14');
  expect(final).toMatchObject({ freezeUsed: 4, frozenOn: null, expiresOn: '2026-02-14' });
  expect(materialize(again, '2026-05-01')).toEqual(final);
  expect(status(final, '2026-02-14')).toBe('active');
  expect(status(final, '2026-02-15')).toBe('expired');
  fails(() => apply(final, { kind: 'freeze' }, '2026-02-14'), 409);
});

test('выбранный короткий срок заморозки завершается до исчерпания лимита', () => {
  const frozen = apply(issue(type, today), { kind: 'freeze', days: 2 }, today);
  const next = materialize(frozen, '2026-02-03');
  expect(next).toMatchObject({ frozenOn: null, freezeUsed: 2, expiresOn: '2026-02-12' });
  expect(next).not.toHaveProperty('frozenUntil');
});

test('отмена окончательна, продление отсчитывается от прежней даты окончания', () => {
  const expired = issue(type, today);
  const extended = apply(expired, { kind: 'extend', days: 2 }, '2026-02-11');
  expect(extended.expiresOn).toBe('2026-02-12');
  const cancelled = apply(extended, { kind: 'cancel' }, '2026-02-11');
  expect(status(cancelled, '2026-02-16')).toBe('cancelled');
  fails(() => apply(cancelled, use, '2026-02-11'), 409);
});

test('у импортированной категории один счётчик на все входящие услуги', () => {
  const pooled = services.map(s=>({...s,limit:2,poolId:'category:12'}));
  const initial = issue({...type,mode:'split',services:pooled},today);
  const once = apply(initial,use,today);
  expect(once.remaining).toEqual({'category:12':1});
  const spent = apply(once,{...use,serviceId:2},today);
  expect(status(spent,today)).toBe('exhausted');
  fails(()=>apply(spent,use,today),409);
  expect(apply(spent,{kind:'adjust',serviceId:2,quantity:1},today).remaining).toEqual({'category:12':1});
  fails(()=>normalizeType({...type,mode:'split',services:[pooled[0],{...pooled[1],limit:3}]}),400);
});
