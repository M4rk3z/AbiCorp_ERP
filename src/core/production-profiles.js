// Perfiles de producción: el papel que juega cada artículo en la planta (ingrediente, premezcla, terminado o empaque).
// Se suman encima de items sin modificar su tipo; un artículo sin perfil sigue las reglas generales.
import { ProductionError } from "./production.js";

export const PROFILE_ROLES = ["ingredient", "premix", "finished", "packaging"];
export const INGREDIENT_ROLES = ["ingredient", "premix"];
export const PRODUCT_ROLES = ["finished", "premix"];
const KG_ROLES = ["ingredient", "premix", "finished"];
const PRESENTATIONS = ["meal", "pellet"];
const PACKAGINGS = ["bulk", "bag"];
const ROLE_LABELS = { ingredient: "ingrediente", premix: "premezcla", finished: "producto terminado", packaging: "empaque" };

export function listProfiles(db) {
  const records = db.prepare(`SELECT i.id AS item_id, i.sku, i.name, i.item_type, i.is_active, i.production_enabled, i.inventory_tracked,
      u.symbol AS unit_symbol, p.id AS profile_id, p.role, p.requires_lot, p.max_inclusion_pct, p.presentation, p.packaging,
      p.bag_kg, p.bag_item_id, bag.sku AS bag_sku, bag.name AS bag_name, p.species, p.stage, p.notes, p.updated_at,
      (SELECT COUNT(DISTINCT fl.formula_id) FROM feed_formula_lines fl JOIN feed_formulas f ON f.id = fl.formula_id
        WHERE fl.item_id = i.id AND f.status IN ('draft', 'active')) AS ingredient_in,
      (SELECT COUNT(*) FROM feed_formulas f WHERE f.product_id = i.id AND f.status IN ('draft', 'active')) AS product_of
    FROM items i LEFT JOIN units_of_measure u ON u.id = i.unit_id
    LEFT JOIN production_item_profiles p ON p.item_id = i.id
    LEFT JOIN items bag ON bag.id = p.bag_item_id
    WHERE p.id IS NOT NULL OR (i.is_active = 1 AND i.item_type IN ('finished', 'raw_material', 'consumable'))
    ORDER BY CASE WHEN p.id IS NULL THEN 1 ELSE 0 END, i.name`).all();
  const count = (role) => records.filter((row) => row.role === role).length;
  return {
    records,
    packagingItems: records.filter((row) => row.role === "packaging" && row.is_active)
      .map((row) => ({ id: row.item_id, sku: row.sku, name: row.name, unit_symbol: row.unit_symbol })),
    summary: {
      total: records.length, ingredient: count("ingredient"), premix: count("premix"), finished: count("finished"),
      packaging: count("packaging"), withoutProfile: records.filter((row) => !row.role).length,
    },
  };
}

export function getProfile(db, itemId) {
  return db.prepare("SELECT * FROM production_item_profiles WHERE item_id = ?").get(itemId) ?? null;
}

