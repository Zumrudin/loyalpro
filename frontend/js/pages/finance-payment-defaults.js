async function finPaymentDefaultsOpen(accounts) {
  const { dialog, content } = finCashboxesDialog('Способы оплаты по умолчанию');
  content.textContent = 'Загрузка…';
  try {
    const { settings } = await api('GET','/api/finance/payment-defaults');
    if (!dialog.open) return;
    const groups = [['visit','Оплата визита',['cash','card','other']],['sale','Оплата продажи',['cash','card']]];
    const field = (type, method) => {
      const rule = settings?.[type]?.[method];
      const boxes = accounts.filter(box => box.active && box.method === method && (type !== 'visit' || box.id > 0));
      const options = '<option value="">По умолчанию не задана</option>' + boxes.map(box =>
        `<option value="${box.id}" ${box.id === rule?.accountId ? 'selected' : ''}>${finEsc(box.title)}</option>`).join('');
      return `<label><span><input type="checkbox" name="${type}_${method}_enabled" ${rule?.enabled !== false ? 'checked' : ''}> ${FIN_METHOD[method]}</span>
        <select aria-label="${FIN_METHOD[method]}" name="${type}_${method}_id">${options}</select></label>`;
    };
    content.innerHTML = `<form class="fin-cashboxes-form">${groups.map(([type,title,methods]) =>
      `<fieldset><legend>${title}</legend>${methods.map(method => field(type,method)).join('')}</fieldset>`).join('')}
      <p role="alert"></p><button class="btn btn-pri" type="submit">Сохранить</button></form>`;
    const form = content.querySelector('form');
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      const body = Object.fromEntries(groups.map(([type,,methods]) => [type,Object.fromEntries(methods.map(method => [method,{
        enabled: form.elements[`${type}_${method}_enabled`].checked,
        accountId: form.elements[`${type}_${method}_id`].value || null,
      }]))]));
      try { await api('PUT','/api/finance/payment-defaults',body); dialog.close(); notify('Настройки оплаты сохранены.','ok'); }
      catch (error) { form.querySelector('[role=alert]').textContent = error.message; }
      finally { button.disabled = false; }
    };
  } catch (error) { content.textContent = error.message; }
}
