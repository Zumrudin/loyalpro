'use strict';

const m = require('./model');
const { listJournalStaff } = require('../journal-access');

const deny = () => m.fail('Нет доступа к этой части журнала.', 403, 'journal_forbidden');

async function resolve(salonId, policy, now = Date.now()) {
  if (!policy || policy.staffIds?.length === 0 || policy.positions?.length === 0) deny();
  const earliest = policy.historyDays === null ? null :
    new Date(now + 3 * 3600000 - policy.historyDays * 86400000).toISOString().slice(0, 10);
  let ids = policy.staffIds;
  if (ids || policy.positions !== null) {
    const staff = await listJournalStaff(salonId);
    ids = staff.filter(s => (!policy.positions || policy.positions.includes(s.position)) && (!ids || ids.includes(s.id))).map(s => s.id);
  }
  if (ids?.length === 0) deny();
  const allowed = ids && new Set(ids);
  const staff = id => !allowed || allowed.has(Number(id));
  const date = day => !earliest || !!day && day >= earliest;
  const visible = record => staff(record.staffId) && date(record.date) && !(record.continued && earliest === record.date);
  const check = record => { if (!visible(record)) deny(); };
  return { ids, earliest, staff, date, visible, check, limited: !!(allowed || earliest) };
}

function authorize(req) {
  const { scope, journalAccess: p, method, body, query } = req;
  const path = (req.path || req.url.split('?')[0]).toLowerCase().replace(/\/$/, '');
  const manageAll = !scope.limited && p.editSchedule && ['owner', 'admin'].includes(req.user.role);
  req.manageAll = manageAll;
  if (path === '/day-summary' && !p.showStats) deny();
  if (path === '/staff-schedule') {
    if (method === 'GET') return true;
    if (!p.editSchedule) deny();
    return method === 'POST';
  }
  if (/^\/(dispatch|staff-schedule)(\/|$)/.test(path) && !manageAll) deny();
  if (/^\/sessions\//.test(path) && path !== '/sessions/validate' && (!manageAll || !p.moveRecord)) deny();
  if (path === '/sessions' || path === '/sessions/validate') {
    if (body?.move && !p.moveRecord) deny();
    if (body?.move && body.recordId != null && Object.keys(body).every(k => ['recordId','sessionId','move'].includes(k))
      && Object.keys(body.move).every(k => ['staffId','date','time'].includes(k))) return true;
  }
  if (path === '/slots' && query.recordId && p.moveRecord) return true;
  if (path === '/waitlist' || path === '/waitlist/close') {
    if (!p.showWaitlist) deny();
    if (method === 'GET') return true;
    if (!['owner','admin'].includes(req.user.role)) deny();
  }
  return false;
}

function calendar(data, scope, manageAll) {
  if (!manageAll) data = { ...data, unsent: null };
  if (!scope.ids) return scope.earliest ? { ...data, records: data.records.filter(scope.visible) } : data;
  return { ...data,
    staff: data.staff.filter(s => scope.staff(s.id)),
    records: data.records.filter(scope.visible),
    services: data.services.map(s => ({ ...s, staffIds: s.staffIds?.filter(scope.staff),
      staffDetails: s.staffDetails?.filter(d => scope.staff(d.id)) })),
  };
}

module.exports = { resolve, authorize, calendar, deny };
