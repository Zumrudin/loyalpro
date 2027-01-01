#!/usr/bin/env node
'use strict';

// Sequential live-model replay. Input is private JSON on stdin:
// { turns: ["...", ["batched input", "..."]] }. No transcripts in reports.
// --execute is required. --deliver additionally requires OWNER_TEST_PHONE_FILE,
// QA_MESSENGER and an existing incoming dialog for that owner in the chosen salon.
// --hide-phone reproduces a messenger with no phone/CRM identity.
// Journal mutations are always blocked; this checks the path up to contact collection
// or the final write boundary, never creates a real appointment.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
let phase = 'setup';

function validateInput(data) {
  if (!data || !Array.isArray(data.turns) || !data.turns.length || data.turns.length > 30) throw Error('INVALID_TURNS');
  return data.turns.map(turn => {
    const texts = Array.isArray(turn) ? turn : [turn];
    if (!texts.length || texts.some(t => typeof t !== 'string' || !t.trim() || t.length > 10000)) throw Error('INVALID_TURN');
    return texts;
  });
}

function briefReply(text, staffNames = []) {
  return {
    present: !!text.trim(),
    asksPhone: /номер.*телефон|телефон.*номер/iu.test(text),
    asksName: /как.*обращаться|как.*зовут|(?:Ваше|своё) имя/iu.test(text),
    asksConfirmation: /подтвердите|подтверждаете|записать\?/iu.test(text),
    redundantSameSpecialist: /все записи.*одному|всё.*одного специалиста/iu.test(text),
    maxFullStaffMentions: Math.max(0, ...staffNames.filter(Boolean).map(name => text.split(name).length - 1)),
  };
}

