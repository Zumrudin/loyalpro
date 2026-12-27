'use strict';

const DAY_MS = 86400000;
const durationLimits = { day: 999, week: 99, month: 99, year: 9 };

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function conflict(message) {
  throw Object.assign(new Error(message), { status: 409 });
}

function integer(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(label);
  return value;
}

function title(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 255) {
    invalid('Укажите название длиной до 255 символов');
  }
  return value.trim();
}

function visits(value) {
  return value === null ? null : integer(value, 'Некорректное количество посещений');
}

function normalizeType(input) {
  if (!input || !['shared', 'split'].includes(input.mode)) invalid('Выберите вид баланса');
  const name = title(input.title);
  if (!Number.isFinite(input.price) || input.price < 0 ||
      !Number.isSafeInteger(Math.round(input.price * 100)) || Number(input.price.toFixed(2)) !== input.price) {
    invalid('Некорректная стоимость');
  }
  if (typeof input.unit !== 'string' || !Object.hasOwn(durationLimits, input.unit)) invalid('Некорректная единица срока');
  const duration = input.duration === null ? null :
    integer(input.duration, 'Некорректный срок действия', 1, durationLimits[input.unit]);
  if (!['sale', 'first'].includes(input.activation)) invalid('Выберите способ активации');
  const autoDays = input.autoDays == null ? null : integer(input.autoDays, 'Некорректный срок автоактивации', 1, 999);
  if (autoDays !== null && input.activation !== 'first') invalid('Автоактивация доступна при первом посещении');
  if (!Array.isArray(input.services) || !input.services.length) invalid('Выберите услуги');
  const ids = new Set(), pools = new Map();
  const services = input.services.map(service => {
    const id = integer(service?.id, 'Некорректная услуга');
    if (ids.has(id)) invalid('Услуга указана дважды');
    ids.add(id);
    const result = { id, title: title(service.title), limit: input.mode === 'split' ? visits(service.limit) : null };
    // Imported category links represent one balance even when several services match.
    if (service.poolId != null) {
      const pool = service.poolId;
      if (input.mode !== 'split' || typeof pool !== 'string' || !/^category:[1-9]\d{0,18}$/.test(pool) ||
          (pools.has(pool) && pools.get(pool) !== result.limit)) invalid('Некорректный баланс категории');
      pools.set(pool, result.limit);
      result.poolId = pool;
    }
    return result;
  });
  const limit = input.mode === 'shared' ? visits(input.limit) : null;
  const unlimited = input.mode === 'shared' ? limit === null : services.some(service => service.limit === null);
  if (duration === null && unlimited) invalid('Для безлимитных посещений нужен срок действия');
  return {
    title: name, groupId: input.groupId == null ? null : integer(input.groupId, 'Некорректная группа'),
    price: input.price, mode: input.mode, limit, services, duration, unit: input.unit,
    activation: input.activation, autoDays, freezeDays: integer(input.freezeDays ?? 0, 'Некорректный срок заморозки', 0, 999)
  };
}

// A Moscow calendar date is supplied by the caller. UTC arithmetic here keeps it a date-only value.
function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid('Некорректная дата');
  const date = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) invalid('Некорректная дата');
  return date;
}

function addDays(start, days) {
  const date = calendarDate(start);
  date.setUTCDate(date.getUTCDate() + days);
  if (!Number.isFinite(+date) || date.getUTCFullYear() > 9999) invalid('Срок выходит за диапазон дат');
  return date.toISOString().slice(0, 10);
}

function expiry(start, type) {
  if (type.duration === null) return null;
  const date = calendarDate(start);
  if (type.unit === 'month' || type.unit === 'year') {
    // Overflow is intentional: 1 month starting 31 January lasts all 31 days.
    date.setUTCMonth(date.getUTCMonth() + type.duration * (type.unit === 'year' ? 12 : 1));
  } else {
    date.setUTCDate(date.getUTCDate() + type.duration * (type.unit === 'week' ? 7 : 1));
  }
  date.setUTCDate(date.getUTCDate() - 1);
  if (date.getUTCFullYear() > 9999) invalid('Срок выходит за диапазон дат');
  return date.toISOString().slice(0, 10);
}

function activated(state, on) {
  return { ...state, activatedOn: on, expiresOn: expiry(on, state.type) };
}

