'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
// All journal files share ONE global scope in the browser (classic <script>s,
// index.html order). The harness runs them the same way, one script each.
const JR_FILES = ['journal.js', 'journal-toolbar.js', 'journal-grid.js', 'journal-staff-menu.js', 'journal-card.js', 'journal-prescriptions.js', 'journal-forms.js', 'journal-payment.js', 'journal-dispatch.js', 'journal-stock.js', 'journal-visits.js', 'journal-loyalty.js', 'journal-chat.js'];
const readJr = file => fs.readFileSync(path.join(__dirname, '../frontend/js/pages', file), 'utf8');
const JR_SOURCES = JR_FILES.map(file => ({ file, code: readJr(file) }));
const JR_ALL = JR_SOURCES.map(s => s.code).join('\n');
const phoneBundle = fs.readFileSync(path.join(__dirname, '../frontend/vendor/libphonenumber-1.13.19.js'), 'utf8');
const utils = fs.readFileSync(path.join(__dirname, '../frontend/js/core/utils.js'), 'utf8');
function harness(documentOverrides = {}) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, open: false,
      get options() { return Array.from({ length: (this.innerHTML.match(/<option/g) || []).length }); }, selectedOptions: [],
      before: jest.fn(), setAttribute: jest.fn(), setCustomValidity(message) { this.validationMessage = message; }, addEventListener: jest.fn(), querySelectorAll: () => [], insertAdjacentHTML: jest.fn(), showModal() { this.open = true; }, close() { this.open = false; } });
    return nodes.get(id);
  };
  let uuid = 0;
  const context = vm.createContext({ UIEvents: require('../frontend/js/core/ui-events.js'), document: { getElementById: get, createElement: () => ({}), ...documentOverrides }, Date, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, encodeURIComponent, crypto: { randomUUID: () => 'synthetic-uuid-' + (++uuid) }, TOKEN: 'synthetic-token', ME: { role: 'owner', abonementAccess: { sellAbonement: true, redeemAbonement: true, undoAbonement: true } }, fetch: jest.fn(), confirm: jest.fn(() => false) });
  vm.runInContext(utils, context);
  context.notify = jest.fn();
  vm.runInContext(phoneBundle, context);
  for (const s of JR_SOURCES) vm.runInContext(s.code, context, { filename: s.file });
  // Financial request races are covered separately; these tests isolate grid/card APIs.
  context.jrSummaryLoad = jest.fn();
  return { context, get, run: expression => vm.runInContext(expression, context) };
}
// Top-level names of a classic script: a duplicate const/let across files is a
// SyntaxError that kills the whole page; a duplicate function silently wins.
function jrTopLevelNames(code) {
  const out = [];
  for (const m of code.matchAll(/^(?:async\s+function|function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) out.push(m[1]);
  return out;
}
test('journal files: no top-level name is declared twice across files', () => {
  const seen = new Map();
  for (const s of JR_SOURCES) for (const name of jrTopLevelNames(s.code)) {
    expect({ name, file: s.file, other: seen.get(name) || null }).toEqual({ name, file: s.file, other: null });
    seen.set(name, s.file);
  }
  expect(seen.size).toBeGreaterThan(90);
});
test('index.html loads every journal file in order, after the dialog, with a cache buster', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  let last = html.indexOf('id="jrModal"');
  for (const file of JR_FILES) {
    const at = html.search(new RegExp(`src="js/pages/${file.replace('.', '\\.')}\\?v=[^"]+"`));
    expect({ file, found: at > last }).toEqual({ file, found: true });
    last = at;
  }
});
test('overlapping visits use lanes and adjacent visits reclaim a lane', () => {
  const h = harness();
  const records = [{ id: 1, time: '09:00', duration: 60 }, { id: 2, time: '09:30', duration: 60 }, { id: 3, time: '10:00', duration: 30 }, { id: 4, time: '12:00', duration: 60 }];
  const out = h.context.jrLayout(records);
  expect(out.map(r => [r.lane, r.lanes])).toEqual([[0,2],[1,2],[0,2],[0,1]]);
});
test('toolbar: clearing every status hides every appointment without freeing its time', () => {
  const h = harness();
  h.run(`journal.statusFilter = new Set(); journal.data = {
    date:'2030-04-02', staff:[{id:1,name:'Synthetic',working:true,workRanges:[{start:600,end:720}]}],
    records:[{id:8,staffId:1,date:'2030-04-02',clientName:'Synthetic',time:'10:00',duration:60,attendance:0,services:[]}]
  }; jrRender();`);
  expect(h.get('jrGrid').innerHTML).not.toContain('data-record="8"');
  expect(h.context.jrCellState({id:1,workRanges:[{start:600,end:720}]},600,'2030-04-02',h.run('journal.data.records'),0)).toBe('busy');
});
test('toolbar: visible date uses day/month followed by weekday', () => {
  const h = harness();
  h.get('jrDate').value = '2026-11-15';
  h.context.jrToolbarSync();
  expect(h.get('jrDateLabel').textContent).toBe('15 ноября, воскресенье');
});
test('rendering escapes all patient and catalog text', () => {
  const h = harness();
  h.run(`journal.data = { staff: [{id:1,name:'<img src=x onerror=alert(1)>'}], records: [{id:8,staffId:1,clientName:'<script>bad()</script>',time:'10:00',duration:60,attendance:0,services:[{title:'<svg onload=alert(1)>'}]}] }; jrRender();`);
  expect(h.get('jrGrid').innerHTML).not.toContain('<script>');
  expect(h.get('jrGrid').innerHTML).not.toContain('<img');
  expect(h.get('jrGrid').innerHTML).toContain('&lt;script&gt;');
});
test('reference tile keeps time, services and client separate and escapes text and attribute content', () => {
  const h = harness();
  const record = { id: 8, staffId: 1, time: '10:00', duration: 60, technicalBreak: 900, attendance: 0,
    clientName: '<img src=x> "Synthetic"', services: [{ title: '<svg onload=x> & service' }],
    sync: { status: 'failed', errorText: '"><script>bad()</script>' } };
  const html = h.context.jrColumnHtml({ id: 1, workRanges: [] }, '2030-04-01', [record], [record], 600, 720, 0);
  expect(html).toContain('<b class="jr-visit-time">10:00 — 11:00');
  expect(html).toContain('<span class="jr-visit-body"><span class="jr-visit-services">&lt;svg onload=x&gt; &amp; service</span>');
  expect(html).toContain('<span class="jr-visit-client">&lt;img src=x&gt; &quot;Synthetic&quot;</span>');
  expect(html).toContain('&quot;&gt;&lt;script&gt;bad()&lt;/script&gt;');
  expect(html).toContain('jr-sync-failed-note');
  expect(html).not.toMatch(/<(?:img|svg|script)\b/);
  expect(html).toContain('Технический перерыв 15 мин');
  expect(html).not.toContain('10:00 — 11:15');
});
test.each([
  ['23:30', 120, false, 1380, 1440, '23:30 — 24:00'],
  ['00:00', 90, true, 0, 180, '00:00 — 01:30'],
  ['10:00', 5, false, 600, 660, '10:00 — 10:05'],
])('reference tile shows the visible segment for %s (%i minutes, continued=%s)', (time, duration, continued, start, end, range) => {
  const h = harness();
  const record = { id: 8, staffId: 1, time, duration, continued, technicalBreak: 900, attendance: 0, clientName: 'Synthetic', services: [] };
  const html = h.context.jrColumnHtml({ id: 1, workRanges: [] }, '2030-04-01', [record], [record], start, end, 0);
  expect(html).toContain(`<b class="jr-visit-time">${range}</b>`);
  expect(html).toContain(`aria-label="${range}, Synthetic`);
  if (continued) {
    expect(html).toContain('Продолжение');
    expect(html).not.toContain('class="jr-break-band"');
  }
  expect(record.duration).toBe(duration);
});
test('staff heading renders a safe photo with permanent initials and escapes specialization', () => {
  const h = harness();
  const html = h.context.jrHeadingIdentity({ id: 1, name: 'Synthetic Staff', avatar: 'https://images.example.invalid/staff.png?a=1&b=2',
    specialization: '<img src=x> "Role"' }, '2030-04-01');
  expect(html).toContain('<span class="jr-heading-avatar" aria-hidden="true"><span>SS</span><img');
  expect(html).toContain('src="https://images.example.invalid/staff.png?a=1&amp;b=2"');
  expect(html).toContain('alt=""');
  expect(html).toContain('referrerpolicy="no-referrer"');
  expect(html).toContain('<small class="jr-heading-specialization">&lt;img src=x&gt; &quot;Role&quot;</small>');
  expect(html).toContain('data-staff-menu-toggle');
  expect(html).not.toContain('<img src=x>');
});
test.each([undefined, '', 'http://images.example.invalid/a.png', '//images.example.invalid/a.png',
  'javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'https://', 'https://user:password@images.example.invalid/a.png',
])('staff heading rejects unsafe or absent photo %s and retains initials', avatar => {
  const h = harness();
  const html = h.context.jrHeadingIdentity({ id: 1, name: 'Synthetic Staff', avatar }, '2030-04-01');
  expect(html).not.toContain('<img');
  expect(html).toContain('<span>SS</span>');
});
test('staff heading without a name has a neutral avatar fallback', () => {
  const h = harness();
  expect(h.context.jrHeadingIdentity({ id: 1 }, '2030-04-01')).toContain('<span>?</span>');
});
test('staff photo failures reveal the existing initials for failed cached and newly loading images', () => {
  const h = harness();
  const cached = { complete: true, naturalWidth: 0, hidden: false, addEventListener: jest.fn() };
  const loading = { complete: false, hidden: false, addEventListener: jest.fn() };
  const healthy = { complete: true, naturalWidth: 64, hidden: false, addEventListener: jest.fn() };
  const grid = h.get('jrGrid');
  grid.querySelectorAll = selector => selector === '.jr-heading-avatar img' ? [cached, loading, healthy] : [];
  h.context.jrBindGrid(grid);
  expect(cached.hidden).toBe(true);
  expect(healthy.hidden).toBe(false);
  expect(loading.hidden).toBe(false);
  const [event, onError, options] = loading.addEventListener.mock.calls[0];
  expect(event).toBe('error');
  expect(options).toEqual({ once: true });
  onError();
  expect(loading.hidden).toBe(true);
});
test('old date response cannot overwrite newer date', async () => {
  const h = harness(); let resolveFirst;
  h.context.jrApi = jest.fn().mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; })).mockResolvedValueOnce({ date: '2030-04-02', fetchedAt: '2030-04-02T06:00:00Z', staff: [], records: [] });
  h.get('jrDate').value = '2030-04-01'; const first = h.context.loadJournal();
  h.get('jrDate').value = '2030-04-02'; await h.context.loadJournal();
  resolveFirst({ date: '2030-04-01', fetchedAt: '2030-04-01T06:00:00Z', staff: [], records: [] }); await first;
  expect(h.run('journal.data.date')).toBe('2030-04-02');
});
test('repeated Escape uses the draft guard before native dialog dismissal', () => {
  const h = harness();
  h.run("journal.session = { sessionId: 'draft', edit: { comment: 'unsaved' } }");
  h.get('jrModal').open = true;
  const listener = h.get('jrModal').addEventListener.mock.calls.find(([name]) => name === 'keydown')[1];
  for (let i = 0; i < 3; i++) {
    const event = { key: 'Escape', preventDefault: jest.fn(), stopPropagation: jest.fn() };
    listener(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    expect(h.get('jrModal').open).toBe(true);
    expect(h.run('journal.session.edit.comment')).toBe('unsaved');
  }
  expect(h.run('journal.closeAsk')).toBe(true);
  const ignored = { key: 'Escape', defaultPrevented: true, preventDefault: jest.fn() };
  listener(ignored);
  expect(ignored.preventDefault).not.toHaveBeenCalled();
});
test('old card response cannot reopen closed modal', async () => {
  const h = harness(); let resolve;
  h.context.jrApi = jest.fn(() => new Promise(r => { resolve = r; }));
  const open = h.context.jrOpen(8); h.context.jrClose();
  resolve({ id: 8, clientName: 'STALE', services: [] }); await open;
  expect(h.get('jrModal').open).toBe(false);
  expect(h.get('jrModalBody').innerHTML).not.toContain('STALE');
});
test('double submit performs one request; lost response keeps the session key, a rejection renews it', async () => {
  const h = harness(); let reject;
  h.context.jrApi = jest.fn(() => new Promise((_, r) => { reject = r; }));
  h.run(`journal.session = {sessionId:'synthetic-session',recordId:8}`);
  const body = { sessionId: 'synthetic-session', recordId: 8, status: 'confirm' };
  const first = h.context.jrSave(body); await h.context.jrSave(body);
  expect(h.context.jrApi).toHaveBeenCalledTimes(1);
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', body);
  reject(new Error('synthetic timeout')); await first;
  expect(h.run('journal.session.sessionId')).toBe('synthetic-session');
  expect(h.get('jrModalError').textContent).toBe('synthetic timeout');
  const rejected = Object.assign(new Error('Время занято'), { status: 409, code: 'busy' });
  h.context.jrApi.mockRejectedValueOnce(rejected); await h.context.jrSave(body);
  expect(h.run('journal.session.sessionId')).not.toBe('synthetic-session');
  expect(h.get('jrModalError').textContent).toBe('Время занято');
});
test('journal is mounted separately, in both navigation menus, with script after dialog', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  expect((html.match(/data-p="journal"/g) || [])).toHaveLength(2);
  expect(html).toContain('id="page-records"');
  expect(html.indexOf('id="jrModal"')).toBeLessThan(html.indexOf('src="js/pages/journal.js'));
});

test('default filter shows only working specialists and never resurrects removed staff from records', () => {
  const h = harness(); h.get('jrWorkingOnly').checked = true;
  h.run(`journal.data = {staff:[{id:1,working:true},{id:2,working:false}],records:[{staffId:99,staffName:'Excluded'}]}`);
  expect(h.context.jrStaffList().map(s => s.id)).toEqual([1]);
  h.get('jrWorkingOnly').checked = false;
  expect(h.context.jrStaffList().map(s => s.id)).toEqual([1,2]);
});
test('quarter cells respect breaks, past time and appointments hidden by search', () => {
  const h = harness();
  const staff = {id:1,workRanges:[{start:540,end:600},{start:660,end:720}]};
  const record = {staffId:1,time:'09:30',duration:30};
  expect(h.context.jrCellState(staff,540,'2030-04-01',[record],0)).toBe('free');
  expect(h.context.jrCellState(staff,570,'2030-04-01',[record],0)).toBe('busy');
  expect(h.context.jrCellState(staff,600,'2030-04-01',[],0)).toBe('break');
  expect(h.context.jrCellState(staff,720,'2030-04-01',[],0)).toBe('off');
  expect(h.context.jrCellState(staff,525,'2030-04-01',[],0)).toBe('off');
  expect(h.context.jrCellState(staff,540,'2030-04-01',[],Date.parse('2030-04-01T10:00:00+03:00'))).toBe('past');
});
test('grid click passes exact staff, date and quarter-hour into creation form', () => {
  const h = harness();
  h.run(`journal.data = {date:'2030-04-01',staff:[{id:1,working:true,workRanges:[{start:540,end:720}]}],records:[]}`);
  h.context.jrForm = jest.fn(); h.context.jrGridCreate(1,'09:15');
  expect(h.context.jrForm).toHaveBeenCalledWith(null,{staffId:1,time:'09:15',date:'2030-04-01'});
  h.context.jrGridCreate(1,'08:00'); expect(h.context.jrForm).toHaveBeenCalledTimes(1);
});
test('grid renders 15-minute cells and a hidden booking does not become clickable', () => {
  const h = harness(); h.get('jrSearch').value = 'no match';
  h.run(`journal.data = {date:'2030-04-01',staff:[{id:1,name:'Test',working:true,workRanges:[{start:540,end:720}]}],records:[{id:8,staffId:1,time:'09:30',duration:30,clientName:'Test',services:[]}]};jrRender()`);
  expect(h.get('jrGrid').innerHTML).toContain('data-time="09:15"');
  expect(h.get('jrGrid').innerHTML).toContain('data-time="10:00"');
  expect(h.get('jrGrid').innerHTML).not.toContain('data-time="09:30"');
  expect(h.get('jrGrid').innerHTML).not.toContain('data-time="09:45"');
});
test('clicked time stays unconfirmed until server checks the selected services', async () => {
  const h = harness();
  h.run(`journal.data = {staff:[{id:1,name:'Test'}],services:[{id:7,title:'Test',staffIds:[1],duration:60}]};jrForm(null,{staffId:1,time:'09:15',date:'2030-04-01'})`);
  expect(h.get('jrStaff').value).toBe('1');
  expect(h.get('jrFormDate').value).toBe('2030-04-01');
  // Real DOM reflects the disabled attribute; assert it is present in markup.
  expect(h.get('jrModalBody').innerHTML).toContain('id="jrApply" disabled');
  h.get('jrServices').selectedOptions = [{value:'7'}];
  h.context.jrApi = jest.fn().mockResolvedValue({duration:60,slots:['09:15','09:30']});
  await h.context.jrFindSlots();
  expect(h.get('jrTime').value).toBe('09:15'); expect(h.get('jrApply').disabled).toBe(false);
  h.context.jrApi.mockResolvedValue({duration:60,slots:['09:30']});
  await h.context.jrFindSlots();
  expect(h.get('jrApply').disabled).toBe(true);
  expect(h.get('jrSlotInfo').textContent).toContain('09:15 недоступно');
});

test('appointment card preserves real actions and exposes unavailable features as disabled placeholders', () => {
  const h = harness();
  const html = h.context.jrAppointmentCard({id:8,staffId:1,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[{title:'Test service',cost:500}],comment:''});
  expect(html).toContain('id="jrMove"');
  expect(html).toContain('data-attendance="2"');
  expect(html).toContain('id="jrCancel"');
  const placeholders = html.match(/<button[^>]*class="jr-placeholder[^>]*>/g);
  expect(placeholders.length).toBeGreaterThan(0);
  expect(html).toContain('id="jrConsumablesOpen"');
  expect(html).toContain('id="jrTabGoods"');
  expect(placeholders.every(button => button.includes(' disabled') && button.includes('type="button"'))).toBe(true);
  expect(html).not.toContain('Оплачено 0');
});
test('card escapes notes inside textarea and never re-enables arrived/paid visit editing', () => {
  const h = harness();
  const html = h.context.jrAppointmentCard({staffName:'Test',clientName:'<img src=x>',attendance:1,paid:true,services:[],comment:'</textarea><script>bad()</script>'});
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<img');
  expect(html).toContain('&lt;/textarea&gt;');
  expect(html).not.toContain('id="jrMove"');
  expect(html).not.toContain('id="jrConfirm"');
  expect(html).not.toContain('id="jrCancel"');
});
test('wide card action callbacks still go through confirmation and existing move flow', async () => {
  const h = harness();
  const record = {id:8,staffId:1,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[],version:'test'};
  h.context.jrApi = jest.fn().mockResolvedValue(record);
  await h.context.jrOpen(8);
  expect(h.get('jrModal').className).toContain('jr-dialog-wide');
  h.context.jrForm = jest.fn(); h.get('jrMove').onclick();
  expect(h.context.jrForm).toHaveBeenCalledWith(record,{carry:null});
  h.get('jrCancel').onclick();
  expect(h.run('journal.draft.action')).toBe('cancel');
  expect(h.get('jrModal').className).toBe('jr-dialog');
  expect(h.context.jrApi).toHaveBeenCalledTimes(1); // opening/confirming UI never writes
});
test('create form contains one form with client fields, comment and real submit action', () => {
  const h = harness();
  h.run(`journal.data = {staff:[{id:1,name:'Test'}],services:[]};jrForm(null,{staffId:1,time:'09:15',date:'2030-04-01'})`);
  const html = h.get('jrModalBody').innerHTML;
  expect((html.match(/<form /g)||[])).toHaveLength(1);
  for (const id of ['jrName','jrPhone','jrComment','jrStaff','jrFormDate','jrServices','jrApply']) {
    expect((html.match(new RegExp('id="'+id+'"','g'))||[])).toHaveLength(1);
  }
  expect(html).toContain('type="submit"');
  expect(h.get('jrModal').className).toContain('jr-dialog-wide');
});
test('deleted record does not claim to be waiting or offer status changes', () => {
  const h = harness();
  const html = h.context.jrStatusBar({deleted:true,attendance:0},false);
  expect(html).toContain('Запись удалена'); expect(html).not.toContain('Ожидание');
});

test('selected existing client keeps exact full name and phone on booking submission', () => {
  const h = harness();
  h.run(`journal.data={staff:[{id:1,name:'Test'}],services:[]}; jrForm(null,{staffId:1,date:'2030-04-01'})`);
  h.context.jrSelectClient({name:'Synthetic Family Given Middle',phone:'70000000000',email:'test@example.invalid',visits_count:4});
  h.context.jrSave = jest.fn();
  h.get('jrForm').onsubmit({preventDefault(){}});
  expect(h.context.jrSave.mock.calls[0][0].create).toMatchObject({clientName:'Synthetic Family Given Middle',clientPhone:'70000000000'});
  expect(h.get('jrName').readOnly).toBe(true);
  expect(h.get('jrEmail').value).toBe('test@example.invalid');
  h.context.jrSelectClient(null);
  expect(h.get('jrName').value).toBe('');
  expect(h.get('jrPhone').readOnly).toBe(false);
});
test('new client name fields compose full name without blank components', () => {
  const h=harness();
  h.run(`journal.data={staff:[],services:[]};jrForm(null)`);
  h.get('jrSurname').value=' Synthetic '; h.get('jrName').value=' Test '; h.get('jrCountry').value='US'; h.get('jrPhone').value='2025550100';
  h.context.jrSave=jest.fn();h.get('jrForm').onsubmit({preventDefault(){}});
  expect(h.context.jrSave.mock.calls[0][0].create.clientName).toBe('Synthetic Test');
});
test('late client search response cannot overwrite newer search or a closed modal', async () => {
  const h=harness();let resolve;
  h.context.fetch.mockImplementationOnce(()=>new Promise(r=>{resolve=r})).mockResolvedValueOnce({ok:true,json:async()=>({clients:[{name:'LATEST',phone:''}]})});
  const first=h.context.jrLoadClients('first'); await h.context.jrLoadClients('latest');
  resolve({ok:true,json:async()=>({clients:[{name:'STALE',phone:''}]})});await first;
  expect(h.get('jrClientResults').innerHTML).toContain('LATEST');
  expect(h.get('jrClientResults').innerHTML).not.toContain('STALE');
  h.context.fetch.mockImplementationOnce(()=>new Promise(r=>{resolve=r}));
  const closed=h.context.jrLoadClients();h.context.jrClose();h.get('jrClientResults').innerHTML='CLOSED';
  resolve({ok:true,json:async()=>({clients:[{name:'STALE'}]})});await closed;
  expect(h.get('jrClientResults').innerHTML).toBe('CLOSED');
});
test('create form offers five previous clients independently of search and handles load failure', async () => {
  const h = harness();
  expect(h.context.jrCreateClientPanel()).toContain('Предыдущие клиенты');
  const clients = Array.from({length: 6}, (_, i) => ({name: 'Fixture ' + i}));
  h.context.fetch.mockResolvedValueOnce({ok: true, json: async () => ({clients})});
  await h.context.jrLoadPreviousClients();
  const panel = h.get('jrPreviousClients');
  expect(panel.innerHTML).toContain('Fixture 4');
  expect(panel.innerHTML).not.toContain('Fixture 5');
  h.context.fetch.mockResolvedValueOnce({ok: false});
  await h.context.jrLoadPreviousClients();
  expect(panel.textContent).toContain('Не удалось загрузить');
});
test('client search escapes untrusted data and handles API failure without patient output', async () => {
  const h=harness();
  h.context.fetch.mockResolvedValueOnce({ok:true,json:async()=>({clients:[{name:'<script>bad()</script>',phone:'<img>'}]})});
  await h.context.jrLoadClients();
  expect(h.get('jrClientResults').innerHTML).toContain('&lt;script&gt;');
  expect(h.get('jrClientResults').innerHTML).not.toContain('<img>');
  h.context.fetch.mockResolvedValueOnce({ok:false});await h.context.jrLoadClients();
  expect(h.get('jrClientResults').textContent).toContain('Не удалось');
});
test('service tiles filter by specialist/search and display staff duration/price', () => {
  const h=harness();h.get('jrStaff').value='1';
  h.run(`journal.data={services:[{id:7,title:'Synthetic service',duration:60,priceMin:500,staffIds:[1],staffDetails:[{id:1,duration:30,priceMin:700}]},{id:8,title:'Foreign specialist service',staffIds:[2]}]}`);
  h.context.jrRenderServiceChoices();
  expect(h.get('jrQuickServices').innerHTML).toContain('30 мин · 700 ₽');
  expect(h.get('jrQuickServices').innerHTML).not.toContain('Foreign');
  h.get('jrServiceSearch').value='missing';h.context.jrRenderServiceChoices();
  expect(h.get('jrQuickServices').innerHTML).toContain('Услуги не найдены');
});
test('end time follows verified service duration', () => {
  const h=harness();h.get('jrTime').value='09:15';h.run('journal.duration=90');h.context.jrUpdateEndTime();
  expect(h.get('jrEndTime').value).toBe('10:45');expect(h.get('jrDuration').value).toBe('90 мин');
});
test('saved service duration does not change when current catalog settings change',()=>{
 const h=harness();
 h.run(`journal.data={services:[{id:7,yclientsId:70,duration:90,staffDetails:[{id:1,duration:120}]}]}`);
 expect(h.context.jrServiceDuration({staffId:1,duration:30,services:[{id:70}]},{id:70})).toBe(30);
 expect(h.context.jrServiceDuration({staffId:1,duration:60,services:[{id:70},{id:80}]},{id:70})).toBe(null);
 expect(h.context.jrServiceDuration({staffId:1,duration:60,services:[{id:70},{id:80}]},{id:70,seance_length:900})).toBe(15);
});

test('all services renders nested local categories and keeps uncategorized services accessible', () => {
  const h = harness();
  h.run(`journal.data={categories:[{id:10,title:'Parent'},{id:11,parent_id:10,title:'Child'},{id:12,title:'Empty'}]}`);
  const html = h.context.jrServiceCategoryTree([{id:1,title:'Nested service',categoryId:11},{id:2,title:'No category'}],s=>`<button>${s.title}</button>`,'');
  expect(html).toMatch(/Parent[\s\S]*Child[\s\S]*Nested service/);
  expect(html).not.toContain('Empty');expect(html).toContain('Без категории');expect(html).toContain('No category');
});
test('category search includes descendants, opens matching paths and escapes category names', () => {
  const h = harness();
  h.run(`journal.data={categories:[{id:10,title:'<img> Parent'},{id:11,parent_id:10,title:'Child'}]}`);
  const choices=[{id:1,title:'Needle',categoryId:11},{id:2,title:'Other'}];
  const html=h.context.jrServiceCategoryTree(choices,s=>s.title,'parent');
  expect(html).toContain('Needle');expect(html).not.toContain('Other');expect(html).toContain('&lt;img&gt;');expect(html).not.toContain('<img>');
  expect((html.match(/ open>/g)||[])).toHaveLength(2);
  const retained=h.context.jrServiceCategoryTree(choices,s=>s.title,'',new Set(['10','11']));
  expect((retained.match(/ open>/g)||[])).toHaveLength(2);
});
test('category service buttons preserve selection and remain scoped to selected specialist', () => {
  const h=harness();h.get('jrStaff').value='1';
  h.run(`journal.data={categories:[{id:10,title:'Visible'},{id:20,title:'Other specialist'}],services:[{id:7,title:'Selected service',categoryId:10,staffIds:[1]},{id:8,title:'Excluded service',categoryId:20,staffIds:[2]}]}`);
  h.get('jrServices').selectedOptions=[{value:'7'}];h.context.jrRenderServiceChoices();
  const html=h.get('jrAllServices').innerHTML;
  expect(html).toContain('data-service-id="7"');expect(html).toContain('aria-pressed="true"');
  expect(html).not.toContain('Excluded service');expect(html).not.toContain('Other specialist');
});

test('line totals use quantity, discount and manual total without trusting impossible totals', () => {
 const h=harness();
 expect(h.context.jrLineCalculation({quantity:2,unitPrice:100.01,discount:10,mode:'discount'})).toMatchObject({total:180.02,gross:200.02});
 expect(h.context.jrLineCalculation({quantity:2,unitPrice:100,discount:0,total:150,mode:'total'})).toMatchObject({total:150,discount:25});
 expect(h.context.jrLineCalculation({quantity:1,unitPrice:100,total:101,mode:'total'})).toBe(null);
});
test('editable line state survives catalog search and is submitted with internal service IDs', () => {
 const h=harness();h.run(`journal.data={serviceSource:'internal',staff:[{id:1,name:'Synthetic'}],services:[{id:70,title:'Synthetic',staffIds:[1],priceMin:100,duration:30}]};jrForm(null,{staffId:1,date:'2030-04-01'})`);
 h.get('jrServices').selectedOptions=[{value:'70'}];h.context.jrRenderServiceChoices();
 h.run(`journal.lines[70].quantity=2;journal.lines[70].unitPrice=200;journal.lines[70].discount=10`);
 h.get('jrServiceSearch').value='missing';h.context.jrRenderServiceChoices();
 expect(h.get('jrServiceSelection').innerHTML).toContain('value="360"');
 h.context.jrSave=jest.fn();h.get('jrForm').onsubmit({preventDefault(){}});
 expect(h.context.jrSave.mock.calls[0][0].create.lines).toEqual([expect.objectContaining({serviceId:70,quantity:2,unitPrice:200,discount:10})]);
});
test('stalled fetch exits with a bounded error and clears timer',async()=>{
 jest.useFakeTimers();try{
 const h=harness();h.context.fetch.mockImplementation((url,options)=>new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{const e=new Error();e.name='AbortError';reject(e)})));
 const request=h.context.jrApi('payments/8');const result=expect(request).rejects.toThrow('Время ожидания');
 await jest.advanceTimersByTimeAsync(45000);await result;expect(jest.getTimerCount()).toBe(0);
 }finally{jest.useRealTimers();}
});
test('unavailable buttons use ordinary disabled cursor, only active requests show wait',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../frontend/css/journal.css'),'utf8');
 expect(css).not.toContain('.jr-dialog button:disabled{opacity:.5;cursor:wait}');
 expect(css).toContain('.jr-dialog.jr-payment-busy .jr-pay-method:disabled{cursor:wait}');
 for (const cls of ['.jr-visit-syncing','.jr-visit-failed','.jr-sync-alert','.jr-pay-queued']) expect(css).toContain(cls);
});
test('index bumps journal stylesheet cache buster',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../frontend/index.html'),'utf8');
 expect(html).toMatch(/css\/journal\.css\?v=[^"]+"/);
});

