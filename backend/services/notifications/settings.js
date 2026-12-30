'use strict';
// Настройки модуля уведомлений по салону (notification_settings). Строки нет →
// дефолты (режим off). Кэш 30 с: читается на каждом вебхуке и каждом входящем.
const { db } = require('../../db');
const { CASCADE_CHANNELS } = require('./cascade');
const { normalizePhoneKey } = require('../agent-gate');

// Заморожено ГЛУБОКО: Object.freeze неглубокий, и незамороженный массив default_channels отдавался бы всем
// салонам одной ссылкой — push/sort/reverse у одного вызывающего портил бы дефолт остальным.
const DEFAULTS = Object.freeze({
  mode: 'off',
  event_source: 'yclients',
  source_version: 1,
  default_channels: Object.freeze(['tdlib', 'whatsapp', 'max']),
  prefer_last_channel: true,
  quiet_from: '21:00',
  quiet_to: '09:00',
  confirm_reply_text: '✅ Ваша запись подтверждена.\nБудем ждать вас!',
  rating_high_text: 'Спасибо за отличную оценку нашей работы! 🙏🏻',
  rating_mid_text: 'Спасибо за оценку! Подскажите, пожалуйста, что нам стоит улучшить? Мы обязательно учтём.',
  rating_low_text: 'Благодарим Вас за оценку.\nНе могли бы Вы рассказать, что именно Вас не устроило? Мы постараемся принять меры и, по возможности, исправить данную ситуацию.',
  rating_escalate_low: true,
  // Пилотные номера: в режиме shadow письма и перехват ответов работают ТОЛЬКО для них, остальные
  // пациенты остаются в журнале тени. ЗАЧЕМ: дев получает реальные вебхуки клиники, и «проверить
  // доставку на себе» иначе означало бы live для всех; на проде — пилот на сотрудниках перед переключением.
  // В off и live список не действует: off ничего не шлёт никому, live шлёт всем.
  pilot_phones: Object.freeze([]),
});
// Кап списка: это пилот на единицах номеров, а не второй белый список клиентов.
const MAX_PILOT_PHONES = 50;
const MODES = ['off', 'shadow', 'live'];
const EVENT_SOURCES = Object.freeze(['yclients', 'loyalpro']);
const TTL_MS = 30 * 1000;
const cache = new Map();

/**
 * Дефолты + строка салона. У каждого салона СВОЯ замороженная копия порядка каскада: ни ссылка на
 * DEFAULTS, ни массив из строки БД наружу не уходят. Битое значение (не массив) → дефолтный порядок.
 */
function build(salonId, row) {
  const merged = { ...DEFAULTS, ...(row || {}), salon_id: salonId };
  merged.default_channels = Object.freeze([...(Array.isArray(merged.default_channels) ? merged.default_channels : DEFAULTS.default_channels)]);
  // Битое значение в БД (не массив) → пустой список: воркер не должен падать на сверке номера.
  merged.pilot_phones = Object.freeze(normalizePilotPhones(merged.pilot_phones));
  return Object.freeze(merged);
}

/** Список → канонические 7XXXXXXXXXX без дублей и мусора; не-массив → []. */
function normalizePilotPhones(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const key = normalizePhoneKey(raw == null ? '' : String(raw));
    if (/^7\d{10}$/.test(key) && !out.includes(key)) out.push(key);
    if (out.length >= MAX_PILOT_PHONES) break;
  }
  return out;
}

/** Номер в пилотном списке салона? Сверка по каноническому ключу (8→7, только цифры); нет cfg/списка → false. */
function isPilotPhone(cfg, phone) {
  const list = cfg && Array.isArray(cfg.pilot_phones) ? cfg.pilot_phones : null;
  if (!list || !list.length) return false;
  const key = normalizePhoneKey(phone == null ? '' : String(phone));
  return !!key && list.some((p) => normalizePhoneKey(String(p)) === key);
}

async function getSettings(salonId, { fresh = false } = {}) {
  const hit = cache.get(salonId);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const row = await db.oneOrNone('SELECT * FROM notification_settings WHERE salon_id = $1', [salonId]);
  const value = build(salonId, row);
  cache.set(salonId, { at: Date.now(), value });
  return value;
}

function hm(v) {
  if (v == null || v === '') return null;
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(String(v))) { const e = new Error('bad time'); e.code = 'BAD_TIME'; throw e; }
  return String(v);
}

/** Ошибка валидации с кодом: route отдаёт по коду 400 (как BAD_TIME у тихих часов). */
function invalid(code, message) { const e = new Error(message); e.code = code; return e; }

