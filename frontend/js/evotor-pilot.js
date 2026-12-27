'use strict';
const form = document.querySelector('form');
const statusText = form.querySelector('[role=status]');
const rows = document.querySelector('#items');
let terminalCodeKey;
async function restoreTerminalCode() {
  const token = localStorage.getItem('lp_tk');
  if (!token) return;
  try {
    const response = await fetch('/api/finance/kkm/evotor/check', {method:'POST',
      headers:{Authorization:'Bearer ' + token}});
    if (!response.ok) return;
    const {selectedTerminal} = await response.json();
    if (!selectedTerminal?.available) return;
    terminalCodeKey = 'evotor-pilot-code:' + selectedTerminal.id;
    if (!form.elements.code.value) form.elements.code.value = localStorage.getItem(terminalCodeKey) || '';
  } catch { /* The form also accepts the code manually. */ }
}
restoreTerminalCode();
function addRow(kind = 'product') {
  if (rows.children.length >= 10) return;
  const row = document.createElement('fieldset');
  row.innerHTML = '<label>Штрихкод<input name="barcode" inputmode="numeric" pattern="([0-9]{8}|[0-9]{12,14})" required></label><label>Количество<input name="quantity" type="number" min="1" max="20" value="1" required></label><label>Цена, ₽<input name="price" type="number" min="0.01" max="999999.99" step="0.01" required></label><button type="button" aria-label="Убрать позицию">Убрать</button>';
  if (kind === 'service') {
    row.dataset.kind = kind;
    row.querySelector('label').innerHTML = 'Название услуги<input name="serviceName" maxlength="100" required>';
  }
  row.querySelector('button').onclick = () => { row.remove(); };
  rows.append(row);
}
document.querySelector('#import-order').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 4096) throw new Error();
    const {code, barcode, mark, price} = JSON.parse(await file.text());
    if (!/^[0-9A-F]{16}$/.test(code) || !/^\d{13}$/.test(barcode) ||
        typeof mark !== 'string' || !mark.startsWith('01' + barcode.padStart(14, '0') + '21') ||
        !/^\d{1,6}\.\d{2}$/.test(price)) throw new Error();
    rows.replaceChildren();
    addRow();
    const row = rows.firstElementChild;
    row.elements.barcode.value = barcode;
    row.elements.price.value = price;
    row.dataset.mark = mark;
    if (!form.elements.code.value) form.elements.code.value = code;
    statusText.textContent = 'Загружена одна упаковка с маркой. Проверьте цену и нажмите «Подготовить заказ».';
  } catch {
    statusText.textContent = 'Файл заказа не принят.';
  }
};
document.querySelector('#sample').onclick = () => {
  rows.replaceChildren();
  addRow('service');
  const service = rows.lastElementChild.elements;
  service.serviceName.value = 'Тестовая услуга';
  service.price.value = '2.00';
  addRow();
  const product = rows.lastElementChild.elements;
  product.barcode.value = '0628055716297';
  product.price.value = '1.00';
  statusText.textContent = 'Две позиции на 3 ₽. Код маркировки ещё не введён.';
};
document.querySelector('#add').onclick = () => addRow();
document.querySelector('#add-service').onclick = () => addRow('service');
addRow();
form.onsubmit = async event => {
  event.preventDefault();
  const token = localStorage.getItem('lp_tk');
  if (!token) { statusText.textContent = 'Сначала войдите в dev LoyalPro как владелец филиала.'; return; }
  const lines = [...rows.children].map(r => ({
    ...(r.dataset.kind === 'service' ? {kind:'service', name:r.elements.serviceName.value.trim()} :
      {barcode:r.elements.barcode.value.trim(), ...(r.dataset.mark ? {mark:r.dataset.mark} : {})}), quantity: Number(r.elements.quantity.value), price: r.elements.price.value,
  }));
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const response = await fetch('/api/evotor-pilot/prepare', {method:'POST',
      headers:{'Content-Type':'application/json', Authorization:'Bearer ' + token},
      body:JSON.stringify({code:form.elements.code.value.replace(/[\s-]/g,'').toUpperCase(),lines})});
    if (!response.ok) throw new Error((await response.json()).error || 'Заказ не подготовлен.');
    if (terminalCodeKey) localStorage.setItem(terminalCodeKey, form.elements.code.value);
    statusText.textContent = 'Заказ готов. На кассе нажмите «Получить заказ».';
  } catch (error) {statusText.textContent = error.message;} finally {submit.disabled = false;}
};
