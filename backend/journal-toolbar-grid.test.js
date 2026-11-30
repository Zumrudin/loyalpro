'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const readPage = file => fs.readFileSync(path.join(__dirname, '../frontend/js/pages', file), 'utf8');
const SOURCES = ['journal.js', 'journal-grid.js'].map(file => ({ file, code: readPage(file) }));

function harness({ storedStep = null, visible = r => r.attendance !== -1 } = {}) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, checked: false,
      scrollTop: 0, scrollLeft: 0, classList: { toggle: jest.fn() },
      addEventListener: jest.fn(), setAttribute: jest.fn(), querySelectorAll: () => [], insertAdjacentHTML: jest.fn(),
      querySelector(selector) {
        if (selector !== '.jr-calendar') return null;
        const match = /class="[^"]*jr-calendar[^"]*" data-start="(\d+)"/.exec(this.innerHTML);
        return match ? { dataset: { start: match[1] } } : null;
      },
    });
    return nodes.get(id);
  };
  const storage = { getItem: jest.fn(() => storedStep), setItem: jest.fn() };
  const context = vm.createContext({
    document: { getElementById: get, body: { dataset: {} } }, Date, URLSearchParams, AbortController,
    setTimeout, clearTimeout, encodeURIComponent, crypto: { randomUUID: () => 'synthetic-uuid' },
    TOKEN: 'synthetic-token', ME: { role: 'owner' }, localStorage: storage,
    fetch: jest.fn(), notify: jest.fn(), confirm: jest.fn(), jrRecordVisible: visible,
    jrToolbarSync: jest.fn(), jrBindStaffMenus: jest.fn(), jrStaffMenuButton: (_s, _d, label) => String(label || ''),
    jrCanEdit: () => false, jrOpen: jest.fn(), jrForm: jest.fn(), jrUpdateDispatchButton: jest.fn(),
    jrLocked: record => ['queued', 'running'].includes(record?.sync?.status) && record.sync.released !== false || record?.sync?.status === 'failed',
  });
  for (const source of SOURCES) vm.runInContext(source.code, context, { filename: source.file });
  return { context, get, storage, run: expression => vm.runInContext(expression, context) };
}

const record = (id, time, attendance, name, duration = 30) => ({
  id, staffId: 1, time, attendance, duration, clientName: name, services: [],
});

test.each([5, 10, 15])('%i-minute scale uses 16px cells and exact non-overlap busy boundaries', step => {
  const h = harness({ storedStep: String(step) });
  const staff = { id: 1, workRanges: [{ start: 480, end: 720 }] };
  const busy = record(1, '09:10', 0, 'Busy', 10);
  h.context.scaleStaff = staff;
  h.context.scaleBusy = busy;
  expect(h.run('jrGridStep() * jrPxPerMin()')).toBe(16);
  expect(h.run(`jrCellState(scaleStaff, ${550 - step}, '2030-04-01', [scaleBusy], 0, ${step})`)).toBe('free');
  expect(h.run(`jrCellState(scaleStaff, 550, '2030-04-01', [scaleBusy], 0, ${step})`)).toBe('busy');
  expect(h.run(`jrCellState(scaleStaff, 560, '2030-04-01', [scaleBusy], 0, ${step})`)).toBe('free');
});

test.each([5, 10, 15])('the %i-minute grid keeps both axes aligned with the decorative quarter-hour lines', step => {
  const h = harness({ storedStep: String(step) });
  const start = 600, end = 660, pxPerMin = 16 / step;
  const staff = { id: 1, workRanges: [{ start, end }] };
  const columns = h.context.jrColumnHtml(staff, '2030-04-02', [], [], start, end, 0);
  const html = h.context.jrCalendarHtml({ start, end, columnCount: 1, headings: '', columns });

  expect(html).toContain('class="jr-hours jr-hours-right" aria-hidden="true"');
  expect(html.match(/aria-label="10:00">10<span class="jr-hour-minutes">00<\/span>/g)).toHaveLength(2);
  expect(html.match(new RegExp(`class="jr-half" style="top:${30 * pxPerMin}px" role="time" aria-label="10:30">30`, 'g'))).toHaveLength(2);
  expect(html.match(new RegExp(`class="jr-hour" style="top:${60 * pxPerMin}px" role="time" aria-label="11:00"`, 'g'))).toHaveLength(2);
  expect(html).not.toMatch(/aria-label="10:(?:15|45)"/);
  const quarterLines = columns.match(/<span class="jr-grid-line jr-grid-line-quarter"[^>]+>/g);
  expect(quarterLines).toEqual([15, 45].map(minute =>
    `<span class="jr-grid-line jr-grid-line-quarter" style="top:${minute * pxPerMin}px" aria-hidden="true">`));
  expect(columns.includes('data-time="10:15"')).toBe(step !== 10);
});

