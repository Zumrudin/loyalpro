// Inline stock draft for the appointment card. A card never opens stockSaleOpen.
const jrStockState = {
  record: null,
  request: 0,
  tab: "services",
  consumables: null,
  goods: null,
  dictionary: null,
  catalog: [],
  catalogRequest: 0,
  searchTimer: null,
  search: "",
  category: "",
  storageId: "",
  dirty: false,
  requestId: null,
  paymentIds: {},
};
const jrStockUuid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : "xxxxxxxx-xxxx-4000-8000-xxxxxxxxxxxx".replace(/x/g, () =>
        Math.floor(Math.random() * 16).toString(16),
      );
const jrStockCents = (value) => Math.round((Number(value) || 0) * 100) / 100;
const jrStockLineTotal = (line) =>
  jrStockCents(
    (Number(line.qty) || 0) *
      (Number(line.price) || 0) *
      (1 - (Number(line.discount) || 0) / 100),
  );
const jrStockKindLabel = (kind) =>
  ({ good: "Товар", certificate: "Сертификат", abonement: "Абонемент" })[
    kind
  ] || "Товар";
function jrStockBind(record, loadGoods = true) {
  Object.assign(jrStockState, {
    record,
    request: journal.modalRequest,
    tab: "services",
    consumables: null,
    catalog: [],
    search: "",
    category: "",
    storageId: "",
    dirty: false,
    requestId: null,
    paymentIds: {},
    goods: {
      recordId: record.id,
      version: 0,
      lines: [],
      total: 0,
      paid: 0,
      outstanding: 0,
    },
  });
  jrStockState.catalogRequest++;
  clearTimeout(jrStockState.searchTimer);
  const b = jrEl("jrConsumablesOpen");
  if (b) b.onclick = () => jrStockTab("consumables");
  if (!loadGoods) return;
  const summary = jrEl('jrGoodsSummary');
  if (summary?.insertAdjacentElement && !jrEl('jrGoodsCertificateSale') && typeof certificatesPage !== 'undefined' && certificatesPage.canSell()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'jrGoodsCertificateSale';
    button.className = 'btn btn-sec';
    button.textContent = 'Продать сертификат';
    button.onclick = () => {
      const current = jrStockState.record;
      const profile = current?.ycClientId && journal.clientSummary?.request === journal.modalRequest
        ? journal.clientSummary.profile : null;
      void certificatesPage.sell({ client: profile, staffId: current?.staffId, storageId: jrStockState.storageId });
    };
    summary.insertAdjacentElement('afterend', button);
  }
  void jrStockLoadGoods();
}
function jrStockCanEdit() {
  return !!jrStockState.record && jrCanChange(jrStockState.record);
}
function jrStockMarkDirty() {
  jrStockState.dirty = true;
  jrStockState.requestId ||= jrStockUuid();
  journal.goodsDirty = true;
  const b = jrEl("jrSaveChanges");
  if (b) b.disabled = false;
}
function jrStockHasDirtyGoods() {
  return !!jrStockState.dirty && jrStockState.request === journal.modalRequest;
}
async function jrStockLoadGoods(opts = {}) {
  const request = jrStockState.request,
    record = jrStockState.record;
  if (!record) return;
  try {
    const [goods, dictionary] = await Promise.all([
      stockApi("/records/" + Number(record.id) + "/goods"),
      stockApi("/dictionaries"),
    ]);
    if (
      request !== journal.modalRequest ||
      record !== jrStockState.record ||
      jrStockState.dirty
    )
      return;
    jrStockState.goods = {
      ...goods,
      lines: Array.isArray(goods.lines) ? goods.lines : [],
    };
    jrStockState.dictionary = dictionary;
    const storage = (dictionary.storages || []).find(
      (s) => s.is_active !== false && s.for_sale !== false,
    );
    if (!(dictionary.storages || []).some(s => String(s.id) === jrStockState.storageId))
      jrStockState.storageId = String(storage?.id || "");
    jrStockRenderLines();
    if (jrStockState.tab === "goods") await jrStockCatalogLoad();
  } catch (e) {
    if (request === journal.modalRequest && jrEl("jrGoodsError"))
      jrEl("jrGoodsError").textContent = e.message;
    if (opts.throwOnError) throw e;
  }
}
async function jrStockTab(tab) {
  if (!jrStockState.record) return;
  if (tab === "consumables") return jrStockOpenConsumables();
  jrStockState.tab = tab;
  for (const [key, id] of [
    ["services", "jrServicesPane"],
    ["goods", "jrGoodsPane"],
    ["consumables", "jrConsumablesPane"],
  ]) {
    const el = jrEl(id);
    if (el) el.hidden = key !== tab;
  }
  for (const [key, id] of [
    ["services", "jrTabServices"],
    ["goods", "jrTabGoods"],
  ])
    jrEl(id)?.classList?.toggle("is-active", key === tab);
  if (tab === "goods") await jrStockCatalogLoad();
}
function jrStockStorageOptions(selected) {
  return (jrStockState.dictionary?.storages || [])
    .filter((s) => s.is_active !== false && s.for_sale !== false)
    .map(
      (s) =>
        `<option value="${Number(s.id)}"${String(s.id) === String(selected) ? " selected" : ""}>${jrEscape(s.title)}</option>`,
    )
    .join("");
}
function jrStockStaffOptions(selected) {
  return `<option value="">Не выбран</option>${(
    jrStockState.dictionary?.staff ||
    journal.data?.staff ||
    []
  )
    .map((s) => {
      const id = s.yclients_id || s.yclientsId || s.id;
      return `<option value="${Number(id)}"${String(id) === String(selected) ? " selected" : ""}>${jrEscape(s.name || s.title)}</option>`;
    })
    .join("")}`;
}
function jrStockCanPayDocument(documentId) {
  return abonementAllows('sellAbonement') || !jrStockState.goods?.lines?.some(
    line => Number(line.documentId) === Number(documentId) && line.kind === 'abonement',
  );
}
function jrStockRenderLines() {
  const el = jrEl("jrGoodsLines");
  if (!el) return;
  const lines = jrStockState.goods?.lines || [],
    editable = jrStockCanEdit();
  el.innerHTML = lines
    .map((line, index) => {
      const kind = line.kind || "good",
        total = jrStockLineTotal(line),
        code = line.code?.value || "",
        readonly = !!(line.readonly || line.readOnly || line.locked);
      const canChange = editable && !readonly && (kind !== 'abonement' || abonementAllows('sellAbonement'));
      const canRemove = editable && !readonly && (kind !== 'abonement' || !line.documentId || abonementAllows('refundAbonement'));
      return `<article class="jr-goods-line" data-jr-good-line="${index}"><header class="jr-goods-line-head"><span><strong>${jrEscape(line.title || line.goodTitle || "Товар")}</strong><small>${jrEscape(jrStockKindLabel(kind))}</small></span><button class="jr-goods-line-remove" type="button" data-jr-good-remove="${index}" ${canRemove ? "" : "disabled"} aria-label="Удалить">${jrIcon("trash")}</button></header><div class="jr-goods-line-fields"><label>Кол-во<input data-jr-good-field="qty" data-jr-good-index="${index}" type="number" min="0.001" ${kind === "good" ? 'step="any"' : 'max="1" step="1"'} value="${Number(line.qty) || 1}" ${canChange ? "" : "disabled"}></label><label>Ед.<input value="${jrEscape(line.unitTypeName || line.unit || "шт")}" readonly></label><label>Цена<input data-jr-good-field="price" data-jr-good-index="${index}" type="number" min="0" step="0.01" value="${Number(line.price) || 0}" ${canChange ? "" : "disabled"}></label><label>Скидка, %<input data-jr-good-field="discount" data-jr-good-index="${index}" type="number" min="0" max="100" step="0.01" value="${Number(line.discount) || 0}" ${canChange ? "" : "disabled"}></label><label>Итого<input value="${total.toFixed(2)}" readonly></label><label>Оплачено<input value="${Number(line.paid || 0).toFixed(2)}" readonly></label></div><div class="jr-goods-line-meta"><label>Специалист<select data-jr-good-field="masterStaffYcId" data-jr-good-index="${index}" ${canChange ? "" : "disabled"}>${jrStockStaffOptions(line.masterStaffYcId)}</select></label><label>Склад<select data-jr-good-field="storageId" data-jr-good-index="${index}" ${canChange ? "" : "disabled"}>${jrStockStorageOptions(line.storageId)}</select></label></div>${kind === "good" ? "" : `<div class="jr-goods-line-code"><label>Уникальный код<input value="${jrEscape(code)}" readonly placeholder="Код отсутствует"></label><button class="jr-goods-generate-code" type="button" data-jr-good-code="${index}" ${canChange ? "" : "disabled"}>${code ? "Сгенерировать новый код" : "Сгенерировать код"}</button></div>`}</article>`;
    })
    .join("");
  el.querySelectorAll("[data-jr-good-field]").forEach((n) => {
    n.oninput = jrStockChangeLine;
    n.onchange = jrStockChangeLine;
  });
  el.querySelectorAll("[data-jr-good-remove]").forEach(
    (n) =>
      (n.onclick = () => jrStockRemoveLine(Number(n.dataset.jrGoodRemove))),
  );
  el.querySelectorAll("[data-jr-good-code]").forEach(
    (n) => (n.onclick = () => jrStockReserveCode(Number(n.dataset.jrGoodCode))),
  );
  const total = lines.reduce((s, l) => s + jrStockLineTotal(l), 0),
    paid = Number(jrStockState.goods?.paid || 0),
    summary = jrEl("jrGoodsSummary");
  if (summary)
    summary.textContent = lines.length
      ? `К оплате ${stockMoney(Math.max(0, total - paid))}`
      : "";
  const payment = jrEl("jrGoodsPayment");
  const docs = (jrStockState.goods?.documents || []).filter(
    (document) => Number(document.outstanding) > 0 && !document.locked && jrStockCanPayDocument(document.id),
  );
  if (payment) {
    payment.innerHTML = docs
      .map(
        (document) =>
          `<div class="jr-goods-summary"><span>Товары №${Number(document.id)}: <strong>${stockMoney(document.outstanding)}</strong></span><label>Способ <select data-jr-good-pay-method="${Number(document.id)}"><option value="cash">Наличные</option><option value="card">Карта</option></select></label><label>Сумма <input data-jr-good-pay-amount="${Number(document.id)}" type="number" min="0.01" max="${Number(document.outstanding)}" step="0.01" value="${Number(document.outstanding)}"></label><button type="button" data-jr-good-pay="${Number(document.id)}">Оплатить товары</button></div>`,
      )
      .join("");
    payment
      .querySelectorAll("[data-jr-good-pay]")
      .forEach(
        (button) =>
          (button.onclick = () =>
            jrStockPayDocument(Number(button.dataset.jrGoodPay))),
      );
  }
}
async function jrStockPayDocument(documentId) {
  if (!jrStockCanPayDocument(documentId)) return;
  if (jrStockHasDirtyGoods()) {
    if (jrEl("jrGoodsError"))
      jrEl("jrGoodsError").textContent = "Сначала сохраните изменения товаров.";
    return;
  }
  const paymentRoot = jrEl("jrGoodsPayment");
  if (!paymentRoot) return;
  const amount = Number(
    paymentRoot.querySelector(`[data-jr-good-pay-amount="${documentId}"]`)
      ?.value,
  );
  const method = paymentRoot.querySelector(
    `[data-jr-good-pay-method="${documentId}"]`,
  )?.value;
  if (!(amount > 0) || !["cash", "card"].includes(method)) return;
  const request = jrStockState.request;
  const pending = (jrStockState.paymentIds[documentId] ||= {
    paymentId: jrStockUuid(),
    method,
    amount,
    confirmed: false,
  });
  if (pending.method !== method || pending.amount !== amount) {
    if (jrEl("jrGoodsError"))
      jrEl("jrGoodsError").textContent =
        "Оплата уже отправляется с другой суммой. Дождитесь результата.";
    return;
  }
  try {
    await jrWithBusy("Принимаем оплату…", async () => {
      if (!pending.confirmed) {
        await stockApi("/sales/" + documentId + "/payments", {
          paymentId: pending.paymentId,
          method: pending.method,
          amount: pending.amount,
        });
        pending.confirmed = true;
      }
      if (request !== journal.modalRequest) return;
      await jrStockLoadGoods({ throwOnError: true });
      if (request === journal.modalRequest)
        delete jrStockState.paymentIds[documentId];
    });
  } catch (e) {
    if (request === journal.modalRequest && jrEl("jrGoodsError"))
      jrEl("jrGoodsError").textContent = e.message;
  }
}
function jrStockChangeLine(e) {
  const i = Number(e.target.dataset.jrGoodIndex),
    field = e.target.dataset.jrGoodField,
    line = jrStockState.goods?.lines?.[i];
  if (
    !line ||
    !jrStockCanEdit() ||
    (line.kind === 'abonement' && !abonementAllows('sellAbonement')) ||
    line.readonly ||
    line.readOnly ||
    line.locked
  )
    return;
  line[field] = ["qty", "price", "discount"].includes(field)
    ? Number(e.target.value)
    : e.target.value
      ? Number(e.target.value)
      : null;
  if (field === "qty" && line.kind !== "good") line.qty = 1;
  line.total = jrStockLineTotal(line);
  jrStockMarkDirty();
  // Rebuilding this card for each keystroke drops focus and makes decimal
  // amounts impossible to type. The final change redraws derived totals.
  if (e.type !== "input") jrStockRenderLines();
}
function jrStockRemoveLine(i) {
  if (!jrStockCanEdit()) return;
  const line = jrStockState.goods.lines[i];
  if (line?.kind === 'abonement' && line.documentId && !abonementAllows('refundAbonement')) return;
  jrStockState.goods.lines.splice(i, 1);
  jrStockMarkDirty();
  jrStockRenderLines();
}
async function jrStockReserveCode(i) {
  const line = jrStockState.goods?.lines?.[i];
  if (
    !line ||
    !["certificate", "abonement"].includes(line.kind) ||
    (line.kind === 'abonement' && !abonementAllows('sellAbonement')) ||
    !jrStockCanEdit() ||
    line.readonly ||
    line.readOnly ||
    line.locked
  )
    return;
  const request = jrStockState.request;
  try {
    const reservation = await stockApi(
      "/goods/" + Number(line.goodRowId) + "/code-reservations",
      { requestId: jrStockUuid() },
    );
    if (
      request !== journal.modalRequest ||
      line !== jrStockState.goods?.lines?.[i]
    )
      return;
    line.code = {
      id: reservation.id,
      value: reservation.value,
      status: reservation.status,
    };
    line.codeReservationId = reservation.id;
    jrStockMarkDirty();
    jrStockRenderLines();
  } catch (e) {
    if (request === journal.modalRequest && jrEl("jrGoodsError"))
      jrEl("jrGoodsError").textContent = e.message;
  }
}
function jrStockCatalogHtml() {
  const paths = (jrStockState.dictionary?.categories || []).filter(
      Array.isArray,
    ),
    unique = new Map(
      paths.flatMap(p => p.map((c, i) => [String(c.id), { ...c, title: p.slice(0, i + 1).map(n => n.title).join(" › ") }])),
    );
  return `<div class="jr-goods-catalog"><div class="jr-goods-catalog-toolbar"><label>Склад<select id="jrGoodsStorage" ${jrStockCanEdit() ? "" : "disabled"}>${jrStockStorageOptions(jrStockState.storageId)}</select></label><label>Категория<select id="jrGoodsCategory" ${jrStockCanEdit() ? "" : "disabled"}><option value="">Все категории</option>${[...unique.values()].map((c) => `<option value="${Number(c.id)}"${String(c.id) === String(jrStockState.category) ? " selected" : ""}>${jrEscape(c.title)}</option>`).join("")}</select></label><label class="jr-goods-search">Поиск<input id="jrGoodsSearch" type="search" value="${jrEscape(jrStockState.search)}" placeholder="Название, артикул или штрихкод" ${jrStockCanEdit() ? "" : "disabled"}></label></div><div id="jrGoodsCatalog" class="jr-goods-tree" aria-live="polite">Загрузка…</div></div>`;
}
async function jrStockCatalogLoad() {
  if (jrStockState.tab !== "goods") return;
  const pane = jrEl("jrGoodsPane");
  if (!pane) return;
  if (!jrStockState.dictionary) {
    pane.innerHTML = "<p>Загрузка каталога…</p>";
    return;
  }
  pane.innerHTML = jrStockCatalogHtml();
  const storage = jrEl("jrGoodsStorage"),
    category = jrEl("jrGoodsCategory"),
    search = jrEl("jrGoodsSearch");
  if (!storage || !category || !search) return;
  storage.onchange = (e) => {
    jrStockState.storageId = e.target.value;
    clearTimeout(jrStockState.searchTimer);
    void jrStockFetchCatalog();
  };
  category.onchange = (e) => {
    jrStockState.category = e.target.value;
    clearTimeout(jrStockState.searchTimer);
    void jrStockFetchCatalog();
  };
  search.oninput = () => {
    jrStockState.search = search.value;
    jrStockCatalogRequest();
  };
  await jrStockFetchCatalog();
}
function jrStockCatalogRequest() {
  jrStockState.catalogRequest++; // Invalidate earlier results before the debounce fires.
  clearTimeout(jrStockState.searchTimer);
  jrStockState.searchTimer = setTimeout(() => void jrStockFetchCatalog(), 180);
}
async function jrStockFetchCatalog() {
  const request = ++jrStockState.catalogRequest,
    modalRequest = jrStockState.request,
    out = jrEl("jrGoodsCatalog");
  if (!out) return;
  out.textContent = "Загрузка…";
  const q = new URLSearchParams({ active: "1" });
  if (jrStockState.storageId) q.set("storage", jrStockState.storageId);
  if (jrStockState.category) q.set("category", jrStockState.category);
  const search = jrStockState.search.trim();
  if (search) q.set("search", search);
  try {
    const data = await stockApi("/goods?" + q);
    if (
      request !== jrStockState.catalogRequest ||
      modalRequest !== journal.modalRequest ||
      jrStockState.tab !== "goods"
    )
      return;
    jrStockState.catalog = (data.goods || []).filter(good =>
      (good.kind !== 'abonement' && good.loyalty_abonement_type_id == null) || abonementAllows('sellAbonement'),
    );
    const groups = new Map();
    for (const good of jrStockState.catalog) {
      const path = Array.isArray(good.category_path) ? good.category_path : [];
      const title = path.length
        ? path.map((part) => part.title).join(" › ")
        : "Без категории";
      if (!groups.has(title)) groups.set(title, []);
      groups.get(title).push(good);
    }
    out.innerHTML = jrStockState.catalog.length
      ? [...groups.entries()]
          .map(
            ([title, goods]) =>
              `<details class="jr-goods-category"${search ? " open" : ""}><summary>${jrEscape(title)}</summary><div class="jr-goods-category-content">${goods.map((g) => `<button type="button" class="jr-goods-choice" data-jr-catalog-good="${Number(g.id)}" ${jrStockCanEdit() ? "" : "disabled"}><span>${jrEscape(g.title)}${g.article ? ` · ${jrEscape(g.article)}` : ""}</span><small>${stockMoney(g.local_sale_price ?? g.sale_price)}</small></button>`).join("")}</div></details>`,
          )
          .join("")
      : '<p class="jr-goods-empty">Товары не найдены.</p>';
    out
      .querySelectorAll("[data-jr-catalog-good]")
      .forEach(
        (b) =>
          (b.onclick = () =>
            jrStockAddCatalogGood(Number(b.dataset.jrCatalogGood))),
      );
  } catch (e) {
    if (
      request === jrStockState.catalogRequest &&
      modalRequest === journal.modalRequest
    )
      out.textContent = e.message;
  }
}
function jrStockAddCatalogGood(id) {
  if (!jrStockCanEdit()) return;
  const g = jrStockState.catalog.find((x) => Number(x.id) === Number(id));
  if (!g) return;
  const price = Number(g.local_sale_price ?? g.sale_price) || 0,
    kind =
      g.kind ||
      (g.loyalty_certificate_type_id
        ? "certificate"
        : g.loyalty_abonement_type_id
          ? "abonement"
          : "good");
  if (kind === 'abonement' && !abonementAllows('sellAbonement')) return;
  jrStockState.goods.lines.push({
    lineId: jrStockUuid(),
    goodRowId: Number(g.id),
    title: g.title,
    storageId: Number(jrStockState.storageId) || null,
    qty: 1,
    unitType: Number(g.unit_id) || 1,
    unitTypeName: g.unit || "шт",
    price,
    discount: 0,
    total: price,
    paid: 0,
    masterStaffYcId: jrStockState.record?.staffId || null,
    kind,
  });
  jrStockMarkDirty();
  jrStockRenderLines();
}
function jrStockPayload() {
  return {
    version: Number(jrStockState.goods?.version || 0),
    requestId: jrStockState.requestId,
    clientId: Number(
      journal.clientSummary?.clientId || jrStockState.record?.clientId,
    ),
    lines: (jrStockState.goods?.lines || [])
      .filter((l) => !l.readonly && !l.readOnly)
      .map((l) => ({
        lineId: l.lineId || undefined,
        goodRowId: Number(l.goodRowId),
        storageId: Number(l.storageId),
        qty: Number(l.qty),
        unitType: l.unitType,
        price: jrStockCents(l.price),
        discount: jrStockCents(l.discount),
        total: jrStockLineTotal(l),
        masterStaffYcId: l.masterStaffYcId ? Number(l.masterStaffYcId) : null,
        ...(l.codeReservationId || l.code?.id
          ? { codeReservationId: l.codeReservationId || l.code.id }
          : {}),
      })),
  };
}
async function jrStockSaveGoods(recordId) {
  if (!jrStockHasDirtyGoods()) return true;
  const saved = await stockApi(
    "/records/" + Number(recordId) + "/goods",
    jrStockPayload(),
    "PUT",
  );
  jrStockState.goods = {
    ...saved,
    lines: Array.isArray(saved.lines) ? saved.lines : [],
  };
  jrStockState.dirty = false;
  journal.goodsDirty = false;
  jrStockState.requestId = jrStockUuid();
  return true;
}
function jrStockOpenConsumables() {
  const section = jrSectionOpen("Списание расходников", "jr-consumables");
  if (!section) return;
  const side = section.card.querySelector(".jr-card-details");
  const anchor = document.createComment("record details");
  if (side) {
    side.replaceWith(anchor);
    section.clientNode.hidden = true;
    section.client.appendChild(side);
  }
  jrStockState.consumables = null;
  section.closeOverlay = () => {
    const draft = jrStockState.consumables;
    if (draft?.saving) return true;
    return !!draft?.dirty && !window.confirm("Закрыть без сохранения изменений расходников?");
  };
  section.cleanup = () => {
    if (side) {
      anchor.replaceWith(side);
      section.clientNode.hidden = false;
    }
    jrStockState.consumables = null;
    section.page.onclick = section.page.oninput = null;
  };
  return jrStockRefresh();
}

