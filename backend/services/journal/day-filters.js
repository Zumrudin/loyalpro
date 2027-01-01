'use strict';

const { PASS_REVERSAL } = require('../finance-read');

const daily = `f.kind NOT IN ('manual_expense','other_expense')
    AND NOT EXISTS (SELECT 1 FROM stock_documents d
    WHERE d.salon_id=f.salon_id AND d.id=f.stock_document_id AND d.kind NOT IN ('sale','return'))`;

// Both the aggregate and the ledger must select the same signed movements.
function filters(prefix, refund) {
  const receipt = `NOT (${refund}) AND ${prefix}status='confirmed' AND ${prefix}method`;
  return {
    total: `${receipt} IN ('cash','card','other')`,
    cash: `${receipt}='cash'`,
    cashless: `${receipt}='card'`,
    otherAmount: `${receipt}='other'`,
    goodsAmount: `${prefix}status='confirmed' AND ${prefix}kind='goods_sale' AND ${prefix}method<>'bonus'`,
    abonementRefunds: refund,
  };
}

module.exports = { daily, aggregate: filters('', 'pass_refund'), operations: filters('f.', PASS_REVERSAL) };