async function main() {
  if (!process.argv.includes('--execute')) throw Error('EXECUTE_REQUIRED');
  const root = path.resolve(process.env.QA_RUNTIME_BACKEND || path.join(__dirname, '..'));
  require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
  const emit = data => process.stdout.write(JSON.stringify(data) + '\n');
  // App and transport loggers may include contact data. Silence only this
  // isolated QA process, before loading any application module.
  const loggerId = require.resolve(path.join(root, 'logger'));
  require.cache[loggerId] = { id: loggerId, filename: loggerId, loaded: true,
    exports: { createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) } };
  console.log = console.warn = console.error = () => {};
  const app = p => require(path.join(root, p));
  const deliver = process.argv.includes('--deliver');
  const hidden = process.argv.includes('--hide-phone');
  const phone = process.env.OWNER_TEST_PHONE_FILE
    ? fs.readFileSync(process.env.OWNER_TEST_PHONE_FILE, 'utf8').trim().replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7') : '';
  if ((deliver || !hidden) && !/^7\d{10}$/.test(phone)) throw Error('OWNER_PHONE_REQUIRED');
  const salonId = Number(process.env.QA_SALON_ID || 1);
  if (!Number.isSafeInteger(salonId) || salonId <= 0) throw Error('SALON_REQUIRED');
  const channel = process.env.QA_MESSENGER || 'tdlib';
  if (!['tdlib', 'max', 'whatsapp'].includes(channel)) throw Error('INVALID_CHANNEL');
  if (deliver && !process.env.QA_MESSENGER) throw Error('DELIVERY_CHANNEL_REQUIRED');
  let raw = '';
  for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 300000) throw Error('INPUT_TOO_LARGE'); }
  const data = JSON.parse(raw);
  const turns = validateInput(data);
  const seed = data.seedMessages || [];
  if (!Array.isArray(seed) || seed.length > 60 || seed.some(m => !m || !['user', 'assistant'].includes(m.role)
      || typeof m.content !== 'string' || m.content.length > 10000)) throw Error('INVALID_SEED');
  raw = '';
  const { db, pool } = app('db');
  try {
    let meta = null;
    if (deliver) {
      const recipient = await db.one(`SELECT chat_id FROM chatpush_messages
        WHERE salon_id=$1 AND channel=$2 AND direction='incoming'
          AND regexp_replace(phone,'[^0-9]','','g')=$3
        ORDER BY msg_ts DESC,id DESC LIMIT 1`, [salonId, channel, phone]);
      if (!recipient || (channel !== 'whatsapp' && !recipient.chat_id)) throw Error('OWNER_DIALOG_NOT_FOUND');
      meta = { salonId, channel, phone, chatId: recipient.chat_id };
    }
    const config = app('config');
    const registry = app('services/agent/tools');
    const base = config.AGENT_CATALOG_IN_PROMPT ? registry.catalogMode : registry;
    const orchestrator = app('services/agent/orchestrator');
    const providers = app('services/agent/providers');
    const relay = app('services/agent/providers/codex-relay');
    let routing;
    const routeOverride = process.env.QA_MODEL_ROUTE;
    if (routeOverride && !['gpt', 'claude', 'polza'].includes(routeOverride)) throw Error('INVALID_MODEL_ROUTE');
    const provider = app('services/agent/providers/resilient').createProvider({ salonId,
      store: { get: async () => routing || (routing = routeOverride ? { active: routeOverride, revision: '0' }
        : await app('services/agent/model-routing').getStore().get(salonId)),
        transition: async (_sid, before, active) => (routing = { ...before, active }), outcome: async () => {} },
      providers: { gpt: relay, claude: relay.createProvider({ engine: 'claude' }), polza: providers.polza },
      legacy: providers.getProvider() });
    const runId = `consent-qa-${randomUUID()}`;
    const messages = seed.map(m => ({ role: m.role, content: m.content })), journal = [], report = { seededMessages: seed.length, runId, hiddenPhone: hidden, delivery: deliver, modelRoute: routeOverride || 'configured', turns: [] };
    const staffNames = new Set();
    let calls = [], writeBoundary = false, modelCalls = 0;
    const blocked = async () => { writeBoundary = true; return { error: 'QA_WRITE_BOUNDARY', invalid_args: true }; };
    // Real create_booking validates identity/consent/slots. Its only actual
    // booking service is replaced at the last boundary in this child process.
    const booking = app('services/agent/booking');
    booking.createBookingRecord = blocked;
    booking.createBookingRecords = blocked;
    const readTools = new Set(['list_services', 'list_staff', 'get_service_masters', 'get_available_slots',
      'get_available_dates', 'get_sequential_slots', 'get_parallel_slots', 'search_knowledge_base']);
    const handlers = Object.fromEntries(Object.entries(base.handlers).map(([name, handler]) => [name, async (sid, input, ctx) => {
      if (sid !== salonId || (input.client_phone && String(input.client_phone).replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7') !== phone)) throw Error('OWNER_SCOPE');
      let result;
      if (name === 'book_chain') result = await app('services/agent/tools/book-chain').run(sid, input, ctx,
        { saveCreates: blocked, saveMoves: blocked, modifyServices: blocked, rescheduleBooking: blocked });
      else if (name === 'create_booking' || readTools.has(name)) result = await handler(sid, input, ctx);
      else result = { error: 'QA_OPERATION_NOT_ALLOWED', invalid_args: true };
      for (const variant of result?.variants || []) for (const start of variant.starts || []) {
        for (const link of start.chain || []) if (link.staff_name) staffNames.add(link.staff_name);
      }
      calls.push({ tool: name, error: !!result?.error, needsPhone: !!result?.needs_phone,
        needsName: !!result?.needs_name, needsConfirmation: !!result?.needs_confirmation,
        patientConfirmed: input.patient_confirmed === true });
      return result;
    }]));
    const history = {
      loadTranscript: async () => ({ messages: messages.map(m => ({ ...m })), watermark: messages.length }),
      hasIncomingAfter: async () => false,
      hasEverAnswered: async () => messages.some(m => m.role === 'assistant'),
      hasAgentEverWritten: async () => messages.some(m => m.role === 'assistant'),
      lastOutgoing: async () => null, lastOutgoingAuthor: async () => 'agent', followupStopReason: async () => null,
    };
    const toolEvents = {
      loadRecent: async () => journal.map(r => ({ ...r, age_ms: Date.now() - r.at })),
      createBuffer: () => {
        const rows = []; let flushed = false;
        return { turnId: randomUUID(), push: (tool, input, result, is_error) => rows.push({ tool, input, result, is_error, at: Date.now() }),
          flush: async delivered => { if (!flushed) { journal.push(...rows.map(r => ({ ...r, delivered: delivered !== false }))); flushed = true; } } };
      },
    };
    for (const [i, texts] of turns.entries()) {
      phase = `turn_${i + 1}`;
      emit({ stage: 'turn_started', turn: i + 1 });
      for (const content of texts) messages.push({ role: 'user', content });
      calls = [];
      const out = await orchestrator.runDialog(salonId, runId, {
        ctx: { phone: hidden ? null : phone, channel }, deps: {
          provider: { toolResultMessages: (...args) => provider.toolResultMessages(...args),
            createMessage: async (...args) => { if (++modelCalls > 120) throw Error('MODEL_LIMIT'); return provider.createMessage(...args); } },
          registry: { schemas: base.schemas, handlers }, history, toolEvents,
          state: { getOrCreate: async () => ({ status: 'bot' }), setWatermark: async () => {} },
        },
      });
      const answer = (out.replies || []).join('\n');
      const summary = { turn: i + 1, ...briefReply(answer, [...staffNames]), tools: calls,
        writeBoundary, writeSucceeded: !!out.writeSucceeded, escalated: !!out.escalated };
      if (out.writeSucceeded) throw Error('UNEXPECTED_WRITE_SUCCESS');
      // A blocked CRM write is the end of this test, not a real failure to be
      // sent to the owner as though their appointment had failed.
      if (deliver && answer && !writeBoundary) {
        const receipt = await app('services/agent/dispatcher').defaultSend(meta,
          `Тест Милы, шаг ${i + 1}.\n\n${texts.join('\n')}\n\n${answer}`);
        summary.deliveryAccepted = receipt?.id != null;
        if (!summary.deliveryAccepted) throw Error('DELIVERY_NOT_ACCEPTED');
      }
      if (!writeBoundary) for (const content of out.replies || []) messages.push({ role: 'assistant', content });
      report.turns.push(summary);
      emit(summary);
      if (writeBoundary || out.escalated) break;
    }
    const reportPath = process.env.QA_REPORT_FILE || `/tmp/${runId}.json`;
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
    emit({ stage: 'complete', turns: report.turns.length, requestedTurns: turns.length, reportPath, modelCalls });
  } finally { await pool.end(); }
}

if (require.main === module) main().then(() => process.exit(0)).catch(e => {
  process.stdout.write(JSON.stringify({ error: /^[A-Z_]+$/.test(e.message || '') ? e.message : 'LIVE_REPLAY_FAILED', phase,
    errorType: e.name, errorCode: /^[A-Z0-9_]+$/.test(e.code || '') ? e.code : undefined,
    categories: ['timeout', 'relay', 'codex', 'database', 'provider', 'budget', 'quota', 'readonly'].filter(k => String(e.message).toLowerCase().includes(k)) }) + '\n');
  process.exit(1);
});
module.exports = { validateInput, briefReply };
