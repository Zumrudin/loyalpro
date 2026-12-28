'use strict';

const { db } = require('../../db');
const { listJournalStaff } = require('../journal-access');
const m = require('./model');

// Only the local client id is stored. The journal's response filter applies
// phone visibility to the current profile on every read.
async function list(salonId, day, scope) {
  const date = m.dateKey(day);
  if (!scope.date(date)) m.fail('Нет доступа к этой дате.', 403);
  const entries = await db.any(
    `SELECT w.id, w.staff_id AS "staffId", c.name, c.phone
     FROM journal_waitlist w JOIN clients c ON (c.salon_id,c.id)=(w.salon_id,w.client_id)
     WHERE w.salon_id=$1 AND w.date=$2 AND w.closed_at IS NULL
       AND ($3::bigint[] IS NULL OR w.staff_id=ANY($3::bigint[]))
     ORDER BY w.created_at,w.id`, [salonId, date, scope.ids],
  );
  return { entries: entries.map(entry => ({ ...entry, staffId: Number(entry.staffId) })) };
}

function id(value, max = 2147483647) {
  if (!['number', 'string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || Number(value) > max)
    m.fail('Некорректный идентификатор.');
  return m.positiveId(value);
}

async function add(salonId, input, scope) {
  const date = m.dateKey(input?.date);
  const staffId = id(input.staffId, Number.MAX_SAFE_INTEGER);
  const clientId = id(input.clientId);
  scope.check({ date, staffId });
  if (!(await listJournalStaff(salonId)).some(s => s.id === staffId)) m.fail('Сотрудник недоступен.', 404);
  const row = await db.oneOrNone(
    `INSERT INTO journal_waitlist(salon_id,date,staff_id,client_id)
     SELECT c.salon_id,$2,$3,c.id FROM clients c WHERE c.salon_id=$1 AND c.id=$4
     ON CONFLICT (salon_id,date,staff_id,client_id) WHERE closed_at IS NULL
     DO UPDATE SET client_id=EXCLUDED.client_id RETURNING id`, [salonId, date, staffId, clientId],
  );
  if (!row) m.fail('Клиент не найден.', 404);
  return row;
}

async function close(salonId, input, scope) {
  const entryId = id(input?.id);
  const row = await db.oneOrNone(
    `SELECT to_char(date,'YYYY-MM-DD') AS date, staff_id FROM journal_waitlist
     WHERE salon_id=$1 AND id=$2`, [salonId, entryId],
  );
  if (!row) m.fail('Заявка не найдена.', 404);
  const staffId = Number(row.staff_id);
  scope.check({ date: row.date, staffId });
  await db.query(
    `UPDATE journal_waitlist SET closed_at=now()
     WHERE salon_id=$1 AND id=$2 AND date=$3 AND staff_id=$4 AND closed_at IS NULL`,
    [salonId, entryId, row.date, staffId],
  );
  return { id: entryId };
}

module.exports = { list, add, close };