function jrStockAddMaterial(service, good, perUnit = 1) {
  const goodRowId = Number(good.id);
  if (service.lines.has(goodRowId)) return;
  service.lines.set(goodRowId, {
    goodRowId, title: good.title, unit: good.service_unit, unitPrice: Number(good.unitPrice) || 0,
    perUnit, qtyBase: Math.round(Number(perUnit) * service.count * 1e4) / 1e4,
  });
}

function jrStockMaterialTree(goods, service) {
  const root = { children: new Map(), goods: [] };
  for (const good of goods) {
    let parts = good.category_path;
    if (good.local_category) parts = [{ title: good.local_category }];
    if (!Array.isArray(parts) || !parts.length) parts = [{ title: good.category_title || "Без категории" }];
    let node = root;
    for (const part of parts) {
      const title = part?.title || "Без категории";
      const key = part?.id ?? title;
      if (!node.children.has(key)) node.children.set(key, { title, children: new Map(), goods: [] });
      node = node.children.get(key);
    }
    node.goods.push(good);
  }
  function branches(node) {
    return [...node.children.values()].sort((a,b) => a.title.localeCompare(b.title, "ru")).map(child =>
      `<details><summary>${stockEsc(child.title)}</summary><div>${branches(child)}${child.goods.map(g => {
        const used = service.lines.has(Number(g.id));
        return `<label><input type="checkbox" value="${Number(g.id)}" ${used ? "checked disabled" : ""}>
          <span>${stockEsc(g.title)}${g.article ? ` <small>${stockEsc(g.article)}</small>` : ""}</span>
          <small>${used ? "Уже добавлен" : stockEsc(g.service_unit)}</small></label>`;
      }).join("")}</div></details>`).join("");
  }
  return branches(root);
}

