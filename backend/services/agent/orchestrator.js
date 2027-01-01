'use strict';

const providers = require('./providers');
const registryDefault = require('./tools');
const historyDefault = require('./history');
const stateDefault = require('./dialog-state');
const identityDefault = require('./identity');
const config = require('../../config');
const catalogBlockDefault = require('./catalog-block');
const seqOffers = require('./sequential-offers');
const additionalProposals = require('./additional-proposals');
const chainConfirmation = require('./chain-confirmation');
const bookingWriteGuard = require('./booking-write-guard');
const replyGuard = require('./reply-guard');
const greeting = require('./greeting');
const addressGuard = require('./address-guard');
const closing = require('./closing');
const titleDedup = require('./title-dedup');
const phoneRequest = require('./phone-request');
const visitRating = require('./visit-rating');
const promoInterest = require('./promo-interest');
const { serviceAnswerContext } = require('./service-comparison');
const consultativeFacts = require('./consultative-facts');
const consultativeDialog = require('./consultative-dialog');
const { consultativeKbAnswer } = require('./consultative-kb');
const serviceFactMod = require('./service-fact');
const medicalKbMod = require('./medical-kb');
const priceFollowthrough = require('./price-followthrough');
const bookingInterest = require('./booking-interest');
const adminHours = require('./admin-hours');
const toolEventsDefault = require('./tool-events');
const toolMemoryDefault = require('./tool-memory');
const recentWrite = require('./recent-write');
const listBookingsDefault = require('./tools/list-client-bookings');
const ragDefault = require('../agent-rag');
const bookingsBlock = require('./bookings-block');
const priceListDefault = require('./price-list-data');
const priceList = require('./price-list');
const { buildSystemPrompt, FACTUAL_SECTION_MARKER } = require('./system-prompt');
const { buildSystemPromptV2 } = require('./system-prompt-v2');
const incomingContent = require('./incoming-content');
const slotEvidenceMod = require('./slot-evidence');
const offerAttribution = require('./offer-attribution');
const rescheduleTool = require('./tools/reschedule-booking');
const schedulePreflight = require('./staff-schedule-preflight');
const { sanitizeLine } = require('./sanitize');
const { stripAllStamps, stripStamp } = require('./transcript-time');
const { createLogger } = require('../../logger');
const logger = createLogger('AgentOrchestrator');

// Защитный лимит tool-use итераций на один ход. Не жадничать: Gemini Flash Lite
// отдаёт tool_calls с ПУСТЫМ content, поэтому упёршийся в лимит ход не оставляет
// ни единой реплики. Мультизапрос («мне пилинг, а дочке фототерапия») легко берёт
// 7–8 вызовов: list_services → list_staff → dates → slots × N.
// В режиме AGENT_CATALOG_IN_PROMPT каталог уже в промпте — типовой ход короче на 1-2 итерации.
const MAX_ITERS = 12;
const MAX_REGEN = 2;   // сколько раз перегенерировать при новом входящем во время прогона
// Сколько итераций подряд, состоящих ТОЛЬКО из повторных вызовов (кэш хода,
// хендлер не исполнялся), терпим до обрыва tool-цикла. 2, а не 1: одна такая
// итерация — обычная оплошность модели, которую REPEAT_CALL_HINT штатно чинит;
// две подряд означают залипание, и каждая следующая — оплаченный проход по
// ~39k-промпту без единого нового факта (инцидент 2026-09-07).
const MAX_IDLE_ITERS = 2;
// Потолок корректирующих довызовов reply-guard на один ход (см. цикл линта).
const MAX_REPLY_CORRECTIONS = 2;

// Пишущие инструменты: их результат нельзя «выбросить» перегенерацией.
const SIDE_EFFECT_TOOLS = new Set([
  'create_booking', 'book_chain', 'cancel_booking', 'reschedule_booking', 'modify_booking_services',
  'escalate_to_operator',
]);

// Инструменты, меняющие запись в YClients. Успешный вызов одного из них —
// единственное, что даёт право отрапортовать «перенесла / отменила / записала».
const WRITE_TOOLS = new Set(['create_booking', 'cancel_booking', 'reschedule_booking', 'modify_booking_services']);

// Инструменты чтения свободного времени. Их вызов ПОСЛЕ провала create_booking —
// сигнал добросовестной переигровки (модель перепроверяет слоты, а не заканчивает
// ход отпиской «секундочку»). Отличает восстановимый провод от зависания.
const SLOT_READ_TOOLS = new Set([
  'get_available_slots', 'get_available_dates', 'get_sequential_slots', 'get_parallel_slots',
]);

// Дедуп повторных вызовов в пределах хода (инцидент 2026-08-10, диалог
// 79166524647, turn 5ef41c78: 15 вызовов get_available_slots за ход, из них
// 9 — с байт-в-байт одинаковым input, ход сгорел в MAX_ITERS и ушёл в эскалацию).
// Промпт-правило «НИКОГДА не вызывай инструмент повторно с теми же аргументами»
// модель игнорирует — отвечаем детерминированно: повтор получает кэш ЭТОГО хода
// с подсказкой, без исполнения хендлера (лишний поход в YClients) и без записи
// в журнал tool-событий (память и выжимка не задваиваются; сам повтор виден в
// логе). Дедупу подлежат ТОЛЬКО читающие инструменты: у SIDE_EFFECT_TOOLS повтор
// обязан дойти до хендлера и его собственной идемпотентности. Ошибочный
// результат не кэшируется — честный ретрай после сбоя сети остаётся возможным.
const REPEAT_CALL_HINT = 'Ты уже вызывала этот инструмент с точно теми же аргументами в этом же ходе — выше его прежний результат, повторный вызов ничего не изменит. Не вызывай его снова: ответь пациенту по уже полученным данным (или измени аргументы, если нужно другое).';
function repeatCallKey(name, input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const sorted = {};
  for (const k of Object.keys(src).sort()) sorted[k] = src[k];
  return `${name}:${JSON.stringify(sorted)}`;
}

// Плотная запись (§8 docs/superpowers/specs/2026-08-06-agent-slot-density-design.md):
// offer_slots появляется в результате get_available_slots в ТРЁХ местах —
// на верхнем уровне, и внутри каждого элемента staff_options[]/alternative_staff[]
// (мультимастерные ветки, у каждого мастера своя плотность). Собираем времена
// ИМЕННО из offer_slots (не из slots рядом) через общий extractTimes — свой
// парсер времени не пишем, только обход вложенности результата.
function collectOfferSlotTimes(result, out) {
  if (!result || typeof result !== 'object') return;
  if (Array.isArray(result.offer_slots)) {
    for (const t of replyGuard.extractTimes(JSON.stringify(result.offer_slots))) out.add(t);
  }
  for (const key of ['staff_options', 'alternative_staff']) {
    if (Array.isArray(result[key])) {
      for (const item of result[key]) collectOfferSlotTimes(item, out);
    }
  }
}

// Кто из мастеров в этой выдаче остался БЕЗ свободных окон, а у кого они есть.
// Нужно reply-guard'у (checkStaffAttribution): инцидент 2026-08-10 — у мастера
// в отпуске окон не было ни одного, окна лежали рядом у ДРУГОГО специалиста, и
// модель назвала их временем первого. Имена берём из тех же трёх мест, где
// живут слоты: верхний уровень (staff_name кладёт сам инструмент) и элементы
// staff_options[]/alternative_staff[].
function collectStaffAvailability(result, empty, available) {
  if (!result || typeof result !== 'object') return;
  const add = (name, slots) => {
    if (!name) return;
    (Array.isArray(slots) && slots.length ? available : empty).add(name);
  };
  add(result.staff_name, result.slots);
  for (const key of ['staff_options', 'alternative_staff']) {
    if (Array.isArray(result[key])) {
      for (const item of result[key]) add(item && item.name, item && item.slots);
    }
  }
  // Стыковка (get_sequential_slots): у мастера каждого варианта со стартами окна
  // ЕСТЬ (пусть на другой дате — «нашлись хоть где-то за ход»). Без этого
  // staff_name из preferred_staff_not_working (выходной на ЗАПРОШЕННУЮ дату)
  // делал бы мастера «пустым», и честное «в среду к ней 13:30» гасилось бы как
  // чужое время (живой прогон 2026-09-19, второй запуск).
  if (Array.isArray(result.variants)) {
    for (const v of result.variants) {
      const starts = v && v.starts;
      for (const m of (Array.isArray(v && v.staff) ? v.staff : [])) add(m && m.name, starts);
    }
  }
}

// Инструкция корректирующего довызова по жёстким нарушениям reply-guard. Текст
// РАЗНЫЙ по виду нарушения, и это не косметика: до 10.08.2026 жёсткими были
// только утечки внутренней кухни, и единственная формулировка говорила про
// «внутренние термины или идентификаторы». На выдуманном времени она
// бессмысленна — модель не поймёт, что именно переписывать, и вернёт тот же
// текст. Нарушившее время в инструкции НАЗЫВАЕТСЯ (в отличие от
// FALSE_CLAIM_CORRECTION, где называть время запрещено): здесь это не подсказка
// «что предложить», а адрес того, что надо УБРАТЬ, и оно и так уже стоит в
// собственной реплике модели строчкой выше.
function buildHardFixPrompt(hard) {
  const val = (type) => hard.filter(v => v.type === type).map(v => v.value);
  const parts = [];
  const leaks = val('taboo_word').concat(val('id_leak'));
  if (leaks.length) {
    parts.push(`содержит внутренние термины или идентификаторы: ${leaks.join(', ')} — ` +
      'перепиши тем же смыслом, но без этих слов и чисел');
  }
  const alien = val('alien_time_attribution');
  if (alien.length) {
    parts.push(`называет свободное время как время мастера ${alien.join(', ')}, ` +
      'у которого по выдаче инструментов в этот день нет НИ ОДНОГО свободного окна. ' +
      'Время, найденное у другого специалиста, приписывать ему нельзя: либо честно скажи, ' +
      'что у него приёма нет, и назови ИМЯ того, у кого окна действительно есть, ' +
      'либо не называй времени вовсе');
  }
  const unknown = val('unknown_time');
  if (unknown.length) {
    parts.push(`называет время, которого нет ни в одной выдаче инструментов этого хода: ` +
      `${unknown.join(', ')} — этого времени у нас не подтверждено. Убери его: предложи только то, ` +
      'что реально вернули инструменты, либо запроси слоты заново');
  }
  const notWorking = val('staff_not_working_claim');
  if (notWorking.length) {
    parts.push(`говорит, что ${notWorking.join(', ')} занята или всё расписано, но свежий график подтвердил: специалист в этот день НЕ РАБОТАЕТ. Не называй это занятостью`);
  }
  const unverified = val('unverified_offer');
  if (unverified.length) {
    parts.push(`предлагает пациенту как свободное время ${unverified.join(', ')}, которое в этом ходе НИЧЕМ не подтверждено — инструмент проверки слотов не вызывался (или вернул другое). ` +
      'Убери это время. Если для ответа нужно предложить слот — сначала запроси реальную сетку через инструмент; в ЭТОМ ответе называть неподтверждённое время нельзя');
  }
  const offerDate = val('unverified_offer_date');
  if (offerDate.length) {
    parts.push(`называет время, которого на ЭТУ дату у ЭТОГО мастера в выдаче инструментов НЕТ: ${offerDate.join(' | ')}. ` +
      'Замени его на время из перечисленной рядом реальной выдачи этой даты и этого мастера и не приписывай мастеру время другой даты или другого специалиста. ' +
      'Если у запрошенного мастера пусто, но есть alternative_staff с окнами, предложи имя альтернативного специалиста и его реальное время в том же сообщении, ' +
      'если пациент не настаивает только на своём мастере; если альтернатив нет — предложи другой день');
  }
  const falseBusy = val('false_unavailability');
  if (falseBusy.length) {
    parts.push(`говорит, что время ${falseBusy.join(', ')} занято или недоступно, но инструмент проверки слотов в ЭТОМ ходе вернул его СВОБОДНЫМ. ` +
      'Не называй его занятым: подтверди пациенту это время и предложи записать (или перенести) именно на него');
  }
  const unbacked = val('unbacked_unavailability');
  if (unbacked.length) {
    parts.push(`утверждает, что время занято / расписано / окошек нет («${unbacked.join('»; «')}»), но НИ ОДИН инструмент ` +
      'проверки расписания в этом ходе не вызывался — это выдумка. Убери утверждение о занятости целиком: ' +
      'не называй никакое время занятым или свободным и задай только вопрос о параметрах, которых ещё нет в последних репликах. ' +
      'Уже названные дату, половину дня, услугу и мастера не переспрашивай');
  }
  const rejected = val('rejected_repeat');
  if (rejected.length) {
    parts.push(`снова предлагает время ${rejected.join(', ')}, от которого пациент только что отказался, ` +
      'ничего не перепроверив. Убери эти времена: предложи посмотреть другой день или другого специалиста либо задай ' +
      'только вопрос о ещё не названных пожеланиях — известные дату и половину дня не переспрашивай, новое время в ЭТОМ ответе не называй');
  }
  const redundant = val('redundant_procedure_question');
  if (redundant.length) {
    parts.push('переспрашивает у пациента, на какую процедуру его записать, хотя у него РОВНО ОДНА ' +
      `активная запись и он сам попросил её перенести: «${redundant[0]}». Услуга, мастер и запись уже ` +
      'известны — процедуру не спрашивай. Продолжи со следующего шага переноса: если пациент уже назвал ' +
      'дату — предложи 1–2 времени по мастеру и услуге именно этой записи; если дату ещё не назвал — спроси ' +
      'только дату переноса');
  }
  if (val('fabricated_unavailability_reason').length) {
    parts.push('придумывает причину, почему время недоступно (например, что его заняли прямо во время вашего разговора) — системе эта причина не известна и ничем не подтверждена. ' +
      'Извинись нейтрально, без версий о причине, и предложи другое время');
  }
  return 'СЛУЖЕБНАЯ ПРОВЕРКА (пациент этого не видит): твой последний ответ ' +
    `${parts.join('; а также ')}. В ответе — ТОЛЬКО переписанный текст для пациента.`;
}

// Hint-ответ write-инструмента: предрешённая подсказка модели БЕЗ похода в
// YClients (номер не известен, время не из выдачи, слишком рано, препарат не
// назван, невалидный id). Отказом YClients не является — для writeErrored.
function isWriteHint(res) {
  return !!(res && (res.invalid_args || res.too_soon || res.needs_phone
    || res.generic_service_hint || res.unverified_slot || res.needs_confirmation || res.wrong_service
    || res.short_slot));
}

// Реплика содержит конкретное время (HH:MM / HH.MM) — модель предлагает слот.
// Второй (наряду с перепроверкой слотов) признак переигровки после провала записи:
// «это время заняли, могу 15:00 или 16:00» — против пустого «секундочку».
const REPLY_HAS_TIME = /\b([01]?\d|2[0-3])[:.][0-5]\d\b/;

// Утверждение о ВЫПОЛНЕННОМ действии над записью (не намерение). Пилот
// claude-haiku 2026-07-22: модель написала «Готово, перенесла на 14:00», НЕ
// вызвав reschedule_booking, — клиенту ушла ложь. Ловим завершённые формы;
// инфинитивы намерения («перенести», «отменить») НЕ триггерят.
//
// ДЕЙСТВИЕ, которого снимок записей подтвердить не может: перенос (снимок
// показывает время, но не то, что оно менялось) и правка состава услуг (её в
// блоке нет вовсе). Ложь без успешного write-инструмента — это и есть
// founding-случай guard'а (claude-haiku «перенесла на 14:00»). Единственное
// исключение — свежий успешный write в ЖУРНАЛЕ инструментов (proof.recentWrite,
// см. recent-write.js): инцидент 2026-09-13, rerun после перенесённой в
// предыдущем прогоне записи правдиво повторил «перенесла» и уехал к администратору.
const COMPLETION_CLAIM =
  /(перенесл[аио]|перенёс|перенесен[оа]|запись\s+перенесен|добавил[аи]|добавлен[аоы]|убрал[аи]|убран[аоы])/i;

