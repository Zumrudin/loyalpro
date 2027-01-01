'use strict';
const { createHash } = require('node:crypto');
const store = require('./store');
const { transaction } = require('./documents');
const { fail, consumableDelta } = require('./model');
const { pickTechCard } = require('../economics/tech-cards');
const { unitPriceAsOf, round4 } = require('../economics/price');
function serviceId(s) {
  return Number(s.stockServiceId ?? s.yclients_id ?? s.id ?? s.service_yc_id);
}
function countOf(service) {
  const count = Number(service.amount ?? service.quantity);
  return Number.isFinite(count) && count > 0 ? count : 1;
}
function groupServices(services) {
  const grouped = new Map();
  for (const service of services) {
    // A negative service key is reserved for an unmapped local catalog row.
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
function expectedFor(service, staffId, links, cards, priceFn, goods, requireCatalog = false) {
  const card = cardFor(service, staffId, links, cards);
  const out = new Map();
  for (const item of card?.items || []) {
    const good = item.good_row_id != null
      ? goods.find(g => Number(g.id) === Number(item.good_row_id))
      : goods.find(g => g.yclients_good_id != null && Number(g.yclients_good_id) === Number(item.good_id));
    if (!good) {
      if (requireCatalog) fail('Расходник из техкарты не найден в каталоге салона. Проверьте состав техкарты.', 409, 'material_not_found');
      continue;
    }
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
const materialKey = (serviceId, goodRowId) => `${serviceId}:${goodRowId}`;
const isAutomatic = m => m.origin === 'loyalpro' && m.consumable_auto && !m.consumable_compensation;

function automaticBalances(movements) {
  const materials = new Map();
  for (const m of movements) {
    if (!isAutomatic(m)) continue;
    const serviceId = Number(m.service_yc_id), goodRowId = Number(m.good_row_id), storageId = Number(m.storage_id);
    const key = materialKey(serviceId, goodRowId);
    if (!materials.has(key)) materials.set(key, new Map());
    const storages = materials.get(key);
    const line = storages.get(storageId) || { serviceId, goodRowId, storageId, qtyBase: 0, cost: null, priceAmount: 0 };
    const qty = Number(m.qty_base);
    line.qtyBase = round4(line.qtyBase - qty);
    if (m.cost != null) line.cost = round4((line.cost ?? 0) - Number(m.cost));
    line.priceAmount -= qty * Number(m.cost_per_unit);
    if (qty < 0) line.staffId = m.master_staff_yc_id;
    storages.set(storageId, line);
  }
  return materials;
}

function serviceState(ctx, service, movements) {
  const id = service.id;
  const entries = movements.filter((m) => Number(m.service_yc_id) === id);
  const ledgerRevision = movementRevision(entries);
  const saved = ctx.states?.find((row) => Number(row.service_yc_id) === id && row.movement_revision === ledgerRevision);
  const card = cardFor(service, ctx.staffId, ctx.links, ctx.cards);
  const actual = actualRows(entries);
  const returnedGoods = new Set();
  if (!saved) {
    for (const storages of automaticBalances(entries).values()) {
      const lines = [...storages.values()];
      if (lines.every(line => line.qtyBase === 0)) returnedGoods.add(lines[0].goodRowId);
    }
  }
  const applied = !!saved || entries.some(m => !isAutomatic(m) || !returnedGoods.has(Number(m.good_row_id)));
  const appliedCount = saved ? Number(saved.applied_count) : service.amount;
  const revision = digest([id, service.amount, applied, appliedCount, ledgerRevision, ctx.staffId,
    card?.id, card?.items, ctx.defaultStorage?.id]);
  return { entries, actual, card, applied, appliedCount, saved, revision, returnedGoods };
}
async function forRecord(salonId, recordId, checkAccess) {
  const identity = await store.consumableRecordIdentity(salonId, recordId);
  if (!identity) fail('Запись не найдена.', 404, 'not_found');
  const ctx = await store.consumablesContext(salonId, recordId, undefined, identity);
  if (!ctx) fail('Запись не найдена.', 404, 'not_found');
  checkAccess?.(ctx);
  const movements = await store.recordConsumableMovements(salonId, identity.recordIds);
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
      cardForOtherStaffOnly: !card && ctx.links.some(link => Number(link.service_yc_id) === s.id && link.staff_yc_id != null && Number(link.staff_yc_id) !== Number(ctx.staffId)),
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
    editable: !ctx.deleted && !ctx.pending,
    note: ctx.deleted ? 'Запись удалена. Расходники доступны для просмотра.'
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
function normLines(ctx, service) {
  return expectedFor(service, ctx.staffId, ctx.links, ctx.cards, () => null, ctx.goods, true);
}

function mirrorOwns(keys, serviceId, goodRowId) {
  return keys.some(m => Number(m.good_row_id) === goodRowId &&
    (m.service_yc_id == null || Number(m.service_yc_id) === serviceId));
}

// Keep the card baseline and any deliberate deviation identifiable. A later
// provider movement replaces the baseline only, including after a count change.
function postingLines(delta, state, service, ctx, mirrored, removed, restoreNorm) {
  const good = delta.goodRowId;
  const entries = state.entries.filter(m => Number(m.good_row_id) === good);
  let autoQty = 0;
  if (!mirrorOwns(mirrored, service.id, good)) {
    if (restoreNorm) {
      autoQty = delta.qtyBase;
    } else if (!entries.length && delta.qtyBase < 0) {
      const expected = expectedFor(service, ctx.staffId, ctx.links, ctx.cards, () => null, ctx.goods);
      autoQty = -(expected.find(r => r.goodRowId === good)?.qtyBase || 0);
    } else if (removed || state.appliedCount !== service.amount) {
      const ratio = removed ? 0 : service.amount / state.appliedCount;
      const previous = entries.filter(m => m.consumable_auto).reduce((sum, m) => sum + Number(m.qty_base), 0);
      autoQty = round4(previous * (ratio - 1));
    } else if (!state.saved && !state.actual.find(r => r.goodRowId === good)?.qtyBase &&
               entries.length && entries.every(m => m.consumable_auto)) {
      autoQty = delta.qtyBase;
    }
  }
  const lines = [];
  if (autoQty) {
    for (const row of storageDeltas({goodRowId: good, qtyBase: autoQty},
      entries.filter(m => m.consumable_auto), ctx.defaultStorage)) {
      lines.push({ ...row, serviceId: service.id, consumableAuto: true });
      entries.push({good_row_id: good, storage_id: row.storageId, qty_base: row.qtyBase});
    }
  }
  const manualQty = round4(delta.qtyBase - autoQty);
  if (manualQty) {
    for (const row of storageDeltas({goodRowId: good, qtyBase: manualQty}, entries, ctx.defaultStorage)) {
      lines.push({ ...row, serviceId: service.id, consumableAuto: false });
    }
  }
  return lines;
}

function attendanceTarget(ctx, service, state, mirrored) {
  const saved = ctx.states.find(s => Number(s.service_yc_id) === service.id);
  const desired = new Map(state.actual.map(r => [r.goodRowId, r.qtyBase]));
  const external = good => mirrorOwns(mirrored, service.id, good);
  const restoredNorms = new Set();
  if (saved) {
    // A saved empty composition is intentional. Preserve manual substitutions.
    const multiplier = service.amount / state.appliedCount;
    for (const [good, qty] of desired) if (!external(good)) desired.set(good, round4(qty * multiplier));
  } else {
    for (const row of normLines(ctx, service)) {
      if (external(row.goodRowId)) continue;
      const qty = desired.get(row.goodRowId) || 0;
      if (state.returnedGoods.has(row.goodRowId)) {
        // The outstanding manual debit stays in place. Apply the baseline on top once.
        desired.set(row.goodRowId, round4(qty + row.qtyBase));
        restoredNorms.add(row.goodRowId);
      } else if (!qty) {
        desired.set(row.goodRowId, row.qtyBase);
      }
    }
  }
  return { serviceId: service.id, restoredNorms, lines: [...desired].map(([goodRowId, qtyBase]) => ({ goodRowId, qtyBase })) };
}

async function lockRecord(salonId, requestedId, q) {
  let identity = await store.consumableRecordIdentity(salonId, requestedId, q);
  if (!identity) return null;
  // Alias binding and mirror delivery acquire the external key before the local key.
  const externalId = identity.ycRecordId || (requestedId > 0 ? requestedId : null);
  if (externalId) {
    await store.lockConsumableRecordKey(q, salonId, externalId);
    identity = await store.consumableRecordIdentity(salonId, requestedId, q);
  }
  if (identity?.recordId < 0) {
    await store.lockConsumableRecordKey(q, salonId, identity.recordId);
    identity = await store.consumableRecordIdentity(salonId, requestedId, q);
  }
  return identity;
}

async function applyInTransaction(salonId, userId, requestedId, targets, mode, q, checkAccess) {
  const identity = await lockRecord(salonId, requestedId, q);
  if (!identity) fail('Запись не найдена.', 404, 'not_found');
  const recordId = identity.recordId;
  const ctx = await store.consumablesContext(salonId, requestedId, q, identity);
  if (!ctx) fail('Запись не найдена.', 404, 'not_found');
  checkAccess?.(ctx);
  if (ctx.pending) fail('Изменения записи ожидают синхронизации.', 409, 'record_pending');
  if (ctx.deleted) fail('Нельзя изменить удалённую запись.', 409, 'record_deleted');
  const groups = new Map(groupServices(ctx.services).map((s) => [s.id, s]));
  const movements = await store.recordConsumableMovements(salonId, identity.recordIds, q);
  const mirrored = await store.consumableMirrorKeys(q, salonId, identity.recordIds);
  const removed = new Set();
  if (mode === 'attendance') {
    targets = [...groups.values()].map(s => attendanceTarget(ctx, s, serviceState(ctx, s, movements), mirrored));
    // Services removed from an arrived visit return their locally posted consumption.
    for (const prior of ctx.states) {
      const id = Number(prior.service_yc_id);
      if (groups.has(id)) continue;
      const service = { id, amount: Number(prior.applied_count) };
      groups.set(id, service);
      removed.add(id);
      const actual = serviceState(ctx, service, movements).actual;
      targets.push({ serviceId: id, lines: actual.filter(r => mirrorOwns(mirrored, id, r.goodRowId)) });
    }
  }
  const catalog = new Map(ctx.goods.map((g) => [Number(g.id), g]));
  const changed = [];
  const byStorage = new Map();
  const seen = new Set();
  for (const target of targets) {
    if (!Number.isSafeInteger(target?.serviceId) || target.serviceId === 0 || seen.has(target.serviceId))
      fail('Некорректный список услуг.', 400, 'validation');
    seen.add(target.serviceId);
    const service = groups.get(target.serviceId);
    if (!service) fail('Услуга не найдена в записи.', 404, 'not_found');
    const state = serviceState(ctx, service, movements);
    validateTarget(target.lines, state.actual, catalog);
    const deltas = consumableDelta(target.lines, state.actual);
    const same = !deltas.length && state.applied && service.amount === state.appliedCount;
    if (mode === 'batch') {
      if (!Number.isFinite(target.count) || target.count <= 0 || typeof target.revision !== 'string' ||
          !/^[0-9a-f]{64}$/.test(target.revision)) fail('Некорректные данные услуги.', 400, 'validation');
      if (target.count !== service.amount || (target.revision !== state.revision && !same))
        fail('Состав записи изменился. Обновите данные.', 409, 'stale_consumables');
    }
    // A confirmed mirror-only composition also needs its original repetition count.
    if (!removed.has(service.id) && ((same && state.saved) || (mode === 'legacy' && !deltas.length))) continue;
    if (mode === 'attendance' && !deltas.length && !state.applied && !target.lines.length) continue;
    changed.push(service);
    for (const delta of deltas) {
      if (mode !== 'attendance' && mirrorOwns(mirrored, service.id, delta.goodRowId)) {
        await store.acceptConsumableCompensation(q, salonId, identity.recordIds, service.id, delta.goodRowId);
      }
      for (const line of postingLines(delta, state, service, ctx, mirrored, removed.has(service.id),
        mode === 'attendance' && target.restoredNorms?.has(delta.goodRowId))) {
        if (!byStorage.has(line.storageId)) byStorage.set(line.storageId, []);
        byStorage.get(line.storageId).push(line);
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
        recordId, serviceYcId: line.serviceId, consumableAuto: line.consumableAuto, masterStaffYcId: ctx.staffId, source: 'loyalpro', occurredAt: now,
      });
      movements.push({ id: movement.id, good_row_id: line.goodRowId, storage_id: storageId,
        qty_base: line.qtyBase, service_yc_id: line.serviceId });
    }
  }
  for (const service of changed) {
    const revision = movementRevision(movements.filter((m) => Number(m.service_yc_id) === service.id));
    if (removed.has(service.id)) {
      await store.clearConsumableStates(q, salonId, identity.recordIds, [service.id]);
    } else {
      await store.saveConsumableState(q, salonId, recordId, service.id, service.amount, revision);
    }
  }
  return mode === 'legacy' ? { documentId: documentIds[0] } : { documentIds };
}
function update(salonId, userId, recordId, serviceYcId, body) {
  return transaction(salonId, q => applyInTransaction(salonId, userId, recordId,
    [{ serviceId: serviceYcId, lines: body?.lines }], 'legacy', q));
}
function updateBatch(salonId, userId, recordId, body, checkAccess) {
  const targets = body?.services;
  if (!Array.isArray(targets) || !targets.length || targets.length > 500) fail('Ожидается список услуг.', 400, 'validation');
  return transaction(salonId, q => applyInTransaction(salonId, userId, recordId, targets, 'batch', q, checkAccess));
}
function applyAttendance(salonId, userId, recordId, q) {
  return applyInTransaction(salonId, userId, recordId, null, 'attendance', q);
}

async function reverseAttendance(salonId, userId, requestedId, q) {
  const identity = await lockRecord(salonId, requestedId, q);
  if (!identity) return { unchanged: true };
  const { recordId, recordIds } = identity;
  const movements = await store.recordConsumableMovements(salonId, recordIds, q);
  const balances = [...automaticBalances(movements).values()].flatMap(storages => [...storages.values()]);
  const outstanding = balances.filter(line => line.qtyBase !== 0);
  if (!outstanding.length) return { unchanged: true };
  const mirrored = await store.consumableMirrorKeys(q, salonId, recordIds);
  // A manual credit could have returned any prior debit of this material. A
  // mirror compensation can also reallocate a credit between warehouses.
  const uncertain = new Set(movements.filter(m => m.origin === 'loyalpro' && !isAutomatic(m) &&
    (m.consumable_compensation || Number(m.qty_base) > 0)).map(m => materialKey(Number(m.service_yc_id), m.good_row_id)));
  const byStorage = new Map();
  for (const line of outstanding) {
    if (!line.serviceId || line.qtyBase < 0 || uncertain.has(materialKey(line.serviceId, line.goodRowId)) ||
        uncertain.has(materialKey(0, line.goodRowId)) ||
        mirrorOwns(mirrored, line.serviceId, line.goodRowId)) {
      fail('Не удалось определить остаток автоматического списания. Сверьте расходники визита.', 409, 'ambiguous_consumables');
    }
    if (!byStorage.has(line.storageId)) byStorage.set(line.storageId, []);
    byStorage.get(line.storageId).push(line);
  }
  const documentIds = [];
  const now = new Date();
  for (const [storageId, lines] of byStorage) {
    const doc = await store.insertDocument(q, salonId, {
      kind: 'consumable', status: 'posted', storageId, recordId, docDate: now, createdBy: userId,
      masterStaffYcId: lines[0].staffId, comment: 'Возврат расходников при отмене прихода',
    });
    documentIds.push(doc.id);
    for (const line of lines) {
      await store.insertMovement(q, salonId, {
        documentId: doc.id, goodRowId: line.goodRowId, storageId, qty: line.qtyBase, unitType: 2,
        qtyBase: line.qtyBase, costPerUnit: round4(line.priceAmount / line.qtyBase), cost: line.cost,
        recordId, serviceYcId: line.serviceId, consumableAuto: true, masterStaffYcId: line.staffId, source: 'loyalpro', occurredAt: now,
      });
    }
  }
  await store.clearConsumableStates(q, salonId, recordIds, [...new Set(outstanding.map(line => line.serviceId))]);
  return { documentIds };
}
module.exports = { applyAttendance, reverseAttendance, expectedFor, actualRows, compare, forRecord, update, updateBatch };
