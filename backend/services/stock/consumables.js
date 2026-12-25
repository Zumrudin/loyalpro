'use strict';
const { createHash } = require('node:crypto');
const store = require('./store');
const { transaction } = require('./documents');
const { fail, consumableDelta } = require('./model');
const { pickTechCard } = require('../economics/tech-cards');
const { unitPriceAsOf, round4 } = require('../economics/price');
function serviceId(s) {
  return Number(s.yclients_id ?? s.id ?? s.service_yc_id);
}
function countOf(service) {
  const count = Number(service.amount ?? service.quantity);
  return Number.isFinite(count) && count > 0 ? count : 1;
}
function groupServices(services) {
  const grouped = new Map();
  for (const service of services) {
    // A local service without a YC mapping still gets its own read-only group.
    const id = serviceId(service) || -Number(service.id);
    if (!Number.isSafeInteger(id) || !id) continue;
    const group = grouped.get(id) || { id, title: service.title || 'Услуга', amount: 0 };
    group.amount = round4(group.amount + countOf(service));
    grouped.set(id, group);
  }
  return [...grouped.values()];
}
function cardFor(service, staffId, links, cards) {
  const link = pickTechCard(links, serviceId(service), staffId);
  return link && cards.find((card) => String(card.id) === String(link.tech_card_id));
}
function expectedFor(service, staffId, links, cards, priceFn, goods) {
  const card = cardFor(service, staffId, links, cards);
  const out = new Map();
  for (const item of card?.items || []) {
    const good = goods.find((g) => Number(g.yclients_good_id) === Number(item.good_id));
    if (!good) continue;
    const p = priceFn(good.id) || { price: 0 };
    const qty = Math.abs(Number(item.amount) || 0) * countOf(service);
    const row = out.get(Number(good.id)) || {
      goodRowId: Number(good.id),
      title: good.title,
      unit: good.service_unit,
      qtyBase: 0,
      unitPrice: p.price,
      cost: 0,
    };
    row.qtyBase = round4(row.qtyBase + qty);
    row.cost = round4(row.qtyBase * row.unitPrice);
    out.set(row.goodRowId, row);
  }
  return [...out.values()];
}
function actualRows(movements) {
  const out = new Map();
  for (const m of movements) {
    const id = Number(m.good_row_id);
    const row = out.get(id) || { goodRowId: id, qtyBase: 0, adjustments: false, storages: new Map() };
    row.qtyBase = round4(row.qtyBase - Number(m.qty_base));
    row.adjustments ||= m.origin === 'loyalpro';
    const storage = row.storages.get(m.storage_id) || { title: m.storage_title, qty: 0 };
    storage.qty = round4(storage.qty - Number(m.qty_base));
    row.storages.set(m.storage_id, storage);
    out.set(id, row);
  }
  return [...out.values()].map(({ storages, ...r }) => ({ ...r, storageTitle: [...storages.values()]
    .filter((s) => s.qty > 0 && s.title).map((s) => s.title).join(', ') }));
}
function compare(expected, actual) {
  const e = new Map(expected.map((r) => [r.goodRowId, r]));
  const a = new Map(actual.map((r) => [r.goodRowId, r]));
  return [...new Set([...e.keys(), ...a.keys()])].map((id) => {
    const want = e.get(id)?.qtyBase || 0,
      have = a.get(id)?.qtyBase || 0;
    return {
      goodRowId: id,
      expected: want,
      actual: have,
      diff: round4(have - want),
      flag: !want && have ? 'extra' : want && !have ? 'missing' : have > want * 1.2 ? 'over' : 'ok',
      adjustments: !!a.get(id)?.adjustments,
      storageTitle: a.get(id)?.storageTitle || null,
    };
  });
}
async function prices(salonId, ctx, q) {
  const receipts = await store.latestConsumableReceipts(salonId, ctx.date, q);
  const recent = new Map(receipts.map((r) => [Number(r.good_row_id), r]));
  const overrides = new Map(ctx.overrides.map((r) => [Number(r.good_id), r]));
  return new Map(ctx.goods.map((good) => {
    const receipt = recent.get(Number(good.id));
    const { price } = unitPriceAsOf({ receipts: receipt ? [receipt] : [],
      override: overrides.get(Number(good.yclients_good_id)), catalogRow: good, date: ctx.date });
    return [Number(good.id), price];
  }));
}
function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function movementRevision(rows) {
  return digest(rows.map((m) => [String(m.id), Number(m.good_row_id), Number(m.storage_id), Number(m.qty_base)]));
}
function serviceState(ctx, service, movements) {
  const id = service.id;
  const entries = movements.filter((m) => Number(m.service_yc_id) === id);
  const ledgerRevision = movementRevision(entries);
  const saved = ctx.states?.find((row) => Number(row.service_yc_id) === id && row.movement_revision === ledgerRevision);
  const card = cardFor(service, ctx.staffId, ctx.links, ctx.cards);
  const applied = !!saved || entries.length > 0;
  const appliedCount = saved ? Number(saved.applied_count) : service.amount;
  const revision = digest([id, service.amount, applied, appliedCount, ledgerRevision, ctx.staffId,
    card?.id, card?.items, ctx.defaultStorage?.id]);
  return { entries, actual: actualRows(entries), card, applied, appliedCount, saved, revision };
}
async function forRecord(salonId, recordId) {
  const ctx = await store.consumablesContext(salonId, recordId);
  if (!ctx) fail('Запись не найдена.', 404, 'not_found');
  const movements = recordId < 0 ? [] : await store.recordConsumableMovements(salonId, recordId);
  const priceMap = await prices(salonId, ctx);
  const catalog = new Map(ctx.goods.map((g) => [Number(g.id), g]));
  const groups = groupServices(ctx.services);
  const services = groups.map((s) => {
    const { card, applied, appliedCount, revision, actual } = serviceState(ctx, s, movements);
    const expected = expectedFor(s, ctx.staffId, ctx.links, ctx.cards, (id) => ({ price: priceMap.get(id) }), ctx.goods);
    const rows = compare(expected, actual).map((r) => {
      const good = catalog.get(r.goodRowId);
      const price = priceMap.get(r.goodRowId) || 0;
      return { ...r, title: good?.title || 'Товар', unit: good?.service_unit || '',
        unitPrice: price, cost: round4(r.actual * price), expectedCost: round4(r.expected * price) };
    });
    return { id: s.id, title: s.title, rows, count: s.amount, applied, appliedCount, revision,
      techCard: card ? { id: Number(card.id), title: card.title || '' } : null };
  });
  const unassigned = actualRows(
    movements.filter((m) => !groups.some((s) => s.id === Number(m.service_yc_id))),
  ).map((r) => {
    const good = catalog.get(r.goodRowId);
    return { ...r, title: good?.title || 'Товар', unit: good?.service_unit || '',
      cost: round4(r.qtyBase * (priceMap.get(r.goodRowId) || 0)) };
  });
  return {
    recordId, services, unassigned, defaultStorage: ctx.defaultStorage || null,
    goods: ctx.goods.map((g) => ({
      id: g.id, title: g.title, article: g.article, service_unit: g.service_unit,
      category_path: g.category_path, category_title: g.category_title, local_category: g.local_category,
      stock_active: g.stock_active, unitPrice: priceMap.get(Number(g.id)) || 0,
    })),
    summary: {
      actual: round4(
        services.flatMap((s) => s.rows).reduce((v, r) => v + r.cost, 0) + unassigned.reduce((v, r) => v + r.cost, 0),
      ),
      expected: round4(services.flatMap((s) => s.rows).reduce((v, r) => v + r.expectedCost, 0)),
    },
    editable: recordId > 0 && !ctx.deleted && !ctx.pending,
    note: recordId < 0 ? 'Запись ещё не отправлена. Доступна только норма.'
      : ctx.deleted ? 'Запись удалена. Расходники доступны для просмотра.'
      : ctx.pending ? 'Изменения записи ожидают синхронизации. Расходники доступны для просмотра.' : null,
  };
}
function validateTarget(target, actual, goods) {
  if (!Array.isArray(target) || target.length > 500) fail('Ожидается состав расходников.', 400, 'validation');
  if (actual.some((r) => r.qtyBase < 0))
    fail('Обнаружен положительный итог движения расходников. Требуется сверка.', 409, 'invalid_actual');
  const seen = new Set();
  for (const line of target) {
    const good = goods.get(line?.goodRowId);
    if (!good || seen.has(line.goodRowId) || !Number.isFinite(line.qtyBase) || line.qtyBase < 0 ||
        line.qtyBase >= 1e10 || round4(line.qtyBase) !== line.qtyBase ||
        (good.stock_active === false && line.qtyBase > (actual.find((r) => r.goodRowId === line.goodRowId)?.qtyBase || 0)))
      fail('Некорректный товар или количество.', 400, 'validation');
    seen.add(line.goodRowId);
  }
}
function storageDeltas(delta, entries, defaultStorage) {
  if (delta.qtyBase < 0) {
    if (!defaultStorage) fail('Выберите активный склад расходников в настройках.', 409, 'storage_required');
    return [{ ...delta, storageId: defaultStorage.id }];
  }
  // Reverse only the unreturned quantity at each original warehouse, starting
  // with the most recently used warehouse (entries arrive ordered by movement id).
  const available = new Map();
  for (const entry of [...entries].reverse()) {
    if (Number(entry.good_row_id) !== delta.goodRowId) continue;
    const storageId = Number(entry.storage_id);
    available.set(storageId, round4((available.get(storageId) || 0) - Number(entry.qty_base)));
  }
  const lines = [];
  let remaining = delta.qtyBase;
  for (const [storageId, qty] of available) {
    if (qty <= 0) continue;
    const returned = Math.min(remaining, qty);
    lines.push({ goodRowId: delta.goodRowId, storageId, qtyBase: returned });
    remaining = round4(remaining - returned);
    if (!remaining) break;
  }
  if (remaining) fail('Не удалось определить склад исходного списания.', 409, 'invalid_actual');
  return lines;
}
async function applyTargets(salonId, userId, recordId, targets, legacy) {
  if (recordId < 0) fail('Для локальной записи доступна только норма.', 409, 'local_record');
  if (!Array.isArray(targets) || !targets.length || targets.length > 500)
    fail('Ожидается список услуг.', 400, 'validation');
  return transaction(salonId, async (q) => {
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stock-consumables:${salonId}:${recordId}`]);
    const ctx = await store.consumablesContext(salonId, recordId, q);
    if (!ctx) fail('Запись не найдена.', 404, 'not_found');
    if (ctx.pending) fail('Изменения записи ожидают синхронизации.', 409, 'record_pending');
    if (ctx.deleted) fail('Нельзя изменить удалённую запись.', 409, 'record_deleted');
    const groups = new Map(groupServices(ctx.services).map((s) => [s.id, s]));
    const movements = await store.recordConsumableMovements(salonId, recordId, q);
    const catalog = new Map(ctx.goods.map((g) => [Number(g.id), g]));
    const changed = [];
    const byStorage = new Map();
    const seen = new Set();
    for (const target of targets) {
      if (!Number.isSafeInteger(target?.serviceId) || target.serviceId <= 0 || seen.has(target.serviceId))
        fail('Некорректный список услуг.', 400, 'validation');
      seen.add(target.serviceId);
      const service = groups.get(target.serviceId);
      if (!service) fail('Услуга не найдена в записи.', 404, 'not_found');
      const state = serviceState(ctx, service, movements);
      validateTarget(target.lines, state.actual, catalog);
      const deltas = consumableDelta(target.lines, state.actual);
      const same = !deltas.length && state.applied && service.amount === state.appliedCount;
      if (!legacy) {
        if (!Number.isFinite(target.count) || target.count <= 0 || typeof target.revision !== 'string' ||
            !/^[0-9a-f]{64}$/.test(target.revision)) fail('Некорректные данные услуги.', 400, 'validation');
        if (target.count !== service.amount || (target.revision !== state.revision && !same))
          fail('Состав записи изменился. Обновите данные.', 409, 'stale_consumables');
      }
      // A confirmed mirror-only composition also needs its original repetition count.
      if ((same && state.saved) || (legacy && !deltas.length)) continue;
      changed.push(service);
      for (const delta of deltas) {
        for (const line of storageDeltas(delta, state.entries, ctx.defaultStorage)) {
          if (!byStorage.has(line.storageId)) byStorage.set(line.storageId, []);
          byStorage.get(line.storageId).push({ ...line, serviceId: service.id });
        }
      }
    }
    if (!changed.length) return { unchanged: true };
    const priceMap = byStorage.size ? await prices(salonId, ctx, q) : new Map();
    const documentIds = [];
    const now = new Date();
    for (const [storageId, lines] of byStorage) {
      const doc = await store.insertDocument(q, salonId, {
        kind: 'consumable', status: 'posted', storageId, recordId,
        docDate: now, masterStaffYcId: ctx.staffId, createdBy: userId,
      });
      documentIds.push(doc.id);
      for (const line of lines) {
        const price = priceMap.get(line.goodRowId) || 0;
        const movement = await store.insertMovement(q, salonId, {
          documentId: doc.id, goodRowId: line.goodRowId, storageId, qty: Math.abs(line.qtyBase), unitType: 2,
          qtyBase: line.qtyBase, costPerUnit: price, cost: round4(-line.qtyBase * price),
          recordId, serviceYcId: line.serviceId, masterStaffYcId: ctx.staffId, source: 'loyalpro', occurredAt: now,
        });
        movements.push({ id: movement.id, good_row_id: line.goodRowId, storage_id: storageId,
          qty_base: line.qtyBase, service_yc_id: line.serviceId });
      }
    }
    for (const service of changed) {
      const revision = movementRevision(movements.filter((m) => Number(m.service_yc_id) === service.id));
      await store.saveConsumableState(q, salonId, recordId, service.id, service.amount, revision);
    }
    return legacy ? { documentId: documentIds[0] } : { documentIds };
  });
}
function update(salonId, userId, recordId, serviceYcId, body) {
  return applyTargets(salonId, userId, recordId, [{ serviceId: serviceYcId, lines: body?.lines }], true);
}
function updateBatch(salonId, userId, recordId, body) {
  return applyTargets(salonId, userId, recordId, body?.services, false);
}
module.exports = { expectedFor, actualRows, compare, forRecord, update, updateBatch };
