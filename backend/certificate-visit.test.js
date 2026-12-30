'use strict';

jest.mock('./config', () => ({ JWT_SECRET: 'synthetic-journal-secret', JOURNAL_ACCOUNT_PAYMENTS_ENABLED: true }));
jest.mock('./db', () => ({ db: { any: jest.fn(), oneOrNone: jest.fn() } }));
jest.mock('./services/certificates', () => ({ redeem: jest.fn(), undo: jest.fn() }));
jest.mock('./services/journal/sources', () => ({ forSalon: jest.fn(async () => ({kind: 'local'})) }));
jest.mock('./services/journal/reference-cache', () => ({ getReference: jest.fn(async () => []), getBonusPercent: jest.fn(async () => null) }));
jest.mock('./services/certificate-access', () => ({ getCertificateAccess: jest.fn() }));

const { db } = require('./db');
const store = require('./services/certificates');
const { getCertificateAccess } = require('./services/certificate-access');
const certificate = require('./services/certificate-visit');
const local = require('./services/journal/payments-local');
const sessions = require('./services/journal/sessions');
const access = require('./services/journal/access');

const rights = { viewCertificates: true, redeemCertificate: true, redeemCertificateWithoutCode: true, undoCertificate: true };
const certificateRow = {
  id: 21, owner_client_id: null, balance: 600, refunded: false,
  type_snapshot: { title: 'Подарок', singleUse: true }, sold_at: new Date('2029-01-03T00:00:00Z'), expires_on: '2029-02-01',
};
const ctx = {
  recordId: 10, record: { datetime: '2029-01-07T10:00:00+03:00', attendance: 1,
    services: [{ id: 1, title: 'Услуга', cost: 800, first_cost: 1000, discount: 20 }] },
  certificateUses: [], accounts: [{ id: 1, title: 'Касса' }],
};
const user = { salonId: 3, userId: 7, role: 'owner' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: Date.parse('2029-01-05T00:00:00Z') });
  db.any.mockResolvedValue([certificateRow]);
  db.oneOrNone.mockResolvedValue(certificateRow);
  getCertificateAccess.mockResolvedValue(rights);
});
afterEach(() => jest.useRealTimers());

async function selected(context = ctx, amount = 400) {
  const { certificates: [card] } = await certificate.lookup(3, 7, rights, context, 800, { code: 'TEST01' });
  return { selectionToken: card.selectionToken, amount, confirmForfeit: true };
}

test('look up by code, return only display fields and keep the selection token after phone redaction', async () => {
  const result = await certificate.lookup(3, 7, rights, ctx, 550.99, { code: 'test01' });
  expect(result.certificates[0]).toMatchObject({ id: 21, available: 550, balance: 600, requiresForfeitConfirmation: true });
  expect(JSON.stringify(result)).not.toContain('TEST01');
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND code=$2 AND owner_client_id IS NULL'), [3, 'TEST01']);
  expect(access.present(result, 'admin_cashier', { viewPhone: false }).certificates).toEqual(result.certificates);
});

test('visit lookup requires a code even with the legacy permission', async () => {
  await expect(certificate.lookup(3, 7, { ...rights, redeemCertificate: false }, ctx, 800, {code:'TEST01'}))
    .rejects.toMatchObject({ status: 403 });
  for (const input of [{}, { id: 21 }, { id: 21, code: 'TEST01' }]) {
    await expect(certificate.lookup(3, 7, rights, ctx, 800, input)).rejects.toMatchObject({ status: 400 });
  }
  expect(db.any).not.toHaveBeenCalled();
  expect(certificate.accessOf(rights, 10).lookupByOwner).toBe(false);
  db.any.mockResolvedValueOnce([{...certificateRow,owner_client_id:55}]);
  await expect(certificate.lookup(3, 7, rights, ctx, 800, { code: 'TEST01' })).resolves.toEqual({ certificates: [] });
});

test.each(['2029-02-01T22:00:00Z', '2029-01-02T23:59:59Z'])('date %s falls outside validity in Moscow', async datetime => {
  const invalid = { ...ctx, record: { ...ctx.record, datetime } };
  await expect(certificate.lookup(3, 7, rights, invalid, 800, { code: 'TEST01' })).resolves.toEqual({ certificates: [] });
});

