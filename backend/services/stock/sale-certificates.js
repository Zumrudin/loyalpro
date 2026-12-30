'use strict';

const { createHash } = require('node:crypto');
const certificates = require('../certificates');
const m = require('./model');

// One checkout, one transaction. Each certificate keeps its own refundable payment.
function prepare(body) {
  const { certificates: entries, payments, requestId } = body;
  if (!Array.isArray(entries) || !entries.length || entries.length > 50 ||
      entries.some(e => !Number.isSafeInteger(e?.typeId) || e.typeId <= 0 ||
        !Number.isSafeInteger(e.expectedPrice) || e.expectedPrice < 1 || e.expectedPrice > 10000000 ||
        typeof e.code !== 'string' || !/^[A-Z0-9]{6,32}$/.test(e.code))) {
    m.fail('Проверьте типы, суммы и коды сертификатов. За раз можно продать до 50 сертификатов.');
  }
  if (new Set(entries.map(e => e.code)).size !== entries.length) m.fail('Коды сертификатов должны различаться.');
  if ((body.lines != null && !Array.isArray(body.lines)) || (body.abonements != null && !Array.isArray(body.abonements)))
    m.fail('Проверьте состав продажи.');
  if (body.unpaid || body.gift || !Array.isArray(payments) || payments.length !== 1 ||
      !['cash','card'].includes(payments[0]?.method) || !Number.isFinite(payments[0].amount) || m.kop(payments[0].amount) / 100 !== payments[0].amount)
    m.fail('Продажу с сертификатами нужно полностью оплатить одним способом.');
  const { method, amount } = payments[0];
  const rest = m.kop(amount) - entries.reduce((sum,e) => sum + e.expectedPrice * 100, 0);
  const mixed = Boolean(body.lines?.length || body.abonements?.length);
  if (!Number.isSafeInteger(rest) || (mixed ? rest <= 0 : rest !== 0)) m.fail('Проверьте итог продажи сертификатов.');
  const hash = createHash('sha256').update(JSON.stringify([entries, mixed, method, m.kop(amount)])).digest('hex');
  const stockBody = { ...body, payments: [{method,amount:rest / 100}] };
  delete stockBody.certificates;

  async function issue(q, salonId, userId, access, document) {
    const issued = [];
    for (const [index, entry] of entries.entries()) {
      // Stable child request IDs allow safe retries of the entire basket.
      const key = index === 0 ? requestId : createHash('sha256').update(requestId.toLowerCase() + ':' + index)
        .digest('hex').slice(0,32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
      const { item } = await certificates.sell({query:q}, salonId, userId, {
        requestId:key, typeId:entry.typeId, code:entry.code, nominal:entry.nominal,
        buyerClientId:document?.client_id ?? body.clientId, staffId:body.masterStaffYcId,
        storageId:body.storageId, method, soldAt:access.canBackdate ? body.docDate : undefined,
        canBackdate:access.canBackdate, allowReveal:access.revealCertificateCode,
      }, hash);
      if (item.price !== entry.expectedPrice) m.fail('Цена сертификата изменилась. Откройте продажу заново.', 409);
      issued.push({id:item.id,title:item.title,code:item.code,price:item.price});
    }
    return { paymentStatus:'paid', outstandingAmount:0, ...document, certificates:issued, checkoutTotal:amount };
  }
  return { mixed, hash, stockBody, issue };
}
module.exports = { prepare };
