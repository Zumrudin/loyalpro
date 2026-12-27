'use strict';

jest.mock('./db', () => {
  const client = { query: jest.fn(async () => ({ rows: [] })), release: jest.fn() };
  return {
    pool: { connect: jest.fn(async () => client), query: jest.fn(async () => ({ rows: [] })) },
    __client: client,
  };
});
jest.mock('./logger', () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock('./services/yclients-booking', () => ({ ycCreateRecord: jest.fn() }));
jest.mock('./services/yclients-records', () => ({ ycGetRecord: jest.fn() }));
jest.mock('./services/paper-folders', () => ({ safely: jest.fn() }));

const dbMod = require('./db');
const client = dbMod.__client;
const { ycCreateRecord } = require('./services/yclients-booking');
const { ycGetRecord } = require('./services/yclients-records');
const booking = require('./services/agent/booking');

function programClient({ prior = null, released = 1, salon = { id: 1, yclients_company_id: 100 } } = {}) {
  client.query.mockImplementation(async (sql) => {
    if (/UPDATE agent_events SET idempotency_key/i.test(sql)) return { rowCount: released };
    if (/INSERT INTO agent_events/i.test(sql)) return { rows: [{ id: 8 }] };
    if (/FROM agent_events/i.test(sql)) return { rows: prior ? [{ kind: 'booking_created', ...prior }] : [] };
    if (/FROM salons/i.test(sql)) return { rows: salon ? [salon] : [] };
    return { rows: [] };
  });
}

beforeEach(() => { jest.clearAllMocks(); dbMod.pool.query.mockResolvedValue({ rowCount: 1 }); });

describe('приватность диагностики бронирования', () => {
  const logger = require('./logger').createLogger('AgentBooking');
  const draft = { dialogKey: 'MARK-dialog', clientPhone: 'MARK-contact', clientName: 'MARK-name',
    staffYcId: 55, serviceYcId: 7, datetime: '2026-08-05T12:00:00+03:00' };

  test.each(['crm', 'local'])('booking_failed сохраняет только код и ключ для сверки (%s)', async source => {
    programClient();
    const error = new Error('MARK-error');
    if (source === 'crm') ycCreateRecord.mockRejectedValueOnce(error);
    else client.query.mockRejectedValueOnce(error);
    expect(await booking.createBookingRecord(1, draft)).toMatchObject({ created: false });
    expect(dbMod.pool.query).toHaveBeenCalledWith(expect.stringContaining("'booking_failed'"),
      [1, draft.dialogKey, expect.any(String)]);
    const payload = JSON.parse(dbMod.pool.query.mock.calls[0][1][2]);
    expect(payload).toEqual({ reason: source === 'crm' ? 'crm_create_error' : 'local_booking_error',
      intent_key: booking.buildIdempotencyKey(draft) });
    dbMod.pool.query.mockResolvedValueOnce({ rows: [{ n: 2 }] });
    expect(await booking.countBookingFailuresSinceSuccess(1, draft.dialogKey)).toBe(2);
    expect(dbMod.pool.query).toHaveBeenLastCalledWith(expect.stringContaining("kind = 'booking_failed'"),
      [1, draft.dialogKey]);
  });

  test('если прежний ключ уже изменился, новая запись не создаётся', async () => {
    programClient({ prior: { id: 5, payload: { record_id: 999 } }, released: 0 });
    ycGetRecord.mockResolvedValueOnce({ id: 999, attendance: -1 });
    expect(await booking.createBookingRecord(1, draft)).toMatchObject({ created: false, error: expect.any(String) });
    expect(ycCreateRecord).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  });

  test.each(['unavailable', 'cancelled'])('проверка предыдущей записи не раскрывает данные (%s)', async status => {
    programClient({ prior: { id: 5, payload: { record_id: 999 } } });
    if (status === 'unavailable') ycGetRecord.mockRejectedValueOnce(new Error('MARK-error'));
    else {
      ycGetRecord.mockResolvedValueOnce({ id: 999, attendance: -1 });
      ycCreateRecord.mockResolvedValueOnce({ id: 999 });
    }
    await booking.createBookingRecord(1, draft);
    expect(status === 'unavailable' ? logger.warn : logger.info).toHaveBeenCalled();
    if (status === 'cancelled') {
      expect(client.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE agent_events SET idempotency_key = NULL\s+WHERE id = \$1 AND salon_id = \$2 AND idempotency_key = \$3/),
        [5, 1, booking.buildIdempotencyKey(draft)]);
    }
    for (const log of Object.values(logger)) expect(JSON.stringify(log.mock.calls)).not.toContain('MARK-');
  });
});
