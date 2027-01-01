// Журнал записи: сетка дня и недели. Общая глобальная область с journal.js (префикс jr).
// Minutes a visit occupies on the grid: its length plus the technical break.
const jrOccupied = r => (r.duration > 0 ? r.duration : 15) + (Number(r.technicalBreak) > 0 ? Number(r.technicalBreak) / 60 : 0);
function jrCellState(staff, minute, date, records, now = Date.now(), cellMinutes = jrGridStep()) {
  const ranges = staff.workRanges || [];
  if (!ranges.some(r => minute >= r.start && minute + cellMinutes <= r.end)) {
    // Between two intervals of one shift = the master's break, not «off» (spec §3.2).
    return ranges.some(r => r.end <= minute) && ranges.some(r => r.start >= minute + cellMinutes) ? 'break' : 'off';
  }
  if (Date.parse(date + 'T00:00:00+03:00') + minute * 60000 <= now) return 'past';
  // Use ALL appointments, including those hidden by a search filter.
  if (records.some(r => r.staffId === staff.id && !r.deleted && r.time &&
    minute < jrMinutes(r.time) + jrOccupied(r) && minute + cellMinutes > jrMinutes(r.time))) return 'busy';
  return 'free';
}
function jrGridCreate(staffId, time, date) {
  if (!jrCanCreateAppointment()) return;
  if (!journal.data) return;
  const day = journal.view === 'week' && journal.week ? journal.week.days.find(d => d.date === date) : null;
  const staff = day ? { id: journal.week.staff.id, workRanges: day.workRanges || [] } : jrStaffList().find(s => s.id === staffId);
  const when = day ? day.date : journal.data.date;
  if (!staff || jrCellState(staff, jrMinutes(time), when, day ? day.records : journal.data.records) !== 'free') return;
  jrForm(null, { staffId, time, date: when });
}
function jrLayout(records) {
  // Overlaps occupy separate lanes; neither appointment covers the other.
  const sorted = records.filter(r => /^\d\d:\d\d$/.test(r.time || '')).map(r => ({ ...r,
    start: Number(r.time.slice(0, 2)) * 60 + Number(r.time.slice(3, 5)),
  })).sort((a, b) => a.start - b.start || a.id - b.id);
  let group = [], end = -1;
  const finish = () => {
    const lanes = [];
    for (const r of group) {
      let lane = lanes.findIndex(t => t <= r.start);
      if (lane < 0) lane = lanes.length;
      r.lane = lane; lanes[lane] = r.start + Math.max(jrOccupied(r), 5);
    }
    group.forEach(r => { r.lanes = lanes.length; });
  };
  for (const r of sorted) {
    if (r.start >= end) { finish(); group = []; end = -1; }
    group.push(r); end = Math.max(end, r.start + Math.max(jrOccupied(r), 5));
  }
  finish(); return sorted;
}
// Record colour (spec §3.2): custom_color wins over the status colour; text is
// custom_font_color or an automatic contrast. Only #rrggbb ever reaches style=.
const JR_HEX = /^#[0-9a-f]{6}$/i;
function jrContrastColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#333';
  const n = parseInt(m[1], 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#333' : '#fff';
}
function jrVisitStyle(r) {
  if (!JR_HEX.test(r.customColor || '')) return '';
  const font = JR_HEX.test(r.fontColor || '') ? r.fontColor : jrContrastColor(r.customColor);
  return `--jr-yc:${r.customColor};--jr-yc-bd:${r.customColor};color:${font};`;
}
// A label from our own overlay is a bare id: title/colour come from the salon list.
function jrLabelOf(l) {
  const known = (journal.data?.labels || []).find(x => Number(x.id) === Number(l.id)) || {};
  const color = JR_HEX.test(l.color || '') ? l.color : JR_HEX.test(known.color || '') ? known.color : '#999999';
  return { id: l.id, title: l.title || known.title || 'Метка', color };
}
function jrVisitMarks(r) {
  const dots = (r.labels || []).map(jrLabelOf).map(l => `<i class="jr-label-dot" style="background:${l.color}" title="${jrEscape(l.title)}"></i>`).join('');
  const icons = [r.online && ['🌐', 'Онлайн-запись'], r.isNew && ['✦', 'Новый клиент'], r.paidFull && ['💳', 'Оплачено'],
    String(r.comment || '').trim() && ['💬', 'Есть комментарий']].filter(Boolean)
    .map(([icon, title]) => `<span class="jr-mark" title="${title}" aria-label="${title}">${icon}</span>`).join('');
  return dots || icons ? `<span class="jr-marks">${dots}${icons}</span>` : '';
}
// Start at the first shift/visit; use 08:00 only when there is no timed data.
function jrBounds(records, ranges) {
  const timed = records.filter(r => r.time);
  const validRanges = ranges.filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.start < 1440 && r.end > r.start);
  const starts = [...timed.map(r => Math.floor(jrMinutes(r.time) / 60) * 60), ...validRanges.map(r => Math.floor(r.start / 60) * 60)];
  const start = Math.max(0, starts.length ? Math.min(...starts) : 8 * 60);
  const end = Math.min(1440, Math.max(21 * 60, ...timed.map(r => Math.ceil((jrMinutes(r.time) + jrOccupied(r)) / 60) * 60), ...validRanges.map(r => Math.ceil(r.end / 60) * 60)));
  return { start, end };
}
// One column (a master in the day view, a date in the week view).
function jrColumnHtml(s, date, records, allRecords, start, end, now) {
  let cells = '', prev = null;
  const mobile = jrIsMobile();
  const step = jrGridStep(), pxPerMin = jrPxPerMin();
  for (let t = start; t < end; t += step) {
    const state = jrCellState(s, t, date, allRecords, now, step), time = jrTimeLabel(t);
    const position = `top:${(t - start) * pxPerMin}px;height:${step * pxPerMin}px`;
    const classes = `jr-cell jr-cell-${state}${t % 60 === 0 ? ' jr-cell-hour' : ''}`;
    cells += state === 'free' && jrCanCreateAppointment()
      ? `<button type="button" class="${classes}" data-staff="${s.id}" data-date="${date}" data-time="${time}" style="${position}" aria-label="${jrEscape(time + ' — новая запись, ' + (s.name || ''))}"><span>${time} Новый сеанс</span></button>`
      : `<div class="${classes}" style="${position}" aria-hidden="true">${state === 'break' && prev !== 'break' ? '<span>Перерыв</span>' : ''}</div>`;
    prev = state;
  }
  const visits = jrLayout(records).map(r => {
    const length = Math.min(jrDragLength(r), end - r.start);
    const height = length * pxPerMin;
    const timeRange = `${r.archiveClientId ? 'YCLIENTS · ' : ''}${r.time} — ${jrTimeLabel(Math.floor(r.start + length))}`;
    const services = r.services.map(x => x.title).join(', ');
    const syncing = jrSyncing(r), failed = r.sync?.status === 'failed';
    // Phone: no drag (a finger on a block scrolls the grid); move via the card.
    const drag = !mobile && jrDragAllowed(r);
    const resize = !mobile && jrResizeAllowed(r);
    const title = timeRange + ' · ' + r.clientName + ' · ' + services + (failed ? ' · Ошибка отправки: ' + (r.sync.errorText || 'причина неизвестна') : syncing ? ' · идёт отправка' : '');
    const pos = `left:calc(${r.lane * 100 / r.lanes}% + 3px);width:calc(${100 / r.lanes}% - 6px)`;
    const pause = Number(r.technicalBreak) > 0 && !r.continued ? Math.min(Number(r.technicalBreak) / 60, end - r.start - length) : 0;
    const band = pause > 0 ? `<div class="jr-break-band" style="top:${(r.start + length - start) * pxPerMin}px;height:${Math.max(4, pause * pxPerMin - 2)}px;${pos}" title="Технический перерыв ${Math.round(pause)} мин" aria-hidden="true">⏸</div>` : '';
    return `<button type="button" class="jr-visit jr-status-${r.attendance}${r.paidFull ? ' jr-paid-full' : ''}${length < 30 ? ' jr-visit-short' : ''}${syncing ? ' jr-visit-syncing' : ''}${failed ? ' jr-visit-failed' : ''}${drag ? ' jr-draggable' : ''}${resize ? ' jr-resizable' : ''}" data-record="${r.id}"${r.archiveClientId ? ` data-archive-client="${Number(r.archiveClientId)}"` : ''} style="${jrVisitStyle(r)}top:${(r.start - start) * pxPerMin}px;height:${Math.min(height, Math.max(6, height - 2))}px;${pos}" title="${jrEscape(title)}" aria-label="${jrEscape([timeRange, r.clientName, services, r.continued ? 'Продолжение' : '', jrStatus(r), failed ? 'ошибка отправки' : syncing ? 'идёт отправка' : ''].filter(Boolean).join(', '))}">
      <b class="jr-visit-time">${syncing ? '⏳ ' : ''}${jrEscape(timeRange)}${jrVisitMarks(r)}</b>
      <span class="jr-visit-body">${r.isNew ? '<span class="jr-mobile-new">New</span>' : ''}<span class="jr-visit-services">${r.services.map(service => jrEscape(service.title)).join('<br>') || 'Без услуг'}</span><span class="jr-visit-client">${jrEscape(r.clientName)}</span>${mobile && jrCanViewPhones() && r.clientPhone ? `<span class="jr-mobile-phone">${jrEscape(r.clientPhone)}</span>` : ''}
      <small>${r.continued ? 'Продолжение · ' : ''}${jrEscape(jrStatus(r))}${r.paid ? ' · оплачено' : ''}</small>${failed ? '<small class="jr-sync-failed-note">Ошибка отправки</small>' : ''}</span>
      ${resize ? '<i class="jr-resize" data-resize="1" aria-hidden="true"></i>' : ''}</button>${band}`;
  }).join('');
  let lines = '';
  for (let t = start; t < end; t += 15) {
    const kind = t % 60 === 0 ? 'hour' : t % 30 === 0 ? 'half' : 'quarter';
    lines += `<span class="jr-grid-line jr-grid-line-${kind}" style="top:${(t - start) * pxPerMin}px" aria-hidden="true"></span>`;
  }
  return `<div class="jr-column" data-staff="${s.id}" data-date="${date}">${cells}${lines}${visits}<span class="jr-now-line" aria-hidden="true" hidden></span></div>`;
}
function jrHourLabels(start, end) {
  let labels = '';
  const pxPerMin = jrPxPerMin();
  for (let t = start; t <= end; t += 30) {
    const top = (t - start) * pxPerMin;
    const time = jrTimeLabel(t);
    labels += t % 60 === 0
      ? `<span class="jr-hour" style="top:${top}px" role="time" aria-label="${time}">${time.slice(0, 2)}<span class="jr-hour-minutes">00</span></span>`
      : `<span class="jr-half" style="top:${top}px" role="time" aria-label="${time}">30</span>`;
  }
  return labels;
}
function jrHeadingIdentity(staff, date) {
  const initials = String(staff.name || '').trim().split(/\s+/).slice(0, 2)
    .map(word => Array.from(word)[0]).join('').toLocaleUpperCase('ru') || '?';
  let avatar = '';
  if (/^https:\/\//i.test(staff.avatar || '')) {
    try {
      const url = new URL(staff.avatar);
      if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) {
        avatar = `<img src="${jrEscape(url.href)}" alt="" loading="lazy" referrerpolicy="no-referrer">`;
      }
    } catch (_) {}
  }
  return `<span class="jr-heading-avatar" aria-hidden="true"><span>${jrEscape(initials)}</span>${avatar}</span>${jrStaffMenuButton(staff, date, staff.name)}${staff.specialization ? `<small class="jr-heading-specialization">${jrEscape(staff.specialization)}</small>` : ''}`;
}
function jrCalendarHtml({ start, end, columnCount, headings, columns, corner = 'Время', week = false }) {
  const labels = jrHourLabels(start, end);
  const height = (end - start) * jrPxPerMin();
  const create = jrIsMobile() && !week && jrCanCreateAppointment()
    ? '<button type="button" class="jr-mobile-create" data-jr-create aria-label="Новая запись">+</button>' : jrEscape(corner);
  return `<div class="jr-calendar${week ? ' jr-week' : ''}" data-start="${start}" data-end="${end}" style="--jr-columns:${columnCount};--jr-height:${height}px"><div class="jr-corner">${create}</div>${headings}<div class="jr-corner jr-corner-right" aria-hidden="true">Время</div><div class="jr-hours">${labels}<span class="jr-now-label" hidden></span></div>${columns}<div class="jr-hours jr-hours-right" aria-hidden="true">${labels}</div></div>`;
}
function jrUpdateNow(calendar, now) {
  const date = jrToday(now), time = jrClock(now), minute = jrMinutes(time);
  const start = Number(calendar.dataset.start), end = Number(calendar.dataset.end);
  const inRange = minute >= start && minute < end;
  const top = `${(minute - start) * jrPxPerMin()}px`;
  let visible = false;
  for (const line of calendar.querySelectorAll('.jr-now-line')) {
    line.hidden = !inRange || line.closest('.jr-column').dataset.date !== date;
    if (!line.hidden) { line.style.top = top; visible = true; }
  }
  const label = calendar.querySelector('.jr-now-label');
  label.hidden = !visible;
  if (visible) { label.style.top = top; label.textContent = time; }
}
let jrNowTimer = null, jrNowPageObserver = null;
function jrStopNowClock() {
  clearTimeout(jrNowTimer);
  jrNowTimer = null;
  jrNowPageObserver?.disconnect();
  jrNowPageObserver = null;
}
function jrStartNowClock(grid) {
  jrStopNowClock();
  const calendar = grid.querySelector?.('.jr-calendar');
  const onJournal = () => document.body?.dataset?.page === 'journal';
  if (!calendar?.isConnected || !onJournal()) return;
  const tick = () => {
    if (!calendar.isConnected || !onJournal()) return jrStopNowClock();
    const now = Date.now();
    jrUpdateNow(calendar, now);
    jrUpdateFreshness(now);
    jrNowTimer = setTimeout(tick, 60000 - now % 60000);
  };
  tick();
  if (typeof MutationObserver === 'function') {
    jrNowPageObserver = new MutationObserver(() => { if (!onJournal()) jrStopNowClock(); });
    jrNowPageObserver.observe(document.body, { attributes: true, attributeFilter: ['data-page'] });
  }
}
async function jrOpenArchive(clientId, recordId) {
  const request = ++journal.modalRequest;
  journal.slotRequest++; journal.draft = null; journal.session = null; journal.payment = null;
  jrShowModal('Визит YCLIENTS · Только просмотр', true);
  try {
    const data = await api('GET', '/api/clients/' + clientId + '/visit-history?recordId=' + recordId);
    if (request !== journal.modalRequest) return;
    const row = data.entries.find(e => Number(e.recordId) === recordId);
    if (!row) throw Error();
    const body = jrEl('jrModalBody');
    body.innerHTML = mountVisitHistory.renderEntry(row, data.financeHidden);
    body.querySelector('.vh-entry').open = true;
  } catch {
    if (request === journal.modalRequest) jrEl('jrModalBody').textContent = 'Не удалось открыть архивную запись.';
  }
}

