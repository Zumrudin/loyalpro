'use strict';

const router = require('express').Router();
const fs = require('node:fs/promises');
const path = require('node:path');
const { db } = require('../db');
const { localPaymentOptions } = require('../services/journal/payments-local');
const stock = require('../services/stock/documents');
const defaults = {
  format: 'a4',
  client: false,
  contact: false,
  comment: false,
  vat: false,
  organization: '',
  additional: '',
};
const failure = (status, message) => Object.assign(new Error(message), { receiptStatus: status });
function settings(body) {
  if (
    !body ||
    !['a4', '58mm', '80mm'].includes(body.format) ||
    typeof body.client !== 'boolean' ||
    typeof body.organization !== 'string' ||
    body.organization.length > 800 ||
    typeof body.additional !== 'string' ||
    body.additional.length > 800
  )
    throw failure(400, 'Проверьте параметры чека.');
  for (const key of ['contact', 'comment', 'vat'])
    if (body[key] !== undefined && typeof body[key] !== 'boolean')
      throw failure(400, 'Некорректные поля чека.');
  return {
    format: body.format,
    client: body.client,
    contact: !!body.contact,
    comment: !!body.comment,
    vat: !!body.vat,
    organization: body.organization.trim(),
    additional: body.additional.trim(),
  };
}
async function readSettings(salonId) {
  const row = await db.oneOrNone('SELECT settings FROM finance_receipt_settings WHERE salon_id=$1', [
    salonId,
  ]);
  return row ? settings(row.settings) : defaults;
}
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    const status = e.receiptStatus || (e.status === 404 ? 404 : 500);
    res
      .status(status)
      .json({
        error: e.receiptStatus
          ? e.message
          : status === 404
            ? 'Документ не найден.'
            : 'Не удалось сформировать чек.',
      });
  }
};
router.get(
  '/receipts/settings',
  wrap(async (req, res) => res.json(await readSettings(req.user.salonId))),
);
router.put(
  '/receipts/settings',
  wrap(async (req, res) => {
    if (req.user.role !== 'owner') throw failure(403, 'Настройки изменяет владелец.');
    const input = settings(req.body);
    await db.query(
      'INSERT INTO finance_receipt_settings(salon_id,settings) VALUES($1,$2::jsonb) ON CONFLICT(salon_id) DO UPDATE SET settings=EXCLUDED.settings',
      [req.user.salonId, JSON.stringify(input)],
    );
    res.json(input);
  }),
);
async function receiptData(salonId, kind, id, options) {
  let items,
    total,
    clientName,
    contact = {},
    comment;
  if (kind === 'visit') {
    const v = await localPaymentOptions(salonId, id);
    if (
      v.due !== 0 ||
      !v.summary?.paidConfirmed ||
      v.summary.paidQueued ||
      v.pending?.length ||
      v.payments?.some((t) => t.status !== 'confirmed')
    )
      throw failure(409, 'Чек доступен после подтверждения полной оплаты.');
    let source = {};
    if (id > 0 && (options.contact || options.comment || options.vat)) {
      source =
        (
          await db.oneOrNone(
            'SELECT raw_payload FROM records WHERE salon_id=$1 AND yclients_record_id=$2 ORDER BY id DESC LIMIT 1',
            [salonId, id],
          )
        )?.raw_payload || {};
      contact = source.client || {};
      comment = source.comment;
    }
    items = v.items.map((i, n) => ({
      title: i.title,
      amount: i.total,
      quantity: i.quantity,
      price: i.unitPrice,
      discount: i.discount,
      vat: options.vat && source.services?.[n]?.title === i.title ? source.services[n].vat_percent : null,
    }));
    total = v.summary.total;
    clientName = v.clientName;
  } else {
    const d = await stock.detail(salonId, id);
    if (d.kind !== 'sale' || d.status !== 'posted' || d.paymentStatus !== 'paid')
      throw failure(409, 'Чек доступен для оплаченной продажи.');
    items = d.lines
      .filter((i) => !i.deleted_at)
      .map((i) => ({
        title: i.title,
        amount: Number(i.cost),
        quantity: Math.abs(Number(i.qty)),
        price: Number(i.cost_per_unit),
      }));
    for (const pass of d.abonements || []) {
      items.push({title:pass.title, amount:Number(pass.cost), quantity:1, price:Number(pass.cost)});
    }
    total = Number(d.total_cost);
    comment = d.comment;
    if ((options.client || options.contact) && d.client_id) {
      contact =
        (await db.oneOrNone(
          "SELECT name,phone,to_jsonb(c)->>'email' AS email FROM clients c WHERE salon_id=$1 AND id=$2",
          [salonId, d.client_id],
        )) || {};
      clientName = contact.name;
    }
  }
  if (
    !items.length ||
    items.length > 1000 ||
    items.some((i) => !Number.isFinite(i.amount) || i.amount < 0) ||
    items.reduce((sum, i) => sum + Math.round(i.amount * 100), 0) !== Math.round(total * 100)
  )
    throw failure(409, 'Состав документа расходится с его итогом.');
  const meta = [['Документ', (kind === 'sale' ? 'Продажа №' : 'Визит №') + id]];
  if (options.client && clientName) meta.push(['Клиент', clientName]);
  if (options.contact && contact.phone) meta.push(['Телефон', String(contact.phone)]);
  if (options.contact && contact.email) meta.push(['Почта', String(contact.email)]);
  if (options.comment && comment) meta.push(['Комментарий', String(comment).slice(0, 2000)]);
  return {
    title: 'Нефискальный чек',
    header: options.organization ? [options.organization] : [],
    meta,
    items: items.map((i) => ({
      name: String(i.title || 'Позиция').slice(0, 400),
      qty: i.quantity,
      price: i.price ?? i.amount / i.quantity,
      discount: i.discount || 0,
      lineTotal: i.amount,
      vat: i.vat,
    })),
    footer: options.additional ? [options.additional] : [],
  };
}
router.get(
  '/receipts/:kind/:id.pdf',
  wrap(async (req, res) => {
    const { kind, id } = req.params;
    if (
      !['sale', 'visit'].includes(kind) ||
      !/^-?[1-9]\d{0,14}$/.test(id) ||
      (kind === 'sale' && Number(id) < 0)
    )
      throw failure(400, 'Некорректный документ.');
    const cfg = await readSettings(req.user.salonId);
    const data = await receiptData(req.user.salonId, kind, Number(id), cfg);
    const font = await fs.readFile(path.join(__dirname, '../assets/fonts/PTSans-Regular.ttf'));
    const { renderReceiptPdf } = require('../services/finance-receipt-pdf');
    const bytes = await renderReceiptPdf(data, font, { format: cfg.format });
    res
      .set('Content-Type', 'application/pdf')
      .set('Content-Disposition', `attachment; filename="receipt-${kind}-${id}.pdf"`)
      .send(Buffer.from(bytes));
  }),
);
module.exports = router;
module.exports._test = { settings, receiptData };
