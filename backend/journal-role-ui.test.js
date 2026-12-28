'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const UIEvents = require('../frontend/js/core/ui-events');
const files = ['journal.js', 'journal-toolbar.js', 'journal-grid.js', 'journal-staff-menu.js', 'journal-card.js', 'journal-forms.js', 'journal-dispatch.js'];
function harness(role) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false,
      open: true, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {},
      addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
    return nodes.get(id);
  };
  const context = vm.createContext({ document: { getElementById: get, addEventListener() {}, readyState: 'loading' },
    libphonenumber: require('../frontend/vendor/libphonenumber-1.13.19.js'), UIEvents, Date, URLSearchParams, AbortController, setTimeout, clearTimeout, crypto: { randomUUID: () => 'synthetic' },
    TOKEN: 'synthetic', ...(role === undefined ? {} : { ME: { role } }),
    fetch: jest.fn(async () => ({ ok: true, json: async () => ({}) })), notify: jest.fn() });
  for (const file of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/js/pages', file), 'utf8'), context);
  return { context, get, run: code => vm.runInContext(code, context) };
}
const record = { id: 1, servicesVersion: 'a'.repeat(64), staffId: 1, clientName: 'Синтетический пациент', clientPhone: '70000000000',
  date: '2030-04-02', time: '11:00', duration: 60, attendance: 0, services: [{ title: 'Услуга', cost: 100 }], comment: 'Синтетический комментарий' };

test.each(['owner', 'admin', 'admin_cashier', 'specialist', 'unknown', undefined])('journal capabilities fail closed for role %s', role => {
  const { context } = harness(role);
  const editor = ['owner', 'admin', 'admin_cashier'].includes(role);
  expect(context.jrCanEditJournal()).toBe(editor);
  expect(context.jrCanViewPhones()).toBe(editor);
  expect(context.jrCanUseClientTools()).toBe(editor);
  expect(context.jrCanOpenClientCard()).toBe(['owner', 'admin'].includes(role));
  expect(context.jrCanManageSchedule()).toBe(['owner', 'admin'].includes(role));
});
test('server capabilities can restrict an otherwise authorized editor', () => {
  const h = harness('admin');
  h.run('journal.data = {capabilities:{canEdit:false,canViewPhones:false,canUseClientTools:false}}');
  expect(h.context.jrCanEditJournal()).toBe(false);
  expect(h.context.jrPhoneHtml(record)).toContain('***********');
});
test('specialist card only renders detail and history without client tools, phone or mutations', () => {
  const h = harness('specialist');
  const html = h.context.jrAppointmentCard(record);
  expect(html).toContain('Только просмотр');
  expect(html).toContain('История изменений');
  expect(html).toContain('Синтетический комментарий');
  expect(html).not.toContain('70000000000');
  for (const forbidden of ['tel:', 'data-phone', 'jrPaymentOpen', 'jrTabChat', 'jrMove', 'jrRebook', 'jrSaveChanges', 'jrChangeClient']) expect(html).not.toContain(forbidden);
  h.context.jrRenderRecord(record);
  expect(h.get('jrHistoryOpen').onclick).toEqual(expect.any(Function));
  expect(h.context.jrDragAllowed(record)).toBe(false);
  expect(h.context.jrResizeAllowed(record)).toBe(false);
});
test('specialist mutation entry points stay inert even when invoked directly', async () => {
  const h = harness('specialist');
  for (const invoke of [() => h.context.jrForm(), () => h.context.jrGridCreate(), () => h.context.jrDeleteRecord(record),
    () => h.context.jrRebook(record), () => h.context.jrScheduleAddOpen(), () => h.context.jrScheduleChangesOpen(),
    () => h.context.jrStaffScheduleSave(), () => h.context.jrDispatchOpen(), () => h.context.jrSave({}),
    () => h.context.jrPayFromCard(1), () => h.context.jrOpenClientCard(record), () => h.context.jrLoadClients('synthetic')]) await invoke();
  expect(h.context.fetch).not.toHaveBeenCalled();
  h.context.jrApplyPermissions();
  for (const id of ['jrNew', 'jrSummaryPlus', 'jrScheduleAdd', 'jrScheduleChanges', 'jrDispatch']) {
    expect(h.get(id).hidden).toBe(true);
    expect(h.get(id).disabled).toBe(true);
  }
});
test('specialist API reads are limited to schedule, detail and history; writes and client lookup never leave browser', async () => {
  const h = harness('specialist');
  for (const url of ['day?date=2030-04-02', 'day-summary?date=2030-04-02', 'week', 'month', 'records/1', 'records/-2/history']) await h.context.jrApi(url);
  expect(h.context.fetch).toHaveBeenCalledTimes(6);
  for (const [url, body] of [['sessions', {}], ['records/1', {}], ['clients/summary?phone=70000000000'], ['dispatch/summary'], ['staff-schedule/changes']]) {
    await expect(h.context.jrApi(url, body)).rejects.toMatchObject({ status: 403 });
  }
  expect(h.context.fetch).toHaveBeenCalledTimes(6);
});
test('cashier keeps phone but cannot open global client card, stock or staff schedule', async () => {
  const h = harness('admin_cashier');
  expect(h.context.jrPhoneHtml(record)).toContain('70000000000');
  expect(h.context.jrClientPanel(record, false, true)).not.toContain('id="jrClientLink"');
  expect(h.context.jrClientPanel(record, false, true)).toContain('id="jrPrescriptionsOpen"');
  expect(h.context.jrStaffMenuButton({ id: 1, name: 'Сотрудник' }, record.date, 'Сотрудник')).not.toContain('data-staff-action');
  await h.context.jrOpenClientCard(record);
  expect(h.context.fetch).not.toHaveBeenCalled();
  expect(h.context.jrCreateClientPanel()).not.toContain('<label hidden>Найти клиента');
  expect(h.context.jrClientPanel(record, false, true)).toContain('id="jrChangeClient"');
  await h.context.jrLoadClients('synthetic');
  expect(h.context.fetch.mock.calls[0][0]).toBe('/api/journal/clients/search?search=synthetic');
  expect(h.context.jrCanUseStock()).toBe(false);
});