function jrStockChooseMaterials(draft, service, trigger, apply) {
  const dialog = document.createElement("dialog");
  dialog.className = "jr-material-picker";
  dialog.setAttribute("aria-labelledby", "jrMaterialPickerTitle");
  dialog.innerHTML = `<header><h3 id="jrMaterialPickerTitle">Добавить из каталога</h3><span>${stockEsc(service.title)}</span></header>
    <input type="search" aria-label="Поиск по названию или артикулу" placeholder="Название или артикул">
    <div class="jr-material-tree">${jrStockMaterialTree(draft.catalog.values(), service)}</div>
    <p data-picker-empty hidden>Расходники не найдены</p>
    <footer><button type="button" class="btn btn-sec" data-picker-close>Отмена</button>
    <button type="button" class="btn btn-pri" data-picker-add disabled>Добавить выбранные</button></footer>`;
  trigger.closest(".jr-consumables").appendChild(dialog);
  const search = dialog.querySelector("input[type=search]");
  const labels = [...dialog.querySelectorAll(".jr-material-tree label")];
  const branches = [...dialog.querySelectorAll("details")].reverse();
  const confirm = dialog.querySelector("[data-picker-add]");
  const selected = () => [...dialog.querySelectorAll("input[type=checkbox]:checked:not(:disabled)")];
  dialog.querySelector("[data-picker-empty]").hidden = labels.length > 0;
  search.oninput = () => {
    const term = search.value.trim().toLocaleLowerCase("ru");
    for (const label of labels)
      label.hidden = !label.querySelector("span").textContent.toLocaleLowerCase("ru").includes(term);
    for (const branch of branches) {
      branch.hidden = !branch.querySelector("label:not([hidden])");
      branch.open = !!term && !branch.hidden;
    }
    dialog.querySelector("[data-picker-empty]").hidden = labels.some(label => !label.hidden);
  };
  dialog.onchange = () => {
    const count = selected().length;
    confirm.disabled = !count;
    confirm.textContent = count ? `Добавить выбранные (${count})` : "Добавить выбранные";
  };
  dialog.querySelector("[data-picker-close]").onclick = () => dialog.close();
  confirm.onclick = () => {
    const ids = new Set(selected().map(input => Number(input.value)));
    for (const good of draft.catalog.values()) if (ids.has(Number(good.id))) jrStockAddMaterial(service, good);
    dialog.close();
    apply();
  };
  dialog.onkeydown = event => {
    if (event.key === "Escape") event.stopPropagation();
  };
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  search.focus();
}