function clockCalendar(dates, start = 0, end = 60) {
  const label = { hidden: true, style: {}, textContent: '' };
  const lines = dates.map(date => ({ hidden: true, style: {}, closest: () => ({ dataset: { date } }) }));
  return {
    label, lines, isConnected: true, dataset: { start, end },
    querySelector: () => label, querySelectorAll: () => lines,
  };
}

test('the time indicator uses Moscow midnight, matches all columns for that date, and stays within grid bounds', () => {
  const h = harness();
  const week = clockCalendar(['2030-04-02', '2030-04-03', '2030-04-04']);
  const day = clockCalendar(['2030-04-03', '2030-04-03']);
  const utcPreviousDay = Date.parse('2030-04-02T21:30:00Z');
  h.context.jrUpdateNow(week, utcPreviousDay);
  h.context.jrUpdateNow(day, utcPreviousDay);

  expect(week.lines.map(line => line.hidden)).toEqual([true, false, true]);
  expect(day.lines.map(line => line.hidden)).toEqual([false, false]);
  expect(week.lines[1].style.top).toBe('32px');
  expect(week.label).toMatchObject({ hidden: false, textContent: '00:30', style: { top: '32px' } });

  h.context.jrUpdateNow(week, Date.parse('2030-04-02T22:00:00Z'));
  expect(week.lines.every(line => line.hidden)).toBe(true);
  expect(week.label.hidden).toBe(true);
  h.context.jrUpdateNow(day, Date.parse('2030-04-01T21:30:00Z'));
  expect(day.lines.every(line => line.hidden)).toBe(true);
  expect(day.label.hidden).toBe(true);
});

test('the indicator refreshes on the minute without re-rendering and clears its timer on navigation', () => {
  const h = harness();
  const calendar = clockCalendar(['2030-04-03']);
  let now = Date.parse('2030-04-02T21:30:10Z');
  let onNavigation;
  const disconnect = jest.fn();
  h.context.Date = class extends Date { static now() { return now; } };
  h.context.MutationObserver = class {
    constructor(callback) { onNavigation = callback; }
    observe() {}
    disconnect() { disconnect(); }
  };
  h.context.setTimeout = jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2).mockReturnValueOnce(3);
  h.context.clearTimeout = jest.fn();
  h.context.document.body.dataset.page = 'journal';
  h.context.jrRender = jest.fn();
  const grid = { querySelector: () => calendar };
  h.context.jrStartNowClock(grid);

  expect(h.context.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 50000);
  expect(calendar.label.textContent).toBe('00:30');
  now += 50000;
  h.context.setTimeout.mock.calls[0][0]();
  expect(calendar.label.textContent).toBe('00:31');
  expect(h.context.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 60000);

  h.context.jrStartNowClock(grid);
  expect(h.context.clearTimeout).toHaveBeenLastCalledWith(2);
  expect(disconnect).toHaveBeenCalledTimes(1);
  h.context.document.body.dataset.page = 'records';
  onNavigation();
  expect(h.context.clearTimeout).toHaveBeenLastCalledWith(3);
  expect(disconnect).toHaveBeenCalledTimes(2);
  expect(h.context.jrRender).not.toHaveBeenCalled();
  expect(h.context.fetch).not.toHaveBeenCalled();
});

test('day scale renders 16px cells, keeps real duration, and hidden records still set bounds and busy cells', () => {
  const h = harness({ storedStep: '5' });
  h.get('jrWorkingOnly').checked = true;
  h.run(`journal.data = {date:'2030-04-01',staff:[{id:1,name:'Test',working:true,workRanges:[{start:480,end:1260}]}],records:[
    {id:1,staffId:1,time:'09:00',attendance:0,duration:60,clientName:'Visible',services:[]},
    {id:2,staffId:1,time:'06:30',attendance:-1,duration:30,clientName:'Hidden early',services:[]},
    {id:3,staffId:1,time:'10:00',attendance:-1,duration:30,clientName:'Hidden busy',services:[]}
  ]}; jrRender()`);

  const html = h.get('jrGrid').innerHTML;
  expect(h.run('jrGridStep()')).toBe(5);
  expect(h.run('jrPxPerMin()')).toBe(3.2);
  expect(html).toContain('data-start="360"');
  expect(html).toContain('data-time="08:05"');
  expect(html).toContain('height:16px');
  expect(html).toContain('data-record="1"');
  expect(html).toContain('height:190px');
  expect(html).not.toContain('Hidden early');
  expect(html).not.toContain('Hidden busy');
  expect(html).not.toContain('data-time="10:00"');
  expect(h.run('journal.data.records[0].duration')).toBe(60);
});