test('appointment actions independently restrict the card and the client lookup', async () => {
  const h = harness('admin');
  h.context.jrRub = amount => String(amount);
  const access = { viewPrescription: false, editPrescription: false, viewPhone: false, editComposition: false, editPrice: true, editDiscount: false };
  h.run('journal.data = {appointmentAccess:' + JSON.stringify(access) + '}');
  const html = h.context.jrAppointmentCard(record);
  expect(html).toContain('***********');
  expect(html).not.toContain('tel:');
  expect(html).not.toContain('id="jrPrescriptionsOpen"');
  expect(html).toContain('data-service-line');
  expect(html).not.toContain('id="jrCardServiceSearch"');
  expect(h.context.jrLineEditable('quantity', record)).toBe(false);
  expect(h.context.jrLineEditable('unitPrice', record)).toBe(true);
  expect(h.context.jrLineEditable('total', record)).toBe(false);
  await h.context.jrLoadClients();
  expect(h.context.fetch).not.toHaveBeenCalled();
});

test('specialist grants expose only service lines, phone and prescription for a saved visit', async () => {
  const h = harness('specialist');
  const access = { viewPrescription: true, editPrescription: true, viewPhone: true, editComposition: true, editPrice: true, editDiscount: false };
  h.run('journal.data = {appointmentAccess:' + JSON.stringify(access) + '}');
  const html = h.context.jrAppointmentCard(record);
  for (const id of ['jrCopyPhone', 'jrSaveChanges', 'jrCardServiceSearch', 'jrPrescriptionsOpen']) expect(html).toContain(id);
  for (const id of ['jrPaymentOpen', 'jrTabChat', 'jrMove', 'jrRebook', 'jrChangeClient']) expect(html).not.toContain(id);
  expect(h.context.jrCanCreateAppointment()).toBe(false);
  expect(h.context.jrLineEditable('total', record)).toBe(false);
  h.context.jrRenderRecord(record);
  const body = { sessionId: 'synthetic', recordId: record.id, edit: { servicesVersion: record.servicesVersion, lines: [{serviceId: 1, unitPrice: 125, quantity: 1, discount: 0, mode: 'discount'}] } };
  await h.context.jrApi('sessions/validate', body);
  await expect(h.context.jrApi('sessions', { ...body, move: {} })).rejects.toMatchObject({ status: 403 });
  await expect(h.context.jrApi('sessions', { ...body, edit: { lines: [], attendance: 1 } })).rejects.toMatchObject({ status: 403 });
  expect(h.context.fetch).toHaveBeenCalledTimes(1);
});

const journalRights = { positions: null, staffIds: null, historyDays: null, moveRecord: false,
  editSchedule: false, showPhones: false, showStats: false, showWaitlist: false };
