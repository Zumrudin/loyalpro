'use strict';

const { randomInt } = require('node:crypto');

const generate = () => String(randomInt(100000, 1000000));

async function reserved(c, salon, numbers) {
  const { rows } = await c.query(`SELECT reserved_number AS number FROM stock_sale_abonements
    WHERE salon_id=$1 AND reserved_number=ANY($2::text[])
    UNION ALL SELECT normalized_code AS number FROM appointment_goods_codes
    WHERE salon_id=$1 AND kind='abonement' AND normalized_code=ANY($2::text[])`, [salon,numbers]);
  return new Set(rows.map(row => row.number));
}

// Preview only. The sale transaction rechecks the number under the shared lock.
async function suggest(c, salon, {count, exclude = []}) {
  if (!Number.isInteger(count) || count < 1 || count > 100 || !Array.isArray(exclude) ||
      exclude.length > 100 || exclude.some(n=>typeof n !== 'string' || !/^\d{6}$/.test(n)))
    throw Object.assign(new Error('Проверьте количество и коды абонементов.'), {status:400});
  const seen = new Set(exclude);
  const codes = [];
  for (let attempt=0; attempt<10; attempt++) {
    const candidates = [];
    for (let i=0; i<(count-codes.length)*2+4; i++) {
      const code = generate();
      if (!seen.has(code)) candidates.push(code);
      seen.add(code);
    }
    const used = await reserved(c,salon,candidates);
    const issued = await c.query('SELECT number FROM abonement_passes WHERE salon_id=$1 AND number=ANY($2::text[])',[salon,candidates]);
    for (const row of issued.rows) used.add(row.number);
    for (const code of candidates) {
      if (!used.has(code)) codes.push(code);
      if (codes.length === count) return {codes};
    }
  }
  throw Object.assign(new Error('Нет свободного кода. Повторите генерацию.'), {status:409});
}

module.exports = {generate, reserved, suggest};
