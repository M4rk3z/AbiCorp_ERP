import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createProductionModule } from "../public/modules/production.js";

const appSource = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const moduleSource = readFileSync(new URL("../public/modules/production.js", import.meta.url), "utf8");
const stylesSource = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const hostile = '<img src=x onerror="alert(1)">';

const control = {
  summary: { active: 1, draft: 0, openOrders: 1, pendingBatches: 3, tonsToday: 2.01, tonsMonth: 12.5, toleranceAlerts: 1 },
  formulas: [{ id: 1, folio: "FOR-000001", code: "ENG01", version: 2, name: hostile, species: "Bovino", stage: "Engorda", presentation: "pellet", status: "active", total_pct: 100, line_count: 3, cost_per_ton: 8195, current_cost_per_ton: 8195, bom_folio: "BOM-000002", sku: "PT-1", product_name: "Engorda pellet" }],
  orders: [{ id: 7, folio: "OP-000007", status: "in_progress", planned_kg: 10000, mixed_kg: 3000, produced_quantity: 0, batch_count: 4, closed_batches: 1, pending_batches: 3, formula_code: "ENG01", formula_version: 2, presentation: "pellet", sku: "PT-1", product_name: hostile, mixer_name: "Mezcladora 1", warehouse_name: "Materias primas" }],
  mixers: [{ id: 3, code: "MAQ-1", name: "Mezcladora 1", status: "available", batch_capacity_kg: 3000 }],
  alerts: [{ id: 1, order_folio: "OP-000007", batch_number: 1, sku: "MAIZ", deviation_pct: 2.08, tolerance_pct: 2, note: hostile, weighed_at: "2026-12-03 10:00:00" }],
  lots: [{ id: 5, lot_number: "261203-ENG01-01", sku: "PT-1", formula_code: "ENG01", formula_version: 2, presentation: "pellet", packaging: "bag", bag_count: 25, bag_kg: 40, total_kg: 1000, shrink_kg: 16, order_folio: "OP-000007", status: "received", created_at: "2026-12-03 11:00:00" }],
};
const plant = {
  feedOrder: { id: 1, orderId: 7, plannedKg: 10000, batchSizeKg: 3000 },
  formula: { id: 1, code: "ENG01", version: 2, presentation: "pellet" },
  mixer: { id: 3, name: "Mezcladora 1", batch_capacity_kg: 3000 },
  order: { id: 7, folio: "OP-000007", status: "in_progress", sku: "PT-1", item_name: "Engorda pellet", warehouse_name: "Materias primas", warehouse_id: 1 },
  totals: { consumedKg: 3016, receivedKg: 1000, shrinkKg: 2016 },
  batches: [
    { id: 11, batch_number: 1, planned_kg: 3000, actual_kg: 3016, status: "closed", weighed_lines: 3, out_of_tolerance_count: 1, mixer_name: "Mezcladora 1" },
    { id: 12, batch_number: 2, planned_kg: 3000, actual_kg: 0, status: "in_progress", weighed_lines: 1, out_of_tolerance_count: 0, mixer_name: "Mezcladora 1" },
    { id: 13, batch_number: 3, planned_kg: 3000, actual_kg: 0, status: "pending", weighed_lines: 0, out_of_tolerance_count: 0, mixer_name: "Mezcladora 1" },
  ],
  lots: [{ id: 5, lot_number: "261203-ENG01-01", presentation: "pellet", packaging: "bag", bag_count: 25, bag_kg: 40, total_kg: 1000, warehouse_name: "PT", status: "received", created_at: "2026-12-03 11:00:00" }],
  suggestedLotNumber: "261203-ENG01-02",
};

const profiles = {
  records: [
    { item_id: 21, sku: "MP-1", name: hostile, item_type: "raw_material", unit_symbol: "kg", role: "ingredient", requires_lot: 1, max_inclusion_pct: 80, ingredient_in: 2, product_of: 0 },
    { item_id: 22, sku: "PT-1", name: "Engorda pellet", item_type: "finished", unit_symbol: "kg", role: "finished", presentation: "pellet", packaging: "bag", bag_kg: 40, bag_sku: "CON-1", species: "Bovino", stage: "Engorda", ingredient_in: 0, product_of: 1 },
    { item_id: 23, sku: "CON-9", name: "Etiqueta", item_type: "consumable", unit_symbol: "pza", role: null, ingredient_in: 0, product_of: 0 },
  ],
  packagingItems: [],
  summary: { total: 3, ingredient: 1, premix: 0, finished: 1, packaging: 0, withoutProfile: 1 },
};

function createModule(permissions = []) {
  const pageContent = { innerHTML: "", onclick: null };
  const state = { feedOrderId: 7, currentView: "production_feed", user: { permissions } };
  const module = createProductionModule({
    $: () => null, $$: () => [], state, pageContent,
    api: async (path) => (path.startsWith("/api/production/feed/orders/") ? plant : path === "/api/production/feed/profiles" ? profiles : control),
    hasPermission: (code) => permissions.includes(code),
    entityDialog: { open: false, showModal() {}, close() {} },
    confirmAction: async () => true, beginPageRender: () => 1, renderIsCurrent: () => true, navigate: async () => {},
    escapeHtml, escapeAttribute: escapeHtml, toast() {}, formatDate: (value) => String(value),
    inventoryNumber: (value) => Number(value || 0).toLocaleString("es-MX", { maximumFractionDigits: 6 }),
    money: (value) => Number(value || 0).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
    emptyMarkup: (title, detail) => `<div class="empty"><strong>${title}</strong><span>${detail}</span></div>`,
    metricCard: (label, value) => `<article class="metric-card"><span>${label}</span><strong>${value}</strong></article>`,
    productionStatusBadge: (status) => `<span class="badge">${status}</span>`,
    productionFactoryScene: () => '<div class="production-factory"></div>',
  });
  return { module, pageContent };
}

