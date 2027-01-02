// Existing home-care sheets for the client on the current journal record.
async function jrOpenPrescriptions(record) {
  if (!jrCanViewPrescription(record)) return false;
  const canEdit = jrAppointmentAllows('editPrescription', record);
  if (journal.session?.edit?.client) {
    jrMessage('Сохраните смену клиента, чтобы открыть его листы назначения.');
    return false;
  }
  const section = jrSectionOpen('Лист назначения', 'jr-prescriptions');
  if (!section) return false;
  const request = section.request;
  const isActive = () => journal.section === section && journal.sectionRequest === request && !section.closing;

  try {
    const query = new URLSearchParams({ record_id: record.id });
    const [context] = await Promise.all([
      record.id == null && record.localClientId ? {client_id: record.localClientId, client_name: record.clientName} : api('GET', '/api/home-care/journal-context?' + query),
      loadHcTemplate(),
    ]);
    if (!isActive()) return false;

    const page = section.page;
    page.innerHTML = `<div class="jr-prescription-head">
      <strong>${jrEscape(context.client_name || 'Клиент')}</strong>
      ${canEdit ? '<button type="button" class="btn btn-pri" id="jrPrescriptionNew">Новое назначение</button>' : ''}
    </div>
    <div class="tw jr-prescription-table"><table>
      <thead><tr><th>Дата</th><th>Специалист</th><th>Курс</th><th>Заметка</th><th>%</th><th>Действия</th></tr></thead>
      <tbody><tr><td colspan="6" class="empty">Загрузка…</td></tr></tbody>
    </table></div>
    <div class="jr-prescription-pager"></div>
    <p class="jr-error jr-prescription-error" role="alert" hidden></p>`;

    const scope = {
      context, canEdit, canSend: canEdit && jrCanViewPhones(record), host: jrEl('jrModal'), body: section.body,
      editorHost: section.content, listPage: page, footer: section.footer,
      pageNumber: 1, load: loadPage,
    };
    section.closeOverlay = () => hcCloseJournalOverlay(scope);
    section.cleanup = () => hcLeaveJournal(scope);
    hcEnterJournal(scope);
    if (canEdit) jrEl('jrPrescriptionNew').onclick = () => hcOpenNew();

    const tbody = page.querySelector('tbody');
    const pager = page.querySelector('.jr-prescription-pager');
    const error = page.querySelector('.jr-prescription-error');
    let listRequest = 0;
    async function loadPage(pageNumber) {
      const ticket = ++listRequest;
      error.hidden = true;
      try {
        const query = new URLSearchParams({
          client_id: context.client_id, ...(context.record_id ? {current_record_id: context.record_id} : {}),
          ...(context.journal_record_id ? {current_journal_record_id: context.journal_record_id} : {}),
          page: pageNumber, limit: 20,
        });
        const { rows, total } = await api('GET', '/api/home-care?' + query);
        if (!isActive() || ticket !== listRequest) return false;
        const lastPage = Math.max(1, Math.ceil(total / 20));
        if (pageNumber > lastPage) return loadPage(lastPage);
        scope.pageNumber = pageNumber;
        hcRenderRows(tbody, rows, context.journal_record_id ?? context.record_id, true);
        hcRenderPager(pager, pageNumber, total);
        return true;
      } catch (e) {
        if (!isActive() || ticket !== listRequest) return false;
        if (!pager.hasChildNodes()) tbody.replaceChildren();
        error.hidden = false;
        error.textContent = e.message;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-sec btn-sm';
        retry.textContent = 'Повторить загрузку';
        retry.onclick = () => loadPage(pageNumber);
        error.append(' ', retry);
        return false;
      }
    }
    return loadPage(1);
  } catch (e) {
    if (!isActive()) return false;
    section.page.innerHTML = `<p class="jr-error" role="alert">${jrEscape(e.message)}</p><button type="button" class="btn btn-sec" data-jr-prescription-retry>Повторить загрузку</button>`;
    section.page.querySelector('[data-jr-prescription-retry]').onclick = () => jrOpenPrescriptions(record);
    return false;
  }
}