export function saveProfile(db, itemId, body, userId) {
  const id = positiveId(itemId, "artículo");
  const item = db.prepare(`SELECT i.id, i.sku, i.is_active, i.production_enabled, i.inventory_tracked, u.symbol
    FROM items i LEFT JOIN units_of_measure u ON u.id = i.unit_id WHERE i.id = ?`).get(id);
  if (!item) throw new ProductionError(404, "Artículo no encontrado.");
  if (!item.is_active) throw new ProductionError(400, `${item.sku} está inactivo. Actívalo en Datos maestros antes de asignarle un perfil.`);
  const role = String(body.role || "");
  if (!PROFILE_ROLES.includes(role)) throw new ProductionError(400, "Elige el papel del artículo: ingrediente, premezcla, producto terminado o empaque.");
  if (!item.inventory_tracked) throw new ProductionError(400, `${item.sku} no controla inventario y no puede usarse en la planta.`);
  if (KG_ROLES.includes(role) && String(item.symbol || "").toLowerCase() !== "kg")
    throw new ProductionError(400, `Como ${ROLE_LABELS[role]}, ${item.sku} debe manejarse en kilogramos (kg).`);
  if (role === "finished" && !item.production_enabled)
    throw new ProductionError(400, `Marca "Disponible en producción" en el artículo ${item.sku} antes de hacerlo producto terminado.`);
  checkRoleChange(db, item, role);

  const isIngredient = INGREDIENT_ROLES.includes(role);
  const isFinished = role === "finished";
  const profile = {
    role,
    requiresLot: isIngredient && (body.requiresLot === true || body.requiresLot === 1 || body.requiresLot === "1") ? 1 : 0,
    maxInclusionPct: isIngredient ? optionalPercent(body.maxInclusionPct) : null,
    presentation: isFinished ? optionalEnum(body.presentation, PRESENTATIONS, "Elige la presentación: harina o pellet.") : null,
    packaging: isFinished ? optionalEnum(body.packaging, PACKAGINGS, "Elige el empaque: granel o bulto.") : null,
    bagKg: null, bagItemId: null,
    species: isFinished ? text(body.species, 80) : "",
    stage: isFinished ? text(body.stage, 80) : "",
    notes: text(body.notes, 300),
  };
  if (isFinished && profile.packaging === "bag") {
    profile.bagKg = optionalPositive(body.bagKg, "El peso por bulto");
    if (profile.bagKg == null) throw new ProductionError(400, "Indica los kg por bulto del producto.");
    profile.bagItemId = body.bagItemId == null || body.bagItemId === "" ? null : positiveId(body.bagItemId, "empaque");
    if (profile.bagItemId) {
      if (profile.bagItemId === id) throw new ProductionError(400, "El producto no puede ser su propio empaque.");
      const bag = db.prepare(`SELECT i.sku, i.is_active, i.inventory_tracked, p.role FROM items i
        LEFT JOIN production_item_profiles p ON p.item_id = i.id WHERE i.id = ?`).get(profile.bagItemId);
      if (!bag || !bag.is_active || !bag.inventory_tracked) throw new ProductionError(400, "El empaque no existe, está inactivo o no controla inventario.");
      if (bag.role !== "packaging") throw new ProductionError(400, `${bag.sku} no tiene perfil de empaque. Asígnaselo primero.`);
    }
  }

  const existing = getProfile(db, id);
  const values = [profile.role, profile.requiresLot, profile.maxInclusionPct, profile.presentation, profile.packaging, profile.bagKg,
    profile.bagItemId, profile.species, profile.stage, profile.notes, userId];
  if (existing) {
    db.prepare(`UPDATE production_item_profiles SET role = ?, requires_lot = ?, max_inclusion_pct = ?, presentation = ?, packaging = ?,
      bag_kg = ?, bag_item_id = ?, species = ?, stage = ?, notes = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(...values, existing.id);
  } else {
    db.prepare(`INSERT INTO production_item_profiles (role, requires_lot, max_inclusion_pct, presentation, packaging, bag_kg, bag_item_id,
      species, stage, notes, updated_by, item_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, id);
  }
  return { id, folio: item.sku, role, created: !existing };
}

// Un cambio de papel no puede dejar fórmulas vigentes con un artículo en el lugar equivocado.
function checkRoleChange(db, item, role) {
  if (!INGREDIENT_ROLES.includes(role)) {
    const asIngredient = db.prepare(`SELECT f.code FROM feed_formula_lines fl JOIN feed_formulas f ON f.id = fl.formula_id
      WHERE fl.item_id = ? AND f.status IN ('draft', 'active') ORDER BY f.code LIMIT 3`).all(item.id).map((row) => row.code);
    if (asIngredient.length) throw new ProductionError(409, `${item.sku} es ingrediente en las fórmulas ${asIngredient.join(", ")}. Quítalo de ellas antes de cambiar su papel.`);
  }
  if (!PRODUCT_ROLES.includes(role)) {
    const asProduct = db.prepare("SELECT code FROM feed_formulas WHERE product_id = ? AND status IN ('draft', 'active') ORDER BY code LIMIT 3")
      .all(item.id).map((row) => row.code);
    if (asProduct.length) throw new ProductionError(409, `${item.sku} es el producto de las fórmulas ${asProduct.join(", ")}. Archívalas antes de cambiar su papel.`);
  }
}

function positiveId(value, label) { const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new ProductionError(400, `Selecciona un ${label} válido.`); return n; }
function text(value, max) { return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : ""; }
function optionalEnum(value, allowed, message) {
  if (value == null || value === "") return null;
  if (!allowed.includes(String(value))) throw new ProductionError(400, message);
  return String(value);
}
function optionalPositive(value, label) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new ProductionError(400, `${label} debe ser mayor que cero.`);
  return Math.round(n * 1000) / 1000;
}
function optionalPercent(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw new ProductionError(400, "La inclusión máxima debe estar entre 0 y 100%.");
  return Math.round(n * 1e6) / 1e6;
}
