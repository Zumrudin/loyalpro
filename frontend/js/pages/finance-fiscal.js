async function finFiscalRender(panel) {
  const cfg = await api('GET', '/api/finance/kkm');
  if (!panel.isConnected) return;
  const labels = {
    status: 'Состояние кассы',
    open: 'Открыть смену',
    close: 'Закрыть смену (Z-отчёт)',
    report: 'X-отчёт',
    collection: 'Инкассация',
    sale: 'Чек продажи',
    refund: 'Чек возврата',
    correction: 'Чек коррекции прихода',
  };
  const states = {
    completed: 'Исполнено',
    submitting: 'Передаётся',
    unknown: 'Требуется сверка',
    failed: 'Ошибка ККМ',
  };
  panel.innerHTML = '<h2>Операции с ККМ</h2>';
  if (cfg.evotorEnabled) panel.append(finEvotorSettings());
  if (cfg.configured) {
    const form = document.createElement('form');
    form.className = 'fin-filter-form';
    form.innerHTML =
      '<label>Операция <select name="action"></select></label> <label hidden>Сумма, ₽ <input name="amount" type="number" step="0.01" min="0.01"></label> <label hidden>Номер складского документа <input name="docId" type="number" min="1"></label> <fieldset hidden><legend>Основание коррекции</legend><label>Тип <select name="correctionType"><option value="0">Самостоятельно</option><option value="1">По предписанию</option></select></label> <label>Дата <input name="baseDate" type="date"></label> <label>Номер <input name="baseNumber" maxlength="64"></label> <label>Основание <input name="reason" maxlength="128"></label></fieldset> <button class="btn btn-sec">Выполнить</button><p role="status"></p>';
    const f = form.elements;
    for (const action of cfg.actions) f.action.add(new Option(labels[action], action));
    let key = crypto.randomUUID();
    function changed() {
      const receipt = ['sale', 'refund', 'correction'].includes(f.action.value);
      f.amount.parentElement.hidden = !(f.amount.required = f.action.value === 'collection');
      f.docId.parentElement.hidden = !(f.docId.required = receipt);
      form.querySelector('fieldset').hidden = f.action.value !== 'correction';
      key = crypto.randomUUID();
    }
    form.oninput = changed;
    changed();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const action = f.action.value;
      if (action !== 'status' && !confirm('Передать на ККМ команду «' + labels[action] + '»?')) return;
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const result = await api('POST', '/api/finance/kkm/commands', {
          action,
          key,
          documentId: f.docId.value,
          amount: f.amount.value,
          baseNumber: f.baseNumber.value,
          baseDate: f.baseDate.value,
          reason: f.reason.value,
          correctionType: Number(f.correctionType.value),
        });
        await finFiscalRender(panel);
        notify(
          (states[result.state] || 'Проверьте журнал ККМ') +
            (result.shift != null ? ' · смена ' + result.shift : ''),
          result.state === 'completed' ? 'ok' : 'err',
        );
      } catch (error) {
        form.querySelector('[role=status]').textContent = error.message;
        button.disabled = false;
      }
    };
    panel.append(form);
  } else if (!cfg.evotorEnabled) panel.append('ККМ-Сервер для этого филиала не подключён.');
  if (cfg.rows.length) {
    const table = document.createElement('table');
    table.className = 'fin-table';
    table.innerHTML = '<thead><tr><th>Дата и время (МСК)</th><th>Команда</th><th>Состояние</th></tr></thead>';
    for (const row of cfg.rows) {
      const tr = table.insertRow();
      tr.insertCell().textContent = new Date(row.created_at).toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
      });
      tr.insertCell().textContent = labels[row.action] || row.action;
      const cell = tr.insertCell();
      cell.textContent = states[row.state] || row.state;
      if (cfg.configured && ['unknown', 'submitting'].includes(row.state)) {
        const button = document.createElement('button');
        button.className = 'btn btn-sec';
        button.textContent = 'Проверить исполнение';
        button.onclick = async () => {
          button.disabled = true;
          try {
            await api('POST', '/api/finance/kkm/commands/' + row.command_id + '/status', {});
            await finFiscalRender(panel);
          } catch (error) {
            notify(error.message, 'err');
            button.disabled = false;
          }
        };
        cell.append(' ', button);
        if (typeof ME !== 'undefined' && ME?.role === 'owner') {
          const review = document.createElement('button');
          review.type = 'button';
          review.className = 'btn btn-sec';
          review.textContent = 'Сверить по документу ККМ';
          review.onclick = () => {
            const form = document.createElement('form');
            form.innerHTML =
              '<label>Результат по данным ККМ <select name="state"><option value="">Выберите</option><option value="completed">Исполнено</option><option value="failed">Подтверждён отказ</option></select></label> <label>Основание или номер документа <input name="reference" maxlength="120" required></label> <button class="btn btn-sec">Подтвердить сверку</button>';
            form.elements.state.required = true;
            form.onsubmit = async (e) => {
              e.preventDefault();
              try {
                await api('POST', '/api/finance/kkm/commands/' + row.command_id + '/review', {
                  state: form.elements.state.value,
                  reference: form.elements.reference.value,
                });
                await finFiscalRender(panel);
              } catch (error) {
                notify(error.message, 'err');
              }
            };
            review.replaceWith(form);
          };
          cell.append(' ', review);
        }
      }
    }
    panel.append(table);
  }
}


