// Planta forrajera (alimento balanceado): pantallas cargadas únicamente al abrir su sección.
// Reutiliza los componentes de Producción: trade-command, master-domain, metric-card, panel, table-wrap y entityDialog.
export function createProductionModule(context) {
  const { $, $$, state, api, hasPermission, pageContent, entityDialog, confirmAction, beginPageRender, renderIsCurrent,
    navigate, escapeHtml, escapeAttribute, toast, formatDate, inventoryNumber, money, emptyMarkup, metricCard,
    productionStatusBadge, productionFactoryScene } = context;

  const VIEWS = {
    production_feed: { tone: "", symbol: "◎", label: "Tablero de planta", detail: "Toneladas, bachadas y alertas" },
    production_feed_formulas: { tone: "amber", symbol: "%", label: "Fórmulas", detail: "Inclusiones, versiones y costo" },
    production_feed_plant: { tone: "mint", symbol: "⚖", label: "Orden en planta", detail: "Bachadas y pesaje" },
    production_feed_lots: { tone: "steel", symbol: "▣", label: "Lotes", detail: "Producto terminado" },
  };
  const PRESENTATION = { meal: "Harina", pellet: "Pellet" };
  const PACKAGING = { bulk: "Granel", bag: "Bulto" };
  const BATCH_STATUS = { pending: ["Pendiente", "warn"], in_progress: ["En pesaje", ""], posting: ["En registro", "warn"], closed: ["Cerrada", ""], cancelled: ["Cancelada", "danger"] };
  const OPEN = ["planned", "released", "in_progress", "paused"];
  const ROLE = { ingredient: "Ingrediente", premix: "Premezcla", finished: "Producto terminado", packaging: "Empaque" };
  const ITEM_TYPE = { finished: "Producto terminado", raw_material: "Materia prima", consumable: "Consumible" };

  async function render(view) {
    const token = beginPageRender();
    const control = await api("/api/production/feed/control", { cache: false });
    const plant = view === "production_feed_plant" && state.feedOrderId
      ? await api("/api/production/feed/orders/" + state.feedOrderId, { cache: false }).catch(() => null)
      : null;
    if (!renderIsCurrent(token)) return;
    state.feedControl = control;
    const pages = { production_feed: dashboardPage, production_feed_formulas: formulasPage, production_feed_lots: lotsPage };
    const body = view === "production_feed_plant" ? plantPage(control, plant) : (pages[view] || dashboardPage)(control);
    pageContent.innerHTML = hubHeader(control) + sectionSwitcher(view, control) + body;
    pageContent.onclick = handleClick;
  }

  // ── Encabezado y secciones ─────────────────────────────────────────────────

  function hubHeader(control) {
    const open = control.orders.filter((row) => OPEN.includes(row.status));
    return '<section class="trade-hub-topbar"><div><span class="eyebrow">FÓRMULA, BACHADA Y LOTE EN UN SOLO LUGAR</span><h2>Planta forrajera</h2><p>Formula, pesa cada bachada y guarda el alimento terminado con su lote.</p></div></section>' +
      '<section class="trade-command production"><div class="trade-command-copy"><span class="trade-live"><i></i> ALIMENTO BALANCEADO</span><h3>Control de planta</h3><p>Harina y pellet, en bulto y granel. Cada consumo descuenta el lote del ingrediente y cada lote terminado entra al almacén.</p><div class="trade-command-stats"><span><strong>' + inventoryNumber(control.summary.tonsToday) + ' t</strong><small>producidas hoy</small></span><span><strong>' + open.length + '</strong><small>órdenes en planta</small></span></div><div class="trade-command-actions">' +
      (hasPermission("production.manage") ? '<button class="button ghost light-button" data-feed-new="formula">＋ Fórmula</button><button class="button trade-primary" data-feed-new="order">＋ Orden de planta</button>' : "") +
      '</div></div>' + productionFactoryScene(open.length, control.orders.length) + '</section>';
  }

  function sectionSwitcher(view, control) {
    const counts = {
      production_feed: control.summary.pendingBatches + " bachadas",
      production_feed_formulas: control.summary.active + " activas",
      production_feed_plant: control.summary.openOrders + " abiertas",
      production_feed_lots: control.lots.length + " recientes",
    };
    return '<nav class="master-domain-switcher" aria-label="Secciones de planta forrajera">' +
      Object.entries(VIEWS).map(([key, config]) => '<button type="button" class="master-domain ' + config.tone + (key === view ? " active" : "") + '" data-feed-view="' + key + '"><span class="master-domain-icon">' + config.symbol + '<i></i></span><span><strong>' + config.label + '</strong><small>' + config.detail + '</small></span><em>' + escapeHtml(counts[key]) + '</em></button>').join("") +
      '<button type="button" class="master-domain blue" data-feed-view="production_control"><span class="master-domain-icon">⚒<i></i></span><span><strong>Mi producción</strong><small>Todas las órdenes del ERP</small></span></button></nav>';
  }

  function contextBar(eyebrow, title, description, actions = "") {
    return '<section class="maintenance-context-bar"><div><span class="eyebrow">' + eyebrow + '</span><h2>' + title + '</h2><p>' + description + '</p></div>' + (actions ? '<div class="feed-row-actions">' + actions + '</div>' : "") + '</section>';
  }

  // ── Tablero ────────────────────────────────────────────────────────────────

  function dashboardPage(control) {
    const open = control.orders.filter((row) => OPEN.includes(row.status));
    return '<section class="metrics">' + metricCard("Toneladas hoy", control.summary.tonsToday, "Lotes terminados en almacén", "t") +
      metricCard("Toneladas del mes", control.summary.tonsMonth, "Acumulado del mes", "Σ") +
      metricCard("Bachadas pendientes", control.summary.pendingBatches, "En órdenes abiertas", "⚖") +
      metricCard("Alertas de tolerancia", control.summary.toleranceAlerts, "Últimos 7 días", "!") + '</section>' +
      '<section class="panel production-orders"><div class="panel-head"><div><h3>Órdenes en planta</h3><p>Abre una orden para pesar sus bachadas y registrar el lote.</p></div><span>' + open.length + ' ORDEN(ES)</span></div>' +
      (open.length ? '<div class="production-order-list">' + open.map(orderCard).join("") + '</div>' : emptyMarkup("Sin órdenes en planta", "Crea una orden con una fórmula activa.")) + '</section>' +
      '<section class="production-engineering-grid"><article class="panel"><div class="panel-head"><div><h3>Alertas de tolerancia</h3><p>Pesajes fuera de rango y su explicación.</p></div><span>' + control.alerts.length + ' ALERTA(S)</span></div><div class="compact-list">' +
      (control.alerts.length ? control.alerts.map((row) => '<div class="production-event-row"><span class="event-symbol">!</span><div><strong>' + escapeHtml(row.order_folio) + ' · Bachada ' + row.batch_number + ' · ' + escapeHtml(row.sku) + '</strong><small>' + signed(row.deviation_pct) + '% contra ±' + inventoryNumber(row.tolerance_pct) + '% · ' + escapeHtml(row.note || "Sin nota") + '</small></div><span>' + formatDate(row.weighed_at) + '</span></div>').join("") : emptyMarkup("Sin alertas", "Los pesajes de la semana están en tolerancia.")) + '</div></article>' +
      '<article class="panel"><div class="panel-head"><div><h3>Mezcladoras</h3><p>Capacidad por bachada para dividir las órdenes.</p></div><span>' + control.mixers.length + ' EQUIPO(S)</span></div><div class="compact-list">' +
      (control.mixers.length ? control.mixers.map((row) => '<div class="production-compact-row"><div><strong>' + escapeHtml(row.code) + ' · ' + escapeHtml(row.name) + '</strong><small>' + (row.batch_capacity_kg ? inventoryNumber(row.batch_capacity_kg) + ' kg por bachada' : "Capacidad sin definir") + '</small></div>' + (row.status === "maintenance" ? '<span class="badge warn">● Mantenimiento</span>' : '<span class="badge">● Disponible</span>') + (hasPermission("production.manage") ? '<button class="link-button" data-feed-mixer="' + row.id + '">Configurar</button>' : "<span></span>") + '</div>').join("") : emptyMarkup("Sin máquinas", "Da de alta la mezcladora en Datos maestros · Equipos.")) + '</div></article></section>';
  }

  function orderCard(row) {
    const planned = Number(row.planned_kg), mixed = Number(row.mixed_kg);
    const percent = planned ? Math.min(100, Math.round(mixed / planned * 100)) : 0;
    return '<article class="production-order-card status-' + escapeAttribute(row.status) + '"><div class="production-order-summary"><div><span>FÓRMULA ' + escapeHtml(row.formula_code) + ' V' + row.formula_version + '</span><strong>' + escapeHtml(row.folio) + '</strong><small>' + escapeHtml(row.sku) + ' · ' + escapeHtml(row.product_name) + '</small><em>' + escapeHtml(PRESENTATION[row.presentation] || row.presentation) + '</em></div>' +
      '<div><span>MEZCLADORA</span><strong>' + escapeHtml(row.mixer_name || "Sin asignar") + '</strong><small>' + escapeHtml(row.warehouse_name) + '</small></div>' +
      '<div class="production-progress"><div><span>MEZCLADO</span><strong>' + inventoryNumber(mixed) + ' / ' + inventoryNumber(planned) + ' kg</strong></div><div class="progress-track"><span style="width:' + percent + '%"></span></div><small>' + percent + '% · ' + row.closed_batches + '/' + row.batch_count + ' bachadas</small></div>' +
      '<div><span>TERMINADO</span><strong>' + inventoryNumber(row.produced_quantity) + ' kg</strong><small>' + row.pending_batches + ' bachada(s) por pesar</small></div><div>' + productionStatusBadge(row.status) + '</div></div>' +
      '<div class="production-order-actions"><button class="button primary small" data-feed-open-order="' + row.id + '">Abrir en planta</button></div></article>';
  }

  // ── Fórmulas ───────────────────────────────────────────────────────────────

  function formulasPage(control) {
    const rows = control.formulas;
    return contextBar("FORMULACIÓN", "Fórmulas", "Captura en % de inclusión sobre 1,000 kg. Al activarla se genera su lista de materiales.",
      hasPermission("production.manage") ? '<button class="button primary" data-feed-new="formula">＋ Nueva fórmula</button>' : "") +
      '<section class="panel"><div class="panel-head"><div><h3>Fórmulas por producto</h3><p>Solo una versión activa por producto. La anterior queda obsoleta.</p></div><span>' + rows.length + ' FÓRMULA(S)</span></div><div class="table-wrap embedded"><table><thead><tr><th>Fórmula</th><th>Producto</th><th>Presentación</th><th>Inclusión</th><th>Costo por t</th><th>Lista</th><th>Estado</th><th></th></tr></thead><tbody>' +
      (rows.length ? rows.map(formulaRow).join("") : '<tr><td colspan="8">' + emptyMarkup("Sin fórmulas", "Captura la primera fórmula en %.") + '</td></tr>') + '</tbody></table></div></section>';
  }

  function formulaRow(row) {
    const manage = hasPermission("production.manage");
    const actions = '<button class="link-button" data-feed-formula="' + row.id + '">Ver</button>' +
      (manage && row.status === "draft" ? ' <button class="link-button" data-feed-formula-edit="' + row.id + '">Editar</button> <button class="link-button" data-feed-formula-activate="' + row.id + '">Activar</button>' : "") +
      (manage && row.status !== "draft" ? ' <button class="link-button" data-feed-formula-version="' + row.id + '">Nueva versión</button>' : "");
    const cost = row.status === "draft" ? row.current_cost_per_ton : row.cost_per_ton;
    const complete = Math.abs(Number(row.total_pct) - 100) < 0.0001;
    return '<tr><td><strong>' + escapeHtml(row.code) + ' · v' + row.version + '</strong><small>' + escapeHtml(row.folio) + ' · ' + escapeHtml(row.name) + '</small></td><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.product_name) + '</small></td><td><strong>' + escapeHtml(PRESENTATION[row.presentation] || row.presentation) + '</strong><small>' + escapeHtml([row.species, row.stage].filter(Boolean).join(" · ")) + '</small></td><td><strong>' + (complete ? inventoryNumber(row.total_pct) + '%' : '<span class="badge warn">' + inventoryNumber(row.total_pct) + '%</span>') + '</strong><small>' + row.line_count + ' ingrediente(s)</small></td><td>$' + money(cost) + '</td><td>' + escapeHtml(row.bom_folio || "—") + '</td><td>' + productionStatusBadge(row.status) + '</td><td>' + actions + '</td></tr>';
  }

  async function openFormulaModal(formulaId = null) {
    const options = await feedOptions();
    const existing = formulaId ? await api("/api/production/feed/formulas/" + formulaId, { cache: false }) : null;
    const f = existing?.formula;
    const lines = (existing?.lines || []).map((row) => ({ itemId: row.item_id, sku: row.sku, name: row.item_name, cost: Number(row.standard_cost), inclusionPct: Number(row.inclusion_pct), tolerancePct: Number(row.tolerance_pct) }));
    const productOptions = '<option value="">Selecciona un producto</option>' + options.products.map((row) => '<option value="' + row.id + '"' + (f?.product_id === row.id ? " selected" : "") + '>' + escapeHtml(row.sku) + ' · ' + escapeHtml(row.name) + '</option>').join("");
    const ingredientOptions = '<option value="">Selecciona un ingrediente</option>' + options.ingredients.map((row) => '<option value="' + row.id + '">' + escapeHtml(row.sku) + ' · ' + escapeHtml(row.name) + (row.role === "premix" ? " · premezcla" : "") + (row.max_inclusion_pct != null ? " · máx. " + inventoryNumber(row.max_inclusion_pct) + "%" : "") + (row.role ? "" : " · sin perfil") + '</option>').join("");
    $("#entity-modal-content").classList.add("wide");
    $("#entity-modal-content").innerHTML = '<form id="feed-formula-form"><div class="modal-head"><div><span class="eyebrow">FORMULACIÓN' + (f ? " · " + escapeHtml(f.folio) : "") + '</span><h2>' + (f ? "Editar fórmula v" + f.version : "Nueva fórmula") + '</h2><p class="muted">Inclusión en % sobre 1,000 kg. Solo productos e ingredientes en kg.</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid"><label>Producto<select name="productId" id="feed-formula-product" required' + (f ? " disabled" : "") + '>' + productOptions + '</select></label><label>Clave<input name="code" maxlength="12" required value="' + escapeAttribute(f?.code || "") + '" placeholder="ENG01" /></label>' +
      '<label>Nombre<input name="name" required value="' + escapeAttribute(f?.name || "") + '" /></label><label>Presentación<select name="presentation" required><option value="meal"' + (f?.presentation === "meal" ? " selected" : "") + '>Harina</option><option value="pellet"' + (f?.presentation === "pellet" ? " selected" : "") + '>Pellet</option></select></label>' +
      '<label>Especie<input name="species" value="' + escapeAttribute(f?.species || "") + '" placeholder="Bovino" /></label><label>Etapa<input name="stage" value="' + escapeAttribute(f?.stage || "") + '" placeholder="Engorda" /></label>' +
      '<label>Ruta del proceso<select name="routeId" id="feed-formula-route"></select></label></div>' +
      '<section class="line-builder"><div class="panel-head"><h3>Ingredientes</h3><span id="feed-formula-total">TOTAL 0%</span></div><div class="production-line-fields"><label>Ingrediente<select id="feed-line-item">' + ingredientOptions + '</select></label><label>Inclusión %<input id="feed-line-pct" type="number" min="0.0001" max="100" step="0.0001" /></label><label>Tolerancia %<input id="feed-line-tol" type="number" min="0" max="100" step="0.01" value="2" /></label><span></span><button type="button" class="button ghost" id="feed-line-add">Agregar</button></div><div id="feed-formula-lines"></div></section>' +
      '<label>Notas<textarea name="notes" rows="2">' + escapeHtml(f?.notes || "") + '</textarea></label><p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Guardar borrador</button></div></form>';
    const refreshRoutes = () => {
      const productId = Number($("#feed-formula-product").value);
      const routes = options.routes.filter((row) => row.product_id === productId);
      $("#feed-formula-route").innerHTML = '<option value="">Sin ruta (asígnala antes de activar)</option>' + routes.map((row) => '<option value="' + row.id + '"' + (f?.route_id === row.id || (!f && routes.length === 1) ? " selected" : "") + '>' + escapeHtml(row.folio) + ' · v' + escapeHtml(row.version) + '</option>').join("");
    };
    const renderLines = () => {
      const total = lines.reduce((sum, row) => sum + row.inclusionPct, 0);
      const cost = lines.reduce((sum, row) => sum + row.inclusionPct * 10 * row.cost, 0);
      $("#feed-formula-total").textContent = "TOTAL " + inventoryNumber(Math.round(total * 10000) / 10000) + "% · $" + money(cost) + " POR T";
      $("#feed-formula-lines").innerHTML = lines.length ? '<div class="table-wrap embedded"><table><thead><tr><th>Ingrediente</th><th>Inclusión</th><th>kg por t</th><th>Tolerancia</th><th>Costo por t</th><th></th></tr></thead><tbody>' +
        lines.map((row, index) => '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.name) + '</small></td><td>' + inventoryNumber(row.inclusionPct) + '%</td><td>' + inventoryNumber(row.inclusionPct * 10) + '</td><td>±' + inventoryNumber(row.tolerancePct) + '%</td><td>$' + money(row.inclusionPct * 10 * row.cost) + '</td><td><button type="button" class="link-button danger-link" data-remove-feed-line="' + index + '">Quitar</button></td></tr>').join("") +
        '</tbody></table></div>' : emptyMarkup("Sin ingredientes", "Agrega cada ingrediente con su % de inclusión.");
    };
    // Al elegir el producto se toman presentación, especie y etapa de su perfil, sin pisar lo ya capturado.
    const fillFromProfile = () => {
      const product = options.products.find((row) => row.id === Number($("#feed-formula-product").value));
      const form = $("#feed-formula-form");
      if (!product || f) return;
      if (product.presentation) form.elements.presentation.value = product.presentation;
      if (product.species && !form.elements.species.value) form.elements.species.value = product.species;
      if (product.stage && !form.elements.stage.value) form.elements.stage.value = product.stage;
    };
    $("#feed-formula-product").onchange = () => { refreshRoutes(); fillFromProfile(); };
    refreshRoutes(); renderLines();
    $("#feed-line-add").onclick = () => {
      const item = options.ingredients.find((row) => row.id === Number($("#feed-line-item").value));
      if (!item) return toast("Selecciona un ingrediente.", "error");
      if (lines.some((row) => row.itemId === item.id)) return toast("El ingrediente ya está en la fórmula.", "error");
      const pct = Number($("#feed-line-pct").value);
      if (!(pct > 0 && pct <= 100)) return toast("Captura un % de inclusión entre 0 y 100.", "error");
      if (item.max_inclusion_pct != null && pct > Number(item.max_inclusion_pct)) return toast(item.sku + " admite como máximo " + inventoryNumber(item.max_inclusion_pct) + "% de inclusión.", "error");
      lines.push({ itemId: item.id, sku: item.sku, name: item.name, cost: Number(item.standard_cost), inclusionPct: pct, tolerancePct: Number($("#feed-line-tol").value || 0) });
      $("#feed-line-pct").value = ""; renderLines();
    };
    $("#feed-formula-lines").onclick = (event) => { const button = event.target.closest("[data-remove-feed-line]"); if (button) { lines.splice(Number(button.dataset.removeFeedLine), 1); renderLines(); } };
    bindForm("#feed-formula-form", (body) => {
      const payload = { ...body, lines: lines.map(({ itemId, inclusionPct, tolerancePct }) => ({ itemId, inclusionPct, tolerancePct })) };
      return f ? api("/api/production/feed/formulas/" + f.id, { method: "PATCH", body: payload }) : api("/api/production/feed/formulas", { method: "POST", body: payload });
    }, (result) => "Fórmula " + result.folio + " guardada en borrador.");
    entityDialog.showModal();
  }

  async function openFormulaDetail(id) {
    const d = await api("/api/production/feed/formulas/" + id, { cache: false }), f = d.formula;
    $("#entity-modal-content").classList.add("wide");
    $("#entity-modal-content").innerHTML = '<div><div class="modal-head"><div><span class="eyebrow">FÓRMULA · ' + escapeHtml(f.folio) + '</span><h2>' + escapeHtml(f.code) + ' v' + f.version + ' · ' + escapeHtml(f.name) + '</h2><p class="muted">' + escapeHtml(f.sku) + ' · ' + escapeHtml(f.product_name) + ' · ' + escapeHtml(PRESENTATION[f.presentation] || f.presentation) + '</p></div><button type="button" data-close-modal>×</button></div>' +
      '<section class="production-detail-metrics"><div><span>Inclusión</span><strong>' + inventoryNumber(d.totalPct) + '%</strong></div><div><span>Costo por t</span><strong>$' + money(f.status === "draft" ? d.currentCostPerTon : f.cost_per_ton) + '</strong></div><div><span>Lista / ruta</span><strong>' + escapeHtml((f.bom_folio || "—") + " · " + (f.route_folio || "Sin ruta")) + '</strong></div><div><span>Estado</span>' + productionStatusBadge(f.status) + '</div></section>' +
      '<div class="detail-section"><div class="panel-head"><div><h3>Ingredientes</h3><p>Inclusión, kg por tonelada y tolerancia de pesaje.</p></div><span>' + d.lines.length + ' INGREDIENTE(S)</span></div><div class="table-wrap embedded"><table><thead><tr><th>Ingrediente</th><th>Inclusión</th><th>kg por t</th><th>Tolerancia</th><th>Costo por t</th></tr></thead><tbody>' +
      d.lines.map((row) => '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.item_name) + '</small></td><td>' + inventoryNumber(row.inclusion_pct) + '%</td><td>' + inventoryNumber(row.kg_per_ton) + '</td><td>±' + inventoryNumber(row.tolerance_pct) + '%</td><td>$' + money(row.cost_per_ton) + '</td></tr>').join("") +
      '</tbody></table></div></div>' + (f.status === "active" && Number(f.cost_per_ton) !== Number(d.currentCostPerTon) ? '<p class="muted">Costo al activar: $' + money(f.cost_per_ton) + ' · con costos actuales: $' + money(d.currentCostPerTon) + '.</p>' : "") +
      '<div class="modal-actions"><button class="button primary" type="button" data-close-modal>Cerrar</button></div></div>';
    entityDialog.showModal();
  }

  async function activateFormula(id) {
    if (!await confirmAction({ eyebrow: "FORMULACIÓN", title: "Activar la fórmula", message: "Se generará su lista de materiales de 1,000 kg y la versión activa anterior quedará obsoleta.", confirmLabel: "Activar fórmula" })) return;
    await mutate(() => api("/api/production/feed/formulas/" + id + "/activate", { method: "POST" }), (result) => "Fórmula " + result.folio + " activa · " + result.bomFolio + ".");
  }

  // ── Orden en planta ────────────────────────────────────────────────────────

  function plantPage(control, plant) {
    if (!plant) {
      const open = control.orders.filter((row) => OPEN.includes(row.status));
      return contextBar("ORDEN EN PLANTA", "Elige una orden", "Abre la orden para iniciar bachadas, pesar ingredientes y registrar el lote.",
        hasPermission("production.manage") ? '<button class="button primary" data-feed-new="order">＋ Orden de planta</button>' : "") +
        '<section class="panel"><div class="panel-head"><div><h3>Órdenes abiertas</h3><p>Planeadas, liberadas o en proceso.</p></div><span>' + open.length + ' ORDEN(ES)</span></div>' +
        (open.length ? '<div class="production-order-list">' + open.map(orderCard).join("") + '</div>' : emptyMarkup("Sin órdenes abiertas", "Crea una orden con una fórmula activa.")) + '</section>';
    }
    const o = plant.order, status = o.status;
    const started = plant.batches.some((row) => row.status !== "pending" && row.status !== "cancelled");
    const mixed = plant.batches.filter((row) => row.status === "closed").reduce((sum, row) => sum + Number(row.actual_kg), 0);
    const hasOpenBatch = plant.batches.some((row) => ["in_progress", "posting"].includes(row.status));
    const actions = [
      productionStatusBadge(status),
      status === "planned" && hasPermission("production.manage") ? '<button class="button primary" data-feed-order-action="release">Liberar orden</button>' : "",
      status === "paused" && hasPermission("production.execute") ? '<button class="button primary" data-feed-order-action="resume">Reanudar</button>' : "",
      status === "in_progress" && hasPermission("production.execute") ? '<button class="button ghost" data-feed-order-action="pause">Pausar</button>' : "",
      !started && OPEN.includes(status) && hasPermission("production.manage") ? '<button class="button ghost" data-feed-replan>Rehacer bachadas</button>' : "",
      ["in_progress", "paused"].includes(status) && hasPermission("production.execute") ? '<button class="button primary" data-feed-lot-new>Registrar lote</button>' : "",
      ["in_progress", "paused"].includes(status) && hasPermission("production.execute") ? '<button class="link-button" data-feed-order-action="complete">Terminar orden</button>' : "",
      status === "completed" && hasPermission("production.close") ? '<button class="button primary" data-feed-order-action="close">Cerrar orden</button>' : "",
    ].join("");
    return contextBar("ORDEN EN PLANTA · " + escapeHtml(o.folio), escapeHtml(o.sku) + " · " + escapeHtml(o.item_name),
      "Fórmula " + escapeHtml(plant.formula.code) + " v" + plant.formula.version + " · " + escapeHtml(PRESENTATION[plant.formula.presentation] || "") + " · " + escapeHtml(o.warehouse_name) + (plant.mixer ? " · " + escapeHtml(plant.mixer.name) : ""), actions) +
      '<section class="production-detail-metrics"><div><span>Planeado</span><strong>' + inventoryNumber(plant.feedOrder.plannedKg) + ' kg</strong></div><div><span>Mezclado</span><strong>' + inventoryNumber(mixed) + ' kg</strong></div><div><span>Terminado</span><strong>' + inventoryNumber(plant.totals.receivedKg) + ' kg</strong></div><div><span>Merma</span><strong>' + inventoryNumber(plant.totals.shrinkKg) + ' kg</strong></div></section>' +
      '<section class="panel"><div class="panel-head"><div><h3>Bachadas</h3><p>Inicia una, pesa cada ingrediente y ciérrala para descontar inventario.</p></div><span>' + plant.batches.length + ' BACHADA(S)</span></div><div class="production-operation-list">' +
      (plant.batches.length ? plant.batches.map((row) => batchRow(row, status, hasOpenBatch)).join("") : emptyMarkup("Sin bachadas", "Rehaz el plan de bachadas de la orden.")) + '</div></section>' +
      '<section class="panel"><div class="panel-head"><div><h3>Lotes de esta orden</h3><p>Producto terminado que ya entró al almacén.</p></div><span>' + plant.lots.length + ' LOTE(S)</span></div><div class="table-wrap embedded"><table><thead><tr><th>Lote</th><th>Presentación</th><th>Empaque</th><th>Kg</th><th>Almacén</th><th>Estado</th><th></th></tr></thead><tbody>' +
      (plant.lots.length ? plant.lots.map((row) => '<tr><td><strong>' + escapeHtml(row.lot_number) + '</strong><small>' + formatDate(row.created_at) + '</small></td><td>' + escapeHtml(PRESENTATION[row.presentation] || row.presentation) + '</td><td>' + packagingText(row) + '</td><td>' + inventoryNumber(row.total_kg) + '</td><td>' + escapeHtml(row.warehouse_name || "—") + '</td><td>' + lotBadge(row.status) + '</td><td>' + (row.status === "pending" && hasPermission("production.execute") ? '<button class="link-button" data-feed-lot-complete="' + row.id + '">Completar entrada</button>' : '<button class="link-button" data-feed-lot="' + row.id + '">Ver</button>') + '</td></tr>').join("") : '<tr><td colspan="7">' + emptyMarkup("Sin lotes", "Registra el producto terminado al ensacar o cargar granel.") + '</td></tr>') + '</tbody></table></div></section>';
  }

  function batchRow(row, orderStatus, hasOpenBatch) {
    const execute = hasPermission("production.execute");
    let action = "";
    if (row.status === "pending" && execute && !hasOpenBatch && ["released", "in_progress"].includes(orderStatus)) action = '<button class="button primary small" data-feed-batch-start="' + row.id + '">Iniciar</button>';
    else if (["in_progress", "posting"].includes(row.status) && execute) action = '<button class="button primary small" data-feed-batch-weigh="' + row.id + '">Pesar</button>';
    else if (row.status === "closed") action = '<button class="link-button" data-feed-batch-weigh="' + row.id + '">Ver pesaje</button>';
    const detail = [escapeHtml(row.mixer_name || "Sin mezcladora"), row.status === "pending" ? "Por iniciar" : row.weighed_lines + " ingrediente(s) pesados",
      Number(row.actual_kg) ? "Real " + inventoryNumber(row.actual_kg) + " kg" : "", row.out_of_tolerance_count ? row.out_of_tolerance_count + " fuera de tolerancia" : ""].filter(Boolean).join(" · ");
    return '<div><span>' + row.batch_number + '</span><div><strong>Bachada ' + row.batch_number + ' · ' + inventoryNumber(row.planned_kg) + ' kg</strong><small>' + detail + '</small></div><div class="feed-row-actions">' + batchBadge(row.status) + action + '</div></div>';
  }

  async function openWeighModal(batchId) {
    const d = await api("/api/production/feed/batches/" + batchId, { cache: false }), b = d.batch;
    const editable = ["in_progress", "posting"].includes(b.status) && hasPermission("production.execute");
    $("#entity-modal-content").classList.add("wide");
    $("#entity-modal-content").innerHTML = '<form id="feed-weigh-form"><div class="modal-head"><div><span class="eyebrow">' + escapeHtml(b.order_folio) + ' · BACHADA ' + b.batch_number + '</span><h2>Pesaje de ingredientes</h2><p class="muted">' + escapeHtml(b.formula_code) + ' v' + b.formula_version + ' · ' + inventoryNumber(b.planned_kg) + ' kg planeados · ' + escapeHtml(b.mixer_name || "Sin mezcladora") + '</p></div><button type="button" data-close-modal>×</button></div>' +
      (b.status === "posting" ? '<p class="form-error">El cierre anterior se interrumpió. Corrige lo indicado y vuelve a cerrar: solo se descontará lo pendiente.</p>' : "") +
      '<div class="table-wrap embedded feed-weigh-table"><table><thead><tr><th>Ingrediente</th><th>Teórico</th><th>Real (kg)</th><th>Lote</th><th>Desviación</th><th>Nota</th></tr></thead><tbody>' +
      d.weighings.map((row) => weighRow(row, editable && !row.inventory_movement_id)).join("") + '</tbody></table></div>' +
      '<p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>' + (editable ? "Cancelar" : "Cerrar") + '</button>' +
      (editable ? '<button type="button" class="button ghost" data-feed-weigh-save>Guardar pesaje</button><button type="submit" class="button primary">Cerrar bachada y descontar inventario</button>' : "") + '</div></form>';
    const form = $("#feed-weigh-form");
    const collect = () => $$("[data-weigh-item]", form).filter((row) => $("[data-weigh-actual]", row).value !== "").map((row) => ({
      itemId: Number(row.dataset.weighItem), actualKg: Number($("[data-weigh-actual]", row).value),
      lotId: $("[data-weigh-lot]", row).value ? Number($("[data-weigh-lot]", row).selectedOptions[0].dataset.lot) || null : null,
      warehouseId: $("[data-weigh-lot]", row).value ? Number($("[data-weigh-lot]", row).selectedOptions[0].dataset.warehouse) || null : null,
      locationId: $("[data-weigh-lot]", row).value ? Number($("[data-weigh-lot]", row).selectedOptions[0].dataset.location) || null : null,
      note: $("[data-weigh-note]", row).value,
    }));
    form.oninput = (event) => { const row = event.target.closest("[data-weigh-item]"); if (row) updateDeviation(row); };
    const box = $(".form-error.hidden", form) || $$(".form-error", form).pop();
    const save = async () => { const weighings = collect(); if (weighings.length) await api("/api/production/feed/batches/" + b.id + "/weighings", { method: "PATCH", body: { weighings } }); };
    $("[data-feed-weigh-save]", form)?.addEventListener("click", async () => {
      try { await save(); entityDialog.close(); toast("Pesaje guardado."); await render("production_feed_plant"); }
      catch (error) { box.textContent = error.message; box.classList.remove("hidden"); }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      try { await save(); const result = await api("/api/production/feed/batches/" + b.id + "/close", { method: "POST" }); entityDialog.close(); toast("Bachada " + b.batch_number + " cerrada · " + inventoryNumber(result.actualKg) + " kg descontados."); await render("production_feed_plant"); }
      catch (error) { box.textContent = error.message; box.classList.remove("hidden"); }
    };
    entityDialog.showModal();
  }

  function weighRow(row, editable) {
    const theoretical = Number(row.theoretical_kg);
    // Sin pesaje previo se sugiere la primera existencia del almacén de la orden; el operador puede cambiarla.
    const suggested = row.weighed_at ? null : row.stock.find((s) => s.warehouse_id === row.warehouse_id);
    const stockOptions = '<option value="">Sin lote · almacén de la orden</option>' + row.stock.map((s) => {
      const selected = suggested ? s === suggested
        : (row.lot_id ?? null) === (s.lot_id ?? null) && row.warehouse_id === s.warehouse_id && (row.location_id ?? null) === (s.location_id ?? null) && Boolean(row.weighed_at);
      return '<option value="' + escapeAttribute([s.warehouse_id, s.location_id ?? 0, s.lot_id ?? 0].join(":")) + '" data-lot="' + (s.lot_id ?? "") + '" data-warehouse="' + s.warehouse_id + '" data-location="' + (s.location_id ?? "") + '"' + (selected ? " selected" : "") + '>' + escapeHtml(s.lot_number || "Sin lote") + (s.location_code ? ' · ' + escapeHtml(s.location_code) : "") + ' · ' + inventoryNumber(s.available_kg) + ' kg</option>';
    }).join("");
    const actual = row.actual_kg == null ? "" : Number(row.actual_kg);
    if (!editable) {
      return '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.item_name) + '</small></td><td><strong>' + inventoryNumber(theoretical) + ' kg</strong><small>±' + inventoryNumber(row.tolerance_pct) + '%</small></td><td><strong>' + (actual === "" ? "—" : inventoryNumber(actual) + ' kg') + '</strong>' + (row.movement_folio ? '<small>' + escapeHtml(row.movement_folio) + '</small>' : "") + '</td><td>' + escapeHtml(row.lot_number || "Sin lote") + '</td><td>' + deviationBadge(row.deviation_pct, row.out_of_tolerance) + '</td><td>' + escapeHtml(row.note || "—") + '</td></tr>';
    }
    return '<tr data-weigh-item="' + row.item_id + '" data-theoretical="' + theoretical + '" data-tolerance="' + Number(row.tolerance_pct) + '"><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.item_name) + '</small></td><td><strong>' + inventoryNumber(theoretical) + ' kg</strong><small>±' + inventoryNumber(row.tolerance_pct) + '%</small></td>' +
      '<td><input data-weigh-actual type="number" inputmode="decimal" min="0" step="0.001" value="' + actual + '" /></td><td><select data-weigh-lot>' + stockOptions + '</select></td><td data-weigh-deviation>' + deviationBadge(row.deviation_pct, row.out_of_tolerance) + '</td><td><input data-weigh-note maxlength="300" value="' + escapeAttribute(row.note || "") + '" placeholder="Obligatoria fuera de tolerancia" /></td></tr>';
  }

  function updateDeviation(row) {
    const value = $("[data-weigh-actual]", row).value, theoretical = Number(row.dataset.theoretical), tolerance = Number(row.dataset.tolerance);
    if (value === "") { $("[data-weigh-deviation]", row).innerHTML = deviationBadge(null, 0); return; }
    const deviation = theoretical > 0 ? (Number(value) - theoretical) / theoretical * 100 : (Number(value) > 0 ? 100 : 0);
    $("[data-weigh-deviation]", row).innerHTML = deviationBadge(Math.round(deviation * 100) / 100, Math.abs(deviation) > tolerance + 1e-9 ? 1 : 0);
  }

  async function startBatch(id) {
    const started = await mutate(() => api("/api/production/feed/batches/" + id + "/start", { method: "POST", body: {} }), () => "Bachada iniciada. Captura el pesaje.");
    if (started) await openWeighModal(id);
  }

  async function orderAction(action) {
    const id = state.feedOrderId;
    if (action === "complete" && !await confirmAction({ eyebrow: "ORDEN EN PLANTA", title: "Terminar la producción", message: "Después de terminar ya no se podrán registrar bachadas ni lotes en esta orden.", confirmLabel: "Terminar producción" })) return;
    if (action === "close" && !await confirmAction({ eyebrow: "ORDEN EN PLANTA", title: "Cerrar definitivamente la orden", message: "La orden quedará cerrada y ya no admitirá movimientos.", confirmLabel: "Cerrar orden", tone: "danger" })) return;
    await mutate(() => api("/api/production/orders/" + id + "/action", { method: "POST", body: { action } }), (result) => result.folio + " actualizada.");
  }

  async function openOrderModal() {
    const options = await feedOptions();
    if (!options.activeFormulas.length) return toast("Activa una fórmula antes de crear órdenes de planta.", "error");
    $("#entity-modal-content").innerHTML = '<form id="feed-order-form"><div class="modal-head"><div><span class="eyebrow">ORDEN DE PLANTA</span><h2>Nueva orden</h2><p class="muted">La fórmula activa aporta lista de materiales y ruta.</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid"><label>Fórmula<select name="formulaId" required>' + options.activeFormulas.map((row) => '<option value="' + row.id + '">' + escapeHtml(row.code) + ' v' + row.version + ' · ' + escapeHtml(row.product_name) + '</option>').join("") + '</select></label>' +
      '<label>Toneladas<input name="tons" id="feed-order-tons" type="number" min="0.001" step="0.001" required /></label>' +
      '<label>Almacén<select name="warehouseId" required>' + options.warehouses.map((row) => '<option value="' + row.id + '">' + escapeHtml(row.code) + ' · ' + escapeHtml(row.name) + '</option>').join("") + '</select></label>' +
      mixerFields(options) + '<label>Inicio programado<input name="scheduledStart" type="datetime-local" /></label></div>' +
      '<p class="muted" id="feed-plan-preview"></p><label>Notas<textarea name="notes" rows="2"></textarea></label><p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Crear orden</button></div></form>';
    bindPlanPreview("#feed-order-form", () => Number($("#feed-order-tons").value) * 1000, options);
    bindForm("#feed-order-form", (body) => api("/api/production/feed/orders", { method: "POST", body }), (result) => {
      state.feedOrderId = result.id; state.feedNextView = "production_feed_plant";
      return "Orden " + result.folio + " creada con " + result.batchCount + " bachada(s).";
    });
    entityDialog.showModal();
  }

  async function openReplanModal() {
    const options = await feedOptions();
    const plant = await api("/api/production/feed/orders/" + state.feedOrderId, { cache: false });
    $("#entity-modal-content").innerHTML = '<form id="feed-replan-form"><div class="modal-head"><div><span class="eyebrow">' + escapeHtml(plant.order.folio) + '</span><h2>Rehacer bachadas</h2><p class="muted">Solo mientras ninguna bachada haya iniciado.</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid">' + mixerFields(options, plant.mixer?.id) + '</div><p class="muted" id="feed-plan-preview"></p><p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Guardar plan</button></div></form>';
    bindPlanPreview("#feed-replan-form", () => Number(plant.feedOrder.plannedKg), options);
    bindForm("#feed-replan-form", (body) => api("/api/production/feed/orders/" + state.feedOrderId + "/batches", { method: "POST", body }), (result) => "Plan actualizado: " + result.batchCount + " bachada(s).");
    entityDialog.showModal();
  }

  function mixerFields(options, selected = null) {
    return '<label>Mezcladora<select name="mixerResourceId" data-plan-field><option value="">Sin mezcladora</option>' + options.mixers.filter((row) => row.status !== "maintenance").map((row) => '<option value="' + row.id + '" data-capacity="' + (row.batch_capacity_kg ?? "") + '"' + (row.id === selected ? " selected" : "") + '>' + escapeHtml(row.code) + ' · ' + escapeHtml(row.name) + (row.batch_capacity_kg ? ' · ' + inventoryNumber(row.batch_capacity_kg) + ' kg' : "") + '</option>').join("") + '</select></label>' +
      '<label>Tamaño de bachada (kg)<input name="batchSizeKg" type="number" min="1" step="0.001" data-plan-field placeholder="Capacidad de la mezcladora" /></label>' +
      '<label>Número de bachadas<input name="batchCount" type="number" min="1" step="1" data-plan-field placeholder="Si no hay tamaño" /></label>';
  }

  function bindPlanPreview(selector, plannedKg, options) {
    const form = $(selector);
    const preview = () => {
      const kg = plannedKg(), mixer = form.elements.mixerResourceId.selectedOptions[0];
      const size = Number(form.elements.batchSizeKg.value) || Number(mixer?.dataset.capacity) || 0;
      const count = Number(form.elements.batchCount.value) || 0;
      let text = "Indica tamaño de bachada, una mezcladora con capacidad o el número de bachadas.";
      if (kg > 0 && size > 0) { const n = Math.ceil(kg / size - 1e-9); const last = kg - size * (n - 1); text = n + " bachada(s): " + (n > 1 ? (n - 1) + " de " + inventoryNumber(size) + " kg + " : "") + inventoryNumber(Math.round(last * 1000) / 1000) + " kg."; }
      else if (kg > 0 && count > 0) text = count + " bachada(s) de " + inventoryNumber(Math.floor(kg / count * 1000) / 1000) + " kg aprox.";
      $("#feed-plan-preview").textContent = text;
    };
    form.addEventListener("input", preview); form.addEventListener("change", preview); preview();
    return options;
  }

  async function openLotModal() {
    const options = await feedOptions();
    const plant = await api("/api/production/feed/orders/" + state.feedOrderId, { cache: false });
    const profile = options.products.find((row) => row.id === plant.order.item_id) || {};
    const bagNote = profile.bag_item_id ? 'Se descontará un ' + escapeHtml(profile.bag_sku) + ' · ' + escapeHtml(profile.bag_name) + ' por bulto del almacén de la orden.' : 'El producto no tiene empaque asignado: no se descontarán costales.';
    $("#entity-modal-content").innerHTML = '<form id="feed-lot-form"><div class="modal-head"><div><span class="eyebrow">' + escapeHtml(plant.order.folio) + ' · PRODUCTO TERMINADO</span><h2>Registrar lote</h2><p class="muted">Consumido ' + inventoryNumber(plant.totals.consumedKg) + ' kg · ya ingresado ' + inventoryNumber(plant.totals.receivedKg) + ' kg.</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid"><label>Empaque<select name="packaging" id="feed-lot-packaging"><option value="bag">Bulto</option><option value="bulk"' + (profile.packaging === "bulk" ? " selected" : "") + '>Granel</option></select></label>' +
      '<label>Presentación<select name="presentation"><option value="meal"' + (plant.formula.presentation === "meal" ? " selected" : "") + '>Harina</option><option value="pellet"' + (plant.formula.presentation === "pellet" ? " selected" : "") + '>Pellet</option></select></label>' +
      '<label data-bag-field>Peso por bulto (kg)<input name="bagKg" type="number" min="0.001" step="0.001" value="' + escapeAttribute(profile.bag_kg ?? 40) + '" /></label><label data-bag-field>Número de bultos<input name="bagCount" type="number" min="1" step="1" /></label>' +
      '<label>Kg terminados<input name="totalKg" id="feed-lot-total" type="number" min="0.001" step="0.001" /></label>' +
      '<label>Lote<input name="lotNumber" maxlength="80" value="' + escapeAttribute(plant.suggestedLotNumber) + '" /></label>' +
      '<label>Almacén<select name="warehouseId">' + options.warehouses.map((row) => '<option value="' + row.id + '"' + (row.id === plant.order.warehouse_id ? " selected" : "") + '>' + escapeHtml(row.code) + ' · ' + escapeHtml(row.name) + '</option>').join("") + '</select></label></div>' +
      '<p class="muted" data-bag-field>' + bagNote + '</p><p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Guardar en almacén</button></div></form>';
    const form = $("#feed-lot-form");
    const sync = () => {
      const bag = form.elements.packaging.value === "bag";
      $$("[data-bag-field]", form).forEach((field) => field.classList.toggle("hidden", !bag));
      form.elements.totalKg.readOnly = bag;
      if (bag) { const total = Number(form.elements.bagKg.value) * Number(form.elements.bagCount.value); form.elements.totalKg.value = total > 0 ? Math.round(total * 1000) / 1000 : ""; }
    };
    form.addEventListener("input", sync); form.addEventListener("change", sync); sync();
    bindForm("#feed-lot-form", (body) => {
      if (body.packaging === "bulk") { delete body.bagKg; delete body.bagCount; }
      return api("/api/production/feed/orders/" + state.feedOrderId + "/lots", { method: "POST", body });
    }, (result) => "Lote " + result.folio + " en almacén · " + inventoryNumber(result.totalKg) + " kg.");
    entityDialog.showModal();
  }

  async function openMixerModal(id) {
    const mixer = state.feedControl.mixers.find((row) => row.id === id);
    $("#entity-modal-content").innerHTML = '<form id="feed-mixer-form"><div class="modal-head"><div><span class="eyebrow">MEZCLADORA · ' + escapeHtml(mixer.code) + '</span><h2>' + escapeHtml(mixer.name) + '</h2><p class="muted">Se usa para dividir las órdenes en bachadas.</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid"><label>Capacidad por bachada (kg)<input name="batchCapacityKg" type="number" min="1" step="0.001" required value="' + escapeAttribute(mixer.batch_capacity_kg ?? "") + '" /></label><label>Notas<input name="notes" maxlength="300" value="' + escapeAttribute(mixer.capacity_notes || "") + '" /></label></div>' +
      '<p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Guardar capacidad</button></div></form>';
    bindForm("#feed-mixer-form", (body) => api("/api/production/feed/mixers/" + id, { method: "PATCH", body }), () => "Capacidad guardada.");
    entityDialog.showModal();
  }

  // ── Lotes ──────────────────────────────────────────────────────────────────

  function lotsPage(control) {
    return contextBar("PRODUCTO TERMINADO", "Lotes", "Cada lote conserva su orden, fórmula, empaque y los lotes de ingredientes que consumió.") +
      '<section class="panel"><div class="panel-head"><div><h3>Lotes recientes</h3><p>Harina y pellet, en bulto o granel.</p></div><span>' + control.lots.length + ' LOTE(S)</span></div><div class="table-wrap embedded"><table><thead><tr><th>Lote</th><th>Producto</th><th>Presentación</th><th>Empaque</th><th>Kg</th><th>Merma acumulada</th><th>Orden</th><th>Estado</th><th></th></tr></thead><tbody>' +
      (control.lots.length ? control.lots.map((row) => '<tr><td><strong>' + escapeHtml(row.lot_number) + '</strong><small>' + formatDate(row.created_at) + '</small></td><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.formula_code) + ' v' + row.formula_version + '</small></td><td>' + escapeHtml(PRESENTATION[row.presentation] || row.presentation) + '</td><td>' + packagingText(row) + '</td><td>' + inventoryNumber(row.total_kg) + '</td><td>' + inventoryNumber(row.shrink_kg) + ' kg</td><td>' + escapeHtml(row.order_folio) + '</td><td>' + lotBadge(row.status) + '</td><td><button class="link-button" data-feed-lot="' + row.id + '">Ver</button></td></tr>').join("") : '<tr><td colspan="9">' + emptyMarkup("Sin lotes", "Los lotes aparecen al registrar producto terminado en una orden.") + '</td></tr>') + '</tbody></table></div></section>';
  }

  async function openLotDetail(id) {
    const d = await api("/api/production/feed/lots/" + id, { cache: false }), lot = d.lot;
    $("#entity-modal-content").classList.add("wide");
    $("#entity-modal-content").innerHTML = '<div><div class="modal-head"><div><span class="eyebrow">LOTE TERMINADO · ' + escapeHtml(lot.order_folio) + '</span><h2>' + escapeHtml(lot.lot_number) + '</h2><p class="muted">' + escapeHtml(lot.sku) + ' · ' + escapeHtml(lot.product_name) + ' · Fórmula ' + escapeHtml(lot.formula_code) + ' v' + lot.formula_version + '</p></div><button type="button" data-close-modal>×</button></div>' +
      '<section class="production-detail-metrics"><div><span>Kg terminados</span><strong>' + inventoryNumber(lot.total_kg) + '</strong></div><div><span>Empaque</span><strong>' + packagingText(lot) + '</strong></div><div><span>Merma de la orden</span><strong>' + inventoryNumber(d.totals.shrinkKg) + ' kg</strong></div><div><span>Entrada</span><strong>' + escapeHtml(lot.movement_folio || "Pendiente") + '</strong></div></section>' +
      '<div class="detail-section"><div class="panel-head"><div><h3>Ingredientes consumidos</h3><p>Lotes de materia prima pesados en las bachadas de la orden.</p></div><span>TRAZABILIDAD</span></div><div class="table-wrap embedded"><table><thead><tr><th>Ingrediente</th><th>Lote</th><th>Kg</th><th>Bachadas</th></tr></thead><tbody>' +
      (d.ingredients.length ? d.ingredients.map((row) => '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.item_name) + '</small></td><td>' + escapeHtml(row.lot_number || "Sin lote") + '</td><td>' + inventoryNumber(row.consumed_kg) + '</td><td>' + row.batch_count + '</td></tr>').join("") : '<tr><td colspan="4">' + emptyMarkup("Sin consumos", "La orden no tiene bachadas cerradas.") + '</td></tr>') +
      '</tbody></table></div></div>' +
      (d.packaging?.length ? '<div class="detail-section"><div class="panel-head"><div><h3>Empaque descontado</h3><p>Costales que salieron del almacén con este lote.</p></div><span>EMPAQUE</span></div><div class="table-wrap embedded"><table><thead><tr><th>Empaque</th><th>Cantidad</th><th>Salida</th></tr></thead><tbody>' +
        d.packaging.map((row) => '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.item_name) + '</small></td><td>' + inventoryNumber(row.quantity) + '</td><td>' + escapeHtml(row.movement_folio || "—") + '</td></tr>').join("") + '</tbody></table></div></div>' : "") +
      '<div class="modal-actions"><button class="button primary" type="button" data-close-modal>Cerrar</button></div></div>';
    entityDialog.showModal();
  }

  // ── Datos maestros · Producción (perfiles de artículos) ────────────────────

  async function renderProfilesMaster(switcherHtml) {
    const token = beginPageRender();
    const data = await api("/api/production/feed/profiles", { cache: false });
    if (!renderIsCurrent(token)) return;
    state.productionProfiles = data;
    const filter = state.productionProfileFilter || "all";
    const rows = filter === "all" ? data.records : data.records.filter((row) => (row.role || "none") === filter);
    const filters = [["all", "Todos", data.summary.total], ["ingredient", "Ingredientes", data.summary.ingredient], ["premix", "Premezclas", data.summary.premix],
      ["finished", "Terminados", data.summary.finished], ["packaging", "Empaques", data.summary.packaging], ["none", "Sin perfil", data.summary.withoutProfile]];
    pageContent.innerHTML = '<section class="master-hub-topbar"><div><span class="eyebrow">INFORMACIÓN BASE DEL ERP</span><h2>Datos maestros</h2><p>Catálogos relacionados con los módulos habilitados para esta empresa.</p></div></section>' + switcherHtml +
      contextBar("CONECTADO CON PRODUCCIÓN", "Perfiles de producción", "Define qué papel juega cada artículo en la planta. Las fórmulas y los lotes solo ofrecen lo que corresponde a cada papel.") +
      '<section class="metrics">' + metricCard("Ingredientes", data.summary.ingredient + data.summary.premix, data.summary.premix + " premezcla(s)", "◆") +
      metricCard("Productos terminados", data.summary.finished, "Con presentación y empaque", "▣") + metricCard("Empaques", data.summary.packaging, "Costales y etiquetas", "▤") +
      metricCard("Sin perfil", data.summary.withoutProfile, "Siguen la regla general", "?") + '</section>' +
      '<section class="panel"><div class="panel-head"><div><h3>Artículos para la planta</h3><p>Los artículos se dan de alta en Artículos; aquí se les asigna su papel.</p></div><span>' + rows.length + ' ARTÍCULO(S)</span></div>' +
      '<div class="master-filters">' + filters.map(([key, label, count]) => '<button class="master-filter' + (filter === key ? " active" : "") + '" data-profile-filter="' + key + '">' + label + ' <span>' + count + '</span></button>').join("") + '</div>' +
      '<div class="table-wrap embedded"><table><thead><tr><th>Artículo</th><th>Tipo</th><th>Papel</th><th>Detalle</th><th>Uso en fórmulas</th><th></th></tr></thead><tbody>' +
      (rows.length ? rows.map(profileRow).join("") : '<tr><td colspan="6">' + emptyMarkup("Sin artículos", "Da de alta materias primas y productos terminados en Artículos.") + '</td></tr>') + '</tbody></table></div></section>';
    pageContent.onclick = async (event) => {
      const section = event.target.closest("[data-master-hub-section]");
      if (section && section.dataset.masterHubSection !== "production_profiles") { state.masterHubSection = section.dataset.masterHubSection; state.masterHubQuery = ""; return navigate("masters_hub"); }
      const chip = event.target.closest("[data-profile-filter]");
      if (chip) { state.productionProfileFilter = chip.dataset.profileFilter; return navigate("masters_hub"); }
      const edit = event.target.closest("[data-profile-edit]");
      if (edit) openProfileModal(Number(edit.dataset.profileEdit));
    };
  }

  function profileRow(row) {
    const detail = row.role === "finished"
      ? [PRESENTATION[row.presentation], row.packaging === "bag" ? "Bulto " + inventoryNumber(row.bag_kg) + " kg" + (row.bag_sku ? " · " + row.bag_sku : " · sin costal") : PACKAGING[row.packaging], row.species, row.stage].filter(Boolean).join(" · ")
      : ["ingredient", "premix"].includes(row.role) ? [row.requires_lot ? "Exige lote" : "Lote opcional", row.max_inclusion_pct != null ? "Máx. " + inventoryNumber(row.max_inclusion_pct) + "%" : ""].filter(Boolean).join(" · ")
      : row.role === "packaging" ? "Se descuenta al registrar lotes en bulto" : "Regla general: kg y control de inventario";
    const usage = [row.ingredient_in ? row.ingredient_in + " como ingrediente" : "", row.product_of ? row.product_of + " como producto" : ""].filter(Boolean).join(" · ") || "—";
    return '<tr><td><strong>' + escapeHtml(row.sku) + '</strong><small>' + escapeHtml(row.name) + ' · ' + escapeHtml(row.unit_symbol || "sin unidad") + '</small></td><td>' + escapeHtml(ITEM_TYPE[row.item_type] || row.item_type) + '</td><td>' +
      (row.role ? '<span class="badge">● ' + ROLE[row.role] + '</span>' : '<span class="badge warn">● Sin perfil</span>') + '</td><td><small>' + escapeHtml(detail) + '</small></td><td><small>' + escapeHtml(usage) + '</small></td><td>' +
      (hasPermission("production.manage") ? '<button class="link-button" data-profile-edit="' + row.item_id + '">' + (row.role ? "Editar" : "Asignar") + '</button>' : "") + '</td></tr>';
  }

  function openProfileModal(itemId) {
    const data = state.productionProfiles, row = data.records.find((entry) => entry.item_id === itemId);
    const suggested = row.role || (row.item_type === "finished" ? "finished" : row.item_type === "consumable" ? "packaging" : "ingredient");
    const bagOptions = '<option value="">Sin costal</option>' + data.packagingItems.filter((item) => item.id !== itemId).map((item) => '<option value="' + item.id + '"' + (row.bag_item_id === item.id ? " selected" : "") + '>' + escapeHtml(item.sku) + ' · ' + escapeHtml(item.name) + '</option>').join("");
    $("#entity-modal-content").innerHTML = '<form id="feed-profile-form"><div class="modal-head"><div><span class="eyebrow">PERFIL DE PRODUCCIÓN · ' + escapeHtml(row.sku) + '</span><h2>' + escapeHtml(row.name) + '</h2><p class="muted">' + escapeHtml(ITEM_TYPE[row.item_type] || row.item_type) + ' · ' + escapeHtml(row.unit_symbol || "sin unidad") + '</p></div><button type="button" data-close-modal>×</button></div>' +
      '<div class="form-grid"><label>Papel en la planta<select name="role" id="feed-profile-role">' + Object.entries(ROLE).map(([key, label]) => '<option value="' + key + '"' + (suggested === key ? " selected" : "") + '>' + label + '</option>').join("") + '</select></label><span></span>' +
      '<label data-role="ingredient">Inclusión máxima %<input name="maxInclusionPct" type="number" min="0.0001" max="100" step="0.0001" value="' + escapeAttribute(row.max_inclusion_pct ?? "") + '" placeholder="Sin límite" /></label>' +
      '<label class="check-option" data-role="ingredient"><input type="checkbox" name="requiresLot" value="1"' + (row.requires_lot ? " checked" : "") + ' /><span><strong>Exige lote al pesar</strong><small>No deja cerrar la bachada sin lote.</small></span></label>' +
      '<label data-role="finished">Presentación<select name="presentation"><option value="">Sin definir</option><option value="meal"' + (row.presentation === "meal" ? " selected" : "") + '>Harina</option><option value="pellet"' + (row.presentation === "pellet" ? " selected" : "") + '>Pellet</option></select></label>' +
      '<label data-role="finished">Empaque<select name="packaging" id="feed-profile-packaging"><option value="">Sin definir</option><option value="bag"' + (row.packaging === "bag" ? " selected" : "") + '>Bulto</option><option value="bulk"' + (row.packaging === "bulk" ? " selected" : "") + '>Granel</option></select></label>' +
      '<label data-role="bag">Kg por bulto<input name="bagKg" type="number" min="0.001" step="0.001" value="' + escapeAttribute(row.bag_kg ?? "") + '" /></label>' +
      '<label data-role="bag">Costal que consume<select name="bagItemId">' + bagOptions + '</select></label>' +
      '<label data-role="finished">Especie<input name="species" maxlength="80" value="' + escapeAttribute(row.species || "") + '" placeholder="Bovino" /></label>' +
      '<label data-role="finished">Etapa<input name="stage" maxlength="80" value="' + escapeAttribute(row.stage || "") + '" placeholder="Engorda" /></label></div>' +
      '<label>Notas<input name="notes" maxlength="300" value="' + escapeAttribute(row.notes || "") + '" /></label>' +
      '<p class="form-error hidden"></p><div class="modal-actions"><button type="button" class="button ghost" data-close-modal>Cancelar</button><button class="button primary" type="submit">Guardar perfil</button></div></form>';
    const form = $("#feed-profile-form");
    const sync = () => {
      const role = form.elements.role.value, bag = role === "finished" && form.elements.packaging.value === "bag";
      $$("[data-role]", form).forEach((field) => {
        const kind = field.dataset.role;
        field.classList.toggle("hidden", kind === "ingredient" ? !["ingredient", "premix"].includes(role) : kind === "finished" ? role !== "finished" : !bag);
      });
    };
    form.addEventListener("change", sync); sync();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const box = $(".form-error", form), body = Object.fromEntries(new FormData(form));
      body.requiresLot = form.elements.requiresLot.checked;
      try {
        const result = await api("/api/production/feed/profiles/" + itemId, { method: "PATCH", body });
        entityDialog.close(); state.feedOptions = null;
        toast("Perfil de " + result.folio + " guardado.");
        await navigate("masters_hub");
      } catch (error) { box.textContent = error.message; box.classList.remove("hidden"); }
    };
    entityDialog.showModal();
  }

  // ── Eventos y utilidades ───────────────────────────────────────────────────

  async function handleClick(event) {
    const target = (selector) => event.target.closest(selector);
    try {
      let el;
      if ((el = target("[data-feed-view]"))) return navigate(el.dataset.feedView);
      if ((el = target("[data-feed-new]"))) return el.dataset.feedNew === "formula" ? openFormulaModal() : openOrderModal();
      if ((el = target("[data-feed-open-order]"))) { state.feedOrderId = Number(el.dataset.feedOpenOrder); return navigate("production_feed_plant"); }
      if ((el = target("[data-feed-formula]"))) return openFormulaDetail(Number(el.dataset.feedFormula));
      if ((el = target("[data-feed-formula-edit]"))) return openFormulaModal(Number(el.dataset.feedFormulaEdit));
      if ((el = target("[data-feed-formula-activate]"))) return activateFormula(Number(el.dataset.feedFormulaActivate));
      if ((el = target("[data-feed-formula-version]"))) return mutate(() => api("/api/production/feed/formulas/" + el.dataset.feedFormulaVersion + "/version", { method: "POST" }), (result) => "Borrador v" + result.version + " creado. Edítalo y actívalo.");
      if ((el = target("[data-feed-mixer]"))) return openMixerModal(Number(el.dataset.feedMixer));
      if ((el = target("[data-feed-batch-start]"))) return startBatch(Number(el.dataset.feedBatchStart));
      if ((el = target("[data-feed-batch-weigh]"))) return openWeighModal(Number(el.dataset.feedBatchWeigh));
      if ((el = target("[data-feed-order-action]"))) return orderAction(el.dataset.feedOrderAction);
      if (target("[data-feed-replan]")) return openReplanModal();
      if (target("[data-feed-lot-new]")) return openLotModal();
      if ((el = target("[data-feed-lot-complete]"))) return mutate(() => api("/api/production/feed/lots/" + el.dataset.feedLotComplete + "/complete", { method: "POST" }), (result) => "Lote " + result.folio + " en almacén.");
      if ((el = target("[data-feed-lot]"))) return openLotDetail(Number(el.dataset.feedLot));
    } catch (error) { toast(error.message, "error"); }
  }

  function bindForm(selector, send, successMessage) {
    $(selector).onsubmit = async (event) => {
      event.preventDefault();
      const form = event.currentTarget, box = $(".form-error", form);
      const body = Object.fromEntries(new FormData(form));
      try {
        const result = await send(body);
        entityDialog.close(); state.feedOptions = null; state.productionOptions = null;
        toast(successMessage(result));
        const next = state.feedNextView || state.currentView; state.feedNextView = null;
        await navigate(next);
      } catch (error) { box.textContent = error.message; box.classList.remove("hidden"); }
    };
  }

  async function mutate(work, successMessage, refresh = true) {
    try {
      const result = await work();
      state.feedOptions = null; state.productionOptions = null;
      toast(successMessage(result));
      if (refresh) await render(state.currentView);
      return result;
    } catch (error) { toast(error.message, "error"); return null; }
  }

  async function feedOptions() {
    if (!state.feedOptions) state.feedOptions = await api("/api/production/feed/options", { cache: false });
    return state.feedOptions;
  }

  function batchBadge(status) { const [label, kind] = BATCH_STATUS[status] || [status, ""]; return '<span class="badge ' + kind + '">● ' + escapeHtml(label) + '</span>'; }
  function lotBadge(status) { return status === "received" ? '<span class="badge">● En almacén</span>' : '<span class="badge warn">● Pendiente</span>'; }
  function deviationBadge(value, out) { if (value == null) return '<span class="chip">Sin pesar</span>'; return '<span class="badge ' + (out ? "danger" : "") + '">' + signed(value) + '%</span>'; }
  function signed(value) { const n = Number(value || 0); return (n > 0 ? "+" : "") + inventoryNumber(Math.round(n * 100) / 100); }
  function packagingText(row) { return row.packaging === "bag" ? inventoryNumber(row.bag_count) + ' × ' + inventoryNumber(row.bag_kg) + ' kg' : PACKAGING.bulk; }

  return { render, renderProfilesMaster, views: Object.keys(VIEWS) };
}
