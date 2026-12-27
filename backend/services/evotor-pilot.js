'use strict';

const { createHash, randomUUID } = require('node:crypto');
const evotor = require('./evotor-connection');
const { FinanceInputError } = require('./finance-manual');

// Dev pilot only. Restarting the process discards every unclaimed or pending draft.
const orders = new Map();
const ttl = 10 * 60 * 1000;

function purge() {
  for (const [salonId, order] of orders) {
    if (order.expiresAt <= Date.now()) orders.delete(salonId);
  }
}

async function prepare(salonId, body) {
  const { code, lines } = body || {};
  if (typeof code !== 'string' || !/^[0-9A-F]{16}$/.test(code))
    throw new FinanceInputError('Введите код с экрана выбранного Эвотора.');
  if (!Array.isArray(lines) || !lines.length || lines.length > 10)
    throw new FinanceInputError('Добавьте от одной до десяти позиций.');
  const seen = new Set();
  const items = lines.map(line => {
    const { barcode, quantity, price } = line || {};
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20 ||
        typeof price !== 'string' || !/^\d{1,6}(?:\.\d{1,2})?$/.test(price) || Number(price) <= 0)
      throw new FinanceInputError('Проверьте количество и цену позиции.');
    if (line.kind === 'service') {
      const name = typeof line.name === 'string' ? line.name.trim() : '';
      if (!name || name.length > 100 || /[\x00-\x1f]/.test(name) ||
          line.mark !== undefined || barcode !== undefined)
        throw new FinanceInputError('Проверьте название услуги. Марка указывается только у товара.');
      return { kind:'service', name, quantity, price };
    }
    if ((line.kind !== undefined && line.kind !== 'product') || typeof barcode !== 'string' ||
        !/^(?:\d{8}|\d{12,14})$/.test(barcode) || seen.has(barcode))
      throw new FinanceInputError('Проверьте штрихкод товара. Одинаковые товары объедините в строку.');
    seen.add(barcode);
    if (line.mark !== undefined) {
      const mark = line.mark;
      if (quantity !== 1 || typeof mark !== 'string' || mark.length > 200 ||
          !/^01[0-9]{14}21[!-~]{1,20}\x1d91[!-~]{4}\x1d92[!-~]+$/.test(mark) ||
          mark.slice(2, 16) !== barcode.padStart(14, '0'))
        throw new FinanceInputError('Для пробы нужна одна упаковка с полной маркой этого GTIN.');
      return { barcode, quantity, price, mark };
    }
    return { barcode, quantity, price };
  });
  const { selectedTerminal } = await evotor.check(salonId);
  if (!selectedTerminal?.available) throw new FinanceInputError('Сначала сохраните доступную кассу филиала.', 409);
  purge();
  for (const [ownerId, order] of orders) {
    if (order.code !== code) continue;
    if (ownerId === salonId && order.deviceId === selectedTerminal.id && JSON.stringify(order.items) === JSON.stringify(items))
      return { id: order.id };
    throw new FinanceInputError('Этот код уже использован. Обновите код на терминале.', 409);
  }
  const id = randomUUID();
  orders.set(salonId, { id, code, items, deviceId: selectedTerminal.id, deviceName: selectedTerminal.name, expiresAt: Date.now() + ttl });
  return { id };
}

async function receive(secret, terminalId, markProtocol) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{32}$/.test(secret)) throw new FinanceInputError('Заказ не найден.', 404);
  const code = createHash('sha256').update(secret).digest('hex').slice(0, 16).toUpperCase();
  purge();
  for (const [salonId, order] of orders) {
    if (order.code !== code) continue;
    if (typeof terminalId !== 'string' || terminalId.toLowerCase() !== order.deviceId.toLowerCase())
      throw new FinanceInputError('Получите заказ через выбранный Эвотор с настроенным проксированием.', 403);
    const { selectedTerminal } = await evotor.check(salonId);
    if (!selectedTerminal?.available || selectedTerminal.id !== order.deviceId || orders.get(salonId) !== order || Date.now() >= order.expiresAt)
      throw new FinanceInputError('Привязка или заказ изменились. Подготовьте новый заказ.', 409);
    if (order.items.some(item => item.kind === 'service') && markProtocol !== 2)
      throw new FinanceInputError('Для услуг обновите приложение на кассе до версии 0.4.', 409);
    if (order.items.some(item => item.mark) && ![1, 2].includes(markProtocol))
      throw new FinanceInputError('Обновите приложение на кассе для получения марки.', 409);
    return { id: order.id, terminal: selectedTerminal.name, items: order.items, expiresAt: order.expiresAt };
  }
  throw new FinanceInputError('Для этого кода нет действующего заказа.', 404);
}

module.exports = { prepare, receive };