test('selection expires and is bound to the tenant, actor, visit, prices and current balance', async () => {
  const item = await selected();
  const changed = { status: 409, code: 'certificate_changed' };
  const otherPrice = { ...ctx, record: { ...ctx.record, services: [{ id: 1, cost: 799 }] } };
  for (const [salon, actor, context] of [[4, 7, ctx], [3, 8, ctx], [3, 7, { ...ctx, recordId: 11 }], [3, 7, otherPrice]]) {
    await expect(certificate.preview(salon, actor, rights, context, 800, [item])).rejects.toMatchObject(changed);
  }
  db.oneOrNone.mockResolvedValueOnce({ ...certificateRow, balance: 590 });
  await expect(certificate.preview(3, 7, rights, ctx, 800, [item])).rejects.toMatchObject(changed);
  await expect(certificate.preview(3, 7, rights, ctx, 800, [item, item])).rejects.toMatchObject(changed);
  await expect(certificate.preview(3, 7, rights, ctx, 800, [item], [], 399.99)).rejects.toMatchObject(changed);
  await expect(certificate.preview(3, 7, rights, ctx, 800, [{ ...item, confirmForfeit: false }]))
    .rejects.toMatchObject({ code: 'certificate_forfeit' });
  jest.advanceTimersByTime(600_000);
  await expect(certificate.preview(3, 7, rights, ctx, 800, [item])).rejects.toMatchObject(changed);
});

test('apply and undo use immutable linked events and the supplied transaction', async () => {
  const item = await selected();
  const plan = await certificate.preview(3, 7, rights, ctx, 800, [item]);
  const steps = [{ kind: 'certificate', opId: '11111111-2222-4333-8444-555555555555' }];
  const client = { query: jest.fn(async (sql, args) => {
    if (sql.includes('FOR UPDATE')) return { rows: [certificateRow] };
    if (sql.includes('FROM gift_certificate_events')) return { rows: [{ id: args[2] === steps[0].opId && steps[0].kind === 'certificate' ? '90' : '91' }] };
    return { rowCount: 1, rows: [] };
  }) };
  await certificate.commit(client, 3, 7, 10, 4, plan, steps, user);
  expect(store.redeem).toHaveBeenCalledWith(client, 3, 7, { id: 21, amount: 400, requestId: steps[0].opId,
    allowWithoutCode: true, confirmForfeit: true, visit: true });
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO gift_certificate_visit_uses'), [3, 10, 21, '90', 4, null]);
  const paid = { ...ctx, certificateUses: [{ id: 21, eventId: '90', amount: 400, title: 'Подарок' }] };
  expect(local.localOptions(paid)).toMatchObject({ due: 400, summary: { total: 800, paidConfirmed: 400 }, methods: [{ limit: 400 }] });
  expect(local.localOptions({ ...paid, queued: [{ kind: 'pay', method: 'account', amount: 400 }] }).due).toBe(0);
  const undo = { eventId: '90', reason: 'Коррекция оплаты' };
  await expect(certificate.preview(3, 7, rights, ctx, 800, [], [undo])).rejects.toMatchObject({ status: 409 });
  const removal = await certificate.preview(3, 7, rights, paid, 400, [], [undo]);
  steps[0].kind = 'undo_certificate';
  await certificate.commit(client, 3, 7, 10, 5, removal, steps, user);
  expect(store.undo).toHaveBeenCalledWith(client, 3, 7, expect.objectContaining({ id: 21, eventId: '90', visit: true }));
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('source_event_id IS NOT DISTINCT FROM'),
    [3, 21, steps[0].opId, 'undo', '90']);
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('SET undo_event_id=$4'), [3, 10, '90', '91', 21]);
  expect(local.localOptions(ctx).due).toBe(800);
});

test('a session rejects structural changes and strips unexpected certificate selection fields', async () => {
  const item = await selected();
  const payload = { sessionId: '11111111-2222-4333-8444-555555555555', recordId: 10, certificates: [{ ...item, code: 'TEST01' }] };
  expect(sessions.parseSession(payload).certificates).toEqual([item]);
  expect(() => sessions.parseSession({ ...payload, status: 'cancel' })).toThrow();
  expect(() => sessions.parseSession({ ...payload, recordId: -10 })).toThrow();
});

