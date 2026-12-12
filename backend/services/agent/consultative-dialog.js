'use strict';

const { detectPromptScenarios, SCENARIOS } = require('./prompt-scenarios');
const { detectRedFlag, wantsMedicalKb } = require('./medical-kb');
const { isPureClosing } = require('./closing');
const { hasBookingInvitation } = require('./booking-interest');
const { DEFAULT_GAP_HOURS } = require('./session-gap');
const { stripStamp } = require('./transcript-time');

const DISCOVERY = 'Что Вы хотели бы изменить или какие варианты хотите сравнить?';
const PRIORITY_QUESTION = 'Что для Вас важнее при выборе: стоимость или длительность визита?';
const MISSING = {
  price: 'Точную цену подскажет администратор.',
  duration: 'Сколько времени займёт визит, подскажет администратор.',
};
const BACK_TO_STANDARD_FLOW = /(?:не\s+(?:надо|хочу|нужно|пишите|предлагайте|интересует|записывайте)|нет,?\s+спасибо|без\s+записи|запис[ьи]|записат|перезапис|хочу\s+на\s+при[её]м|перенес|отмен|передумал|до\s+свидания)/iu;
const BROAD_CHOICE = /^(?:(?:здравствуйте|добрый день)[,.! ]+)?(?:помогите (?:мне )?(?:выбрать|подобрать)(?: процедуру)?|не знаю,? (?:что|какую процедуру) выбрать|что (?:мне )?(?:выбрать|посоветуете)|посоветуйте процедуру)[?!. ,]*$/iu;
const PRICE = /(?<!\p{L})(?:цен(?:[ауые]|ой)|стоимост\p{L}*|бюджет\p{L}*)(?!\p{L})/iu;
const DURATION = /(?<!\p{L})(?:длительност\p{L}*|продолжительност\p{L}*|длится|занимает)(?!\p{L})/iu;
const NEEDS_CRITERION = /не знаю,? (?:как (?:их )?сравнить|по (?:чему|каким (?:признакам|критериям)) (?:выбрать|сравнить))/iu;
const EXPRESSED_GOAL = /^(?:(?:я|мне) )?(?:хочу|хотел[аи]? бы|хотелось бы|интересует|беспокоит|важно) (?!задать|спросить|уточнить|узнать|поговорить|перейти|сменить|другой вопрос)/iu;
// Only a self-contained preference can inherit the previous subject.
const PRIORITY_ONLY = /^(?:(?:для меня|мне)\s+)?(?:(?:важн(?:а|ее|о)|интересует)\s+)?(?:цена|стоимость|бюджет|длительность|продолжительность)(?:\s+(?:процедуры|визита))?[.?! ]*$/iu;

function mentionsStopTopic(text, stopTopics) {
  const lower = text.toLowerCase();
  return stopTopics.some(topic => String(topic || '').toLowerCase().split(/[:,;]/u)
    .some(part => part.trim() && lower.includes(part.trim())));
}

function hasCompetingIntent(text, stopTopics) {
  const scenarios = detectPromptScenarios(text);
  return scenarios.some(s => ![SCENARIOS.UNDECIDED, SCENARIOS.GENERAL, SCENARIOS.PRICE].includes(s))
    || BACK_TO_STANDARD_FLOW.test(text) || hasBookingInvitation(text) || !!detectRedFlag(text) || wantsMedicalKb(text)
    || isPureClosing(text) || mentionsStopTopic(text, stopTopics);
}

function recentSensitiveContext(rows, nowMs, stopTopics) {
  return rows.some(row => {
    const age = nowMs - Number(row.msg_ts) * 1000;
    if (row.direction !== 'incoming' || !Number.isFinite(age) || age < -60000 || age >= DEFAULT_GAP_HOURS * 3600000) return false;
    const text = String(row.text || '');
    return detectPromptScenarios(text).includes(SCENARIOS.MEDICAL) || !!detectRedFlag(text) || wantsMedicalKb(text)
      || mentionsStopTopic(text, stopTopics);
  });
}