// ---- Local-first sessions (2026-11-10) ----
function createForm(h) {
 h.run(`journal.data={serviceSource:'internal',staff:[{id:1,name:'Synthetic'}],services:[{id:70,title:'Synthetic',staffIds:[1],priceMin:100,duration:30}]};jrForm(null,{staffId:1,date:'2030-04-01'})`);
 h.get('jrServices').selectedOptions=[{value:'70'}];h.context.jrRenderServiceChoices();
 h.get('jrTime').value='09:15';h.run(`journal.slots=['09:15']`);
 h.get('jrName').value='Synthetic';h.get('jrCountry').value='US'; h.get('jrPhone').value='2025550100';
 h.context.loadJournal=jest.fn();
}
function createOptions(extra={}) {
 return {local:true,recordId:null,items:[{title:'Synthetic',quantity:1,total:100}],due:100,paid:[],pending:[],history:[],version:null,
  methods:[{method:'account',id:9,title:'Synthetic bank',cash:false,available:true,limit:100,requiresArrivalConfirmation:false,unavailableReason:null,balance:null},
   {method:'account',id:5,title:'Synthetic cash',cash:true,available:true,limit:100,requiresArrivalConfirmation:false,unavailableReason:null,balance:null},
   {method:'loyalty_card',id:10,title:'Бонусы',cash:false,available:true,limit:30,requiresArrivalConfirmation:false,unavailableReason:null,balance:200}],...extra};
}
const passOption = {passId:7,number:'TEST-7',title:'<Synthetic pass>',serviceId:44,serviceTitle:'Synthetic service',quantity:2,amount:60,remaining:4,version:'a'.repeat(64)};
const passChoice = {passId:7,serviceId:44,version:passOption.version};
function passPaymentOptions(applied = false) {
 const options = createOptions();
 const due = applied ? 40 : 100;
 return { ...options, due, abonements: applied ? [] : [passOption], appliedAbonements: applied ? [passOption] : [],
  items: [
   {title:'Synthetic service',quantity:2,unitPrice:30,total:applied ? 0 : 60,discount:applied ? 60 : 0,discountPercent:applied ? 100 : 0,...(applied ? {abonementTitle:passOption.title} : {})},
   {title:'Other service',quantity:1,unitPrice:40,total:40},
  ],
  summary:{gross:100,discount:100-due,total:due},
  methods:options.methods.map(method => ({...method,limit:Math.min(method.limit,due)})),
 };
}
test.each([
  [{ redeemAbonement:true }, true, false],
  [{ undoAbonement:true }, false, true],
  [undefined, false, false],
])('cashier visit can apply and undo passes independently with %j', async (access, redeem, undo) => {
  const h = harness();
  h.context.ME = { role:'admin_cashier', abonementAccess:access };
  h.run('journal.data = { appointmentAccess: { editDiscount: false } }');
  const options = { ...passPaymentOptions(), savedAbonements:[passOption] };
  h.context.jrApi = jest.fn().mockResolvedValueOnce(options).mockResolvedValue({ options });
  await h.context.jrOpenPayment(8);
  const html = h.get('jrModalBody').innerHTML;
  expect(html.includes('data-apply-abonement')).toBe(redeem);
  expect(html.includes('data-undo-pass')).toBe(undo);
  await h.context.jrChooseAbonement(0);
  await h.context.jrUndoPass(0);
  expect(h.context.jrApi.mock.calls.slice(1).map(([, body]) => ({
    abonements: body.abonements, removeAbonements: body.removeAbonements,
  }))).toEqual(redeem ? [{ abonements:[passChoice] }] : undo ? [{ removeAbonements:[{ passId:7,version:passOption.version }] }] : []);
});
test('cashier can open an abonement sale from the journal without the goods sale', async () => {
  const h = harness({ querySelectorAll: () => [] });
  h.context.ME = { role:'admin_cashier', abonementAccess:{ sellAbonement:true } };
  h.context._navAllowed = jest.fn(() => false);
  h.context.stockSaleOpen = jest.fn(async () => { h.get('stockSaleModal').open = true; });
  const plus = h.get('jrSummaryPlus');
  h.context.jrToolbarSummarySync();
  await h.context.jrOpenSale('goods', plus);
  await h.context.jrOpenSale('abonement', plus);
  expect(h.context.stockSaleOpen.mock.calls).toEqual([[{ kind:'abonement', fromJournal:true }]]);
});
test('a visit goods sale shows the separate legacy abonement permissions', () => {
  const h = harness();
  h.context.ME = { role:'admin', abonementAccess:{ refundAbonement:true } };
  h.context.stockMoney = String;
  h.run(`jrStockState.record = { id: 8 }; jrStockState.goods = {
    lines: [{ kind:'abonement', documentId:32, title:'Synthetic', qty:1, price:40 }],
    documents: [{ id:32, outstanding:40 }, { id:33, outstanding:20 }],
  }; jrStockRenderLines();`);
  expect(h.get('jrGoodsPayment').innerHTML).not.toContain('data-jr-good-pay="32"');
  expect(h.get('jrGoodsPayment').innerHTML).toContain('data-jr-good-pay="33"');
  expect(h.get('jrGoodsLines').innerHTML).toMatch(/data-jr-good-field="price"[^>]+disabled/);
  expect(h.get('jrGoodsLines').innerHTML).not.toMatch(/data-jr-good-remove="0"[^>]+disabled/);
});
test('eligible pass appears automatically, explicit preview discounts the full service, and save includes cash for the remainder', async () => {
 const h=harness();h.context.loadJournal=jest.fn();
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce(passPaymentOptions())
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)})
  .mockResolvedValueOnce({outboxId:6,recordId:-8,status:'queued'});
 await h.context.jrOpenPayment(-8);
 const html=h.get('jrModalBody').innerHTML;
 expect(html).toContain('&lt;Synthetic pass&gt;');
 expect(html).toContain('Synthetic service');
 expect(html).toContain('data-apply-abonement');
 expect(h.context.jrApi.mock.calls).toEqual([['payments/-8?local=1']]);
 await h.context.jrChooseAbonement(0);
 const body={sessionId:h.run('journal.session.sessionId'),recordId:-8,abonements:[passChoice]};
 expect(h.context.jrApi.mock.calls[1]).toEqual(['sessions/validate',body]);
 expect(h.get('jrModalBody').innerHTML).toContain('скидка −60 ₽ (100 %)');
 expect(h.get('jrModalBody').innerHTML).toContain('data-remove-abonement');
 expect(h.run('journal.payment.data.due')).toBe(40);
 h.context.jrPayMethod(1);
 expect(h.run('journal.payment.data.due')).toBe(0);
 await h.context.jrPayDone();
 expect(h.context.jrApi.mock.calls[2]).toEqual(['sessions',{...body,payments:[{method:'account',methodId:5,amount:40}]}]);
});
test('undoing the last draft pass reloads a saved visit and discards the selection', async () => {
 const h=harness();h.context.loadJournal=jest.fn();
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce(passPaymentOptions())
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)})
  .mockResolvedValueOnce(passPaymentOptions());
 await h.context.jrOpenPayment(8);
 await h.context.jrChooseAbonement(0);
 expect(h.context.jrSessionPending()).toBe(true);
 await h.context.jrChooseAbonement(0,true);
 expect(h.context.jrApi.mock.calls[2]).toEqual(['payments/8?local=1']);
 expect(h.context.jrSessionPending()).toBe(false);
 expect(h.run('journal.payment.data.due')).toBe(100);
 expect(h.context.jrSessionBody()).not.toHaveProperty('abonements');
});
test('a conflict keeps the bill and staged selections, then refresh restores eligibility before retry', async () => {
 const h=harness();
 const refreshed=passPaymentOptions();
 const version='b'.repeat(64);
 refreshed.abonements=[{...passOption,version}];
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce(passPaymentOptions())
  .mockRejectedValueOnce(Object.assign(new Error('Абонемент изменился.'),{status:409}))
  .mockResolvedValueOnce(refreshed)
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)});
 await h.context.jrOpenPayment(8);
 await h.context.jrChooseAbonement(0);
 expect(h.get('jrModalError').textContent).toBe('Абонемент изменился.');
 expect(h.get('jrModalBody').innerHTML).toContain('jrPayReloadAbonements');
 expect(h.run('journal.payment.data.due')).toBe(100);
 expect(h.context.jrSessionPending()).toBe(false);
 await h.get('jrPayReloadAbonements').onclick();
 expect(h.context.jrApi.mock.calls[2]).toEqual(['payments/8?local=1']);
 await h.context.jrChooseAbonement(0);
 expect(h.context.jrApi.mock.calls[3][1].abonements).toEqual([{...passChoice,version}]);
});
test('pass-only save retries a lost response using the original session id and selection', async () => {
 const h=harness();h.context.loadJournal=jest.fn();
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce(passPaymentOptions())
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)})
  .mockRejectedValueOnce(new Error('Нет связи'))
  .mockResolvedValueOnce({outboxId:6,recordId:8,status:'queued',duplicate:true});
 await h.context.jrOpenPayment(8);
 await h.context.jrChooseAbonement(0);
 await h.context.jrPayDone();
 expect(h.get('jrModal').open).toBe(true);
 expect(h.get('jrModalError').textContent).toBe('Нет связи');
 await h.context.jrPayDone();
 expect(h.context.jrApi.mock.calls[2]).toEqual(['sessions',{sessionId:expect.any(String),recordId:8,abonements:[passChoice]}]);
 expect(h.context.jrApi.mock.calls[3]).toEqual(h.context.jrApi.mock.calls[2]);
 expect(h.get('jrModal').open).toBe(false);
});
test('changed pass on saving offers refresh and keeps the selected pass visible', async () => {
 const h=harness();
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce(passPaymentOptions())
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)})
  .mockRejectedValueOnce(Object.assign(new Error('Абонемент изменился.'),{status:409,code:'abonement_changed'}))
  .mockResolvedValueOnce(passPaymentOptions());
 await h.context.jrOpenPayment(8);
 await h.context.jrChooseAbonement(0);
 await h.context.jrPayDone();
 expect(h.context.jrSessionPending()).toBe(true);
 expect(h.get('jrModalBody').innerHTML).toContain('Сбросить выбор и обновить абонементы');
 expect(h.get('jrModalBody').innerHTML).toContain('data-remove-abonement');
 await h.get('jrPayReloadAbonements').onclick();
 expect(h.context.jrSessionPending()).toBe(false);
 expect(h.run('journal.payment.data.due')).toBe(100);
});
test.each(['admin_cashier','admin'])('pass choices are unavailable without the redeem permission for %s', async role => {
 const h=harness();h.context.ME.role=role;
 h.context.ME.abonementAccess.redeemAbonement = false;
 h.run("journal.data = { appointmentAccess: { editDiscount: true } };");
 h.context.jrApi=jest.fn().mockResolvedValue(passPaymentOptions());
 await h.context.jrOpenPayment(8);
 expect(h.get('jrModalBody').innerHTML).not.toContain('TEST-7');
 await h.context.jrChooseAbonement(0);
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);
});
test('new visit applies and removes a draft pass with the original create draft', async () => {
 const h=harness();createForm(h);
 const options=passPaymentOptions();
 h.context.jrApi=jest.fn()
  .mockResolvedValueOnce({ok:true,options})
  .mockResolvedValueOnce({ok:true,options:passPaymentOptions(true)})
  .mockResolvedValueOnce({ok:true,options});
 h.run("journal.payAfterCreate='all'");
 await h.get('jrForm').onsubmit({preventDefault(){}});
 const [path, original]=h.context.jrApi.mock.calls[0];
 expect(path).toBe('sessions/validate');
 await h.context.jrChooseAbonement(0);
 await h.context.jrChooseAbonement(0,true);
 expect(h.context.jrApi.mock.calls[1]).toEqual(['sessions/validate',{...original,abonements:[passChoice]}]);
 expect(h.context.jrApi.mock.calls[2]).toEqual(['sessions/validate',original]);
});
test('create without payment sends exactly one session and closes the form at once',async()=>{
 const h=harness();createForm(h);
 h.context.jrApi=jest.fn().mockResolvedValue({outboxId:5,recordId:-3,status:'queued'});
 await h.get('jrForm').onsubmit({preventDefault(){}});
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);
 const [url,body]=h.context.jrApi.mock.calls[0];
 expect(url).toBe('sessions');
 expect(body.sessionId).toEqual(expect.any(String));
 expect(body.create).toMatchObject({date:'2030-04-01',time:'09:15',staffId:1,clientName:'Synthetic',clientPhone:'+12025550100',serviceIds:[70]});
 expect(body).not.toHaveProperty('payments');expect(body).not.toHaveProperty('recordId');
 expect(h.get('jrModal').open).toBe(false);
 expect(h.context.loadJournal).toHaveBeenCalledWith({silent:true});
 expect(h.context.notify).toHaveBeenCalledWith('Сохранено в журнале.');
});
test('create form no longer promises a synchronous YClients check',()=>{
 const h=harness();createForm(h);
 expect(h.get('jrModalBody').innerHTML).not.toContain('Перед сохранением повторно проверим');
});
test('rejected create keeps the form open with the server message',async()=>{
 const h=harness();createForm(h);
 h.context.jrApi=jest.fn().mockRejectedValue(Object.assign(new Error('Время уже занято'),{status:409,code:'busy'}));
 await h.get('jrForm').onsubmit({preventDefault(){}});
 expect(h.get('jrModal').open).toBe(true);expect(h.get('jrModalError').textContent).toBe('Время уже занято');
 expect(h.context.loadJournal).not.toHaveBeenCalled();
});
test('create with «Карта» validates once, chooses methods locally and «Готово» sends create + payments',async()=>{
 const h=harness();createForm(h);
 h.context.jrApi=jest.fn().mockResolvedValueOnce({ok:true,options:createOptions(),overlay:null}).mockResolvedValueOnce({outboxId:6,recordId:-4,status:'queued'});
 h.run(`journal.payAfterCreate='card'`);
 await h.get('jrForm').onsubmit({preventDefault(){}});
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);
 expect(h.context.jrApi.mock.calls[0][0]).toBe('sessions/validate');
 expect(h.context.jrApi.mock.calls[0][1].create).toMatchObject({time:'09:15',staffId:1});
 expect(h.get('jrModalBody').innerHTML).toContain('id="jrPayDone"');
 h.context.jrPayMethod(2);  // bonuses 30
 h.context.jrPayMethod(0);  // rest by card
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);
 const html=h.get('jrModalBody').innerHTML;
 expect(html).toContain('будет передано');expect(html).toContain('Будет оплачено полностью');
 expect(h.run('journal.payment.data.due')).toBe(0);
 await h.get('jrPayDone').onclick();
 expect(h.context.jrApi).toHaveBeenCalledTimes(2);
 const [url,body]=h.context.jrApi.mock.calls[1];
 expect(url).toBe('sessions');
 expect(body.create).toMatchObject({time:'09:15',staffId:1});
 expect(body.payments).toEqual([{method:'loyalty_card',methodId:10,amount:30},{method:'account',methodId:9,amount:70}]);
 expect(body.sessionId).toBe(h.context.jrApi.mock.calls[0][1].sessionId);
 expect(h.get('jrModal').open).toBe(false);
});
test('one lookup finds an eligible pass locally and submits only an unmatched certificate code', async () => {
 const h=harness(), options=passPaymentOptions();
 options.abonements[0]={...passOption,number:'001234'};
 options.certificateAccess={lookup:true};
 h.run('journal.session=jrNewSession({recordId:8})');
 h.context.jrPaymentShow(options);
 const focus=jest.fn();
 h.get('jrPayAbonements').querySelector=jest.fn(()=>({focus}));
 h.context.jrApi=jest.fn().mockResolvedValue({certificates:[]});
 expect(h.get('jrModalBody').innerHTML.match(/id="jrCertificateCode"/g)).toHaveLength(1);
 h.get('jrCertificateCode').value=' 001234 ';
 await h.context.jrLookupPaymentInstrument();
 expect(focus).toHaveBeenCalled();expect(h.context.jrApi).not.toHaveBeenCalled();
 expect(h.get('jrCertificateCode').value).toBe('');
 h.get('jrCertificateCode').value='TEST1234';
 await h.context.jrLookupPaymentInstrument();
 expect(h.context.jrApi).toHaveBeenCalledWith('payments/8/certificates',{code:'TEST1234'});
 expect(h.get('jrModalBody').innerHTML).toContain('Подходящих сертификатов нет');
 expect(h.get('jrModalBody').innerHTML).not.toContain('TEST1234');
});
test('detailed bonus payment accepts an exact decimal limit and rejects invalid amounts',()=>{
 const h=harness();h.run('journal.session=jrNewSession({recordId:8,payments:[]})');
 const options=createOptions();options.methods[2].limit=29.99;
 h.context.jrPaymentShow(options);h.get('jrPayTabDetailed').onclick();
 const input=h.get('jrPayAmount2');
 for(const value of ['', '0','-1','1e1','29.991','30','30,01']){
  input.value=value;input.oninput();expect(h.get('jrPaySubmit2').disabled).toBe(true);
  h.context.jrPayMethod(2);expect(h.run('journal.session.payments.length')).toBe(0);
 }
 input.value='29,99';input.oninput();expect(h.get('jrPaySubmit2').disabled).toBe(false);
 h.context.jrPayMethod(2);
 expect(h.run('journal.session.payments[0].amount')).toBe(29.99);
 expect(h.run('journal.payment.data.methods[2].limit')).toBe(0);
});
test('local recompute reduces due and limits, bonus limit by its own spend, and a queued payment can be dropped',async()=>{
 const h=harness();h.run(`journal.session={sessionId:'s',create:{},payments:[],removePayments:[]};journal.modalRequest=1`);
 h.context.jrPaymentShow(createOptions());
 h.get('jrPayTabDetailed').onclick();h.get('jrPayAmount2').value='20';h.context.jrPayMethod(2);
 expect(h.run('journal.payment.data.due')).toBe(80);
 expect(h.run('journal.payment.data.methods[2].limit')).toBe(10);
 expect(h.run('journal.payment.data.methods[0].limit')).toBe(80);
 expect(h.run('journal.payment.tab')).toBe('detailed');
 h.get('jrPayAmount2').value='10.01';h.context.jrPayMethod(2);
 expect(h.run('journal.session.payments.length')).toBe(1);
 h.get('jrPayTabQuick').onclick();h.context.jrPayMethod(0);
 expect(h.run('journal.payment.data.methods.every(m=>!m.available)')).toBe(true);
 h.context.jrDropPayment(1);
 expect(h.run('journal.payment.data.due')).toBe(80);expect(h.run('journal.session.payments.length')).toBe(1);
});
test('closing a session with unsent payments asks: save sends, discard drops',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session={sessionId:'s',recordId:8,payments:[],removePayments:[]}`);h.get('jrModal').open=true;
 h.context.jrPaymentShow(createOptions());h.context.jrPayMethod(0);
 h.context.jrApi=jest.fn().mockResolvedValue({outboxId:1,recordId:8,status:'queued'});
 h.context.jrClose();
 expect(h.get('jrModal').open).toBe(true);expect(h.get('jrCloseAsk').hidden).toBe(false);
 expect(h.get('jrCloseAsk').innerHTML).toContain('Закрыть без сохранения');
 await h.get('jrCloseSave').onclick();
 expect(h.context.jrApi).toHaveBeenCalledWith('sessions',{sessionId:'s',recordId:8,payments:[{method:'account',methodId:9,amount:100}]});
 expect(h.get('jrModal').open).toBe(false);
 h.run(`journal.session={sessionId:'s2',recordId:8,payments:[],removePayments:[]}`);h.get('jrModal').open=true;
 h.context.jrPaymentShow(createOptions());h.context.jrPayMethod(0);
 h.context.jrClose();h.get('jrCloseDiscard').onclick();
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);expect(h.get('jrModal').open).toBe(false);expect(h.run('journal.session')).toBe(null);
});
function arrivalPaymentData() {
 return {items:[],paid:[],methods:[{method:'account',id:9,available:true,limit:100,title:'Synthetic bank',balance:null,requiresArrivalConfirmation:true},{method:'account',id:5,cash:true,available:true,limit:100,title:'Synthetic cash',balance:null,requiresArrivalConfirmation:true}],due:100,pending:[],history:[],version:null};
}
function paymentApi(local, live) {
 return jest.fn(path=>path.endsWith('?local=1')?Promise.resolve(local):path.startsWith('payments/')?(live instanceof Error?Promise.reject(live):Promise.resolve(live)):Promise.resolve({outboxId:1,status:'queued'}));
}
test('waiting visit: account payment needs the arrival block, then is queued with confirmArrival and later accounts do not ask again',async()=>{
 const h=harness(),data=arrivalPaymentData();data.methods[0].title='<Synthetic bank>';
 h.context.jrApi=paymentApi(data,null);h.context.loadJournal=jest.fn();
 await h.context.jrOpenPayment(8);
 expect(h.get('jrModalBody').innerHTML).toContain('Статус визита станет «Пришёл»');
 h.get('jrPayTabDetailed').onclick();h.get('jrPayAmount0').value='60';h.context.jrPayMethod(0);
 expect(h.run('journal.session.payments.length')).toBe(0);
 expect(h.get('jrPayArrival').hidden).toBe(false);
 expect(h.get('jrPayArrival').innerHTML).toContain('Оплатить и отметить приход');
 expect(h.get('jrPayArrival').innerHTML).toContain('&lt;Synthetic bank&gt;');
 expect(h.get('jrPayArrival').innerHTML).not.toContain('<Synthetic bank>');
 expect(h.get('jrPayArrival').innerHTML).toContain('60 ₽');
 const confirm=h.get('jrPayArrivalConfirm').onclick;confirm();confirm();
 expect(h.run('JSON.stringify(journal.session.payments)')).toBe(JSON.stringify([{method:'account',methodId:9,amount:60,confirmArrival:true}]));
 expect(h.run('journal.payment.data.methods[1].requiresArrivalConfirmation')).toBe(false);
 h.get('jrPayTabQuick').onclick();h.context.jrPayMethod(1);
 expect(h.run('journal.session.payments[1]')).toEqual({method:'account',methodId:5,amount:40});
 const calls=h.context.jrApi.mock.calls.length;
 await h.get('jrPayDone').onclick();
 expect(h.context.jrApi.mock.calls.length).toBe(calls+1);
 expect(h.context.jrApi.mock.calls[calls]).toEqual(['sessions',expect.objectContaining({recordId:8,payments:[{method:'account',methodId:9,amount:60,confirmArrival:true},{method:'account',methodId:5,amount:40}]})]);
});
test('create session at attendance 0: arrival confirmation lands in the sent payment',async()=>{
 const h=harness();createForm(h);
 const options=createOptions();options.methods[0].requiresArrivalConfirmation=true;
 h.context.jrApi=jest.fn().mockResolvedValueOnce({ok:true,options}).mockResolvedValueOnce({outboxId:7,recordId:-5,status:'queued'});
 h.run(`journal.payAfterCreate='card'`);await h.get('jrForm').onsubmit({preventDefault(){}});
 h.context.jrPayMethod(0);
 expect(h.get('jrPayArrival').innerHTML).toContain('Оплатить и отметить приход');
 h.get('jrPayArrivalConfirm').onclick();
 await h.get('jrPayDone').onclick();
 expect(h.context.jrApi.mock.calls[1][1].payments).toEqual([{method:'account',methodId:9,amount:100,confirmArrival:true}]);
});
test.each(['cancel','input','close'])('%s invalidates a previously displayed arrival approval',async action=>{
 const h=harness();h.context.jrApi=paymentApi(arrivalPaymentData(),null);
 await h.context.jrOpenPayment(8);h.get('jrPayTabDetailed').onclick();h.get('jrPayAmount0').value='60';h.context.jrPayMethod(0);
 const confirm=h.get('jrPayArrivalConfirm').onclick;
 if(action==='cancel')h.get('jrPayArrivalCancel').onclick();
 if(action==='input'){h.get('jrPayAmount0').value='50';h.get('jrPayAmount0').oninput();}
 if(action==='close')h.context.jrClose();
 confirm();expect(h.run('journal.session?.payments?.length||0')).toBe(0);
});
test('arrival confirmation rechecks the amount before queueing',async()=>{
 const h=harness();h.context.jrApi=paymentApi(arrivalPaymentData(),null);
 await h.context.jrOpenPayment(8);h.get('jrPayTabDetailed').onclick();h.get('jrPayAmount0').value='60';h.context.jrPayMethod(0);
 h.get('jrPayAmount0').value='50';h.get('jrPayArrivalConfirm').onclick();
 expect(h.run('journal.session.payments.length')).toBe(0);expect(h.get('jrModalError').textContent).toContain('Сумма изменилась');
});
test('choosing bonuses clears outstanding arrival approval and never consents to a status change',async()=>{
 const h=harness(),data=arrivalPaymentData();data.methods.push({method:'loyalty_card',id:10,available:true,limit:30,title:'Synthetic bonuses'});
 h.context.jrApi=paymentApi(data,null);
 await h.context.jrOpenPayment(8);h.context.jrPayMethod(0);
 const confirm=h.get('jrPayArrivalConfirm').onclick;h.context.jrPayMethod(2);confirm();
 expect(h.run('JSON.stringify(journal.session.payments)')).toBe(JSON.stringify([{method:'loyalty_card',methodId:10,amount:30}]));
});
test('payment form is built from LoyalPro data only: one ?local=1 request, no live YClients request (13.11.2026)',async()=>{
 const h=harness();
 const local={...createOptions(),items:[{title:'LOCAL',quantity:1,total:100}]};
 h.context.jrApi=jest.fn(path=>path.endsWith('?local=1')?Promise.resolve(local):Promise.reject(new Error('live must not be called')));
 expect(await h.context.jrOpenPayment(8)).toBe(true);
 expect(h.context.jrApi.mock.calls.map(c=>c[0])).toEqual(['payments/8?local=1']);
 expect(h.get('jrModalBody').innerHTML).toContain('LOCAL');
 const h2=harness();h2.context.jrApi=jest.fn(()=>Promise.reject(new Error('Нет связи')));
 expect(await h2.context.jrOpenPayment(8)).toBe(false);
 expect(h2.get('jrModalError').textContent).toBe('Нет связи');expect(h2.get('jrModalBody').innerHTML).toContain('jrPayReload');
});
test('negative (not yet sent) record is paid like any record: methods shown, payment queued for -id (11.11.2026)',async()=>{
 const h=harness();h.context.jrApi=paymentApi(createOptions(),null);h.context.loadJournal=jest.fn();
 await h.context.jrOpenPayment(-3);
 expect(h.context.jrApi.mock.calls.map(c=>c[0])).toEqual(['payments/-3?local=1']);
 const html=h.get('jrModalBody').innerHTML;
 expect(html).not.toContain('Оплата станет доступна после передачи');
 expect(html).toContain('data-method-index');expect(html).toContain('Оплаты визита');
 h.context.jrPayMethod(0);
 expect(h.run('journal.session.payments.length')).toBe(1);
 await h.get('jrPayDone').onclick();
 const call=h.context.jrApi.mock.calls.find(c=>c[0]==='sessions');
 expect(call[1].recordId).toBe(-3);expect(call[1].payments).toEqual([{method:'account',methodId:9,amount:100}]);
});
test('trash on a real paid row queues its removal locally and is sent with «Готово»',async()=>{
 const h=harness();const data={...createOptions(),due:0,paid:[{id:90,method:'account',methodId:9,amount:70,title:'<Cash>'}]};
 h.context.jrApi=paymentApi(data,null);h.context.loadJournal=jest.fn();
 await h.context.jrOpenPayment(8);
 expect(h.get('jrModalBody').innerHTML).toContain('&lt;Cash&gt;');expect(h.get('jrModalBody').innerHTML).toContain('Оплачено полностью');
 const before=h.context.jrApi.mock.calls.length;
 h.context.jrRemovePayment(0);
 expect(h.context.jrApi.mock.calls.length).toBe(before);
 expect(h.get('jrModalBody').innerHTML).toContain('будет удалено');
 expect(h.run('journal.payment.data.due')).toBe(70);
 await h.get('jrPayDone').onclick();
 expect(h.context.jrApi.mock.calls[before]).toEqual(['sessions',{sessionId:expect.any(String),recordId:8,removePayments:[{transactionId:90,method:'account',methodId:9,amount:70}]}]);
});
test('«Готово» without actions just closes; payment markup has no reconciliation or blocking texts',async()=>{
 const h=harness();h.context.jrApi=paymentApi({...createOptions(),pending:[{operation_id:'x',amount:100}],history:[{state:'pending',amount:1,method:'account'}]},null);
 await h.context.jrOpenPayment(8);
 const html=h.get('jrModalBody').innerHTML;
 for(const text of ['Повторное проведение заблокировано','ожидает сверки','Проводим оплату','Оплата проведена в YClients','Проверить результат'])expect(html).not.toContain(text);
 const calls=h.context.jrApi.mock.calls.length;
 h.get('jrPayDone').onclick();
 expect(h.context.jrApi.mock.calls.length).toBe(calls);expect(h.get('jrModal').open).toBe(false);
});
test('payment opening escapes names',async()=>{
 const h=harness();h.context.jrApi=paymentApi({...createOptions(),items:[{title:'<script>bad</script>',quantity:1,total:100}]},null);
 await h.context.jrOpenPayment(8);
 expect(h.get('jrModalBody').innerHTML).toContain('&lt;script&gt;');expect(h.get('jrModalBody').innerHTML).not.toContain('<script>');
});
test('fully paid notice is in the success panel and includes actual bank transaction',async()=>{
 const h=harness();h.context.jrApi=paymentApi({items:[],methods:[],due:0,pending:[],history:[],paid:[{id:90,method:'account',methodId:9,title:'Банковская карта · Расчетный счет',amount:70},{id:91,method:'loyalty_card',methodId:10,title:'Бонусы',amount:30}]},null);
 await h.context.jrOpenPayment(8);const html=h.get('jrModalBody').innerHTML;
 expect(html).toContain('class="jr-payment-complete-message" role="status"');expect(html.indexOf('Оплачено полностью')).toBeGreaterThan(html.indexOf('</aside>'));
 expect(html).toContain('Банковская карта · Расчетный счет');
});

function syncDay(sync, id=8) {
 return `journal.data = {date:'2030-04-01',staff:[{id:1,name:'Test',working:true,workRanges:[{start:540,end:720}]}],records:[{id:${id},staffId:1,time:'09:30',duration:30,clientName:'Test',attendance:0,services:[],sync:${JSON.stringify(sync)}}]};jrRender()`;
}
test('grid marks syncing and failed visits; negative ids stay clickable',()=>{
 const h=harness();
 h.run(syncDay({outboxId:1,status:'queued'},-3));
 expect(h.get('jrGrid').innerHTML).toContain('jr-visit-syncing');expect(h.get('jrGrid').innerHTML).toContain('⏳ ');
 expect(h.get('jrGrid').innerHTML).toContain('data-record="-3"');
 h.run(syncDay({outboxId:1,status:'failed',errorText:'<Нет связи>',errorCode:'network'}));
 const html=h.get('jrGrid').innerHTML;
 expect(html).toContain('jr-visit-failed');expect(html).toContain('Ошибка отправки');expect(html).not.toContain('YClients');
 expect(html).toContain('&lt;Нет связи&gt;');expect(html).not.toContain('<Нет связи>');
});
test('failed card shows reason and retry; uncertain hides retry and dismiss; dismiss for any other failed package',async()=>{
 const h=harness();
 const base={id:8,staffId:1,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[]};
 let html=h.context.jrAppointmentCard({...base,sync:{outboxId:4,status:'failed',errorText:'<Сбой>',errorCode:'network'}});
 expect(html).toContain('Ошибка отправки: &lt;Сбой&gt;');expect(html).toContain('id="jrSyncRetry"');
 expect(html).toContain('id="jrSyncDismiss"');expect(html).toContain('Отменить неотправленные изменения');expect(html).not.toContain('Убрать из журнала');
 html=h.context.jrAppointmentCard({...base,sync:{outboxId:4,status:'failed',errorText:'Ответ потерян',errorCode:'uncertain'}});
 expect(html).not.toContain('id="jrSyncRetry"');expect(html).toContain('Нужна сверка');expect(html).not.toContain('id="jrSyncDismiss"');
 html=h.context.jrAppointmentCard({...base,id:-3,sync:{outboxId:4,status:'failed',errorText:'x',errorCode:'uncertain'}});
 expect(html).not.toContain('id="jrSyncDismiss"');
 html=h.context.jrAppointmentCard({...base,id:-3,sync:{outboxId:4,status:'failed',errorText:'x',errorCode:'busy'}});
 expect(html).toContain('id="jrSyncDismiss"');expect(html).toContain('Убрать из журнала');expect(html).not.toContain('id="jrMove"');expect(html).not.toContain('id="jrCancel"');
 h.context.jrApi=jest.fn().mockResolvedValueOnce({...base,sync:{outboxId:4,status:'failed',errorText:'x',errorCode:'network'}}).mockResolvedValueOnce({ok:true});
 h.context.loadJournal=jest.fn();
 await h.context.jrOpen(8);await h.get('jrSyncRetry').onclick();
 expect(h.context.jrApi.mock.calls[1]).toEqual(['sessions/4/retry',{}]);
 expect(h.get('jrModal').open).toBe(false);expect(h.context.loadJournal).toHaveBeenCalledWith({silent:true});
 h.context.jrApi=jest.fn().mockResolvedValueOnce({...base,sync:{outboxId:5,status:'failed',errorText:'x',errorCode:'rejected'}}).mockResolvedValueOnce({ok:true});
 await h.context.jrOpen(8);await h.get('jrSyncDismiss').onclick();
 expect(h.context.jrApi.mock.calls[1]).toEqual(['sessions/5/dismiss',{}]);
});
test('session key already used (lost response, then edited form): key kept, form closed, journal reloaded',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session = {sessionId:'synthetic-session',recordId:8}`);h.get('jrModal').open=true;
 const used=Object.assign(new Error('Ключ формы уже использован.'),{status:409,code:'session_used'});
 h.context.jrApi=jest.fn().mockRejectedValueOnce(used);
 expect(await h.context.jrSave({sessionId:'synthetic-session',recordId:8,status:'confirm'})).toBe(false);
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);
 expect(h.get('jrModal').open).toBe(false);
 expect(h.context.notify).toHaveBeenCalledWith('Изменения уже сохранены ранее. Проверьте запись в журнале.','err');
 expect(h.context.loadJournal).toHaveBeenCalledWith({silent:true});
 expect(h.run('journal.session')).toBe(null);
});
test('negative record still being sent has no move/confirm/cancel and says so',()=>{
 const h=harness();
 const html=h.context.jrAppointmentCard({id:-3,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[],sync:{outboxId:4,status:'running'}});
 expect(html).toContain('Идёт отправка изменений');
 for(const id of ['jrMove','jrConfirm','jrCancel'])expect(html).not.toContain(`id="${id}"`);
 expect(html).toContain('id="jrPaymentOpen"');
});
test('unsent new record (manual dispatch) stays editable and does not talk about YClients',()=>{
 const h=harness();
 const r={id:-3,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[],sync:{outboxId:4,status:'queued',released:false}};
 const html=h.context.jrAppointmentCard(r);
 for(const id of ['jrMove','jrCancel','jrEditServices','jrSaveChanges'])expect(html).toContain(`id="${id}"`);
 expect(html).not.toContain('YClients');expect(html).toContain('id="jrDelete"');
 expect(html).toContain('data-attendance="1"');
});
test('arrived unsent record: service lines open the editor, note does not say «edit in YClients»',()=>{
 const h=harness();
 const r={id:-3,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:1,paid:false,services:[{id:7,title:'Чистка',cost:3000,quantity:1,unitPrice:3000}],sync:{outboxId:4,status:'queued',released:false}};
 const html=h.context.jrAppointmentCard(r);
 expect(html).toContain('data-service-line');
 expect(html).toContain('id="jrEditServices"');
 expect(html).not.toContain('Изменения этого визита выполняются в YClients');
 expect(html).toContain('Статус, услуги и стоимость можно менять');
 const paid=h.context.jrAppointmentCard({...r,paid:true});
 expect(paid).not.toContain('data-service-line');
});
test('card is tinted by status and follows a status click before saving',()=>{
 const h=harness();
 const modal=h.get('jrModal');modal.dataset={};
 const pills=[0,1,-1,2].map(v=>({dataset:{attendance:String(v)},classList:{add(){},remove(){}},setAttribute(){},removeAttribute(){}}));
 h.get('jrModalBody').querySelectorAll=sel=>sel==='[data-attendance]'||sel==='.jr-state-pill'?pills:[];
 h.context.jrRenderRecord({id:-3,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:1,paid:false,services:[],sync:{outboxId:4,status:'queued',released:false}});
 expect(modal.dataset.status).toBe('1');
 pills[3].onclick();
 expect(modal.dataset.status).toBe('2');
 h.context.jrShowModal('x');
 expect(modal.dataset.status).toBeUndefined();
});
test('released queued package is on its way and locks the card',()=>{
 const h=harness();
 const r={id:42,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[],sync:{outboxId:4,status:'queued',released:true}};
 expect(h.context.jrAppointmentCard(r)).not.toContain('id="jrSaveChanges"');
});
test('confirm and move are sent as one session each',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 const record={id:8,staffId:1,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:0,paid:false,services:[]};
 h.context.jrApi=jest.fn().mockResolvedValue({outboxId:1,recordId:8,status:'queued'});
 h.context.jrConfirmAction(record,'cancel');await h.get('jrApply').onclick();
 expect(h.context.jrApi.mock.calls[0]).toEqual(['sessions',{sessionId:expect.any(String),recordId:8,status:'cancel'}]);
 h.context.jrApi.mockResolvedValueOnce({slots:['10:00'],duration:60});
 h.run(`journal.data={staff:[{id:1,name:'Test'}],services:[]}`);h.context.jrForm(record);
 h.get('jrTime').value='10:00';h.get('jrFormDate').value='2030-04-02';
 await h.get('jrForm').onsubmit({preventDefault(){}});
 expect(h.context.jrApi).toHaveBeenLastCalledWith('sessions',{sessionId:expect.any(String),recordId:8,move:{date:'2030-04-02',time:'10:00',staffId:1}});
});
test.each([false, true])('cashier move shows and submits the same service selection (pending edit: %s)', async pending => {
  const h = harness();
  h.context.ME.role = 'admin_cashier';
  h.context.loadJournal = jest.fn();
  h.context.jrApi = jest.fn().mockResolvedValue({slots:['10:00'], duration:60});
  h.run("journal.data = {staff:[{id:1,name:'Test'}],services:[{yclientsId:2,title:'Added service'}]}");
  const record = {id:8, staffId:1, date:'2030-04-01', time:'09:15', duration:60,
    services:[{id:1,title:'Saved service',quantity:1,unitPrice:50,cost:50}]};
  const line = id => ({serviceId:id, quantity:1, unitPrice:50, discount:0, mode:'discount'});
  const edit = {lines:[line(1),line(2)]};
  h.context.jrForm(record, pending ? {carry:{edit}} : {});
  const html = h.get('jrModalBody').innerHTML;
  expect(html).toContain('Saved service');
  expect(html.includes('Added service')).toBe(pending);
  h.get('jrTime').value = '10:00';
  await h.get('jrForm').onsubmit({preventDefault(){}});
  expect(h.context.jrApi).toHaveBeenLastCalledWith('sessions', {
    sessionId:expect.any(String), recordId:8, move:{staffId:1,date:'2030-04-01',time:'10:00'},
    ...(pending ? {edit} : {}),
  });
});
test('polling is scheduled only while a package is queued or running, on the journal page',async()=>{
 const h=harness();h.context.document.body={dataset:{page:'journal'}};
 const day=status=>({date:'2030-04-01',fetchedAt:'2030-04-01T06:00:00Z',staff:[],records:status?[{id:-3,staffId:1,time:'09:00',services:[],sync:{status}}]:[]});
 const timers=[];h.context.setTimeout=jest.fn((fn,ms)=>{timers.push([fn,ms]);return timers.length;});h.context.clearTimeout=jest.fn();
 h.context.jrApi=jest.fn().mockResolvedValue(day('queued'));h.get('jrDate').value='2030-04-01';
 await h.context.loadJournal();
 expect(h.run('journal.pollTimer')).toBeTruthy();expect(timers.at(-1)[1]).toBe(5000);
 h.context.jrApi.mockResolvedValue(day(null));
 await h.context.loadJournal({silent:true});
 expect(h.run('journal.pollTimer')).toBe(null);
 h.context.jrApi.mockResolvedValue(day('running'));h.context.document.body.dataset.page='clients';
 await h.context.loadJournal({silent:true});expect(h.run('journal.pollTimer')).toBe(null);
});
function journalPollHarness() {
  const document = { body: { dataset: { page: 'journal' } }, hidden: false, addEventListener: jest.fn() };
  const h = harness(document);
  const timers = [];
  h.context.setTimeout = jest.fn((callback, delay) => {
    timers.push({ callback, delay });
    return timers.length;
  });
  h.context.clearTimeout = jest.fn();
  const setVisibility = hidden => {
    h.context.document.hidden = hidden;
    for (const [type, handler] of document.addEventListener.mock.calls) {
      if (type === 'visibilitychange') handler();
    }
  };
  const day = sync => ({ date: '2030-04-01', staff: [], records: [{ id: -3, staffId: 1, time: '09:00', services: [], sync }] });
  h.context.jrApi = jest.fn().mockResolvedValue(day({ status: 'queued', released: true }));
  h.get('jrDate').value = '2030-04-01';
  return { ...h, timers, setVisibility, day };
}
test('polling resumes once after its timer expires in a hidden tab', async () => {
  const h = journalPollHarness();
  await h.context.loadJournal();
  h.setVisibility(true);
  await h.timers[0].callback();
  expect(h.context.jrApi).toHaveBeenCalledTimes(1);
  expect(h.run('journal.pollTimer')).toBe(null);

  h.setVisibility(false);
  h.setVisibility(false);
  expect(h.timers.map(timer => timer.delay)).toEqual([5000, 5000]);
  h.context.jrApi.mockResolvedValue(h.day({ status: 'done' }));
  await h.timers[1].callback();
  expect(h.context.jrApi).toHaveBeenCalledTimes(2);
  expect(h.run('journal.pollTimer')).toBe(null);
});
test.each([
  ['another page', 'clients', { status: 'running' }],
  ['an unreleased package', 'journal', { status: 'queued', released: false }],
  ['a completed package', 'journal', { status: 'done' }],
])('visibility does not resume journal polling for %s', async (_label, page, sync) => {
  const h = journalPollHarness();
  h.setVisibility(true);
  h.context.jrApi.mockResolvedValue(h.day(sync));
  await h.context.loadJournal();
  h.context.document.body.dataset.page = page;
  h.setVisibility(false);
  expect(h.timers).toHaveLength(0);
  expect(h.context.jrApi).toHaveBeenCalledTimes(1);
});
test('visibility keeps a scheduled poll and waits for an in-flight journal reload', async () => {
  const h = journalPollHarness();
  await h.context.loadJournal();
  h.setVisibility(true);
  h.setVisibility(false);
  expect(h.timers).toHaveLength(1);

  let resolve;
  h.context.jrApi.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const reload = h.context.loadJournal({ silent: true });
  h.setVisibility(true);
  h.setVisibility(false);
  expect(h.timers).toHaveLength(1);
  const completion = h.day({ status: 'running' });
  resolve(completion);
  await reload;
  expect(h.timers).toHaveLength(2);
  await h.timers[0].callback(); // An obsolete timer cannot overwrite the new timer.
  expect(h.run('journal.pollTimer')).toBe(2);
  expect(h.context.jrApi).toHaveBeenCalledTimes(2);
});
describe('journal loading and last successful reconciliation', () => {
  const now = Date.parse('2030-04-01T22:00:00Z');
  const data = mirrorOkAt => ({ date: '2030-04-02', fetchedAt: new Date(now).toISOString(),
    staff: [{ id: 1, name: 'Test', working: true, workRanges: [] }], records: [], freshness: { mirrorOkAt } });
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => jest.restoreAllMocks());

  test.each([
    [null, 'Время сверки неизвестно', false],
    ['invalid', 'Время сверки неизвестно', false],
    ['2030-04-01T21:30:00Z', 'Загружено 01:00 · МСК', true],
    ['2030-04-01T21:29:00Z', 'Последняя сверка 00:29', false],
  ])('load with mirror timestamp %s', async (mirror, text, ready) => {
    const h = harness();
    h.context.jrUpdateDispatchButton = jest.fn();
    const status = h.get('jrState');
    status.classList = { toggle: jest.fn() };
    h.context.jrApi = jest.fn(async () => data(mirror));
    await h.context.loadJournal();
    expect(status.textContent).toContain(text);
    expect(status.textContent).toContain('Загружено 01:00');
    expect(status.textContent).not.toContain('YClients');
    expect(status.classList.toggle).toHaveBeenLastCalledWith('jr-state-ready', ready);
    expect(h.get('jrNew').disabled).toBe(false);
  });

  test('silent reload preserves the grid and stale warning until a fresh response arrives', async () => {
    const h = harness();
    h.context.jrUpdateDispatchButton = jest.fn();
    h.get('jrDate').value = '2030-04-02';
    h.get('jrGrid').innerHTML = 'OLD GRID';
    h.get('jrState').textContent = 'Последняя сверка 00:29';
    let resolve;
    h.context.jrApi = jest.fn(() => new Promise(r => { resolve = r; }));
    const load = h.context.loadJournal({ silent: true });
    expect(h.get('jrGrid').innerHTML).toBe('OLD GRID');
    expect(h.get('jrState').textContent).toBe('Последняя сверка 00:29');
    resolve(data('2030-04-01T21:30:00Z'));
    await load;
    expect(h.get('jrState').textContent).toBe('Загружено 01:00 · МСК');
    h.context.jrUpdateFreshness(now + 60000);
    expect(h.get('jrState').textContent).toBe('Загружено 01:00 · Последняя сверка 00:30 · МСК');
  });
});

