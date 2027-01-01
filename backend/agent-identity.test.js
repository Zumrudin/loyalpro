'use strict';

jest.mock('./db', () => ({ db: { oneOrNone: jest.fn(), any: jest.fn() } }));
jest.mock('./services/journal/booking-client', () => ({ lookup: jest.fn() }));
jest.mock('./services/journal/sources', () => ({ openOutbox: jest.fn() }));

const { db } = require('./db');
const lookup = require('./services/journal/booking-client').lookup;
const sources = require('./services/journal/sources');
const identity = require('./services/agent/identity');
const salonNames = require('./utils/salon-names');

const client = { id: 21, phone: '+70000000000', name: 'Иванова Анна Петровна' };
const fixture = { id: 501, datetime: '2020-06-08T11:40:00+03:00', staff_id: 7, attendance: 1,
  services: [{ id: -10, title: 'Услуга' }] };

beforeEach(() => {
  jest.resetAllMocks();
  salonNames._reset();
  db.any.mockResolvedValue([]);
  lookup.mockResolvedValue({ clients: [client] });
  sources.openOutbox.mockResolvedValue([]);
});

test('scopes the lookup to the salon and resolves only an exact channel phone match', async () => {
  const out = await identity.resolveClient(3, '8 (000) 000-00-00');
  expect(out).toEqual({ ...client, givenName: 'Анна', visits: 0, lastVisitAt: null });
  expect(lookup).toHaveBeenCalledWith(3, '70000000000');
});

test.each(['', '123', '+0123456789', 'тестовый номер'])('rejects invalid input %s before lookup', async input => {
  expect(await identity.resolveLocalClient(3, input)).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
});

test('rejects ambiguous local cards and superseded phone numbers', async () => {
  lookup.mockResolvedValueOnce({ clients: [client, { ...client, id: 22 }] });
  expect(await identity.resolveLocalClient(3, client.phone)).toBeNull();
  lookup.mockResolvedValueOnce({ clients: [{ ...client, phone: '+70000000001' }] });
  expect(await identity.resolveLocalClient(3, client.phone)).toBeNull();
});

test('uses the given name from the local profile when it overrides legacy name data', async () => {
  db.oneOrNone.mockResolvedValue({ yclients_data: { name: 'Мария' }, local_profile: { name: {} } });
  expect((await identity.resolveClient(3, client.phone)).givenName).toBe('Анна');
});

test('still resolves a client when history is unavailable', async () => {
  sources.openOutbox.mockRejectedValue(new Error('fixture outage'));
  expect(await identity.resolveClient(3, client.phone)).toMatchObject({ id: 21, visits: null, lastVisitAt: null });
});

test('counts arrived local visits and excludes assignments changed to a different client', async () => {
  db.any.mockImplementation(async (sql) => sql.includes('FROM records') ? [
    { yclients_record_id: 501, client_id: client.id, status: 'arrived', raw_payload: fixture },
    { yclients_record_id: 502, client_id: client.id, status: 'arrived', raw_payload: { ...fixture, id: 502 } },
    { yclients_record_id: 503, client_id: client.id, status: 'no_show', raw_payload: { ...fixture, id: 503 } },
  ] : []);
  sources.openOutbox.mockResolvedValue([{ id: 91, status: 'queued', yclients_record_id: 502,
    overlay: { kind: 'patch', patch: { client: { localId: 31, phone: client.phone } } } }]);
  expect(await identity.resolveClient(3, client.phone)).toMatchObject({ visits: 1,
    lastVisitAt: new Date('2020-06-08T08:40:00.000Z') });
});

test('finds a legacy integration ID via the verified local card and scoped records', async () => {
  db.oneOrNone.mockResolvedValue({ yclients_client_id: 101 });
  expect(await identity.resolveYclientsClientId(3, client.phone)).toBe(101);
  expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('salon_id=$1 AND client_id=$2'), [3, client.id]);
});

test('a placeholder external client ID cannot bypass local ownership', () => {
  expect(identity.ownsRecord({ client: { id: 0, phone: '+70000000001' } }, client)).toBe(false);
  expect(identity.ownsRecord({ client: { localId: 31, phone: client.phone } }, client)).toBe(false);
});

test('the booking list requests review when two local cards share a number', async () => {
  lookup.mockResolvedValueOnce({clients:[client,{...client,id:22}]});
  const list = require('./services/agent/tools/list-client-bookings');
  expect(await list.run(3, {}, {clientPhone:client.phone})).toMatchObject({bookings:[], review_required:true});
  expect(sources.openOutbox).not.toHaveBeenCalled();
});
