'use strict';

const m = require('./model');
const catalog = require('../service-catalog');

const cents = value => Math.round(Number(value) * 100);
const denied = message => m.fail(message, 403, 'appointment_forbidden');

function checkDiscount(line, previous) {
  const quantity = Number(previous?.amount) || 1;
  const previousGross = previous
    ? cents(previous.cost_per_unit ?? Number(previous.first_cost ?? previous.cost) / quantity) * quantity
    : 0;
  const previousTotal = cents(previous?.cost ?? 0);
  const gross = cents(line.gross);
  const rate = previous?.discount != null ? Number(previous.discount)
    : previousGross > 0 ? 100 * (1 - previousTotal / previousGross) : 0;
  const expected = previous && gross === previousGross ? previousTotal : Math.round(gross * (100 - rate) / 100);
  if (cents(line.total) !== expected ||
      (line.mode === 'discount' && line.discount !== Math.round(rate * 100) / 100)) {
    denied('Нет права изменять скидку.');
  }
}

function checkCreate(draft, access, rows) {
  if (!access) return;
  if (!access.editComposition) denied('Нет права изменять состав записи.');
  for (const line of draft.lines || []) {
    if (!access.editPrice) {
      const row = rows?.find(s => Number(s.id) === line.serviceId);
      const info = row && catalog.journalService(row);
      const price = info?.staffDetails.find(s => s.id === draft.staffId)?.priceMin ?? info?.priceMin;
      if (price == null || cents(line.unitPrice) !== cents(price)) denied('Нет права изменять стоимость услуги.');
    }
    if (!access.editDiscount) checkDiscount(line, null);
  }
}

function checkEdit(lines, existing, access, defaultPrice) {
  if (!access) return;
  const old = new Map(existing.map(s => [Number(s.id), s]));
  if (!access.editComposition && (lines.length !== existing.length ||
      lines.some((line, index) => line.serviceId !== Number(existing[index].id) || line.quantity !== (Number(existing[index].amount) || 1)))) {
    denied('Нет права изменять состав записи.');
  }
  for (const line of lines) {
    const previous = old.get(line.serviceId);
    if (!access.editPrice) {
      const price = previous ? previous.cost_per_unit ?? Number(previous.first_cost ?? previous.cost) / (Number(previous.amount) || 1)
        : defaultPrice(line.serviceId);
      if (price == null || cents(line.unitPrice) !== cents(price)) denied('Нет права изменять стоимость услуги.');
    }
    if (!access.editDiscount) checkDiscount(line, previous);
  }
}

module.exports = { checkCreate, checkEdit };
