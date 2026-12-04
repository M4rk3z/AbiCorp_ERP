// Producción forrajera (alimento balanceado). Se apoya en production.js e inventory.js sin modificarlos.
import * as production from "./production.js";
import * as inventory from "./inventory.js";
import { getProfile, INGREDIENT_ROLES, PRODUCT_ROLES } from "./production-profiles.js";

const { ProductionError } = production;
const PRESENTATIONS = ["meal", "pellet"];
const SUM_TOLERANCE = 0.0001;

export function options(db) {
  return {
    // Con perfil, cada lista solo ofrece el papel que corresponde; sin perfil se aplica la regla general.
    products: db.prepare(`SELECT i.id, i.sku, i.name, i.standard_cost, u.symbol AS unit_symbol, p.role, p.presentation, p.packaging,
        p.bag_kg, p.species, p.stage, p.bag_item_id, bag.sku AS bag_sku, bag.name AS bag_name
      FROM items i JOIN units_of_measure u ON u.id = i.unit_id LEFT JOIN production_item_profiles p ON p.item_id = i.id
        LEFT JOIN items bag ON bag.id = p.bag_item_id
      WHERE i.is_active = 1 AND i.production_enabled = 1 AND LOWER(u.symbol) = 'kg'
        AND (p.role IS NULL OR p.role IN ('finished', 'premix')) ORDER BY i.name`).all(),
    ingredients: db.prepare(`SELECT i.id, i.sku, i.name, i.item_type, i.standard_cost, u.symbol AS unit_symbol, p.role, p.requires_lot,
        p.max_inclusion_pct
      FROM items i JOIN units_of_measure u ON u.id = i.unit_id LEFT JOIN production_item_profiles p ON p.item_id = i.id
      WHERE i.is_active = 1 AND i.inventory_tracked = 1 AND LOWER(u.symbol) = 'kg' AND i.item_type NOT IN ('tool', 'service', 'asset')
        AND (p.role IS NULL OR p.role IN ('ingredient', 'premix')) ORDER BY i.name`).all(),
    routes: db.prepare(`SELECT r.id, r.folio, r.product_id, r.version FROM production_routes r
      WHERE r.status = 'active' ORDER BY r.id DESC`).all(),
    activeFormulas: db.prepare(`SELECT f.id, f.folio, f.code, f.version, f.name, f.product_id, f.presentation, i.sku, i.name AS product_name
      FROM feed_formulas f JOIN items i ON i.id = f.product_id WHERE f.status = 'active' ORDER BY i.name`).all(),
    mixers: listMixers(db),
    warehouses: db.prepare(`SELECT w.id, w.code, w.name FROM warehouses w WHERE w.is_active = 1 ORDER BY w.name`).all(),
  };
}

export function control(db, now = new Date()) {
  const formulas = listFormulas(db);
  const orders = listFeedOrders(db);
  const local = localCalendar(now);
  const producedSince = db.prepare("SELECT COALESCE(SUM(total_kg), 0) AS value FROM feed_lot_details WHERE status = 'received' AND created_at >= ?");
  const alerts = db.prepare(`SELECT wg.id, wg.deviation_pct, wg.tolerance_pct, wg.note, wg.weighed_at, i.sku, i.name AS item_name,
      b.batch_number, o.id AS order_id, o.folio AS order_folio
    FROM feed_batch_weighings wg JOIN items i ON i.id = wg.item_id JOIN feed_batches b ON b.id = wg.batch_id
    JOIN production_orders o ON o.id = b.order_id
    WHERE wg.out_of_tolerance = 1 AND wg.weighed_at >= ? ORDER BY wg.weighed_at DESC, wg.id DESC LIMIT 20`).all(local.weekStartUtc);
  return {
    formulas,
    orders,
    mixers: listMixers(db),
    alerts,
    lots: listLots(db).slice(0, 20),
    summary: {
      active: formulas.filter((row) => row.status === "active").length,
      draft: formulas.filter((row) => row.status === "draft").length,
      openOrders: orders.filter((row) => OPEN_ORDER_STATUSES.includes(row.status)).length,
      pendingBatches: orders.filter((row) => OPEN_ORDER_STATUSES.includes(row.status)).reduce((sum, row) => sum + Number(row.pending_batches), 0),
      tonsToday: kg(Number(producedSince.get(local.dayStartUtc).value) / 1000),
      tonsMonth: kg(Number(producedSince.get(local.monthStartUtc).value) / 1000),
      toleranceAlerts: alerts.length,
    },
  };
}

// ── Mezcladoras ──────────────────────────────────────────────────────────────

export function listMixers(db) {
  return db.prepare(`SELECT r.id, r.code, r.name, r.status, ms.batch_capacity_kg, ms.notes AS capacity_notes, ms.updated_at AS capacity_updated_at
    FROM resources r LEFT JOIN feed_mixer_settings ms ON ms.resource_id = r.id
    WHERE r.resource_type = 'machine' AND r.status <> 'inactive' ORDER BY r.name`).all();
}