test('open syncing card enables editing automatically when its package completes', async () => {
 const h=harness(), timers=[];
 h.context.setTimeout=(fn,ms)=>{timers.push({fn,ms});return timers.length;};
 const r={id:8,attendance:1,services:[],version:'a'.repeat(64),sync:{status:'running'}};
 h.context.jrApi=jest.fn().mockResolvedValueOnce(r).mockResolvedValueOnce({...r,sync:null});
 await h.context.jrOpen(8);
 expect(h.get('jrModalBody').innerHTML).not.toContain('data-attendance=');
 expect(h.get('jrModalBody').innerHTML).toContain('карточка обновится автоматически');
 expect(timers.at(-1).ms).toBe(2000);
 await timers.at(-1).fn();
 expect(h.get('jrModalBody').innerHTML).toContain('data-attendance="0"');
 expect(h.get('jrModalBody').innerHTML).toContain('id="jrEditServices"');
 expect(h.run('journal.session.recordId')).toBe(8);
 expect(h.run('journal.cardWatch')).toBe(null);
});
test('late syncing card response cannot replace another modal', async () => {
 const h=harness(), timers=[];let resolve;
 h.context.setTimeout=(fn)=>{timers.push(fn);return timers.length;};
 h.context.jrApi=jest.fn().mockResolvedValueOnce({id:8,attendance:1,services:[],sync:{status:'queued'}}).mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
 await h.context.jrOpen(8);
 const refresh=timers.at(-1)();
 h.context.jrShowModal('Другая форма');
 h.get('jrModalBody').innerHTML='NEW FORM';
 resolve({id:8,attendance:1,services:[],sync:null});await refresh;
 expect(h.get('jrModalBody').innerHTML).toBe('NEW FORM');
 expect(h.run('journal.cardWatch')).toBe(null);
});
test('card polling retries a read failure and displays a terminal failure', async () => {
 const h=harness(),timers=[];
 h.context.setTimeout=fn=>{timers.push(fn);return timers.length;};
 const r={id:8,attendance:1,services:[],sync:{status:'queued'}};
 h.context.jrApi=jest.fn().mockResolvedValueOnce(r).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({...r,sync:{status:'failed',outboxId:2,errorText:'Отказ'}});
 await h.context.jrOpen(8);await timers.at(-1)();await timers.at(-1)();
 expect(h.get('jrModalBody').innerHTML).toContain('jrSyncRetry');
 expect(h.run('journal.cardWatch')).toBe(null);
});

