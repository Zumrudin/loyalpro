'use strict';
jest.mock('./services/yclients', () => ({ ycGet: jest.fn(() => { throw new Error('Unexpected external request'); }) }));
const { ycGet } = require('./services/yclients');
const { isVisitCompleted, classifyRecordEvent, handleRecordEvent } = require('./services/care/enroll');

describe('isVisitCompleted', () => {
  test('attendance=1 → визит состоялся', () => {
    expect(isVisitCompleted({ attendance: 1, paid_full: 0 })).toBe(true);
  });
  test('paid_full=1 → визит состоялся (даже при attendance=2)', () => {
    expect(isVisitCompleted({ attendance: 2, paid_full: 1 })).toBe(true);
  });
  test('ожидание/не пришёл/подтвердил без оплаты → нет', () => {
    expect(isVisitCompleted({ attendance: 0, paid_full: 0 })).toBe(false);
    expect(isVisitCompleted({ attendance: -1, paid_full: 0 })).toBe(false);
    expect(isVisitCompleted({ attendance: 2, paid_full: 0 })).toBe(false);
  });
  test('строковые значения из payload', () => {
    expect(isVisitCompleted({ attendance: '1' })).toBe(true);
    expect(isVisitCompleted({ paid_full: '1' })).toBe(true);
  });
  test('пусто → нет', () => {
    expect(isVisitCompleted({})).toBe(false);
    expect(isVisitCompleted(null)).toBe(false);
  });
});

describe('classifyRecordEvent', () => {
  test('payload.status=delete → unenroll, даже если визит выглядит состоявшимся', () => {
    expect(classifyRecordEvent({ attendance: 1, paid_full: 1 }, 'delete')).toBe('unenroll');
  });
  test('data.deleted===true → unenroll', () => {
    expect(classifyRecordEvent({ attendance: 1, deleted: true }, 'update')).toBe('unenroll');
  });
  test('attendance=-1 → unenroll даже без status=delete', () => {
    expect(classifyRecordEvent({ attendance: -1 }, 'update')).toBe('unenroll');
  });
  test('предоплаченный визит с неявкой (paid_full=1, attendance=-1) → unenroll, не enroll', () => {
    expect(classifyRecordEvent({ attendance: -1, paid_full: 1 }, 'update')).toBe('unenroll');
  });
  test('attendance=1 → enroll', () => {
    expect(classifyRecordEvent({ attendance: 1, paid_full: 0 }, 'update')).toBe('enroll');
  });
  test('paid_full=1 → enroll', () => {
    expect(classifyRecordEvent({ attendance: 2, paid_full: 1 }, 'update')).toBe('enroll');
  });
  test('ожидание (attendance=0, paid_full=0) → ignore', () => {
    expect(classifyRecordEvent({ attendance: 0, paid_full: 0 }, 'update')).toBe('ignore');
  });
  test('подтверждение без оплаты (attendance=2, paid_full=0) → ignore', () => {
    expect(classifyRecordEvent({ attendance: 2, paid_full: 0 }, 'create')).toBe('ignore');
  });
  test('пусто → ignore', () => {
    expect(classifyRecordEvent(null, 'update')).toBe('ignore');
  });
});

describe('local care enrollment', () => {
  const conditions = { logic: 'and', items: [{ type: 'category', ids: [-5] }] };
  const data = { id: -20, local_client_id: 8, datetime: '2031-02-02T10:00:00+03:00', attendance: 1,
    client: { phone: '70000000000' }, staff_id: 9, services: [{ id: -7, title: 'Услуга' }] };

  function storage() {
    return {
      any: jest.fn(async sql => {
        if (sql.includes('FROM care_programs')) return [{ id: 11, conditions, touches: [{ id: 3, delay_days: 1, send_time: '10:00' }] }];
        if (sql.includes('FROM service_catalog')) return [{ service: -7, category: -5 }];
        if (sql.includes("SET status = 'stopped'")) return [{ id: 13 }];
        return [];
      }),
      oneOrNone: jest.fn(async sql => {
        if (sql.includes('FROM clients')) return { id: 8, phone: data.client.phone };
        if (sql.includes('INSERT INTO care_enrollments')) return { id: 13 };
        return null;
      }),
      query: jest.fn(),
    };
  }

  test('transactional caller uses local category and client and keeps the negative visit ID', async () => {
    const db = storage();
    await handleRecordEvent({ id: 7 }, { status: 'update', data }, { db });
    expect(db.any).toHaveBeenCalledWith(expect.stringContaining('WHERE c.salon_id=$1'), [7]);
    expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringMatching(/salon_id = \$1 AND id = \$2/), [7, 8]);
    expect(db.oneOrNone).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO care_enrollments'),
      [7, 11, 8, data.client.phone, -20, new Date('2031-02-02T07:00:00Z'), 9, null, JSON.stringify(data.services)]);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO care_touch_sends'), [7, 13, 3, new Date('2031-02-03T07:00:00Z')]);
    expect(ycGet).not.toHaveBeenCalled();
  });

  test('cancellation stops only the scheduled touches for the supplied salon', async () => {
    const db = storage();
    await handleRecordEvent({ id: 7 }, { status: 'delete', data }, { db });
    expect(db.any).toHaveBeenCalledWith(expect.stringContaining('WHERE salon_id = $1 AND yclients_record_id = $2'),
      [7, -20, expect.any(String)]);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('AND salon_id = $3'), [[13], expect.any(String), 7]);
    expect(db.oneOrNone).not.toHaveBeenCalled();
  });
});