test("el tablero de planta usa los componentes de Producción", async () => {
  const { module, pageContent } = createModule(["production.view", "production.manage"]);
  await module.render("production_feed");
  const page = pageContent.innerHTML;
  assert.match(page, /class="trade-command production"/);
  assert.match(page, /class="master-domain-switcher"/);
  assert.match(page, /class="metrics"/);
  assert.match(page, /Toneladas hoy/);
  assert.match(page, /class="production-order-card status-in_progress"/);
  assert.match(page, /data-feed-open-order="7"/);
  assert.match(page, /data-feed-new="order"/);
  assert.match(page, /data-feed-mixer="3"/);
  assert.equal(typeof pageContent.onclick, "function");
});

test("las cuatro secciones se renderizan y escapan los datos del servidor", async () => {
  const { module, pageContent } = createModule(["production.view", "production.manage", "production.execute", "production.close"]);
  for (const [view, expected] of [["production_feed", /Alertas de tolerancia/], ["production_feed_formulas", /Fórmulas por producto/],
    ["production_feed_plant", /Bachadas/], ["production_feed_lots", /Lotes recientes/]]) {
    await module.render(view);
    assert.match(pageContent.innerHTML, expected, view);
    assert.equal(pageContent.innerHTML.includes(hostile), false, view);
  }
  assert.deepEqual(module.views, ["production_feed", "production_feed_formulas", "production_feed_plant", "production_feed_lots"]);
});

test("la orden en planta muestra acciones según el estado de cada bachada", async () => {
  const { module, pageContent } = createModule(["production.view", "production.execute"]);
  await module.render("production_feed_plant");
  const page = pageContent.innerHTML;
  assert.match(page, /class="production-detail-metrics"/);
  assert.match(page, /data-feed-batch-weigh="11"[^>]*>Ver pesaje/);
  assert.match(page, /data-feed-batch-weigh="12"[^>]*>Pesar/);
  assert.doesNotMatch(page, /data-feed-batch-start/, "no ofrece iniciar mientras otra bachada está abierta");
  assert.match(page, /data-feed-lot-new/);
  assert.doesNotMatch(page, /data-feed-replan/);
});

test("sin permisos de gestión no se ofrecen acciones de escritura", async () => {
  const { module, pageContent } = createModule(["production.view"]);
  await module.render("production_feed_formulas");
  assert.doesNotMatch(pageContent.innerHTML, /data-feed-new=|data-feed-formula-version|data-feed-formula-activate/);
  await module.render("production_feed_plant");
  assert.doesNotMatch(pageContent.innerHTML, /data-feed-batch-start|data-feed-lot-new|data-feed-order-action/);
});

test("Producción es un grupo del menú con la planta adentro", () => {
  const group = html.match(/<section class="nav-group[^"]*nav-group-production"[^]*?<\/section>/)?.[0] ?? "";
  assert.match(group, /<span>Producción<\/span>/);
  for (const view of ["production_control", "production_feed", "production_feed_formulas", "production_feed_plant", "production_feed_lots"]) {
    assert.match(group, new RegExp(`class="nav-item" data-view="${view}" data-permission="production.view"`), view);
  }
  assert.doesNotMatch(html, /nav-direct" data-view="production_/);
  assert.match(appSource, /productionFeedViews\.forEach\(\(view\) => productionViews\.add\(view\)\)/);
  assert.match(appSource, /else if \(productionFeedViews\.has\(view\)\) await renderProductionFeed\(view\);\n\s+else if \(productionViews\.has\(view\)\) await renderProduction\(view\);/);
  assert.match(appSource, /import\("\.\/modules\/production\.js\?v=\d{8}-\d{2}"\)/);
  assert.match(moduleSource, /^export function createProductionModule\(context\)/m);
});

test("los estilos de planta van en un bloque propio y solo usan variables existentes", () => {
  const marker = "/* ── Producción forrajera (public/modules/production.js)";
  const start = stylesSource.indexOf(marker);
  assert.ok(start > 0);
  const block = stylesSource.slice(start);
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b|rgba?\(|font-family|box-shadow/i);
  assert.doesNotMatch(moduleSource, /style="(?!width:)/);
});

test("Datos maestros muestra los perfiles de producción y respeta permisos", async () => {
  const manager = createModule(["production.view", "production.manage"]);
  await manager.module.renderProfilesMaster('<section class="master-domain-switcher"></section>');
  const page = manager.pageContent.innerHTML;
  assert.match(page, /Perfiles de producción/);
  assert.match(page, /class="master-filters"/);
  assert.match(page, /data-profile-filter="none"/);
  assert.match(page, /Exige lote · Máx\. 80%/);
  assert.match(page, /Bulto 40 kg · CON-1/);
  assert.match(page, /badge warn">● Sin perfil/);
  assert.match(page, /data-profile-edit="23"[^>]*>Asignar/);
  assert.equal(page.includes(hostile), false);
  const viewer = createModule(["production.view"]);
  await viewer.module.renderProfilesMaster("");
  assert.doesNotMatch(viewer.pageContent.innerHTML, /data-profile-edit/);
});

test("la sección de perfiles se engancha en Datos maestros solo agregando líneas", () => {
  assert.ok(appSource.includes('if (hasModuleAccess("production") && hasPermission("production.view")) sections.push("production_profiles");'));
  assert.ok(appSource.includes('if (type === "production_profiles") return renderProductionProfilesMaster(sections, structureControl, maintenanceControl);'));
  assert.match(appSource, /function masterDomainCard\(type, records, active\) \{\r?\n\s+if \(type === "production_profiles"\) return productionProfilesDomainCard\(active\);/);
});