test('closing a card with a changed status asks; discard closes without sending (11.11.2026)',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session={sessionId:'s',recordId:8,servicesVersion:'b'.repeat(64),edit:{attendance:1}}`);h.get('jrModal').open=true;
 h.context.jrApi=jest.fn().mockResolvedValue({outboxId:1,recordId:8,status:'queued'});
 h.context.jrClose();
 expect(h.context.jrApi).not.toHaveBeenCalled();expect(h.get('jrModal').open).toBe(true);
 h.get('jrCloseDiscard').onclick();
 expect(h.context.jrApi).not.toHaveBeenCalled();expect(h.get('jrModal').open).toBe(false);expect(h.run('journal.session')).toBe(null);
});
test('closing a card: save sends the edit; keep editing and a second close hide the question',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session={sessionId:'s',recordId:8,servicesVersion:'b'.repeat(64),edit:{attendance:1}}`);h.get('jrModal').open=true;
 h.context.jrApi=jest.fn().mockResolvedValue({outboxId:1,recordId:8,status:'queued'});
 h.context.jrClose();h.get('jrCloseStay').onclick();
 expect(h.get('jrCloseAsk').hidden).toBe(true);expect(h.get('jrModal').open).toBe(true);
 h.context.jrClose();h.context.jrClose();
 expect(h.get('jrCloseAsk').hidden).toBe(true);expect(h.get('jrModal').open).toBe(true);
 h.context.jrClose();await h.get('jrCloseSave').onclick();
 expect(h.context.jrApi).toHaveBeenCalledWith('sessions',{sessionId:'s',recordId:8,edit:{attendance:1,servicesVersion:'b'.repeat(64)}});
 expect(h.get('jrModal').open).toBe(false);
});
test('closing an untouched form closes at once; a touched create form asks',()=>{
 const h=harness();
 h.run(`journal.draft={action:'create'};journal.session={sessionId:'s',create:null,payments:[]};journal.formTouched=false`);h.get('jrModal').open=true;
 h.context.jrClose();expect(h.get('jrModal').open).toBe(false);
 h.run(`journal.draft={action:'create'};journal.session={sessionId:'s',create:null,payments:[]};journal.formTouched=true`);h.get('jrModal').open=true;
 h.get('jrForm');h.get('jrApply').disabled=true;
 h.context.jrClose();
 expect(h.get('jrModal').open).toBe(true);expect(h.get('jrCloseAsk').innerHTML).toContain('Заполнены не все поля');
 expect(h.get('jrCloseAsk').innerHTML).not.toContain('jrCloseSave');
 h.get('jrCloseDiscard').onclick();expect(h.get('jrModal').open).toBe(false);
});

test('visit colours follow the YClients status palette (paid in full = orange, otherwise yellow)',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../frontend/css/journal.css'),'utf8');
 for (const c of ['#9ee5d7','#b3bdfd','#ff8989','#f7c76d','#ffad7b','#1bb394']) expect(css).toContain(c);
 expect(css).toMatch(/\.jr-status-1\.jr-paid-full\{--jr-yc:#ffad7b/);
 expect(css).toMatch(/data-status="1"\]\[data-paid-full\]/);
 const js=JR_ALL;
 expect(js).toContain("r.paidFull ? ' jr-paid-full' : ''");
 const model=require('./services/journal/model');
 const n=model.normalizeRecord||null;
 if (n) {
  expect(n({id:1,datetime:'2026-11-11T10:00:00+03:00',staff_id:1,attendance:1,paid_full:1}).paidFull).toBe(true);
  expect(n({id:1,datetime:'2026-11-11T10:00:00+03:00',staff_id:1,attendance:1,paid_full:2,paid_amount:500}).paidFull).toBe(false);
 }
});

