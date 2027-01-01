// Shared read-only history. Mount inside the current dialog, never in browser storage.
const mountVisitHistory = (() => {
  const formatDate = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
  });
  const date = value => value && Number.isFinite(Date.parse(value)) ? formatDate.format(new Date(value)) : '';
  const text = value => esc(String(value ?? ''));
  const amount = (n, unit = '₽') => n == null || n === '' || !Number.isFinite(Number(n))
    ? '—' : Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 4 }) + ' ' + text(unit);

  function entry(row, hidden) {
    const money = !hidden && !row.financeHidden;
    const items = (heading, lines) => !lines?.length ? '' : `<h5>${heading}</h5>` + lines.map(line => {
      const quantity = line.quantity != null ? ' × ' + text(line.quantity) : '';
      const discount = money && Number(line.discount) ? ` · скидка ${text(line.discount)}%` : '';
      const cost = money && line.cost != null ? `<b>${amount(line.cost)}</b>` : '';
      return `<div class="vh-row"><span>${text(line.title)}${quantity}${discount}</span>${cost}</div>`;
    }).join('');
    const payments = money && row.payments?.length ? '<h5>Оплаты и лояльность</h5>' + row.payments.map(p =>
      `<div class="vh-row"><span>${text(p.title)}<small>${date(p.at)}</small></span><b>${amount(p.amount, p.unit)}</b></div>`
    ).join('') : '';
    const fields = (row.fields || []).map(field => `<div class="vh-note"><strong>${text(field.title)}</strong> · ${text(field.value)}</div>`).join('');
    const info = [row.staff, row.duration > 0 ? row.duration + ' мин' : '', row.source].filter(Boolean).join(' · ');
    const paid = money && typeof row.paidFull === 'boolean' ? (row.paidFull ? 'Оплачено полностью' : 'Нет полной оплаты') : '';
    return `<details class="vh-entry">
      <summary><strong>${date(row.at) || 'Дата не указана'}</strong> · ${text(row.status)}
        <small>${text(info)}</small><span>${text(row.services?.map(s => s.title).join(', '))}</span>
      </summary>
      ${row.partial ? '<p class="vh-warning">Данные этой записи неполные.</p>' : ''}
      ${row.labels?.length ? '<p>' + text(row.labels.join(' · ')) + '</p>' : ''}
      ${row.comment ? '<h5>Комментарий</h5><div class="vh-note">' + text(row.comment) + '</div>' : ''}
      ${fields}
      ${items('Услуги', row.services)}${items('Товары', row.goods)}${items('Расходники', row.consumables)}
      ${money && row.total != null ? `<div class="vh-row vh-total"><strong>Стоимость записи</strong><b>${amount(row.total)}</b></div>` : ''}
      ${paid ? '<small>' + paid + '</small>' : ''}
      ${payments}
    </details>`;
  }

  function mount(root, clientId) {
    const id = Number(clientId);
    if (!root || !Number.isSafeInteger(id) || id < 1 || typeof ME === 'undefined' || !['owner', 'admin'].includes(ME?.role)) return;
    if (typeof _navAllowed === 'function' && !_navAllowed('clients')) return;
    root.innerHTML = '<details class="vh-history"><summary>Вся история посещений</summary><div class="vh-content"></div></details>';
    const panel = root.firstElementChild, body = panel.querySelector('.vh-content');
    async function load(page) {
      body.innerHTML = '<p role="status">Загружаем историю…</p>';
      try {
        const data = await api('GET', '/api/clients/' + id + '/visit-history?page=' + page);
        if (!panel.isConnected) return;
        const rows = data.entries.map(row => entry(row, data.financeHidden)).join('');
        const paging = `<div class="vh-pages">
          <button type="button" class="btn btn-sec btn-sm" data-step="-1" ${page === 1 ? 'disabled' : ''}>Новее</button>
          <span role="status">Стр. ${page} · Записей ${text(data.total)}</span>
          <button type="button" class="btn btn-sec btn-sm" data-step="1" ${data.hasMore ? '' : 'disabled'}>Старее</button>
        </div>`;
        body.innerHTML = rows ? paging + rows + (rows && data.entries.length > 4 ? paging : '') : '<p role="status">Записей пока нет.</p>';
        body.querySelectorAll('[data-step]').forEach(button => {
          button.onclick = () => {
            panel.querySelector('summary').focus();
            panel.scrollIntoView({ block: 'start' });
            load(page + Number(button.dataset.step));
          };
        });
      } catch (e) {
        if (!panel.isConnected) return;
        if (e?.status === 403 || e?.status === 401) {
          body.innerHTML = '<p role="alert">Нет доступа к истории посещений.</p>';
          return;
        }
        body.innerHTML = '<p role="alert">Историю загрузить не удалось.</p><button class="btn btn-sec btn-sm" type="button">Повторить</button>';
        body.querySelector('button').onclick = () => load(page);
      }
    }
    panel.ontoggle = () => { if (panel.open && !body.childElementCount) load(1); };
  }
  mount.renderEntry = entry;
  return mount;
})();
