// The waiting list is local to the selected day. It never submits an appointment session.
function jrWaitlistScope() {
  return JSON.stringify([journal.data?.date, jrCanViewPhones(), jrCanSearchClients(), jrRole(),
    (journal.data?.staff || []).map(s => s.id)]);
}

function jrWaitlistSync() {
  const state = journal.waitlist;
  if (!state || state.request !== journal.modalRequest) return;
  if (!jrCanViewWaitlist() || state.scope !== jrWaitlistScope()) {
    journal.waitlist = null;
    jrEl('jrModalBody').replaceChildren();
    jrMessage('Доступ или расписание изменились. Откройте лист ожидания заново.');
  }
}

async function jrWaitlistOpen() {
  if (journal.busy || !jrCanViewWaitlist()) return;
  const { date, staff } = journal.data;
  if (!date || date !== jrEl('jrDate').value) return;
  const state = { request: ++journal.modalRequest, scope: jrWaitlistScope() };
  journal.waitlist = state;
  const current = () => journal.waitlist === state && state.request === journal.modalRequest &&
    jrEl('jrModal').open && jrCanViewWaitlist() && state.scope === jrWaitlistScope();
  const body = jrEl('jrModalBody');
  jrShowModal('Лист ожидания · ' + date.split('-').reverse().join('.'));
  const names = new Map(staff.map(s => [Number(s.id), s.name]));
  const clientLabel = client => jrEscape(client.name || 'Клиент') +
    (jrCanViewPhones() && client.phone ? ' · ' + jrEscape(client.phone) : '');

  function failure(error) {
    if (!current()) return;
    if (error.status === 403) body.replaceChildren();
    jrMessage(error.message);
  }

  async function save(path, payload) {
    if (!current() || journal.busy) return;
    try {
      await jrWithBusy('Сохраняем…', () => jrApi(path, payload));
      if (current()) await jrWaitlistOpen();
    } catch (e) { failure(e); }
  }

  try {
    const data = await jrApi('waitlist?' + new URLSearchParams({ date }));
    if (!current()) return;
    const manager = ['owner', 'admin'].includes(jrRole());
    const canClose = manager && data.canClose;
    const canAdd = manager && data.canAdd && jrCanSearchClients() && staff.length;
    const entries = data.entries.filter(row => names.has(Number(row.staffId)));
    body.innerHTML = (entries.map((row, i) => `<div class="jr-review-row">
      <strong class="jr-comment">${clientLabel(row)}</strong>
      <p class="jr-hint">${jrEscape(names.get(Number(row.staffId)))}</p>
      ${canClose ? `<button type="button" class="btn btn-sec btn-sm" data-wait-close="${i}">Убрать из листа</button>` : ''}
    </div>`).join('') || '<p>На этот день лист ожидания пуст.</p>') + (canAdd ? `
      <form class="jr-fields jr-review-row" id="jrWaitSearch">
        <label>Сотрудник<select required id="jrWaitStaff"><option value="">Выберите сотрудника</option>
          ${staff.map(s => `<option value="${Number(s.id)}">${jrEscape(s.name)}</option>`).join('')}</select></label>
        <label>Клиент<input type="search" id="jrWaitQuery" required autocomplete="off" minlength="2" maxlength="255" placeholder="Имя или телефон"></label>
        <button type="submit" class="btn btn-sec">Найти клиента</button>
        <div id="jrWaitResults" aria-live="polite"></div>
      </form>` : '');
    body.querySelectorAll('[data-wait-close]').forEach(button => button.addEventListener('click', () => {
      if (confirm('Убрать клиента из листа ожидания на этот день?'))
        save('waitlist/close', { id: entries[button.dataset.waitClose].id });
    }));
    if (!canAdd) return;
    const select = jrEl('jrWaitStaff'), input = jrEl('jrWaitQuery'), results = jrEl('jrWaitResults');
    select.value = jrEl('jrStaffFilter').value || (staff.length === 1 ? String(staff[0].id) : '');
    let search = 0;
    function clear() { search++; results.replaceChildren(); }
    input.addEventListener('input', clear);
    select.addEventListener('change', clear);
    jrEl('jrWaitSearch').addEventListener('submit', async event => {
      event.preventDefault();
      const query = input.value.trim(), staffId = Number(select.value);
      if (!current() || journal.busy || !names.has(staffId) || query.length < 2) return;
      const request = ++search;
      jrMessage('');
      results.textContent = 'Ищем…';
      try {
        const { clients } = await jrApi('clients/search?' + new URLSearchParams({ search: query }));
        if (request !== search || !current() || journal.busy) return;
        results.innerHTML = clients.map((c, i) => `<div class="jr-review-row"><p class="jr-comment">${clientLabel(c)}</p>
          <button type="button" class="btn btn-pri" data-wait-add="${i}">Добавить в лист ожидания</button></div>`).join('') || 'Ничего не найдено';
        results.querySelectorAll('[data-wait-add]').forEach(button => button.addEventListener('click', () =>
          save('waitlist', { date, staffId, clientId: clients[button.dataset.waitAdd].id })));
      } catch (e) {
        if (request === search && current()) { clear(); failure(e); }
      }
    });
  } catch (e) {
    if (current()) { body.replaceChildren(); failure(e); }
  }
}

jrEl('jrWaitlist')?.addEventListener('click', jrWaitlistOpen);
jrEl('jrModal')?.addEventListener('close', () => {
  if (jrEl('jrModal').open || !journal.waitlist) return;
  if (journal.waitlist.request + 1 === journal.modalRequest) jrEl('jrModalBody').replaceChildren();
  journal.waitlist = null;
});