test('restricted types match tenant catalog IDs to local and external visit lines and ignore free lines', async () => {
  const restricted = { ...certificateRow, type_snapshot: { ...certificateRow.type_snapshot, serviceIds: [11, 12] } };
  const mapping = [{ id: 11, record_service_id: '564' }, { id: 12, record_service_id: '-12' }];
  const services = [{ id: 564, cost: 400 }, { id: -12, cost: 400 }, { id: 999, first_cost: 60, cost: 0 }];
  const context = { ...ctx, record: { ...ctx.record, services } };
  db.any.mockResolvedValueOnce([restricted]).mockResolvedValueOnce(mapping);
  const { certificates: [card] } = await certificate.lookup(3, 7, rights, context, 800, { code: 'TEST01' });
  expect(card).toMatchObject({ restricted: true, available: 600 });
  expect(db.any).toHaveBeenLastCalledWith(expect.stringContaining('c.yclients_company_id::text=s.yclients_company_id::text'), [3, [11, 12]]);
  db.oneOrNone.mockResolvedValue(restricted);
  db.any.mockResolvedValueOnce(mapping);
  const item = { selectionToken: card.selectionToken, amount: 600, confirmForfeit: false };
  const plan = await certificate.preview(3, 7, rights, context, 800, [item]);
  expect(plan.applied[0].restricted).toBe(true);
  for (const extra of [{ id: 999, cost: 100 }, { id: 999, cost: 0, abonementTitle: 'Абонемент' }]) {
    const changed = { ...context, record: { ...context.record, services: [...services, extra] } };
    db.any.mockResolvedValueOnce([restricted]).mockResolvedValueOnce(mapping);
    await expect(certificate.lookup(3, 7, rights, changed, 800, { code: 'TEST01' })).resolves.toEqual({ certificates: [] });
  }
  const client = { query: jest.fn(async sql => {
    if (sql.includes('FOR UPDATE')) return { rows: [restricted] };
    if (sql.includes('service_catalog')) return { rows: [mapping[0]] };
    return { rows: [] };
  }) };
  await expect(certificate.commit(client, 3, 7, 10, 4, plan, [{ kind: 'certificate' }], user))
    .rejects.toMatchObject({ status: 409, code: 'certificate_changed' });
  expect(store.redeem).not.toHaveBeenCalled();
});

function paidVisitMocks({ attendance = 0, paid = true } = {}) {
  const row = { id: 10, ...ctx.record, attendance, staff_id: 1 };
  db.oneOrNone.mockImplementation(async sql => {
    if (sql.includes('FROM salons')) return { id: 3 };
    if (sql.includes('FROM records')) return { raw_payload: row };
    if (sql.includes('FROM journal_outbox')) return { id: 6, status: 'done', yclients_record_id: 10,
      overlay: { kind: 'create', date: '2029-01-07', time: '10:00', staffId: 1, duration: 30, services: row.services } };
    return null;
  });
  db.any.mockImplementation(async sql => paid && sql.includes('gift_certificate_visit_uses')
    ? [{ id: 21, eventId: '90', amount: 400, title: 'Подарок', restricted: true }] : []);
}

test.each([10, -6])('certificate blocks client, service, move, cancel and delete changes for record %d', async recordId => {
  paidVisitMocks();
  const base = { sessionId: '11111111-2222-4333-8444-555555555555', recordId };
  const operations = [
    { edit: { client: { name: 'Тестовый клиент', phone: '00000000000' } } },
    { edit: { lines: [{ serviceId: 1, quantity: 1, unitPrice: 300, discount: 0 }] } },
    { edit: { attendance: -1 } },
    { move: { date: '2029-01-08', time: '11:00', staffId: 2 } },
    { status: 'cancel' },
    { status: 'delete' },
  ];
  for (const operation of operations) {
    await expect(sessions.validate(3, sessions.parseSession({ ...base, ...operation })))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/оплаты/) });
  }
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('gift_certificate_visit_uses'), [3, 10]);
});

test('a later abonement cannot be applied around the service restrictions', async () => {
  paidVisitMocks();
  const session = sessions.parseSession({ sessionId: '11111111-2222-4333-8444-555555555555', recordId: 10,
    abonements: [{ passId: 12, serviceId: 3, version: 'a'.repeat(64) }] });
  await expect(sessions.validate(3, session, { redeemAbonement: true }))
    .rejects.toMatchObject({ status: 409, code: 'certificate_services' });
});

test('a restricted certificate and a newly selected abonement cannot be saved together', async () => {
  paidVisitMocks({ paid: false });
  const record = await local.loadContext(3, 10);
  const restricted = { ...certificateRow, type_snapshot: { ...certificateRow.type_snapshot, serviceIds: [11] } };
  const mapping = [{ id: 11, record_service_id: '1' }];
  db.any.mockResolvedValueOnce([restricted]).mockResolvedValueOnce(mapping);
  const item = await selected(record);
  const byTable = db.oneOrNone.getMockImplementation();
  db.oneOrNone.mockImplementation(async (sql, args) => sql.includes('gift_certificates') ? restricted : byTable(sql, args));
  db.any.mockImplementation(async sql => sql.includes('service_catalog') ? mapping : []);
  const passes = require('./services/abonements/visit');
  const preview = jest.spyOn(passes, 'preview').mockResolvedValue({
    applied: [{ passId: 12 }], services: ctx.record.services,
  });
  const session = sessions.parseSession({ sessionId: '11111111-2222-4333-8444-555555555555', recordId: 10,
    certificates: [item], abonements: [{ passId: 12, serviceId: 3, version: 'a'.repeat(64) }] });
  try {
    await expect(sessions.validate(3, session, { ...rights, certificateActor: 7, redeemAbonement: true }))
      .rejects.toMatchObject({ status: 409, code: 'certificate_services' });
  } finally {
    preview.mockRestore();
  }
});

