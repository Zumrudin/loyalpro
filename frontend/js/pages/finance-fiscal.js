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
  } else panel.append('ККМ для этого филиала не подключена.');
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
