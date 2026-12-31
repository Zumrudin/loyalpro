'use strict';

const { db } = require('../db');
const stock = require('./stock/documents');
const { FinanceInputError, positiveId } = require('./finance-manual');
const { isCalendarDate } = require('../utils/period');
const unavailable = (message) => {
  throw new FinanceInputError(message, 409, 'receipt_unavailable');
};
const cents = (n) => Math.round(Number(n) * 100);
const types = { sale: 0, refund: 1, correction: 2 };
async function fiscalReceipt(user, action, body, cfg) {
  const id = positiveId(body.documentId);
  const doc = await stock.detail(user.salonId, id);
  const isReturn = action === 'refund';
  if (
    doc.origin !== 'loyalpro' ||
    doc.status !== 'posted' ||
    doc.kind !== (isReturn ? 'return' : 'sale') ||
    (!isReturn && doc.paymentStatus !== 'paid')
  )
    unavailable('Выберите проведённый локальный документ с подтверждённой оплатой.');
  if (
    !isCalendarDate(cfg.receiptsFrom || '') ||
    new Date(doc.doc_date) < new Date(cfg.receiptsFrom + 'T00:00:00+03:00')
  )
    unavailable('Документ предшествует началу фискализации в LoyalPro.');
  if (!Number.isInteger(cfg.taxVariant) || cfg.taxVariant < 0 || cfg.taxVariant > 5)
    unavailable('Не настроена система налогообложения кассы.');
  if (doc.abonements?.length) unavailable('ККМ-Сервер в LoyalPro пока поддерживает фискальные чеки только для товаров. В документе есть абонемент.');
  const lines = doc.lines.filter((l) => !l.deleted_at);
  if (!lines.length || lines.length > 100) unavailable('Проверьте состав документа.');
  const registers = lines.map((l) => {
    // A configured catalogue entry is an explicit choice of VAT for ordinary, unmarked goods.
    const vat = cfg.goodsVat?.[l.good_row_id];
    if (![-1, 0, 5, 7, 10, 20, 22].includes(vat))
      unavailable('Для товара отсутствует настройка ставки НДС обычного товара.');
    const quantity = Math.abs(Number(l.qty)),
      price = Number(l.cost_per_unit),
      amount = Number(l.cost);
    if (
      !quantity ||
      !Number.isFinite(price) ||
      price < 0 ||
      !Number.isFinite(amount) ||
      amount < 0 ||
      !l.title
    )
      unavailable('В строке документа отсутствуют фискальные данные.');
    return {
      Register: {
        Name: l.title.slice(0, 128),
        Quantity: quantity,
        Price: price,
        Amount: amount,
        Tax: vat,
        SignMethodCalculation: 4,
        SignCalculationObject: 1,
      },
    };
  });
  const pays = isReturn
    ? await db.any(
        `SELECT o.method,abs(o.amount) AS amount,o.status FROM finance_refunds r
    JOIN finance_operations o ON o.salon_id=r.salon_id AND o.id=r.operation_id
    WHERE r.salon_id=$1 AND r.return_document_id=$2`,
        [user.salonId, id],
      )
    : doc.payments;
  let cash = 0,
    card = 0;
  for (const p of pays || []) {
    if (p.status === 'cancelled') continue;
    if (p.status !== 'confirmed' || !['cash', 'card'].includes(p.method) || cents(p.amount) <= 0)
      unavailable('Не подтверждён состав оплат.');
    if (p.method === 'cash') cash += cents(p.amount);
    else card += cents(p.amount);
  }
  if (
    (!cash && !card) ||
    cash + card !== cents(doc.total_cost) ||
    cash + card !== registers.reduce((n, r) => n + cents(r.Register.Amount), 0)
  )
    unavailable('Итоги документа, позиций и оплат расходятся.');
  const payload = {
    IsFiscalCheck: true,
    NotPrint: false,
    TypeCheck: types[action],
    TaxVariant: cfg.taxVariant,
    CheckStrings: registers,
    Cash: cash / 100,
    ElectronicPayment: card / 100,
  };
  if (action === 'correction') {
    if (
      typeof body.reason !== 'string' ||
      !body.reason.trim() ||
      body.reason.length > 128 ||
      !isCalendarDate(body.baseDate || '') ||
      typeof body.baseNumber !== 'string' ||
      !body.baseNumber.trim() ||
      body.baseNumber.length > 64 ||
      ![0, 1].includes(body.correctionType)
    )
      unavailable('Укажите основание, дату, номер и тип коррекции.');
    Object.assign(payload, {
      CorrectionType: body.correctionType,
      CorrectionBaseDate: body.baseDate + 'T00:00:00',
      CorrectionBaseNumber: body.baseNumber,
      CorrectionBaseName: body.reason,
    });
  }
  return { payload, documentId: id, updatedAt: doc.updated_at };
}
module.exports = { fiscalReceipt };