// СОСТОЯНИЕ записи — двусмысленно по своей природе: это и ложный успех, и
// честный пересказ факта. Разводим по полярности и сверяем со сверенным
// состоянием записей (existsHonest / cancelledHonest ниже).
//  • «вы записаны», «мы записали вас», «запись оформлена/подтверждена» — запись ЕСТЬ;
//  • «отменила», «запись отменена» — записи НЕТ.
// Что изменилось с 26.07 (0fc2296), где «записала вас/отменила» осознанно
// оставили безусловными: тогда единственным источником фактов о записи был
// вызов инструмента, поэтому «не звала инструмент ⇒ выдумала» было верно. С
// 04.08 оркестратор сверяется с CRM САМ каждый ход и кладёт результат в промпт
// блоком «АКТУАЛЬНЫЕ ЗАПИСИ ПАЦИЕНТА» — у модели появился легальный источник
// БЕЗ инструмента, и старая посылка сломалась. Прод 04.08 (79200255591):
// пациент «ту запись уже удалили», Мила честно ответила про отменённую запись —
// guard съел реплику и увёл диалог на администратора.
// Наречие между «вы» и «записаны» перечислено СПИСКОМ, а не «любым словом»:
// шаблон `вы \S+ записаны` поймал бы и «вы НЕ записаны» — правдивый ответ ровно
// в том состоянии (сверка показала пустой список), в котором guard и срабатывает,
// то есть штатная реплика уводила бы диалог на человека. Инцидент 2026-08-06
// (79200255591): «Я вижу, что вы УЖЕ записаны … на 7 августа в 12:00» про
// удалённую запись проходило мимо guard'а и уезжало пациенту.
const BOOKED_STATE_CLAIM = /(вы\s+(?:уже\s+|всё\s+ещё\s+|все\s+ещё\s+|по-прежнему\s+|пока\s+|точно\s+)?записаны|записал[аи]?\s+вас|оформлен[оа]|подтверждена|запись\s+(создан|оформлен|подтвержден))/i;
const CANCELLED_STATE_CLAIM = /(отменил[аи]?|отменен[оа]|запись\s+отменен)/i;

/**
 * Утверждает ли реплика то, чего ход не подтвердил.
 *
 * @param {string} text склеенные реплики хода.
 * @param {{existsHonest: boolean, cancelledHonest: boolean, recentWrite?: string|null}} proof
 *   сверенное состояние записей: подтверждено ли «запись есть» / «записи нет»;
 *   recentWrite — имя успешного write-инструмента из журнала не старше окна
 *   (recent-write.js). Подтверждает ТОЛЬКО согласные с ним виды утверждений:
 *   свежая запись не прикрывает «отменила», свежая отмена — «вы записаны».
 * @returns {'completion'|'booked'|'cancelled'|null} вид утверждения (null — лжи нет).
 *   Вид нужен не только внутри: диспетчер пишет его в лог, иначе разбор упирается
 *   в «неизвестно, что именно модель заявила».
 */
function detectFalseClaim(text, proof = {}) {
  const vouched = recentWrite.vouchesFor(proof.recentWrite);
  if (!vouched.has('completion') && COMPLETION_CLAIM.test(text)) return 'completion';
  if (!proof.existsHonest && !vouched.has('booked') && BOOKED_STATE_CLAIM.test(text)) return 'booked';
  if (!proof.cancelledHonest && !vouched.has('cancelled') && CANCELLED_STATE_CLAIM.test(text)) return 'cancelled';
  return null;
}

// Служебное сообщение корректирующего довызова. Пациент его не видит.
// Формулировка повторяет правило блока «АКТУАЛЬНЫЕ ЗАПИСИ ПАЦИЕНТА»: пропавшая
// запись — ШТАТНАЯ ситуация, надо предложить подобрать время заново.
const FALSE_CLAIM_CORRECTION =
  'СЛУЖЕБНАЯ ПРОВЕРКА (пациент этого не видит): сверка с CRM в начале этого хода ' +
  'показала, что БУДУЩИХ записей у пациента сейчас НЕТ, а твой ответ утверждает ' +
  'обратное — что пациент записан либо что ты перенесла/отменила/изменила запись. ' +
  'Ничего из этого не подтверждено, и инструмент записи в этом ходе не отработал. ' +
  'Перепиши ответ для пациента: не утверждай, что он записан, и не приписывай себе ' +
  'действий с записью. Если запись нужна — спокойно, без версий о причинах, предложи ' +
  'подобрать время заново и спроси, какой день удобен. КОНКРЕТНОЕ ВРЕМЯ В ЭТОМ ОТВЕТЕ ' +
  'НЕ НАЗЫВАЙ: расписание сейчас не проверяется, свободные окошки ты посмотришь ' +
  'следующим сообщением. В ответе — ТОЛЬКО переписанный текст.';

// Дата по Москве для системного промпта «сегодня …». Даём модели ОБЕ формы:
// машинную YYYY-MM-DD (для арифметики относительных дат и сверки с выдачей
// инструментов) и человеческую с днём недели — чтобы модель не путала «завтра»
// с числом (регресс 2026-07-26: 28 июля названо «завтра» при сегодня 26-м).
function todayMoscow() {
  const now = new Date();
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(now);
  const human = new Intl.DateTimeFormat('ru-RU',
    { timeZone: 'Europe/Moscow', weekday: 'long', day: 'numeric', month: 'long' }).format(now);
  return `${iso} (${human})`;
}

