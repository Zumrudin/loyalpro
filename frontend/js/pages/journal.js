// Staff journal. Upstream data is escaped; no patient data is stored in browser storage.
const JR_GRID_CELL_PX = 16, JR_GRID_STEPS = [5, 10, 15], JR_GRID_STEP_KEY = 'loyalpro.journal.gridStep';
function jrStoredGridStep() {
  try {
    const value = typeof localStorage !== 'undefined' ? Number(localStorage.getItem(JR_GRID_STEP_KEY)) : NaN;
    return JR_GRID_STEPS.includes(value) ? value : 15;
  } catch (_) { return 15; }
}
const journal = { data: null, week: null, view: 'day', request: 0, modalRequest: 0, slotRequest: 0, sectionRequest: 0, busy: false, draft: null, slots: [], preferredTime: null, gridStep: jrStoredGridStep() };
// Session role and server capabilities must both permit an action.
function jrRole() { return typeof ME !== 'undefined' ? ME?.role : null; }
function jrCapability(name) {
  return !journal.denied && ['owner', 'admin', 'admin_cashier'].includes(jrRole()) && journal.data?.capabilities?.[name] !== false;
}
function jrCanEditJournal() { return jrCapability('canEdit'); }
function jrAppointmentAllows(key, record) {
  const access = record?.appointmentAccess ?? journal.data?.appointmentAccess;
  if (jrRole() === 'specialist') return access?.[key] === true;
  return jrCanEditJournal() && (!access || access[key] === true);
}
function jrCanViewPrescription(record) {
  return ['owner', 'admin', 'admin_cashier', 'specialist'].includes(jrRole()) && jrAppointmentAllows('viewPrescription', record);
}
function jrCanViewPhones(record) {
  const caps = record?.capabilities ?? journal.data?.capabilities;
  return !journal.denied && (record?.journalAccess ?? journal.data?.journalAccess)?.showPhones !== false && caps?.canViewPhones !== false && jrAppointmentAllows('viewPhone', record);
}
function jrCanCreateAppointment() {
  return jrCanEditJournal() && jrAppointmentAllows('editComposition');
}
function jrSpecialistCommentSession(body) {
  return jrRole() === 'specialist' && body?.recordId === journal.session?.recordId &&
    !!(body?.edit?.appendComment || body?.edit?.removeComment) &&
    Object.keys(body).every(k => ['recordId', 'sessionId', 'edit'].includes(k)) &&
    Object.keys(body.edit).every(k => ['appendComment', 'removeComment', 'servicesVersion'].includes(k));
}
function jrSpecialistLineSession(body) {
  const session = journal.session;
  return jrRole() === 'specialist' && session?.specialistLines === true && body?.recordId === session.recordId &&
    body.sessionId === session.sessionId && Object.keys(body).every(key => ['sessionId', 'recordId', 'edit'].includes(key)) &&
    Array.isArray(body.edit?.lines) && Object.keys(body.edit).every(key => ['lines', 'servicesVersion', 'appendComment'].includes(key)) &&
    body.edit.lines.every(line => line && Object.keys(line).every(key => ['serviceId','quantity','unitPrice','discount','total','mode'].includes(key)));
}
function jrLineEditable(field, record) {
  const rights = { quantity: 'editComposition', unitPrice: 'editPrice', discount: 'editDiscount', total: 'editDiscount' };
  return jrAppointmentAllows(rights[field], record);
}
function jrCanUseClientTools() { return jrCapability('canUseClientTools'); }
function jrCanManageSchedule() {
  if (typeof document !== 'undefined' && document.body?.dataset?.page === 'work-schedule') {
    return journal.scheduleForm?.context?.gridEdit === true && ['owner','admin','admin_cashier','specialist'].includes(jrRole());
  }
  const rights = journal.data?.journalAccess;
  if (journal.denied || journal.data?.capabilities?.canManageSchedule === false) return false;
  return rights ? rights.editSchedule === true && ['owner','admin','admin_cashier','specialist'].includes(jrRole())
    : jrCanEditJournal() && ['owner', 'admin'].includes(jrRole());
}
function jrCanDispatchSchedule() {
  const rights = journal.data?.journalAccess;
  return jrCanManageSchedule() && ['owner', 'admin'].includes(jrRole())
    && (!rights || (rights.staffIds === null && rights.positions === null && rights.historyDays === null));
}
function jrCanMove(record) {
  const rights = record?.journalAccess ?? journal.data?.journalAccess;
  if (journal.denied) return false;
  if (!rights) return jrCanEditJournal();
  return rights.moveRecord === true && (jrCanEditJournal() || jrRole() === 'specialist');
}
function jrSpecialistMoveSession(body) {
  return jrRole() === 'specialist' && jrCanMove() && body?.recordId && body.move &&
    Object.keys(body).every(key => ['sessionId', 'recordId', 'move'].includes(key)) &&
    Object.keys(body.move).every(key => ['date', 'time', 'staffId'].includes(key));
}
function jrHistoryMin() {
  const days = journal.data?.journalAccess?.historyDays;
  return Number.isInteger(days) ? jrToday(Date.now() - days * 86400000) : '';
}
function jrCanViewWaitlist() {
  return journal.view === 'day' && journal.data?.journalAccess?.showWaitlist === true && !journal.denied;
}
function jrShowStats() {
  return !journal.denied && journal.data?.journalAccess?.showStats !== false;
}
function jrCanSearchClients(record) {
  return jrCanUseClientTools() && jrCanViewPhones(record) && jrAppointmentAllows('editComposition', record);
}
function jrCanOpenClientCard(record) { return jrCanViewPhones(record) && jrCanUseClientTools() && ['owner', 'admin'].includes(jrRole()); }
function jrCanUseStock() { return jrCanEditJournal() && ['owner', 'admin'].includes(jrRole()); }
function jrApplyPermissions() {
  const schedule = jrEl('jrWorkSchedule');
  if (schedule) schedule.hidden = (journal.data?.journalAccess?.viewSchedule ?? (typeof ME !== 'undefined' && ME?.viewSchedule)) === false;
  if (typeof jrToolbarSummarySync === 'function') jrToolbarSummarySync();
  for (const id of ['jrNew', 'jrDispatch']) {
    const el = jrEl(id);
    const allowed = id === 'jrDispatch' ? jrCanDispatchSchedule() : jrCanCreateAppointment();
    if (el) { el.hidden = !allowed; el.disabled = !allowed; }
  }
  const waitlist = jrEl('jrWaitlist');
  if (waitlist) waitlist.hidden = waitlist.disabled = !jrCanViewWaitlist();
  if (typeof jrWaitlistSync === 'function') jrWaitlistSync();
  if (typeof _mobileNavSync === 'function') _mobileNavSync();
  for (const id of ['jrScheduleAdd', 'jrScheduleChanges']) {
    const el = jrEl(id);
    const allowed = id === 'jrScheduleAdd' ? jrCanManageSchedule() : jrCanDispatchSchedule();
    if (el) el.hidden = el.disabled = !allowed;
  }
}
// Phone layout threshold: the same number is in journal.css (@media (max-width:700px)) — change both together.
const JR_MOBILE_MAX = 700;
const jrIsMobile = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(`(max-width: ${JR_MOBILE_MAX}px)`).matches;
const jrEl = id => document.getElementById(id);
const jrEscape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jrToday = (now = Date.now()) => new Date(now + 3 * 3600000).toISOString().slice(0, 10);
const jrGridStep = () => JR_GRID_STEPS.includes(Number(journal.gridStep)) ? Number(journal.gridStep) : 15;
const jrPxPerMin = () => (jrIsMobile() ? 22 : JR_GRID_CELL_PX) / jrGridStep();
const jrMinutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const jrTimeLabel = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const jrStatus = r => r.deleted ? 'Удалена' : ({ '-1': 'Не пришёл / отменена', 0: 'Ожидание', 1: 'Пришёл', 2: 'Подтверждена' }[r.attendance] || 'Ожидание');
async function jrApi(path, body) {
  const readPath = String(path).split('?')[0];
  const readAllowed = /^(?:day|day-summary|week|month|records\/-?\d+(?:\/history)?)$/.test(readPath);
  const lineWrite = ['sessions', 'sessions/validate'].includes(readPath) && (jrSpecialistLineSession(body) || jrSpecialistCommentSession(body));
  const history = /^records\/-?\d+\/comments(?:\/\d+\/remove)?$/.test(readPath) && jrRole() === 'specialist';
  const moveWrite = readPath === 'sessions' && jrSpecialistMoveSession(body);
  const moveSlots = readPath === 'slots' && !body && jrCanMove() && new URLSearchParams(path.split('?')[1]).has('recordId');
  const scheduleWrite = readPath === 'staff-schedule' && body && jrCanManageSchedule();
  const waitlist = readPath === 'waitlist' && !body && jrCanViewWaitlist();
  const read = !body && readAllowed && ['owner', 'admin', 'admin_cashier', 'specialist'].includes(jrRole());
  if (!jrCanEditJournal() && !read && !history && !lineWrite && !moveWrite && !moveSlots && !scheduleWrite && !waitlist) {
    const error = new Error('Это действие недоступно вашей роли.');
    error.status = 403;
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
  const response = await fetch('/api/journal/' + path, {
    signal: controller.signal,
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    ...(body ? { body: JSON.stringify(body) } : {}), cache: 'no-store',
  });
  let data;
  try { data = await response.json(); } catch (_) { throw new Error('Сервер не ответил. Обновите журнал.'); }
  if (!response.ok) { const e = new Error(data.error || 'Не удалось выполнить действие.'); e.code = data.code; e.status = response.status; throw e; }
  return data;
  } catch(e) { if(e.name==='AbortError') throw new Error('Время ожидания истекло. Повторите действие.'); throw e; }
  finally { clearTimeout(timer); }
}
async function loadJournal(opts = {}) {
  const silent = !!opts?.silent;
  jrApplyPermissions();
  if (!jrEl('jrDate').value) jrEl('jrDate').value = jrToday();
  if (jrEl('jrDate').value < jrHistoryMin()) jrEl('jrDate').value = jrHistoryMin();
  if (typeof sideCalendarSync === 'function') sideCalendarSync(!silent);
  if (typeof jrToolbarSync === 'function') jrToolbarSync();
  jrEl('jrReview').hidden = typeof ME === 'undefined' || ME?.role !== 'owner';
  const date = jrEl('jrDate').value;
  const request = ++journal.request;

  clearTimeout(journal.pollTimer); journal.pollTimer = null;
  if (!silent) {
    jrEl('jrState').classList?.toggle('jr-state-ready', false);
    jrEl('jrState').textContent = 'Загружаем расписание…';
    if (typeof jrStopNowClock === 'function') jrStopNowClock();
    jrEl('jrGrid').innerHTML = '';
    jrEl('jrNew').disabled = true;
    journal.data = null;
    journal.week = null;
  }
  if (typeof jrToolbarSummarySync === 'function') jrToolbarSummarySync();
  try {
    // Week = one master x 7 days; the day is still loaded: forms need its services/staff.
    if (jrIsMobile() && journal.view !== 'day') { journal.view = 'day'; jrSyncViewButtons(); }
    const selected = jrEl('jrStaffFilter').value;
    const former = journal.week?.staff?.archiveOnly || journal.data?.archiveStaff?.some(s => String(s.id) === selected);
    const staffId = former && journal.data?.date !== date ? '' : selected;
    const [data, week] = await Promise.all([
      jrApi('day?' + new URLSearchParams({ date })),
      journal.view === 'week' ? jrApi('week?' + new URLSearchParams({ date, ...(staffId ? { staffId } : {}) })) : Promise.resolve(null),
    ]);
    if (request !== journal.request) return;
    journal.week = week;
    const grid = jrEl('jrGrid'), scroll = [grid.scrollTop, grid.scrollLeft];
    journal.denied = false;
    journal.data = data;
    jrEl('jrDate').min = jrHistoryMin();
    if (typeof sideCalendarRender === 'function') sideCalendarRender();
    if (jrShowStats() && typeof jrSummaryLoad === 'function') void jrSummaryLoad(date);
    jrApplyPermissions();
    jrUpdateStaffFilter();
    journal.loadedWeekStaffId = week?.staff?.id;
    if (typeof jrToolbarSync === 'function') jrToolbarSync();
    journal.loadedAt = data.fetchedAt || Date.now();
    jrUpdateFreshness();
    jrEl('jrNew').disabled = !jrCanCreateAppointment() || !data.staff.length;
    jrUpdateDispatchButton(data.unsent);
    jrRender();
    if (silent) { if (scroll[0] != null) grid.scrollTop = scroll[0]; if (scroll[1] != null) grid.scrollLeft = scroll[1]; }
  } catch (e) {
    if (request === journal.request && e.status === 403) {
      journal.denied = true;
      journal.data = journal.week = journal.unsent = null;
      journal.monthOpen = false;
      journal.monthRequest = (journal.monthRequest || 0) + 1;
      if (typeof jrStopNowClock === 'function') jrStopNowClock();
      if (jrEl('jrModal')?.open && jrEl('jrModal').close) jrClose(true);
      for (const id of ['jrGrid', 'jrStaffFilter', 'jrStaffChips', 'jrMonth', 'jrModalBody']) {
        const node = jrEl(id);
        if (node) node.innerHTML = '';
      }
      if (jrEl('jrMonth')) jrEl('jrMonth').hidden = true;
      jrEl('jrState').classList?.toggle('jr-state-ready', false);
      jrEl('jrState').textContent = e.message;
      jrApplyPermissions();
    } else if (request === journal.request && !silent) {
      if (opts?.staffChanged && journal.loadedWeekStaffId != null) {
        jrEl('jrStaffFilter').value = String(journal.loadedWeekStaffId);
      }
      jrEl('jrState').textContent = e.message;
    }
  }
  if (request === journal.request) jrSchedulePoll();
}
const jrClock = value => new Date(value).toLocaleTimeString('ru', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
function jrUpdateFreshness(now = Date.now()) {
  if (!journal.data) return;
  const mirror = Date.parse(journal.data.freshness?.mirrorOkAt);
  const warning = !Number.isFinite(mirror) ? 'Время сверки неизвестно'
    : now - mirror > 30 * 60000 ? `Последняя сверка ${jrClock(mirror)}` : '';
  const text = [`Загружено ${jrClock(journal.loadedAt)}`, warning, 'МСК'].filter(Boolean).join(' · ');
  const status = jrEl('jrState');
  if (status.textContent !== text) status.textContent = text;
  // Mobile collapses routine status only. Warnings must remain visible.
  status.classList?.toggle('jr-state-ready', !warning);
}
// Manual dispatch (10.11.2026): changes wait in the journal until «Отправить
// в YClients»; only a released package is «on its way».
const jrSyncing = r => ['queued', 'running'].includes(r?.sync?.status) && r.sync.released !== false;
const jrUnsent = r => r?.sync?.status === 'queued' && r.sync.released === false;
// Poll only our own DB (no YClients) while packages are still on their way.
function jrSchedulePoll() {
  const request = journal.request;
  journal.pollRequest = request;
  const onPage = () => document.body?.dataset?.page === 'journal';
  if (journal.pollTimer != null || document.hidden || !onPage()) return;
  const scheduleSending = (journal.data?.staff || []).some(s => jrSyncing({ sync: s.scheduleSync })) || (journal.week?.days || []).some(d => jrSyncing({ sync: d.scheduleSync }));
  const records = journal.view === 'week' && journal.week
    ? journal.week.days.flatMap(d => d.records || [])
    : journal.data?.records || [];
  if (!scheduleSending && !records.some(jrSyncing)) return;
  const timer = setTimeout(() => {
    if (journal.pollTimer !== timer || journal.request !== request) return;
    journal.pollTimer = null;
    if (onPage() && !document.hidden) return loadJournal({ silent: true });
  }, 5000);
  journal.pollTimer = timer;
}
if (typeof document !== 'undefined') {
  document.addEventListener?.('visibilitychange', () => {
    // The current load schedules its own poll when it finishes.
    if (!document.hidden && journal.pollRequest === journal.request) jrSchedulePoll();
  });
}
function jrStaffList() {
  const data = journal.data;
  const historical = data?.archiveStaff ? new Set(data.records.map(r => r.staffId)) : null;
  return (data?.staff || []).concat(data?.archiveStaff || []).filter(s =>
    !jrEl('jrWorkingOnly').checked || s.working === true || !!s.scheduleSync || historical?.has(s.id));
}
function jrUpdateStaffFilter() {
  const week = journal.view === 'week' ? journal.week : null;
  if (week?.staff) {
    // Week = one master: the list is the whole roster (an off-day master stays selectable), no «all».
    const sel = jrEl('jrStaffFilter');
    sel.innerHTML = (week.allStaff || [week.staff]).map(s => `<option value="${s.id}">${jrEscape(s.name)}</option>`).join('');
    sel.value = String(week.staff.id);
    return;
  }
  const select = jrEl('jrStaffFilter'), prev = select.value, staff = jrStaffList();
  select.innerHTML = `<option value="">${jrIsMobile() ? 'Все' : 'Все сотрудники'}</option>` + staff.map(s => `<option value="${s.id}">${jrEscape(s.name)}</option>`).join('');
  select.value = staff.some(s => String(s.id) === prev) ? prev : '';
}
function jrShift(days) {
  if (journal.view === 'week') days *= 7;
  const d = new Date((jrEl('jrDate').value || jrToday()) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days); jrEl('jrDate').value = d.toISOString().slice(0, 10); loadJournal();
}
function jrSetView(view) {
  journal.view = view === 'week' && !jrIsMobile() ? 'week' : 'day';
  jrSyncViewButtons();
  loadJournal();
}
function jrSyncViewButtons() {
  for (const [id, v] of [['jrViewDay', 'day'], ['jrViewWeek', 'week']]) {
    const b = jrEl(id);
    b.classList?.toggle('is-active', journal.view === v);
    b.setAttribute?.('aria-pressed', String(journal.view === v));
  }
}
// In the week the master is part of the request; in the day the filter is local.
function jrStaffChanged() {
  if (journal.view === 'week') return loadJournal({ staffChanged: true });
  jrRender();
}
// Shared appointment-window components. Placeholder controls never issue API calls.
function jrIcon(name) {
  const paths = {
    trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0116 0v2"/>',
    file: '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M8 13h8M8 17h6"/>',
    box: '<path d="M12 3l9 5v9l-9 5-9-5V8zM3 8l9 5 9-5M12 13v9M7 5.8l9 5"/>',
    check: '<path d="M5 12l4 4L19 6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    repeat: '<path d="M3 11V8a4 4 0 014-4h12l-3-3M21 13v3a4 4 0 01-4 4H5l3 3M19 4l-3 3M5 20l3-3"/>',
    bell: '<path d="M18 8a6 6 0 00-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
    wallet: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 8V4a1 1 0 011-1h14M16 11h5v5h-5z"/>',
    chat: '<path d="M21 11a9 9 0 01-9 9H4l-3 3V11a10 10 0 0120 0zM6 9h10M6 13h7"/>',
    move: '<path d="M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4"/>',
    pin: '<path d="M15 3l6 6-3 1-4 4 1 5-2 2-4-4-5 5M9 10l5 5M14 4l6 6"/>',
    minus: '<path d="M5 12h14"/>',
    pencil: '<path d="M16 3l5 5L8 21H3v-5zM13 6l5 5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
    card: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h4"/>',
    cash: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 9v.01M18 15v.01"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    back: '<path d="M15 6l-6 6 6 6"/>',
    dots: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 00-1-1H5a1 1 0 00-1 1v10a1 1 0 001 1h3"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8M14 4v6M8 14v6"/>',
    folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
    medcard: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M12 9v6M9 12h6"/>',
    receipt: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2zM9 8h6M9 12h6"/>',
    loyalty: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M9 10l1.5 1.5L15 8M8 16h8"/>',
    egisz: '<path d="M12 4v16M4 12h16M8 4h8v4M8 20h8v-4"/>',
  };
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.file}</svg>`;
}
function jrStub(label, icon = 'file', extra = '') {
  return `<button type="button" class="jr-placeholder ${extra}" disabled title="${jrEscape(label)} — скоро появится в журнале">${jrIcon(icon)}<span>${jrEscape(label)}</span><small>Скоро</small></button>`;
}
// Keep the actual form and client controls alive while a client section is open.
function jrSectionBody() {
  return journal.section?.page || jrEl('jrModalBody');
}
function jrSectionActive() {
  return !!(journal.section && !journal.section.closing && journal.section.page?.isConnected);
}
function jrSectionOpen(title, className = '') {
  const body = jrEl('jrModalBody'), modal = jrEl('jrModal');
  if (!(body?.querySelector?.('.jr-booking-layout') || body?.querySelector?.('.jr-readonly-card .jr-booking-client')) || journal.busy) return null;
  if (journal.section?.closing) journal.section.finish();
  const previous = journal.section;
  if (previous) {
    if (previous.closeOverlay?.()) return null;
    previous.cleanup?.();
    delete previous.closeOverlay;
    delete previous.cleanup;
    // Switching tiles keeps the already-open layout, including sidebar scroll.
    previous.title = title;
    previous.request = journal.sectionRequest = (journal.sectionRequest || 0) + 1;
    previous.content.className = 'jr-section-content ' + className;
    previous.content.setAttribute('aria-label', title);
    previous.content.querySelector('h2').textContent = title;
    previous.page.innerHTML = '<p class="jr-hint">Загрузка…</p>';
    jrEl('jrModalTitle').textContent = title;
    jrMessage('');
    return previous;
  }
  const watchId = journal.cardWatch?.id;
  jrStopRecordWatch();
  const focus = document.activeElement, scroll = modal.scrollTop, error = jrEl('jrModalError').textContent;
  const viewport = document.createElement('div'); viewport.className = 'jr-section-shell';
  const track = document.createElement('div'); track.className = 'jr-section-track';
  const card = document.createElement('section'); card.className = 'jr-section-record';
  while (body.firstChild) card.appendChild(body.firstChild);
  const split = document.createElement('section'); split.className = 'jr-section-split';
  const client = document.createElement('aside'); client.className = 'jr-section-client';
  const content = document.createElement('section'); content.className = 'jr-section-content ' + className;
  content.setAttribute('aria-label', title);
  content.innerHTML = `<header class="jr-section-head"><h2>${jrEscape(title)}</h2><button type="button" class="btn btn-sec jr-section-close">Закрыть</button></header>`;
  const page = document.createElement('div'); page.className = 'jr-section-content-body';
  page.innerHTML = '<p class="jr-hint">Загрузка…</p>'; content.appendChild(page);
  const clientNode = card.querySelector('#jrDraftClientCard:not([hidden]) > .jr-booking-client') || card.querySelector('.jr-booking-client');
  // A noninteractive snapshot fills the outgoing card during the transition.
  const placeholder = clientNode.cloneNode(true);
  placeholder.removeAttribute('id');
  placeholder.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
  placeholder.inert = true; placeholder.setAttribute('aria-hidden', 'true');
  clientNode.replaceWith(placeholder); client.appendChild(clientNode);
  const footer = card.querySelector('.jr-booking-footer');
  const footerAnchor = document.createComment('footer');
  if (footer) footer.replaceWith(footerAnchor);
  split.append(client, content); track.append(card, split); viewport.appendChild(track);
  body.appendChild(viewport); if (footer) body.appendChild(footer);
  const state = journal.section = { title, viewport, track, card, split, client, content, page, clientNode, placeholder, footer, footerAnchor, body, focus, scroll, error, watchId,
    request: journal.sectionRequest = (journal.sectionRequest || 0) + 1 };
  modal.classList.add('jr-dialog-section'); modal.scrollTop = 0;
  jrEl('jrModalTitle').textContent = title; jrMessage('');
  const close = content.querySelector('.jr-section-close'); close.onclick = () => jrSectionClose();
  card.inert = true;
  // Force the initial position to be laid out before starting the transition.
  void track.offsetWidth;
  viewport.classList.add('is-section-open');
  close.focus({ preventScroll: true });
  return state;
}
function jrSectionClose(force = false) {
  const state = journal.section;
  if (!state) return false;
  if (state.closing) { if (force) state.finish(); return true; }
  if (!force && state.closeOverlay?.()) return true;
  state.cleanup?.();
  state.closing = true;
  journal.sectionRequest = (journal.sectionRequest || 0) + 1;
  state.split.inert = true;
  state.viewport.classList.remove('is-section-open');
  const finish = state.finish = () => {
    if (state.finished) return;
    state.finished = true; clearTimeout(state.timer);
    state.track.removeEventListener('transitionend', onEnd);
    state.placeholder.replaceWith(state.clientNode);
    if (state.footer) state.footerAnchor.replaceWith(state.footer);
    // Only restore into the same live shell; never overwrite a new modal.
    if (state.viewport.parentNode === state.body) {
      while (state.card.firstChild) state.body.insertBefore(state.card.firstChild, state.viewport);
      state.viewport.remove();
    }
    if (journal.section === state) journal.section = null;
    const modal = jrEl('jrModal'); modal.classList.remove('jr-dialog-section');
    jrEl('jrModalTitle').textContent = journal.draft?.action === 'create' ? 'Новая запись' : 'Карточка записи';
    jrMessage(state.error);
    modal.scrollTop = state.scroll;
    if (!force) {
      state.focus?.isConnected && state.focus.focus({ preventScroll: true });
      if (state.watchId && !journal.session?.edit) jrWatchRecord(state.watchId);
    }
  };
  const onEnd = event => { if (event.target === state.track && event.propertyName === 'transform') finish(); };
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (force || reduced) finish();
  else { state.track.addEventListener('transitionend', onEnd); state.timer = setTimeout(finish, 380); }
  return true;
}
function jrShowModal(title, wide = false) {
  // Opening a different modal (payment, move form, another record) leaves the
  // embedded detail page first so it cannot retain stale nodes or responses.
  jrSectionClose(true);
  jrStopRecordWatch();
  jrEl('jrModal').querySelectorAll('button').forEach(el=>el.disabled=false);
  jrEl('jrModalTitle').textContent = title;
  jrEl('jrModalBody').innerHTML = '<p>Загрузка…</p>';
  jrEl('jrModalError').textContent = '';
  const modal = jrEl('jrModal');
  if (modal.dataset) { delete modal.dataset.status; delete modal.dataset.paidFull; }
  jrHideCloseAsk();
  modal.className = 'jr-dialog' + (wide ? ' jr-dialog-wide' : '');
  if (!modal.open) modal.showModal();
}
// One opening of a form = one session; everything done there is sent once.
const jrNewSession = extra => ({ sessionId: crypto.randomUUID(), ...extra });
function jrSessionPending() {
  const s = journal.session;
  return !!(s?.edit || (journal.payment && s && (s.create || s.certificates?.length || s.removeCertificates?.length || s.removeAbonements?.length || s.abonements?.length || s.payments?.length || s.removePayments?.length || s.dropPayments?.length)));
}
function jrMessage(message) { jrEl('jrModalError').textContent = message; }
async function jrWithBusy(message, fn) {
  if (journal.busy) return;
  journal.busy = true; jrMessage(message);
  const modal = jrEl('jrModal');
  modal.classList?.add('jr-payment-busy');
  const controls = Array.from(modal.querySelectorAll('button,input,select,textarea'));
  const disabled = controls.map(el => el.disabled); controls.forEach(el => { el.disabled = true; });
  try { return await fn(); }
  finally {
    journal.busy = false;
    modal.classList?.remove('jr-payment-busy');
    controls.forEach((el, i) => { el.disabled = disabled[i]; });
  }
}
function jrSessionBody() {
  const s = journal.session, body = { sessionId: s.sessionId };
  if (s.create) body.create = s.create; else body.recordId = s.recordId;
  if (s.edit) body.edit = { ...s.edit, ...(s.servicesVersion ? { servicesVersion: s.servicesVersion } : {}) };
  if (s.certificates?.length) body.certificates = s.certificates.map(({ selectionToken, amount, confirmForfeit }) => ({ selectionToken, amount, confirmForfeit }));
  if (s.removeCertificates?.length) body.removeCertificates = s.removeCertificates.map(r => ({ ...r }));
  if (s.removeAbonements?.length) body.removeAbonements = s.removeAbonements.map(a => ({ ...a }));
  if (s.abonements?.length) body.abonements = s.abonements.map(a => ({ ...a }));
  if (s.payments?.length) body.payments = s.payments.map(p => ({ ...p }));
  if (s.removePayments?.length) body.removePayments = s.removePayments.map(p => ({ ...p }));
  if (s.dropPayments?.length) body.dropPayments = s.dropPayments.map(p => ({ outboxId: p.outboxId, opId: p.opId }));
  return body;
}
function jrAskCreateOverlap() {
  const dialog = document.createElement('dialog');
  dialog.className = 'jr-overlap-dialog';
  dialog.setAttribute('aria-labelledby', 'jrOverlapTitle');
  dialog.setAttribute('aria-describedby', 'jrOverlapMessage');
  dialog.innerHTML = `<form method="dialog"><h2 id="jrOverlapTitle">Пересечение записей</h2>
    <p id="jrOverlapMessage">Выбранное время окончания пересекается со следующей записью специалиста. Сохранить обе записи с пересечением?</p>
    <div><button class="btn btn-sec" value="reject" autofocus>Отклонить</button>
    <button class="btn btn-pri" value="confirm">Я понял, всё равно сохранить</button></div></form>`;
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    dialog.showModal();
  });
}
async function jrSubmitSession(path, body) {
  const session = journal.session;
  if (!session || !body.create?.duration_minutes) return jrApi(path, body);
  const draftKey = JSON.stringify(body.create);
  const confirmedBody = () => ({ ...body, create: { ...body.create, confirm_overlap: true } });
  if (session.confirmedOverlap === draftKey) return jrApi(path, confirmedBody());
  try {
    return await jrApi(path, body);
  } catch (e) {
    if (e.status !== 409 || e.code !== 'RECORD_OVERLAP' || journal.session !== session) throw e;
    if (!await jrAskCreateOverlap() || journal.session !== session) {
      jrMessage('');
      return null;
    }
    session.confirmedOverlap = draftKey;
    return jrApi(path, confirmedBody());
  }
}
// Journal and local stock are separate transactions. Remember an acknowledged
// journal package while stock is retried; never submit that mutation twice.
async function jrSave(body) {
  if (body.move && !jrCanMove()) return false;
  if (!jrCanEditJournal() && !jrSpecialistLineSession(body) && !jrSpecialistCommentSession(body) && !jrSpecialistMoveSession(body)) return false;
  let ok = false, used = false, res = null;
  await jrWithBusy('Сохраняем…', async () => {
    let stage = 'journal';
    const session = journal.session;
    const hasGoods = () => jrCanEditJournal() && typeof jrStockHasDirtyGoods === 'function' && jrStockHasDirtyGoods();
    try {
      const needsJournal = !!(body.create || body.edit || body.status || body.move || body.certificates?.length || body.removeCertificates?.length || body.removeAbonements?.length || body.abonements?.length || body.payments?.length || body.removePayments?.length || body.dropPayments?.length);
      const signature = JSON.stringify({ ...body, sessionId: undefined });
      if (needsJournal) {
        if (session?.acceptedJournal?.signature === signature) {
          res = session.acceptedJournal.result;
        } else {
          // Further edits after a confirmed package use a new key. Unknown
          // outcomes keep the old key, including when the response was lost.
          if (session?.acceptedJournal) {
            body = { ...body, sessionId: crypto.randomUUID() };
            session.sessionId = body.sessionId;
            session.acceptedJournal = null;
          }
          res = await jrSubmitSession('sessions', body);
          if (!res) return;
          if (session) session.acceptedJournal = { signature, result: res };
        }
      }
      stage = 'goods';
      if (hasGoods()) {
        const recordId = Number(res?.recordId || body.recordId || session?.recordId);
        if (!Number.isSafeInteger(recordId) || recordId === 0)
          throw new Error('Не удалось определить запись для товаров. Повторите сохранение.');
        await jrStockSaveGoods(recordId);
      }
      ok = true;
    } catch (e) {
      if (e.code === 'select_existing_client' && body.create && !journal.selectedClient && jrCanSearchClients()) {
        void jrCheckBookingPhone();
      }
      if (e.code === 'session_used') {
        if (hasGoods()) {
          jrMessage('Предыдущие изменения записи уже сохранены с другим составом. Товары остались в черновике; проверьте запись перед повтором.');
        } else used = true;
        return;
      }
      const prefix = stage === 'goods' && session?.acceptedJournal
        ? 'Изменения записи сохранены, товары пока не сохранены. ' : '';
      jrMessage(prefix + e.message);
      if (stage === 'journal' && e.code === 'abonement_changed' && journal.payment && (body.abonements?.length || body.removeAbonements?.length)) {
        journal.payment.abonementRefresh = true;
        jrRenderPayment();
      }
      // A stock rejection must not rotate the acknowledged journal key.
      if (stage === 'journal' && e.status >= 400 && e.status < 500 && session?.sessionId === body.sessionId)
        session.sessionId = crypto.randomUUID();
    }
  });
  if (used) {
    jrMessage(''); jrClose(true);
    notify('Изменения уже сохранены ранее. Проверьте запись в журнале.', 'err');
    loadJournal({ silent: true });
    return false;
  }
  if (!ok) return false;
  jrMessage(''); jrClose(true);
  loadJournal({ silent: true });
  if (res?.status === 'cancelled') notify('Запись удалена из журнала.');
  else notify('Сохранено в журнале.');
  return true;
}
// Repeated native close requests can become non-cancelable in Chromium.
// Handle Escape before it reaches the dialog close watcher so drafts keep
// their normal save/discard guard, including after nested prescription forms.
jrEl('jrModal').addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  jrClose();
});
jrEl('jrModal').addEventListener('cancel', event => { event.preventDefault(); jrClose(); });