export function setMixerCapacity(db, resourceId, body, userId) {
  const id = positiveId(resourceId, "mezcladora");
  const resource = db.prepare("SELECT id, code, resource_type, status FROM resources WHERE id = ?").get(id);
  if (!resource) throw new ProductionError(404, "Mezcladora no encontrada.");
  if (resource.resource_type !== "machine" || resource.status === "inactive")
    throw new ProductionError(400, "Solo una máquina activa puede configurarse como mezcladora.");
  const capacity = positiveKg(body.batchCapacityKg, "La capacidad por bachada");
  const notes = text(body.notes, 300);
  const existing = db.prepare("SELECT id FROM feed_mixer_settings WHERE resource_id = ?").get(id);
  if (existing) db.prepare("UPDATE feed_mixer_settings SET batch_capacity_kg = ?, notes = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(capacity, notes, userId, existing.id);
  else db.prepare("INSERT INTO feed_mixer_settings (resource_id, batch_capacity_kg, notes, updated_by) VALUES (?, ?, ?, ?)").run(id, capacity, notes, userId);
  return { id, folio: resource.code, batchCapacityKg: capacity };
}

// ── Órdenes con bachadas ─────────────────────────────────────────────────────

const OPEN_ORDER_STATUSES = ["planned", "released", "in_progress", "paused"];
const MAX_BATCHES = 500;

export function listFeedOrders(db) {
  return db.prepare(`SELECT fo.id AS feed_order_id, fo.order_id AS id, fo.formula_id, fo.planned_kg, fo.batch_size_kg, fo.mixer_resource_id,
      o.folio, o.status, o.produced_quantity, o.scheduled_start, o.created_at, i.sku, i.name AS product_name,
      f.folio AS formula_folio, f.code AS formula_code, f.version AS formula_version, f.presentation,
      r.code AS mixer_code, r.name AS mixer_name, w.name AS warehouse_name,
      (SELECT COUNT(*) FROM feed_batches b WHERE b.order_id = o.id AND b.status <> 'cancelled') AS batch_count,
      (SELECT COUNT(*) FROM feed_batches b WHERE b.order_id = o.id AND b.status = 'pending') AS pending_batches,
      (SELECT COUNT(*) FROM feed_batches b WHERE b.order_id = o.id AND b.status = 'closed') AS closed_batches,
      COALESCE((SELECT SUM(b.actual_kg) FROM feed_batches b WHERE b.order_id = o.id AND b.status = 'closed'), 0) AS mixed_kg
    FROM feed_orders fo JOIN production_orders o ON o.id = fo.order_id JOIN items i ON i.id = o.item_id
    JOIN feed_formulas f ON f.id = fo.formula_id JOIN warehouses w ON w.id = o.warehouse_id
    LEFT JOIN resources r ON r.id = fo.mixer_resource_id
    ORDER BY o.id DESC`).all();
}

export function createFeedOrder(db, body, userId) {
  const formula = resolveActiveFormula(db, body);
  validateFeedProduct(db, formula.product_id);
  const tons = Number(body.tons);
  if (!Number.isFinite(tons) || tons <= 0) throw new ProductionError(400, "Las toneladas a producir deben ser mayores que cero.");
  const plannedKg = kg(tons * 1000);
  const warehouseId = positiveId(body.warehouseId, "almacén");
  if (!db.prepare("SELECT id FROM warehouses WHERE id = ? AND is_active = 1").get(warehouseId)) throw new ProductionError(400, "El almacén no está disponible.");
  if (!db.prepare("SELECT id FROM production_routes WHERE id = ? AND status = 'active'").get(formula.route_id))
    throw new ProductionError(409, "La ruta de la fórmula ya no está activa. Actualiza la fórmula antes de producir.");
  const plan = buildBatchPlan(db, plannedKg, body);

  const order = production.createOrder(db, {
    itemId: formula.product_id, warehouseId, plannedQuantity: plannedKg, bomId: formula.bom_id, routeId: formula.route_id,
    demandId: body.demandId, scheduledStart: body.scheduledStart, scheduledEnd: body.scheduledEnd,
    notes: text(body.notes, 400) || `Fórmula ${formula.code} v${formula.version} · ${tons} t`,
  }, userId);
  try {
    transaction(db, () => {
      db.prepare(`INSERT INTO feed_orders (order_id, formula_id, planned_kg, batch_size_kg, mixer_resource_id, created_by)
        VALUES (?, ?, ?, ?, ?, ?)`).run(order.id, formula.id, plannedKg, plan.batchSizeKg, plan.mixerId, userId);
      insertBatches(db, order.id, plan);
    });
  } catch (error) {
    // createOrder ya confirmó su transacción: si el plan no se guarda, la orden se cancela para no dejarla huérfana.
    production.orderAction(db, order.id, { action: "cancel" }, userId);
    throw error;
  }
  return { id: order.id, folio: order.folio, plannedKg, batchCount: plan.batches.length, formulaId: formula.id };
}

export function planBatches(db, orderId, body, userId) {
  const feedOrder = getFeedOrder(db, orderId);
  if (!OPEN_ORDER_STATUSES.includes(feedOrder.status)) throw new ProductionError(409, "La orden ya no admite cambios en su plan de bachadas.");
  const started = db.prepare("SELECT COUNT(*) AS value FROM feed_batches WHERE order_id = ? AND status NOT IN ('pending', 'cancelled')").get(feedOrder.order_id).value;
  if (Number(started) > 0) throw new ProductionError(409, "Ya hay bachadas iniciadas. El plan ya no se puede cambiar.");
  const plan = buildBatchPlan(db, Number(feedOrder.planned_kg), body);
  return transaction(db, () => {
    db.prepare("DELETE FROM feed_batches WHERE order_id = ?").run(feedOrder.order_id);
    db.prepare("UPDATE feed_orders SET batch_size_kg = ?, mixer_resource_id = ? WHERE id = ?").run(plan.batchSizeKg, plan.mixerId, feedOrder.id);
    insertBatches(db, feedOrder.order_id, plan);
    return { id: feedOrder.order_id, folio: feedOrder.folio, batchCount: plan.batches.length, batchSizeKg: plan.batchSizeKg };
  });
}

export function orderPlant(db, orderId) {
  const feedOrder = getFeedOrder(db, orderId);
  const detail = production.orderDetail(db, feedOrder.order_id);
  const formula = db.prepare("SELECT id, folio, code, version, name, presentation, status, cost_per_ton FROM feed_formulas WHERE id = ?").get(feedOrder.formula_id);
  const mixer = feedOrder.mixer_resource_id
    ? db.prepare(`SELECT r.id, r.code, r.name, r.status, ms.batch_capacity_kg FROM resources r
        LEFT JOIN feed_mixer_settings ms ON ms.resource_id = r.id WHERE r.id = ?`).get(feedOrder.mixer_resource_id)
    : null;
  const batches = db.prepare(`SELECT b.*, r.code AS mixer_code, r.name AS mixer_name, u.full_name AS operator_name,
      (SELECT COUNT(*) FROM feed_batch_weighings wg WHERE wg.batch_id = b.id AND wg.actual_kg IS NOT NULL) AS weighed_lines
    FROM feed_batches b LEFT JOIN resources r ON r.id = b.mixer_resource_id LEFT JOIN users u ON u.id = b.operator_id
    WHERE b.order_id = ? ORDER BY b.batch_number`).all(feedOrder.order_id);
  const lots = db.prepare(`SELECT d.*, w.name AS warehouse_name FROM feed_lot_details d
    LEFT JOIN warehouses w ON w.id = d.warehouse_id WHERE d.order_id = ? ORDER BY d.id`).all(feedOrder.order_id);
  const totals = orderTotals(db, feedOrder.order_id);
  return {
    feedOrder: { id: feedOrder.id, orderId: feedOrder.order_id, plannedKg: feedOrder.planned_kg, batchSizeKg: feedOrder.batch_size_kg },
    formula, mixer, batches, lots, totals,
    suggestedLotNumber: suggestLotNumber(db, detail.order.item_id, formula.code),
    order: detail.order, materials: detail.materials, events: detail.events,
  };
}

// ── Lote de producto terminado ───────────────────────────────────────────────

const PACKAGINGS = ["bulk", "bag"];
const MAX_YIELD = 1.2;

export function listLots(db) {
  return db.prepare(`SELECT d.id, d.order_id, d.formula_id, d.lot_id, d.lot_number, d.presentation, d.packaging, d.bag_kg, d.bag_count,
      d.total_kg, d.consumed_kg, d.shrink_kg, d.status, d.created_at, o.folio AS order_folio, i.sku, i.name AS product_name,
      f.code AS formula_code, f.version AS formula_version, w.name AS warehouse_name, lot.status AS lot_status
    FROM feed_lot_details d JOIN production_orders o ON o.id = d.order_id JOIN items i ON i.id = o.item_id
    JOIN feed_formulas f ON f.id = d.formula_id LEFT JOIN warehouses w ON w.id = d.warehouse_id
    LEFT JOIN inventory_lots lot ON lot.id = d.lot_id
    ORDER BY d.id DESC LIMIT 300`).all();
}

export function lotDetail(db, id) {
  const lot = db.prepare(`SELECT d.*, o.folio AS order_folio, o.status AS order_status, i.sku, i.name AS product_name,
      f.folio AS formula_folio, f.code AS formula_code, f.version AS formula_version, f.name AS formula_name,
      w.name AS warehouse_name, loc.code AS location_code, mv.folio AS movement_folio, lot.status AS lot_status,
      u.full_name AS created_by_name
    FROM feed_lot_details d JOIN production_orders o ON o.id = d.order_id JOIN items i ON i.id = o.item_id
    JOIN feed_formulas f ON f.id = d.formula_id LEFT JOIN warehouses w ON w.id = d.warehouse_id
    LEFT JOIN inventory_locations loc ON loc.id = d.location_id LEFT JOIN inventory_movements mv ON mv.id = d.inventory_movement_id
    LEFT JOIN inventory_lots lot ON lot.id = d.lot_id LEFT JOIN users u ON u.id = d.created_by
    WHERE d.id = ?`).get(positiveId(id, "lote"));
  if (!lot) throw new ProductionError(404, "Lote terminado no encontrado.");
  const ingredients = db.prepare(`SELECT wg.item_id, i.sku, i.name AS item_name, wg.lot_id, lot.lot_number,
      SUM(wg.actual_kg) AS consumed_kg, COUNT(DISTINCT wg.batch_id) AS batch_count
    FROM feed_batch_weighings wg JOIN feed_batches b ON b.id = wg.batch_id JOIN items i ON i.id = wg.item_id
    LEFT JOIN inventory_lots lot ON lot.id = wg.lot_id
    WHERE b.order_id = ? AND wg.inventory_movement_id IS NOT NULL
    GROUP BY wg.item_id, i.sku, i.name, wg.lot_id, lot.lot_number ORDER BY i.name, lot.lot_number`).all(lot.order_id);
  const packaging = db.prepare(`SELECT pk.item_id, i.sku, i.name AS item_name, pk.quantity, mv.folio AS movement_folio
    FROM feed_lot_packaging pk JOIN items i ON i.id = pk.item_id LEFT JOIN inventory_movements mv ON mv.id = pk.inventory_movement_id
    WHERE pk.lot_detail_id = ? ORDER BY pk.id`).all(lot.id);
  return { lot, ingredients, packaging, totals: orderTotals(db, lot.order_id) };
}

export function registerFinishedLot(db, orderId, body, userId) {
  const feedOrder = getFeedOrder(db, orderId);
  const order = db.prepare("SELECT * FROM production_orders WHERE id = ?").get(feedOrder.order_id);
  if (!["in_progress", "paused"].includes(order.status))
    throw new ProductionError(409, order.status === "completed" ? "La orden ya está terminada. Registra los lotes antes de terminarla." : "La orden debe estar en proceso para registrar producto terminado.");
  const pending = db.prepare("SELECT lot_number FROM feed_lot_details WHERE order_id = ? AND status = 'pending'").get(order.id);
  if (pending) throw new ProductionError(409, `El lote ${pending.lot_number} quedó pendiente de entrar al almacén. Complétalo antes de registrar otro.`);
  const product = db.prepare("SELECT id, standard_cost, inventory_tracked FROM items WHERE id = ?").get(order.item_id);
  if (!product.inventory_tracked) throw new ProductionError(400, "El producto no controla inventario.");
  const formula = db.prepare("SELECT * FROM feed_formulas WHERE id = ?").get(feedOrder.formula_id);
  const profile = getProfile(db, order.item_id);

  const packaging = String(body.packaging || profile?.packaging || "");
  if (!PACKAGINGS.includes(packaging)) throw new ProductionError(400, "Elige el empaque: granel o bulto.");
  const presentation = body.presentation == null || body.presentation === "" ? formula.presentation : String(body.presentation);
  if (!PRESENTATIONS.includes(presentation)) throw new ProductionError(400, "Elige la presentación: harina o pellet.");
  let bagKg = null, bagCount = null, totalKg;
  if (packaging === "bag") {
    bagKg = positiveKg(body.bagKg == null || body.bagKg === "" ? profile?.bag_kg : body.bagKg, "El peso por bulto");
    bagCount = Number(body.bagCount);
    if (!Number.isInteger(bagCount) || bagCount < 1) throw new ProductionError(400, "El número de bultos debe ser un entero mayor que cero.");
    totalKg = kg(bagKg * bagCount);
    if (body.totalKg != null && body.totalKg !== "" && Math.abs(Number(body.totalKg) - totalKg) > 0.001)
      throw new ProductionError(400, `Los kg totales no coinciden con los bultos (${bagCount} × ${bagKg} kg = ${totalKg} kg).`);
  } else {
    totalKg = positiveKg(body.totalKg, "Los kg terminados");
  }

  const totals = orderTotals(db, order.id);
  if (totals.consumedKg <= 0) throw new ProductionError(409, "Cierra al menos una bachada antes de registrar producto terminado.");
  const maxKg = kg(totals.consumedKg * MAX_YIELD - totals.receivedKg);
  if (totalKg > maxKg + 1e-9)
    throw new ProductionError(409, `Los kg terminados superan lo razonable para lo mezclado (${totals.consumedKg} kg consumidos, ${totals.receivedKg} kg ya ingresados). Revisa la captura.`);

  const warehouseId = body.warehouseId == null || body.warehouseId === "" ? order.warehouse_id : positiveId(body.warehouseId, "almacén");
  if (!db.prepare("SELECT id FROM warehouses WHERE id = ? AND is_active = 1").get(warehouseId)) throw new ProductionError(400, "El almacén no está disponible.");
  const locationId = optionalId(body.locationId, "ubicación");
  if (locationId && !db.prepare("SELECT id FROM inventory_locations WHERE id = ? AND warehouse_id = ? AND is_active = 1").get(locationId, warehouseId))
    throw new ProductionError(400, "La ubicación no pertenece al almacén seleccionado o está inactiva.");
  const lotNumber = (text(body.lotNumber, 80) || suggestLotNumber(db, order.item_id, formula.code)).toUpperCase();
  const shrinkKg = kg(totals.consumedKg - totals.receivedKg - totalKg);
  const bagSource = packaging === "bag" && profile?.bag_item_id ? findBagStock(db, profile.bag_item_id, order.warehouse_id, bagCount) : null;

  // report y createLot no abren transacción propia: el detalle, el avance y el lote quedan juntos o no queda nada.
  const detailId = transaction(db, () => {
    const result = db.prepare(`INSERT INTO feed_lot_details
      (order_id, formula_id, lot_number, presentation, packaging, bag_kg, bag_count, total_kg, consumed_kg, shrink_kg,
       warehouse_id, location_id, progress_recorded, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(order.id, formula.id, lotNumber, presentation, packaging, bagKg, bagCount, totalKg, totals.consumedKg, shrinkKg,
        warehouseId, locationId, userId);
    const id = Number(result.lastInsertRowid);
    production.orderAction(db, order.id, { action: "report", producedQuantity: totalKg, notes: `Lote ${lotNumber}` }, userId);
    const lot = inventory.createLot(db, {
      itemId: order.item_id, lotNumber, manufacturingDate: localCalendar().date, status: "active",
      notes: `${order.folio} · ${formula.code} v${formula.version} · ${packaging === "bag" ? `${bagCount} bultos de ${bagKg} kg` : "granel"}`,
    });
    db.prepare("UPDATE feed_lot_details SET lot_id = ? WHERE id = ?").run(lot.id, id);
    if (bagSource) {
      // El costal sale en la misma transacción que el lote: si falla, no queda ni el lote ni la salida.
      const movement = inventory.postExitWithinTransaction(db, {
        itemId: profile.bag_item_id, quantity: bagCount, fromWarehouseId: order.warehouse_id, fromLocationId: bagSource.location_id,
        lotId: bagSource.lot_id, reason: `Empaque del lote ${lotNumber}`, reference: order.folio,
      }, userId);
      db.prepare(`INSERT INTO feed_lot_packaging (lot_detail_id, item_id, quantity, warehouse_id, inventory_movement_id)
        VALUES (?, ?, ?, ?, ?)`).run(id, profile.bag_item_id, bagCount, order.warehouse_id, movement.id);
    }
    return id;
  });
  return receiveLot(db, detailId, userId);
}

// Termina la entrada al almacén de un lote que quedó pendiente.
export function completeFinishedLot(db, id, userId) {
  const detail = db.prepare("SELECT * FROM feed_lot_details WHERE id = ?").get(positiveId(id, "lote"));
  if (!detail) throw new ProductionError(404, "Lote terminado no encontrado.");
  if (detail.status !== "pending") throw new ProductionError(409, "El lote ya entró al almacén.");
  return receiveLot(db, detail.id, userId);
}

function receiveLot(db, detailId, userId) {
  const detail = db.prepare("SELECT * FROM feed_lot_details WHERE id = ?").get(detailId);
  if (!detail.progress_recorded || !detail.lot_id) throw new ProductionError(409, "El lote no terminó de registrarse. Revisa la orden con el supervisor.");
  const result = production.orderAction(db, detail.order_id, {
    action: "receipt", quantity: Number(detail.total_kg), warehouseId: detail.warehouse_id, locationId: detail.location_id,
    lotId: detail.lot_id, notes: `Lote ${detail.lot_number}`,
  }, userId);
  db.prepare("UPDATE feed_lot_details SET inventory_movement_id = ?, status = 'received' WHERE id = ?").run(result.movement.id, detail.id);
  return { id: detail.id, folio: detail.lot_number, lotId: detail.lot_id, totalKg: Number(detail.total_kg), shrinkKg: Number(detail.shrink_kg), status: "received" };
}

// Busca una sola existencia (ubicación y lote) que alcance para los costales; avisa cuánto hay si no alcanza.
function findBagStock(db, itemId, warehouseId, quantity) {
  const rows = db.prepare(`SELECT b.location_id, b.lot_id, b.quantity - b.reserved_quantity AS available, i.sku
    FROM inventory_balances b JOIN items i ON i.id = b.item_id
    WHERE b.item_id = ? AND b.warehouse_id = ? AND b.quantity - b.reserved_quantity > 0
    ORDER BY b.quantity - b.reserved_quantity DESC`).all(itemId, warehouseId);
  const source = rows.find((row) => Number(row.available) + 1e-9 >= quantity);
  if (source) return source;
  const sku = rows[0]?.sku ?? db.prepare("SELECT sku FROM items WHERE id = ?").get(itemId)?.sku;
  const total = rows.reduce((sum, row) => sum + Number(row.available), 0);
  throw new ProductionError(409, `No hay costales suficientes de ${sku} en el almacén de la orden: se necesitan ${quantity} y hay ${kg(total)}${rows.length > 1 ? " repartidos en varias ubicaciones o lotes" : ""}. No se registró nada.`);
}

function orderTotals(db, orderId) {
  const consumed = db.prepare(`SELECT COALESCE(SUM(wg.actual_kg), 0) AS value FROM feed_batch_weighings wg
    JOIN feed_batches b ON b.id = wg.batch_id WHERE b.order_id = ? AND wg.inventory_movement_id IS NOT NULL`).get(orderId).value;
  const received = db.prepare("SELECT COALESCE(SUM(total_kg), 0) AS value FROM feed_lot_details WHERE order_id = ?").get(orderId).value;
  return { consumedKg: kg(consumed), receivedKg: kg(received), shrinkKg: kg(Number(consumed) - Number(received)) };
}

// Folio sugerido AAMMDD-CLAVE-## con consecutivo por día y clave de fórmula.
function suggestLotNumber(db, itemId, code) {
  const prefix = `${localCalendar().compact}-${code}-`;
  const used = db.prepare("SELECT lot_number FROM inventory_lots WHERE item_id = ? AND UPPER(lot_number) LIKE ?").all(itemId, `${prefix}%`)
    .map((row) => Number(String(row.lot_number).slice(prefix.length))).filter(Number.isInteger);
  return `${prefix}${String((used.length ? Math.max(...used) : 0) + 1).padStart(2, "0")}`;
}

// Día, mes y semana en hora de México, con sus límites en UTC para comparar contra CURRENT_TIMESTAMP.
function localCalendar(now = new Date(), timeZone = "America/Mexico_City") {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(now).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  const offsetMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(now.getTime() / 1000) * 1000;
  const utc = (ms) => new Date(ms - offsetMs).toISOString().slice(0, 19).replace("T", " ");
  const dayMs = Date.UTC(parts.year, parts.month - 1, parts.day);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`,
    compact: `${String(parts.year).slice(2)}${pad(parts.month)}${pad(parts.day)}`,
    dayStartUtc: utc(dayMs),
    monthStartUtc: utc(Date.UTC(parts.year, parts.month - 1, 1)),
    weekStartUtc: utc(dayMs - 6 * 86400000),
  };
}

// ── Pesaje por bachada ───────────────────────────────────────────────────────

export function batchDetail(db, batchId) {
  const batch = db.prepare(`SELECT b.*, o.folio AS order_folio, o.status AS order_status, o.warehouse_id AS order_warehouse_id,
      fo.formula_id, f.code AS formula_code, f.version AS formula_version, i.sku, i.name AS product_name,
      r.code AS mixer_code, r.name AS mixer_name, u.full_name AS operator_name
    FROM feed_batches b JOIN production_orders o ON o.id = b.order_id JOIN feed_orders fo ON fo.order_id = b.order_id
    JOIN feed_formulas f ON f.id = fo.formula_id JOIN items i ON i.id = o.item_id
    LEFT JOIN resources r ON r.id = b.mixer_resource_id LEFT JOIN users u ON u.id = b.operator_id
    WHERE b.id = ?`).get(positiveId(batchId, "bachada"));
  if (!batch) throw new ProductionError(404, "Bachada no encontrada.");
  const weighings = db.prepare(`SELECT wg.*, i.sku, i.name AS item_name, lot.lot_number, w.name AS warehouse_name,
      loc.code AS location_code, mv.folio AS movement_folio, u.full_name AS weighed_by_name
    FROM feed_batch_weighings wg JOIN items i ON i.id = wg.item_id
    LEFT JOIN feed_formula_lines fl ON fl.id = wg.formula_line_id
    LEFT JOIN inventory_lots lot ON lot.id = wg.lot_id LEFT JOIN warehouses w ON w.id = wg.warehouse_id
    LEFT JOIN inventory_locations loc ON loc.id = wg.location_id LEFT JOIN inventory_movements mv ON mv.id = wg.inventory_movement_id
    LEFT JOIN users u ON u.id = wg.weighed_by
    WHERE wg.batch_id = ? ORDER BY COALESCE(fl.sequence, 0), wg.id`).all(batch.id);
  const stockQuery = db.prepare(`SELECT bal.warehouse_id, bal.location_id, bal.lot_id, lot.lot_number, loc.code AS location_code,
      bal.quantity - bal.reserved_quantity AS available_kg
    FROM inventory_balances bal LEFT JOIN inventory_lots lot ON lot.id = bal.lot_id
    LEFT JOIN inventory_locations loc ON loc.id = bal.location_id
    WHERE bal.item_id = ? AND bal.quantity - bal.reserved_quantity > 0
      AND (bal.lot_id IS NULL OR lot.status IN ('active', 'quarantine'))
    ORDER BY bal.warehouse_id, lot.lot_number`);
  return { batch, weighings: weighings.map((row) => ({ ...row, stock: stockQuery.all(row.item_id) })) };
}

export function startBatch(db, batchId, body, userId) {
  const batch = getBatch(db, batchId);
  if (batch.status !== "pending") throw new ProductionError(409, "La bachada ya fue iniciada.");
  const order = db.prepare("SELECT * FROM production_orders WHERE id = ?").get(batch.order_id);
  if (order.status === "planned") throw new ProductionError(409, "Primero libera la orden para iniciar sus bachadas.");
  if (order.status === "paused") throw new ProductionError(409, "La orden está en pausa. Reanúdala para iniciar la bachada.");
  if (!["released", "in_progress"].includes(order.status)) throw new ProductionError(409, "La orden ya no admite bachadas.");
  const open = db.prepare("SELECT batch_number FROM feed_batches WHERE order_id = ? AND status IN ('in_progress', 'posting')").get(batch.order_id);
  if (open) throw new ProductionError(409, `Termina la bachada ${open.batch_number} antes de iniciar otra.`);
  const mixerId = body.mixerResourceId == null || body.mixerResourceId === "" ? batch.mixer_resource_id : positiveId(body.mixerResourceId, "mezcladora");
  if (mixerId) {
    const mixer = db.prepare("SELECT resource_type, status FROM resources WHERE id = ?").get(mixerId);
    if (!mixer || mixer.resource_type !== "machine" || mixer.status === "inactive") throw new ProductionError(400, "La mezcladora no está disponible.");
    if (mixer.status === "maintenance") throw new ProductionError(409, "La mezcladora está en mantenimiento. Elige otra o espera a que se libere.");
  }
  const feedOrder = db.prepare("SELECT formula_id FROM feed_orders WHERE order_id = ?").get(batch.order_id);
  const lines = db.prepare("SELECT * FROM feed_formula_lines WHERE formula_id = ? ORDER BY sequence, id").all(feedOrder.formula_id);
  const materials = db.prepare("SELECT id, item_id FROM production_order_materials WHERE order_id = ?").all(batch.order_id);
  const prepared = lines.map((line) => {
    const material = materials.find((row) => row.item_id === line.item_id);
    if (!material) throw new ProductionError(409, "La orden no tiene todos los ingredientes de la fórmula. Revisa su lista de materiales.");
    return { line, materialId: material.id, theoreticalKg: kg(Number(line.inclusion_pct) / 100 * Number(batch.planned_kg)) };
  });
  return transaction(db, () => {
    // startOrder no abre transacción propia, por eso puede ir dentro de esta.
    if (order.status === "released") production.orderAction(db, order.id, { action: "start" }, userId);
    db.prepare(`UPDATE feed_batches SET status = 'in_progress', mixer_resource_id = ?, operator_id = ?, started_at = CURRENT_TIMESTAMP
      WHERE id = ?`).run(mixerId ?? null, userId, batch.id);
    const insert = db.prepare(`INSERT INTO feed_batch_weighings
      (batch_id, formula_line_id, item_id, order_material_id, theoretical_kg, tolerance_pct, warehouse_id) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const row of prepared) insert.run(batch.id, row.line.id, row.line.item_id, row.materialId, row.theoreticalKg, row.line.tolerance_pct, order.warehouse_id);
    return { id: batch.id, folio: `${order.folio}-B${batch.batch_number}`, status: "in_progress", lines: prepared.length };
  });
}

export function saveWeighings(db, batchId, body, userId) {
  const batch = getBatch(db, batchId);
  if (!["in_progress", "posting"].includes(batch.status)) throw new ProductionError(409, "La bachada no está en pesaje.");
  const rows = Array.isArray(body.weighings) ? body.weighings : [];
  if (!rows.length) throw new ProductionError(400, "Captura al menos un pesaje.");
  const existing = db.prepare(`SELECT wg.*, i.sku FROM feed_batch_weighings wg JOIN items i ON i.id = wg.item_id WHERE wg.batch_id = ?`).all(batch.id);
  const updates = rows.map((row) => {
    const itemId = positiveId(row.itemId, "ingrediente");
    const current = existing.find((entry) => entry.item_id === itemId);
    if (!current) throw new ProductionError(400, "El ingrediente no pertenece a esta bachada.");
    if (current.inventory_movement_id) throw new ProductionError(409, `El pesaje de ${current.sku} ya se descontó del inventario y no se puede cambiar.`);
    const actualKg = Number(row.actualKg);
    if (row.actualKg === "" || row.actualKg == null || !Number.isFinite(actualKg) || actualKg < 0) throw new ProductionError(400, `Captura un peso válido para ${current.sku}.`);
    const warehouseId = row.warehouseId == null || row.warehouseId === "" ? current.warehouse_id : positiveId(row.warehouseId, "almacén");
    if (!db.prepare("SELECT id FROM warehouses WHERE id = ? AND is_active = 1").get(warehouseId)) throw new ProductionError(400, "El almacén no está disponible.");
    const locationId = optionalId(row.locationId, "ubicación");
    if (locationId && !db.prepare("SELECT id FROM inventory_locations WHERE id = ? AND warehouse_id = ? AND is_active = 1").get(locationId, warehouseId))
      throw new ProductionError(400, "La ubicación no pertenece al almacén seleccionado o está inactiva.");
    const lotId = optionalId(row.lotId, "lote");
    if (lotId && !db.prepare("SELECT id FROM inventory_lots WHERE id = ? AND item_id = ? AND status IN ('active', 'quarantine')").get(lotId, itemId))
      throw new ProductionError(400, `El lote no pertenece a ${current.sku} o no está disponible.`);
    const theoretical = Number(current.theoretical_kg);
    const deviation = theoretical > 0 ? round((kg(actualKg) - theoretical) / theoretical * 100) : (actualKg > 0 ? 100 : 0);
    const outOfTolerance = Math.abs(deviation) > Number(current.tolerance_pct) + 1e-9 ? 1 : 0;
    const note = row.note === undefined ? current.note : text(row.note, 300);
    if (outOfTolerance && !note)
      throw new ProductionError(400, `${current.sku} está fuera de tolerancia (${deviation > 0 ? "+" : ""}${round(deviation)}% contra ±${current.tolerance_pct}%). Agrega una nota.`);
    return { id: current.id, actualKg: kg(actualKg), warehouseId, locationId, lotId, deviation, outOfTolerance, note };
  });
  return transaction(db, () => {
    const update = db.prepare(`UPDATE feed_batch_weighings SET actual_kg = ?, warehouse_id = ?, location_id = ?, lot_id = ?, deviation_pct = ?,
      out_of_tolerance = ?, note = ?, weighed_by = ?, weighed_at = CURRENT_TIMESTAMP WHERE id = ?`);
    for (const row of updates) update.run(row.actualKg, row.warehouseId, row.locationId, row.lotId, row.deviation, row.outOfTolerance, row.note, userId, row.id);
    return refreshBatchTotals(db, batch.id);
  });
}

export function closeBatch(db, batchId, userId) {
  const batch = getBatch(db, batchId);
  if (!["in_progress", "posting"].includes(batch.status)) throw new ProductionError(409, "La bachada no está en pesaje.");
  const order = db.prepare("SELECT * FROM production_orders WHERE id = ?").get(batch.order_id);
  if (!["released", "in_progress", "paused"].includes(order.status)) throw new ProductionError(409, "La orden no admite consumos en su estado actual.");
  const weighings = db.prepare(`SELECT wg.*, i.sku FROM feed_batch_weighings wg JOIN items i ON i.id = wg.item_id
    WHERE wg.batch_id = ? ORDER BY wg.id`).all(batch.id);
  const missing = weighings.filter((row) => row.actual_kg == null).map((row) => row.sku);
  if (missing.length) throw new ProductionError(409, `Faltan por pesar: ${missing.join(", ")}.`);
  const unexplained = weighings.filter((row) => row.out_of_tolerance && !row.note).map((row) => row.sku);
  if (unexplained.length) throw new ProductionError(409, `Agrega una nota a los pesajes fuera de tolerancia: ${unexplained.join(", ")}.`);
  const pending = weighings.filter((row) => !row.inventory_movement_id && Number(row.actual_kg) > 0);
  const withoutLot = pending.filter((row) => !row.lot_id && getProfile(db, row.item_id)?.requires_lot).map((row) => row.sku);
  if (withoutLot.length) throw new ProductionError(409, `Elige el lote de: ${withoutLot.join(", ")}. Su perfil exige trazabilidad por lote.`);
  prevalidateConsumption(db, pending);

  if (batch.status !== "posting") db.prepare("UPDATE feed_batches SET status = 'posting' WHERE id = ?").run(batch.id);
  let posted = 0;
  for (const row of pending) {
    try {
      const result = production.orderAction(db, order.id, {
        action: "consume", materialId: row.order_material_id, quantity: Number(row.actual_kg),
        warehouseId: row.warehouse_id, locationId: row.location_id, lotId: row.lot_id,
        notes: `Bachada ${batch.batch_number}${row.note ? ` · ${row.note}` : ""}`,
      }, userId);
      db.prepare("UPDATE feed_batch_weighings SET inventory_movement_id = ? WHERE id = ?").run(result.movement.id, row.id);
      posted += 1;
    } catch (error) {
      // Cada consumo confirma su propia transacción: lo ya descontado queda registrado y el reintento sigue con lo pendiente.
      const message = `Se descontaron ${posted} de ${pending.length} ingredientes. Corrige ${row.sku} y vuelve a cerrar la bachada. ${error.message}`;
      throw new ProductionError(error.status || 409, message);
    }
  }
  return transaction(db, () => {
    const totals = refreshBatchTotals(db, batch.id);
    db.prepare("UPDATE feed_batches SET status = 'closed', closed_at = CURRENT_TIMESTAMP WHERE id = ?").run(batch.id);
    return { ...totals, status: "closed", posted };
  });
}

// Revisa todo antes de mover inventario, para no dejar una bachada a medias por falta de existencia.
function prevalidateConsumption(db, rows) {
  const byMaterial = new Map();
  const byStockKey = new Map();
  for (const row of rows) {
    if (!row.order_material_id) throw new ProductionError(409, `${row.sku} no está en la lista de materiales de la orden.`);
    byMaterial.set(row.order_material_id, (byMaterial.get(row.order_material_id) || 0) + Number(row.actual_kg));
    const key = [row.item_id, row.warehouse_id, row.location_id ?? 0, row.lot_id ?? 0].join(":");
    const entry = byStockKey.get(key) || { row, quantity: 0 };
    entry.quantity += Number(row.actual_kg);
    byStockKey.set(key, entry);
  }
  for (const [materialId, quantity] of byMaterial) {
    const material = db.prepare(`SELECT m.required_quantity, m.consumed_quantity, i.sku FROM production_order_materials m
      JOIN items i ON i.id = m.item_id WHERE m.id = ?`).get(materialId);
    if (Number(material.consumed_quantity) + quantity > Number(material.required_quantity) * 1.5 + 1e-9)
      throw new ProductionError(409, `El consumo de ${material.sku} supera en más de 50% lo requerido por la orden.`);
  }
  const blockedLots = rows.filter((row) => row.lot_id
    && !db.prepare("SELECT id FROM inventory_lots WHERE id = ? AND item_id = ? AND status IN ('active', 'quarantine')").get(row.lot_id, row.item_id));
  if (blockedLots.length) throw new ProductionError(409, `El lote de ${blockedLots.map((row) => row.sku).join(", ")} ya no está disponible. Elige otro lote. No se descontó nada.`);
  const shortages = [];
  for (const { row, quantity } of byStockKey.values()) {
    const balance = db.prepare(`SELECT quantity - reserved_quantity AS available FROM inventory_balances
      WHERE item_id = ? AND warehouse_id = ? AND COALESCE(location_id, 0) = ? AND COALESCE(lot_id, 0) = ?`)
      .get(row.item_id, row.warehouse_id, row.location_id ?? 0, row.lot_id ?? 0);
    const available = Number(balance?.available ?? 0);
    if (available + 1e-9 < quantity) shortages.push(`${row.sku} (necesita ${kg(quantity)} kg, hay ${kg(available)} kg${row.lot_id ? " en el lote" : ""})`);
  }
  if (shortages.length) throw new ProductionError(409, `No hay existencia suficiente: ${shortages.join("; ")}. No se descontó nada.`);
}

function refreshBatchTotals(db, batchId) {
  const totals = db.prepare(`SELECT COALESCE(SUM(actual_kg), 0) AS actual_kg, COALESCE(SUM(out_of_tolerance), 0) AS out_count,
      COUNT(*) AS lines, COUNT(actual_kg) AS weighed FROM feed_batch_weighings WHERE batch_id = ?`).get(batchId);
  db.prepare("UPDATE feed_batches SET actual_kg = ?, out_of_tolerance_count = ? WHERE id = ?").run(kg(totals.actual_kg), Number(totals.out_count), batchId);
  const batch = db.prepare("SELECT b.id, b.batch_number, b.planned_kg, o.folio FROM feed_batches b JOIN production_orders o ON o.id = b.order_id WHERE b.id = ?").get(batchId);
  return { id: batch.id, folio: `${batch.folio}-B${batch.batch_number}`, plannedKg: Number(batch.planned_kg), actualKg: kg(totals.actual_kg),
    outOfTolerance: Number(totals.out_count), weighedLines: Number(totals.weighed), lines: Number(totals.lines) };
}

function getBatch(db, batchId) {
  const batch = db.prepare("SELECT * FROM feed_batches WHERE id = ?").get(positiveId(batchId, "bachada"));
  if (!batch) throw new ProductionError(404, "Bachada no encontrada.");
  return batch;
}

function resolveActiveFormula(db, body) {
  if (body.formulaId != null && body.formulaId !== "") {
    const formula = db.prepare("SELECT * FROM feed_formulas WHERE id = ?").get(positiveId(body.formulaId, "fórmula"));
    if (!formula) throw new ProductionError(404, "Fórmula no encontrada.");
    if (formula.status !== "active" || !formula.bom_id) throw new ProductionError(409, "Solo se puede producir con una fórmula activa.");
    return formula;
  }
  const productId = positiveId(body.productId, "producto");
  const formula = db.prepare("SELECT * FROM feed_formulas WHERE product_id = ? AND status = 'active' ORDER BY version DESC LIMIT 1").get(productId);
  if (!formula || !formula.bom_id) throw new ProductionError(409, "El producto necesita una fórmula activa.");
  return formula;
}

// Tamaño de bachada: el capturado en la orden, si no la capacidad de la mezcladora, si no un número de bachadas a mano.
function buildBatchPlan(db, plannedKg, body) {
  const mixerId = optionalId(body.mixerResourceId, "mezcladora");
  let capacity = null;
  if (mixerId) {
    const mixer = db.prepare(`SELECT r.id, r.resource_type, r.status, ms.batch_capacity_kg FROM resources r
      LEFT JOIN feed_mixer_settings ms ON ms.resource_id = r.id WHERE r.id = ?`).get(mixerId);
    if (!mixer || mixer.resource_type !== "machine" || mixer.status === "inactive") throw new ProductionError(400, "La mezcladora no está disponible.");
    if (mixer.status === "maintenance") throw new ProductionError(409, "La mezcladora está en mantenimiento. Elige otra o espera a que se libere.");
    capacity = mixer.batch_capacity_kg == null ? null : Number(mixer.batch_capacity_kg);
  }
  const requestedSize = body.batchSizeKg == null || body.batchSizeKg === "" ? null : positiveKg(body.batchSizeKg, "El tamaño de bachada");
  if (requestedSize && capacity && requestedSize > capacity + 1e-9)
    throw new ProductionError(400, `El tamaño de bachada supera la capacidad de la mezcladora (${capacity} kg).`);
  const batchSizeKg = requestedSize ?? capacity;
  let sizes;
  if (batchSizeKg) {
    const count = Math.ceil(plannedKg / batchSizeKg - 1e-9);
    if (count > MAX_BATCHES) throw new ProductionError(400, `El plan daría ${count} bachadas. Revisa el tamaño de bachada.`);
    sizes = Array.from({ length: count }, (_, index) => index < count - 1 ? batchSizeKg : kg(plannedKg - batchSizeKg * (count - 1)));
  } else {
    const count = Number(body.batchCount);
    if (body.batchCount == null || body.batchCount === "") throw new ProductionError(400, "Indica el tamaño de bachada, una mezcladora con capacidad o el número de bachadas.");
    if (!Number.isInteger(count) || count < 1 || count > MAX_BATCHES) throw new ProductionError(400, `El número de bachadas debe ser un entero entre 1 y ${MAX_BATCHES}.`);
    const each = Math.floor(plannedKg / count * 1000) / 1000;
    sizes = Array.from({ length: count }, (_, index) => index < count - 1 ? each : kg(plannedKg - each * (count - 1)));
  }
  return { mixerId, batchSizeKg: batchSizeKg ?? null, batches: sizes };
}

function insertBatches(db, orderId, plan) {
  const insert = db.prepare("INSERT INTO feed_batches (order_id, batch_number, mixer_resource_id, planned_kg) VALUES (?, ?, ?, ?)");
  plan.batches.forEach((plannedKg, index) => insert.run(orderId, index + 1, plan.mixerId, plannedKg));
}

function getFeedOrder(db, orderId) {
  const row = db.prepare(`SELECT fo.*, o.folio, o.status FROM feed_orders fo JOIN production_orders o ON o.id = fo.order_id
    WHERE fo.order_id = ?`).get(positiveId(orderId, "orden"));
  if (!row) throw new ProductionError(404, "Orden de planta no encontrada.");
  return row;
}

export function listFormulas(db) {
  return db.prepare(`SELECT f.id, f.folio, f.code, f.product_id, f.version, f.name, f.species, f.stage, f.presentation,
      f.route_id, f.bom_id, f.base_kg, f.status, f.cost_per_ton, f.activated_at, f.created_at, f.updated_at,
      i.sku, i.name AS product_name, b.folio AS bom_folio, r.folio AS route_folio,
      (SELECT COUNT(*) FROM feed_formula_lines l WHERE l.formula_id = f.id) AS line_count,
      COALESCE((SELECT SUM(l.inclusion_pct) FROM feed_formula_lines l WHERE l.formula_id = f.id), 0) AS total_pct,
      COALESCE((SELECT SUM(l.inclusion_pct * 10 * ci.standard_cost) FROM feed_formula_lines l
        JOIN items ci ON ci.id = l.item_id WHERE l.formula_id = f.id), 0) AS current_cost_per_ton
    FROM feed_formulas f JOIN items i ON i.id = f.product_id
    LEFT JOIN production_boms b ON b.id = f.bom_id LEFT JOIN production_routes r ON r.id = f.route_id
    ORDER BY i.name, f.version DESC`).all().map(withRoundedTotals);
}

export function formulaDetail(db, id) {
  const formula = db.prepare(`SELECT f.*, i.sku, i.name AS product_name, b.folio AS bom_folio, r.folio AS route_folio,
      ua.full_name AS activated_by_name, uc.full_name AS created_by_name
    FROM feed_formulas f JOIN items i ON i.id = f.product_id
    LEFT JOIN production_boms b ON b.id = f.bom_id LEFT JOIN production_routes r ON r.id = f.route_id
    LEFT JOIN users ua ON ua.id = f.activated_by LEFT JOIN users uc ON uc.id = f.created_by
    WHERE f.id = ?`).get(positiveId(id, "fórmula"));
  if (!formula) throw new ProductionError(404, "Fórmula no encontrada.");
  const lines = db.prepare(`SELECT l.*, i.sku, i.name AS item_name, i.item_type, i.standard_cost
    FROM feed_formula_lines l JOIN items i ON i.id = l.item_id
    WHERE l.formula_id = ? ORDER BY l.sequence, l.id`).all(formula.id)
    .map((line) => ({ ...line, kg_per_ton: round(line.inclusion_pct * 10), cost_per_ton: money(line.inclusion_pct * 10 * line.standard_cost) }));
  const totalPct = round(lines.reduce((sum, line) => sum + Number(line.inclusion_pct), 0));
  const currentCostPerTon = money(lines.reduce((sum, line) => sum + line.cost_per_ton, 0));
  return { formula, lines, totalPct, currentCostPerTon };
}

export function createFormula(db, body, userId) {
  const productId = positiveId(body.productId, "producto");
  validateFeedProduct(db, productId);
  const header = cleanHeader(db, body, productId);
  const lines = cleanLines(db, body.lines, productId);
  if (db.prepare("SELECT id FROM feed_formulas WHERE product_id = ? AND status = 'draft'").get(productId))
    throw new ProductionError(409, "Ese producto ya tiene una fórmula en borrador. Edítala o actívala antes de crear otra.");
  return transaction(db, () => insertFormula(db, productId, nextVersion(db, productId), header, lines, userId));
}

export function updateFormula(db, id, body, userId) {
  const formula = getFormula(db, id);
  if (formula.status !== "draft") throw new ProductionError(409, "Solo se puede editar una fórmula en borrador. Crea una nueva versión.");
  if (body.productId != null && body.productId !== "" && Number(body.productId) !== formula.product_id)
    throw new ProductionError(400, "No se puede cambiar el producto de una fórmula. Crea una fórmula nueva.");
  const header = cleanHeader(db, body, formula.product_id);
  const lines = cleanLines(db, body.lines, formula.product_id);
  return transaction(db, () => {
    db.prepare(`UPDATE feed_formulas SET code = ?, name = ?, species = ?, stage = ?, presentation = ?, route_id = ?,
      notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(header.code, header.name, header.species, header.stage, header.presentation, header.routeId, header.notes, formula.id);
    db.prepare("DELETE FROM feed_formula_lines WHERE formula_id = ?").run(formula.id);
    insertLines(db, formula.id, lines);
    return { id: formula.id, folio: formula.folio, version: formula.version, status: formula.status };
  });
}

export function newFormulaVersion(db, id, userId) {
  const source = getFormula(db, id);
  if (db.prepare("SELECT id FROM feed_formulas WHERE product_id = ? AND status = 'draft'").get(source.product_id))
    throw new ProductionError(409, "Ese producto ya tiene una fórmula en borrador. Edítala o actívala antes de crear otra.");
  const lines = db.prepare("SELECT item_id, inclusion_pct, tolerance_pct, notes FROM feed_formula_lines WHERE formula_id = ? ORDER BY sequence, id").all(source.id)
    .map((row) => ({ itemId: row.item_id, inclusionPct: row.inclusion_pct, tolerancePct: row.tolerance_pct, notes: row.notes }));
  const header = { code: source.code, name: source.name, species: source.species, stage: source.stage,
    presentation: source.presentation, routeId: source.route_id, notes: source.notes };
  return transaction(db, () => insertFormula(db, source.product_id, nextVersion(db, source.product_id), header, lines, userId));
}

export function activateFormula(db, id, userId) {
  const formula = getFormula(db, id);
  if (formula.status !== "draft") throw new ProductionError(409, "Solo se puede activar una fórmula en borrador.");
  validateFeedProduct(db, formula.product_id);
  const lines = db.prepare(`SELECT l.item_id, l.inclusion_pct, i.standard_cost FROM feed_formula_lines l
    JOIN items i ON i.id = l.item_id WHERE l.formula_id = ? ORDER BY l.sequence, l.id`).all(formula.id);
  if (!lines.length) throw new ProductionError(400, "Agrega al menos un ingrediente a la fórmula.");
  for (const line of lines) validateIngredient(db, line.item_id, formula.product_id);
  const total = lines.reduce((sum, line) => sum + Number(line.inclusion_pct), 0);
  if (Math.abs(total - 100) > SUM_TOLERANCE)
    throw new ProductionError(400, `La suma de inclusiones debe dar 100%. Hoy suma ${round(total)}%.`);
  if (!formula.route_id) throw new ProductionError(409, "Asigna a la fórmula la ruta del proceso antes de activarla.");
  if (!db.prepare("SELECT id FROM production_routes WHERE id = ? AND product_id = ? AND status = 'active'").get(formula.route_id, formula.product_id))
    throw new ProductionError(409, "La ruta asignada ya no está activa para este producto. Elige una ruta activa.");

  const baseKg = Number(formula.base_kg);
  const bomLines = lines.map((line) => ({ componentItemId: line.item_id, quantity: round(line.inclusion_pct / 100 * baseKg), scrapRate: 0 }));
  const bomId = findReusableBom(db, formula, baseKg, bomLines)
    ?? production.createBom(db, {
      productId: formula.product_id, version: bomVersion(formula), outputQuantity: baseKg, status: "active",
      lines: bomLines, notes: `Generada desde la fórmula ${formula.folio} (${formula.code} v${formula.version}).`,
    }, userId).id;
  const costPerTon = money(lines.reduce((sum, line) => sum + line.inclusion_pct * 10 * Number(line.standard_cost), 0));

  return transaction(db, () => {
    db.prepare("UPDATE feed_formulas SET status = 'obsolete', updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND status = 'active' AND id <> ?")
      .run(formula.product_id, formula.id);
    db.prepare(`UPDATE feed_formulas SET status = 'active', bom_id = ?, cost_per_ton = ?, activated_at = CURRENT_TIMESTAMP,
      activated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(bomId, costPerTon, userId, formula.id);
    const bom = db.prepare("SELECT folio FROM production_boms WHERE id = ?").get(bomId);
    return { id: formula.id, folio: formula.folio, status: "active", bomId, bomFolio: bom.folio, costPerTon };
  });
}

// Si una activación anterior creó la lista de materiales pero no alcanzó a ligarla, se reutiliza en lugar de duplicarla.
function findReusableBom(db, formula, baseKg, bomLines) {
  const bom = db.prepare("SELECT * FROM production_boms WHERE product_id = ? AND version = ?").get(formula.product_id, bomVersion(formula));
  if (!bom) return null;
  const linked = db.prepare("SELECT id FROM feed_formulas WHERE bom_id = ? AND id <> ?").get(bom.id, formula.id);
  const existing = db.prepare("SELECT component_item_id, quantity FROM production_bom_lines WHERE bom_id = ?").all(bom.id);
  const same = !linked && bom.status === "active" && Math.abs(Number(bom.output_quantity) - baseKg) < 1e-6
    && existing.length === bomLines.length
    && bomLines.every((line) => existing.some((row) => row.component_item_id === line.componentItemId && Math.abs(Number(row.quantity) - line.quantity) < 1e-6));
  if (!same) throw new ProductionError(409, `Ya existe la lista de materiales ${bom.folio} con la versión ${bomVersion(formula)} y no coincide con esta fórmula.`);
  return bom.id;
}

function insertFormula(db, productId, version, header, lines, userId) {
  try {
    const result = db.prepare(`INSERT INTO feed_formulas
      (folio, code, product_id, version, name, species, stage, presentation, route_id, notes, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(placeholder("FOR"), header.code, productId, version, header.name, header.species, header.stage,
        header.presentation, header.routeId, header.notes, userId);
    const id = Number(result.lastInsertRowid);
    const folio = autoFolio("FOR-", id);
    db.prepare("UPDATE feed_formulas SET folio = ? WHERE id = ?").run(folio, id);
    insertLines(db, id, lines);
    return { id, folio, version, status: "draft" };
  } catch (error) { constraint(error, "Ya existe esa versión de la fórmula."); }
}

function insertLines(db, formulaId, lines) {
  const insert = db.prepare(`INSERT INTO feed_formula_lines (formula_id, item_id, sequence, inclusion_pct, tolerance_pct, notes)
    VALUES (?, ?, ?, ?, ?, ?)`);
  lines.forEach((line, index) => insert.run(formulaId, line.itemId, (index + 1) * 10, line.inclusionPct, line.tolerancePct, line.notes));
}

function cleanHeader(db, body, productId) {
  const code = text(body.code, 12).toUpperCase().replace(/\s+/g, "");
  if (!code) throw new ProductionError(400, "La clave de la fórmula es obligatoria.");
  if (!/^[A-Z0-9-]{1,12}$/.test(code)) throw new ProductionError(400, "La clave solo admite letras, números y guiones (máximo 12).");
  const name = text(body.name, 120);
  if (!name) throw new ProductionError(400, "El nombre de la fórmula es obligatorio.");
  const presentation = String(body.presentation || "");
  if (!PRESENTATIONS.includes(presentation)) throw new ProductionError(400, "Elige la presentación: harina o pellet.");
  const routeId = optionalId(body.routeId, "ruta");
  if (routeId && !db.prepare("SELECT id FROM production_routes WHERE id = ? AND product_id = ?").get(routeId, productId))
    throw new ProductionError(400, "La ruta no corresponde al producto de la fórmula.");
  return { code, name, species: text(body.species, 80), stage: text(body.stage, 80), presentation, routeId, notes: text(body.notes, 500) };
}

function cleanLines(db, rows, productId) {
  const lines = Array.isArray(rows) ? rows.map((row) => ({
    itemId: positiveId(row.itemId, "ingrediente"),
    inclusionPct: percentValue(row.inclusionPct, "La inclusión", true),
    tolerancePct: row.tolerancePct == null || row.tolerancePct === "" ? 2 : percentValue(row.tolerancePct, "La tolerancia", false),
    notes: text(row.notes, 200),
  })) : [];
  if (!lines.length) throw new ProductionError(400, "Agrega al menos un ingrediente a la fórmula.");
  if (new Set(lines.map((line) => line.itemId)).size !== lines.length) throw new ProductionError(400, "No repitas ingredientes en la misma fórmula.");
  for (const line of lines) {
    const { sku, profile } = validateIngredient(db, line.itemId, productId);
    if (profile?.max_inclusion_pct != null && line.inclusionPct > Number(profile.max_inclusion_pct) + SUM_TOLERANCE)
      throw new ProductionError(400, `${sku} admite como máximo ${Number(profile.max_inclusion_pct)}% de inclusión.`);
  }
  const total = lines.reduce((sum, line) => sum + line.inclusionPct, 0);
  if (total > 100 + SUM_TOLERANCE) throw new ProductionError(400, `La suma de inclusiones no puede pasar de 100%. Hoy suma ${round(total)}%.`);
  return lines;
}

function validateFeedProduct(db, productId) {
  const product = db.prepare(`SELECT i.id, u.symbol FROM items i LEFT JOIN units_of_measure u ON u.id = i.unit_id
    WHERE i.id = ? AND i.is_active = 1 AND i.production_enabled = 1`).get(productId);
  if (!product) throw new ProductionError(400, "El producto no existe o no está habilitado para producción.");
  if (String(product.symbol || "").toLowerCase() !== "kg") throw new ProductionError(400, "El producto debe manejarse en kilogramos (kg).");
  const profile = getProfile(db, productId);
  if (profile && !PRODUCT_ROLES.includes(profile.role))
    throw new ProductionError(400, "El artículo no tiene perfil de producto terminado ni de premezcla. Revísalo en Datos maestros → Producción.");
}

function validateIngredient(db, itemId, productId) {
  if (itemId === productId) throw new ProductionError(400, "El producto no puede ser ingrediente de sí mismo.");
  const item = db.prepare(`SELECT i.sku, i.item_type, u.symbol FROM items i LEFT JOIN units_of_measure u ON u.id = i.unit_id
    WHERE i.id = ? AND i.is_active = 1 AND i.inventory_tracked = 1`).get(itemId);
  if (!item) throw new ProductionError(400, "Un ingrediente no existe, está inactivo o no controla inventario.");
  if (["tool", "service", "asset"].includes(item.item_type)) throw new ProductionError(400, `${item.sku} no es un material: herramientas, servicios y activos no van en una fórmula.`);
  if (String(item.symbol || "").toLowerCase() !== "kg") throw new ProductionError(400, `El ingrediente ${item.sku} debe manejarse en kilogramos (kg).`);
  const profile = getProfile(db, itemId);
  if (profile && !INGREDIENT_ROLES.includes(profile.role))
    throw new ProductionError(400, `${item.sku} no tiene perfil de ingrediente ni de premezcla. Revísalo en Datos maestros → Producción.`);
  return { sku: item.sku, profile };
}

function getFormula(db, id) {
  const formula = db.prepare("SELECT * FROM feed_formulas WHERE id = ?").get(positiveId(id, "fórmula"));
  if (!formula) throw new ProductionError(404, "Fórmula no encontrada.");
  return formula;
}

function nextVersion(db, productId) {
  return Number(db.prepare("SELECT COALESCE(MAX(version), 0) AS value FROM feed_formulas WHERE product_id = ?").get(productId).value) + 1;
}

function withRoundedTotals(row) { return { ...row, total_pct: round(row.total_pct), current_cost_per_ton: money(row.current_cost_per_ton) }; }
function bomVersion(formula) { return `F${formula.version}`; }
function positiveId(value, label = "registro") { const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new ProductionError(400, `Selecciona un ${label} válido.`); return n; }
function optionalId(value, label) { return value == null || value === "" ? null : positiveId(value, label); }
function percentValue(value, label, strict) {
  const n = Number(value);
  if (value === "" || value == null || !Number.isFinite(n) || n < 0 || n > 100 || (strict && n === 0))
    throw new ProductionError(400, `${label} debe ser un porcentaje ${strict ? "mayor que 0 y hasta 100" : "entre 0 y 100"}.`);
  return round(n);
}
function text(value, max) { return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : ""; }
function positiveKg(value, label) { const n = Number(value); if (value === "" || value == null || !Number.isFinite(n) || n <= 0) throw new ProductionError(400, `${label} debe ser mayor que cero.`); return kg(n); }
function kg(value) { return Math.round((Number(value) + Number.EPSILON) * 1000) / 1000; }
function round(value) { return Math.round((Number(value) + Number.EPSILON) * 1e6) / 1e6; }
function money(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }
function placeholder(kind) { return `AUTO-${kind}-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
function autoFolio(prefix, id) { return `${prefix}${String(id).padStart(6, "0")}`; }
function transaction(db, work) { db.exec("BEGIN IMMEDIATE"); try { const result = work(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } }
function constraint(error, message) { const value = String(error?.message ?? ""); if (value.includes("UNIQUE constraint failed") || value.includes("duplicate key")) throw new ProductionError(409, message); if (value.includes("FOREIGN KEY constraint failed") || value.includes("foreign key")) throw new ProductionError(400, "Una relación seleccionada no es válida."); throw error; }