function previousDiscovery(conversation, nowMs, patient, stopTopics) {
  // A stale row, delayed echo, or unrelated operator question cannot establish
  // which question the patient is answering.
  const [request, question, answer] = conversation.slice(-3);
  if (!request || !question || !answer || request.direction !== 'incoming'
      || question.direction !== 'outgoing' || question.authored_by !== 'agent'
      || answer.direction !== 'incoming' || String(answer.text || '').trim() !== patient) return null;
  let previousTs = 0;
  for (const row of [request, question, answer]) {
    const ts = Number(row.msg_ts) * 1000;
    if (!Number.isFinite(ts) || ts <= 0 || ts < previousTs || ts > nowMs + 60000
        || nowMs - ts >= DEFAULT_GAP_HOURS * 3600000) return null;
    previousTs = ts;
  }
  const asked = String(question.text || '').trim();
  if (![DISCOVERY, PRIORITY_QUESTION].some(q => asked.endsWith(q))) return null;
  const topic = String(request.text || '');
  return hasCompetingIntent(topic, stopTopics) ? null : topic;
}

function getConsultativeTurn({ conversation = [], patientLastText, nowMs = Date.now(), stopTopics = [], matchRequestType }) {
  const text = stripStamp(String(patientLastText || '')).trim();
  if (!text || hasCompetingIntent(text, stopTopics) || recentSensitiveContext(conversation, nowMs, stopTopics)) return null;
  const subject = previousDiscovery(conversation, nowMs, text, stopTopics);
  let requestType = matchRequestType(text);
  const choice = detectPromptScenarios(text).includes(SCENARIOS.UNDECIDED);
  const price = PRICE.test(text);
  const duration = DURATION.test(text);
  const preferenceOnly = text.split(/\s+и\s+/iu).every(part => PRIORITY_ONLY.test(part));
  if (!choice && !subject && !requestType) return null;
  if (!requestType && subject && preferenceOnly) requestType = matchRequestType(subject);
  if (requestType && !subject && !price && !duration && NEEDS_CRITERION.test(text)) {
    return { kind: 'clarify', requestType, aspect: null };
  }
  if (!requestType && !subject && BROAD_CHOICE.test(text)) return { kind: 'clarify', requestType: null, aspect: null };
  // Do not turn an unrelated follow-up question or booking confirmation into
  // a generic lack-of-data message just because it followed discovery.
  if (!requestType && subject && !choice && !preferenceOnly
      && (text.includes('?') || !EXPRESSED_GOAL.test(text))) return null;
  const aspect = price && duration ? 'both' : price ? 'price' : duration ? 'duration' : null;
  return { kind: 'overview', requestType, aspect, previousSubject: preferenceOnly ? subject : null, patientText: text };
}

function offerHelp(turn) {
  if (turn.aspect === 'price') return 'Хотите, я позову администратора, чтобы он подсказал точную цену?';
  if (turn.aspect === 'duration') return 'Хотите, я позову администратора, чтобы он подсказал, сколько времени займёт визит?';
  if (turn.aspect === 'both') return 'Хотите, я позову администратора, чтобы он подсказал цену и длительность визита?';
  if (/(?:более ровный тон|выровнять (?:тон|цвет)) (?:лица|кожи)/iu.test(turn.patientText)
      && !/пятн|пигмент|высыпан|следы|постакне|в целом/iu.test(turn.patientText)) {
    return 'Вас больше беспокоят отдельные пятнышки или хочется выровнять тон лица в целом?';
  }
  return 'Хотите, я позову администратора, чтобы он помог разобраться с выбором процедуры?';
}

function renderConsultativeReply(turn, options = []) {
  if (turn.kind === 'clarify') return turn.requestType ? PRIORITY_QUESTION : DISCOVERY;
  if (!options.length) return offerHelp(turn);
  const attributes = turn.aspect === 'both' ? ['price', 'duration'] : [turn.aspect];
  return options.map(option => {
    const details = [];
    for (const attribute of attributes) {
      const facts = option.facts.filter(fact => !attribute || fact.attribute === attribute);
      if (facts.length) details.push(...facts.map(fact => fact.text));
      else if (MISSING[attribute]) details.push(MISSING[attribute]);
    }
    return `«${option.title}» — ${details.join(' ')}`;
  }).join('\n');
}

module.exports = { getConsultativeTurn, renderConsultativeReply, offerHelp };
