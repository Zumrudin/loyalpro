'use strict';

const { db, withTransaction } = require('../../db');
const { StockError } = require('./model');
const separator = ' › ';
const scoped = 'SELECT id, path, archived FROM stock_local_categories WHERE salon_id=$1 ORDER BY path';
const list = salonId => db.any(scoped, [salonId]);
const under = (path, root) => path === root || path.startsWith(root + separator);
const conflict = message => { throw new StockError(message, 409, 'category_conflict'); };

async function save(salonId, id, body) {
  return withTransaction(async client => {
    const query = (sql, params) => client.query(sql, [salonId, ...params]);
    // Serialize hierarchy changes even when this salon has no categories yet.
    await query('SELECT pg_advisory_xact_lock(73492, $1::int)', []);
    const { rows } = await query(scoped + ' FOR UPDATE', []);
    const current = rows.find(row => Number(row.id) === id);
    if (id && !current) throw new StockError('Категория не найдена.', 404);
    if (current && body.expectedPath !== current.path) conflict('Категория изменена. Обновите список.');
    if (current && typeof body.archived === 'boolean') {
      const parent = current.path.split(separator).slice(0, -1).join(separator);
      if (!body.archived && parent && !rows.some(r => r.path === parent && !r.archived))
        conflict('Сначала восстановите родительскую категорию.');
      if (body.archived) {
        if (rows.some(r => !r.archived && r.id !== current.id && under(r.path, current.path)))
          conflict('Сначала архивируйте подкатегории.');
        const active = await query(`SELECT 1 FROM yclients_goods_catalog WHERE salon_id=$1 AND source='loyalpro'
          AND stock_active AND (local_category=$2 OR starts_with(local_category,$2 || ' › ')) LIMIT 1`, [current.path]);
        if (active.rowCount) conflict('Перенесите или архивируйте активные товары категории.');
      }
      return (await query('UPDATE stock_local_categories SET archived=$3 WHERE salon_id=$1 AND id=$2 RETURNING *',
        [id, body.archived])).rows[0];
    }
    if (current?.archived) conflict('Сначала восстановите категорию.');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || /[›\x00-\x1f]/.test(title)) throw new StockError('Введите название без символа › и переносов строки.');
    const parent = body.parentId == null ? null : rows.find(r => Number(r.id) === Number(body.parentId));
    if (body.parentId != null && (!parent || parent.archived)) throw new StockError('Родительская категория недоступна.');
    if (current && parent && under(parent.path, current.path)) conflict('Нельзя перенести категорию внутрь себя.');
    const path = parent ? parent.path + separator + title : title;
    if (/^\d+$/.test(path)) throw new StockError('Добавьте буквы в название корневой категории.');
    const branch = current ? rows.filter(r => under(r.path, current.path)) : [];
    const moved = branch.map(r => path + r.path.slice(current.path.length));
    if ([path, ...moved].some(p => p.length > 200 || p.split(separator).length > 12))
      throw new StockError('Полный путь ограничен 200 символами и 12 уровнями.');
    if (rows.some(r => !branch.includes(r) && under(r.path, path))) conflict('Такой путь уже существует.');
    if (!current) return (await query('INSERT INTO stock_local_categories (salon_id,path) VALUES ($1,$2) RETURNING *', [path])).rows[0];
    if (path === current.path) return current;
    // Keep the text category used by old clients. Never rewrite mirrored goods.
    const occupied = await query(`SELECT 1 FROM yclients_goods_catalog WHERE salon_id=$1 AND source='loyalpro'
      AND (local_category=$2 OR starts_with(local_category,$2 || ' › ')) LIMIT 1`, [path]);
    if (occupied.rowCount) conflict('В новом разделе уже есть товары.');
    await query(`UPDATE stock_local_categories SET path=$3 || substr(path,length($2)+1)
      WHERE salon_id=$1 AND (path=$2 OR starts_with(path,$2 || ' › '))`, [current.path, path]);
    await query(`UPDATE yclients_goods_catalog SET local_category=$3 || substr(local_category,length($2)+1), updated_at=now()
      WHERE salon_id=$1 AND source='loyalpro' AND (local_category=$2 OR starts_with(local_category,$2 || ' › '))`, [current.path, path]);
    return { ...current, path };
  });
}
module.exports = { list, save };