test('payment from the card after «Пришёл»: the edit is saved first, then the payment form opens (11.11.2026)',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session={sessionId:'s',recordId:8,servicesVersion:'b'.repeat(64),edit:{attendance:1}}`);h.get('jrModal').open=true;
 const calls=[];
 h.context.jrApi=jest.fn(path=>{calls.push(path);return path==='sessions'?Promise.resolve({outboxId:1,recordId:8,status:'queued'}):Promise.resolve({items:[],paid:[],methods:[],due:0,pending:[],history:[],version:null});});
 await h.context.jrPayFromCard(8);
 expect(calls[0]).toBe('sessions');
 expect(h.context.jrApi.mock.calls[0][1]).toEqual({sessionId:'s',recordId:8,edit:{attendance:1,servicesVersion:'b'.repeat(64)}});
 expect(calls).toContain('payments/8?local=1');
 expect(h.get('jrModal').open).toBe(true);
});
test('payment from the card: a failed save keeps the card and does not open payment',async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 h.run(`journal.session={sessionId:'s',recordId:8,servicesVersion:'b'.repeat(64),edit:{attendance:1}}`);h.get('jrModal').open=true;
 h.context.jrApi=jest.fn().mockRejectedValue(Object.assign(new Error('Конфликт'),{status:409}));
 expect(await h.context.jrPayFromCard(8)).toBe(false);
 expect(h.context.jrApi).toHaveBeenCalledTimes(1);expect(h.get('jrModalError').textContent).toContain('Конфликт');
});
test('payment from the card without changes opens payment directly',async()=>{
 const h=harness();
 h.run(`journal.session={sessionId:'s',recordId:8}`);
 h.context.jrApi=jest.fn().mockResolvedValue({items:[],paid:[],methods:[],due:0,pending:[],history:[],version:null});
 await h.context.jrPayFromCard(8);
 expect(h.context.jrApi.mock.calls.map(c=>c[0])).not.toContain('sessions');
});

test('payment form shows line breakdown, totals, queued payments with badges and escapes HTML',()=>{
 const h=harness();h.run(`journal.session={sessionId:'s',recordId:8,payments:[],removePayments:[]};journal.modalRequest=1`);
 h.context.jrPaymentShow(createOptions({recordId:8,
  items:[{title:'<b>Маска</b>',quantity:3,unitPrice:333.33,gross:999.99,discountPercent:10,discount:100,total:899.99}],
  summary:{gross:999.99,discount:100,total:899.99,paidConfirmed:100,paidQueued:65,bonusSpent:65,due:734.99},due:734.99,
  paid:[{id:1,method:'account',methodId:9,title:'Наличные · <i>Касса</i>',amount:100}],
  payments:[{method:'account',methodId:9,title:'Наличные · <i>Касса</i>',amount:100,status:'confirmed',outboxId:null,kind:'payment'},
   {method:'loyalty_card',methodId:10,title:'Бонусы',amount:65,status:'queued',outboxId:39,kind:'payment'},
   {method:'account',methodId:5,title:'Касса',amount:10,status:'sending',outboxId:40,kind:'payment'},
   {method:'account',methodId:5,title:'Касса',amount:20,status:'failed',outboxId:41,kind:'payment'},
   {method:'account',methodId:9,title:'Касса',amount:30,status:'queued',outboxId:42,kind:'remove_payment'}],
  methods:[{method:'loyalty_card',id:10,title:'Бонусы',cash:false,available:true,limit:30,requiresArrivalConfirmation:false,unavailableReason:null,balance:200,balanceAfter:135}]}));
 const html=h.get('jrModalBody').innerHTML;
 expect(html).toContain('&lt;b&gt;Маска&lt;/b&gt;');expect(html).not.toContain('<b>Маска');expect(html).not.toContain('<i>Касса');
 expect(html).toContain('× 3');expect(html).toContain('скидка −');expect(html).toContain('(10 %)');
 for(const t of ['Без скидки','Скидка','Итого к оплате за визит','Бонусов списано','Остаток к оплате','Баланс бонусов после оплаты','Проведено','Ошибка отправки','Отмена оплаты'])expect(html).toContain(t);
 expect(html).toContain('data-remove-payment="0"');
});
test('payment form falls back to the plain bill for responses without breakdown fields',()=>{
 const h=harness();h.run(`journal.session={sessionId:'s',recordId:8,payments:[],removePayments:[]};journal.modalRequest=1`);
 h.context.jrPaymentShow(createOptions({paid:[{id:1,method:'account',methodId:9,title:'Касса',amount:20}]}));
 const html=h.get('jrModalBody').innerHTML;
 expect(html).toContain('×1');expect(html).toContain('К оплате');expect(html).not.toContain('Без скидки');expect(html).not.toContain('jr-pay-badge');
 expect(html).toContain('data-remove-payment="0"');
});


// ---- Parity grid (12.11.2026) ----
const PARITY_DAY = `journal.data = {date:'2030-04-01',labels:[{id:3,title:'<b>VIP</b>',color:'#ff0000'}],
  staff:[{id:1,name:'Test',working:true,workRanges:[{start:540,end:660},{start:720,end:840}]}],
  records:[{id:8,staffId:1,date:'2030-04-01',time:'09:30',duration:60,clientName:'Анна',attendance:0,services:[{title:'Чистка'}],
    customColor:'#f4a0a0',fontColor:null,labels:[{id:3,title:'',color:''}],online:true,isNew:true,paidFull:false,comment:'Позвонить',technicalBreak:900}]}`;
test('visit block: custom colour wins, contrast text, label dots resolved from the salon list and escaped', () => {
  const h = harness(); h.run(PARITY_DAY + ';jrRender()');
  const html = h.get('jrGrid').innerHTML;
  expect(html).toContain('--jr-yc:#f4a0a0;--jr-yc-bd:#f4a0a0;color:#333');
  expect(html).toContain('class="jr-label-dot" style="background:#ff0000" title="&lt;b&gt;VIP&lt;/b&gt;"');
  expect(html).not.toContain('<b>VIP</b>');
  for (const t of ['Онлайн-запись', 'Новый клиент', 'Есть комментарий']) expect(html).toContain(`title="${t}"`);
  expect(html).not.toContain('title="Оплачено"');
});
test('technical break band under the visit; the break time is busy', () => {
  const h = harness(); h.run(PARITY_DAY + ';jrRender()');
  const html = h.get('jrGrid').innerHTML;
  expect(html).toMatch(/class="jr-break-band"[^>]*title="Технический перерыв 15 мин"/);
  expect(html).not.toContain('data-time="10:30"');   // 09:30 + 60 + 15 → 10:45
  expect(html).toContain('data-time="10:45"');
});
test('break between two shift intervals is its own cell with a label once', () => {
  const h = harness(); h.run(PARITY_DAY + ';jrRender()');
  const html = h.get('jrGrid').innerHTML;
  expect((html.match(/jr-cell-break/g) || []).length).toBe(4);   // 11:00–12:00 = 4 quarters
  expect((html.match(/>Перерыв</g) || []).length).toBe(1);
});
test('custom colours only as #rrggbb; an injected colour is ignored', () => {
  const h = harness();
  expect(h.context.jrVisitStyle({ customColor: 'red;background:url(x)' })).toBe('');
  expect(h.context.jrVisitStyle({ customColor: '#000000' })).toBe('--jr-yc:#000000;--jr-yc-bd:#000000;color:#fff;');
  expect(h.context.jrVisitStyle({ customColor: '#ffffff', fontColor: '#123456' })).toBe('--jr-yc:#ffffff;--jr-yc-bd:#ffffff;color:#123456;');
  expect(h.context.jrContrastColor('#f7c76d')).toBe('#333');
});
test('columns carry staff and date for drag-and-drop', () => {
  const h = harness(); h.run(PARITY_DAY + ';jrRender()');
  expect(h.get('jrGrid').innerHTML).toContain('<div class="jr-column" data-staff="1" data-date="2030-04-01">');
});
test('print: toolbar button and print stylesheet keep colours', () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
  expect(html).toContain('id="jrPrint"');
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/journal.css'), 'utf8');
  expect(css).toMatch(/@media print\{[^]*print-color-adjust:exact/);
  expect(css).toContain('.jr-cell-break');
});

test('technical break occupies the lane; paid mark appears with paidFull', () => {
  const h = harness();
  const l = h.context.jrLayout([{ id: 1, time: '10:00', duration: 30, technicalBreak: 1800 }, { id: 2, time: '10:45', duration: 30 }]);
  expect(l[0].lane).not.toBe(l[1].lane);
  expect(h.context.jrVisitMarks({ paidFull: true })).toContain('title="Оплачено"');
  expect(h.context.jrVisitMarks({})).toBe('');
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/journal.css'), 'utf8');
  expect(css).not.toContain('[style*=');
});

const WEEK = { from: '2030-04-01', to: '2030-04-07', staff: { id: 1, name: 'Юлия' }, allStaff: [{ id: 1, name: 'Юлия' }], labels: [],
  days: ['01', '02', '03', '04', '05', '06', '07'].map((d, i) => ({ date: `2030-04-${d}`, working: i === 0, workRanges: i === 0 ? [{ start: 540, end: 720 }] : [],
    records: i === 0 ? [{ id: 8, staffId: 1, date: '2030-04-01', time: '10:00', duration: 60, clientName: 'Анна', attendance: 0, services: [] }] : [] })) };
const DAY = { date: '2030-04-03', fetchedAt: '2030-04-03T06:00:00Z', staff: [{ id: 1, name: 'Юлия', working: true, workRanges: [] }], records: [], services: [], categories: [], labels: [] };
test('week view loads day and week together and renders 7 date columns of one master', async () => {
  const h = harness(); h.get('jrDate').value = '2030-04-03';
  h.context.jrApi = jest.fn(async p => (p.startsWith('week') ? WEEK : DAY));
  h.context.jrUpdateDispatchButton = jest.fn();   // harness nodes have no classList
  h.run(`journal.view = 'week'`);
  await h.context.loadJournal();
  expect(h.context.jrApi.mock.calls.map(c => c[0])).toEqual(['day?date=2030-04-03', 'week?date=2030-04-03']);
  const html = h.get('jrGrid').innerHTML;
  expect((html.match(/<div class="jr-column"/g) || []).length).toBe(7);
  expect(html).toContain('пн 01.04');
  expect(html).toContain('data-date="2030-04-07"');
  expect(html).toContain('data-record="8"');
  expect(h.run('journal.data.date')).toBe('2030-04-03');
});
test('week: staff filter is sent; arrows move by 7 days', async () => {
  const h = harness(); h.get('jrDate').value = '2030-04-03'; h.get('jrStaffFilter').value = '1';
  h.context.jrApi = jest.fn(async p => (p.startsWith('week') ? WEEK : DAY));
  h.context.jrUpdateDispatchButton = jest.fn();   // harness nodes have no classList
  h.run(`journal.view = 'week'`);
  await h.context.loadJournal();
  expect(h.context.jrApi.mock.calls[1][0]).toBe('week?date=2030-04-03&staffId=1');
  h.context.loadJournal = jest.fn();
  h.context.jrShift(1);
  expect(h.get('jrDate').value).toBe('2030-04-10');
});
test.each([true, false])('week staff switch clears stale actions and ignores late replies (latest fails: %s)', async latestFails => {
  const h = harness();
  h.run("journal.view = 'week'");
  h.get('jrDate').value = DAY.date;
  const staff = [1, 2, 3].map(id => ({ id, name: 'Master ' + id }));
  const weekFor = id => ({ ...WEEK, staff: staff[id - 1], allStaff: staff });
  h.context.jrUpdateDispatchButton = jest.fn();
  h.context.jrApi = jest.fn(async path => path.startsWith('day?') ? DAY : weekFor(1));
  await h.context.loadJournal();
  expect(h.get('jrGrid').innerHTML).toContain('Master 1');
  const pending = new Map();
  h.context.jrApi = jest.fn(path => path.startsWith('day?') ? Promise.resolve(DAY) :
    new Promise((resolve, reject) => pending.set(new URLSearchParams(path.split('?')[1]).get('staffId'), { resolve, reject })));
  const filter = h.get('jrStaffFilter');
  filter.value = '2';
  const earlier = h.context.jrStaffChanged();
  expect(h.get('jrGrid').innerHTML).toBe('');
  expect(h.get('jrNew').disabled).toBe(true);
  expect(h.get('jrState').textContent).toContain('Загружаем');
  filter.value = '3';
  const latest = h.context.jrStaffChanged();
  if (latestFails) {
    pending.get('3').reject(new Error('Ошибка загрузки'));
    await latest;
    pending.get('2').resolve(weekFor(2));
    await earlier;
    expect(h.get('jrState').textContent).toBe('Ошибка загрузки');
    expect(filter.value).toBe('1');
    expect(h.get('jrGrid').innerHTML).toBe('');
    expect(h.run('journal.week')).toBeNull();
    expect(h.get('jrNew').disabled).toBe(true);
  } else {
    pending.get('3').resolve(weekFor(3));
    await latest;
    pending.get('2').reject(new Error('Поздняя ошибка'));
    await earlier;
    expect(filter.value).toBe('3');
    expect(h.get('jrGrid').innerHTML).toContain('Master 3');
    expect(h.get('jrState').textContent).toContain('Загружено');
  }
});
test('week: a free cell of another day opens the form on that day', () => {
  const h = harness();
  h.run(`journal.view='week'; journal.data = ${JSON.stringify(DAY)}; journal.week = ${JSON.stringify(WEEK)};`);
  h.context.jrForm = jest.fn();
  h.context.jrGridCreate(1, '09:00', '2030-04-01');
  expect(h.context.jrForm).toHaveBeenCalledWith(null, { staffId: 1, time: '09:00', date: '2030-04-01' });
  h.context.jrGridCreate(1, '09:00', '2030-04-02');   // day off
  expect(h.context.jrForm).toHaveBeenCalledTimes(1);
});
test('month cells start on Monday and carry density', () => {
  const h = harness();
  const cells = h.context.jrMonthCells('2026-11', [{ date: '2026-11-02', records: 12, workingStaff: 4, density: 2 }]);
  expect(cells).toHaveLength(36);                    // 1 Nov 2026 is a Sunday: 6 blanks
  expect(cells.slice(0, 6)).toEqual([null, null, null, null, null, null]);
  expect(cells[7]).toEqual({ date: '2026-11-02', day: 2, records: 12, density: 2 });
  expect(h.context.jrMonthAdd('2026-12', 1)).toBe('2027-01');
});
test('month picker renders days with dots and survives an API error', async () => {
  const h = harness(); h.get('jrDate').value = '2026-11-12';
  h.context.jrApi = jest.fn().mockResolvedValue({ month: '2026-11', days: [{ date: '2026-11-02', records: 12, workingStaff: 4, density: 2 }] });
  await h.context.jrMonthPicker();
  expect(h.context.jrApi).toHaveBeenCalledWith('month?month=2026-11');
  const html = h.get('jrMonth').innerHTML;
  expect(html).toContain('data-month-date="2026-11-02"');
  expect(html).toContain('jr-density-2');
  expect(html).toContain('data-month-date="2026-11-12" title="Записей: 0"');
  expect(h.get('jrMonth').hidden).toBe(false);
  h.context.jrApi = jest.fn().mockRejectedValue(new Error('<b>нет связи</b>'));
  await h.context.jrMonthPicker('2026-12');
  expect(h.get('jrMonth').innerHTML).toContain('&lt;b&gt;нет связи');
});
test('phone (≤700px): all selected masters remain visible; week is not offered', async () => {
  const h = harness(); h.context.window = { matchMedia: q => ({ matches: q === '(max-width: 700px)' }) };
  h.get('jrWorkingOnly').checked = false;
  h.run(`journal.data = {date:'2030-04-01',labels:[],staff:[{id:1,name:'Юлия',working:true,workRanges:[]},{id:2,name:'Пери',working:true,workRanges:[]}],records:[]}; jrRender()`);
  expect((h.get('jrGrid').innerHTML.match(/<div class="jr-column"/g) || []).length).toBe(2);
  expect(h.get('jrStaffChips').hidden).toBe(true);
  h.get('jrStaffFilter').value = '2';
  h.context.jrRender();
  expect((h.get('jrGrid').innerHTML.match(/<div class="jr-column"/g) || []).length).toBe(1);
  expect(h.get('jrGrid').innerHTML).toContain('data-staff="2"');
  h.context.loadJournal = jest.fn();
  h.context.jrSetView('week');
  expect(h.run('journal.view')).toBe('day');
});
test('the 700px threshold is the same in JS and CSS', () => {
  const h = harness();
  expect(h.run('JR_MOBILE_MAX')).toBe(700);
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/journal.css'), 'utf8');
  expect(css).toMatch(/@media \(max-width:700px\)\{\s*#jrViewWeek\{display:none\}/);
});

test('month: days without schedule data (density null) render neutral, no dots', async () => {
  const h = harness(); h.get('jrDate').value = '2026-11-12';
  h.context.jrApi = jest.fn().mockResolvedValue({ days: [{ date: '2026-11-02', records: 1, workingStaff: 0, density: null }] });
  expect(h.context.jrMonthCells('2026-11', [{ date: '2026-11-02', records: 1, density: null }])[7].density).toBeNull();
  await h.context.jrMonthPicker();
  expect(h.get('jrMonth').innerHTML).toContain('jr-density-none');
});
test('print rules are scoped to the journal page (no bare .topbar / #app)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/journal.css'), 'utf8');
  const print = css.slice(css.indexOf('@media print{'));
  const block = print.slice(0, print.indexOf('\n}\n') + 3);
  for (const sel of ['.topbar', '.mnav-drawer', '#app', '#app::before', '.content']) {
    const bare = new RegExp('(^|[,\\s{])' + sel.replace(/[.#:]/g, '\\$&') + '(?=[,{\\s])', 'gm');
    for (const mm of block.matchAll(bare)) expect(block.slice(Math.max(0, mm.index - 25), mm.index + 1)).toContain('body[data-page="journal"]');
  }
});

test('week: staff filter is built from week.allStaff and keeps the master across an off-day week', async () => {
  const h = harness(); h.get('jrDate').value = '2030-04-03'; h.get('jrStaffFilter').value = '2';
  const w = { ...WEEK, staff: { id: 2, name: 'Пери' }, allStaff: [{ id: 1, name: 'Юлия' }, { id: 2, name: 'Пери' }] };
  h.context.jrApi = jest.fn(async p => (p.startsWith('week') ? w : { ...DAY, staff: [{ id: 1, name: 'Юлия', working: true, workRanges: [] }] }));
  h.context.jrUpdateDispatchButton = jest.fn();
  h.run(`journal.view = 'week'`);
  await h.context.loadJournal();
  expect(h.get('jrStaffFilter').innerHTML).toContain('value="2"');
  expect(h.get('jrStaffFilter').innerHTML).not.toContain('Все сотрудники');
  expect(h.get('jrStaffFilter').value).toBe('2');
  h.context.jrShift(1);
  await new Promise(r => setTimeout(r, 0));
  expect(h.get('jrStaffFilter').value).toBe('2');
  expect(h.context.jrApi.mock.calls.at(-1)[0]).toBe('week?date=2030-04-10&staffId=2');
});
test('forced day on phone syncs the view buttons', async () => {
  const h = harness(); h.context.window = { matchMedia: () => ({ matches: true }) };
  const week = h.get('jrViewWeek'); week.classList = { toggle: jest.fn() }; week.setAttribute = jest.fn();
  h.context.jrApi = jest.fn(async () => DAY); h.context.jrUpdateDispatchButton = jest.fn();
  h.run(`journal.view = 'week'`);
  await h.context.loadJournal();
  expect(h.run('journal.view')).toBe('day');
  expect(week.classList.toggle).toHaveBeenCalledWith('is-active', false);
  expect(week.setAttribute).toHaveBeenCalledWith('aria-pressed', 'false');
});
test('day view makes exactly one request (no week)', async () => {
  const h = harness(); h.get('jrDate').value = '2030-04-03';
  h.context.jrApi = jest.fn(async () => DAY); h.context.jrUpdateDispatchButton = jest.fn();
  await h.context.loadJournal();
  expect(h.context.jrApi.mock.calls.map(c => c[0])).toEqual(['day?date=2030-04-03']);
});
test('month button toggles: second press closes without a request', async () => {
  const h = harness(); h.get('jrDate').value = '2026-11-12';
  h.context.jrApi = jest.fn().mockResolvedValue({ days: [] });
  await h.context.jrMonthPicker();
  await h.context.jrMonthPicker();
  expect(h.context.jrApi).toHaveBeenCalledTimes(1);
  expect(h.get('jrMonth').hidden).toBe(true);
});
test('week: queue polling looks at records of every day of the week', () => {
  const h = harness();
  h.context.document.body = { dataset: { page: 'journal' } };
  h.run(`journal.view='week'; journal.data={records:[]}; journal.week={days:[{records:[]},{records:[{id:1,sync:{status:'queued',released:true}}]}]}; jrSchedulePoll()`);
  expect(h.run('journal.pollTimer')).toBeTruthy();
  h.run('clearTimeout(journal.pollTimer)');
});
test('phone with no staff keeps the chips strip hidden', () => {
  const h = harness(); h.context.window = { matchMedia: () => ({ matches: true }) };
  h.get('jrWorkingOnly').checked = true;
  h.run(`journal.data = {date:'2030-04-01',labels:[],staff:[],records:[]}; jrRender()`);
  expect(h.get('jrStaffChips').hidden).toBe(true);
});
// ---- Drag-and-drop (12.11.2026): synthetic pointer events ----
const DRAG_DAY = `journal.view='day'; journal.data = {date:'2030-04-01',labels:[],
  staff:[{id:1,name:'Юлия',working:true,workRanges:[{start:540,end:1080}]},{id:2,name:'Пери',working:true,workRanges:[{start:540,end:1080}]}],
  records:[{id:8,staffId:1,date:'2030-04-01',time:'10:00',duration:60,clientName:'Анна',attendance:0,services:[]},
           {id:9,staffId:2,date:'2030-04-01',time:'12:00',duration:60,clientName:'Борис',attendance:0,services:[]}]}`;
const columnAt = (staff, date) => () => ({ closest: () => ({ dataset: { staff: String(staff), date } }) });
function dragHarness() {
  const h = harness(); h.run(DRAG_DAY);
  h.context.confirm = jest.fn(() => true);
  h.context.jrApi = jest.fn().mockResolvedValue({ outboxId: 3, recordId: 8, status: 'queued' });
  h.context.loadJournal = jest.fn(); h.context.jrRender = jest.fn();
  return h;
}
test('drag: move to another master, confirmed, sends one move session', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(2, '2030-04-01');
  expect(h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move')).toBe(true);
  h.context.jrDragMove({ clientX: 300, clientY: 100 + 240 * h.run('jrPxPerMin()') });
  expect(await h.context.jrDragEnd({ clientX: 300, clientY: 100 + 240 * h.run('jrPxPerMin()') })).toBe(true);
  expect(h.context.confirm).toHaveBeenCalledWith('Перенести запись Анна на 14:00 к специалисту Пери?');
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', { sessionId: 'synthetic-uuid-1', recordId: 8, move: { date: '2030-04-01', time: '14:00', staffId: 2 } });
  expect(h.context.loadJournal).toHaveBeenCalledWith({ silent: true });
  expect(h.run('journal.drag')).toBe(null);
});
test('drag: 5-minute grid; cancelling the confirmation changes nothing', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(1, '2030-04-01');
  h.context.confirm = jest.fn(() => false);
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 37 * h.run('jrPxPerMin()') })).toBe(false);
  expect(h.context.confirm).toHaveBeenCalledWith('Перенести запись Анна на 10:35 к специалисту Юлия?');
  expect(h.context.jrApi).not.toHaveBeenCalled();
  expect(h.context.jrRender).toHaveBeenCalled();
});
test('drag: over another visit of that master is refused before asking', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(2, '2030-04-01');
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 300, clientY: 100 + 120 * h.run('jrPxPerMin()') })).toBe(false);   // 12:00 at Пери = Борис
  expect(h.context.notify).toHaveBeenCalledWith('Время занято другой записью.', 'err');
  expect(h.context.confirm).not.toHaveBeenCalled();
  expect(h.context.jrApi).not.toHaveBeenCalled();
});
test('drag: outside the shift is refused', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(1, '2030-04-01');
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 450 * h.run('jrPxPerMin()') })).toBe(false);   // 17:30 + 60 > 18:00
  expect(h.context.notify).toHaveBeenCalledWith('Это время вне рабочего графика специалиста.', 'err');
});
test('resize: confirmed new length goes as edit.seanceLength', async () => {
  const h = dragHarness();
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'resize');
  h.context.jrDragMove({ clientX: 100, clientY: 100 + 15 * h.run('jrPxPerMin()') });
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 15 * h.run('jrPxPerMin()') })).toBe(true);
  expect(h.context.confirm).toHaveBeenCalledWith('Длительность 60 → 75 мин?');
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', { sessionId: 'synthetic-uuid-1', recordId: 8, edit: { seanceLength: 75 } });
});
test('resize-only permission covers paid, arrived and no-show records but never move', () => {
  const h = dragHarness();
  for (const change of [{ paid: true }, { attendance: 1 }, { attendance: -1 }]) {
    const record = { id: 8, time: '10:00', ...change };
    expect(h.context.jrResizeAllowed(record)).toBe(true);
    expect(h.context.jrDragAllowed(record)).toBe(false);
  }
  for (const change of [{ deleted: true }, { continued: true }, { sync: { status: 'running', released: true } }, { sync: { status: 'failed' } }, { time: '' }]) {
    expect(h.context.jrResizeAllowed({ id: 8, time: '10:00', ...change })).toBe(false);
  }
});
test('resize-only records shorten in place without grid checks or move fields', async () => {
  const h = dragHarness();
  h.run(`journal.data.records[0].paid = true; journal.data.staff[0].workRanges = []`);
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'resize');
  h.context.jrDragMove({ clientX: 100, clientY: 100 - 12 * h.run('jrPxPerMin()') });
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 - 12 * h.run('jrPxPerMin()') })).toBe(true);
  expect(h.context.confirm).toHaveBeenCalledWith('Длительность 60 → 50 мин?');
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', { sessionId: 'synthetic-uuid-1', recordId: 8, edit: { seanceLength: 50 } });
  expect(h.context.jrApi.mock.calls[0][1]).not.toHaveProperty('move');
});
test('resize-only cancellation and save error restore the block', async () => {
  const h = dragHarness();
  h.run('journal.data.records[0].paid = true');
  h.context.confirm = jest.fn(() => false);
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'resize');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 - 12 * h.run('jrPxPerMin()') })).toBe(false);
  expect(h.context.jrApi).not.toHaveBeenCalled();
  expect(h.context.jrRender).toHaveBeenCalled();

  h.context.confirm = jest.fn(() => true);
  h.context.jrApi = jest.fn().mockRejectedValue(new Error('Не удалось сохранить'));
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'resize');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 - 12 * h.run('jrPxPerMin()') })).toBe(false);
  expect(h.context.notify).toHaveBeenCalledWith('Не удалось сохранить', 'err');
  expect(h.context.jrRender).toHaveBeenCalled();
});
test('server refusal: message shown, block returns', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(1, '2030-04-01');
  h.context.jrApi = jest.fn().mockRejectedValue(Object.assign(new Error('Время уже занято. Выберите другое.'), { status: 409, code: 'slot_taken' }));
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 60 * h.run('jrPxPerMin()') })).toBe(false);
  expect(h.context.notify).toHaveBeenCalledWith('Время уже занято. Выберите другое.', 'err');
  expect(h.context.jrRender).toHaveBeenCalled();
  expect(h.context.loadJournal).not.toHaveBeenCalled();
});
test('a tiny movement is a click; locked records do not start a drag', async () => {
  const h = dragHarness();
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 101, clientY: 102 })).toBe(false);
  expect(h.context.confirm).not.toHaveBeenCalled();
  const base = { id: 1, time: '10:00', attendance: 0 };
  expect(h.context.jrDragAllowed(base)).toBe(true);
  for (const r of [{ ...base, continued: true }, { ...base, paid: true }, { ...base, deleted: true }, { ...base, attendance: 1 }, { ...base, attendance: -1 },
    { ...base, sync: { status: 'running', released: true } }, { ...base, sync: { status: 'failed' } }]) expect(h.context.jrDragAllowed(r)).toBe(false);
  expect(h.context.jrDragAllowed({ ...base, sync: { status: 'queued', released: false } })).toBe(true);
  expect(h.context.jrDragStart({ button: 2, clientX: 0, clientY: 0 }, 8, 'move')).toBe(false);
});
test('week: dropping on another day of the same master', async () => {
  const h = dragHarness();
  h.run(`journal.view='week'; journal.week = {staff:{id:1,name:'Юлия'},days:[
    {date:'2030-04-01',workRanges:[{start:540,end:1080}],records:[{id:8,staffId:1,date:'2030-04-01',time:'10:00',duration:60,clientName:'Анна',attendance:0,services:[]}]},
    {date:'2030-04-02',workRanges:[{start:540,end:1080}],records:[]}]}`);
  h.context.document.elementFromPoint = columnAt(1, '2030-04-02');
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  expect(await h.context.jrDragEnd({ clientX: 300, clientY: 100 })).toBe(true);
  expect(h.context.confirm).toHaveBeenCalledWith('Перенести запись Анна на 02.04 10:00 к специалисту Юлия?');
  expect(h.context.jrApi.mock.calls[0][1].move).toEqual({ date: '2030-04-02', time: '10:00', staffId: 1 });
});
test('draggable blocks get the resize handle', () => {
  const h = harness(); h.run(DRAG_DAY + ';jrRender()');
  const html = h.get('jrGrid').innerHTML;
  expect(html).toMatch(/class="[^"]*jr-draggable[^\"]*jr-resizable[^\"]*" data-record="8"/);
  expect(html).toContain('<i class="jr-resize" data-resize="1" aria-hidden="true"></i>');
});
test('jrDropCheck: past time refused; the technical break of a neighbour counts as busy', () => {
  const h = harness();
  const staff = { id: 1, workRanges: [{ start: 540, end: 1080 }] };
  const record = { id: 8, staffId: 1, time: '10:00', duration: 60 };
  const now = Date.parse('2030-04-01T12:00:00+03:00');
  expect(h.context.jrDropCheck({ record, staff, date: '2030-04-01', minute: 660, duration: 60, records: [], now }).reason).toBe('Это время уже прошло.');
  const neighbour = { id: 9, staffId: 1, date: '2030-04-01', time: '13:00', duration: 60, technicalBreak: 900 };   // busy till 14:15
  expect(h.context.jrDropCheck({ record, staff, date: '2030-04-01', minute: 840, duration: 60, records: [neighbour], now: 0 }).ok).toBe(false);
  expect(h.context.jrDropCheck({ record, staff, date: '2030-04-01', minute: 855, duration: 60, records: [neighbour], now: 0 }).ok).toBe(true);
  // Another master's visit at the same time does not block.
  expect(h.context.jrDropCheck({ record, staff, date: '2030-04-01', minute: 780, duration: 60, records: [{ ...neighbour, staffId: 2 }], now: 0 }).ok).toBe(true);
});
test('phone: no drag handle and no drag start; a background render waits for the drop', () => {
  const h = harness(); h.context.window = { matchMedia: () => ({ matches: true }) };
  h.run(DRAG_DAY + ';jrRender()');
  expect(h.get('jrGrid').innerHTML).not.toContain('jr-resize');
  const el = { dataset: { record: '8' } };
  h.context.jrDragBegin(el, { button: 0, clientX: 0, clientY: 0, target: {} });
  expect(h.run('journal.drag')).toBeFalsy();
  const d = harness(); d.run(DRAG_DAY + ';jrRender()');
  d.run(`journal.drag = {moved:true}`); d.get('jrGrid').innerHTML = 'kept';
  d.context.jrRender();
  expect(d.get('jrGrid').innerHTML).toBe('kept');
});
// ---- Drag review fixes (13.11.2026) ----
function dragDom(h) {
  const on = { doc: {}, win: {} };
  const add = box => jest.fn((type, fn) => { (box[type] = box[type] || []).push(fn); });
  const remove = box => jest.fn((type, fn) => { box[type] = (box[type] || []).filter(x => x !== fn); });
  Object.assign(h.context.document, { addEventListener: add(on.doc), removeEventListener: remove(on.doc) });
  h.context.window = { addEventListener: add(on.win), removeEventListener: remove(on.win) };
  const fire = (box, type, ev) => (box[type] || []).slice().forEach(fn => fn(ev));
  return { on, fire };
}
const dragEl = (record, date, draggable = true) => ({ dataset: { record: String(record) }, style: {},
  classList: { contains: c => draggable && (c === 'jr-draggable' || c === 'jr-resizable'), add: jest.fn(), remove: jest.fn() },
  closest: () => ({ dataset: { date } }) });
test('drag review: week «continuation» with the same id never starts a drag; non-draggable blocks are ignored', () => {
  const h = dragHarness(); dragDom(h);
  h.run(`journal.view='week'; journal.week = {staff:{id:1,name:'Юлия'},days:[
    {date:'2030-04-01',workRanges:[{start:540,end:1440}],records:[{id:8,staffId:1,date:'2030-04-01',time:'22:00',duration:240,clientName:'Анна',attendance:0,services:[]}]},
    {date:'2030-04-02',workRanges:[{start:0,end:1080}],records:[{id:8,staffId:1,date:'2030-04-02',time:'00:00',duration:120,continued:true,clientName:'Анна',attendance:0,services:[]}]}]}`);
  expect(h.context.jrDragStart({ button: 0, clientX: 0, clientY: 0 }, 8, 'move', '2030-04-02')).toBe(false);
  expect(h.context.jrDragStart({ button: 0, clientX: 0, clientY: 0 }, 8, 'move', '2030-04-01')).toBe(true);
  h.run('journal.drag = null');
  h.context.jrDragBegin(dragEl(8, '2030-04-02', false), { button: 0, clientX: 0, clientY: 0, target: {} });
  expect(h.run('journal.drag')).toBeFalsy();
  h.context.jrDragBegin(dragEl(8, '2030-04-02', true), { button: 0, clientX: 0, clientY: 0, target: {} });
  expect(h.run('journal.drag')).toBeFalsy();
  h.context.jrDragBegin(dragEl(8, '2030-04-01', true), { button: 0, clientX: 0, clientY: 0, target: {} });
  expect(h.run('journal.drag.record.continued')).toBeFalsy();
});
test('drag review: lost pointerup — blur, Escape or a move without buttons cancels and restores the block', () => {
  for (const lose of ['blur', 'escape', 'buttons']) {
    const h = dragHarness(); const { on, fire } = dragDom(h);
    h.context.document.elementFromPoint = columnAt(1, '2030-04-01');
    const el = dragEl(8, '2030-04-01');
    h.context.jrDragBegin(el, { button: 0, clientX: 100, clientY: 100, target: {} });
    fire(on.doc, 'pointermove', { clientX: 100, clientY: 160, buttons: 1 });
    expect(el.style.pointerEvents).toBe('none');
    if (lose === 'blur') fire(on.win, 'blur', {});
    else if (lose === 'escape') fire(on.doc, 'keydown', { key: 'Escape' });
    else fire(on.doc, 'pointermove', { clientX: 100, clientY: 170, buttons: 0 });
    expect({ lose, drag: h.run('journal.drag'), pe: el.style.pointerEvents, tr: el.style.transform }).toEqual({ lose, drag: null, pe: '', tr: '' });
    expect(h.context.jrRender).toHaveBeenCalled();
    expect([...Object.values(on.doc), ...Object.values(on.win)].every(list => list.length === 0)).toBe(true);
    fire(on.doc, 'pointerup', { clientX: 100, clientY: 200 });
    expect(h.context.confirm).not.toHaveBeenCalled();
  }
});
test('drag review: a new drag removes the listeners of an unfinished one', () => {
  const h = dragHarness(); const { on } = dragDom(h);
  h.context.jrDragBegin(dragEl(8, '2030-04-01'), { button: 0, clientX: 0, clientY: 0, target: {} });
  h.context.jrDragBegin(dragEl(8, '2030-04-01'), { button: 0, clientX: 0, clientY: 0, target: {} });
  expect(on.doc.pointerup.length).toBe(1);
  expect(on.win.blur.length).toBe(1);
});
test('drag review: jrDragAllowed follows the card rule; resize of a visit without length starts from 15', async () => {
  const h = dragHarness();
  const base = { id: 1, time: '10:00', attendance: 0 };
  expect(h.context.jrDragAllowed({ ...base, attendance: 2 })).toBe(true);
  expect(h.context.jrDragAllowed({ ...base, time: '' })).toBe(false);
  h.run(`journal.data.records[0].duration = 0`);
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'resize');
  expect(await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 15 * h.run('jrPxPerMin()') })).toBe(true);
  expect(h.context.confirm).toHaveBeenCalledWith('Длительность 15 → 30 мин?');
});
test('drag review: click suppression is armed after the confirmation, not before it', async () => {
  const h = dragHarness(); h.context.document.elementFromPoint = columnAt(1, '2030-04-01');
  let armedAtConfirm = null;
  h.context.confirm = jest.fn(() => { armedAtConfirm = h.run('journal.suppressClickUntil || 0'); return false; });
  h.context.jrDragStart({ button: 0, clientX: 100, clientY: 100 }, 8, 'move');
  const before = Date.now();
  await h.context.jrDragEnd({ clientX: 100, clientY: 100 + 60 * h.run('jrPxPerMin()') });
  expect(armedAtConfirm).toBe(0);
  expect(h.run('journal.suppressClickUntil')).toBeGreaterThanOrEqual(before + 400);
});
test('drag review: a plain click and a cancelled resize keep the rendered block height', async () => {
  const h = dragHarness(); const { on, fire } = dragDom(h);
  const el = dragEl(8, '2030-04-01'); el.style.height = '94px';
  h.context.jrDragBegin(el, { button: 0, clientX: 100, clientY: 100, target: {} });
  fire(on.doc, 'pointerup', { clientX: 100, clientY: 101 });
  await Promise.resolve();
  expect(el.style.height).toBe('94px');
  h.context.confirm = jest.fn(() => false);
  h.context.jrDragBegin(el, { button: 0, clientX: 100, clientY: 100, target: { dataset: { resize: '1' } } });
  fire(on.doc, 'pointermove', { clientX: 100, clientY: 100 + 15 * h.run('jrPxPerMin()'), buttons: 1 });
  expect(el.style.height).not.toBe('94px');
  fire(on.doc, 'pointerup', { clientX: 100, clientY: 100 + 15 * h.run('jrPxPerMin()') });
  await Promise.resolve();
  expect(h.context.confirm).toHaveBeenCalledWith('Длительность 60 → 75 мин?');
  expect(el.style.height).toBe('94px');
});
// ---- Card parity (12.11.2026) ----
const CARD = { id: 8, staffId: 1, staffName: 'Юлия', date: '2030-04-01', time: '09:15', duration: 60, clientName: 'Анна', clientPhone: '79200255591',
  attendance: 0, paid: false, services: [{ id: 900, title: 'Чистка', cost: 3000 }], comment: '', labels: [{ id: 3, title: '', color: '' }],
  customColor: '#f4a0a0', technicalBreak: 600, notifyClient: false };
const cardHarness = () => {
  const h = harness();
  h.run(`journal.data = {date:'2030-04-01',staff:[{id:1,name:'Юлия'}],services:[{id:70,yclientsId:900,title:'Чистка',staffIds:[1]}],labels:[{id:3,title:'<i>VIP</i>',color:'#ff0000'},{id:4,title:'Важно',color:'#00ff00'}]}`);
  return h;
};
test('card shows phone, editable comment, duration, break, palette, labels and the notify flag', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard(CARD);
  expect(html).toContain('<a href="tel:+79200255591">+7 920 025-55-91</a>');
  expect(html).toContain('id="jrCopyPhone"');
  expect(html).toMatch(/<textarea id="jrCommentEdit" rows="4" maxlength="1000" placeholder="Комментарий не указан">/);
  expect(html).toMatch(/id="jrDurationEdit" type="number" min="5" max="720" step="5" value="60">/);
  expect(html).toContain('<option value="10" selected>10 мин</option>');
  expect((html.match(/data-color="/g) || []).length).toBe(8);
  for (const title of ['По умолчанию', 'Красный', 'Оранжевый', 'Жёлтый', 'Зелёный', 'Голубой', 'Синий', 'Фиолетовый']) {
    expect(html).toContain(title);
  }
  expect(html).toContain('class="jr-extra-color-choice is-current" data-color="#f4a0a0"');
  expect(html).toContain('data-label="3" checked');
  expect(html).toContain('&lt;i&gt;VIP&lt;/i&gt;');
  expect(html).toContain('id="jrNoNotify" checked');
  expect(html).toContain('id="jrDelete"');
  expect(html).toContain('id="jrRebook"');
  expect(html).toContain('id="jrChangeClient"');
});
test('arrived unpaid visit: comment/colour editable; duration, client and delete are not', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard({ ...CARD, attendance: 1 });
  expect(html).toContain('<textarea id="jrCommentEdit" rows="4" maxlength="1000" placeholder="Комментарий не указан">');
  expect(html).toMatch(/id="jrDurationEdit"[^>]* disabled>/);
  expect(html).not.toContain('id="jrDelete"');
  expect(html).not.toContain('id="jrChangeClient"');
  const paid = h.context.jrAppointmentCard({ ...CARD, paid: true });
  expect(paid).toContain('<textarea id="jrCommentEdit" rows="4" maxlength="1000" placeholder="Комментарий не указан" readonly>');
});
test('card edits go into one session: comment, duration, break, colour, labels, notify', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord({ ...CARD, notifyClient: true, customColor: null, labels: [] });
  h.get('jrCommentEdit').value = 'Позвонить'; h.get('jrCommentEdit').oninput();
  h.get('jrDurationEdit').value = '75'; h.get('jrDurationEdit').onchange();
  h.get('jrBreakEdit').value = '10'; h.get('jrBreakEdit').onchange();
  h.get('jrNoNotify').checked = true; h.get('jrNoNotify').onchange();
  h.context.jrCardEdit('customColor', '#f4a0a0');
  h.context.jrCardEdit('labelIds', [3]);
  expect(h.get('jrSaveChanges').disabled).toBe(false);
  h.context.jrApi = jest.fn().mockResolvedValue({ outboxId: 1, recordId: 8, status: 'queued' }); h.context.loadJournal = jest.fn();
  await h.get('jrSaveChanges').onclick();
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', expect.objectContaining({ recordId: 8,
    edit: { comment: 'Позвонить', seanceLength: 75, technicalBreak: 600, notifyClient: false, customColor: '#f4a0a0', labelIds: [3] } }));
});
test('an invalid duration is not put into the session', () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.get('jrDurationEdit').value = '7'; h.get('jrDurationEdit').onchange();
  expect(h.run('journal.session.edit')).toBeFalsy();
  expect(h.get('jrModalError').textContent).toContain('кратно 5');
});
test('change client: the card search picks a client into edit.client', () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrLoadClients = jest.fn();
  h.get('jrChangeClient').onclick();
  expect(h.get('jrChangeClientBox').hidden).toBe(false);
  const pick = h.context.jrLoadClients.mock.calls[0][1];
  pick({ name: '<b>Борис</b>', phone: '+79000000001' });
  expect(h.run('journal.session.edit.client')).toEqual({ name: '<b>Борис</b>', phone: '79000000001' });
  expect(h.get('jrClientName').textContent).toContain('Борис');
  pick({ name: 'Без телефона', phone: '' });
  expect(h.context.notify).toHaveBeenCalledWith(expect.stringContaining('телефона'), 'err');
});
test('delete: own confirmation explains the difference from cancel; the package carries no edit', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrDeleteRecord(CARD);
  expect(h.get('jrModalBody').innerHTML).toContain('отличие от отмены');
  h.context.jrApi = jest.fn().mockResolvedValue({ outboxId: 2, recordId: 8, status: 'queued' }); h.context.loadJournal = jest.fn();
  await h.get('jrApply').onclick();
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', { sessionId: 'synthetic-uuid-2', recordId: 8, status: 'delete' });
});
test('delete with unsaved card edits asks first (like rebook) instead of carrying them (review 13.11.2026)', () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrCardEdit('notifyClient', true);
  h.context.jrDeleteRecord(CARD);
  expect(h.get('jrModalBody').innerHTML).not.toContain('отличие от отмены');
  expect(h.get('jrCloseAsk').innerHTML).toContain('Есть несохранённые изменения');
});
test('rebook opens the create form with the same client and services and no date', () => {
  const h = cardHarness();
  h.context.jrForm = jest.fn();
  h.context.jrRebook(CARD);
  expect(h.context.jrForm).toHaveBeenCalledWith(null, { staffId: 1, date: '', serviceIds: [70], client: { name: 'Анна', phone: '79200255591' } });
});
test('create form: «не уведомлять» goes into create.notifyClient', () => {
  const h = harness(); createForm(h);
  expect(h.context.jrFormDraft(null)).not.toHaveProperty('notifyClient');
  h.get('jrCreateNoNotify').checked = true;
  expect(h.context.jrFormDraft(null).notifyClient).toBe(false);
});
test('a record deleted locally says it waits for sending', () => {
  const h = harness();
  expect(h.context.jrStatusBar({ deleted: true, sync: { status: 'queued', released: false } })).toContain('Удалена (ждёт отправки)');
  expect(h.context.jrStatusBar({ deleted: true })).toContain('Запись удалена');
});
// ---- Task 12 review fixes ----
test('jrSave: a local cancel (status cancelled) says the record was removed from the journal', async () => {
  const h = cardHarness(); h.context.jrRenderRecord(CARD);
  h.context.loadJournal = jest.fn(); h.context.notify.mockClear();
  h.context.jrApi = jest.fn().mockResolvedValue({ outboxId: 0, recordId: -3, status: 'cancelled' });
  expect(await h.context.jrSave({ sessionId: 's', recordId: -3, status: 'delete' })).toBe(true);
  expect(h.context.notify).toHaveBeenCalledWith('Запись удалена из журнала.');
  expect(h.context.loadJournal).toHaveBeenCalled();
  h.context.notify.mockClear();
  h.context.jrApi = jest.fn().mockResolvedValue({ status: 'queued' });
  await h.context.jrSave({ sessionId: 's2', recordId: 8, edit: {} });
  expect(h.context.notify).toHaveBeenCalledWith(expect.stringContaining('Сохранено в журнале'));
});
test('rebook: unsaved edits ask first; a preset form counts as touched; no stats line for a preset client', () => {
  const h = cardHarness(); h.context.jrRenderRecord(CARD);
  h.context.jrForm = jest.fn();
  h.context.jrCardEdit('comment', 'x');
  h.context.jrRebook(CARD);
  expect(h.context.jrForm).not.toHaveBeenCalled();
  expect(h.get('jrCloseAsk').innerHTML).toContain('Есть несохранённые изменения');
  const h2 = cardHarness(); h2.context.jrRenderRecord(CARD); h2.context.jrForm = jest.fn();
  h2.context.jrRebook(CARD);
  expect(h2.context.jrForm).toHaveBeenCalled();
  expect(h2.run('journal.formTouched')).toBe(true);
  const h3 = harness(); createForm(h3);
  h3.context.jrSelectClient({ name: 'Анна', phone: '79200255591' });
  expect(h3.get('jrClientSummary').textContent).toBe('');
  h3.context.jrSelectClient({ name: 'Анна', phone: '79200255591', visits_count: 2, bonus_balance: 5 });
  expect(h3.get('jrClientSummary').textContent).toContain('Визитов: 2');
});
test('change client: invalid phone or name is rejected before the session', () => {
  const h = cardHarness(); h.context.jrRenderRecord(CARD); h.context.jrLoadClients = jest.fn();
  h.get('jrChangeClient').onclick();
  const pick = h.context.jrLoadClients.mock.calls[0][1];
  h.context.notify.mockClear();
  pick({ name: 'Борис', phone: '12345' });
  pick({ name: '  ', phone: '79000000001' });
  pick({ name: 'x'.repeat(121), phone: '79000000001' });
  expect(h.context.notify).toHaveBeenCalledTimes(3);
  expect(h.run('journal.session.edit')).toBeFalsy();
  pick({ name: 'Борис', phone: '89000000001' });
  expect(h.run('journal.session.edit.client.name')).toBe('Борис');
});
test('colour outside the palette, off-grid break and unknown labels are kept visible', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard({ ...CARD, customColor: '#123456', technicalBreak: 420, labels: [{ id: 99, title: '', color: '' }] });
  expect(html).toContain('class="jr-extra-color-choice is-current" data-color="#123456"');
  expect(html).toContain('<option value="7" selected>7 мин</option>');
  expect(html).not.toContain('<option value="0" selected>');
  expect(html).toContain('data-label="99" checked disabled');
  expect(html).toContain('нет в справочнике');
  h.context.jrRenderRecord({ ...CARD, labels: [{ id: 99, title: '', color: '' }] });
  h.context.jrCardEdit('labelIds', [99]);
  expect(h.run('journal.session.edit.labelIds')).toEqual([99]);
});
test('deleting status text and cancelled (-1) record fields', () => {
  const h = cardHarness();
  expect(h.context.jrStatusBar({ deleted: true, sync: { status: 'running' } })).toContain('Удаляется…');
  const html = h.context.jrAppointmentCard({ ...CARD, attendance: -1 });
  expect(html).not.toMatch(/id="jrCommentEdit"[^>]* readonly>/);
  expect(html).toMatch(/id="jrDurationEdit"[^>]*value="60">/);
  expect(html).toContain('id="jrDelete"');
});
test('unsaved card edit with new fields: kind is edit and closing asks', () => {
  const h = cardHarness(); h.context.jrRenderRecord(CARD);
  h.context.jrCardEdit('customColor', '#f4a0a0');
  expect(h.context.jrUnsavedKind()).toBe('edit');
  h.context.jrClose();
  expect(h.get('jrCloseAsk').hidden).toBe(false);
  expect(h.get('jrCloseAsk').innerHTML).toContain('Есть несохранённые изменения');
});

// ---- History and client panel (12.11.2026) ----
const SUMMARY = { name: 'Анна', phone: '79200255591', visits: { success: 7, fail: 2 }, bonusBalance: 650, loyaltyLevel: 'Золото', totalSpent: 42000,
  lastVisits: [{ date: '2026-11-01', staffName: '<b>Юлия</b>', services: ['Чистка'], attendance: 1 }], abonements: null, bonusesSource: 'card' };
test('card opens history from the record tools into the center column', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard(CARD);
  expect(html).toContain('class="jr-tool-live jr-placeholder" id="jrHistoryOpen" aria-controls="jrHistoryPanel" aria-expanded="false"');
  expect(html).toMatch(/<section class="jr-booking-main jr-booking-panel">[\s\S]*id="jrExtraPanel"[\s\S]*<section id="jrHistoryPanel"[^>]*hidden>[\s\S]*id="jrHistoryClose"/);
  expect(html).toContain('<div id="jrClientSummaryBox">');
  expect(h.context.jrClientPanel(CARD)).not.toContain('jrClientSummaryBox');
});
test('history loads on demand and shows escaped author, action, Moscow timestamp and changes', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn().mockResolvedValue({ recordId: 8, events: [
    { at: '2026-11-11T22:10:37Z', source: 'yclients', author: '<Сотрудник А>', title: 'Запись изменена', changes: [{ field: 'comment', label: 'Комментарий', from: null, to: '<script>x</script>' }] },
    { at: '2026-11-11T22:07:00Z', source: 'journal', author: 'LoyalPro: Сотрудник Б', title: 'перенос — ошибка', changes: [], error: 'Время занято', errorCode: 'slot_taken' },
  ] });
  expect(h.get('jrHistoryPanel').hidden).toBe(true);
  expect(h.context.jrApi).not.toHaveBeenCalled();
  await h.get('jrHistoryOpen').onclick();
  expect(h.context.jrApi).toHaveBeenCalledWith('records/8/history');
  const html = h.get('jrHistory').innerHTML;
  expect(h.get('jrHistoryPanel').hidden).toBe(false);
  expect(html).toContain('Комментарий: — → &lt;script&gt;x&lt;/script&gt;');
  expect(html).toContain('LoyalPro: Сотрудник Б');
  expect(html).toContain('Время занято (slot_taken)');
  expect(html).toContain('<strong>&lt;Сотрудник А&gt;</strong> <span>— Запись изменена —</span> <time datetime="2026-11-11T22:10:37.000Z">Чт, 12 ноября 2026, 01:10:37</time>');
  expect(h.context.jrHistoryHtml([])).toContain('Изменений не зафиксировано');
});
test.each([{ action: 'create', title: 'Создание' }, { title: 'Запись создана' }, { title: 'создание — сохранено' }])('history shows initial values and only resolves available specialist IDs for %j', event => {
  const h = cardHarness();
  h.run(`journal.data.staff = [{ id: 1, name: '<Тестовый специалист>' }];`);
  const html = h.context.jrHistoryHtml([{ ...event, author: '#1', changes: [
    { field: 'staff', label: 'Специалист', from: null, to: '#1' },
    { field: 'staff', label: 'Специалист', from: null, to: '#2' },
    { field: 'comment', label: 'Комментарий', from: null, to: '#1' },
  ] }]);
  expect(html).toContain('<strong>#1</strong>');
  expect(html).toContain('Специалист: &lt;Тестовый специалист&gt;');
  expect(html).toContain('Специалист: #2');
  expect(html).toContain('Комментарий: #1');
  expect(html).toContain('d="M5 12l4 4L19 6"');
  expect(html).not.toContain('→');
});
test('client panel: visits, no-shows, bonuses, abonements, last visits escaped', () => {
  const h = harness();
  const html = h.context.jrClientSummaryHtml(SUMMARY);
  for (const s of ['Всего визитов<span>7</span>', 'Неявок<span>2</span>', 'Бонусы<span>650</span>', 'Уровень<span>Золото</span>', 'не удалось прочитать', 'по карте лояльности']) expect(html).toContain(s);
  expect(html).toContain('&lt;b&gt;Юлия&lt;/b&gt;');
  expect(h.context.jrClientSummaryHtml({ ...SUMMARY, abonements: [] })).toContain('Абонементов нет');
  const ab = h.context.jrClientSummaryHtml({ ...SUMMARY, abonements: [{ title: 'Чистка <x>', balance: 3, expires: '2027-01-01T00:00:00', frozen: true }] });
  expect(ab).toContain('Чистка &lt;x&gt; · осталось 3 · до 2027-01-01 · заморожен');
});
test('client panel loads once per opened card; failure stays inside the panel', async () => {
  const h = cardHarness();
  h.context.jrApi = jest.fn().mockResolvedValue(SUMMARY);
  await h.context.jrLoadClientSummary(CARD);
  await h.context.jrLoadClientSummary(CARD);
  expect(h.context.jrApi).toHaveBeenCalledTimes(1);
  expect(h.context.jrApi).toHaveBeenCalledWith('clients/summary?phone=79200255591');
  expect(h.get('jrClientSummaryBox').innerHTML).toContain('Всего визитов<span>7</span>');
  h.run('journal.modalRequest++');
  h.context.jrApi = jest.fn().mockRejectedValue(new Error('YClients недоступен'));
  await h.context.jrLoadClientSummary(CARD);
  expect(h.get('jrClientSummaryBox').innerHTML).toContain('Не удалось загрузить данные клиента: YClients недоступен');
});
test('client panel: stale answer after the card changed is not drawn', async () => {
  const h = cardHarness();
  let resolve;
  h.context.jrApi = jest.fn(() => new Promise(r => { resolve = r; }));
  const p = h.context.jrLoadClientSummary(CARD);
  h.run('journal.modalRequest++');
  resolve(SUMMARY);
  await p;
  expect(h.get('jrClientSummaryBox').innerHTML).not.toContain('Визитов');
});
test('no phone: the panel says so and does not call the server', async () => {
  const h = cardHarness();
  h.context.jrApi = jest.fn();
  await h.context.jrLoadClientSummary({ ...CARD, clientPhone: '' });
  expect(h.context.jrApi).not.toHaveBeenCalled();
  expect(h.get('jrClientSummaryBox').innerHTML).toContain('Телефон клиента неизвестен');
});

test('queued record (id<0) has a history button and box', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard({ ...CARD, id: -3 });
  expect(html).toContain('jrHistoryOpen');
  expect(html).toContain('id="jrHistory"');
});
test('history survives a re-render of the same card', async () => {
  const h = cardHarness();
  h.context.jrApi = jest.fn().mockResolvedValue({ events: [{ at: '2026-11-12T07:10:37Z', source: 'yclients', author: 'Синхронизация', title: 'Запись изменена', changes: [] }] });
  h.context.jrRenderRecord(CARD);
  await h.get('jrHistoryOpen').onclick();
  h.get('jrHistory').innerHTML = '';
  h.get('jrHistoryPanel').hidden = true;
  h.context.jrRenderRecord(CARD);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.get('jrHistoryPanel').hidden).toBe(false);
  expect(h.get('jrExtraMain').hidden).toBe(true);
  expect(h.get('jrHistory').innerHTML).toContain('Запись изменена');
  expect(h.get('jrHistory').innerHTML).toContain('10:10:37');
});
test('history keeps one pending request through a re-render and displays its error', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  let reject;
  h.context.jrApi = jest.fn(() => new Promise((resolve, onError) => { reject = onError; }));
  const pending = h.get('jrHistoryOpen').onclick();
  h.context.jrRenderRecord(CARD);
  expect(h.get('jrHistory').innerHTML).toContain('Загрузка истории…');
  expect(h.context.jrApi.mock.calls.filter(([path]) => path.endsWith('/history'))).toHaveLength(1);
  reject(new Error('Нет связи'));
  await pending;
  expect(h.get('jrHistoryPanel').hidden).toBe(false);
  expect(h.get('jrHistory').innerHTML).toContain('Нет связи');
});
test('history button toggles closed and a late response cannot reopen it', async () => {
  const h = cardHarness(); let resolve;
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn(() => new Promise(r => { resolve = r; }));
  const button = h.get('jrHistoryOpen');
  const pending = button.onclick();
  expect(h.get('jrHistoryPanel').hidden).toBe(false);
  button.onclick();
  expect(h.get('jrHistoryPanel').hidden).toBe(true);
  resolve({ events: [{ at: '2026-11-12T07:10:00Z', author: 'Мария', title: 'Изменено', changes: [] }] });
  await pending;
  expect(h.get('jrHistoryPanel').hidden).toBe(true);
  expect(h.get('jrHistory').innerHTML).toContain('Изменено');
});
test('closing history by button or Escape restores the card and retains its draft', async () => {
  const h = cardHarness();
  h.get('jrExtraPanel').hidden = true;
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn().mockResolvedValue({ events: [] });
  h.context.jrCardEdit('comment', 'Черновик');
  const panel = h.get('jrHistoryPanel'), toggle = h.get('jrHistoryOpen'), close = h.get('jrHistoryClose');
  const column = panel.parentElement = { scrollTop: 70 };
  toggle.setAttribute = jest.fn();
  toggle.focus = jest.fn();
  close.focus = jest.fn();
  const body = h.get('jrModalBody');
  body.scrollTop = 90;
  await toggle.onclick();
  expect(toggle.setAttribute).toHaveBeenLastCalledWith('aria-expanded', 'true');
  expect(h.get('jrExtraMain').hidden).toBe(true);
  expect(close.focus).toHaveBeenCalled();
  expect(column.scrollTop).toBe(0);
  close.onclick();
  expect(panel.hidden).toBe(true);
  expect(h.get('jrExtraMain').hidden).toBe(false);
  expect(toggle.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(column.scrollTop).toBe(70);
  expect(body.scrollTop).toBe(90);

  await toggle.onclick();
  const escape = { key: 'Escape', preventDefault: jest.fn(), stopPropagation: jest.fn() };
  panel.addEventListener.mock.calls.find(([event]) => event === 'keydown')[1](escape);
  expect(escape.stopPropagation).toHaveBeenCalled();
  expect(panel.hidden).toBe(true);
  expect(toggle.setAttribute).toHaveBeenLastCalledWith('aria-expanded', 'false');
  expect(h.run('journal.session.edit.comment')).toBe('Черновик');
});
test('extended fields and history switch in place while a history read is pending', async () => {
  const h = cardHarness();
  const extra = h.get('jrExtraPanel'), history = h.get('jrHistoryPanel');
  extra.hidden = true;
  h.context.jrRenderRecord(CARD);
  let resolve;
  h.context.jrApi = jest.fn(() => new Promise(r => { resolve = r; }));
  h.get('jrExtraOpen').onclick();
  expect(extra.hidden).toBe(false);

  const pending = h.get('jrHistoryOpen').onclick();
  expect(extra.hidden).toBe(true);
  expect(history.hidden).toBe(false);
  h.get('jrExtraOpen').onclick();
  resolve({ events: [] });
  await pending;
  expect(extra.hidden).toBe(false);
  expect(history.hidden).toBe(true);
  expect(h.get('jrExtraMain').hidden).toBe(true);
  h.get('jrExtraClose').onclick();
  expect(h.get('jrExtraMain').hidden).toBe(false);
});
test('history response from a previous card is ignored after opening another card', async () => {
  const h = cardHarness(); let resolve;
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn()
    .mockImplementationOnce(() => new Promise(r => { resolve = r; }))
    .mockResolvedValue(SUMMARY);
  const pending = h.get('jrHistoryOpen').onclick();
  h.context.jrClose(true);
  h.context.jrRenderRecord({ ...CARD, id: 9, clientName: 'Другая запись' });
  resolve({ events: [{ at: '2026-11-12T07:10:00Z', author: 'Мария', title: 'Старая запись', changes: [] }] });
  await pending;
  expect(h.get('jrHistory').innerHTML).not.toContain('Старая запись');
  expect(h.run('jrHistoryState(9)')).toBeNull();
});
test('history re-render preserves an intentionally closed panel', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn().mockResolvedValue({ events: [{ at: '2026-11-12T07:10:00Z', author: 'Мария', title: 'Изменено', changes: [] }] });
  await h.get('jrHistoryOpen').onclick();
  h.get('jrHistoryOpen').onclick();
  expect(h.get('jrHistoryPanel').hidden).toBe(true);
  h.context.jrRenderRecord(CARD);
  expect(h.get('jrHistoryPanel').hidden).toBe(true);
});
test('open history refreshes when a queued local package becomes done', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord({ ...CARD, sync: { status: 'queued' } });
  let historyCalls = 0;
  h.context.jrApi = jest.fn(path => {
    if (!String(path).endsWith('/history')) return Promise.resolve(SUMMARY);
    const sent = historyCalls++ > 0;
    return Promise.resolve({ events: [{ at: '2026-11-12T07:10:37Z', author: 'LoyalPro: Мария', title: sent ? 'Изменение — отправлено' : 'Изменение — ждёт отправки', status: sent ? 'done' : 'queued', changes: [] }] });
  });
  const button = h.get('jrHistoryOpen');
  await button.onclick();
  expect(h.get('jrHistory').innerHTML).toContain('10:10:37');
  h.context.jrRenderRecord({ ...CARD, sync: { status: 'done' } });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.context.jrApi.mock.calls.filter(([path]) => String(path).endsWith('/history'))).toHaveLength(2);
  expect(h.get('jrHistory').innerHTML).toContain('Изменение — отправлено');
});
test('reopening history refreshes local events after a save or payment', async () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrApi = jest.fn()
    .mockResolvedValueOnce({ events: [{ at: '2026-11-12T07:10:00Z', author: 'Мария', title: 'Запись изменена', changes: [] }] })
    .mockResolvedValueOnce({ events: [{ at: '2026-11-12T07:11:00Z', author: 'Мария', title: 'Оплата проведена', changes: [{ label: 'Сумма', from: '0 ₽', to: '3000 ₽' }] }] });
  const button = h.get('jrHistoryOpen');
  await button.onclick();
  button.onclick();
  await button.onclick();
  expect(h.context.jrApi).toHaveBeenCalledTimes(2);
  expect(h.get('jrHistory').innerHTML).toContain('Оплата проведена');
  expect(h.get('jrHistory').innerHTML).toContain('0 ₽ → 3000 ₽');
});
test('change client: 8XXXXXXXXXX is normalized to 7XXXXXXXXXX in the session', () => {
  const h = cardHarness();
  h.context.jrRenderRecord(CARD);
  h.context.jrLoadClients = jest.fn();
  h.get('jrChangeClient').onclick();
  h.context.jrLoadClients.mock.calls[0][1]({ name: 'Борис', phone: '89000000001' });
  expect(h.run('journal.session.edit.client')).toEqual({ name: 'Борис', phone: '79000000001' });
});

describe('unsent payment and unsent new record can be deleted locally (13.11.2026)',()=>{
 const OP='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
 test('saved, not sent payment has a delete button; dropping it reopens the due and goes into the session body',async()=>{
  const h=harness();
  const base=createOptions({due:0,payments:[
   {method:'account',methodId:5,title:'Наличные · Касса',amount:100,status:'queued',kind:'payment',outboxId:6,opId:OP,cancellable:true},
   {method:'account',methodId:5,title:'Наличные · Касса',amount:20,status:'sending',kind:'payment',outboxId:7,opId:'x',cancellable:false}]});
  h.context.jrApi=paymentApi(base,null);
  await h.context.jrOpenPayment(42);
  let html=h.get('jrModalBody').innerHTML;
  expect(html).toContain('data-unqueue-payment="0"');expect(html).not.toContain('data-unqueue-payment="1"');expect(html).not.toContain('YClients');
  h.context.jrUnqueuePayment(0,true);
  html=h.get('jrModalBody').innerHTML;
  expect(html).toContain('будет удалено');expect(html).toContain('data-undrop-payment="0"');
  expect(h.run('jrPaymentView(journal.payment.base, journal.session).due')).toBe(100);
  expect(h.run('jrSessionPending()')).toBe(true);
  expect(h.run('JSON.stringify(jrSessionBody().dropPayments)')).toBe(JSON.stringify([{outboxId:6,opId:OP}]));
  h.context.jrUnqueuePayment(0,false);
  expect(h.run('journal.session.dropPayments.length')).toBe(0);
 });
 test('new record saved only in the journal: «Удалить запись» even when paid and arrived; a sent paid record has none',()=>{
  const h=harness();
  const r={id:-3,staffName:'Test',date:'2030-04-01',time:'09:15',duration:60,clientName:'Test',attendance:1,paid:true,services:[],sync:{outboxId:4,status:'queued',released:false}};
  expect(h.context.jrAppointmentCard(r)).toContain('id="jrDelete"');
  expect(h.context.jrAppointmentCard({...r,id:42,sync:null})).not.toContain('id="jrDelete"');
  expect(h.context.jrAppointmentCard({...r,sync:{outboxId:4,status:'queued',released:true}})).not.toContain('id="jrDelete"');
 });
});

describe('«История посещений» (13.11.2026)', () => {
 const DATA = { salonName: 'PERI CLINIC', entries: [
  { kind: 'visit', recordId: 2, date: '2026-11-20', time: '14:45', staffId: 5, staffName: 'Гаджиева Пери', attendance: 0, total: 21370, paid: 0,
    services: [{ id: 21, title: 'Биоревитализация', quantity: 1, cost: 21000, paid: 0, consumables: [] }, { id: 22, title: '<b>Миотокс</b>', quantity: 2, cost: 370, paid: 0, consumables: [] }], purchases: [] },
  { kind: 'visit', recordId: 1, date: '2026-11-13', time: '14:30', staffId: 6, staffName: null, attendance: 1, total: 6500, paid: 6500,
    services: [{ id: 11, title: 'Чистка', quantity: 1, cost: 6500, paid: 6500, consumables: [{ title: 'Салфетки', quantity: '2 шт.', cost: 7.5 }, { title: 'Ватные диски', quantity: '20 шт.', cost: 10.6 }, { title: 'Перчатки', quantity: '1 пар.', cost: 3 }] }],
    purchases: [{ type: 'goods', title: 'Сыворотка', quantity: '1 шт.', amount: 7490, status: 'confirmed' }] },
  { kind: 'purchase', recordId: null, date: '2026-11-11', time: '14:51', staffId: null, staffName: null, purchases: [{ type: 'certificate', title: 'Сертификат 20000', quantity: '1 шт.', amount: 20000 }] },
 ] };
 test('card: «История посещений» is a live button, not a stub', () => {
  const h = harness();
  const html = h.context.jrAppointmentCard({ id: 42, staffName: 'T', date: '2030-04-01', time: '09:15', duration: 60, clientName: 'Анна', clientPhone: '79200255591', attendance: 0, paid: false, services: [] });
  expect(html).toContain('id="jrVisitsOpen"');
  expect(html).not.toContain('title="История посещений — скоро');
 });
 test('table: days with salon, staff, status, lines with cost/paid, consumables folded, purchases, escaped, no YClients', () => {
  const h = harness();
  h.run('journal.data = { staff: [{ id: 6, name: "Богатырева Татьяна" }] }; journal.visits = { fromId: 42, expanded: new Set() }');
  const html = h.context.jrVhHtml(DATA, 'all').replace(/[\u00a0\u202f]/g, ' ');
  for (const t of ['20 Ноября 2026', '13 Ноября 2026', 'PERI CLINIC', 'Гаджиева Пери', 'Богатырева Татьяна', 'Подробнее ›', 'Биоревитализация', '21 000 ₽',
   'Салфетки, 2 шт., 7,5 ₽', 'Показать полностью', 'Сыворотка', 'Косметика', 'Сертификат 20000', 'Продажа вне визита', 'id="jrVhBack"', 'Повторить услуги'])
   expect(html).toContain(t);
  expect(html).not.toContain('Перчатки'); // third consumable folded
  expect(html).toContain('&lt;b&gt;Миотокс&lt;/b&gt;'); expect(html).not.toContain('<b>Миотокс');
  expect(html).toContain('data-vh-open="2"'); expect(html).toContain('data-vh-pay="1"');
  expect(html).not.toContain('data-vh-pay="null"');
  expect(html).not.toContain('YClients');
 });
 test('filter: visits only / purchases only', () => {
  const h = harness();
  h.run('journal.visits = { expanded: new Set() }');
  const visits = h.context.jrVhHtml(DATA, 'visits');
  expect(visits).toContain('Биоревитализация'); expect(visits).not.toContain('Сыворотка'); expect(visits).not.toContain('Сертификат 20000');
  const buys = h.context.jrVhHtml(DATA, 'purchases');
  expect(buys).toContain('Сыворотка'); expect(buys).toContain('Сертификат 20000'); expect(buys).not.toContain('Биоревитализация');
  expect(h.context.jrVhHtml({ entries: [] }, 'purchases')).toContain('Покупок нет.');
 });
 test('loads by phone; clicks open the visit, the payment, repeat and back', async () => {
  const h = harness();
  h.context.jrApi = jest.fn().mockResolvedValue(DATA);
  h.context.jrOpen = jest.fn(); h.context.jrOpenPayment = jest.fn(); h.context.jrRebook = jest.fn();
  const buttons = {};
  h.get('jrModalBody').querySelectorAll = sel => {
   const attr = { '[data-vh-open]': ['vhOpen', ['2']], '[data-vh-pay]': ['vhPay', ['1']], '[data-vh-repeat]': ['vhRepeat', ['0']], '[data-vh-more]': ['vhMore', ['1']] }[sel];
   if (!attr) return [];
   return (buttons[sel] = attr[1].map(v => ({ dataset: { [attr[0]]: v } })));
  };
  expect(await h.context.jrOpenVisits({ id: 42, clientName: 'Анна', clientPhone: '+7 920 025-55-91' })).toBe(true);
  expect(h.context.jrApi).toHaveBeenCalledWith('clients/visits?phone=79200255591');
  expect(h.get('jrModalTitle').textContent).toBe('История посещений');
  buttons['[data-vh-open]'][0].onclick(); expect(h.context.jrOpen).toHaveBeenCalledWith(2);
  buttons['[data-vh-pay]'][0].onclick(); expect(h.context.jrOpenPayment).toHaveBeenCalledWith(1);
  buttons['[data-vh-repeat]'][0].onclick();
  expect(h.context.jrRebook).toHaveBeenCalledWith(expect.objectContaining({ staffId: 5, clientName: 'Анна', clientPhone: '79200255591' }));
  buttons['[data-vh-more]'][0].onclick(); expect(h.get('jrModalBody').innerHTML).toContain('Перчатки');
  h.get('jrVhBack').onclick(); expect(h.context.jrOpen).toHaveBeenLastCalledWith(42);
 });
 test('unsaved card edits ask before leaving; unknown phone and load error are shown', async () => {
  const h = harness();
  h.context.jrApi = jest.fn().mockRejectedValue(new Error('Нет связи'));
  h.context.jrAskClose = jest.fn(); h.context.jrUnsavedKind = () => 'record';
  h.run('journal.session = { edit: { comment: "x" } }');
  await h.context.jrOpenVisits({ id: 42, clientPhone: '79200255591' });
  expect(h.context.jrAskClose).toHaveBeenCalledWith('record'); expect(h.context.jrApi).not.toHaveBeenCalled();
  h.run('journal.session = null');
  expect(await h.context.jrOpenVisits({ id: 42, clientPhone: '' })).toBe(false);
  expect(h.get('jrModalBody').innerHTML).toContain('Телефон клиента неизвестен');
  expect(await h.context.jrOpenVisits({ id: 42, clientPhone: '79200255591' })).toBe(false);
  expect(h.get('jrModalError').textContent).toBe('Нет связи'); expect(h.get('jrModalBody').innerHTML).toContain('jrVhReload');
 });
});

describe('client link and «Лояльность» (13.11.2026)', () => {
 const LOY = {
  clientId: 50, name: 'Анна', phone: '79200255591', errors: {},
  cards: [{ kind: 'card', id: 1, number: '0065', title: 'samosale', network: 'Сеть <b>Peri</b>', balance: 8592, points: 0, maxDiscountPercent: 0, maxDiscountAmount: 0,
   soldAmount: 737946, paidAmount: 737946, visits: 27, programs: [], linked: true, active: true,
   history: [{ date: '2026-11-13', title: 'Списание с карты лояльности', amount: -650 }, { date: '2026-09-03', title: 'Ручное пополнение', amount: 1500 }] }],
  abonements: [
   { kind: 'abonement', id: 2, number: '804644', title: 'RSL 6', status: 'Активирован', created: '2026-09-26', activated: '2026-09-26', expires: '2027-09-25', balance: 2, united: true, frozen: false,
    services: [{ category: '', service: 'BEAUTYLISER RSL', count: 0 }, { category: 'RSL-скульптурирование', service: 'Все услуги', count: 0 }], active: true },
   { kind: 'abonement', id: 3, number: '1', title: 'Старый абонемент', status: 'Истёк', balance: 0, united: true, services: [], active: false }],
  certificates: [{ kind: 'certificate', id: 4, number: '508763', title: 'Сертификат 20000', status: 'Активирован', created: '2026-11-11', expires: null, balance: 20000, nominal: 20000, appliesTo: 'Любые товары и услуги', active: true }],
 };
 test('card: client name is a link, «Лояльность» is a live button', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard(CARD);
  expect(html).toContain('id="jrClientLink"'); expect(html).toContain('<span id="jrClientName">Анна</span>');
  expect(html).toContain('id="jrLoyaltyOpen"'); expect(html).toContain('id="jrVisitsOpen"');
  expect(h.context.jrClientPanel(CARD)).not.toContain('jrClientLink');
 });
 test('client link opens the LoyalPro client card by id from the summary', async () => {
  const h = cardHarness();
  h.context.openCD = jest.fn(); h.get('jrModal').open = true;
  h.context.jrApi = jest.fn().mockResolvedValue({ ...SUMMARY, clientId: 50 });
  await h.context.jrOpenClientCard(CARD);
  expect(h.context.jrApi).toHaveBeenCalledWith('clients/summary?phone=79200255591');
  expect(h.context.openCD).toHaveBeenCalledWith(50); expect(h.get('jrModal').open).toBe(false);
  // already loaded summary: no second request
  h.context.jrApi = jest.fn(); h.get('jrModal').open = true; h.context.openCD = jest.fn();
  h.run('journal.clientSummary = { phone: "79200255591", request: journal.modalRequest, html: "x", clientId: 51 }');
  await h.context.jrOpenClientCard(CARD);
  expect(h.context.jrApi).not.toHaveBeenCalled(); expect(h.context.openCD).toHaveBeenCalledWith(51);
 });
 test('client link: unknown client and unsaved edits keep the card open', async () => {
  const h = cardHarness();
  h.context.openCD = jest.fn(); h.get('jrModal').open = true;
  h.context.jrApi = jest.fn().mockResolvedValue({ ...SUMMARY, clientId: null });
  await h.context.jrOpenClientCard(CARD);
  expect(h.context.openCD).not.toHaveBeenCalled(); expect(h.get('jrModal').open).toBe(true);
  expect(h.get('jrModalError').textContent).toBe('Клиента нет в базе LoyalPro.');
  h.context.jrAskClose = jest.fn(); h.context.jrUnsavedKind = () => 'edit';
  await h.context.jrOpenClientCard(CARD);
  expect(h.context.jrAskClose).toHaveBeenCalledWith('edit');
 });
 test('loyalty: active by default, all on demand, escaped, sections and tiles', async () => {
  const h = harness();
  h.context.jrApi = jest.fn().mockResolvedValue(LOY);
  expect(await h.context.jrOpenLoyalty({ id: 42, clientPhone: '+7 920 025-55-91' })).toBe(true);
  expect(h.context.jrApi).toHaveBeenCalledWith('clients/loyalty?phone=79200255591');
  expect(h.get('jrModalTitle').textContent).toBe('Лояльность');
  let html = h.get('jrModalBody').innerHTML;
  for (const s of ['Карты лояльности', 'Абонементы', 'Сертификаты', 'samosale', '№ 0065', 'Сеть &lt;b&gt;Peri&lt;/b&gt;', 'RSL 6', 'Сертификат 20000', 'Скрыто неактивных: 1', '<option value="active" selected>Активные</option>', '25.09.2027'])
   expect(html).toContain(s);
  expect(html).not.toContain('Старый абонемент'); expect(html).not.toContain('Списание с карты лояльности');
  h.run('journal.loyalty.filter = "all"; journal.loyalty.open.add("card:1"); journal.loyalty.open.add("abonement:2")'); h.context.jrLyRender();
  html = h.get('jrModalBody').innerHTML;
  expect(html).toContain('Старый абонемент'); expect(html).toContain('Списание с карты лояльности');
  expect(html).toContain('jr-ly-minus">− 650'); expect(html).toContain('jr-ly-plus">+ 1');
  expect(html).toContain('RSL-скульптурирование'); expect(html).toContain('Все услуги');
  h.run('journal.loyalty.tabs["abonement:2"] = "term"'); h.context.jrLyRender();
  expect(h.get('jrModalBody').innerHTML).toContain('Действует до');
 });
 test('loyalty: section errors, empty lists, unknown phone, load error', async () => {
  const h = harness();
  h.run('journal.loyalty = { filter: "active", open: new Set(), tabs: {} }');
  const html = h.context.jrLyHtml({ cards: null, abonements: [], certificates: [], errors: { cards: 'Не удалось получить карты лояльности.' } }, h.run('journal.loyalty'));
  expect(html).toContain('Не удалось получить карты лояльности.'); expect(html).toContain('Активных абонементов нет.'); expect(html).toContain('Активных сертификатов нет.');
  expect(await h.context.jrOpenLoyalty({ id: 42, clientPhone: '' })).toBe(false);
  expect(h.get('jrModalBody').innerHTML).toContain('Телефон клиента неизвестен');
  h.context.jrApi = jest.fn().mockRejectedValue(new Error('Нет связи'));
  expect(await h.context.jrOpenLoyalty({ id: 42, clientPhone: '79200255591' })).toBe(false);
  expect(h.get('jrModalError').textContent).toBe('Нет связи'); expect(h.get('jrModalBody').innerHTML).toContain('jrLyReload');
 });
});

describe('record card: «Чат» tab (13.11.2026)', () => {
 test('card has live «Клиент / Чат» tabs and a hidden chat pane; the move form keeps the stub', () => {
  const h = cardHarness();
  const html = h.context.jrAppointmentCard(CARD);
  expect(html).toContain('id="jrTabChat"'); expect(html).toContain('<div id="jrChatPane" class="jr-chat-pane" hidden></div>');
  expect(html).toContain('<div id="jrClientPane">');
  expect(h.context.jrClientPanel(CARD)).not.toContain('jrTabChat');
 });
 test('dialog key and channels: phone canon, Telegram only after an incoming, reply where the client wrote', () => {
  const h = harness();
  expect(h.context.jrChatKey({ clientPhone: '8 (920) 025-55-91' })).toBe('79200255591');
  expect(h.context.jrChatKey({ clientPhone: '' })).toBe(null);
  const msgs = [{ direction: 'incoming', channel: 'tdlib', msg_ts: 1 }, { direction: 'outgoing', channel: 'whatsapp', msg_ts: 2 }];
  const ch = h.context.jrChatChannels(msgs);
  expect([...ch]).toEqual(['whatsapp', 'max', 'tdlib']);
  expect([...h.context.jrChatChannels([])]).toEqual(['whatsapp', 'max']);
  expect(h.context.jrChatDefaultChannel(msgs, ch)).toBe('tdlib');
 });
 test('messages are escaped, attachment urls filtered', () => {
  const h = harness();
  const html = h.context.jrChatMsgHtml({ direction: 'incoming', channel: 'max', text: '<script>x</script>', msg_ts: 1763020800 });
  expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('<script>');
  expect(h.context.jrChatMsgHtml({ direction: 'incoming', msg_type: 'image', file_url: 'javascript:alert(1)' })).not.toContain('javascript:');
  const attachment = h.context.jrChatMsgHtml({ direction: 'incoming', msg_type: 'image', file_url: '/api/chat/attachments/91' });
  expect(attachment).toContain('href="/api/chat/attachments/91"');
  expect(attachment).toContain('data-private-attachment');
 });
 test('opening loads the dialog by phone; send posts text+channel, optimistic bubble is replaced by the echo', async () => {
  const h = cardHarness();
  h.get('jrModal').open = true;
  const calls = [];
  h.context.fetch = jest.fn(async (url, opts) => {
   calls.push([url, opts?.method, opts?.body]);
   const body = /\/messages/.test(url) ? { messages: [{ id: 1, direction: 'incoming', channel: 'tdlib', text: 'Здравствуйте', msg_ts: 100 }] }
    : /\/agent$/.test(url) ? { status: 'bot' } : { ok: true };
   return { ok: true, json: async () => body };
  });
  expect(await h.context.jrChatOpen(CARD)).toBe(true);
  expect(calls[0][0]).toBe('/api/chat/dialogs/79200255591/messages');
  expect(h.get('jrChatMessages').innerHTML).toContain('Здравствуйте');
  h.get('jrChatChannel').value = 'tdlib'; h.get('jrChatInput').value = '  Ждём Вас  ';
  expect(await h.context.jrChatSend()).toBe(true);
  const sent = calls.find(c => /\/send$/.test(c[0]));
  expect(JSON.parse(sent[2])).toEqual({ text: 'Ждём Вас', channel: 'tdlib' });
  expect(h.get('jrChatInput').value).toBe('');
  expect(h.run('journal.chat.agent')).toBe('escalated');
  h.context.jrChatMerge({ id: 2, direction: 'outgoing', channel: 'tdlib', text: 'Ждём Вас', msg_ts: 101 });
  expect(h.run('journal.chat.messages.length')).toBe(2);
  expect(h.run('journal.chat.messages.some(m => m._local)')).toBe(false);
  h.run('journal.modalRequest++'); // closing the card stops polling by itself
  h.context.jrChatStop();
 });
 test('failed send keeps the text visible with the error; unknown phone says so', async () => {
  const h = cardHarness();
  h.context.fetch = jest.fn(async (url) => /\/send$/.test(url)
   ? { ok: false, json: async () => ({ error: 'Не найден получатель' }) }
   : { ok: true, json: async () => (/\/messages/.test(url) ? { messages: [] } : { status: 'bot' }) });
  await h.context.jrChatOpen(CARD);
  h.get('jrChatChannel').value = 'whatsapp'; h.get('jrChatInput').value = 'Привет';
  expect(await h.context.jrChatSend()).toBe(false);
  expect(h.get('jrChatMessages').innerHTML).toContain('Не найден получатель');
  h.run('journal.modalRequest++'); h.context.jrChatStop();
  expect(await h.context.jrChatOpen({ ...CARD, clientPhone: '' })).toBe(false);
  expect(h.get('jrChatPane').innerHTML).toContain('Телефон клиента неизвестен');
 });
});
test('stock tabs preserve unsaved appointment DOM',async()=>{const h=harness();h.context.stockApi=jest.fn().mockResolvedValue({documents:[]});h.context.stockDocsTable=()=>'';h.run("journal.modalRequest=1; jrStockBind({id:10});");h.get('jrServicesPane').innerHTML='unsaved';await h.context.jrStockTab('goods');expect(h.get('jrServicesPane').innerHTML).toBe('unsaved');expect(h.get('jrServicesPane').hidden).toBe(true);await h.context.jrStockTab('services');expect(h.get('jrServicesPane').hidden).toBe(false);});

describe('employee schedule menu', () => {
  test('working day offers break/removal, off day offers add; labels are escaped', () => {
    const h = harness();
    const on = h.context.jrStaffMenuButton({ id: 5, name: '<img>', working: true }, '2030-04-01', '<img>');
    expect(on).toContain('Добавить перерыв'); expect(on).toContain('Убрать рабочий день');
    expect(on).not.toContain('data-staff-action="add"'); expect(on).not.toContain('<img>');
    expect(h.context.jrStaffMenuButton({ id: 5, working: false }, '2030-04-01', 'A')).toContain('Добавить рабочий день');
  });
  test('failed off-day stays accessible with working-only filter and error badge', () => {
    const h = harness(); h.get('jrWorkingOnly').checked = true;
    h.run(`journal.data = {date:'2030-04-01',staff:[{id:5,name:'A',working:false,scheduleSync:{status:'failed',outboxId:21}}],records:[]}; jrRender()`);
    expect(h.context.jrStaffList().map(s => s.id)).toEqual([5]);
    expect(h.get('jrGrid').innerHTML).toContain('График не отправлен: ошибка');
    const html = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    expect(html).toContain('id="jrScheduleChanges"');
  });
  test('form submits captured employee/date even after journal navigation', async () => {
    const h = harness();
    h.context.jrApi = jest.fn().mockResolvedValue({}); h.context.loadJournal = jest.fn();
    h.context.jrStaffMenuForm({ staffId: 5, date: '2030-04-01', name: 'A' }, 'break');
    h.get('jrScheduleStart').value = '12:00'; h.get('jrScheduleEnd').value = '13:00';
    h.get('jrDate').value = '2030-04-02';
    await h.context.jrStaffScheduleSave();
    expect(h.context.jrApi).toHaveBeenCalledWith('staff-schedule', expect.objectContaining({ staffId: 5, date: '2030-04-01', start: '12:00', end: '13:00' }));
    expect(h.get('jrModal').open).toBe(false);
  });
  test('double submit only writes once; timeout preserves key; key conflict keeps form open', async () => {
    const h = harness(); let reject;
    h.context.jrStaffMenuForm({ staffId: 5, date: '2030-04-01', name: 'A' }, 'break');
    h.get('jrScheduleStart').value = '12:00'; h.get('jrScheduleEnd').value = '13:00';
    const key = h.run('journal.scheduleForm.sessionId');
    h.context.jrApi = jest.fn(() => new Promise((_, r) => { reject = r; }));
    const pending = h.context.jrStaffScheduleSave(); await h.context.jrStaffScheduleSave();
    expect(h.context.jrApi).toHaveBeenCalledTimes(1);
    reject(new Error('synthetic timeout')); await pending;
    expect(h.run('journal.scheduleForm.sessionId')).toBe(key);
    h.context.jrApi.mockRejectedValueOnce(Object.assign(new Error('used'), { code: 'session_used', status: 409 }));
    await h.context.jrStaffScheduleSave();
    expect(h.get('jrModal').open).toBe(true);
    expect(h.context.notify).not.toHaveBeenCalled();
    expect(h.get('jrModalError').textContent).toContain('Новое время не сохранено');
  });
  test('removing a day requires confirmation; closing clears schedule state', async () => {
    const h = harness(); h.context.jrApi = jest.fn();
    h.context.jrStaffMenuForm({ staffId: 5, date: '2030-04-01', name: 'A' }, 'remove');
    await h.context.jrStaffScheduleSave();
    expect(h.context.confirm).toHaveBeenCalled(); expect(h.context.jrApi).not.toHaveBeenCalled();
    h.context.jrClose(); expect(h.run('journal.closeAsk')).toBe(true);
    h.context.jrClose(true); expect(h.run('journal.scheduleForm')).toBeNull();
  });
  test('failed changes remain reachable after reopening; stale list response is ignored', async () => {
    const h = harness(); let resolve;
    h.context.jrApi = jest.fn().mockResolvedValue([{ outboxId:21, staffId:5, date:'2030-04-01', status:'failed', errorText:'Conflict' }]);
    await h.context.jrScheduleChangesOpen();
    expect(h.get('jrModalBody').innerHTML).toContain('data-schedule-dismiss="21"');
    expect(h.get('jrModalBody').innerHTML).toContain('Conflict');
    h.context.jrApi.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const pending = h.context.jrScheduleChangesOpen(); h.context.jrClose(true);
    h.get('jrModalBody').innerHTML = 'another screen'; resolve([]); await pending;
    expect(h.get('jrModalBody').innerHTML).toBe('another screen');
  });
  test('menu opens, focuses its first item and closes with focus restored', () => {
    const h = harness(), toggle = { setAttribute: jest.fn(), focus: jest.fn() }, menu = { hidden: true }, item = { focus: jest.fn() };
    const root = { querySelector: q => q === '[role="menu"]' ? menu : q === '[data-staff-action]' ? item : toggle };
    h.context.jrStaffMenuToggle(root); expect(menu.hidden).toBe(false); expect(item.focus).toHaveBeenCalled();
    h.context.jrStaffMenuClose(true); expect(menu.hidden).toBe(true); expect(toggle.focus).toHaveBeenCalled();
  });
});

test('schedule menu keyboard navigation, Escape and outside click', () => {
  const handlers = {}, toggle = { setAttribute: jest.fn(), focus: jest.fn() }, menu = { hidden: false };
  const items = [{focus:jest.fn()},{focus:jest.fn()}];
  const root = { querySelector:q => q === '[role="menu"]' ? menu : toggle, querySelectorAll:()=>items, contains:target=>target===items[0] };
  const doc = { addEventListener:(name, fn)=>{handlers[name]=fn;}, activeElement:items[0] };
  const state = {staffMenu:root};
  const ctx = vm.createContext({ UIEvents: require('../frontend/js/core/ui-events.js'),document:doc,journal:state});
  vm.runInContext(readJr('journal-staff-menu.js'),ctx);
  handlers.keydown({key:'ArrowDown',preventDefault:jest.fn()}); expect(items[1].focus).toHaveBeenCalled();
  handlers.click({target:items[0]}); expect(menu.hidden).toBe(false);
  handlers.keydown({key:'Escape',preventDefault:jest.fn(),stopPropagation:jest.fn()});
  expect(menu.hidden).toBe(true); expect(toggle.focus).toHaveBeenCalled();
  state.staffMenu=root; menu.hidden=false; handlers.click({target:{}}); expect(menu.hidden).toBe(true);
});

test('paid record card shows a receipt entry, partial card shows remaining amount', () => {
  const h = harness();
  const html = h.context.jrPaymentPanel({ id: 8, attendance: 1, paid: true, paidFull: true,
    services: [{ cost: 30000 }], paymentSummary: { due: 0 }, paymentDetails: [
      { title: 'Банковская карта · <Терминал>', amount: 27000 }, { title: 'Бонусы', amount: 3000 },
    ] }, true);
  expect(html).toContain('Оплачено');
  expect(html).toContain('Детали оплаты');
  expect(html).not.toContain('Быстрая оплата');
  expect(html).not.toContain('is-quick');
  const partial = h.context.jrPaymentPanel({ services: [{ cost: 30000 }], paymentSummary: { due: 2000 } });
  expect(partial).toContain('2');
  expect(partial).not.toContain('30');
});
test('external finance entries are display-only without a verified sale transaction id', () => {
  const h = harness();
  const html = h.context.jrPaymentBreakdown({ paid: [{ id: null, method: 'account', title: 'Карта', amount: 100, removable: false }], payments: [] }, {});
  expect(html).toContain('100');
  expect(html).not.toContain('data-remove-payment');
});

test('confirmed full payment renders a receipt and centered success instead of payment controls', () => {
 const h = harness();
 h.run(`journal.session = jrNewSession({recordId:8}); journal.payment = {recordId:8,base:{due:0,items:[{title:'<Service>',quantity:1,total:36000}],summary:{gross:36000,total:36000,paidConfirmed:36000,paidQueued:0,bonusSpent:3600},paid:[{title:'<Card>',amount:32400,removable:false},{title:'Бонусы',amount:3600,removable:false}],payments:[{status:'confirmed'}],methods:[]}}; jrRenderPayment();`);
 const html = h.get('jrModalBody').innerHTML;
 expect(html).toContain('jr-payment-complete-layout');
 expect(html).toContain('Оплачено полностью');
 expect(html).toContain('&lt;Card&gt;');
 expect(html).toContain('&lt;Service&gt;');
 expect(html).toContain('Бонусы');
 expect(html).not.toContain('jr-pay-tabs');
 expect(html).not.toContain('data-method-index');
 expect(html).not.toContain('data-remove-payment');
 expect(typeof h.get('jrPayClose').onclick).toBe('function');
 expect(typeof h.get('jrPayBack').onclick).toBe('function');
});
test.each(['queued','sending','failed'])('zero due with %s payment keeps the payment workflow', status => {
 const h = harness();
 h.run(`journal.session = jrNewSession({recordId:8}); journal.payment = {recordId:8,base:{due:0,summary:{paidConfirmed:100,paidQueued:100},paid:[{title:'Карта',amount:100}],payments:[{status:'${status}',amount:100,title:'Карта'}],methods:[]}}; jrRenderPayment();`);
 expect(h.get('jrModalBody').innerHTML).not.toContain('jr-payment-complete-layout');
 expect(h.get('jrModalBody').innerHTML).toContain('jr-pay-tabs');
});
test('removing a confirmed payment reopens payment controls without making a request', () => {
 const h = harness();
 h.context.jrApi = jest.fn();
 h.run(`journal.session = jrNewSession({recordId:8}); journal.payment = {recordId:8,base:{due:0,summary:{paidConfirmed:100},paid:[{id:1,method:'account',methodId:2,title:'Карта',amount:100}],payments:[{status:'confirmed'}],methods:[{method:'account',id:2,limit:0}]}}; jrRenderPayment(); jrRemovePayment(0);`);
 expect(h.get('jrModalBody').innerHTML).not.toContain('jr-payment-complete-layout');
 expect(h.get('jrModalBody').innerHTML).toContain('jr-pay-tabs');
 expect(h.run('journal.payment.data.due')).toBe(100);
 expect(h.context.jrApi).not.toHaveBeenCalled();
});

test('editing services updates both time ranges and saves staff duration with quantities', () => {
  const h = cardHarness();
  h.run(`journal.data.services[0].duration = 60;
    journal.data.services.push({recordServiceId:-7, title:'Дополнение', staffIds:[1], duration:30, staffDetails:[{id:1,duration:15}]})`);
  const add = { dataset: { addService: '-7' } }, remove = { dataset: { remove: '0' } };
  const ranges = [{}, {}];
  h.get('jrModalBody').querySelectorAll = q => q === '[data-add-service]' ? [add] : q === '[data-visit-time]' ? ranges : [];
  h.get('jrLinesBox').querySelectorAll = q => q === '[data-remove]' ? [remove] : [];
  h.context.jrBindRecordEdit(CARD);
  add.onclick();
  expect(h.get('jrDurationEdit').value).toBe('75');
  expect(ranges.map(el => el.textContent)).toEqual(Array(2).fill('09:15 — 10:30 · 1 ч 15 мин'));
  add.onclick();
  expect(h.context.jrSessionBody().edit.seanceLength).toBe(90);
  remove.onclick();
  expect(h.context.jrSessionBody().edit.seanceLength).toBe(30);
  expect(ranges[0].textContent).toBe('09:15 — 09:45 · 30 мин');
});

test('card add-service picker excludes unassigned and other-specialist services', () => {
 const h = cardHarness();
 h.run(`journal.data.services.push({id:71,yclientsId:901,title:'Other specialist',staffIds:[2]}, {id:72,yclientsId:902,title:'No assignment',staffIds:[]}); journal.session={recordId:8};`);
 h.context.jrBindRecordEdit(CARD);
 expect(h.get('jrCardQuick').innerHTML).toContain('Чистка');
 expect(h.get('jrCardQuick').innerHTML).not.toContain('Other specialist');
 expect(h.get('jrCardAll').innerHTML).not.toContain('No assignment');
});

test('card picker preserves separate local and external record-service IDs', () => {
  const h = cardHarness();
  h.run(`journal.data.services.push({id:900,recordServiceId:-900,yclientsId:0,title:'Local service',staffIds:[1]});
    journal.session={recordId:8};`);
  h.context.jrBindRecordEdit(CARD);
  const html = h.get('jrCardQuick').innerHTML;
  expect(html).toContain('data-add-service="-900"');
  expect(html).toContain('data-add-service="900"');
});

function prescriptionsHarness() {
  const h = harness();
  const node = key => {
    const el = h.get(key), classes = new Set();
    return Object.assign(el, {
      style: { setProperty: jest.fn() }, dataset: {}, focus: jest.fn(),
      classList: {
        add: value => classes.add(value), remove: value => classes.delete(value),
        contains: value => classes.has(value), toggle: jest.fn(),
      },
      setAttribute: jest.fn(), querySelector: () => null,
      appendChild(child) { child.parentNode = this; return child; },
      remove() { this.parentNode = null; },
    });
  };
  const nodes = new Map();
  const getNode = key => {
    if (!nodes.has(key)) nodes.set(key, node(key));
    return nodes.get(key);
  };
  const host = getNode('jrModal'), body = getNode('jrModalBody'), standalone = getNode('standalone');
  const page = getNode('test-page');
  const rows = getNode('tbody'), pager = getNode('.jr-prescription-pager');
  page.querySelector = selector => getNode(selector);
  const form = getNode('hcFormOv');
  standalone.appendChild(form);
  form.replaceWith = placeholder => {
    placeholder.parentNode = form.parentNode;
    form.parentNode = null;
  };
  const document = h.context.document;
  document.getElementById = getNode;
  document.addEventListener = jest.fn();
  document.createElement = tag => node('new:' + tag);
  document.createComment = () => ({ replaceWith(child) { child.parentNode = this.parentNode; } });
  document.activeElement = Object.assign(getNode('origin'), { isConnected: true });
  document.querySelectorAll = selector => selector.endsWith('.hc-day.active') ? [getNode('hcNotes')] : [];
  h.context.esc = h.run('jrEscape');
  vm.runInContext(readJr('home-care.js'), h.context, { filename: 'home-care.js' });
  h.context.testSection = { request: 1, page, body };
  h.context.jrSectionOpen = jest.fn(() => h.run('journal.sectionRequest=1; journal.section=testSection;'));
  const linked = { id: 13, record_id: '44', created_at: '2030-04-02', adherence_pct: 75, notes: '<Linked>' };
  const older = { id: 14, record_id: 45, created_at: '2030-04-01', notes: 'Older' };
  h.context.api = jest.fn(async (method, url) => {
    if (url === '/api/template-settings') return {};
    if (url === '/api/home-care/journal-context?record_id=923') return { client_id: 8, client_name: '<Synthetic>', record_id: 44 };
    if (url === '/api/home-care?client_id=8&current_record_id=44&page=1&limit=20') return { rows: [linked, older], total: 21 };
    if (url === '/api/home-care?client_id=8&current_record_id=44&page=2&limit=20') return { rows: [older], total: 21 };
    if (url === '/api/home-care/14' && method === 'GET') return { ...older, client_id: 8, client_name: '<Synthetic>' };
    if (url === '/api/home-care' && method === 'POST') return { id: 15 };
    if (url === '/api/home-care/14' && ['DELETE', 'PUT'].includes(method)) return {};
    throw new Error('Unexpected synthetic API call');
  });
  return { ...h, getNode, body, host, page, rows, pager, form, standalone };
}

test('journal prescription editor is embedded and restores the list on return', async () => {
  const h = prescriptionsHarness();
  const content = h.getNode('section-content');
  const footer = h.getNode('section-footer');
  const back = h.getNode('editor-back');
  h.context.testSection.content = content;
  h.context.testSection.footer = footer;
  h.form.id = 'hcFormOv';
  h.form.querySelector = () => back;
  await h.context.jrOpenPrescriptions({ id: 923 });
  content.scrollTop = 120;
  h.getNode('jrPrescriptionNew').onclick();
  expect(h.form.parentNode).toBe(content);
  expect(h.form.classList.contains('jr-prescription-editor')).toBe(true);
  expect(h.page.hidden).toBe(true);
  expect(h.page.inert).toBe(true);
  expect(footer.inert).toBe(true);
  expect(content.scrollTop).toBe(0);
  h.context.hcCloseForm(true);
  expect(h.form.parentNode).toBe(h.standalone);
  expect(h.page.hidden).toBe(false);
  expect(h.page.inert).toBe(false);
  expect(footer.inert).toBe(false);
  expect(content.scrollTop).toBe(120);
  expect(back.textContent).toBe('✕');
});

test('journal prescriptions map the visit, filter by client, highlight linked rows, and page through the same client', async () => {
  const h = prescriptionsHarness();
  expect(await h.context.jrOpenPrescriptions({ id: 923 })).toBe(true);
  expect(h.page.innerHTML).toContain('&lt;Synthetic&gt;');
  expect(h.rows.innerHTML).toContain('jr-prescription-current');
  expect(h.rows.innerHTML).toContain('Текущий визит');
  expect(h.rows.innerHTML).toContain('&lt;Linked&gt;');
  for (const action of [3, 4, 5, 6, 7, 8]) expect(h.rows.innerHTML).toContain(`data-ui-click="home-care-${action}"`);
  expect(h.pager.innerHTML).toContain('Страница 1 из 2');
  await h.context.hcChangePage(1);
  expect(h.pager.innerHTML).toContain('Страница 2 из 2');
  expect(h.rows.innerHTML).toContain('Older');
  expect(h.rows.innerHTML).not.toContain('Текущий визит');
  h.context.testSection.cleanup();
});

test('journal editor locks the patient, restores the form and preserves existing visit associations', async () => {
  const h = prescriptionsHarness();
  h.run("journal.session = { edit: { comment: 'Draft' } };");
  await h.context.jrOpenPrescriptions({ id: 923 });
  h.host.scrollTop = 81;
  h.getNode('jrPrescriptionNew').onclick();
  expect(h.form.parentNode).toBe(h.host);
  expect(h.host.scrollTop).toBe(0);
  expect(h.body.inert).toBe(true);
  expect(h.getNode('hcClientSearch').readOnly).toBe(true);
  expect(h.getNode('hcClientId').value).toBe(8);
  h.getNode('hcClientId').value = 99;
  h.getNode('hcNotes').value = 'Unsaved';
  expect(h.context.testSection.closeOverlay()).toBe(true);
  expect(h.context.confirm).toHaveBeenCalled();
  expect(h.form.parentNode).toBe(h.host);
  expect(await h.context.hcSave()).toBe(true);
  expect(h.context.api).toHaveBeenCalledWith('POST', '/api/home-care', expect.objectContaining({ client_id: 8, record_id: 44 }));
  expect(h.context.testSection.closeOverlay()).toBe(true);
  expect(h.form.parentNode).toBe(h.standalone);
  expect(h.host.scrollTop).toBe(81);
  expect(h.body.inert).toBe(false);
  expect(h.getNode('hcClientSearch').readOnly).toBe(false);

  await h.context.hcOpenEdit(14);
  expect(await h.context.hcSave()).toBe(true);
  const update = h.context.api.mock.calls.find(([method]) => method === 'PUT');
  expect(update[1]).toBe('/api/home-care/14');
  expect(update[2].client_id).toBe(8);
  expect(update[2]).not.toHaveProperty('record_id');
  h.context.testSection.cleanup();
  expect(h.form.parentNode).toBe(h.standalone);
  expect(h.run('journal.session.edit.comment')).toBe('Draft');
});

test('journal prescriptions do not load for a pending patient edit or reopen a stale editor after closing', async () => {
  const h = prescriptionsHarness();
  h.run("journal.session = { edit: { client: { name: 'Pending' } } };");
  expect(await h.context.jrOpenPrescriptions({ id: 923 })).toBe(false);
  expect(h.context.api).not.toHaveBeenCalled();
  expect(h.context.jrSectionOpen).not.toHaveBeenCalled();
  h.run('journal.session = null;');
  await h.context.jrOpenPrescriptions({ id: 923 });

  let resolve;
  h.context.api.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const editing = h.context.hcOpenEdit(14);
  h.context.testSection.cleanup();
  resolve({ id: 14, client_id: 8, record_id: 45 });
  await editing;
  expect(h.form.parentNode).toBe(h.standalone);
  expect(h.form.classList.contains('open')).toBe(false);
});

test('journal prescription save cannot be duplicated or closed while the request is pending', async () => {
  const h = prescriptionsHarness();
  await h.context.jrOpenPrescriptions({ id: 923 });
  h.getNode('jrPrescriptionNew').onclick();
  let resolveSave;
  h.context.api.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve; }));
  const saving = h.context.hcSave();
  expect(await h.context.hcSave()).toBe(false);
  expect(h.context.api.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  h.context.testSection.closeOverlay();
  expect(h.form.parentNode).toBe(h.host);
  resolveSave({ id: 15 });
  expect(await saving).toBe(true);
  h.context.testSection.closeOverlay();
  expect(h.form.parentNode).toBe(h.standalone);
  h.context.testSection.cleanup();
});


test('service card groups saved rows and computes the displayed discount from the snapshot', () => {
  const h = harness();
  const html = h.context.jrServiceCards({ staffName: '<Synthetic>', duration: 90, services: [
    { title: '<Base service>', quantity: 1, unitPrice: 1200, cost: 1200 },
    { title: '<Additional service>', quantity: 4, unitPrice: 250, cost: 735 },
  ] }, true);
  expect((html.match(/class="jr-service-card"/g) || [])).toHaveLength(1);
  expect((html.match(/class="jr-service-staff"/g) || [])).toHaveLength(1);
  expect(html).toContain('&lt;Synthetic&gt;');
  expect(html).toContain('1 ч 30 мин');
  expect(html).toContain('&lt;Additional service&gt;');
  expect(html).toContain('class="jr-service-quantity">×4');
  expect(html).toContain('class="jr-service-discount">-26,5%');
  expect(html).toContain('<strong>735 ₽</strong>');
  expect(html).toContain('<del>' + (1000).toLocaleString('ru-RU') + ' ₽</del>');
  expect((html.match(/data-service-line/g) || [])).toHaveLength(2);
});

test.each([
  { title: 'Missing unit price', quantity: 3, cost: 50 },
  { title: 'Missing quantity', unitPrice: 100, cost: 50 },
  { title: 'Equal price', quantity: 2, unitPrice: 25, cost: 50 },
  { title: 'Higher saved cost', quantity: 2, unitPrice: 20, cost: 50 },
  { title: 'Invalid price', quantity: 2, unitPrice: 'invalid', cost: 50 },
  { title: 'Invalid quantity', quantity: Infinity, unitPrice: 100, cost: 50 },
  { title: 'Missing cost', quantity: 2, unitPrice: 100 },
])('service snapshot $title does not fabricate a discount or an original price', service => {
  const h = harness();
  h.run(`journal.data = { services: [{ title: 'Catalog price', priceMin: 9999 }] };`);
  const html = h.context.jrServiceCards({ staffName: 'Synthetic', duration: 30, services: [service] });
  expect(html).not.toContain('jr-service-discount');
  expect(html).not.toContain('<del>');
  expect(html).not.toContain('data-service-line');
});

test('desktop appointment card caps its size and type on wide screens', () => {
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/journal.css'), 'utf8');
  const rule = css.match(/@media \(min-width:1200px\)\s*\{\s*#jrModal\.jr-dialog-card\s*\{([^}]+)\}/)[1];
  expect(rule).toContain('width:min(94vw,1204px)');
  expect(rule).toContain('height:min(96dvh,832px)');
  expect(rule).toContain('font-size:15px');
});

test('manual phone is checked again after changing the country', async () => {
  const h = harness();
  createForm(h);
  h.context.jrApi = jest.fn().mockResolvedValue({clients:[]});
  await h.get('jrPhone').oninput();
  expect(h.get('jrPhone').validationMessage).toBe('');
  expect(h.context.jrManualPhone()).toBe('+12025550100');
  h.get('jrCountry').value = 'FR';
  h.get('jrCountry').onchange();
  expect(h.get('jrPhone').validationMessage).toBeTruthy();
  expect(h.context.jrManualPhone()).toBe('');
});
test('move form loads times on opening and changing the date without a button', async () => {
  const h = harness();
  h.context.jrApi = jest.fn().mockResolvedValue({ duration: 30, slots: ['10:00'] });
  h.run(`journal.data = {staff:[{id:1,name:'Test'}],services:[]};jrForm({id:-8,staffId:1,date:'2030-04-01',services:[]})`);
  expect(h.context.jrApi).toHaveBeenCalledWith('slots?date=2030-04-01&staffId=1&recordId=-8');
  expect(h.get('jrModalBody').innerHTML).not.toContain('id="jrFindSlots"');
  h.get('jrFormDate').value = '2030-04-02';
  await h.get('jrFormDate').onchange();
  expect(h.context.jrApi).toHaveBeenLastCalledWith('slots?date=2030-04-02&staffId=1&recordId=-8');
  expect(h.get('jrTime').disabled).toBe(false);
  h.get('jrTime').value = '10:00';
  h.get('jrTime').onchange();
  expect(h.get('jrApply').disabled).toBe(false);
});

test('saved pass deletion previews all visits, can be undone and saves only the versioned selection', async()=>{
 const h=harness();h.context.loadJournal=jest.fn();
 const saved={...passPaymentOptions(true),due:0,summary:{hasAbonement:true,total:0},appliedAbonements:[],savedAbonements:[passOption]};
 const restored={...passPaymentOptions(),savedAbonements:[passOption]};
 h.context.jrApi=jest.fn().mockResolvedValueOnce(saved).mockResolvedValueOnce({options:restored})
  .mockResolvedValueOnce(saved).mockResolvedValueOnce({options:restored}).mockResolvedValueOnce({outboxId:6,recordId:8});
 await h.context.jrOpenPayment(8);
 expect(h.get('jrModalBody').innerHTML).toContain('data-undo-pass');
 await h.context.jrUndoPass(0);
 expect(h.get('jrModalBody').innerHTML).toContain('Вернётся на баланс: 2');
 expect(h.run('journal.payment.data.due')).toBe(100);
 await h.context.jrUndoPass(0);
 expect(h.context.jrSessionPending()).toBe(false);
 await h.context.jrUndoPass(0);
 await h.context.jrPayDone();
 expect(h.context.jrApi.mock.calls[4]).toEqual(['sessions',{sessionId:expect.any(String),recordId:8,removeAbonements:[{passId:7,version:passOption.version}]}]);
});

test('card shows the selected local notification label and can remove it', async () => {
  const h = cardHarness();
  h.run(`journal.data.labels.push({id:-1,title:'Не отправлять уведомления'})`);
  h.context.jrRenderRecord({ ...CARD, labels: [{ id: -1, title: 'Не отправлять уведомления' }] });
  expect(h.context.jrAppointmentCard({ ...CARD, labels: [{ id: -1 }] }))
    .toMatch(/data-label="-1" checked/);
  h.context.jrCardEdit('labelIds', []);
  h.context.jrApi = jest.fn().mockResolvedValue({ outboxId: 1, recordId: 8, status: 'queued' });
  h.context.loadJournal = jest.fn();
  await h.get('jrSaveChanges').onclick();
  expect(h.context.jrApi).toHaveBeenCalledWith('sessions', expect.objectContaining({ edit: { labelIds: [] } }));
});

test('services expose certificate entry only for eligible saved visits and staff with redemption access', () => {
  const h = harness();
  const render = patch => h.context.jrAppointmentCard({id:8,attendance:0,services:[{title:'Test',cost:500}],...patch});
  expect(render()).not.toContain('jrServiceCertificateCode');
  h.context.ME.certificateAccess = {viewCertificates:true,redeemCertificate:true};
  expect(render()).toContain('jrServiceCertificateCode');
  for (const patch of [{id:-8},{attendance:-1},{paidFull:true},{deleted:true}]) {
    expect(render(patch)).not.toContain('jrServiceCertificateCode');
  }
});

function splitVisit(extra = {}) {
 const h = harness();
 h.run('journal.session=jrNewSession({recordId:8,payments:[]})');
 const options = createOptions({due:20000,certificateAccess:{lookup:true},...extra});
 options.methods[2].limit=2000;
 options.methods[2].balance=3000;
 h.context.jrPaymentShow(options);
 h.get('jrPayTabDetailed').onclick();
 const input=i=>h.get('jrPayAmount'+i);
 const type=(i,value)=>{input(i).value=value;input(i).oninput();};
 const cert=amount=>{
  h.run('journal.payment.certificateChoices=[{id:7,title:"Подарок",available:20000}]');
  h.get('jrCertificateAmount0').value=String(amount);
  h.context.jrApplyCertificate(0);
 };
 return {...h,input,type,cert};
}
test.each([0,1])('split auto remainder follows manual account %i, certificate, bonus and undo', i=>{
 const h=splitVisit(), other=1-i;
 h.type(i,'10000');
 expect(h.input(other).value).toBe('10000');
 h.cert(3000);expect(h.input(other).value).toBe('7000');
 h.type(2,'999,99');expect(h.input(other).value).toBe('6000,01');
 h.context.jrPayMethod(2);expect(h.input(other).value).toBe('6000,01');
 h.context.jrDropCertificate(0);expect(h.input(other).value).toBe('9000,01');
 h.context.jrDropPayment(0);expect(h.input(other).value).toBe('10000');
 h.cert(12500);expect(h.input(i).value).toBe('7500');expect(h.input(other).value).toBe('');
 h.context.jrDropCertificate(0);expect(h.input(i).value).toBe('10000');
 h.type(other,'9000');expect(h.input(i).value).toBe('11000');
 h.type(other,'');expect(h.input(i).value).toBe('');
});
test('cash, bonus, certificate and card remain balanced after adding cash to the bill',()=>{
 const h=splitVisit();h.type(1,'10000');h.context.jrPayMethod(1);
 expect(h.input(0).value).toBe('10000');
 h.cert(3000);h.type(2,'2000');h.context.jrPayMethod(2);
 expect(h.input(0).value).toBe('5000');h.context.jrPayMethod(0);
 expect(h.run('journal.payment.data.due')).toBe(0);
 expect(h.run('jrSessionBody().payments.map(p=>p.amount)')).toEqual([10000,2000,5000]);
 expect(h.run('journal.session.certificates[0].amount')).toBe(3000);
});
test('no automatic selection between ambiguous or disabled accounts',()=>{
 const methods=createOptions().methods;
 methods.push({...methods[0],id:15});
 const h=splitVisit({methods});h.type(1,'10000');
 expect(h.input(0).value).toBe('');expect(h.input(3).value).toBe('');
 methods[3].configurationDisabled=true;
 const single=splitVisit({methods});single.type(1,'10000');
 expect(single.input(0).value).toBe('10000');expect(single.input(3).value).toBe('');
});
test('a pending arrival becomes stale when the other payment field changes',()=>{
 const methods=createOptions().methods;
 methods[0].requiresArrivalConfirmation=methods[1].requiresArrivalConfirmation=true;
 const h=splitVisit({methods});
 h.type(1,'10000');h.context.jrPayMethod(0);
 const old=h.get('jrPayArrivalConfirm').onclick;
 h.type(1,'12000');old();
 expect(h.run('journal.session.payments.length')).toBe(0);
 h.context.jrPayMethod(0);h.get('jrPayArrivalConfirm').onclick();
 h.context.jrPayMethod(1);
 expect(h.run('journal.session.payments.map(p=>p.amount)')).toEqual([8000,12000]);
 h.context.jrDropPayment(0);
 expect(h.run('journal.session.payments[0].confirmArrival')).toBe(true);
 h.context.jrDropPayment(0);
 expect(h.run('journal.payment.data.methods[0].requiresArrivalConfirmation')).toBe(true);
});
test('unfinished split is never silently saved, and accepting partial payment sends only applied rows',()=>{
 const h=splitVisit();
 h.context.jrSave=jest.fn();
 h.type(1,'10000');h.context.jrPayDone();
 expect(h.context.jrSave).not.toHaveBeenCalled();
 h.context.jrPayMethod(1);h.context.jrPayDone();
 expect(h.context.jrSave).not.toHaveBeenCalled();
 h.context.confirm.mockReturnValue(true);h.context.jrPayDone();
 expect(h.context.jrSave.mock.calls[0][0].payments).toEqual([{method:'account',methodId:5,amount:10000}]);
});
test('overlapping draft amounts are rejected without rewriting typed digits',()=>{
 const h=splitVisit();h.type(2,'2000');h.type(0,'19000');
 expect(h.input(0).value).toBe('19000');
 expect(h.get('jrPaySubmit0').disabled).toBe(true);
 expect(h.input(1).value).toBe('');
 h.type(0,'15000');expect(h.input(1).value).toBe('3000');
 h.type(1,'');expect(h.input(0).value).toBe('15000');
});
test('a certificate cannot be combined with a pending payment reversal',()=>{
 const h=splitVisit({paid:[{id:7,method:'account',methodId:5,amount:100}]});
 h.context.jrRemovePayment(0);h.cert(100);
 expect(h.run('journal.session.certificates')).toBeUndefined();
 expect(h.get('jrModalBody').innerHTML).not.toContain('jrCertificateLookup');
});

test('cashier can open consumables without loading the visit sale editor', () => {
  const h = cardHarness();
  h.context.ME = { role: 'admin_cashier' };
  h.context.stockApi = jest.fn();
  h.context.jrStockOpenConsumables = jest.fn();
  h.context.jrRenderRecord(CARD);
  expect(h.get('jrTabGoods').hidden).toBe(true);
  expect(h.get('jrConsumablesOpen').hidden).toBeFalsy();
  h.get('jrConsumablesOpen').onclick();
  expect(h.context.jrStockOpenConsumables).toHaveBeenCalled();
  expect(h.context.stockApi).not.toHaveBeenCalled();
});