async function jrStockRefresh(force = false, status = "") {
  if (!force && (jrStockState.consumables?.dirty || jrStockState.consumables?.saving)) return;
  const section = journal.section;
  if (!section?.content.classList.contains("jr-consumables") || section.closing) return;
  const request = section.request;
  const load = Symbol();
  section.consumablesLoad = load;
  const isCurrent = () => journal.sectionRequest === request &&
    journal.section === section && section.consumablesLoad === load;
  const page = section.page;
  page.textContent = "Загрузка…";
  try {
    const data = await stockApi("/records/" + Number(jrStockState.record.id) + "/consumables");
    if (!isCurrent()) return;
    const draft = jrStockConsumablesDraft(data);
    jrStockState.consumables = draft;
    const render = () => {
      page.innerHTML = jrStockConsumablesHtml(draft);
      jrStockSetTotals(page, draft);
    };
    render();
    page.querySelector("[data-stock-status]").textContent = status;
    page.oninput = (event) => {
      const field = event.target;
      const pending = field.closest("[data-pending-row]");
      if (pending) {
        const service = draft.services.get(Number(pending.closest("[data-service-id]").dataset.serviceId));
        const key = Number(pending.dataset.pendingRow);
        const row = service.pending.get(key);
        if (field.matches("[data-stock-search]")) {
          row.search = field.value;
          const good = draft.catalog.get(field.value.trim());
          field.setCustomValidity(good && service.lines.has(Number(good.id)) ? "Этот расходник уже добавлен." : "");
          if (good && field.validity.valid) {
            jrStockAddMaterial(service, good, row.perUnit);
            service.pending.delete(key);
            render();
            page.querySelector(`[data-service-id="${service.id}"] [data-stock-good="${Number(good.id)}"]`).focus();
          }
        } else row.perUnit = field.value;
        draft.dirty = true;
        return;
      }
      if (!field.matches("[data-stock-good]")) return;
      const service = draft.services.get(Number(field.closest("[data-service-id]").dataset.serviceId));
      const row = service.lines.get(Number(field.dataset.stockGood));
      row.perUnit = field.value;
      row.qtyBase = Math.round(field.valueAsNumber * service.count * 1e4) / 1e4;
      draft.dirty = true;
      jrStockSetTotals(page, draft);
    };
    page.onclick = async (event) => {
      const button = event.target.closest("button");
      if (!button || draft.saving) return;
      if (button.hasAttribute("data-save-consumables"))
        return jrStockSaveConsumables(draft, page, button, isCurrent);
      if (button.hasAttribute("data-reload-consumables")) {
        if (!draft.dirty || window.confirm("Загрузить складские операции заново и сбросить правки?"))
          await jrStockRefresh(true);
        return;
      }
      const block = button.closest("[data-service-id]");
      if (!block) return;
      const service = draft.services.get(Number(block.dataset.serviceId));
      if (button.hasAttribute("data-add-stock-good")) {
        const key = ++draft.nextRow;
        service.pending.set(key, { search: "", perUnit: 1 });
        render();
        page.querySelector(`[data-pending-row="${key}"] [data-stock-search]`).focus();
        return;
      } else if (button.hasAttribute("data-stock-picker")) {
        jrStockChooseMaterials(draft, service, button, () => {
          draft.dirty = true;
          render();
          page.querySelector(`[data-service-id="${service.id}"] [data-stock-picker]`).focus();
        });
        return;
      } else if (button.hasAttribute("data-remove-pending")) {
        service.pending.delete(Number(button.dataset.removePending));
      } else if (button.hasAttribute("data-remove-stock-good")) {
        service.lines.delete(Number(button.dataset.removeStockGood));
      } else return;
      draft.dirty = true;
      render();
    };
  } catch (error) {
    if (isCurrent()) page.textContent = error.message;
  }
}
async function jrStockSaveConsumables(draft, page, button, isCurrent) {
  const pending = [...page.querySelectorAll("[data-stock-search]")].find(input => input.value.trim() || input.closest('[data-pending-row]').querySelector('input[type=number]').value !== '1');
  if (pending) {
    pending.setCustomValidity("Выберите расходник из подсказок или удалите незаполненную строку.");
    pending.reportValidity();
    pending.setCustomValidity("");
    return;
  }
  if ([...page.querySelectorAll("[data-stock-good]")].some(input => !input.reportValidity())) return;
  draft.saving = true;
  page.querySelector("fieldset").disabled = true;
  button.disabled = true;
  const services = [...draft.services.values()].map(s => ({
    serviceId: s.id, count: s.count, revision: s.revision,
    lines: [...s.lines.values()].filter(r => r.qtyBase > 0).map(r => ({
      goodRowId: r.goodRowId, qtyBase: r.qtyBase,
    })),
  }));
  try {
    await stockApi("/records/" + Number(draft.data.recordId) + "/consumables", { services }, "PUT");
    draft.dirty = false;
    if (!isCurrent()) return;
    await jrStockRefresh(true, "Списание сохранено.");
  } catch (error) {
    if (isCurrent()) {
      page.querySelector("[data-stock-status]").textContent = error.message;
      page.querySelector("fieldset").disabled = false;
      button.disabled = false;
      page.querySelector("[data-reload-consumables]").hidden = false;
    }
  } finally {
    draft.saving = false;
  }
}
function jrStockConsumablesDraft(data) {
  const catalog = new Map((data.goods || []).filter(g => g.stock_active !== false).map(g =>
    [g.title + (g.article ? " · " + g.article : "") + " · №" + g.id, g]));
  const services = new Map(data.services.map(service => {
    const count = Number(service.count) || 1;
    const lines = new Map();
    for (const row of service.rows) {
      const previous = Number(service.applied ? row.actual : row.expected);
      if (previous === 0) continue;
      const previousCount = service.applied ? Number(service.appliedCount) || count : count;
      const perUnit = previous / previousCount;
      lines.set(Number(row.goodRowId), {
        ...row, qtyBase: Math.round(perUnit * count * 1e4) / 1e4,
        perUnit: Number(perUnit.toFixed(8)),
      });
    }
    return [Number(service.id), { ...service, count, lines, pending: new Map() }];
  }));
  return { data, services, catalog, nextRow: 0, dirty: false, saving: false };
}
function jrStockConsumablesHtml(draft) {
  const { data, services, catalog } = draft;
  const editable = data.editable ?? (data.recordId > 0);
  const sections = [...services.values()].map(service => {
    const rows = [...service.lines.values()].map(row => {
      const id = Number(row.goodRowId);
      return `<div class="jr-cons-row">
        <span class="jr-cons-name">${stockEsc(row.title)}</span>
        <span class="jr-cons-storage">${stockEsc(row.storageTitle || data.defaultStorage?.title || "Не указан")}</span>
        <label class="jr-cons-qty"><input type="number" aria-label="Количество за одну услугу: ${stockEsc(row.title)}" min="0" step="any" required data-stock-good="${id}" value="${stockEsc(row.perUnit)}"><small>${stockEsc(row.unit)}</small></label>
        <span data-line-cost="${id}"></span>
        ${editable ? `<button type="button" class="jr-cons-remove" data-remove-stock-good="${id}" aria-label="Убрать ${stockEsc(row.title)}">${jrIcon("trash")}</button>` : ""}
      </div>`;
    }).join("");
    return `<section class="jr-cons-service" data-service-id="${Number(service.id)}">
      <h3>${stockEsc(service.title)} <small>Добавлено: ${service.count}</small></h3>
      ${service.applied && service.appliedCount !== service.count ? `<p class="jr-hint">Ранее списано за ${Number(service.appliedCount)} усл. После сохранения склад учтёт новое количество.</p>` : ""}
      <div class="jr-cons-card"><span>Технологическая карта</span><strong>${stockEsc(service.techCard?.title || (service.cardForOtherStaffOnly ? "Для этого специалиста карта не привязана" : "Не выбрана"))}</strong></div>
      <div class="jr-cons-head" aria-hidden="true"><span>Расходник</span><span>Склад</span><span>Количество</span><span>Стоимость</span></div>
      ${rows}
      ${[...service.pending].map(([key,row]) => `<div class="jr-cons-row" data-pending-row="${key}">
        <input class="jr-cons-name" type="search" aria-label="Название или артикул расходника" placeholder="Название или артикул" list="jrConsumableGoods" data-stock-search value="${stockEsc(row.search)}">
        <span class="jr-cons-storage">${stockEsc(data.defaultStorage?.title || "Не указан")}</span>
        <label class="jr-cons-qty"><input type="number" aria-label="Количество за одну услугу" min="0" step="any" value="${stockEsc(row.perUnit)}"></label><span>—</span>
        <button type="button" class="jr-cons-remove" data-remove-pending="${key}" aria-label="Убрать пустую строку">${jrIcon("trash")}</button></div>`).join("")}
      ${rows || service.pending.size ? '' : '<p class="jr-cons-empty">Расходники не добавлены</p>'}
      <div class="jr-cons-tools">${editable ? `<div><button type="button" class="btn btn-sec" data-add-stock-good>+ Добавить</button><button type="button" class="btn btn-sec" data-stock-picker>Добавить из списка</button></div>` : ""}
      <span>Итого: <strong data-service-total></strong></span></div>
    </section>`;
  }).join("");
  const unassigned = (data.unassigned || []).filter(r => Number(r.qtyBase) !== 0);
  return `<p class="jr-cons-note">Количество расходников указывается за одну услугу.</p>
    ${data.note ? `<p class="jr-hint">${stockEsc(data.note)}</p>` : ""}
    ${unassigned.length ? `<section class="jr-cons-unassigned"><h3>Уже списано без привязки к услуге: ${stockMoney(unassigned.reduce((sum, r) => sum + Number(r.cost || 0), 0))}</h3>
      <p>Эти движения сохранятся на складе. Проверьте состав услуг ниже, чтобы не списать расходники повторно.</p>
      ${unassigned.map(r => `<div>${stockEsc(r.title)} · ${stockEsc(r.qtyBase)} ${stockEsc(r.unit)} · ${stockMoney(r.cost)}</div>`).join("")}</section>` : ""}
    <fieldset ${editable ? "" : "disabled"}><datalist id="jrConsumableGoods">${[...catalog.keys()].map(label => `<option value="${stockEsc(label)}"></option>`).join("")}</datalist>
    ${sections || '<p class="jr-hint">У записи нет услуг.</p>'}</fieldset>

    <footer class="jr-cons-footer"><span>Итого к списанию: <strong data-visit-total></strong></span>
    ${editable && services.size ? '<button type="button" class="btn btn-pri" data-save-consumables>Списать расходники</button>' : ""}</footer>
    <p role="status" data-stock-status></p><button hidden type="button" class="btn btn-sec" data-reload-consumables>Обновить данные</button>`;
}
function jrStockSetTotals(page, draft) {
  let total = 0;
  for (const block of page.querySelectorAll("[data-service-id]")) {
    const service = draft.services.get(Number(block.dataset.serviceId));
    let subtotal = 0;
    for (const cell of block.querySelectorAll("[data-line-cost]")) {
      const line = service.lines.get(Number(cell.dataset.lineCost));
      const cost = Number.isFinite(line.qtyBase) ? line.qtyBase * line.unitPrice : 0;
      cell.textContent = stockMoney(cost);
      subtotal += cost;
    }
    block.querySelector("[data-service-total]").textContent = stockMoney(subtotal);
    total += subtotal;
  }
  page.querySelector("[data-visit-total]").textContent = stockMoney(total);
}