async function updateSettings(salonId, patch) {
  const p = patch || {};
  // Чужой режим и не-массив в каскаде раньше молча игнорировались: админ получал 200 при несохранённом
  // переключателе отправки живым клиентам. «Не передано» (undefined) по-прежнему оставляет прежнее значение;
  // мусорные ЭЛЕМЕНТЫ массива каскада отфильтровываются ниже и ошибкой не считаются.
  if (p.mode !== undefined && !MODES.includes(p.mode)) throw invalid('BAD_MODE', 'bad mode');
  if (p.default_channels !== undefined && !Array.isArray(p.default_channels)) throw invalid('BAD_CHANNELS', 'bad channels');
  if (p.pilot_phones !== undefined && !Array.isArray(p.pilot_phones)) throw invalid('BAD_PILOT_PHONES', 'bad pilot phones');
  if ('event_source' in Object(p) || 'source_version' in Object(p)) throw invalid('SOURCE_SWITCH_REQUIRED', 'source switch required');
  const cur = await getSettings(salonId, { fresh: true });
  const next = {
    mode: MODES.includes(p.mode) ? p.mode : cur.mode,
    // Порядок каскада: только мессенджеры шлюза, без дублей. Пустой список законен
    // (воркер тогда не шлёт и пишет причину), но не через «не передано».
    default_channels: Array.isArray(p.default_channels)
      ? [...new Set(p.default_channels.map(String))].filter((c) => CASCADE_CHANNELS.includes(c))
      : cur.default_channels,
    prefer_last_channel: typeof p.prefer_last_channel === 'boolean' ? p.prefer_last_channel : cur.prefer_last_channel,
    quiet_from: 'quiet_from' in p ? hm(p.quiet_from) : cur.quiet_from,
    quiet_to: 'quiet_to' in p ? hm(p.quiet_to) : cur.quiet_to,
    confirm_reply_text: typeof p.confirm_reply_text === 'string' ? p.confirm_reply_text.slice(0, 2000) : cur.confirm_reply_text,
    rating_high_text: typeof p.rating_high_text === 'string' ? p.rating_high_text.slice(0, 2000) : cur.rating_high_text,
    rating_mid_text: typeof p.rating_mid_text === 'string' ? p.rating_mid_text.slice(0, 2000) : cur.rating_mid_text,
    rating_low_text: typeof p.rating_low_text === 'string' ? p.rating_low_text.slice(0, 2000) : cur.rating_low_text,
    rating_escalate_low: typeof p.rating_escalate_low === 'boolean' ? p.rating_escalate_low : cur.rating_escalate_low,
    // Пустой массив — осознанная очистка; «не передано» — прежний список.
    pilot_phones: Array.isArray(p.pilot_phones) ? normalizePilotPhones(p.pilot_phones) : [...cur.pilot_phones],
  };
  const changesMode = cur.mode !== next.mode;
  const sql = `INSERT INTO notification_settings (salon_id, mode, default_channels, quiet_from, quiet_to,
        confirm_reply_text, rating_high_text, rating_mid_text, rating_low_text, rating_escalate_low, prefer_last_channel, pilot_phones, updated_at)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,NOW())
     ON CONFLICT (salon_id) DO UPDATE SET mode=CASE WHEN $13 THEN EXCLUDED.mode ELSE notification_settings.mode END,
        default_channels=EXCLUDED.default_channels,
        prefer_last_channel=EXCLUDED.prefer_last_channel,
        quiet_from=EXCLUDED.quiet_from, quiet_to=EXCLUDED.quiet_to, confirm_reply_text=EXCLUDED.confirm_reply_text,
        rating_high_text=EXCLUDED.rating_high_text, rating_mid_text=EXCLUDED.rating_mid_text,
        rating_low_text=EXCLUDED.rating_low_text, rating_escalate_low=EXCLUDED.rating_escalate_low,
        pilot_phones=EXCLUDED.pilot_phones, updated_at=NOW()`;
  const params = [salonId, next.mode, JSON.stringify(next.default_channels), next.quiet_from, next.quiet_to,
     next.confirm_reply_text, next.rating_high_text, next.rating_mid_text, next.rating_low_text, next.rating_escalate_low,
     next.prefer_last_channel, JSON.stringify(next.pilot_phones), changesMode];
  if (changesMode) {
    await require('./source-switch').changeMode(salonId, cur.mode, next.mode, (query) => query(sql, params));
  } else {
    await db.query(sql, params);
  }
  cache.delete(salonId);
  return getSettings(salonId, { fresh: true });
}

function invalidate(salonId) {
  if (salonId === undefined) cache.clear();
  else cache.delete(salonId);
}
module.exports = { getSettings, updateSettings, invalidate, isPilotPhone, DEFAULTS, MODES, EVENT_SOURCES, MAX_PILOT_PHONES };
