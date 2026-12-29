const certificateBatch = (() => {
  const maxCodes = 500;
  const maxInput = 64 * 1024;
  let active;
  const permitted = () => ['viewCertificates', 'manageCertificateTypes', 'revealCertificateCode'].every(
    key => typeof ME !== 'undefined' && ME?.certificateAccess?.[key] === true
  );

  function parse(text) {
    const codes = [], lines = [], issues = [];
    let first = true;
    text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).forEach((raw, index) => {
      const field = raw.trim();
      if (!field) return;
      const column = /^"([^"]*)"$/.exec(field);
      const value = (column ? column[1] : field).trim();
      const header = first && /^(code|код)$/i.test(value);
      first = false;
      if (header) return;
      if (!/^[a-z0-9]{6,32}$/i.test(value)) {
        issues.push({ line: index + 1, error: 'Код должен содержать от 6 до 32 латинских букв или цифр.' });
        return;
      }
      codes.push(value.toUpperCase());
      lines.push(index + 1);
    });
    return { codes, lines, issues };
  }

  function reset() {
    if (!active) return;
    const state = active;
    active = null;
    state.input.value = '';
    state.file.value = '';
    state.preview = null;
    state.request = null;
    state.dialog.close();
    state.dialog.remove();
  }

  function open(type) {
    if (type?.preprinted !== true || type.archived || !permitted() || !/^\d+$/.test(String(type.id))) return;
    if (active) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'gc-dialog gc-batch-dialog';
    dialog.setAttribute('aria-labelledby', 'gcBatchTitle');
    dialog.innerHTML = `
      <div class="gc-modal-head"><h2 id="gcBatchTitle">Загрузить напечатанные номера</h2>
      <button type="button" class="btn btn-sec" data-batch-close>Закрыть</button></div>
      <p data-batch-type></p>
      <div class="gc-form">
        <p>Вставьте до 500 кодов, по одному в строке, или выберите CSV с одним столбцом. Можно добавить заголовок «code» или «Код».</p>
        <p>Храните исходный список в защищённом месте. Любой, кто получит действующий код, сможет предъявить сертификат.</p>
        <label>Список кодов<textarea name="codes" rows="8" maxlength="${maxInput}" autocomplete="off" spellcheck="false"></textarea></label>
        <label>Файл CSV<input type="file" name="csv" accept=".csv,text/csv,text/plain"></label>
        <div class="gc-detail-tools">
          <button type="button" class="btn btn-sec" data-batch-preview>Проверить список</button>
          <button type="button" class="btn btn-pri" data-batch-import disabled>Загрузить номера</button>
        </div>
      </div>
      <p role="status" data-batch-status></p>
      <ul data-batch-issues hidden></ul>
      <p class="gc-error" data-batch-error role="alert"></p>`;
    const get = selector => dialog.querySelector(selector);
    const input = get('[name=codes]'), file = get('[name=csv]');
    const check = get('[data-batch-preview]'), submit = get('[data-batch-import]'), close = get('[data-batch-close]');
    const status = get('[data-batch-status]'), errors = get('[data-batch-issues]'), error = get('[data-batch-error]');
    const state = active = { dialog, input, file, preview: null, request: null };
    const endpoint = '/api/certificates/types/' + encodeURIComponent(type.id) + '/batch';
    let busy = false, importResult = false;
    const current = () => state === active && permitted();

    function controls() {
      input.disabled = file.disabled = check.disabled = busy || !!state.request || importResult;
      submit.disabled = busy || (!state.preview && !state.request);
      submit.textContent = state.request && !busy ? 'Повторить загрузку' : 'Загрузить номера';
      close.disabled = busy;
    }

    function invalidate() {
      state.preview = null;
      status.textContent = '';
      error.textContent = '';
      errors.replaceChildren();
      errors.hidden = true;
      controls();
    }

    function issues(rows) {
      errors.replaceChildren(...rows.map(row => {
        const li = document.createElement('li');
        li.textContent = `Строка ${row.line} — ${row.error}`;
        return li;
      }));
      errors.hidden = rows.length === 0;
    }

    get('[data-batch-type]').textContent = type.title || '';
    input.addEventListener('input', invalidate);
    file.addEventListener('change', async () => {
      const selected = file.files?.[0];
      if (!selected || busy || !current()) return;
      invalidate();
      if (selected.size > maxInput) {
        file.value = '';
        error.textContent = 'Файл слишком большой. Загрузите до 500 кодов за раз.';
        return;
      }
      busy = true;
      controls();
      try {
        const text = await selected.text();
        if (current()) input.value = text;
      } catch (_) {
        if (current()) error.textContent = 'Не удалось прочитать файл CSV.';
      } finally {
        if (current()) {
          file.value = '';
          busy = false;
          controls();
          input.focus();
        }
      }
    });

    check.addEventListener('click', async () => {
      if (busy || state.request || !current()) return;
      invalidate();
      const { codes, lines, issues: syntaxErrors } = parse(input.value);
      if (syntaxErrors.length + codes.length > maxCodes) {
        error.textContent = 'В списке должно быть не больше 500 кодов.';
        return;
      }
      if (syntaxErrors.length) { issues(syntaxErrors); return; }
      if (!codes.length) { error.textContent = 'Добавьте хотя бы один код.'; return; }
      busy = true;
      controls();
      status.textContent = 'Проверяем список…';
      try {
        const data = await api('POST', endpoint + '-preview', { codes });
        if (!current()) return;
        const quotedCodes = new RegExp(codes.join('|'), 'gi');
        issues((data.issues || []).map(row => ({
          line: lines[row.line - 1] ?? '—',
          error: String(row.error || 'Код не прошёл проверку.').replace(quotedCodes, '••••'),
        })));
        status.textContent = `Проверено ${Number(data.total)} · Готово к загрузке ${Number(data.valid)} · В наличии ${Number(data.available)}`;
        if (data.valid === codes.length && !data.issues?.length) state.preview = { codes, source: input.value };
      } catch (_) {
        if (!current()) return;
        status.textContent = '';
        error.textContent = 'Не удалось проверить список. Повторите проверку.';
      } finally {
        if (current()) {
          busy = false;
          controls();
        }
      }
    });

    submit.addEventListener('click', async () => {
      if (busy || !current()) return;
      if (!state.request && (!state.preview || state.preview.source !== input.value)) { invalidate(); return; }
      state.request ||= { codes: state.preview.codes, requestId: crypto.randomUUID() };
      busy = true;
      controls();
      status.textContent = 'Загружаем номера…';
      error.textContent = '';
      try {
        const data = await api('POST', endpoint, state.request);
        if (!current()) return;
        state.request = state.preview = null;
        input.value = '';
        issues([]);
        importResult = true;
        status.textContent = `Загружено ${Number(data.inserted)} · В наличии ${Number(data.available)}`;
        if (typeof certificatesPage !== 'undefined') void certificatesPage.load('types');
      } catch (failure) {
        if (!current()) return;
        status.textContent = '';
        if (failure.status === 409) {
          invalidate();
          state.request = null;
          error.textContent = 'Список изменился на сервере. Проверьте его ещё раз.';
        } else if ([400, 403, 404, 422].includes(failure.status)) {
          invalidate();
          state.request = null;
          error.textContent = 'Сервер отклонил загрузку. Проверьте тип и список номеров.';
        } else {
          error.textContent = 'Результат загрузки неизвестен. Нажмите «Повторить загрузку», чтобы проверить тот же запрос.';
        }
      } finally {
        if (current()) {
          busy = false;
          controls();
        }
      }
    });

    close.addEventListener('click', () => { if (!busy) reset(); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); if (!busy) reset(); });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  }

  return { open, reset };
})();

function openCertificateBatch(type) { certificateBatch.open(type); }
function resetCertificateBatch() { certificateBatch.reset(); }