function issue(input, today) {
  const type = normalizeType(input);
  calendarDate(today);
  const remaining = type.mode === 'shared' ? { shared: type.limit } :
    Object.fromEntries(type.services.map(service => [service.poolId ?? service.id, service.limit]));
  const state = { type, issuedOn: today, activatedOn: null, expiresOn: null, remaining,
    frozenOn: null, freezeUsed: 0, cancelled: false };
  return type.activation === 'sale' ? activated(state, today) : state;
}

function thaw(state, on) {
  const days = (+calendarDate(on) - +calendarDate(state.frozenOn)) / DAY_MS;
  const { frozenUntil, ...next } = state;
  return { ...next, frozenOn: null, freezeUsed: state.freezeUsed + days,
    expiresOn: state.expiresOn && addDays(state.expiresOn, days) };
}

function materialize(state, today) {
  calendarDate(today);
  if (today < state.issuedOn || (state.activatedOn && today < state.activatedOn) ||
      (state.frozenOn && today < state.frozenOn)) invalid('Дата предшествует операции');
  if (state.cancelled) return state;
  if (!state.activatedOn && state.type.autoDays !== null) {
    const on = addDays(state.issuedOn, state.type.autoDays);
    if (today >= on) return activated(state, on);
  }
  if (state.frozenOn) {
    const until = state.frozenUntil || addDays(state.frozenOn, state.type.freezeDays - state.freezeUsed);
    if (today >= until) return thaw(state, until);
  }
  return state;
}

function currentStatus(state, today) {
  if (state.cancelled) return 'cancelled';
  if (state.frozenOn) return 'frozen';
  if (state.expiresOn && today > state.expiresOn) return 'expired';
  if (Object.values(state.remaining).every(value => value === 0)) return 'exhausted';
  return state.activatedOn ? 'active' : 'issued';
}

function status(state, today) {
  return currentStatus(materialize(state, today), today);
}

function changeVisits(state, action, today, current) {
  const use = action.kind === 'use';
  if (use && !['active', 'issued'].includes(current)) conflict('Списание недоступно в текущем статусе');
  const shared = state.type.mode === 'shared';
  if (use || !shared || action.serviceId != null) {
    integer(action.serviceId, 'Выберите услугу');
    if (!state.type.services.some(service => service.id === action.serviceId)) invalid('Услуга не входит в абонемент');
  }
  const key = shared ? 'shared' : (state.type.services.find(s => s.id === action.serviceId).poolId ?? action.serviceId);
  const quantity = integer(action.quantity === undefined && use ? 1 : action.quantity,
    'Некорректное количество посещений', use ? 1 : Number.MIN_SAFE_INTEGER);
  if (quantity === 0) invalid('Укажите ненулевую корректировку');
  let value = state.remaining[key];
  if (value === null) {
    if (!use) conflict('Безлимитный баланс нельзя скорректировать');
  } else {
    value += use ? -quantity : quantity;
    if (value < 0) conflict('Недостаточно посещений');
    if (!Number.isSafeInteger(value)) invalid('Некорректный остаток посещений');
  }
  const next = use && !state.activatedOn ? activated(state, today) : state;
  return { ...next, remaining: { ...state.remaining, [key]: value } };
}

function apply(previous, action, today) {
  const state = materialize(previous, today);
  const current = currentStatus(state, today);
  if (state.cancelled) conflict('Абонемент отменён');
  switch (action?.kind) {
    case 'use':
    case 'adjust':
      return changeVisits(state, action, today, current);
    case 'activate':
      if (current !== 'issued') conflict('Абонемент нельзя активировать');
      return activated(state, today);
    case 'extend':
      if (!state.expiresOn) conflict('У абонемента нет даты окончания');
      return { ...state, expiresOn: addDays(state.expiresOn, integer(action.days, 'Укажите дни продления')) };
    case 'freeze': {
      const available = state.type.freezeDays - state.freezeUsed;
      if (current !== 'active' || available <= 0) conflict('Заморозка недоступна');
      const days = action.days === undefined ? available : integer(action.days, 'Укажите дни заморозки');
      if (days > available) conflict('Превышен остаток дней заморозки');
      const next = { ...state, frozenOn: today };
      if (days < available) next.frozenUntil = addDays(today, days);
      return next;
    }
    case 'unfreeze':
      if (current !== 'frozen') conflict('Абонемент не заморожен');
      return thaw(state, today);
    case 'cancel':
      return { ...(state.frozenOn ? thaw(state, today) : state), cancelled: true };
    default:
      invalid('Неизвестная операция');
  }
}

module.exports = { normalizeType, issue, status, materialize, apply };