function withJournal(role, changes = {}) {
  // The formatter normally comes from the payment script.
  const h = harness(role);
  h.context.jrRub = amount => String(amount);
  h.run('journal.data = ' + JSON.stringify({ staff: [], journalAccess: { ...journalRights, ...changes } }));
  h.context.jrApplyPermissions();
  return h;
}

test('journal permission revocation hides actions and masks phones independently of appointment editing', async () => {
  const h = withJournal('admin');
  const html = h.context.jrAppointmentCard(record);
  expect(html).not.toContain('id="jrMove"');
  expect(html).toContain('id="jrCancel"');
  expect(html).not.toContain('tel:');
  expect(h.context.jrDragAllowed(record)).toBe(false);
  expect(h.context.jrForm(record)).toBe(false);
  for (const id of ['jrWaitlist', 'jrScheduleAdd', 'jrScheduleChanges', 'jrDispatch', 'jrSummaryBtn']) {
    expect(h.get(id).hidden).toBe(true);
    expect(h.get(id).disabled).toBe(true);
  }
  await h.context.jrSummaryLoad(record.date);
  expect(h.context.fetch).not.toHaveBeenCalled();
});

test('specialist can move or set a shift only with a grant, without global dispatch or editing adjacent fields', async () => {
  const h = withJournal('specialist', { moveRecord: true, editSchedule: true, staffIds: [1], showWaitlist: true });
  const html = h.context.jrAppointmentCard(record);
  expect(html).toContain('id="jrMove"');
  expect(html).not.toContain('id="jrCancel"');
  expect(h.context.jrDragAllowed(record)).toBe(true);
  expect(h.context.jrDragAllowed({ ...record, paid: true })).toBe(false);
  expect(h.context.jrResizeAllowed(record)).toBe(false);
  expect(h.get('jrScheduleAdd').hidden).toBe(false);
  expect(h.get('jrScheduleChanges').hidden).toBe(true);
  expect(h.get('jrWaitlist').hidden).toBe(false);
  const move = {sessionId: 'synthetic', recordId: 1, move: {date: record.date, time: '10:00', staffId: 1}};
  await h.context.jrApi('slots?recordId=1');
  await h.context.jrApi('staff-schedule', {});
  await h.context.jrApi('sessions', move);
  await h.context.jrApi('waitlist');
  h.run("journal.view = 'week'; jrApplyPermissions()");
  expect(h.get('jrWaitlist').hidden).toBe(true);
  for (const [url, body] of [['waitlist'], ['dispatch', {}], ['staff-schedule/changes'], ['sessions', {...move, edit: {}}], ['slots?serviceIds=1']]) {
    await expect(h.context.jrApi(url, body)).rejects.toMatchObject({status:403});
  }
  expect(h.context.fetch).toHaveBeenCalledTimes(4);
});

test('scope limits history in Moscow, schedule dispatch and daily totals', () => {
  const h = withJournal('admin', { editSchedule: true, showStats: true, historyDays: 1 });
  expect(h.context.jrCanDispatchSchedule()).toBe(false);
  expect(h.context.jrCanManageSchedule()).toBe(true);
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2030-04-02T21:00:00Z'));
  try { expect(h.context.jrHistoryMin()).toBe('2030-04-02'); } finally { now.mockRestore(); }
  h.context.jrSummaryRender({scoped: true, clientCount: 1, date: record.date, completedAmount: 20, bookedAmount: 100});
  expect(h.get('jrSummaryPopup').innerHTML).toContain('Записей на сумму');
  expect(h.get('jrSummaryPopup').innerHTML).not.toMatch(/кассу|Всего за день|абонементов/);
});

test('a failed silent refresh with forbidden access clears the visible journal and pending summary', async () => {
  const h = withJournal('admin', {showStats:true});
  h.get('jrGrid').innerHTML = 'stale';
  h.get('jrSummaryPopup').innerHTML = 'stale';
  h.context.fetch.mockResolvedValue({ok:false, status:403, json:async () => ({error:'Нет доступа'})});
  await h.context.loadJournal({silent:true});
  expect(h.get('jrGrid').innerHTML).toBe('');
  expect(h.get('jrSummaryPopup').innerHTML).toBe('');
  expect(h.get('jrState').textContent).toBe('Нет доступа');
  expect(h.context.jrCanEditJournal()).toBe(false);
  expect(h.run('journal.data')).toBeNull();
});