function finEvotorSettings() {
  const form = document.createElement('form');
  form.className = 'card fin-evotor-card';
  form.innerHTML = `
    <fieldset aria-label="Подключение Эвотора">
      <header><h3>Эвотор</h3><button type="button" name="checkConnection" class="btn btn-sec">Проверить связь</button></header>
      <p role="status" class="fin-evotor-status"></p>
      <div data-terminal-settings hidden>
        <p data-terminal-status role="status"></p>
        <details data-picker><summary>Выбор кассы филиала</summary>
          <div class="fin-evotor-row"><label>Касса<select name="terminalId"></select></label>
          <button type="button" name="saveTerminal" class="btn btn-pri" disabled>Сохранить кассу</button></div>
        </details>
      </div>
      <details data-secret><summary>Настроить токен</summary>
        <div class="fin-evotor-row"><label>Токен филиала<input type="password" name="token" autocomplete="off" maxlength="2048" required></label>
        <button type="submit" class="btn btn-pri">Проверить и сохранить</button></div>
      </details>
    </fieldset>`;
  const fieldset = form.querySelector('fieldset');
  const status = form.querySelector('[role=status]');
  const terminalSettings = form.querySelector('[data-terminal-settings]');
  const terminalStatus = form.querySelector('[data-terminal-status]');
  const terminalSelect = form.elements.terminalId;
  const saveTerminal = form.elements.saveTerminal;
  let selectedTerminalId = '';

  function updateSaveButton() {
    saveTerminal.disabled = !terminalSelect.value || terminalSelect.value === selectedTerminalId;
  }

  function renderTerminals(result) {
    if (!Array.isArray(result.terminals)) {
      terminalSettings.hidden = true;
      return;
    }

    const selected = result.selectedTerminal;
    selectedTerminalId = selected?.available ? selected.id : '';
    const names = new Set();
    const duplicateNames = new Set();
    for (const { name } of result.terminals) {
      if (names.has(name)) duplicateNames.add(name);
      names.add(name);
    }
    const label = ({ id, name }) => duplicateNames.has(name) ? name + ' (' + id + ')' : name;
    terminalSelect.replaceChildren(new Option('Выберите кассу', ''));
    for (const terminal of result.terminals) {
      terminalSelect.add(new Option(label(terminal), terminal.id));
    }
    terminalSelect.value = selectedTerminalId;
    terminalSelect.disabled = result.terminals.length === 0;
    terminalStatus.textContent = !selected
      ? 'Касса филиала не выбрана.'
      : selected.available
        ? 'Касса филиала: ' + label(selected)
        : 'Сохранённая касса «' + selected.name + '» недоступна.' +
          (result.terminals.length ? ' Выберите другую кассу.' : '');
    form.querySelector('[data-picker]').open = !selected?.available;
    terminalSettings.hidden = false;
    updateSaveButton();
  }

  async function check(save) {
    const token = form.elements.token.value.trim();
    fieldset.disabled = true;
    status.textContent = 'Проверяем связь с Эвотором…';
    try {
      const result = save
        ? await api('PUT', '/api/finance/kkm/evotor', { token })
        : await api('POST', '/api/finance/kkm/evotor/check', {});
      if (save) form.querySelector('[data-secret]').open = false;
      status.textContent = result.selectedTerminal?.available
        ? (save ? 'Токен сохранён. Связь подтверждена.' : 'Связь подтверждена')
        : (save ? 'Токен сохранён. ' : '') + (result.devices.length === 1
        ? 'Касса найдена: ' + result.devices[0]
        : 'Найдено касс: ' + result.devices.length + (result.devices.length ? '. ' + result.devices.join(', ') : '.'));
      renderTerminals(result);
    } catch (error) {
      status.textContent = error.message;
      if (error.status === 409) form.querySelector('[data-secret]').open = true;
    } finally {
      form.elements.token.value = '';
      fieldset.disabled = false;
    }
  }
  terminalSelect.onchange = updateSaveButton;
  saveTerminal.onclick = async () => {
    if (fieldset.disabled || saveTerminal.disabled) return;
    const terminalId = terminalSelect.value;
    fieldset.disabled = true;
    status.textContent = 'Сохраняем кассу филиала…';
    try {
      const result = await api('PUT', '/api/finance/kkm/evotor/terminal', { terminalId });
      renderTerminals(result);
      status.textContent = 'Касса филиала сохранена.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      fieldset.disabled = false;
    }
  };
  form.onsubmit = event => { event.preventDefault(); check(true); };
  form.elements.checkConnection.onclick = () => check(false);
  check(false);
  return form;
}