// HH:MM по Москве (для промпта — чтобы модель не предлагала прошедшее время).
function nowTimeMoscow() {
  return new Intl.DateTimeFormat('ru-RU',
    { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}

// Дата+время слота по Москве для детерминированного подтверждения: «27 июля в 19:30».
function formatSlotMoscow(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const date = new Intl.DateTimeFormat('ru-RU',
    { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' }).format(d);
  const time = new Intl.DateTimeFormat('ru-RU',
    { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return { date, time };
}

// Компактная сводка результата инструмента для лога вызовов (Task 13 плана:
// «в логах виден вызов book_chain» — раньше логировались только исключения,
// диагностика поведения агента требовала debug-preload). НИКОГДА не полный
// дамп — результаты несут PII (телефон) и большие каталоги; берём только
// дешёвые решающие поля бронирования + обрезанный текст ошибки, режем общей
// длиной на случай, если в error затесалось что-то длинное.
const LOG_FRAGMENT_CAP = 200;
function summarizeToolResult(result) {
  if (!result || typeof result !== 'object') return '';
  const bits = [];
  if ('record_id' in result) bits.push(`record_id=${result.record_id}`);
  if ('created' in result) bits.push(`created=${result.created}`);
  if ('booked_all' in result) bits.push(`booked_all=${result.booked_all}`);
  if ('partial' in result) bits.push(`partial=${result.partial}`);
  if ('failed_at' in result) bits.push(`failed_at=${result.failed_at}`);
  if ('escalated' in result) bits.push(`escalated=${result.escalated}`);
  if (result.error) bits.push(`error=${String(result.error).slice(0, 80)}`);
  return bits.join(' ').slice(0, LOG_FRAGMENT_CAP);
}

// Аргументы вызова для лога. Разбор инцидента 2026-07-31 (предложила 11:30,
// записать не смогла) уперся в то, что логировались только результаты: по
// логам нельзя было сказать, с какой услугой модель спрашивала слоты. Пишем
// компактные скалярные аргументы БЕЗ PII (телефон/имя/комментарий не логируем).
const LOG_PII_ARGS = new Set(['client_phone', 'client_name', 'comment']);
function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  const bits = [];
  for (const [k, v] of Object.entries(input)) {
    if (LOG_PII_ARGS.has(k)) continue;
    if (v === null || v === undefined || typeof v === 'object') continue;
    bits.push(`${k}=${String(v).slice(0, 40)}`);
  }
  return bits.join(',').slice(0, LOG_FRAGMENT_CAP);
}

// Детерминированное подтверждение из данных выполненного пишущего инструмента —
// когда запись УЖЕ сделана, а провайдер упал на подтверждающей фразе (и fallback
// внутри провайдера тоже не выжил). Без LLM: правдиво и не зависит от сбоя. Имена
// мастера/услуги в input только как YClients-id — их не реконструируем; для
// create_booking дата+время достаточны, для прочих write-инструментов — общее «Готово».
function buildWriteConfirmation(lastWrite) {
  const input = (lastWrite && lastWrite.input) || {};
  const who = String(input.client_name || '').trim() || 'Вас';
  if (lastWrite && lastWrite.tool === 'create_booking' && input.datetime) {
    const slot = formatSlotMoscow(input.datetime);
    if (slot) return `Записала ${who} на ${slot.date} в ${slot.time}, будем ждать 🤍`;
  }
  return 'Готово, всё оформила 🤍';
}

// Прогнать один ход диалога. Возвращает { replies, escalated, sideEffect }.
//
// Страховка от неожиданного/забытого выхода: явные флаши внутри остаются
// авторитетными (они ставят delivered=false на выброшенном черновике), а этот —
// идемпотентный добор с консервативным вердиктом для выхода, которого мы не
// предусмотрели. Без него любой throw мимо перечисленных мест терял бы журнал
// хода — ровно в том инциденте, ради форензики которого журнал и заводится.
async function runDialog(salonId, dialogKey, opts = {}) {
  const bag = {};
  try { return await runDialogInner(salonId, dialogKey, opts, bag); }
  finally { if (bag.buf) await bag.buf.flush(null); }
}

async function runDialogInner(salonId, dialogKey, opts = {}, bag = {}) {
  const d = opts.deps || {};
  const provider = d.provider || providers.getProviderForSalon(salonId);
  const history = d.history || historyDefault;
  const state = d.state || stateDefault;
  const identity = d.identity || identityDefault;
  const toolEvents = d.toolEvents || toolEventsDefault;
  const toolMemory = d.toolMemory || toolMemoryDefault;
  const ctx = opts.ctx || {};
  // Одни часы на весь ход: активные варианты стыковки, гейт свежести памяти и
  // toolCtx обязаны видеть одно и то же «сейчас», иначе разъедутся на миллисекунды.
  const nowMs = opts.nowMs || Date.now();

  const dialog = await state.getOrCreate(salonId, dialogKey);
  if (dialog.status === 'escalated') {
    // Диалог уже передан оператору. Бот молчит на все последующие входящие —
    // объявление о переводе было отправлено в ход самой эскалации. Флаг
    // alreadyEscalated отличает это от свежей эскалации, чтобы диспетчер
    // не переотправлял фразу перевода на каждое новое сообщение.
    return { replies: [], escalated: true, alreadyEscalated: true, sideEffect: false };
  }

  // Идентификация по номеру из вебхука (WhatsApp/tdlib присылают телефон). Если
  // канал номер не дал (Telegram Bot/MAX) или БД недоступна — client=null, и агент
  // собирает контакты в диалоге как раньше. Резолвинг не должен ронять ход.
  let client = null;
  if (ctx.phone) {
    try {
      client = await identity.resolveClient(salonId, ctx.phone);
    } catch (e) {
      logger.warn(`dialog ${dialogKey}: не удалось идентифицировать клиента (${e.message}) — работаем без имени`);
      client = null;
    }
  }
  // Два РАЗНЫХ имени, и путать их нельзя:
  //   • clientGivenName — как обращаться в переписке. Только личное имя, без
  //     фамилии и отчества (инцидент 2026-08-04: «Мария Андреевна, …»).
  //   • clientName — ФИО целиком, уходит в карточку записи YClients, где
  //     администратору нужна полная форма.
  const clientName = (client && client.name && String(client.name).trim()) || null;
  const clientGivenName = (client && client.givenName) || null;

  // Каталог услуг в промпте (AGENT_CATALOG_IN_PROMPT). Сбой сборки блока →
  // null → штатный legacy-режим с инструментом list_services (fail-open).
  const cfg = d.config || config;
  let catalogBlock = null;
  if (cfg.AGENT_CATALOG_IN_PROMPT) {
    try {
      catalogBlock = await (d.catalogBlock || catalogBlockDefault).buildSafe(salonId);
    } catch (e) {
      logger.warn(`dialog ${dialogKey}: не собрать каталог для промпта (${e.message}) — legacy-режим`);
      catalogBlock = null;
    }
  }
  const registry = d.registry || (catalogBlock ? registryDefault.catalogMode : registryDefault);

  // Прайс-листы в картинках → кэшируемый префикс промпта + индекс для инструмента.
  // Сбой сборки не имеет права ронять ход: блока нет, ключей у модели нет,
  // send_price_list вернёт ошибку-подсказку (fail-open, как у каталога).
  let priceIndex = null;
  let priceListBlock = null;
  try {
    priceIndex = await (d.priceListData || priceListDefault).loadPriceIndex(salonId);
    priceListBlock = priceList.renderPriceListBlock(priceIndex);
  } catch (e) {
    logger.warn(`dialog ${dialogKey}: не собрать прайс-листы (${e.message}) — промпт без них`);
    priceIndex = null;
    priceListBlock = null;
  }

  // Живые варианты get_sequential_slots этого диалога → в волатильный хвост промпта.
  // Их мог создать только ПРЕДЫДУЩИЙ ход (в текущем результат инструмента модель
  // и так видит), поэтому одного peek перед циклом попыток достаточно. Сбой кэша
  // не имеет права ронять диалог — просто идём без блока (модель перезапросит слоты).
  let activeOffers = [];
  try {
    const live = seqOffers.peek(salonId, dialogKey, { nowMs });
    if (live) {
      activeOffers = seqOffers.renderOffers(live, { nowMs });
      // Часть вариантов не показана (прошедший старт, уже оформлен, потолок
      // строк) — модель по правилу блока просто перезапросит get_sequential_slots.
      const total = Object.keys(live).length;
      if (total > activeOffers.length) {
        logger.info(`dialog ${dialogKey}: активных вариантов ${activeOffers.length} из ${total} (остальные прошли, оформлены или срезаны потолком)`);
      }
    }
  } catch (e) {
    logger.warn(`dialog ${dialogKey}: не прочитать активные варианты стыковки (${e.message}) — промпт без них`);
    activeOffers = [];
  }

  // Память прошлых ходов: выжимка журнала инструментов → волатильный хвост
  // промпта. Сбой чтения/рендера не роняет ход — идём без блока (fail-open,
  // как activeOffers): модель просто переспросит инструментами.
  // AGENT_TOOL_MEMORY=false гасит РОВНО это — показ выжимки модели. Запись
  // журнала ниже по ходу идёт при любом значении флага: аварийное выключение
  // памяти не должно лишать нас форензики инцидента, ради которой журнал и заведён.
  // Из тех же строк — доказательство для анти-ложь-guard'а: свежий успешный
  // write (recent-write.js). Читается ТОЛЬКО вместе с памятью: при
  // AGENT_TOOL_MEMORY=false доказательства нет и guard возвращается к прежнему
  // безусловному недоверию — безопасная сторона (лишний перевод на человека,
  // а не пропущенная ложь).
  let toolMemoryLines = [];
  let journalWrite = null;
  // Те же строки засевают slot-evidence (стартов, показанных ходом раньше):
  // пациент подтверждает время следующим ходом, и write обязан его узнать.
  let journalRows = [];
  if (cfg.AGENT_TOOL_MEMORY) {
    try {
      const rows = await toolEvents.loadRecent(salonId, dialogKey);
      journalRows = Array.isArray(rows) ? rows : [];
      journalWrite = recentWrite.findRecentWrite(rows, { nowMs });
      const rendered = toolMemory.renderMemory(rows, { nowMs });
      toolMemoryLines = rendered.lines;
      if (rendered.dropped > 0) {
        logger.info(`dialog ${dialogKey}: журнал инструментов срезан капом (${rendered.dropped} событий не в промпте)`);
      }
    } catch (e) {
      logger.warn(`dialog ${dialogKey}: не прочитать журнал инструментов (${e.message}) — промпт без памяти`);
      toolMemoryLines = [];
    }
  }

  // Актуальные записи пациента из журнала → самый хвост промпта. Единственный источник,
  // который знает про отмену и удаление: и транскрипт, и журнал инструментов —
  // это ИСТОРИЯ (инцидент 2026-08-04: запись удалили в 23:35, в 23:40 Мила без
  // единого вызова инструмента заявила «вы уже записаны на завтра, 12:00»).
  // null = сверки не было (нет номера, ошибка чтения) → блока нет, как раньше;
  // ПУСТОЙ массив = сверка прошла, записей нет — это утверждение, а не молчание.
  let liveBookings = null;
  let liveBookingRows = null;
  if (ctx.phone) {
    try {
      const res = await (d.listBookings || listBookingsDefault)
        .run(salonId, {}, { clientPhone: ctx.phone, nowMs });
      if (res && Array.isArray(res.bookings) && !res.error) {
        liveBookingRows = res.bookings;
        const rendered = bookingsBlock.renderBookings(res.bookings, { nowMs });
        liveBookings = rendered.lines;
        if (rendered.dropped > 0) {
          logger.info(`dialog ${dialogKey}: записей пациента ${rendered.lines.length} из ${rendered.lines.length + rendered.dropped} (остальные срезаны потолком блока)`);
        }
      }
    } catch (e) {
      logger.warn(`dialog ${dialogKey}: не сверить записи пациента с журналом — промпт без блока записей`);
      liveBookings = null;
    }
  }

  const promptOpts = {
    salonName: opts.salonName,
    workingHours: opts.workingHours,
    today: opts.today || todayMoscow(),
    now: opts.now || nowTimeMoscow(),
    // Вне окна присутствия администратора фраза эскалации не обещает
    // «с минуты на минуту» (аудит 2026-08-01: ночью это ложь).
    adminOffHours: adminHours.isAdminOffHours(opts.now || nowTimeMoscow(), cfg.AGENT_ADMIN_HOURS),
    stopTopics: opts.stopTopics,   // загружает диспетчер (agent_stop_topics)
    // status здесь всегда !== 'escalated' (иначе вышли бы выше). Непустой
    // escalated_reason при статусе 'bot' = диалог вернул боту администратор →
    // просим модель не эскалировать заново на уже разрешённом конфликте.
    resumedFromEscalation: !!dialog.escalated_reason,
    // Идентификация: знаем ли телефон (из канала) и имя (из карточки клиента).
    phoneKnown: !!ctx.phone,
    clientName: clientGivenName,
    // Состоявшиеся визиты пациента (identity.resolveClient): факт «был ли уже в
    // клинике». Инцидент 2026-11-09 (79082417232) — без него оговорка КБ «на
    // первичный визит» модели не к чему применить.
    clientVisits: client ? { count: client.visits, lastVisitAt: client.lastVisitAt } : null,
    catalogBlock,
    priceListBlock,
    activeOffers,
    toolMemory: toolMemoryLines,
    liveBookings,
  };
  // nowMs — чтобы инструменты слотов отрезали уже прошедшее время «сегодня».
  // clientPhone/clientName — детерминированный фолбэк для create_booking основного
  // пациента: модель не переспрашивает уже известный номер, а инструмент подставит его сам.
  const toolCtx = {
    dialogKey,
    requireStructuredAdditional: true,
    clientPhone: ctx.phone,
    clientName,
    nowMs,
    // Канал нужен send_price_list: файлы Chatpush умеет только в whatsapp/tdlib/max.
    channel: ctx.channel || null,
    priceIndex,
  };
  async function handOverJournalRead(evBuffer, watermark, lastWrite) {
    const input = { reason: 'Не удалось прочитать данные локального журнала' };
    const handler = registry.handlers.escalate_to_operator;
    if (!handler) throw new Error('Инструмент передачи диалога недоступен.');
    const result = await handler(salonId, input, toolCtx);
    if (!result?.escalated) throw new Error('Не удалось передать диалог администратору.');
    evBuffer.push('escalate_to_operator', input, result, false);
    await state.setWatermark(salonId, dialogKey, watermark);
    return { replies: lastWrite ? [buildWriteConfirmation(lastWrite)] : [],
      escalated: true, sideEffect: true, writeSucceeded: !!lastWrite, turnId: evBuffer.turnId };
  }

  // Предвызов КБ на короткое «+» (акция): делается ОДИН раз на ход и переживает
  // перегенерации (статья не протухает за секунды прогона). Второй край того же
  // решения: при перегенерации из-за нового входящего серия могла измениться, и
  // isPromoInterest на свежем транскрипте уже false — блок всё равно ОСТАЁТСЯ.
  // Так и задумано: окно перегенерации — секунды, блок аддитивный (лишняя статья
  // в хвосте промпта ответу не мешает), а повторный поход в RAG на каждой
  // перегенерации стоил бы дороже, чем возможная лишняя справка об акции.
  const PROMO_QUERY = { query: 'спецпредложение месяца, акция' };
  let promoKb = null;
  let promoChecked = false;
  let serviceFact = null;      // { title, text } из предвызова КБ (service-fact)
  let serviceFactKb = null;    // сырой ответ КБ — источник адреса для address-guard
  let serviceFactQuery = null; // аргументы предвызова — журнал и кэш повторов
  let serviceFactCheckedQuery = null; // запрос, по которому уже ходили в КБ в этом ходу
  // Сырые ответы КБ предвызовов этого хода по тексту запроса: медицинский
  // предвызов берёт результат справки об услуге, если запрос совпал (второго
  // поиска нет). Переживает перегенерации, как и сами предвызовы.
  const kbPrefetchRaw = new Map();
  // Запросы, по которым предвызов этого хода уже упёрся в таймаут/сбой/
  // degraded. Медицинский предвызов строит ТОТ ЖЕ запрос, что справка («Сколько
  // стоит био при беременности?»), и без этой отметки шёл бы в зависшую КБ
  // второй раз под своим таймаутом — до ~16 с до первого прохода провайдера и
  // два одинаковых поиска в полёте. «Не нашлось» сюда не пишем: это ответ базы,
  // медицинский предвызов по-прежнему ищет сам (заголовки у него свои).
  const kbPrefetchUnanswered = new Set();
  let medicalKb = null;            // { titles, lines, raw } из medical-kb.pickMedicalFragments
  let medicalKbResult = null;      // сырой ответ инструмента — журнал, кэш повторов, address-guard
  let medicalKbQuery = null;       // { query } — аргументы для журнала и кэша
  let medicalCheckedKey;           // kbQuery последнего сообщения, по которому уже решали (undefined — ещё нет)

  for (let attempt = 0; attempt <= MAX_REGEN; attempt++) {
    // leadingClinic — сообщения клиники, срезанные из НАЧАЛА транскрипта
    // (провайдер требует user первым). Инцидент 2026-08-10 (79776646672): так
    // потерялся опрос об оценке визита, и «5» приехала в модель без вопроса.
    const { messages, watermark, session, leadingClinic, conversation } = await history.loadTranscript(
      salonId, dialogKey, { limit: 20, withTime: true, nowMs });
    // Буфер вложений ЭТОЙ попытки. Пересоздаётся на каждой перегенерации:
    // черновик, выброшенный из-за нового входящего, обязан унести фото с собой,
    // иначе пациент получит картинку от ответа, которого он не увидит.
    toolCtx.attachments = [];
    // Старты, реально возвращённые слот-инструментами (инцидент 2026-09-19:
    // reschedule_booking на выдуманное время без единого слот-вызова). На
    // попытку, как attachments; засев из свежего журнала — «показала ходом
    // раньше, пациент подтвердил сейчас». Пополняется после каждого вызова ниже.
    toolCtx.slotEvidence = slotEvidenceMod.createSlotEvidence();
    toolCtx.slotEvidence.seedFromJournal(journalRows, { nowMs });
    if (!messages.length) return { replies: [], escalated: false, sideEffect: false };

    // Круг взаимных благодарностей: пациенту отвечать уже нечего. Проверка стоит
    // ДО провайдера — платный вызов ради «Всегда пожалуйста» не нужен, а модель
    // всё равно не смогла бы промолчать (ход без реплик диспетчер трактует как
    // отказ). Ватермарк двигаем как в штатном ходе, иначе то же сообщение
    // обрабатывалось бы заново на каждом следующем входящем.
    if (cfg.AGENT_CLOSING_SILENCE && closing.shouldStaySilent(messages)) {
      logger.info(`dialog ${dialogKey}: завершающая вежливость — молчим, последнее слово за пациентом`);
      await state.setWatermark(salonId, dialogKey, watermark);
      return { replies: [], escalated: false, sideEffect: false, silent: true };
    }

    // Оценка визита: последний блок — ЧИСТАЯ цифра 2–5, И последнее исходящее
    // клиники — автоуведомление (authored_by='system') С ТЕКСТОМ ОПРОСА. Ход
    // предрешён, LLM не нужен (спека 2026-08-10-agent-prompt-to-code-offload).
    // Правило промпта «ОЦЕНКА ВИЗИТА» остаётся для смешанных ответов, цифры не в
    // ответ на опрос и выключенного флага.
    // Одного автора МАЛО: под 'system' идут ВСЕ автоуведомления YClients («Вы
    // записаны на прием…», «Напоминаем о записи…») и касания «Заботы» — голая «2»
    // после напоминания получила бы «нам очень жаль, что визит вас расстроил».
    // Fail-open во всех сомнительных случаях (сбой БД, нет lastOutgoing в
    // инжекторе, текст не опрос): ветка молчит, ход идёт в LLM как раньше.
    if (cfg.AGENT_VISIT_RATING_REPLY && typeof history.lastOutgoing === 'function') {
      const rating = visitRating.detectRating(messages);
      if (rating != null) {
        let lastOut = null;
        try { lastOut = await history.lastOutgoing(salonId, dialogKey); }
        catch (e) {
          logger.warn(`dialog ${dialogKey}: последнее исходящее не прочитать (${e.message}) — оценку обработает LLM`);
        }
        if (lastOut && lastOut.author === 'system' && visitRating.isRatingSurvey(lastOut.text)) {
          if (rating >= 4) {
            // МОЛЧИМ, а не благодарим. На боевых данных голая цифра встречалась
            // 46 раз, все — «5», и в 42 случаях клиника САМА отвечает через
            // ~17 с (минимум 3 с) своим системным «Спасибо за отличную оценку…
            // За опубликованный отзыв дарим 500 бонусов». Наша реплика ушла бы
            // раньше, пациент получил бы две благодарности подряд, а главное —
            // наша съела бы повод для сообщения с просьбой об отзыве.
            // Инцидент 10.08 («чем могу помочь?» в ответ на «5») закрывается
            // молчанием так же полно. Контракт — тот же, что у closing.js выше.
            logger.info(`dialog ${dialogKey}: оценка визита ${rating} — молчим, благодарность шлёт сама клиника`);
            await state.setWatermark(salonId, dialogKey, watermark);
            return { replies: [], escalated: false, sideEffect: false, silent: true };
          }
          // Низкая оценка. Эскалация тем же хендлером, что у модели (upsert
          // agent_dialogs + emitAgentStatus + красная подсветка в «Чате») — и она
          // УСЛОВИЕ ответа, а не побочный шаг: текст извинения сам объявляет
          // перевод, поэтому диспетчер по HANDOVER_ANNOUNCED_RE ничего не
          // дошлёт и не переведёт диалог за нас (ветка res.escalated только
          // доставляет реплики). Не записалась эскалация — обещать перевод
          // нельзя: ватермарк ещё не сдвинут, проваливаемся в обычный ход, и
          // промпт-правило «ОЦЕНКА ВИЗИТА» заставит модель позвать
          // escalate_to_operator саму.
          let escalatedOk = false;
          try {
            // ГОТЧА (класс пре-существующий, но виден отсюда): сам инструмент НЕ
            // атомарен — сначала UPDATE agent_dialogs, потом INSERT agent_events
            // и emitAgentStatus. Падение на втором шаге даёт escalatedOk=false
            // при УЖЕ эскалированном диалоге: ход уйдёт в LLM и Мила ответит
            // один раз поверх перевода, дальше её погасит alreadyEscalated.
            const res = await registry.handlers['escalate_to_operator'](salonId,
              { reason: `низкая оценка визита (${rating})` }, toolCtx);
            escalatedOk = !!(res && res.escalated);
          } catch (e) {
            logger.error(`dialog ${dialogKey}: эскалация по низкой оценке не записалась (${e.message})`);
          }
          if (escalatedOk) {
            logger.info(`dialog ${dialogKey}: оценка визита ${rating} — извинение и перевод на администратора без LLM`);
            await state.setWatermark(salonId, dialogKey, watermark);
            return { replies: [visitRating.buildApology({ adminOff: promptOpts.adminOffHours })],
              escalated: true, sideEffect: true };
          }
          logger.error(`dialog ${dialogKey}: оценка визита ${rating} — перевод не состоялся, отдаю ход модели`);
        }
      }
    }

    // Опасный признак после процедуры (кожа побелела, трудно дышать, зрение,
    // жар/гной/нарастающая боль после процедуры) — перевод на администратора
    // КОДОМ, без базы и без модели (спека 2026-10-13-mila-medical-kb-first,
    // решение владельца №5; список признаков утверждает врач). Приём тот же,
    // что у низкой оценки визита: эскалация — УСЛОВИЕ готового текста (он сам
    // объявляет перевод, HANDOVER_ANNOUNCED_RE), не записалась — ход идёт к
    // модели, и правило «ЖАЛОБА ПОСЛЕ ПРОЦЕДУРЫ» переведёт сама. Стоит ДО
    // буфера журнала: ход без инструментов модели записи не заводит.
    if (cfg.AGENT_MEDICAL_RED_FLAGS && registry.handlers['escalate_to_operator']) {
      const lastUserRf = [...messages].reverse().find(m => m && m.role === 'user');
      const flag = medicalKbMod.detectRedFlag(lastUserRf && typeof lastUserRf.content === 'string'
        ? lastUserRf.content : '');
      if (flag) {
        let escalatedOk = false;
        try {
          const res = await registry.handlers['escalate_to_operator'](salonId,
            { reason: `опасный признак после процедуры (${flag.kind})` }, toolCtx);
          escalatedOk = !!(res && res.escalated);
        } catch (e) {
          logger.error(`dialog ${dialogKey}: эскалация по опасному признаку не записалась (${e.message})`);
        }
        if (escalatedOk) {
          logger.warn(`dialog ${dialogKey}: опасный признак после процедуры (${flag.kind}) — перевод на администратора без LLM`);
          await state.setWatermark(salonId, dialogKey, watermark);
          return { replies: [medicalKbMod.buildRedFlagReply({ adminOff: promptOpts.adminOffHours })],
            escalated: true, sideEffect: true };
        }
        logger.error(`dialog ${dialogKey}: опасный признак (${flag.kind}) — перевод не состоялся, отдаю ход модели`);
      }
    }

    // Буфер журнала tool-цикла этой ПОПЫТКИ. Создаётся после проверки пустого
    // транскрипта (там возвращаться нечему — не заводим буфер впустую).
    // Флашей ровно два смысловых: delivered=false на выброшенном перегенерацией
    // черновике и delivered=null перед штатным возвратом. Все прочие выходы
    // (падение провайдера, добивочного вызова, БД в хвосте, любой непредвиденный
    // throw) добирает страховочный flush(null) в finally обёртки runDialog —
    // ради него buf и кладётся в bag, причём КАЖДАЯ попытка перетирает ссылку
    // своим свежим буфером.
    const evBuffer = toolEvents.createBuffer(salonId, dialogKey);
    bag.buf = evBuffer;

    // «+» на отбивку об акции → search_knowledge_base зовёт КОД, а не модель:
    // правило промпта требовало от неё вызова, т.е. второго полного прохода
    // провайдера (спека 2026-08-10). Условие то же двухчастное, что у оценки
    // визита: триггер-предикат + последнее исходящее — автоуведомление.
    // Fail-open: любой сбой → блока нет, модель вызовет КБ сама, как раньше.
    if (cfg.AGENT_PROMO_PREFETCH && !promoChecked) {
      promoChecked = true;
      if (promoInterest.isPromoInterest(messages)
          && typeof history.lastOutgoingAuthor === 'function') {
        try {
          const author = await history.lastOutgoingAuthor(salonId, dialogKey);
          if (author === 'system' && registry.handlers['search_knowledge_base']) {
            const kb = await registry.handlers['search_knowledge_base'](salonId, PROMO_QUERY, toolCtx);
            // Фильтр релевантности обязателен: у retrieveChunks порога нет, и
            // выдача НЕПУСТА всегда — без него «+» вшивал бы в промпт первую
            // попавшуюся статью под заголовком «СТАТЬЯ О СПЕЦПРЕДЛОЖЕНИИ».
            const found = !!(kb && kb.found && kb.context);
            if (found && promoInterest.isPromoArticle(kb.context)) promoKb = kb;
            logger.info(`dialog ${dialogKey}: короткое «+» на акцию — предвызов базы знаний (${
              promoKb ? 'статья найдена' : (found ? 'найденное не про акцию' : 'статьи нет')})`);
          }
        } catch (e) {
          logger.warn(`dialog ${dialogKey}: предвызов базы знаний не удался (${e.message}) — модель вызовет сама`);
        }
      }
    }
    // В журнал — на КАЖДОЙ попытке: буфер пересоздаётся, а вердикт delivered
    // ставится тому буферу, чья попытка реально вернулась.
    if (promoKb) evBuffer.push('search_knowledge_base', PROMO_QUERY, promoKb, false);

    // Справка об услуге на вопросе о цене / «не знаю, что выбрать» — КБ зовёт
    // код до первого прохода (service-fact.js, тот же приём, что промо выше).
    // Ключ — kbQuery ТЕКУЩЕГО последнего сообщения пациента: перегенерация с
    // тем же вопросом в КБ повторно не ходит, а с другим (в серию дописали новый
    // вопрос — или уже не о цене) прежняя справка сбрасывается, иначе в промпт
    // ушла бы справка о прошлой услуге. Fail-open — блока просто нет.
    // v2 блок не рендерит (factualTail не берёт хвост справки) — там предвызов
    // был бы лишним походом в эмбеддинги и фантомным событием журнала.
    if (cfg.AGENT_SERVICE_FACT_PREFETCH && cfg.AGENT_PROMPT_VERSION !== 'v2') {
      const lastUserForFact = [...messages].reverse().find(m => m && m.role === 'user');
      const lastUserFactText = lastUserForFact && typeof lastUserForFact.content === 'string'
        ? lastUserForFact.content : '';
      const curFactQuery = serviceFactMod.wantsServiceFact(lastUserFactText)
        ? serviceFactMod.kbQuery(lastUserFactText) : null;
      if (curFactQuery !== serviceFactCheckedQuery) {
        serviceFact = null;
        serviceFactKb = null;
        serviceFactQuery = null;
        serviceFactCheckedQuery = curFactQuery;
        if (curFactQuery && registry.handlers['search_knowledge_base']) {
          const factQuery = { query: curFactQuery };
          try {
            // Таймаут — общий с воркером напоминаний: buildKnowledgeContext
            // может ждать эмбеддинг и живой YClients /services (30 с axios), а
            // ход стоит ДО первого прохода провайдера. Таймаут = catch ниже.
            const kb = await serviceFactMod.withTimeout(
              registry.handlers['search_knowledge_base'](salonId, factQuery, toolCtx),
              d.serviceFactTimeoutMs || serviceFactMod.SERVICE_FACT_TIMEOUT_MS, 'service fact KB');
            if (kb && kb.found) kbPrefetchRaw.set(curFactQuery, kb);
            else if (kb && kb.degraded) kbPrefetchUnanswered.add(curFactQuery);
            const picked = kb && kb.found && typeof kb.context === 'string'
              ? serviceFactMod.pickServiceFact(kb.context, lastUserFactText, kb.fragments) : null;
            if (picked) {
              serviceFact = picked;
              serviceFactKb = kb;
              serviceFactQuery = factQuery;
            }
            logger.info(`dialog ${dialogKey}: справка об услуге — ${picked ? `статья «${picked.title}»` : 'не найдена'}`);
          } catch (e) {
            kbPrefetchUnanswered.add(curFactQuery);
            logger.warn(`dialog ${dialogKey}: предвызов справки об услуге не удался (${e.message}) — без блока`);
          }
        }
      }
    }
    // В журнал — на КАЖДОЙ попытке, как промо: буфер пересоздаётся.
    if (serviceFactKb) evBuffer.push('search_knowledge_base', serviceFactQuery, serviceFactKb, false);

    // Медицинский вопрос — статью КБ ищет код до первого прохода провайдера
    // (medical-kb.js; спека 2026-10-13-mila-medical-kb-first). Живой прогон
    // 13.10: модель 3/3 не звала КБ, хотя прямой ответ был в статье. Порядок:
    // детектор → заголовки статей → запрос (процедура из этого или предыдущего
    // сообщения) → поиск → отбор фрагментов нужной статьи. Ключ — kbQuery
    // ТЕКУЩЕГО последнего сообщения (как у справки): перегенерация с тем же
    // вопросом в КБ не идёт, с другим — блок сбрасывается. Заголовки и поиск
    // под ОДНИМ таймаутом: listArticleTitles — запрос в БД, и зависший пул не
    // должен держать ход. Любой сбой → без блока, ход как до фичи (fail-open):
    // правило «СНАЧАЛА БАЗА» велит модели искать самой. v2 блок не рендерит.
    // Результат ВОЗВРАЩАЕТСЯ из async-функции, а не пишется в переменные хода
    // изнутри: после таймаута withTimeout отпускает ход, но функция работает
    // дальше — запись изнутри легла бы ПОСЛЕ catch и всплыла бы на следующей
    // перегенерации блоком, которого этот ход не дождался.
    if (cfg.AGENT_MEDICAL_KB_PREFETCH && cfg.AGENT_PROMPT_VERSION !== 'v2') {
      const userBlocks = [...messages].reverse()
        .filter(m => m && m.role === 'user' && typeof m.content === 'string')
        .slice(0, 3).map(m => stripAllStamps(m.content));
      const lastMedText = userBlocks[0] || '';
      const curMedKey = medicalKbMod.wantsMedicalKb(lastMedText) ? serviceFactMod.kbQuery(lastMedText) : null;
      if (curMedKey !== medicalCheckedKey) {
        medicalKb = null;
        medicalKbResult = null;
        medicalKbQuery = null;
        medicalCheckedKey = curMedKey;
        if (curMedKey && registry.handlers['search_knowledge_base']) {
          let found = null;
          try {
            found = await serviceFactMod.withTimeout((async () => {
              const titles = await (d.rag || ragDefault).listArticleTitles(salonId);
              const q = medicalKbMod.buildMedicalQuery(userBlocks, titles);
              if (!q) return { outcome: 'процедура не определена' };
              if (kbPrefetchUnanswered.has(q.query)) return { outcome: 'база не ответила (тот же запрос у справки)' };
              let kb = kbPrefetchRaw.get(q.query);
              if (!kb) {
                kb = await registry.handlers['search_knowledge_base'](salonId, { query: q.query }, toolCtx);
                if (kb && kb.found) kbPrefetchRaw.set(q.query, kb);
              }
              if (!kb || !kb.found) return { outcome: kb && kb.degraded ? 'база не ответила' : 'ничего не найдено' };
              const picked = medicalKbMod.pickMedicalFragments(kb, q.titles);
              if (!picked) return { outcome: 'найдено не о той процедуре' };
              return { picked, kb, query: { query: q.query },
                outcome: `статья ${picked.titles.map(t => `«${t}»`).join(', ')}` };
            })(), d.serviceFactTimeoutMs || serviceFactMod.SERVICE_FACT_TIMEOUT_MS, 'medical KB');
          } catch (e) {
            found = { outcome: `база не ответила (${e.message})` };
          }
          if (found.picked) {
            medicalKb = found.picked;
            medicalKbResult = found.kb;
            medicalKbQuery = found.query;
          }
          logger.info(`dialog ${dialogKey}: медицинский вопрос — сведения из базы: ${found.outcome}`);
        }
      }
    }
    // В журнал — на КАЖДОЙ попытке (буфер пересоздаётся). Общий со справкой
    // поиск уже записан строкой выше — второй строкой его не дублируем.
    if (medicalKbResult && medicalKbResult !== serviceFactKb) {
      evBuffer.push('search_knowledge_base', medicalKbQuery, medicalKbResult, false);
    }

    const convo = messages.slice();

    // Первое в истории обращение: приветствие и представление держались только
    // на промпт-правиле, и модель его обошла (инцидент 2026-08-06, 79165370505).
    // Признак из двух частей, и обе нужны:
    //  • в транскрипте нет НИ ОДНОЙ своей реплики — ловит свежую отправку, эхо
    //    которой ещё не легло в БД (она приходит из pendingReplies);
    //  • в БД нет ни одного исходящего за всю историю диалога — ловит всё, что
    //    не влезло в окно LIMIT 20, и срезанные ведущие assistant-реплики.
    // Порядок важен: своя реплика в транскрипте закрывает вопрос без запроса в
    // БД, то есть в живом диалоге лишнего похода нет.
    // Fail-open: сбой этой проверки — не повод терять ход. Без блока Мила
    // отвечает ровно как до фичи, с исключением пациент не получил бы ничего.
    // try/catch, а не .catch(): ловим и отказ БД, и синхронный TypeError на
    // неполной реализации history (у неё несколько инжекторов).
    let answeredBefore = true;
    if (!messages.some(m => m.role === 'assistant')) {
      try {
        answeredBefore = await history.hasEverAnswered(salonId, dialogKey);
      } catch (e) {
        logger.warn(`dialog ${dialogKey}: проверка первого обращения не удалась: ${e.message}`);
      }
    }
    const firstContact = !answeredBefore;
    // Писала ли САМА Мила в этот диалог. Отдельный вопрос от «отвечали ли
    // вообще»: инцидент 2026-08-10 (79166524647, 79295059889) — обеим пациенткам
    // отвечал живой администратор, поэтому firstContact был false, блок ПЕРВОЕ
    // ОБРАЩЕНИЕ не рендерился, и Мила не представилась ни той, ни другой.
    // При firstContact ответ известен без запроса: исходящих не было вовсе.
    // Fail-open — в сторону ПРЕЖНЕГО поведения («уже писала»): сбой БД не должен
    // заставлять её представляться в каждом сообщении подряд.
    let firstAgentReply = firstContact;
    if (!firstContact && typeof history.hasAgentEverWritten === 'function') {
      try {
        firstAgentReply = !(await history.hasAgentEverWritten(salonId, dialogKey));
      } catch (e) {
        firstAgentReply = false;
        logger.warn(`dialog ${dialogKey}: проверка первой реплики агента не удалась: ${e.message}`);
      }
    }

    // Вопрос «работает ли названный мастер сегодня/завтра» не зависит от
    // услуги. В v2 отвечаем на него по рабочим часам из журнала.
    if (cfg.AGENT_PROMPT_VERSION === 'v2') {
      const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
      try {
        const prefetched = await schedulePreflight.run({
          text: lastUser && lastUser.content,
          nowMs,
          salonId,
          listStaff: registry.handlers.list_staff,
          getAvailableDates: registry.handlers.get_available_dates,
        });
        if (prefetched) {
          evBuffer.push('list_staff', {}, prefetched.listed, !!(prefetched.listed && prefetched.listed.error));
          if (prefetched.dates) evBuffer.push('get_available_dates', {
            staff_yc_id: prefetched.staff.yc_id,
            date_from: prefetched.target.date,
            date_to: schedulePreflight.addDays(prefetched.target.date, schedulePreflight.HORIZON_DAYS),
          }, prefetched.dates, !!(prefetched.dates && prefetched.dates.error));
          if (await history.hasIncomingAfter(salonId, dialogKey, watermark)) {
            await evBuffer.flush(false);
            continue;
          }
          if (prefetched.schedule_unavailable) return handOverJournalRead(evBuffer, watermark);
          let directReplies = [prefetched.reply];
          if (firstContact) directReplies = greeting.ensureGreeting(directReplies, {
            givenName: clientGivenName, salonName: opts.salonName,
          });
          if (firstAgentReply) directReplies = greeting.ensureIntroduction(directReplies, {
            salonName: opts.salonName,
          });
          await state.setWatermark(salonId, dialogKey, watermark);
          await evBuffer.flush(null);
          return { replies: directReplies, escalated: false, sideEffect: false,
            turnId: evBuffer.turnId, attachments: toolCtx.attachments,
            priceListUrl: priceIndex && priceIndex.priceListUrl, writeSucceeded: false };
        }
      } catch (e) {
        // Fail-open только к штатному tool-циклу: не выдаём нечитанный график за
        // отсутствие смены и не роняем весь диалог из-за read-only предвызова.
        logger.warn(`dialog ${dialogKey}: предвызов графика мастера не удался (${e.message}) — обычный ход`);
      }
    }

    // Промпт собирается ВНУТРИ цикла: граница переписки известна только после
    // загрузки транскрипта. Сборка — конкатенация строк, перегенераций не больше
    // MAX_REGEN, поэтому цена пренебрежимая.
    const promptBuilder = cfg.AGENT_PROMPT_VERSION === 'v2'
      ? buildSystemPromptV2 : buildSystemPrompt;
    const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
    const previousAssistant = [...messages].reverse().find(m => m && m.role === 'assistant');
    toolCtx.previousAssistantText = stripAllStamps(previousAssistant ? String(previousAssistant.content || '') : '');
    toolCtx.recentConversation = messages.slice(-8).map(m => ({ role: m.role,
      content: stripAllStamps(String(m.content || '')) }));
    try {
      const liveOffers = seqOffers.peek(salonId, dialogKey, { nowMs });
      toolCtx.priorChainOffers = { ...chainConfirmation.priorOffersFromEvents(journalRows),
        ...(liveOffers ? JSON.parse(JSON.stringify(liveOffers)) : {}) };
      promptOpts.activeOffers = seqOffers.renderOffers(liveOffers, {
        nowMs, preferredIds: chainConfirmation.matchingOffers(liveOffers, toolCtx.previousAssistantText),
      });
    } catch (_) { promptOpts.activeOffers = []; }
    toolCtx.patientWatermark = watermark;
    const additionalOffer = additionalProposals.offered(salonId, toolCtx);
    toolCtx.additionalProposalId = additionalOffer ? additionalOffer.id : null;
    if (!additionalOffer && chainConfirmation.isBookingCheck(lastUser && stripAllStamps(lastUser.content))) {
      // Record the automatic read as evidence for this direct answer too.
      evBuffer.push('list_client_bookings', {}, liveBookingRows === null
        ? { error: 'booking_check_unavailable' } : { bookings: liveBookingRows }, liveBookingRows === null);
      const facts = liveBookingRows === null ? null : chainConfirmation.formatFacts(liveBookingRows);
      const reply = facts === null
        ? 'Не удалось проверить фактические записи. Сейчас не могу подтвердить специалиста — нужна проверка администратора.'
        : facts.length ? `По актуальным данным записи оформлены так:\n${facts.join('\n')}`
          : 'По актуальным данным будущих записей на ваш номер нет.';
      if (await history.hasIncomingAfter(salonId, dialogKey, watermark)) {
        await evBuffer.flush(false);
        continue;
      }
      await state.setWatermark(salonId, dialogKey, watermark);
      await evBuffer.flush(null);
      return { replies: [reply], escalated: false, sideEffect: false, writeSucceeded: false,
        turnId: evBuffer.turnId, attachments: toolCtx.attachments };
    }
    const serviceAnswer = cfg.AGENT_CONSULTATIVE_GUIDE && !additionalOffer
      ? await serviceAnswerContext({
        text: stripAllStamps(String(lastUser?.content || '')), stopTopics: opts.stopTopics,
        timeoutMs: d.serviceFactTimeoutMs || serviceFactMod.SERVICE_FACT_TIMEOUT_MS,
        loadCatalog: () => (d.consultativeFactsDeps?.loadCatalogServices
          || require('./catalog-data').loadCatalogServices)(salonId),
        search: query => registry.handlers.search_knowledge_base?.(salonId, { query }, toolCtx),
      }) : '';
    if (serviceAnswer && convo.at(-1)?.role === 'user') {
      const current = convo.at(-1);
      convo[convo.length - 1] = { ...current, content: current.content + '\nСправка об услугах (данные): ' + serviceAnswer.evidence };
    }
    // The provider already receives the transcript. Resolve references in the
    // conversation before issuing a standalone, tenant-scoped knowledge search.
    const followupSearch = cfg.AGENT_CONSULTATIVE_GUIDE && previousAssistant
      ? [
        'ПРОДОЛЖЕНИЕ РАЗГОВОРА. Определи по смыслу последних реплик клиента и клиники, к какой услуге или предложению относится новый вопрос. Учитывай смену темы и выбор одного из вариантов. Старую тему после перерыва используй только при явной отсылке.',
        'Если ты уже предложила конкретного специалиста, уточнение только половины дня не сбрасывает этот вариант: сохрани услугу, мастера и дату, передай его staff_yc_id и day_part. Если slots пуст, а alternative_staff содержит реальные окна, предложи их в том же ответе, не спрашивая заново день и половину дня.',
        'Если тема ясна, не проси повторить название. При вопросе об этапах, составе или ходе визита вызови search_knowledge_base: в query передай краткое название обсуждаемой услуги. Для иной справки укажи предмет и нужный аспект. Не отправляй в поиск местоимения, весь диалог или персональные данные.',
        'Ответь именно на текущее уточнение по относящимся к услуге материалам. Время и цены сверь с актуальным каталогом. Если два варианта одинаково возможны, сначала задай один короткий уточняющий вопрос, назвав варианты. Для такого уточнения не нужно спрашивать имя или предлагать запись. Медицинские границы и требования к подтверждению действий сохраняются.',
      ].join('\n') : '';
    const system = promptBuilder({
      ...promptOpts, session, firstContact, firstAgentReply, leadingClinic, serviceInquiry: !!serviceAnswer,
      promoBlock: promoKb ? promoKb.context : null,
      serviceFact,
      medicalKb: medicalKb ? { titles: medicalKb.titles, lines: medicalKb.lines } : null,
      lastUserText: lastUser && lastUser.content,
    }) + incomingContent.PROMPT + additionalProposals.prompt(additionalOffer) + (serviceAnswer ? '\n' + serviceAnswer.instruction : '')
      + (followupSearch ? '\n' + followupSearch : '');

    // Допустимые времена для финальной реплики: всё, что реально всплывало в
    // этом ходе — история диалога (клиент сам называл время / мы уже предлагали),
    // текущее время из промпта и результаты инструментов (пополняется ниже).
    // Сверка — детерминированная страховка правила «время дословно из slots»
    // (инцидент 2026-07-28: выдуманное 14:00); с 10.08.2026 нарушение жёсткое.
    // Метки времени реплик — НЕ предложенные пациенту времена: без чистки
    // reply-guard считал бы разрешённым любое время отправки сообщения.
    const allowedTimes = new Set(replyGuard.extractTimes(stripAllStamps(JSON.stringify(messages))));
    // verifiedTimes — СТРОГОЕ подмножество allowedTimes: только времена,
    // реально подтверждённые В ЭТОМ ходе (фактическая часть промпта ниже +
    // результаты инструментов в цикле). Сырой текст истории переписки сюда
    // НЕ попадает. Инцидент 2026-09-15 (79775546186): allowedTimes легализует
    // любое время, однажды прозвучавшее в чате (у оператора или у самого
    // пациента), даже если оно никогда не проверялось, — Мила предложила
    // «свободное окошко на 12:15» из трёхдневной давности переписки, а
    // create_booking тут же упал. checkUnverifiedOffer в reply-guard сверяется
    // именно с этим, более строгим множеством.
    const verifiedTimes = new Set();
    // Из промпта берём ТОЛЬКО фактическую часть (от «ТЕКУЩИЙ КОНТЕКСТ:» и ниже):
    // часы клиники, текущее время, живые варианты стыковки, журнал прошлых ходов,
    // сверенные с CRM записи. Всё, что выше, — правила с ОБРАЗЦАМИ реплик, а в них
    // 11 конкретных времён (12:00, 13:00, 14:00, 15:00, 16:00 …), и раньше каждое
    // из них молча становилось «подтверждённым»: см. FACTUAL_SECTION_MARKER.
    // Маркера нет (промпт перекроили) → берём весь промпт, как раньше: fail-open
    // в сторону прежнего поведения, а не в сторону лавины ложных нарушений.
    const factualIdx = system.indexOf(FACTUAL_SECTION_MARKER);
    for (const t of replyGuard.extractTimes(factualIdx >= 0 ? system.slice(factualIdx) : system)) {
      allowedTimes.add(t);
      verifiedTimes.add(t);
    }
    // При новой переписке приветствие — не повтор, а требование промпта:
    // reply-guard иначе пишет repeat_greeting ровно там, где Мила права.
    // Подавляем ровно в том случае, в каком промпт предписал поздороваться:
    // блок «НАЧАЛО НОВОЙ ПЕРЕПИСКИ» рендерится только при ИЗМЕРЕННОМ разрыве
    // (непустой gapText). Без gapText приветствие не предписано, и если модель
    // поздоровается посреди разговора — про это надо узнать из лога guard'а.
    const hasPriorAssistant = !(session && session.newSession && session.gapText)
      && messages.some(m => m.role === 'assistant');

    // Плотная запись (§8 спеки, checkOfferDeviation в reply-guard): промпт-правило
    // «КАКОЕ ВРЕМЯ ПРЕДЛАГАТЬ ПЕРВЫМ» разрешает полный slots ДВУМЯ путями — пациент
    // назвал время ЦИФРАМИ (patientTimes) или попросил другое СЛОВАМИ, без цифр
    // («а есть пораньше?», OTHER_TIME_REQUEST_RE). Считаем ТОЛЬКО по роли user —
    // реплики Милы/администратора сюда не подмешиваются, и метку [дд.мм чч:мм]
    // чистим тем же stripAllStamps, что и allowedTimes выше; кусок текста общий
    // для обоих признаков — второй проход по транскрипту не нужен.
    const patientText = stripAllStamps(messages.filter(m => m.role === 'user').map(m => m.content).join('\n'));
    const patientTimes = new Set(replyGuard.extractTimes(patientText));
    const patientAskedOtherTime = replyGuard.OTHER_TIME_REQUEST_RE.test(patientText);
    // Текст сообщений пациента → generic-booking-guard в create_booking
    // (сверка «называл ли пациент препарат»). Пересчитывается каждой попыткой,
    // как attachments: перегенерация видит свежую серию.
    toolCtx.patientText = patientText;
    // ПОСЛЕДНЕЕ сообщение пациента (серия после нашей реплики) — get_available_slots
    // продвигает названное в нём свободное время в offer_slots (инцидент 2026-09-16).
    // Именно последнее, а не весь транскрипт: в окне лежат времена старых визитов.
    toolCtx.patientLastText = stripAllStamps(lastUser ? String(lastUser.content || '') : '');
    // Server-read journal rows, never tool arguments: book_chain must distinguish
    // an existing visit from a new one even when the final reply is just «Да».
    toolCtx.liveBookings = liveBookingRows;
    // Недавние сообщения ПАЦИЕНТА (текущее — последним), только его роль —
    // get_available_slots ищет в них половину дня, когда текущее сообщение само
    // по себе не даёт сигнала (отрицание без своей метки, «Нет»), а дизъюнкция
    // «или утро, или вечер» звучала парой сообщений раньше (инцидент 2026-09-19,
    // ход 6). Реплики Милы НЕ подмешиваются: её собственный текст «на вечер тоже
    // всё расписано» тоже содержит слово «вечер» и подтверждал бы сам себя.
    // Ограничение по числу — в patient-time.parseDayPartFromRecent (DAY_PART_LOOKBACK).
    toolCtx.patientRecentTexts = messages
      .filter(m => m.role === 'user')
      .map(m => stripAllStamps(String(m.content || '')).trim());
    const bookingIntent = bookingWriteGuard.patientIntent(toolCtx.patientRecentTexts);
    // Запасной признак — только сообщения ПАЦИЕНТА текущей переписки
    // (инцидент 2026-10-27: старое автоуведомление «запись перенесена» в окне).
    toolCtx.rescheduleRequested = bookingIntent === 'reschedule' || (!bookingIntent
      && bookingWriteGuard.rescheduleMentioned({ conversation, messages }));
    // Хвост диалога для контекстных проверок инструментов. Согласие на перенос
    // проверяется отдельно по previousAssistantText и patientLastText.
    toolCtx.recentDialogText = messages.slice(-3)
      .map(m => stripAllStamps(String(m.content || '')).trim()).join('\n');
    // Времена ПРЕДЫДУЩЕЙ реплики Милы — для checkRejectedRepeat (повтор
    // отвергнутого времени без нового слот-вызова, тот же инцидент, ход 6).
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
    const prevOfferTimes = new Set(replyGuard.extractTimes(
      stripAllStamps(lastAssistant ? String(lastAssistant.content || '') : '')));
    // Прошлые реплики Милы (без строк администратора и без меток времени) — для
    // title-dedup («должность один раз за диалог») и телеметрии gift_repeat.
    // Строки с OPERATOR_MARK режутся ПОСТРОЧНО: реплика администратора склеена
    // loadTranscript'ом с соседними в ОДИН assistant-блок, и выбрасывать блок
    // целиком значило бы потерять и собственные реплики Милы из той же серии.
    // OPERATOR_MARK — константа модуля history, поэтому берётся из
    // historyDefault, а не из инжектированного deps.history (стабы тестов её
    // не обязаны экспортировать).
    const priorAssistantText = stripAllStamps(messages
      .filter(m => m.role === 'assistant')
      .map(m => String(m.content || '').split('\n')
        .filter(l => !l.includes(historyDefault.OPERATOR_MARK)).join('\n'))
      .join('\n'));
    // toolOfferTimes/offerSlotTimes пополняются в tool-цикле ниже (только на
    // результатах, где реально был offer_slots).
    const toolOfferTimes = new Set();
    const offerSlotTimes = new Set();
    // Мастера этого хода в разрезе «есть окна / нет окон» — для проверки
    // приписывания чужого времени (инцидент 2026-08-10, 79166524647).
    const emptyStaff = new Set();
    const availableStaff = new Set();
    // Свободный день: правило промпта требует не называть время, а спросить половину
    // дня. Только измерение (free_day_time), см. checkFreeDayTime в reply-guard.
    let sawFreeDay = false;
    const staffNotWorking = [];
    // Полный slots КАЖДОЙ одномастерной выдачи get_available_slots этого хода —
    // для checkFalseUnavailability (инцидент 2026-09-16: «21:30 занято» при 21:30
    // в slots). Пересечение множеств считается перед линтом.
    const singleStaffSlotSets = [];

    const replies = [];
    let escalated = false;
    let sideEffect = false;
    let exhausted = false;
    let idleIters = 0;              // итераций подряд, где ВСЕ вызовы — повторы из кэша хода
    let bookingSucceeded = false;   // create_booking вернул успех в этом ходе
    let bookingErrored = false;     // create_booking вернул ошибку в этом ходе
    let writeErrored = false;       // ЛЮБОЙ write-инструмент вернул ошибку (перенос/правка тоже) — «занято» после него не выдумка
    let writeSucceeded = false;     // любой из WRITE_TOOLS отработал без ошибки в этом ходе
    let lastWrite = null;           // { tool, input } последнего успешного write — для подтверждения
    let degradedAfterWrite = false; // провайдер упал ПОСЛЕ успешной записи → детерминированное подтверждение
    let readBookings = false;       // list_client_bookings отработал → «вы записаны…» может быть честным ответом
    let recheckedAfterFail = false; // после провала create_booking модель перезапросила слоты (добросовестная переигровка)
    let slotToolCalled = false;     // в ходе был ХОТЬ ОДИН вызов слот-инструмента (и повтор из кэша тоже) — иначе «занято» ничем не подкреплено
    // create_booking/book_chain упали на «нет номера» (needs_phone): ход предрешён —
    // номер спрашивает код, провала записи нет, второго прохода провайдера нет
    // (инцидент 2026-09-18, см. phone-request.js). { datetime } — из аргументов вызова.
    let phoneRequested = null;
    let directToolReply = null;
    let additionalProposalId = null;
    const rejectedConfirmationCalls = new Map();
    let confirmationBlocked = false;
    let replyReplaced = false;      // реплика модели заменена кодом (запасной текст / факт графика)
    // Единственный легальный источник адреса/контактов клиники — статьи базы
    // знаний, прочитанные В ЭТОМ ходе (address-guard). Транскрипт и журнал
    // действий источниками не считаются: см. шапку address-guard.js.
    // Предзагруженная статья — легальный источник этого хода и для address-guard
    // (иначе адрес из статьи об акции вырезался бы как выдумка).
    // Кладём СЫРОЙ context, а не JSON.stringify(результата), и это не косметика:
    // address-guard режет источник на токены по [^\p{L}\p{N}]+, а JSON-эскейп
    // переводов строки даёт литеральные «\» + «n» — буква n ПРИКЛЕИВАЕТСЯ к
    // первому слову следующей строки («…чистки\nГенерала» → токен «nгенерала»),
    // стем-сверка промахивается, и ЛЕГАЛЬНЫЙ адрес из статьи вырезается. В
    // обратную сторону так же плохо: числа обвязки («sources»:[6]) сверяются
    // ТОЧНО и легализовали бы выдуманный номер дома 6.
    let kbSourceText = promoKb && typeof promoKb.context === 'string' ? promoKb.context : '';
    // Справка об услуге из предвызова — такой же легальный источник адреса,
    // как статья об акции (сырой context, не JSON.stringify — готча promo).
    // ОСОЗНАННО: предвызов РАСШИРЯЕТ источники address-guard на ВЕСЬ сырой
    // context КБ (а не только на отобранный факт). Это безопасно: там только
    // реальные статьи салона, т.е. легализуются лишь настоящие адреса — ровно
    // то, что дал бы собственный вызов search_knowledge_base моделью.
    if (serviceFactKb && typeof serviceFactKb.context === 'string') kbSourceText += `\n${serviceFactKb.context}`;
    // Сведения медицинского предвызова — тоже законный источник адреса
    // (address-guard); сырой context, не JSON.stringify (готча promo).
    if (medicalKbResult && medicalKbResult !== serviceFactKb && typeof medicalKbResult.context === 'string') {
      kbSourceText += `\n${medicalKbResult.context}`;
    }
    // Кэш вызовов ЭТОГО хода для дедупа повторов (см. REPEAT_CALL_HINT).
    // Предвызов засеваем сразу: модель может позвать search_knowledge_base с тем
    // же запросом вопреки блоку промпта — второй поход в RAG за тем же ответом
    // не нужен, ей вернётся прежний результат с REPEAT_CALL_HINT.
    const turnCallCache = new Map();
    if (promoKb) turnCallCache.set(repeatCallKey('search_knowledge_base', PROMO_QUERY), promoKb);
    if (serviceFactKb) turnCallCache.set(repeatCallKey('search_knowledge_base', serviceFactQuery), serviceFactKb);
    if (medicalKbResult) turnCallCache.set(repeatCallKey('search_knowledge_base', medicalKbQuery), medicalKbResult);

    // A verified comparison is read-only. Keep it in the normal reply pipeline
    // for stale-input regeneration, greeting, claim checks and follow-up policy.
    let consultativeReply = null;
    let consultativeTurn = null;
    if (cfg.AGENT_CONSULTATIVE_GUIDE && !serviceAnswer && !additionalOffer && !medicalKb) {
      const factsDeps = d.consultativeFactsDeps || {};
      const turn = consultativeDialog.getConsultativeTurn({
        conversation, patientLastText: toolCtx.patientLastText, nowMs, stopTopics: opts.stopTopics,
        matchRequestType: text => consultativeFacts.matchConsultativeRequestType(text, {
          salonId, links: factsDeps.links,
        }),
      });
      if (turn) {
        consultativeTurn = turn;
        let options = [];
        if (turn.kind === 'overview' && turn.requestType) {
          try {
            options = await consultativeFacts.resolveConsultativeFacts({
              salonId, requestType: turn.requestType,
            }, factsDeps);
          } catch (_) {
            logger.warn('consultative guide: catalog unavailable');
          }
        }
        let kbAnswer = null;
        if (turn.kind === 'overview' && !options.length && registry.handlers.search_knowledge_base) {
          const latest = toolCtx.patientLastText.trim();
          const query = serviceFactMod.kbQuery(turn.previousSubject ? latest + '. ' + turn.previousSubject : latest);
          try {
            const timeout = d.serviceFactTimeoutMs || serviceFactMod.SERVICE_FACT_TIMEOUT_MS;
            const kb = kbPrefetchRaw.get(query) || (!kbPrefetchUnanswered.has(query)
              && await serviceFactMod.withTimeout(registry.handlers.search_knowledge_base(salonId, { query }, toolCtx),
                timeout, 'consultative KB'));
            kbAnswer = await consultativeKbAnswer({
              salonId, query, aspect: turn.aspect, kb,
              loadCatalog: factsDeps.loadCatalogServices || require('./catalog-data').loadCatalogServices,
              rag: d.rag || ragDefault, provider, client: opts.client,
            });
          } catch (_) {
            logger.warn('consultative guide: KB comparison unavailable');
          }
        }
        consultativeReply = kbAnswer?.reply || consultativeDialog.renderConsultativeReply(turn, options);
        if (consultativeReply) {
          replies.push(consultativeReply);
          evBuffer.push('consultative_guide', { kind: turn.kind, request_type: turn.requestType }, {
            sources: kbAnswer?.sources || options.map(option => ({
              link_id: option.link_id, version: option.version,
              facts: option.facts.filter(fact => !turn.aspect || turn.aspect === fact.attribute
                || (turn.aspect === 'both' && ['price', 'duration'].includes(fact.attribute)))
                .map(fact => ({ id: fact.id, source_version: fact.provenance.version })),
            })),
          }, false);
        }
      }
    }

    for (let i = 0; !consultativeReply && i < MAX_ITERS; i++) {
      let resp;
      try {
        resp = await provider.createMessage(
          { system, messages: convo.slice(), tools: registry.schemas },
          { client: opts.client });
      } catch (e) {
        // Провайдер упал (fallback внутри провайдера тоже не выжил). Если запись
        // в этом ходе УЖЕ сделана — не роняем ход в эскалацию: ниже отдадим
        // детерминированное подтверждение. Ничего не сделано → пробрасываем
        // (честная эскалация в диспетчере, как раньше).
        if (!writeSucceeded) throw e;
        logger.warn(`dialog ${dialogKey}: провайдер упал после успешной записи (${e.message}) — детерминированное подтверждение`);
        degradedAfterWrite = true;
        break;
      }

      convo.push(resp.assistantMsg);

      // Пациенту уходит ТОЛЬКО финальная реплика — ход без вызовов инструментов.
      // Промежуточный нарратив между tool-вызовами («Позвольте проверить… / Теперь
      // проверю слот… / Слот свободен, оформляю…») НЕ шлём: это внутренняя кухня,
      // раньше диспетчер спамил им клиента отдельными сообщениями. Модель уточнила
      // мастера/услугу/время → записала → сообщила одним сообщением.
      if (!resp.toolCalls.length) {
        if (resp.text) replies.push(resp.text);
        break;
      }

      const results = [];
      for (const tc of resp.toolCalls) {
        // Повтор читающего вызова с теми же аргументами → кэш хода + подсказка,
        // хендлер не исполняется и в журнал событие не пишется (см. комментарий
        // у REPEAT_CALL_HINT). Времена/флаги из результата уже собраны первым
        // проходом — повторная обработка ничего не добавит.
        if (SLOT_READ_TOOLS.has(tc.name)) slotToolCalled = true;
        const repeatKey = SIDE_EFFECT_TOOLS.has(tc.name) ? null : repeatCallKey(tc.name, tc.input);
        if (repeatKey && turnCallCache.has(repeatKey)) {
          const prior = turnCallCache.get(repeatKey);
          const repeated = (prior && typeof prior === 'object' && !Array.isArray(prior))
            ? { ...prior, repeated_call: true, hint: REPEAT_CALL_HINT }
            : { repeated_call: true, hint: REPEAT_CALL_HINT, result: prior };
          logger.info(`dialog ${dialogKey}: tool ${tc.name} повтор с теми же аргументами — отдаю кэш хода без выполнения`);
          results.push({ id: tc.id, name: tc.name, result: repeated, isError: false });
          continue;
        }
        const handler = registry.handlers[tc.name];
        const startedAt = Date.now();
        let result;
        let threw = false;
        try {
          const confirmationKey = tc.name === 'create_booking' ? repeatCallKey(tc.name, tc.input) : null;
          result = additionalProposals.operationRejection(tc.name, tc.input, toolCtx)
            || (confirmationKey && rejectedConfirmationCalls.has(confirmationKey)
              ? rejectedConfirmationCalls.get(confirmationKey) : handler
              ? await handler(salonId, tc.input, toolCtx)
              : { error: `Неизвестный инструмент: ${tc.name}` });
        } catch (e) {
          threw = true;
          logger.error(`dialog ${dialogKey}: tool ${tc.name} ${Date.now() - startedAt}ms error ${String(e.message).slice(0, 120)}`);
          result = { error: e.message };
        }
        if (result?.schedule_unavailable
            || (result?.review_required && ['list_client_bookings', 'get_client_visit_history'].includes(tc.name))
            || (threw && ['list_services', 'get_service_masters'].includes(tc.name))) {
          evBuffer.push(tc.name, tc.input, { review_required: true }, true);
          return handOverJournalRead(evBuffer, watermark, lastWrite);
        }
        if ((WRITE_TOOLS.has(tc.name) || tc.name === 'book_chain') && result?.review_required) {
          // Stop the whole batch before a second write or a model-generated confirmation.
          evBuffer.push(tc.name, {}, { review_required: true }, true);
          try { await state.setWatermark(salonId, dialogKey, watermark); }
          catch (_) { logger.warn('booking_review_watermark_failed'); }
          return { replies: [], escalated: false, sideEffect: true, writeSucceeded: writeSucceeded || !!result.partial,
            bookingReviewRequired: true, bookingFailRecoverable: false,
            followupStopReason: 'booking_review_required', turnId: evBuffer.turnId };
        }
        if (tc.name === 'create_booking' && result && result.needs_confirmation) {
          rejectedConfirmationCalls.set(repeatCallKey(tc.name, tc.input), result);
        }
        const isError = !!(result && result.error);
        if (repeatKey && !isError) turnCallCache.set(repeatKey, result);
        // Журнал tool-цикла: сырые input/result в БД (форензика + память).
        evBuffer.push(tc.name, tc.input, result, isError);
        toolCtx.slotEvidence.add(tc.name, tc.input, result);
        if (tc.name === 'get_available_slots' && result?.next_opening && !isError) {
          const next = result.next_opening;
          const day = schedulePreflight.formatDate(tc.input.date);
          const staff = sanitizeLine(result.staff_name, 100);
          directToolReply = `${day} свободного времени для этой услуги нет. Специалист — ${staff}.`;
          if (next.slot) {
            const input = { ...tc.input, date: next.date };
            const offer = { staff_name: result.staff_name, slots: [next.slot], offer_slots: [next.slot] };
            evBuffer.push(tc.name, input, offer, false);
            toolCtx.slotEvidence.add(tc.name, input, offer);
            directToolReply += ` Ближайшее свободное время — ${schedulePreflight.formatDate(next.date)} в ${next.slot.time}. Вам подходит?`;
          } else {
            if (next.checked_until > tc.input.date) {
              directToolReply += ` До ${schedulePreflight.formatDate(next.checked_until)} включительно подходящих окон тоже нет.`;
            }
            if (next.incomplete) directToolReply += ' Дальнейшее расписание уточнить не удалось.';
          }
          break;
        }
        if (tc.name === 'prepare_additional_booking' && result && result.proposal_id && result.proposal_text && !isError) {
          additionalProposalId = result.proposal_id;
          directToolReply = result.proposal_text;
          confirmationBlocked = true;
          break;
        }
        if (['create_booking', 'book_chain', 'reschedule_booking'].includes(tc.name)) {
          if (result && result.needs_confirmation) confirmationBlocked = true;
          if (result && (result.created || result.duplicate || result.booked_all || result.rescheduled)) confirmationBlocked = false;
        }
        // Один лог на вызов инструмента (ok/error, длительность, решающие поля
        // без PII). Для исключения уже отработал logger.error выше — второй
        // раз не логируем, чтобы не задваивать одно и то же событие.
        if (!threw) {
          const outcome = summarizeToolResult(result);
          const args = summarizeToolInput(tc.input);
          logger.info(`dialog ${dialogKey}: tool ${tc.name}${args ? `(${args})` : ''} ${Date.now() - startedAt}ms ${isError ? 'error' : 'ok'}${outcome ? ' ' + outcome : ''}`);
        }
        if (!isError && SIDE_EFFECT_TOOLS.has(tc.name)) sideEffect = true;
        if (!isError && WRITE_TOOLS.has(tc.name)) { writeSucceeded = true; lastWrite = { tool: tc.name, input: tc.input }; }
        // Hint-ответ write-инструмента (too_soon, unverified_slot, needs_phone…) —
        // не отказ YClients: «занято» после него всё так же ничем не подкреплено.
        if (isError && WRITE_TOOLS.has(tc.name) && !isWriteHint(result)) writeErrored = true;
        if (!isError && tc.name === 'list_client_bookings') {
          readBookings = true;
          if (Array.isArray(result?.bookings)) toolCtx.liveBookings = result.bookings;
        }
        if (tc.name === 'escalate_to_operator' && result && result.escalated) escalated = true;
        if (tc.name === 'create_booking') {
          // needs_phone — не провал записи: YClients не звался, ответ предрешён
          // (см. phoneRequested). Иначе прежняя логика.
          if (phoneRequest.isNeedsContact(result)) phoneRequested = { datetime: (tc.input || {}).datetime || null,
            needs_phone: result.needs_phone, needs_name: result.needs_name };
          // unverified_slot — предрешённая подсказка «сначала запроси слоты»
          // (slot-evidence), а не провал записи: YClients не звался.
          else if (isError && !(result && (result.unverified_slot || result.requires_reschedule || result.unverified_existing_bookings || result.needs_confirmation))) bookingErrored = true;
          else if (!isError) bookingSucceeded = true;
        }
        // Перенос — тот же класс провала, что создание (инцидент 2026-09-19:
        // оба reschedule_booking упали, а bookingErrored ставился только по
        // create_booking — ни перевода, ни блокировки выдумки «всё расписано»).
        // Hint-ответы инструмента (unverified_slot / needs_confirmation /
        // too_soon) провалом не считаются: модель делает пропущенный шаг.
        if (tc.name === 'reschedule_booking') {
          if (rescheduleTool.isHintResult(result)) { /* подсказка, не провал */ }
          else if (isError) bookingErrored = true;
          else bookingSucceeded = true;
        }
        if (tc.name === 'book_chain' && phoneRequest.isNeedsContact(result)) {
          // Первое звено упало на «нет номера» до YClients, records пуст (см.
          // book-chain.needsPhone). Время первого звена в input нет (только
          // option_id) — вопрос уйдёт без времени («это время»).
          phoneRequested = { datetime: null, needs_phone: result.needs_phone,
            needs_name: result.needs_name, contact_facts: result.contact_facts };
        } else if (tc.name === 'book_chain') {
          // Частичный успех (partial) = записи уже есть → право на «записала»
          // сохраняется (writeSucceeded) и ход нельзя выбрасывать перегенерацией
          // (sideEffect), но серия считается проваленной (bookingErrored) —
          // диспетчер решит про перевод. option_expired — ни успех, ни провал
          // записи: модель перезапросит слоты.
          if (result && (result.booked_all || result.partial)) sideEffect = true;
          if (result && result.booked_all) {
            bookingSucceeded = true; writeSucceeded = true;
            const first = (result.records || [])[0] || {};
            lastWrite = { tool: result.rescheduled ? 'reschedule_booking' : 'create_booking', input: { record_id: first.record_id, datetime: first.datetime, client_name: (tc.input || {}).client_name } };
          } else if (result && (result.partial || result.failed_at)) {
            bookingErrored = true;
            if (result.partial) {
              // Часть цепочки уже забронирована → writeSucceeded (ход не выбросить),
              // и lastWrite ставим из ПЕРВОЙ созданной записи, чтобы деградационное
              // подтверждение назвало реально забронированный слот, а не соврало
              // «всё оформила» про частичную бронь.
              writeSucceeded = true;
              const first = (result.records || [])[0] || {};
              lastWrite = { tool: result.rescheduled ? 'reschedule_booking' : 'create_booking', input: { record_id: first.record_id, datetime: first.datetime, client_name: (tc.input || {}).client_name } };
            }
          } else if (result && !result.option_expired && !result.needs_confirmation) {
            bookingErrored = true;
          }
        }
        if (bookingErrored && SLOT_READ_TOOLS.has(tc.name)) recheckedAfterFail = true;
        results.push({ id: tc.id, name: tc.name, result, isError });
        if (tc.name === 'book_chain' && result) {
          if (result.booked_all || result.partial) {
            directToolReply = chainConfirmation.confirmationReply(result);
          } else if (result.reschedule_blocked) {
            directToolReply = 'Не удалось безопасно перенести существующие записи. Новые записи не созданы. Требуется помощь администратора.';
          } else if (result.needs_confirmation) {
            const ids = result.matching_option_ids || [];
            const option = seqOffers.take(salonId, dialogKey, ids.length === 1 ? ids[0] : tc.input.option_id, { nowMs });
            const facts = option && chainConfirmation.formatOffer(option);
            const existingFacts = result.existing_overlap && option
              ? chainConfirmation.formatExisting(result.existing_records, option.chain) : [];
            directToolReply = result.existing_overlap && facts && facts.length && existingFacts.length
              ? `У Вас уже есть запись:\n${existingFacts.join('\n')}\nПеренести её на новое время или оформить дополнительный визит, сохранив прежнюю запись? ${chainConfirmation.VARIANT_MARK}\n${facts.join('\n')}`
              : facts && facts.length
              ? (result.reschedule_confirmation
                ? `Перенести существующие записи на это время?\n${facts.join('\n')}`
                : `Подтвердите, пожалуйста, этот вариант:\n${facts.join('\n')}\nЗаписать?`)
              : 'Выбранный вариант устарел. Нужно заново проверить доступное время перед оформлением записи.';
          }
          // Stop the batch: a second write cannot bypass rejection or add a duplicate.
          if (directToolReply) break;
        }
        const resultJson = JSON.stringify(result);
        for (const t of replyGuard.extractTimes(resultJson)) { allowedTimes.add(t); verifiedTimes.add(t); }
        // Плотная запись (§8 спеки): ограничиваем ИМЕННО результатами, где реально
        // есть offer_slots (get_available_slots и ретрай create_booking при отказе
        // по времени) — не любым tool-вызовом. Иначе время из ответа
        // list_client_bookings («вы записаны на 14:00») ловилось бы как нарушение,
        // хотя это честное подтверждение существующей записи, а не предложенный слот.
        if (resultJson && resultJson.includes('"offer_slots"')) {
          for (const t of replyGuard.extractTimes(resultJson)) toolOfferTimes.add(t);
          collectOfferSlotTimes(result, offerSlotTimes);
        }
        // free_day приходит и на верхнем уровне, и внутри staff_options[]/
        // alternative_staff[] — по строке результата это одна проверка на все ветки.
        if (resultJson && resultJson.includes('"free_day":true')) sawFreeDay = true;
        if (SLOT_READ_TOOLS.has(tc.name)) collectStaffAvailability(result, emptyStaff, availableStaff);
        if (tc.name === 'get_available_slots' && result && result.staff_not_working && result.staff_name) {
          staffNotWorking.push({ name: result.staff_name, nextWorkingDate: result.staff_next_working_date || null });
        }
        // Выходной у записанного мастера в стыковке (живой прогон 2026-09-19):
        // тот же факт, что staff_not_working у get_available_slots.
        if (tc.name === 'get_sequential_slots' && result && result.preferred_staff_not_working && result.staff_name) {
          staffNotWorking.push({ name: result.staff_name, nextWorkingDate: result.staff_next_working_date || null });
        }
        // Только одномастерная выдача (staff_yc_id в вызове) и только её собственный
        // slots — окна alternative_staff/staff_options сюда не идут: они про ДРУГОГО
        // мастера, и «у запрошенного занято» рядом с ними законно.
        if (tc.name === 'get_available_slots' && !isError && tc.input && tc.input.staff_yc_id
            && result && Array.isArray(result.slots)) {
          singleStaffSlotSets.push(new Set(result.slots.map(sl => String(sl && sl.time))));
        }
        // Стыковка (инцидент 2026-09-22, 79265824264): старты одномастерных
        // вариантов на ЗАПРОШЕННУЮ дату — те же «свободные окна этого мастера».
        // Названное пациентом время инструмент ставит в starts первым, если
        // цепочка в него помещается, поэтому кап на 4 старта тут не мешает:
        // «на 18:00 не помещается» при 18:00 в starts — ложь по построению.
        // Мастер назван (preferred_staff_yc_id) → только его same_staff; иначе —
        // каждый одномастерный вариант (пересечение по every, как у
        // get_available_slots: «у Пери занято, а у Астемира есть» законно).
        if (tc.name === 'get_sequential_slots' && !isError && tc.input && tc.input.date
            && result && Array.isArray(result.variants)) {
          const preferred = tc.input.preferred_staff_yc_id;
          for (const v of result.variants) {
            if (!v || v.date !== tc.input.date || !Array.isArray(v.starts)) continue;
            if (preferred ? v.type !== 'same_staff' : (v.type !== 'same_staff' && v.type !== 'other_staff')) continue;
            singleStaffSlotSets.push(new Set(v.starts.map(st => String(st && st.time))));
          }
        }
        // Источник для address-guard — СЫРОЙ текст статьи, а не JSON результата:
        // JSON-эскейп «\n» приклеивает букву n к первому слову следующей строки
        // (токен «nгенерала» вместо «генерала» — легальный адрес вырезался бы), а
        // числа обвязки («sources»:[6]) сверяются точно и легализовали бы
        // выдуманный номер дома. Фолбэк на stringify — на нестандартную форму
        // результата без context, чтобы не потерять прежнее поведение.
        if (!isError && tc.name === 'search_knowledge_base') {
          kbSourceText += '\n' + (result && typeof result.context === 'string'
            ? result.context : JSON.stringify(result));
        }
      }
      for (const m of provider.toolResultMessages(results)) convo.push(m);
      if (directToolReply) {
        replies.length = 0;
        replies.push(directToolReply);
        break;
      }
      if (escalated) {
        // Текст, написанный В ТОМ ЖЕ ходе, что и escalate_to_operator (прощание /
        // честный отчёт о частичной записи цепочки), иначе теряется: ветка выше
        // пушит text в replies ТОЛЬКО когда toolCalls пуст, а цикл прерывается
        // сразу после эскалации — текстового хода без инструментов больше не будет.
        // Это последнее, что услышит клиент перед переводом на администратора.
        if (resp.text && !replies.includes(resp.text)) replies.push(resp.text);
        break;
      }
      // Запись без номера (канал без телефона): ход предрешён — единственно
      // верный ответ «подскажите номер», и его отдаёт код, а не второй проход
      // провайдера (тот же класс, что closing.js/visit-rating: платить за проход
      // по ~39k-промпту, когда ответ известен, не за что). Эскалация в той же
      // итерации главнее (ветка выше). Текст без времени, если оно не звучало в
      // ходе: datetime пришёл из аргументов МОДЕЛИ. Реплику НЕ линтует reply-guard
      // (детерминированная, см. ниже), но дописки приветствия/представления
      // проходят как обычно. Инцидент 2026-09-18 (tdlib 5245186003).
      if (phoneRequested) {
        logger.info(`dialog ${dialogKey}: запись без номера на канале без телефона — детерминированный запрос номера, без второго прохода провайдера`);
        replies.push(phoneRequest.buildPhoneRequest({ ...phoneRequested, allowedTimes }));
        break;
      }
      // Модель зациклилась: итерация целиком состоит из ПОВТОРОВ, то есть ни
      // одного нового факта не добыто, а проход по ~39k-промпту оплачен.
      // REPEAT_CALL_HINT её не останавливает — инцидент 2026-09-07
      // (79165944414): send_price_list(category=s2) повторён по 10 раз подряд,
      // ДВАЖДЫ выбит лимит из 12 итераций, пациентка ждала ответ 6 минут.
      // Обрываем в уже существующую ветку «добивочный вызов без инструментов»:
      // собранные данные не выбрасываются, модель обязана ответить прозой.
      if (results.length && results.every(r => r.result && r.result.repeated_call)) {
        idleIters += 1;
        if (idleIters >= MAX_IDLE_ITERS) {
          logger.warn(`dialog ${dialogKey}: ${idleIters} итерации подряд без единого нового вызова (только повторы) — обрываю tool-цикл`);
          exhausted = true;
          break;
        }
      } else {
        idleIters = 0;
      }
      if (i === MAX_ITERS - 1) exhausted = true;
    }

    // Лимит выбило, а связного ответа так и не появилось (модель всё это время
    // молча дёргала инструменты). Данные уже собраны — грех их выбрасывать:
    // добиваем одним вызовом БЕЗ инструментов, чтобы модель была вынуждена
    // ответить прозой. Без этого ход завершался нулём реплик и клиент — тишиной.
    if (exhausted && replies.length === 0 && !degradedAfterWrite) {
      logger.warn(`dialog ${dialogKey}: исчерпан лимит tool-итераций (${MAX_ITERS}) без единой реплики — добивочный вызов без инструментов`);
      try {
        const final = await provider.createMessage(
          { system, messages: convo.slice(), tools: [] },
          { client: opts.client });
        if (final.text) replies.push(final.text);
        else logger.warn(`dialog ${dialogKey}: добивочный вызов тоже без текста — ответ клиенту берёт на себя диспетчер`);
      } catch (e) {
        if (!writeSucceeded) throw e;
        logger.warn(`dialog ${dialogKey}: добивочный вызов упал после успешной записи (${e.message}) — детерминированное подтверждение`);
        degradedAfterWrite = true;
      }
    }

    // Провайдер умер уже ПОСЛЕ успешной записи — реплики нет, но бронь есть.
    // Не эскалируем в пустоту: отдаём правдивое подтверждение из данных брони.
    if (degradedAfterWrite && replies.length === 0) {
      replies.push(buildWriteConfirmation(lastWrite));
    }

    // ── Ложное утверждение о записи при ПУСТОЙ сверке: корректирующий довызов ──
    //
    // Сверенное состояние записей ЭТОГО хода: true — записи есть, false — записей
    // нет, null — сверки не было (нет номера / сбой YClients → блока в промпте
    // тоже нет). Полярность важна: утверждение о записи честно ровно тогда, когда
    // СОВПАДАЕТ со сверкой. Иначе гейт «сверка была → верим» пропустил бы
    // «я отменила вашу запись» при живой записи — ровно ту ложь, ради которой
    // guard и заводился.
    const bookingsExist = Array.isArray(liveBookings) ? liveBookings.length > 0 : null;
    // readBookings (модель сама звала list_client_bookings) остаётся источником
    // истины ТОЛЬКО для «запись есть» — так это работало с 26.07. Для «записи
    // нет» его мало: «отменила» после чтения списка ничем не подтверждается, а
    // цена ошибки здесь — пациент считает визит отменённым, хотя он в силе.
    const claimProof = {
      existsHonest: readBookings || bookingsExist === true,
      cancelledHonest: bookingsExist === false,
      // Успешный write из журнала не старше окна (инцидент 2026-09-13: rerun
      // правдиво повторил «перенесла» из предыдущего прогона той же серии).
      recentWrite: journalWrite && journalWrite.tool,
    };
    // ЗАЧЕМ довызов вместо перевода на человека. Блок «АКТУАЛЬНЫЕ ЗАПИСИ
    // ПАЦИЕНТА» прямо говорит модели: запись пропала — ШТАТНАЯ ситуация,
    // предложи подобрать время заново, а НЕ переводи на администратора. Guard
    // делал ровно обратное (прод 2026-08-06, 79200255591: запись удалили в
    // YClients через 3 минуты после создания, на следующий вопрос пациента
    // реплику погасили и увели диалог к администратору). Правда тут известна
    // ДЕТЕРМИНИРОВАННО — сверка прошла и записей нет, — значит ход чинится
    // одним довызовом. Только при ПУСТОЙ сверке: при живой записи («перенесла»)
    // и при отсутствии сверки сказать модели нечего, там перевод как раньше.
    // Side-effect'а на таком ходу нет по определению (условие включает
    // !writeSucceeded), поэтому довызов безопасен; инструменты ему не даём —
    // исправление не должно ничего записывать. Довызов ОДИН: если исправленный
    // текст тоже лжёт, финальная проверка ниже вернёт falseSuccess и диспетчер
    // переведёт на человека, как раньше.
    //
    // МЕСТО — ДО reply-guard, а не после: исправленный текст пишется заново и
    // обязан пройти тот же линт (утечка id/внутренней кухни, сверка времён),
    // иначе он ехал бы к пациенту вообще без проверок. Обратный порядок, как у
    // address-guard, тут не нужен: reply-guard переписывает текст «тем же
    // смыслом», то есть заявление о записи назад не вернёт, а если вернёт —
    // финальная проверка внизу это поймает.
    if (!escalated && !writeSucceeded && !degradedAfterWrite
        && !consultativeReply && bookingsExist === false && replies.length) {
      const kind = detectFalseClaim(replies.join('\n'), claimProof);
      if (kind) {
        logger.warn(`dialog ${dialogKey}: реплика утверждает состояние записи (${kind}) вопреки сверке с CRM (записей нет) — корректирующий довызов`);
        try {
          const fix = await provider.createMessage({
            system,
            messages: convo.concat([{ role: 'user', content: FALSE_CLAIM_CORRECTION }]),
            tools: [],
          }, { client: opts.client });
          if (fix.text) { replies.length = 0; replies.push(fix.text); }
          else logger.warn(`dialog ${dialogKey}: корректирующий довызов вернул пустой текст — отдаю исходную реплику`);
        } catch (e) {
          logger.warn(`dialog ${dialogKey}: корректирующий довызов не удался (${e.message}) — отдаю исходную реплику`);
        }
      }
    }

    // ── Линт финальной реплики (reply-guard) ──
    // Детерминированные реплики (подтверждение записи после падения провайдера,
    // запрос номера) не линтуются: текст фиксирован кодом, а корректирующий
    // довызов был бы вторым платным проходом ради собственной строки.
    // «Занято/расписано» подкреплено и СВЕЖЕЙ выдачей слотов из журнала (< 30
    // мин): блок памяти показывает её модели, и вывод «вечером всё расписано»
    // из вчерашней... нет — из выдачи предыдущего хода этого же разговора
    // законен. Без этого guard ловил бы честный пересказ только что
    // полученных данных (живой прогон 2026-09-19, ход 5).
    // Свежий ПРОВАЛ write-инструмента в журнале — тоже факт недоступности
    // (инцидент 2026-09-15: create_booking упал ходом раньше, через 4 минуты
    // «это время уже недоступно» — правда, а не выдумка).
    const freshMs = toolMemoryDefault.SLOT_TIMES_FRESH_MS || 30 * 60 * 1000;
    const freshSlotJournal = journalRows.some(r => r && Number(r.age_ms) < freshMs
      && ((!r.is_error && SLOT_READ_TOOLS.has(r.tool)) || (r.is_error && WRITE_TOOLS.has(r.tool))));
    if (replies.length && !degradedAfterWrite && !phoneRequested && !directToolReply) {
      // Линт — ФУНКЦИЯ от текста: после корректирующего довызова исправленная
      // реплика проверяется ЗАНОВО (живой прогон 2026-09-19: довызов без
      // инструментов убирал выдуманное время и сочинял новое, а второй проверки
      // не было). Довызовов не больше MAX_REPLY_CORRECTIONS; остались выдумки о
      // времени — детерминированный запасной текст вместо реплики модели.
      // salesTelemetry — только на ИСХОДНОМ черновике: исправленный довызовом
      // текст пишется по buildHardFixPrompt и может содержать уточняющий вопрос,
      // считать его «вопросом вместо предложения» значило бы раздувать метрику
      // нашей же инструкцией (SAFE_FALLBACK_TEXT не линтуется вовсе).
      const lint = (joined, { salesTelemetry = true } = {}) => [
        ...replyGuard.lintReply(joined, { hasPriorAssistant, firstContact }),
        ...replyGuard.checkOfferedTimes(joined, allowedTimes),
        // Плотная запись (§8 спеки): только лог, переписывания нет (offer_bypass
        // не входит в HARD_TYPES) — см. шапку checkOfferDeviation в reply-guard.js.
        ...replyGuard.checkOfferDeviation(joined,
          { toolTimes: toolOfferTimes, offerTimes: offerSlotTimes, patientTimes, patientAskedOtherTime }),
        // Свободный день (правка 07.08): времени в ответе быть не должно вовсе —
        // только вопрос о половине дня. Тоже ЛИШЬ лог, без переписывания.
        ...replyGuard.checkFreeDayTime(joined, { freeDay: sawFreeDay, patientTimes }),
        // Чужое время, приписанное запрошенному мастеру (инцидент 2026-08-10).
        // Мастер, у которого за ход окна ХОТЬ ГДЕ-ТО нашлись, «пустым» не
        // считается: за один ход модель перебирает несколько дат, и пустая
        // выдача на одну из них не делает время на другой выдумкой.
        ...replyGuard.checkStaffAttribution(joined, {
          emptyStaff: [...emptyStaff].filter(n => !availableStaff.has(n)),
          availableStaff: [...availableStaff],
          patientTimes,
        }),
        ...replyGuard.checkStaffNotWorkingClaim(joined, { staffNotWorking }),
        // Свободное время, ничем не подтверждённое в этом ходе (инцидент
        // 2026-09-15, 79775546186): предложила «12:15» из старой переписки,
        // не вызвав ни разу get_available_slots.
        ...replyGuard.checkUnverifiedOffer(joined, { verifiedTimes }),
        // Ложное «занято» (инцидент 2026-09-16, 79774224184): названное пациентом
        // время есть в slots каждой одномастерной выдачи хода, write не падал, а
        // реплика объявляет его занятым. Зеркало checkUnverifiedOffer.
        ...replyGuard.checkFalseUnavailability(joined, {
          freeTimes: writeErrored ? new Set()
            : new Set([...patientTimes].filter(t => singleStaffSlotSets.length
                && singleStaffSlotSets.every(set => set.has(t)))),
        }),
        // Придуманная причина отказа («пока мы вели переписку… заняли») —
        // тот же инцидент, вторая половина.
        ...replyGuard.checkFabricatedUnavailabilityReason(joined),
        // Словесное «занято/расписано/нет окошек» без единого слот-вызова за
        // ход (инцидент 2026-09-19, ход 1) и повтор времени, от которого
        // пациент только что отказался, без нового вызова (ход 6).
        ...replyGuard.checkUnbackedUnavailability(joined, { slotToolCalled: slotToolCalled || freshSlotJournal, writeErrored }),
        // Время сверяется по паре «дата + мастер» с evidence этого хода и свежего
        // журнала (третий живой прогон 2026-09-19: «Татьяна, среда, 10:00» прошло
        // плоскую сверку, потому что 10:00 было у Юлии на понедельник).
        ...offerAttribution.checkOfferAttribution(joined, { evidence: toolCtx.slotEvidence, nowMs, patientTimes }),
        ...replyGuard.checkRejectedRepeat(joined,
          { patientLastText: toolCtx.patientLastText, prevOfferTimes, slotToolCalled }),
        // Лишний вопрос «на какую процедуру» при единственной активной записи
        // и явном намерении её ПЕРЕНЕСТИ (инцидент 2026-09-19, 79096664042):
        // услуга/мастер/record_id уже в блоке «АКТУАЛЬНЫЕ ЗАПИСИ ПАЦИЕНТА».
        ...replyGuard.checkRedundantProcedureQuestion(joined,
          { liveBookings, patientLastText: toolCtx.patientLastText }),
        // «Консультация в подарок» один раз за диалог — только измерение.
        ...replyGuard.checkGiftRepeat(joined,
          { priorHasGift: replyGuard.GIFT_RE.test(priorAssistantText) }),
        // Телеметрия продаж (07.10.2026) — только лог, см. шапку в reply-guard.
        ...(salesTelemetry ? [
          ...replyGuard.checkPriceWithoutNextStep(joined),
          ...replyGuard.checkQuestionInsteadOfOffer(joined,
            { slotToolCalled: slotToolCalled || freshSlotJournal, patientLastText: toolCtx.patientLastText }),
          // Медицинский предвызов (14.10.2026): блок был, ответ мимо — только лог.
          ...replyGuard.checkMedicalKbUsage(joined, {
            // Тот же фильтр, что у рендера блока в system-prompt.js: сверяем
            // ответ с тем, что модель реально видела, а не с сырыми строками
            // (pickMedicalFragments режет время/суммы ДО stripEmphasis/среза и
            // не трогает строку-метку «Заголовок»: — набор мог разойтись).
            medicalKbLines: medicalKb
              ? medicalKb.lines.filter(l => typeof l === 'string'
                && !serviceFactMod.hasTime(l) && !replyGuard.PRICE_SUM_RE.test(l))
              : null,
            titles: medicalKb ? medicalKb.titles : [],
            patientText: toolCtx.patientLastText,
          }),
        ] : []),
      ];
      let corrections = 0;
      for (;;) {
        const joined = replies.join('\n');
        const violations = lint(joined, { salesTelemetry: corrections === 0 });
        if (violations.length) {
          logger.warn(`dialog ${dialogKey}: reply-guard${corrections ? ` (после довызова ${corrections})` : ''}: ${JSON.stringify(violations)}`);
        }
        const hard = replyGuard.hardViolations(violations);
        if (!hard.length) break;
        // Never ask the model to rewrite reviewed facts after a failed guard.
        if (consultativeReply) {
          replies.length = 0;
          replies.push(consultativeDialog.offerHelp(consultativeTurn));
          replyReplaced = true;
          break;
        }
        const notWorking = hard.find(v => v.type === 'staff_not_working_claim');
        const fact = notWorking && staffNotWorking.find(item => item.name === notWorking.value);
        if (fact) {
          logger.warn(`dialog ${dialogKey}: «не работает» выдано за «занято» — заменяю ответ фактом графика`);
          replies.length = 0;
          replies.push(schedulePreflight.renderNotWorkingReply(fact.name, fact.nextWorkingDate));
          replyReplaced = true;
          break;
        }
        if (corrections >= MAX_REPLY_CORRECTIONS) {
          const fab = replyGuard.fabricationViolations(hard);
          // Ложное «записала/перенесла/отменила» запасным текстом НЕ прячем: этим
          // ведает falseSuccess ниже (перевод на человека) — подмена текста
          // выключила бы его, а модель, упорно утверждающая запись, которой нет,
          // должна уйти к администратору, а не получить ещё один ход.
          const lies = fab.length && detectFalseClaim(joined, claimProof);
          if (fab.length && !lies) {
            const draft = joined.replace(/\s+/g, ' ').slice(0, 500);
            logger.warn(`dialog ${dialogKey}: после ${corrections} довызовов остались выдумки о времени (${fab.map(v => v.type + ':' + v.value).join(', ')}) — детерминированный запасной текст; погашенный черновик: «${draft}»`);
            replies.length = 0;
            replies.push(replyGuard.SAFE_FALLBACK_TEXT);
            replyReplaced = true;
          } else {
            logger.warn(`dialog ${dialogKey}: после ${corrections} довызовов нарушения остались (${hard.map(v => v.type).join(', ')}) — доставляю как есть`);
          }
          break;
        }
        corrections += 1;
        // Корректирующий довызов без инструментов: убрать выдумку, сохранив смысл.
        try {
          const fix = await provider.createMessage({
            system,
            messages: convo.concat([{ role: 'user', content: buildHardFixPrompt(hard) }]),
            tools: [],
          }, { client: opts.client });
          if (fix.text) { replies.length = 0; replies.push(fix.text); continue; }
          logger.warn(`dialog ${dialogKey}: корректирующий довызов вернул пустой текст — отдаю исходную реплику`);
        } catch (e) {
          logger.warn(`dialog ${dialogKey}: корректирующий довызов не удался (${e.message}) — отдаю исходную реплику`);
        }
        break;
      }
    }

    // Метка времени вырезается из реплик ДЕТЕРМИНИРОВАННО, а не только
    // запрещается промптом: в транскрипте с неё начинается КАЖДАЯ ассистентская
    // реплика, и для модели это сильнейший образец для подражания — она ставит
    // метку и в своём ответе. На исходящей стороне её не ловит ничто (id_leak
    // требует шести цифр подряд, unknown_time — лог-only и при совпадении минуты
    // с текущей молчит), так что пациенту уходило бы «[05.08 09:12] Здравствуйте!».
    // Точка ОДНА и последняя: здесь реплики уже финальны — позади и добивочный
    // вызов, и детерминированное подтверждение записи, и переписывание reply-guard,
    // а впереди только чтение (falseSuccess / REPLY_HAS_TIME) и диспетчер.
    // stripStamp срезает метку лишь в начале строк — обычная реплика проходит байт-в-байт.
    // Порядок с reply-guard намеренный: checkOfferedTimes выше линтует реплику
    // ЕЩЁ С меткой, и напечатанное моделью «[05.08 09:12]» добавит в лог
    // unknown_time. Guard там в режиме лога, а знать, что модель повторяет
    // служебную метку, полезно — тишина здесь была бы потерей сигнала.
    for (let i = 0; i < replies.length; i++) replies[i] = stripStamp(replies[i]);

    // Должность специалиста — один раз за диалог: повтор срезается
    // детерминированно (имя несёт падеж, фраза остаётся грамматичной; правило
    // «ДОЛЖНОСТЬ НАЗЫВАЙ ОДИН РАЗ» промпт выполняет нестабильно —
    // «косметолог-эстетист Юлия» звучало в каждом сообщении подряд).
    // Место — после stripStamp (реплики финальны) и ДО address-guard/приветствия
    // (им наш срез не мешает, а их дописки должностей не содержат).
    {
      const titled = titleDedup.stripRepeatedTitles(replies, priorAssistantText);
      if (titled.stripped.length) {
        logger.info(`dialog ${dialogKey}: повтор должности срезан: ${JSON.stringify(titled.stripped)}`);
        replies.length = 0;
        replies.push(...titled.replies);
      }
    }

    // Адрес клиники — только из статьи базы знаний, прочитанной В ЭТОМ ходе.
    // Инцидент 2026-08-06 (79037504378): после успешной записи Мила дописала
    // «Наш адрес: 2-й Троицкий переулок, 6Ас4» — адрес выдуман, а
    // search_knowledge_base за весь ход не вызывался ни разу (журнал
    // agent_tool_events: только get_available_slots и create_booking).
    // Место — ПОСЛЕ переписывания reply-guard (иначе корректирующий довызов
    // вернул бы адрес обратно) и ДО дописки приветствия (ей чистить нечего).
    {
      const scrubbed = addressGuard.scrubAddresses(replies, { sourceText: kbSourceText });
      if (scrubbed.removed.length) {
        logger.warn(`dialog ${dialogKey}: адрес без источника в базе знаний — вырезано: ${JSON.stringify(scrubbed.removed)}`);
        replies.length = 0;
        replies.push(...scrubbed.replies);
        // Реплика состояла ТОЛЬКО из адреса, а запись при этом оформлена:
        // молчание диспетчер трактует как отказ и уводит на администратора —
        // пациент остался бы без подтверждения уже созданной брони. Отдаём то
        // же детерминированное подтверждение, что и при падении провайдера.
        if (!replies.length && writeSucceeded) replies.push(buildWriteConfirmation(lastWrite));
      }
    }

    // Приветствие в первом сообщении переписки — детерминированно, а не только
    // промптом. Инцидент 2026-08-06 (79165370505): блок «ПЕРВОЕ ОБРАЩЕНИЕ»
    // модель отрабатывает не всегда — на живом пробнике ветка известного
    // пациента с отказом по времени дала приветствие 1 раз из 3 (правило
    // проигрывает соседним «сразу выдавай суть»). Тот же приём, что с блоком
    // актуальных записей: факт бьёт правило.
    // Место — ПОСЛЕ stripStamp и переписывания reply-guard: реплики уже
    // финальны, и наш текст не должен попасть под чужие чистки. Ветка
    // degradedAfterWrite сюда тоже заходит: пациенту, получившему одно лишь
    // детерминированное подтверждение записи, приветствие нужно не меньше.
    if (firstContact && replies.length && !greeting.hasGreeting(replies.join('\n'))) {
      logger.info(`dialog ${dialogKey}: первое обращение без приветствия — дописываю детерминированно`);
      const fixed = greeting.ensureGreeting(replies, {
        givenName: clientGivenName, salonName: opts.salonName,
      });
      replies.length = 0;
      replies.push(...fixed);
    }

    // Представление — отдельный слой поверх приветствия и по ДРУГОМУ признаку.
    // Инцидент 2026-08-10: пациенткам, которым раньше отвечал живой
    // администратор, Мила не представилась — firstContact там false, а писала
    // она им впервые. Дописка стоит ПОСЛЕ ensureGreeting: то приветствие уже
    // содержит представление, и hasIntroduction не даст задвоить.
    if (firstAgentReply && replies.length && !greeting.hasIntroduction(replies.join('\n'))) {
      logger.info(`dialog ${dialogKey}: первая реплика Милы в диалоге без представления — дописываю детерминированно`);
      const fixed = greeting.ensureIntroduction(replies, { salonName: opts.salonName });
      replies.length = 0;
      replies.push(...fixed);
    }

    // Пришло ли новое входящее, пока мы думали?
    const stale = await history.hasIncomingAfter(salonId, dialogKey, watermark);
    if (stale && !sideEffect && attempt < MAX_REGEN) {
      logger.info(`dialog ${dialogKey}: новое сообщение во время прогона — выбрасываю черновик, перегенерация (${attempt + 1})`);
      await evBuffer.flush(false);   // события выброшенной попытки пациент не видел
      continue;
    }

    await state.setWatermark(salonId, dialogKey, watermark);
    // falseSuccess: реплика утверждает, что запись перенесена/отменена/создана, но
    // ни один пишущий инструмент в этом ходе не отработал (модель соврала). Диспетчер
    // по этому сигналу НЕ отправляет ложь, а переводит на человека. Пилот 2026-07-22.
    const allReplies = replies.join('\n');
    // Считается на ФИНАЛЬНОМ тексте: если выше был корректирующий довызов, здесь
    // проверяется уже исправленная реплика (не исправился — перевод как раньше).
    const falseSuccessKind = (!escalated && !writeSucceeded)
      ? detectFalseClaim(allReplies, claimProof) : null;
    const falseSuccess = !!falseSuccessKind;
    // Телеметрия: утверждение, которое без журнала считалось бы ложью, но
    // подтверждено свежим write. Только лог — мерить, как часто срабатывает,
    // и видеть в разборе, какой именно вызов его оправдал.
    if (!falseSuccess && !escalated && !writeSucceeded && journalWrite) {
      const wouldBe = detectFalseClaim(allReplies, { ...claimProof, recentWrite: null });
      if (wouldBe) {
        logger.info(`dialog ${dialogKey}: утверждение о записи (${wouldBe}) подтверждено журналом — ${journalWrite.tool} ${Math.round(journalWrite.ageMs / 1000)}с назад`);
      }
    }
    // price-followthrough.js добавляет только вопрос о записи, если шага нет.
    // Факт остаётся входом модели; после генерации описание не приклеиваем.
    // Место — ПОСЛЕДНЕЕ изменение текста, после reply-guard и falseSuccess:
    // дописка не линтуется (довызов не «исправит» наш текст, времени и сумм в
    // ней нет по построению — allowedTimes она не засевает и hard-типы не
    // задевает), а решение «ложь → к администратору» уже принято по тексту
    // модели. Ход с записью/эскалацией/подменённой кодом репликой или с
    // провалом записи не трогаем: там цена — не главное сообщение.
    if ((cfg.AGENT_PRICE_FOLLOWTHROUGH || cfg.AGENT_CONTEXTUAL_BOOKING_OFFERS) && replies.length && !escalated && !sideEffect && !writeSucceeded
        && !falseSuccess && !phoneRequested && !degradedAfterWrite && !directToolReply && !consultativeReply && !serviceAnswer && !replyReplaced
        && !(bookingErrored && !bookingSucceeded)) {
      const policy = bookingInterest.bookingInterest({
        patientLastText: toolCtx.patientLastText, replyText: replies.join('\n'), conversation, nowMs,
        hasBookings: !!(liveBookingRows && liveBookingRows.length),
        bookingInProgress: slotToolCalled || !!additionalOffer,
        hasServiceEvidence: !!(serviceFact || kbSourceText), stopTopics: opts.stopTopics,
      });
      const deduped = bookingInterest.removeRepeatedOffer(replies, policy);
      if (deduped !== replies) {
        replies.length = 0;
        replies.push(...deduped);
      }
      const pf = cfg.AGENT_PRICE_FOLLOWTHROUGH
        ? priceFollowthrough.applyPriceFollowthrough(replies,
          { patientLastText: toolCtx.patientLastText, serviceFact, nowMs, allowStep: policy.allowStep })
        : { addedFact: false, addedStep: false };
      if (pf.addedFact || pf.addedStep) {
        replies.length = 0;
        replies.push(...pf.replies);
        const what = [pf.addedFact ? `+fact «${serviceFact.title}»` : null, pf.addedStep ? '+step' : null].filter(Boolean).join('/');
        logger.info(`dialog ${dialogKey}: price-followthrough: ${what}`);
      }
      if (cfg.AGENT_CONTEXTUAL_BOOKING_OFFERS) {
        const offered = bookingInterest.applyContextualOffer(replies, policy);
        if (offered !== replies) {
          replies.length = 0;
          replies.push(...offered);
          logger.info('contextual-booking-offer: added');
        }
      }
    }
    // bookingFailed: попытка записи была и НЕ увенчалась успехом. Диспетчер по этому
    // сигналу принудительно переведёт на человека, чтобы клиент не завис на «секундочку».
    const bookingFailed = bookingErrored && !bookingSucceeded;
    // bookingFailRecoverable: провал записи, но модель добросовестно ПЕРЕИГРАЛА —
    // не соврала об успехе, дала связную реплику и либо перепроверила слоты, либо
    // предложила конкретное новое время. Такой ход диспетчер доставляет пациенту
    // БЕЗ перевода на человека (переигровка ограничена одной попыткой на серию —
    // счётчик провалов в диспетчере). Инцидент 2026-07-28: восстановимый провал
    // «время занято» уводил на администратора, хотя достаточно предложить другой слот.
    const bookingFailRecoverable = bookingFailed && !escalated && !falseSuccess
      && replies.some((t) => t && t.trim())
      && (recheckedAfterFail || REPLY_HAS_TIME.test(allReplies));
    // Вердикт delivered поставит диспетчер после отправки. AWAIT ОБЯЗАТЕЛЕН, и
    // снимать его «ради задержки» нельзя: markDelivered — это UPDATE … WHERE
    // turn_id=$1 AND delivered IS NULL, и если вердикт диспетчера обгонит этот
    // INSERT, он не найдёт ни одной строки — все read-события хода навсегда
    // останутся невидимыми для памяти.
    await evBuffer.flush(null);
    // Only trusted message context can mark a completed confirmation. The
    // queue checks again and fails closed if its context read is unavailable.
    const followupStopReason = confirmationBlocked ? 'booking_confirmation_required' : typeof history.followupStopReason === 'function'
      ? await history.followupStopReason(salonId, dialogKey).catch(() => null)
      : (typeof history.conversationComplete === 'function'
        && await history.conversationComplete(salonId, dialogKey).catch(() => false)
        ? 'visit_confirmed' : null);
    const conversationComplete = followupStopReason === 'visit_confirmed';
    return { conversationComplete, followupStopReason, replies, escalated, sideEffect, exhausted, falseSuccess, falseSuccessKind,
      bookingFailed, bookingFailRecoverable, degradedAfterWrite, turnId: evBuffer.turnId,
      additionalProposalId,
      attachments: toolCtx.attachments,
      // Ссылка на прайс салона — диспетчеру, чтобы досылать её пациенту, когда
      // НИ ОДНО фото не ушло (см. price-list.photoFailureText). Живёт рядом с
      // attachments: без них поле бессмысленно.
      priceListUrl: priceIndex && priceIndex.priceListUrl,
      // Нужен диспетчеру, чтобы не заводить ожидание ответа после оформленной
      // записи. sideEffect для этого не годится: он ШИРЕ (включает
      // escalate_to_operator).
      writeSucceeded };
  }

  return { replies: [], escalated: false, sideEffect: false };
}

module.exports = { runDialog, detectFalseClaim, todayMoscow, MAX_ITERS, MAX_REGEN, MAX_IDLE_ITERS };