function jrBindGrid(grid) {
  grid.querySelectorAll('[data-jr-create]').forEach(button => {
    button.addEventListener('click', () => { if (jrCanCreateAppointment()) jrForm(); });
  });
  grid.querySelectorAll('[data-record]').forEach(el => {
    if (el.dataset.archiveClient) {
      el.addEventListener('click', () => jrOpenArchive(Number(el.dataset.archiveClient), Number(el.dataset.record)));
      return;
    }
    // A click right after a drag is the end of that drag, not «open the card».
    el.addEventListener('click', () => { if (Date.now() < (journal.suppressClickUntil || 0)) return; jrOpen(Number(el.dataset.record)); });
    el.addEventListener('pointerdown', ev => jrDragBegin(el, ev));
  });
  grid.querySelectorAll('[data-time]').forEach(el => el.addEventListener('click', () => jrGridCreate(Number(el.dataset.staff), el.dataset.time, el.dataset.date)));
  grid.querySelectorAll('.jr-heading-avatar img').forEach(img => {
    if (img.complete && !img.naturalWidth) img.hidden = true;
    else img.addEventListener('error', () => { img.hidden = true; }, { once: true });
  });
  jrBindStaffMenus(grid);
  jrStartNowClock(grid);
}
function jrRender() {
  if (!journal.data) return;
  // A background refresh must not tear the block out from under the pointer;
  // the drag always ends with a render (or a reload).
  if (journal.drag?.moved) return;
  jrStopNowClock();
  if (journal.view === 'week' && journal.week) return jrRenderWeek();
  const filter = jrEl('jrStaffFilter').value;
  let staff = jrStaffList().filter(s => !filter || String(s.id) === filter);
  // Phone: keep the roster scrollable, with two staff columns in the viewport.
  jrRenderChips(false);
  const query = jrEl('jrSearch').value.trim().toLowerCase();
  const allRecords = journal.data.records;
  const selectedRecords = allRecords.filter(r => staff.some(s => s.id === r.staffId));
  const records = selectedRecords.filter(r => (typeof jrRecordVisible !== 'function' || jrRecordVisible(r)) && (!query || [r.clientName, ...r.services.map(s => s.title)].join(' ').toLowerCase().includes(query)));
  const grid = jrEl('jrGrid');
  if (!staff.length) { grid.innerHTML = `<p class="jr-empty">${jrEl('jrWorkingOnly').checked ? 'На выбранную дату нет работающих специалистов. Снимите фильтр «Только работающие», чтобы увидеть остальных.' : 'Специалистов пока нет.'}</p>`; return; }
  const { start, end } = jrBounds(selectedRecords, staff.flatMap(s => s.workRanges || []));
  const now = Date.now();
  const headings = staff.map(s => `<div class="jr-heading jr-staff-heading">${jrHeadingIdentity(s, journal.data.date)}<small class="jr-heading-schedule">${s.working ? (s.workRanges || []).map(r => jrTimeLabel(r.start) + '–' + jrTimeLabel(r.end)).join(', ') || 'Рабочий день' : records.some(r => r.staffId === s.id) ? 'Без графика' : 'Выходной'}${jrShowStats() ? ' · ' + records.filter(r => r.staffId === s.id).length + ' записей' : ''}</small></div>`).join('');
  const columns = staff.map(s => jrColumnHtml(s, journal.data.date, records.filter(r => r.staffId === s.id), allRecords, start, end, now)).join('');
  grid.innerHTML = jrCalendarHtml({ start, end, columnCount: staff.length, headings, columns });
  jrBindGrid(grid);
  if (!records.length && query) grid.insertAdjacentHTML('afterbegin', '<p class="jr-empty">Записей по запросу не найдено. Занятые интервалы остаются недоступны.</p>');
}
const JR_WEEKDAYS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
function jrRenderWeek() {
  const w = journal.week, grid = jrEl('jrGrid');
  jrRenderChips(false);
  if (!w?.staff) { grid.innerHTML = '<p class="jr-empty">Специалистов пока нет.</p>'; return; }
  const query = jrEl('jrSearch').value.trim().toLowerCase();
  const match = r => (typeof jrRecordVisible !== 'function' || jrRecordVisible(r)) && (!query || [r.clientName, ...(r.services || []).map(s => s.title)].join(' ').toLowerCase().includes(query));
  const { start, end } = jrBounds(w.days.flatMap(d => d.records), w.days.flatMap(d => d.workRanges || []));
  const now = Date.now();
  const column = d => ({ id: w.staff.id, name: w.staff.name, workRanges: d.workRanges || [] });
  const minimum = jrHistoryMin();
  const headings = w.days.map((d, i) => d.date < minimum
    ? `<div class="jr-heading jr-staff-heading">${JR_WEEKDAYS[i]} ${d.date.slice(8, 10)}.${d.date.slice(5, 7)}<small>Нет доступа</small></div>`
    : `<div class="jr-heading jr-staff-heading${d.date === journal.data?.date ? ' is-selected' : ''}">${jrStaffMenuButton({ ...w.staff, working: d.working, scheduleSync: d.scheduleSync }, d.date, `${JR_WEEKDAYS[i]} ${d.date.slice(8, 10)}.${d.date.slice(5, 7)}`)}<small class="jr-heading-schedule">${d.working ? (d.workRanges || []).map(r => jrTimeLabel(r.start) + '–' + jrTimeLabel(r.end)).join(', ') || 'Рабочий день' : d.records.length ? 'Без графика' : 'Выходной'}${jrShowStats() ? ' · ' + d.records.filter(match).length + ' записей' : ''}</small></div>`).join('');
  const columns = w.days.map(d => d.date < minimum ? '<div class="jr-column" aria-disabled="true"></div>' : jrColumnHtml(column(d), d.date, d.records.filter(match), d.records, start, end, now)).join('');
  grid.innerHTML = jrCalendarHtml({ start, end, columnCount: 7, headings, columns, corner: w.staff.name, week: true });
  jrBindGrid(grid);
}
function jrRenderChips(mobile, currentId) {
  const box = jrEl('jrStaffChips');
  if (!box) return;
  box.hidden = !mobile;
  if (!mobile) { box.innerHTML = ''; return; }
  box.innerHTML = jrStaffList().map(s => `<button type="button" class="jr-chip${s.id === currentId ? ' is-active' : ''}" data-chip="${s.id}" aria-pressed="${s.id === currentId}">${jrEscape(s.name)}</button>`).join('');
  box.querySelectorAll('[data-chip]').forEach(b => { b.onclick = () => { jrEl('jrStaffFilter').value = b.dataset.chip; jrRender(); }; });
}
// Month calendar with day load (spec 3.1): Monday first, density 0-3 from the server (null = no schedule data).
function jrMonthCells(month, days) {
  const first = new Date(month + '-01T12:00:00Z');
  const lead = (first.getUTCDay() + 6) % 7;
  const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const byDate = new Map((days || []).map(d => [d.date, d]));
  const cells = Array.from({ length: lead }, () => null);
  for (let i = 1; i <= count; i++) {
    const date = `${month}-${String(i).padStart(2, '0')}`, d = byDate.get(date);
    cells.push({ date, day: i, records: Number(d?.records) || 0, density: d?.density == null ? null : Number(d.density) || 0 });
  }
  return cells;
}
function jrMonthAdd(month, n) { const d = new Date(month + '-01T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); }
async function jrMonthPicker(month) {
  const box = jrEl('jrMonth');
  if (month === undefined && journal.monthOpen) { journal.monthOpen = false; box.hidden = true; return; }   // the 📅 button toggles
  month = month || (jrEl('jrDate').value || jrToday()).slice(0, 7);
  const request = journal.monthRequest = (journal.monthRequest || 0) + 1;
  box.hidden = false; journal.monthOpen = true;
  box.innerHTML = '<p class="jr-hint">Загрузка…</p>';
  let data;
  try { data = await jrApi('month?' + new URLSearchParams({ month })); }
  catch (e) { if (request === journal.monthRequest) box.innerHTML = `<p class="jr-hint">${jrEscape(e.message)}</p><button type="button" class="btn btn-sec" data-month-close>Закрыть</button>`; return; }
  if (request !== journal.monthRequest) return;
  const title = new Date(month + '-01T12:00:00Z').toLocaleDateString('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const selected = jrEl('jrDate').value;
  const minimum = jrHistoryMin();
  const stats = jrShowStats() && data.journalAccess?.showStats !== false;
  box.innerHTML = `<div class="jr-month-head"><button type="button" class="btn btn-sec" data-month-shift="-1"${month <= minimum.slice(0,7) ? ' disabled' : ''} aria-label="Предыдущий месяц">←</button><strong>${jrEscape(title)}</strong><button type="button" class="btn btn-sec" data-month-shift="1" aria-label="Следующий месяц">→</button><button type="button" class="btn btn-sec" data-month-close aria-label="Закрыть календарь">✕</button></div><div class="jr-month-grid">${JR_WEEKDAYS.map(d => `<span class="jr-month-wd">${d}</span>`).join('')}${jrMonthCells(month, data.days).map(c => c ? `<button type="button" class="jr-month-day${c.date === selected ? ' is-current' : ''}" data-month-date="${c.date}" ${c.date < minimum ? 'disabled' : stats ? `title="Записей: ${c.records}"` : ''}><span>${c.day}</span>${!stats || c.date < minimum ? '' : c.density == null ? `<i class="jr-density jr-density-none">${c.records || ''}</i>` : `<i class="jr-density jr-density-${c.density}" aria-hidden="true">${'•'.repeat(c.density)}</i>`}</button>` : '<span></span>').join('')}</div>`;
  box.querySelectorAll('[data-month-date]').forEach(b => { b.onclick = () => { jrEl('jrDate').value = b.dataset.monthDate; box.hidden = true; journal.monthOpen = false; loadJournal(); }; });
  box.querySelectorAll('[data-month-shift]').forEach(b => { b.onclick = () => jrMonthPicker(jrMonthAdd(month, Number(b.dataset.monthShift))); });
  box.querySelectorAll('[data-month-close]').forEach(b => { b.onclick = () => { box.hidden = true; journal.monthOpen = false; }; });
}
// Crossing the 700px threshold re-lays the grid at the matching pixel scale.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  let jrResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(jrResizeTimer);
    jrResizeTimer = setTimeout(() => { if (document.body?.dataset?.page === 'journal') { if (jrIsMobile() && journal.view !== 'day') { journal.view = 'day'; jrSyncViewButtons(); } if (typeof jrToolbarSync === 'function') jrToolbarSync(); jrRender(); } }, 200);
  });
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', e => {
    const box = document.getElementById('jrMonth');
    if (e.key === 'Escape' && box && journal.monthOpen) { journal.monthOpen = false; box.hidden = true; }
  });
}
// ---- Drag-and-drop: move and resize (spec 2026-11-12 §3.3) ----
const JR_DRAG_STEP = 5, JR_DRAG_THRESHOLD = 4;
const jrSnap = minute => Math.round(minute / JR_DRAG_STEP) * JR_DRAG_STEP;
// The card's rule (jrCanEdit, journal-card.js — loaded before any render), plus:
// a «continuation» block is only a picture of the visit, never dragged itself.
function jrDragAllowed(r) {
  return !!r && !r.archiveClientId && !r.continued && jrCanMove(r) && (jrRole() === 'specialist' ? jrMovableStatus(r) : jrCanEdit(r)) && /^\d\d:\d\d$/.test(r.time || '');
}
// Resizing is a narrower operation than moving: records that are paid, arrived,
// or marked no-show may only be shortened.  The server still re-checks the
// session, while the grid keeps deleted, continued, locked, and malformed cards
// inert.
function jrResizeAllowed(r) {
  return jrCanEditJournal() && !!r && !r.archiveClientId && !r.continued && !r.deleted && !jrLocked(r) && /^\d\d:\d\d$/.test(r.time || '');
}
// Visits of one column's date: in the week a continuation on the next day has
// the SAME id as the original, so the id alone picks the wrong block.
function jrDragRecords(date) {
  if (journal.view === 'week' && journal.week) {
    const days = date ? journal.week.days.filter(d => d.date === date) : journal.week.days;
    return days.flatMap(d => d.records);
  }
  const records = journal.data?.records || [];
  return date ? records.filter(r => !r.date || r.date === date) : records;
}
// Staff (with shift) and the visits of the column the block is dropped on.
function jrColumnContext(staffId, date) {
  if (journal.view === 'week' && journal.week) {
    const d = journal.week.days.find(x => x.date === date);
    if (!d || Number(staffId) !== journal.week.staff.id) return null;
    return { staff: { id: journal.week.staff.id, name: journal.week.staff.name, workRanges: d.workRanges || [] }, records: d.records };
  }
  const s = (journal.data?.staff || []).find(x => x.id === Number(staffId));
  return s ? { staff: s, records: journal.data.records } : null;
}
// Grid-side check; the server re-checks (busy/slot_taken).
function jrDropCheck({ record, staff, date, minute, duration, records, now = Date.now() }) {
  const occupied = (duration > 0 ? duration : 15) + (Number(record.technicalBreak) > 0 ? Number(record.technicalBreak) / 60 : 0);
  if (!(staff.workRanges || []).some(r => minute >= r.start && minute + occupied <= r.end)) return { ok: false, reason: 'Это время вне рабочего графика специалиста.' };
  if (Date.parse(date + 'T00:00:00+03:00') + minute * 60000 <= now) return { ok: false, reason: 'Это время уже прошло.' };
  const clash = (records || []).some(r => r.id !== record.id && r.staffId === staff.id && !r.deleted && r.time && (!r.date || r.date === date)
    && minute < jrMinutes(r.time) + jrOccupied(r) && minute + occupied > jrMinutes(r.time));
  return clash ? { ok: false, reason: 'Время занято другой записью.' } : { ok: true };
}
function jrDragStart(ev, recordId, mode, date) {
  if (ev.button !== undefined && ev.button !== 0) return false;
  const record = jrDragRecords(date).find(r => r.id === recordId);
  if (mode === 'resize' ? !jrResizeAllowed(record) : !jrDragAllowed(record)) return false;
  journal.drag = { record, mode, x: ev.clientX, y: ev.clientY, moved: false, el: null };
  return true;
}
// A visit without a stored length is drawn as 15 minutes (jrOccupied).
const jrDragLength = r => (r.duration > 0 ? r.duration : 15);
function jrDragTarget(ev) {
  const d = journal.drag, r = d.record;
  const delta = (ev.clientY - d.y) / jrPxPerMin();
  if (d.mode === 'resize') {
    const length = jrDragLength(r), max = jrDragAllowed(r) ? 720 : length;
    return { kind: 'resize', duration: Math.min(max, Math.max(5, jrSnap(length + delta))) };
  }
  const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(ev.clientX, ev.clientY) : null;
  const col = el && typeof el.closest === 'function' ? el.closest('.jr-column') : null;
  if (!col?.dataset?.date) return null;
  return { kind: 'move', staffId: Number(col.dataset.staff), date: col.dataset.date, minute: Math.min(1435, Math.max(0, jrSnap(jrMinutes(r.time) + delta))) };
}
function jrDragMove(ev) {
  const d = journal.drag;
  if (!d) return null;
  if (!d.moved && Math.abs(ev.clientX - d.x) + Math.abs(ev.clientY - d.y) < JR_DRAG_THRESHOLD) return null;
  // The moving block must not be «the element under the pointer».
  if (!d.moved && d.el?.style) { d.el.style.pointerEvents = 'none'; d.el.classList?.add('jr-visit-dragging'); }
  d.moved = true;
  const target = jrDragTarget(ev);
  if (d.el?.style) {
    if (d.mode === 'resize' && target) d.el.style.height = Math.max(6, target.duration * jrPxPerMin() - 2) + 'px';
    else if (d.mode === 'move') d.el.style.transform = `translate(${ev.clientX - d.x}px, ${ev.clientY - d.y}px)`;
  }
  return target;
}
// Back to the rendered look; the height is the inline one from the render.
function jrDragRestore(d) {
  const el = d?.el;
  if (!el?.style) return;
  el.style.pointerEvents = ''; el.style.transform = ''; el.style.height = d.height0 ?? '';
  el.classList?.remove('jr-visit-dragging');
}
function jrDragCancel() {
  const d = journal.drag;
  journal.drag = null;
  jrDragRestore(d);
  jrRender();
}
// Change only visual density. Booking duration and drag snapping stay in real minutes.
function jrSetGridStep(value) {
  const step = Number(value);
  if (!JR_GRID_STEPS.includes(step) || step === jrGridStep()) return false;
  const grid = jrEl('jrGrid'), oldPxPerMin = jrPxPerMin();
  const oldStart = Number(grid?.querySelector?.('.jr-calendar')?.dataset?.start);
  const anchorMinute = Number.isFinite(oldStart) ? oldStart + (Number(grid.scrollTop) || 0) / oldPxPerMin : null;
  if (journal.drag) {
    if (typeof journal.dragOff === 'function') journal.dragOff();
    const drag = journal.drag;
    journal.drag = null;
    jrDragRestore(drag);
  }
  journal.gridStep = step;
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(JR_GRID_STEP_KEY, String(step)); } catch (_) {}
  jrRender();
  if (anchorMinute != null) {
    const newStart = Number(grid?.querySelector?.('.jr-calendar')?.dataset?.start);
    if (Number.isFinite(newStart)) grid.scrollTop = Math.max(0, (anchorMinute - newStart) * jrPxPerMin());
  }
  if (typeof jrToolbarSync === 'function') jrToolbarSync();
  return true;
}
async function jrDragEnd(ev) {
  const d = journal.drag;
  if (!d) return false;
  const moved = d.moved || Math.abs(ev.clientX - d.x) + Math.abs(ev.clientY - d.y) >= JR_DRAG_THRESHOLD;
  const target = moved ? jrDragTarget(ev) : null;
  journal.drag = null;
  jrDragRestore(d);
  if (!moved) return false;                       // a plain click: the click handler opens the card
  // The click that ends a drag must not open the card. Re-armed after the
  // confirmation too: thinking over the question takes longer than 400 ms.
  const suppress = () => { journal.suppressClickUntil = Date.now() + 400; };
  const r = d.record, length = jrDragLength(r);
  const back = () => { suppress(); jrRender(); return false; };  // the block returns to its place
  if (!target) return back();
  if (target.kind === 'resize') {
    if (target.duration === length) return back();
    // Shortening stays inside the existing interval, so it cannot leave the
    // shift or collide with a neighbour.  Keep the old grid checks for an
    // extension of an otherwise movable record.
    if (target.duration > length) {
      const ctx = jrColumnContext(r.staffId, r.date);
      // A visit already under way may be extended: no «past» check for resize.
      const check = ctx ? jrDropCheck({ record: r, staff: ctx.staff, date: r.date, minute: jrMinutes(r.time), duration: target.duration, records: ctx.records, now: 0 })
        : { ok: false, reason: 'Специалист не найден в сетке.' };
      if (!check.ok) { notify(check.reason, 'err'); return back(); }
    }
    if (!confirm(`Длительность ${length} → ${target.duration} мин?`)) return back();
    suppress();
    return jrDragSave({ sessionId: crypto.randomUUID(), recordId: r.id, edit: { seanceLength: target.duration } });
  }
  const ctx = jrColumnContext(target.staffId, target.date);
  const time = jrTimeLabel(target.minute);
  if (!ctx || (target.staffId === r.staffId && target.date === r.date && time === r.time)) return back();
  const check = jrDropCheck({ record: r, staff: ctx.staff, date: target.date, minute: target.minute, duration: r.duration, records: ctx.records });
  if (!check.ok) { notify(check.reason, 'err'); return back(); }
  const day = target.date === r.date ? '' : ` ${target.date.slice(8, 10)}.${target.date.slice(5, 7)}`;
  if (!confirm(`Перенести запись ${r.clientName} на${day} ${time} к специалисту ${ctx.staff.name || ''}?`)) return back();
  suppress();
  return jrDragSave({ sessionId: crypto.randomUUID(), recordId: r.id, move: { date: target.date, time, staffId: target.staffId } });
}
// Same session endpoint as the forms; saved locally, sent by «Отправить в YClients».
async function jrDragSave(body) {
  if (body.move ? !jrCanMove() : !jrCanEditJournal()) return false;
  try {
    await jrApi('sessions', body);
    notify('Сохранено в журнале.');
    loadJournal({ silent: true });
    return true;
  } catch (e) {
    notify(e.message, 'err');
    jrRender();
    return false;
  } finally {
    journal.suppressClickUntil = Date.now() + 400;
  }
}
function jrDragBegin(el, ev) {
  if (jrIsMobile()) return;      // phone: the finger scrolls; moving goes through the card
  const mode = ev.target?.dataset?.resize ? 'resize' : 'move';
  // Move and resize have separate permissions: a paid/arrived/no-show card can
  // expose only the lower-edge handle, while its body remains a plain click.
  if (mode === 'resize' ? !el?.classList?.contains?.('jr-resizable') : !el?.classList?.contains?.('jr-draggable')) return;
  // A drag whose pointerup was lost (Alt-Tab, system dialog) is closed first.
  if (typeof journal.dragOff === 'function') { journal.dragOff(); if (journal.drag) jrDragCancel(); }
  const date = typeof el.closest === 'function' ? el.closest('.jr-column')?.dataset?.date : undefined;
  if (!jrDragStart(ev, Number(el.dataset.record), mode, date)) return;
  journal.drag.el = el;
  journal.drag.height0 = el.style?.height ?? '';
  ev.preventDefault?.();
  const win = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
  const move = e => {
    // Buttons released outside the page: pointerup never came.
    if (journal.drag?.moved && e.buttons === 0) return cancel();
    jrDragMove(e);
  };
  const up = e => { off(); jrDragEnd(e); };
  const cancel = () => { off(); jrDragCancel(); };
  const key = e => { if (e.key === 'Escape') cancel(); };
  const off = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', cancel);
    document.removeEventListener('keydown', key);
    win?.removeEventListener('blur', cancel);
    if (journal.dragOff === off) journal.dragOff = null;
  };
  journal.dragOff = off;
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('keydown', key);
  win?.addEventListener('blur', cancel);
}
