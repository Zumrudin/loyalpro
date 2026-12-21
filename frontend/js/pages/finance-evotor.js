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
