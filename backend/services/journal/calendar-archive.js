'use strict';
const { db } = require('../../db');
const m = require('./model');

const today = () => m.moscowParts(new Date().toISOString()).date;
const eligible = (user, from) => ['owner','admin'].includes(user.role) && from < today();

// Keep historical visits out of booking, availability, dispatch and settlement.
// A moved or deleted mirror row still supersedes the archive, regardless of date.
const source = `FROM visit_archive a
  JOIN salons s ON s.id=a.salon_id AND s.yclients_company_id::text=a.company_id::text
  JOIN clients c ON c.salon_id=a.salon_id AND c.yclients_client_id=a.yclients_client_id
  WHERE a.salon_id=$1 AND a.published AND a.entry->>'status'<>'Удалена'
    AND a.visit_at >= ($2::date AT TIME ZONE 'Europe/Moscow')
    AND a.visit_at < (LEAST($3::date+1,$4::date) AT TIME ZONE 'Europe/Moscow')
    AND ($5::text[] IS NULL OR a.entry->>'staffId'=ANY($5::text[]))
    AND NOT EXISTS (SELECT 1 FROM records r WHERE r.salon_id=a.salon_id AND r.yclients_record_id=a.yclients_record_id)
    AND NOT EXISTS (SELECT 1 FROM journal_outbox o WHERE o.salon_id=a.salon_id
      AND o.yclients_record_id=a.yclients_record_id AND o.status IN ('queued','running','failed'))`;

async function load(salonId, from, to, scope, counts = false) {
  if (!scope || !scope.date(to) || from >= today()) return [];
  const args = [salonId, scope.earliest > from ? scope.earliest : from, to, today(), scope.ids?.map(String) || null];
  if (counts) return db.any(`SELECT to_char(a.visit_at AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD') AS date,
    count(*)::int AS n ${source} GROUP BY 1`, args);
  const rows = await db.any(`SELECT a.yclients_record_id AS id, a.visit_at, c.id AS client_id, c.name,
    a.entry->>'staffId' AS staff_id, a.entry->>'staff' AS staff, a.entry->>'duration' AS duration,
    a.entry->>'status' AS status, jsonb_path_query_array(a.entry,'$.services[*].title') AS titles
    ${source} ORDER BY a.visit_at,a.yclients_record_id`, args);
  return rows.map(row => {
    const { date, time } = m.moscowParts(row.visit_at.toISOString());
    return { id: Number(row.id), date, time, duration: Number(row.duration), archiveClientId: Number(row.client_id),
      clientName: row.name || 'Клиент', staffId: Number(row.staff_id), staffName: row.staff || 'Сотрудник',
      attendance: ({'Пришёл':1,'Не пришёл':-1,'Подтверждена':2})[row.status] || 0,
      services: row.titles.map(title => ({ title })), labels: [], technicalBreak: 0 };
  }).filter(r => r.staffId > 0 && scope.visible(r));
}

function missingStaff(staff, records) {
  const known = new Set(staff.map(s => Number(s.id)));
  const extra = [];
  for (const r of records) {
    if (!r.staffId || known.has(r.staffId)) continue;
    known.add(r.staffId);
    extra.push({ id: r.staffId, name: r.staffName, archiveOnly: true, working: false, workRanges: [] });
  }
  return extra;
}
module.exports = { eligible, load, missingStaff };
