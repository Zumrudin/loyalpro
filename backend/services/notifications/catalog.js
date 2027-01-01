'use strict';

const { db } = require('../../db');

function idOf(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id !== 0 ? id : null;
}

async function listServices(salonId, storage = db) {
  const [stored, historical] = await Promise.all([
    storage.any(`SELECT COALESCE(c.yclients_id, -c.id) AS id, c.title,
        COALESCE(k.yclients_id, -k.id) AS category_id,
        COALESCE(h.yclients_id, -h.id) AS legacy_category_id
      FROM service_catalog c
      JOIN salons s ON s.id = c.salon_id
      LEFT JOIN service_categories k ON k.salon_id = c.salon_id AND k.id = c.category_id
      LEFT JOIN service_categories h ON h.salon_id = c.salon_id AND h.id = c.accounting_category_id
      WHERE c.salon_id = $1 AND (
        c.yclients_id IS NULL OR c.yclients_company_id = s.yclients_company_id
        OR (s.yclients_company_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM service_catalog other
          WHERE other.salon_id = c.salon_id AND other.yclients_id = c.yclients_id AND other.id <> c.id
        ))
      )
      ORDER BY c.title, c.id`, [salonId]),
    storage.oneOrNone(`SELECT payload FROM journal_reference_cache
      WHERE salon_id = $1 AND kind = 'services'`, [salonId]),
  ]);
  const services = new Map();
  // Keep the locally persisted mapping for historical services missing from the catalog.
  for (const service of (Array.isArray(historical?.payload) ? historical.payload : [])) {
    const id = idOf(service?.id);
    if (id == null || !service.title) continue;
    const category = idOf(service.category_id);
    services.set(id, { id, title: service.title, category_id: category, legacy_category_id: category });
  }
  for (const service of stored) {
    const id = idOf(service.id);
    if (id == null) continue;
    services.set(id, {
      id, title: service.title, category_id: idOf(service.category_id),
      legacy_category_id: idOf(service.legacy_category_id) ?? services.get(id)?.legacy_category_id ?? null,
    });
  }
  return [...services.values()];
}

async function dictionaries(salonId) {
  const [services, storedCategories] = await Promise.all([
    listServices(salonId),
    db.any(`SELECT COALESCE(yclients_id, -id) AS id, title
      FROM service_categories WHERE salon_id = $1 ORDER BY archived, display_order, title, id`, [salonId]),
  ]);
  const categories = new Map();
  for (const row of storedCategories) {
    const id = idOf(row.id);
    if (id != null && !categories.has(id)) categories.set(id, { id, title: row.title });
  }
  return {
    categories: [...ensureCategoryLabels(categories, services).values()],
    services: services.map(({ id, title, category_id }) => ({ id, title, category_id })),
  };
}

function ensureCategoryLabels(categories, services) {
  for (const service of services) {
    for (const id of [service.category_id, service.legacy_category_id]) {
      if (id != null && !categories.has(id)) categories.set(id, { id, title: `Категория ${id}` });
    }
  }
  return categories;
}

module.exports = { listServices, dictionaries };
