async function finReceiptSettings(panel) {
  const current = await api('GET', '/api/finance/receipts/settings');
  if (panel.hidden) return;
  panel.innerHTML =
    '<form class="fin-filter-form"><h2>Нефискальный чек</h2><label>Размер бумаги <select name="format"><option value="a4">А4</option><option value="80mm">80 мм</option><option value="58mm">58 мм</option></select></label><p><label><input type="checkbox" name="client"> Печатать имя клиента</label> <label><input type="checkbox" name="contact"> Телефон и почта</label> <label><input type="checkbox" name="comment"> Комментарий документа</label> <label><input type="checkbox" name="vat"> НДС при наличии ставки</label></p><label>Реквизиты организации <textarea name="organization" maxlength="800"></textarea></label><p><label>Дополнительная информация <textarea name="additional" maxlength="800"></textarea></label></p><button class="btn btn-sec">Сохранить</button></form>';
  const form = panel.querySelector('form');
  for (const key of ['format', 'organization', 'additional']) form.elements[key].value = current[key];
  for (const key of ['client', 'contact', 'comment', 'vat']) form.elements[key].checked = !!current[key];
  if (typeof ME !== 'undefined' && ME?.role !== 'owner') for (const el of form.elements) el.disabled = true;
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('PUT', '/api/finance/receipts/settings', {
        format: form.elements.format.value,
        organization: form.elements.organization.value,
        additional: form.elements.additional.value,
        client: form.elements.client.checked,
        contact: form.elements.contact.checked,
        comment: form.elements.comment.checked,
        vat: form.elements.vat.checked,
      });
      notify('Шаблон сохранён');
    } catch (error) {
      notify(error.message, 'err');
    }
  };
}
async function finReceiptDownload(kind, id) {
  try {
    const response = await fetch('/api/finance/receipts/' + kind + '/' + encodeURIComponent(id) + '.pdf', {
      headers: { Authorization: 'Bearer ' + TOKEN },
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Не удалось скачать чек');
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = 'receipt-' + kind + '-' + id + '.pdf';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (error) {
    notify(error.message, 'err');
  }
}
document.addEventListener('click', (e) => {
  const button = e.target.closest?.('[data-fin-receipt-sale]');
  if (button) finReceiptDownload('sale', button.dataset.finReceiptSale);
});
