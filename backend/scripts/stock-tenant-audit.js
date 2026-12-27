'use strict';
// По умолчанию только чтение; VALIDATE разрешён отдельно и только на loyalpro_test.
const PAIRS = [
  { table: 'stock_documents', column: 'storage_id', parent: 'stock_storages', constraint: 'fk_stock_documents_storage_salon' },
  { table: 'stock_documents', column: 'to_storage_id', parent: 'stock_storages', constraint: 'fk_stock_documents_to_storage_salon' },
  { table: 'stock_documents', column: 'supplier_id', parent: 'stock_suppliers', constraint: 'fk_stock_documents_supplier_salon' },
  { table: 'stock_movements', column: 'document_id', parent: 'stock_documents', constraint: 'fk_stock_movements_document_salon' },
  { table: 'stock_movements', column: 'storage_id', parent: 'stock_storages', constraint: 'fk_stock_movements_storage_salon' },
  { table: 'stock_movements', column: 'good_row_id', parent: 'yclients_goods_catalog', constraint: 'fk_stock_movements_good_salon' },
];
async function audit(q, { validate = false } = {}) {
  try {
    await q(`BEGIN ISOLATION LEVEL REPEATABLE READ${validate ? '' : ' READ ONLY'}`);
    const { rows: [database] } = await q('SELECT current_database() AS name');
    if (database.name !== 'loyalpro_test') throw new Error('Разрешена только БД loyalpro_test');
    await q("SET LOCAL TIME ZONE 'Europe/Moscow'");
    await q("SET LOCAL lock_timeout = '5s'");
    await q("SET LOCAL statement_timeout = '60s'");
    const { rows: salons } = await q('SELECT id FROM salons ORDER BY id');
    const counts = Object.fromEntries(PAIRS.map(p => [p.constraint, 0]));
    for (const { id: salonId } of salons) for (const p of PAIRS) {
      // Связь намеренно по id: равенство салонов в JOIN скрыло бы искомое нарушение.
      // LEFT JOIN учитывает также отсутствующего родителя, мешающего VALIDATE.
      const { rows: [row] } = await q(`SELECT count(*)::int AS mismatches
        FROM ${p.table} c LEFT JOIN ${p.parent} p ON p.id = c.${p.column}
        WHERE c.salon_id = $1 AND c.${p.column} IS NOT NULL
          AND p.salon_id IS DISTINCT FROM c.salon_id`, [salonId]);
      counts[p.constraint] += row.mismatches;
    }
    if (validate) {
      if (Object.values(counts).some(n => n !== 0)) throw new Error('VALIDATE запрещён: обнаружены нарушения');
      // Только фиксированные имена из PAIRS; сбой любого FK откатывает весь VALIDATE.
      for (const p of PAIRS) await q(`ALTER TABLE ${p.table} VALIDATE CONSTRAINT ${p.constraint}`);
    }
    await q('COMMIT');
    return { database: database.name, counts, validated: validate };
  } catch (e) {
    await q('ROLLBACK').catch(() => {});
    throw e;
  }
}
async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--validate')) throw new Error('Допустим только --validate');
  require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
  // Проверка до подключения исключает случайное обращение к другой БД из окружения.
  if (!process.env.DATABASE_URL || new URL(process.env.DATABASE_URL).pathname !== '/loyalpro_test') {
    throw new Error('Требуется DATABASE_URL для loyalpro_test');
  }
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    console.log(JSON.stringify(await audit(client.query.bind(client), { validate: args.includes('--validate') }), null, 2));
  } finally { await client.end(); }
}
if (require.main === module) main().catch(() => {
  // Ошибка драйвера может содержать строку подключения или значения строк.
  console.error('Аудит не завершён: проверьте доступ к loyalpro_test, наличие миграции и нарушения связей.');
  process.exitCode = 1;
});
module.exports = { audit, PAIRS };