test('an externally cancelled visit permits a standalone certificate reversal', async () => {
  paidVisitMocks({ attendance: -1 });
  const common = { sessionId: '11111111-2222-4333-8444-555555555555', recordId: 10,
    removeCertificates: [{ eventId: '90', reason: 'Запись отменена' }] };
  const { steps } = await sessions.validate(3, sessions.parseSession(common), rights);
  expect(steps).toMatchObject([{ kind: 'undo_certificate', params: { id: 21, eventId: '90' } }]);
  const mixed = sessions.parseSession({ ...common, payments: [{ method: 'account', methodId: 1, amount: 400 }] });
  await expect(sessions.validate(3, mixed, rights)).rejects.toMatchObject({ status: 409 });
});

test('visit links the server-resolved salon client only on commit and rejects a changed client', async () => {
  const visit = { ...ctx, record: { ...ctx.record, client: { id: 17 } } };
  db.any.mockResolvedValueOnce([{ id: 42 }]);
  const item = await selected(visit);
  expect(db.any).toHaveBeenCalledWith(expect.stringContaining('clients WHERE salon_id=$1'), [3, null, 17]);
  db.any.mockResolvedValueOnce([{ id: 42 }]);
  const plan = await certificate.preview(3, 7, rights, visit, 800, [item]);
  const steps = [{ kind: 'certificate', opId: '11111111-2222-4333-8444-555555555555' }];
  let resolved = 43;
  const client = { query: jest.fn(async sql => {
    if (sql.includes('FROM clients')) return { rows: [{ id: resolved }] };
    if (sql.includes('FOR UPDATE')) return { rows: [certificateRow] };
    if (sql.includes('FROM gift_certificate_events')) return { rows: [{ id: '90' }] };
    return { rows: [] };
  }) };
  await expect(certificate.commit(client, 3, 7, 10, 4, plan, steps, user)).rejects.toMatchObject({ status: 409 });
  expect(store.redeem).not.toHaveBeenCalled();
  resolved = 42;
  await certificate.commit(client, 3, 7, 10, 4, plan, steps, user);
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('outbox_id, client_id)'), [3, 10, 21, '90', 4, 42]);
});

test('all nonempty combinations of certificate, bonuses, cash and card share one visit balance', async () => {
  const visit = { ...ctx, accounts: [{ id: 1, type_slug: 'cash' }, { id: 2, type_slug: 'cashless' }],
    card: { id: 3, balance: 500 }, bonusPercent: 10, ledger: [], queued: [] };
  const item = await selected(visit, 400);
  const load = jest.spyOn(local, 'loadContext').mockResolvedValue(visit);
  db.oneOrNone.mockImplementation(async sql => sql.includes('gift_certificates') ? certificateRow : { id: 3 });
  const validate = (payments, withCertificate) => sessions.validate(3, sessions.parseSession({
    recordId: 10, sessionId: '11111111-2222-4333-8444-555555555555', payments,
    ...(withCertificate ? { certificates: [item] } : {}),
  }), { ...rights, certificateActor: 7 });
  const parts = [{ method: 'account', methodId: 1, amount: 120.01 },
    { method: 'account', methodId: 2, amount: 199.99 },
    { method: 'loyalty_card', methodId: 3, amount: 80 }];
  try {
    for (let mask = 1; mask < 16; mask++) {
      const payments = parts.filter((_, i) => mask & (1 << i));
      const result = await validate(payments, mask & 8);
      const paid = payments.reduce((sum, p) => sum + Math.round(p.amount * 100), mask & 8 ? 40000 : 0);
      expect(result.options.due).toBe((80000 - paid) / 100);
      expect(result.steps.filter(s => s.kind === 'pay')).toHaveLength(payments.length);
      expect(result.steps.filter(s => s.kind === 'certificate')).toHaveLength(mask & 8 ? 1 : 0);
    }
    await expect(validate([...parts, { ...parts[0], amount: 0.01 }], true)).rejects.toMatchObject({ status: 409 });
    await expect(validate([{ ...parts[2], amount: 80.01 }], true)).rejects.toMatchObject({ status: 409 });
  } finally { load.mockRestore(); }
});
