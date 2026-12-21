/* Author-private Excel exchange. Preview never creates financial operations. */
const fnExchangeState = {
  request: 0,
  fileId: null,
  key: null,
  busy: false,
  tab: 'import'
};
const fnExchangeEsc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[c]);
function fnExchangeRender(tab = 'import') {
  const host = document.getElementById('finWorkspacePanel');
  if (!host) return;
  fnExchangeState.request++;
  fnExchangeState.tab = tab;
  fnExchangeState.fileId = null;
  host.innerHTML = `<section><h2>${tab === 'import' ? 'Импорт финансовых операций из Excel' : 'История импорта и экспорта'}</h2><p class="fin-sub">Файлы доступны только автору. Импорт создаёт локальные платежи после проверки и подтверждения.</p>${tab === 'import' ? `<div class="fn-report-filters"><button class="btn btn-sec" id="fnExchangeTemplate">Скачать шаблон</button><label>Файл XLSX, до 5 МБ и 1000 строк <input id="fnExchangeUpload" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label><button class="btn" id="fnExchangePreview">Проверить файл</button></div><div id="fnExchangeResult" aria-live="polite"></div><button hidden class="btn" id="fnExchangeCommit">Импортировать проверенные операции</button>` : '<button class="btn btn-sec" id="fnExchangeRefresh">Обновить</button><div id="fnExchangeFiles" aria-live="polite"></div>'}</section>`;
  if (tab === 'import') {
    host.querySelector('#fnExchangeTemplate').onclick = () => fnExchangeDownload('/api/finance/exchange/import/template.xlsx', 'finance-template.xlsx');
    host.querySelector('#fnExchangePreview').onclick = fnExchangePreview;
    host.querySelector('#fnExchangeCommit').onclick = fnExchangeCommit;
    host.querySelector('#fnExchangeUpload').onchange = () => {
      fnExchangeState.fileId = null;
      fnExchangeState.request++;
      host.querySelector('#fnExchangeCommit').hidden = true;
      host.querySelector('#fnExchangeResult').textContent = '';
    };
  } else {
    host.querySelector('#fnExchangeRefresh').onclick = fnExchangeFiles;
    host.querySelector('#fnExchangeFiles').onclick = async e => {
      const b = e.target.closest('[data-exchange-download]');
      if (b) fnExchangeDownload('/api/finance/exchange/files/' + b.dataset.exchangeDownload + '/download', 'finance-' + b.dataset.exchangeDownload + '.xlsx');
      const mail = e.target.closest('[data-exchange-email]');
      if (mail) {
        mail.disabled = true;
        try {
          await api('POST', '/api/finance/exchange/files/' + mail.dataset.exchangeEmail + '/email', {});
          notify('Ссылка передана почтовому серверу.', 'ok');
        } catch (error) {
          notify(error.message, 'err');
          const message = document.createElement('p');
          message.textContent = error.message;
          mail.closest('td').appendChild(message);
        } finally {
          mail.disabled = false;
        }
      }
      const d = e.target.closest('[data-exchange-detail]');
      if (d) {
        try {
          const data = await api('GET', '/api/finance/exchange/files/' + d.dataset.exchangeDetail);
          const box = document.createElement('div');
          box.innerHTML = fnExchangeRows(data.rows || []);
          d.closest('tr').after(Object.assign(document.createElement('tr'), {
            innerHTML: '<td colspan="5">' + box.innerHTML + '</td>'
          }));
        } catch (error) {
          notify(error.message, 'err');
        }
      }
    };
    fnExchangeFiles();
  }
}
async function fnExchangePreview() {
  if (fnExchangeState.busy) return;
  const input = document.getElementById('fnExchangeUpload'),
    file = input?.files[0],
    host = document.getElementById('fnExchangeResult');
  if (!file) return notify('Выберите XLSX-файл.', 'err');
  if (file.size > 5 * 1024 * 1024) return notify('Файл больше 5 МБ.', 'err');
  const request = ++fnExchangeState.request;
  fnExchangeState.busy = true;
  fnExchangeState.fileId = null;
  document.getElementById('fnExchangeCommit').hidden = true;
  host.textContent = 'Проверка…';
  try {
    const response = await fetch('/api/finance/exchange/import/preview?filename=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      },
      body: file
    });
    const d = await response.json();
    if (!response.ok) throw Error(d.error || 'Ошибка проверки');
    if (request !== fnExchangeState.request || !host.isConnected) return;
    fnExchangeState.fileId = d.fileId;
    fnExchangeState.key = crypto.randomUUID();
    host.innerHTML = `<p>Строк: ${d.total}. Готово: ${d.ok}. Дубли: ${d.duplicates}. Ошибки: ${d.errors}.</p>` + fnExchangeRows(d.rows);
    document.getElementById('fnExchangeCommit').hidden = !d.canCommit;
  } catch (e) {
    if (request === fnExchangeState.request && host.isConnected) host.textContent = e.message;
  } finally {
    fnExchangeState.busy = false;
  }
}
function fnExchangeRows(rows) {
  return '<div class="tw"><table class="fin-table"><thead><tr><th>Строка</th><th>Дата</th><th>Статья / касса</th><th>Сумма</th><th>Проверка</th></tr></thead><tbody>' + rows.map(r => {
    const n = r.normalized || r.input || {};
    return `<tr><td>${Number(r.rowNumber)}</td><td>${fnExchangeEsc(n.date || n.occurredAt || '')}</td><td>${fnExchangeEsc(n.articleTitle || n.article)}<br>${fnExchangeEsc(n.accountTitle || n.account)}</td><td>${fnExchangeEsc(n.amount)}</td><td>${fnExchangeEsc(r.status)}<br>${(r.errors || []).map(fnExchangeEsc).join('<br>')}${r.duplicateOf ? fnExchangeEsc(r.duplicateOf) : ''}</td></tr>`;
  }).join('') + '</tbody></table></div>';
}
async function fnExchangeCommit() {
  if (fnExchangeState.busy || !fnExchangeState.fileId) return;
  if (!confirm('Создать локальные финансовые операции из проверенных строк?')) return;
  fnExchangeState.busy = true;
  const button = document.getElementById('fnExchangeCommit');
  button.disabled = true;
  const request = fnExchangeState.request;
  try {
    const d = await api('POST', '/api/finance/exchange/import/commit', {
      fileId: fnExchangeState.fileId,
      idempotencyKey: fnExchangeState.key
    });
    if (request !== fnExchangeState.request) return;
    document.getElementById('fnExchangeResult').textContent = `Импорт завершён. Создано: ${d.created}. Пропущено: ${d.skipped}.`;
    button.hidden = true;
    fnExchangeState.fileId = null;
  } catch (e) {
    notify(e.message, 'err');
  } finally {
    fnExchangeState.busy = false;
    if (button.isConnected) button.disabled = false;
  }
}
async function fnExchangeFiles() {
  const host = document.getElementById('fnExchangeFiles');
  if (!host) return;
  const request = ++fnExchangeState.request;
  host.textContent = 'Загрузка…';
  try {
    const d = await api('GET', '/api/finance/exchange/files');
    if (request !== fnExchangeState.request || !host.isConnected) return;
    const files = d.files || d.rows || [];
    host.innerHTML = '<div class="tw"><table class="fin-table"><thead><tr><th>Файл</th><th>Дата</th><th>Направление</th><th>Статус</th><th>Действия</th></tr></thead><tbody>' + files.map(f => `<tr><td>${fnExchangeEsc(f.filename)}</td><td>${fnExchangeEsc(f.createdAt)}</td><td>${fnExchangeEsc(f.direction)}</td><td>${fnExchangeEsc(f.status)}</td><td><button class="btn btn-sec" data-exchange-detail="${f.id}">Подробнее</button>${f.hasContent ? ` <button class="btn btn-sec" data-exchange-download="${f.id}">Скачать</button>${f.direction === 'export' ? ` <button class="btn btn-sec" data-exchange-email="${f.id}">Отправить ссылку на мою почту</button>` : ''}` : ''}</td></tr>`).join('') + '</tbody></table></div>' + (files.length ? '' : '<p>Файлов пока нет.</p>');
  } catch (e) {
    if (request === fnExchangeState.request && host.isConnected) host.textContent = e.message;
  }
}
async function fnExchangeDownload(path, name) {
  try {
    const r = await fetch(path, {
      headers: {
        Authorization: 'Bearer ' + TOKEN
      }
    });
    if (!r.ok) {
      const d = await r.json();
      throw Error(d.error || 'Ошибка скачивания');
    }
    const url = URL.createObjectURL(await r.blob()),
      a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) {
    notify(e.message, 'err');
  }
}