test('week status filtering hides cards while preserving late bounds and occupied cells', () => {
  const h = harness({ storedStep: '10' });
  h.run(`journal.data = {date:'2030-04-01',staff:[],records:[]}; journal.view='week'; journal.week={staff:{id:1,name:'Test'},days:[
    {date:'2030-04-01',working:true,workRanges:[{start:480,end:1260}],records:[
      {id:1,staffId:1,time:'09:00',attendance:0,duration:30,clientName:'Visible',services:[]},
      {id:2,staffId:1,time:'22:10',attendance:-1,duration:30,clientName:'Hidden late',services:[]}
    ]}
  ]}; jrRender()`);

  const html = h.get('jrGrid').innerHTML;
  expect(html).toContain('data-record="1"');
  expect(html).not.toContain('Hidden late');
  expect(html).not.toContain('data-time="22:10"');
  expect(html).toContain('--jr-height:1440px'); // 08:00–23:00 at 1.6 px/min
});

test('scale change persists safely, preserves the visible time, cancels drag, and keeps five-minute snapping', () => {
  const h = harness();
  h.get('jrWorkingOnly').checked = true;
  h.run(`journal.data = {date:'2030-04-01',staff:[{id:1,name:'Test',working:true,workRanges:[{start:480,end:1260}]}],records:[
    {id:1,staffId:1,time:'09:00',attendance:0,duration:60,clientName:'Visible',services:[]}
  ]}; jrRender()`);
  const grid = h.get('jrGrid');
  grid.scrollTop = 240; // 11:45 at the default 16/15 px/min scale.
  const dragOff = jest.fn();
  const dragEl = { style: { pointerEvents: 'none', transform: 'x', height: '99px' }, classList: { remove: jest.fn() } };
  h.context.dragOff = dragOff;
  h.context.dragEl = dragEl;
  h.run(`journal.dragOff=dragOff; journal.drag={record:journal.data.records[0],mode:'move',x:0,y:0,el:dragEl,height0:'94px'}`);

  expect(h.context.jrSetGridStep(5)).toBe(true);
  expect(h.storage.setItem).toHaveBeenCalledWith('loyalpro.journal.gridStep', '5');
  expect(grid.scrollTop).toBe(720);
  expect(dragOff).toHaveBeenCalledTimes(1);
  expect(h.run('journal.drag')).toBeNull();
  expect(dragEl.style.height).toBe('94px');
  expect(h.get('jrGrid').innerHTML).toContain('height:190px');

  h.run(`journal.drag={record:journal.data.records[0],mode:'move',x:0,y:100}; document.elementFromPoint=()=>({closest:()=>({dataset:{staff:'1',date:'2030-04-01'}})})`);
  expect(h.context.jrDragTarget({ clientX: 0, clientY: 116 }).minute).toBe(545); // one 5-minute/16px cell
  h.run('journal.gridStep=10');
  expect(h.context.jrDragTarget({ clientX: 0, clientY: 116 }).minute).toBe(550);
  h.run('journal.gridStep=15');
  expect(h.context.jrDragTarget({ clientX: 0, clientY: 116 }).minute).toBe(555);
  expect(h.run('jrSnap(547)')).toBe(545);
  expect(h.run('journal.data.records[0].duration')).toBe(60);
  expect(h.context.jrSetGridStep(7)).toBe(false);
});

test('load synchronizes the toolbar before and after a successful response', async () => {
  const h = harness();
  h.get('jrDate').value = '2030-04-01';
  h.context.jrApi = jest.fn().mockResolvedValue({ date: '2030-04-01', fetchedAt: '2030-04-01T06:00:00Z', staff: [], records: [] });
  await h.context.loadJournal();
  expect(h.context.jrToolbarSync).toHaveBeenCalledTimes(2);
});

// Empty hours before the first shift should not consume the reference viewport.
test('reference density starts at the earliest shift or hidden visit and retains an empty-day fallback', () => {
  const h = harness();
  expect(h.context.jrBounds([], [{start:600,end:1320}])).toEqual({start:600,end:1320});
  expect(h.context.jrBounds([{time:'09:15',duration:30}], [{start:600,end:1320}])).toEqual({start:540,end:1320});
  expect(h.context.jrBounds([], [])).toEqual({start:480,end:1260});
  expect(h.context.jrBounds([], [{start:1440,end:1500}, {start:NaN,end:1320}])).toEqual({start:480,end:1260});
  expect(h.context.jrBounds([{time:'23:59',duration:1}], [])).toEqual({start:1380,end:1440});
  expect(h.run('60 * jrPxPerMin()')).toBe(64);
});
