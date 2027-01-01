'use strict';

const { withTransaction } = require('../../db');
const { lockSalon } = require('./sessions');
const { positiveId, fail } = require('./model');
const { getReference } = require('./reference-cache');

const kinds = ['staff', 'resources', 'accounts', 'services'];
function title(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 150) fail('Проверьте название.');
  return value.trim();
}
function nextId(rows) {
  const max = rows.reduce((id, row) => Math.max(id, Number(row.id) || 0), 0);
  if (!Number.isSafeInteger(max) || max >= 2147483647) fail('Нет доступных идентификаторов.', 409);
  return max + 1;
}

// Do not expose historical reference payloads (including staff contact fields).
function present(kind, row) {
  const { id, title, name, specialization, fired, type_slug, instances, resources } = row;
  if (kind === 'staff') return { id, name, specialization, fired: !!fired };
  if (kind === 'resources') return { id, title, instances: (instances || []).map(i => ({ id: i.id, title: i.title })) };
  if (kind === 'services') return { id, resources: resources || [] };
  return { id, title, type_slug };
}
async function list(salonId) {
  return Object.fromEntries(await Promise.all(kinds.map(async kind => {
    const rows = await getReference(salonId, kind);
    return [kind, (rows || []).map(row => present(kind, row))];
  })));
}
async function save(salonId, kind, body) {
  if (!kinds.includes(kind) || !body || typeof body !== 'object') fail('Проверьте справочник.');
  return withTransaction(async client => {
    await lockSalon(client, salonId);
    const q = client.query.bind(client);
    const read = async key => (await q('SELECT payload FROM journal_reference_cache WHERE salon_id=$1 AND kind=$2 FOR UPDATE',
      [salonId, key])).rows[0]?.payload || [];
    const rows = await read(kind);
    let id = body.id == null ? null : positiveId(body.id);
    let row = rows.find(r => Number(r.id) === id);
    if (kind === 'services') {
      const service = (await q(`SELECT c.id,c.yclients_id FROM service_catalog c JOIN salons s ON s.id=c.salon_id
        WHERE c.salon_id=$1 AND c.id=$2 AND c.active AND (c.yclients_id IS NULL OR c.yclients_company_id=s.yclients_company_id
          OR (s.yclients_company_id IS NULL AND NOT EXISTS (SELECT 1 FROM service_catalog other
            WHERE other.salon_id=c.salon_id AND other.yclients_id=c.yclients_id AND other.id<>c.id))) FOR SHARE OF c`,
        [salonId, positiveId(body.catalogId)])).rows[0];
      if (!service) fail('Услуга не найдена.', 404);
      id = Number(service.yclients_id) || -Number(service.id);
      row = rows.find(r => Number(r.id) === id);
      const groups = await read('resources');
      if (!Array.isArray(body.resources) || !body.resources.every(g => groups.some(r => Number(r.id) === g))) {
        fail('Проверьте оборудование.');
      }
      if (!row) rows.push(row = { id });
      row.resources = [...new Set(body.resources)];
    } else {
      if (id && !row) fail('Элемент не найден.', 404);
      if (!row) {
        const members = kind === 'staff' ? (await q('SELECT yclients_staff_id AS id FROM staff_members WHERE salon_id=$1', [salonId])).rows : [];
        id = nextId([...rows, ...members]);
        rows.push(row = { id });
      }
      if (kind === 'staff') {
        row.name = title(body.name);
        row.specialization = body.specialization ? title(body.specialization) : '';
        if (typeof body.active !== 'boolean') fail('Укажите активность сотрудника.');
        row.fired = !body.active;
        // The legacy column holds the stable journal key, generated locally.
        await q(`INSERT INTO staff_members(salon_id,yclients_staff_id,name,specialization,is_active)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(salon_id,yclients_staff_id) DO UPDATE SET
          name=EXCLUDED.name,specialization=EXCLUDED.specialization,is_active=EXCLUDED.is_active`,
        [salonId, id, row.name, row.specialization, body.active]);
      } else if (kind === 'resources') {
        row.title = title(body.title);
        row.instances ||= [];
        if (body.instanceTitle) {
          const instance = body.instanceId == null ? null : row.instances.find(i => Number(i.id) === positiveId(body.instanceId));
          if (body.instanceId != null && !instance) fail('Аппарат не найден.', 404);
          if (instance) instance.title = title(body.instanceTitle);
          else row.instances.push({ id: nextId(rows.flatMap(r => r.instances || [])), title: title(body.instanceTitle) });
        }
        if (!row.instances.length) fail('Добавьте аппарат.');
      } else {
        row.title = title(body.title);
        if (!['cash', 'cashless'].includes(body.type_slug) || (row.type_slug && row.type_slug !== body.type_slug)) {
          fail('Проверьте тип кассы.');
        }
        row.type_slug = body.type_slug;
      }
    }
    await q(`INSERT INTO journal_reference_cache(salon_id,kind,payload) VALUES($1,$2,$3)
      ON CONFLICT(salon_id,kind) DO UPDATE SET payload=EXCLUDED.payload,fetched_at=NOW()`, [salonId, kind, JSON.stringify(rows)]);
    return present(kind, row);
  });
}
module.exports = { list, save };
