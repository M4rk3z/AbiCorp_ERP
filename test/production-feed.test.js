import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApplication } from "../src/app.js";

let app, server, baseUrl, dataDir;
let admin;
const ids = {};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "abicorp-feed-test-"));
  app = createApplication({ dataDir, initialAdminUser: "admin", initialAdminPassword: "Cambiar123!" });
  server = createServer(app.handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  admin = await signIn("admin", "Cambiar123!", "NuevaSegura2026!");

  const units = (await admin.request("/api/catalogs/units")).data.records;
  const currencies = (await admin.request("/api/catalogs/currencies")).data.records;
  ids.kg = units.find((unit) => unit.code === "KG").id;
  ids.pza = units.find((unit) => unit.code === "PZA").id;
  ids.mxn = currencies.find((currency) => currency.code === "MXN").id;

  ids.product = await createItem("Engorda pellet granel", "finished", ids.kg, 0, { production_enabled: true, sales_enabled: true });
  ids.secondProduct = await createItem("Iniciador harina", "finished", ids.kg, 0, { production_enabled: true });
  ids.pieceProduct = await createItem("Bloque mineral", "finished", ids.pza, 0, { production_enabled: true });
  ids.corn = await createItem("Maíz amarillo", "raw_material", ids.kg, 6.5);
  ids.soy = await createItem("Pasta de soya", "raw_material", ids.kg, 11);
  ids.premix = await createItem("Premezcla vitamínica", "raw_material", ids.kg, 80);
  ids.bag = await createItem("Costal 40 kg", "consumable", ids.pza, 7);

  const route = await admin.request("/api/production/routes", {
    method: "POST",
    body: { productId: ids.product, version: "1.0", status: "active", operations: [{ sequence: 10, name: "Molienda y mezclado", setupMinutes: 0, runMinutes: 0 }] },
  });
  assert.equal(route.response.status, 201, route.data.error);
  ids.route = route.data.id;
  const otherRoute = await admin.request("/api/production/routes", {
    method: "POST",
    body: { productId: ids.secondProduct, version: "1.0", status: "active", operations: [{ sequence: 10, name: "Mezclado", setupMinutes: 0, runMinutes: 0 }] },
  });
  ids.otherRoute = otherRoute.data.id;
  ids.warehouse = await createWarehouse();
  ids.mixer = await createMachine("Mezcladora horizontal 1", "available");
  ids.mixerDown = await createMachine("Mezcladora vertical 2", "maintenance");
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const formulaBody = (overrides = {}) => ({
  productId: ids.product, code: "eng 01", name: "Engorda pellet", species: "Bovino", stage: "Engorda",
  presentation: "pellet", routeId: ids.route,
  lines: [
    { itemId: ids.corn, inclusionPct: 70, tolerancePct: 2 },
    { itemId: ids.soy, inclusionPct: 29.5, tolerancePct: 2 },
    { itemId: ids.premix, inclusionPct: 0.5, tolerancePct: 0.5 },
  ],
  ...overrides,
});

test("las opciones solo ofrecen productos e ingredientes en kilogramos", async () => {
  const options = await admin.request("/api/production/feed/options");
  assert.equal(options.response.status, 200);
  assert.equal(options.data.products.some((row) => row.id === ids.product), true);
  assert.equal(options.data.products.some((row) => row.id === ids.pieceProduct), false);
  assert.equal(options.data.ingredients.some((row) => row.id === ids.corn), true);
  assert.equal(options.data.ingredients.some((row) => row.id === ids.bag), false);
});

test("valida la captura de la fórmula en el servidor", async () => {
  const cases = [
    [formulaBody({ lines: [] }), 400, /al menos un ingrediente/],
    [formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 50 }, { itemId: ids.corn, inclusionPct: 50 }] }), 400, /No repitas/],
    [formulaBody({ lines: [{ itemId: ids.product, inclusionPct: 100 }] }), 400, /sí mismo/],
    [formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 0 }] }), 400, /mayor que 0/],
    [formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 70 }, { itemId: ids.soy, inclusionPct: 40 }] }), 400, /no puede pasar de 100%/],
    [formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 100, tolerancePct: 120 }] }), 400, /tolerancia/],
    [formulaBody({ lines: [{ itemId: ids.bag, inclusionPct: 100 }] }), 400, /kilogramos/],
    [formulaBody({ productId: ids.pieceProduct }), 400, /kilogramos/],
    [formulaBody({ code: "" }), 400, /clave/],
    [formulaBody({ code: "ENG#1" }), 400, /letras, números y guiones/],
    [formulaBody({ name: "" }), 400, /nombre/],
    [formulaBody({ presentation: "liquido" }), 400, /harina o pellet/],
    [formulaBody({ routeId: ids.otherRoute }), 400, /ruta no corresponde/],
  ];
  for (const [body, status, message] of cases) {
    const result = await admin.request("/api/production/feed/formulas", { method: "POST", body });
    assert.equal(result.response.status, status, JSON.stringify(body));
    assert.match(result.data.error, message);
  }
});

test("crea, edita y activa una fórmula generando su lista de materiales", async () => {
  const created = await admin.request("/api/production/feed/formulas", { method: "POST", body: formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 70 }, { itemId: ids.soy, inclusionPct: 20 }] }) });
  assert.equal(created.response.status, 201, created.data.error);
  assert.match(created.data.folio, /^FOR-\d{6}$/);
  assert.equal(created.data.version, 1);
  assert.equal(created.data.status, "draft");
  ids.formulaV1 = created.data.id;

  const duplicateDraft = await admin.request("/api/production/feed/formulas", { method: "POST", body: formulaBody() });
  assert.equal(duplicateDraft.response.status, 409);

  const incomplete = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/activate`, { method: "POST" });
  assert.equal(incomplete.response.status, 400);
  assert.match(incomplete.data.error, /debe dar 100%\. Hoy suma 90%/);

  const changeProduct = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}`, { method: "PATCH", body: formulaBody({ productId: ids.secondProduct }) });
  assert.equal(changeProduct.response.status, 400);

  const noRoute = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}`, { method: "PATCH", body: formulaBody({ routeId: "" }) });
  assert.equal(noRoute.response.status, 200, noRoute.data.error);
  const missingRoute = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/activate`, { method: "POST" });
  assert.equal(missingRoute.response.status, 409);
  assert.match(missingRoute.data.error, /ruta/);

  const edited = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}`, { method: "PATCH", body: formulaBody() });
  assert.equal(edited.response.status, 200, edited.data.error);

  const detail = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.data.formula.code, "ENG01");
  assert.equal(detail.data.totalPct, 100);
  assert.equal(detail.data.lines.length, 3);
  assert.equal(detail.data.lines.find((line) => line.item_id === ids.premix).kg_per_ton, 5);
  // 700 kg × 6.5 + 295 kg × 11 + 5 kg × 80 = 4,550 + 3,245 + 400
  assert.equal(detail.data.currentCostPerTon, 8195);

  const activated = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/activate`, { method: "POST" });
  assert.equal(activated.response.status, 200, activated.data.error);
  assert.equal(activated.data.status, "active");
  assert.equal(activated.data.costPerTon, 8195);
  assert.match(activated.data.bomFolio, /^BOM-\d{6}$/);
  ids.bomV1 = activated.data.bomId;

  const control = await admin.request("/api/production/control");
  const bom = control.data.boms.find((row) => row.id === ids.bomV1);
  assert.equal(bom.status, "active");
  assert.equal(bom.version, "F1");
  assert.equal(Number(bom.output_quantity), 1000);
  assert.equal(bom.line_count, 3);

  const again = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/activate`, { method: "POST" });
  assert.equal(again.response.status, 409);
  const editActive = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}`, { method: "PATCH", body: formulaBody() });
  assert.equal(editActive.response.status, 409);
  assert.match(editActive.data.error, /nueva versión/);
});

test("la orden de producción existente usa la lista de materiales de la fórmula en kg", async () => {
  const order = await admin.request("/api/production/orders", {
    method: "POST", body: { itemId: ids.product, warehouseId: ids.warehouse, plannedQuantity: 3000 },
  });
  assert.equal(order.response.status, 201, order.data.error);
  const detail = await admin.request(`/api/production/orders/${order.data.id}`);
  assert.equal(detail.data.order.bom_id, ids.bomV1);
  const required = Object.fromEntries(detail.data.materials.map((row) => [row.item_id, Number(row.required_quantity)]));
  assert.deepEqual(required, { [ids.corn]: 2100, [ids.soy]: 885, [ids.premix]: 15 });
});

test("una nueva versión deja obsoletas la fórmula y la lista anteriores", async () => {
  const version = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/version`, { method: "POST" });
  assert.equal(version.response.status, 201, version.data.error);
  assert.equal(version.data.version, 2);
  ids.formulaV2 = version.data.id;

  const copied = await admin.request(`/api/production/feed/formulas/${ids.formulaV2}`);
  assert.equal(copied.data.formula.status, "draft");
  assert.equal(copied.data.formula.route_id, ids.route);
  assert.equal(copied.data.lines.length, 3);

  const secondDraft = await admin.request(`/api/production/feed/formulas/${ids.formulaV1}/version`, { method: "POST" });
  assert.equal(secondDraft.response.status, 409);

  const edited = await admin.request(`/api/production/feed/formulas/${ids.formulaV2}`, {
    method: "PATCH",
    body: formulaBody({ lines: [{ itemId: ids.corn, inclusionPct: 72 }, { itemId: ids.soy, inclusionPct: 27.5 }, { itemId: ids.premix, inclusionPct: 0.5, tolerancePct: 0.5 }] }),
  });
  assert.equal(edited.response.status, 200, edited.data.error);
  const activated = await admin.request(`/api/production/feed/formulas/${ids.formulaV2}/activate`, { method: "POST" });
  assert.equal(activated.response.status, 200, activated.data.error);

  const control = await admin.request("/api/production/feed/control");
  const v1 = control.data.formulas.find((row) => row.id === ids.formulaV1);
  const v2 = control.data.formulas.find((row) => row.id === ids.formulaV2);
  assert.equal(v1.status, "obsolete");
  assert.equal(v2.status, "active");
  assert.equal(control.data.summary.active, 1);

  const boms = (await admin.request("/api/production/control")).data.boms;
  assert.equal(boms.find((row) => row.id === ids.bomV1).status, "obsolete");
  assert.equal(boms.find((row) => row.id === activated.data.bomId).status, "active");
});

test("reutiliza la lista de materiales si una activación previa no alcanzó a ligarla", async () => {
  const draft = await admin.request("/api/production/feed/formulas", {
    method: "POST",
    body: formulaBody({ productId: ids.secondProduct, code: "INI", presentation: "meal", routeId: ids.otherRoute, lines: [{ itemId: ids.corn, inclusionPct: 60 }, { itemId: ids.soy, inclusionPct: 40 }] }),
  });
  assert.equal(draft.response.status, 201, draft.data.error);
  const orphan = await admin.request("/api/production/boms", {
    method: "POST",
    body: { productId: ids.secondProduct, version: "F1", outputQuantity: 1000, status: "active", lines: [{ componentItemId: ids.corn, quantity: 600 }, { componentItemId: ids.soy, quantity: 400 }] },
  });
  assert.equal(orphan.response.status, 201);
  const activated = await admin.request(`/api/production/feed/formulas/${draft.data.id}/activate`, { method: "POST" });
  assert.equal(activated.response.status, 200, activated.data.error);
  assert.equal(activated.data.bomId, orphan.data.id);
});

test("solo quien administra producción puede crear o activar fórmulas", async () => {
  const roles = await admin.request("/api/roles");
  const viewer = roles.data.roles.find((role) => role.code === "CONSULTA");
  const user = await admin.request("/api/users", {
    method: "POST",
    body: { username: "consulta.planta", fullName: "Consulta Planta", email: "consulta@planta.local", password: "Temporal2026!", roleIds: [viewer.id], areaIds: [] },
  });
  assert.equal(user.response.status, 201, user.data.error);
  const reader = await signIn("consulta.planta", "Temporal2026!", "ConsultaSegura2026!");
  ids.reader = reader;

  assert.equal((await reader.request("/api/production/feed/control")).response.status, 200);
  assert.equal((await reader.request(`/api/production/feed/formulas/${ids.formulaV2}`)).response.status, 200);
  assert.equal((await reader.request("/api/production/feed/formulas", { method: "POST", body: formulaBody() })).response.status, 403);
  assert.equal((await reader.request(`/api/production/feed/formulas/${ids.formulaV2}/version`, { method: "POST" })).response.status, 403);
  assert.equal((await reader.request(`/api/production/feed/formulas/${ids.formulaV2}`, { method: "PATCH", body: formulaBody() })).response.status, 403);
});

test("responde 404 a fórmulas y rutas inexistentes", async () => {
  const missing = await admin.request("/api/production/feed/formulas/99999");
  assert.equal(missing.response.status, 404);
  assert.match(missing.data.error, /Fórmula no encontrada/);
  assert.equal((await admin.request("/api/production/feed/desconocida")).response.status, 404);
});

// ── Paso 2 · Órdenes con bachadas ────────────────────────────────────────────

test("configura la capacidad por bachada de una mezcladora", async () => {
  const notMachine = await admin.request("/api/masters/resources", {
    method: "POST", body: { name: "Centro de ensacado", resource_type: "work_center", description: "", capacity_per_hour: 0, hourly_cost: 0, currency_id: ids.mxn, status: "available" },
  });
  const wrongType = await admin.request(`/api/production/feed/mixers/${notMachine.data.id}`, { method: "PATCH", body: { batchCapacityKg: 2000 } });
  assert.equal(wrongType.response.status, 400);
  assert.match(wrongType.data.error, /máquina activa/);
  const zero = await admin.request(`/api/production/feed/mixers/${ids.mixer}`, { method: "PATCH", body: { batchCapacityKg: 0 } });
  assert.equal(zero.response.status, 400);
  assert.equal((await admin.request("/api/production/feed/mixers/99999", { method: "PATCH", body: { batchCapacityKg: 1 } })).response.status, 404);

  assert.equal((await admin.request(`/api/production/feed/mixers/${ids.mixer}`, { method: "PATCH", body: { batchCapacityKg: 2500 } })).response.status, 200);
  const updated = await admin.request(`/api/production/feed/mixers/${ids.mixer}`, { method: "PATCH", body: { batchCapacityKg: 3000, notes: "Medida en sitio" } });
  assert.equal(updated.response.status, 200, updated.data.error);
  assert.equal(updated.data.batchCapacityKg, 3000);
  assert.equal((await admin.request(`/api/production/feed/mixers/${ids.mixerDown}`, { method: "PATCH", body: { batchCapacityKg: 2000 } })).response.status, 200);

  const options = await admin.request("/api/production/feed/options");
  const mixer = options.data.mixers.find((row) => row.id === ids.mixer);
  assert.equal(mixer.batch_capacity_kg, 3000);
  assert.equal(options.data.mixers.some((row) => row.id === notMachine.data.id), false);
  assert.equal(options.data.activeFormulas.some((row) => row.product_id === ids.product), true);

  assert.equal((await ids.reader.request(`/api/production/feed/mixers/${ids.mixer}`, { method: "PATCH", body: { batchCapacityKg: 1 } })).response.status, 403);
});

test("crea la orden con la fórmula activa y divide en bachadas según la mezcladora", async () => {
  const created = await admin.request("/api/production/feed/orders", {
    method: "POST", body: { productId: ids.product, tons: 10, warehouseId: ids.warehouse, mixerResourceId: ids.mixer },
  });
  assert.equal(created.response.status, 201, created.data.error);
  assert.equal(created.data.plannedKg, 10000);
  assert.equal(created.data.batchCount, 4);
  ids.feedOrder = created.data.id;

  const plant = await admin.request(`/api/production/feed/orders/${ids.feedOrder}`);
  assert.equal(plant.response.status, 200, plant.data.error);
  assert.deepEqual(plant.data.batches.map((row) => Number(row.planned_kg)), [3000, 3000, 3000, 1000]);
  assert.deepEqual(plant.data.batches.map((row) => row.batch_number), [1, 2, 3, 4]);
  assert.equal(plant.data.batches.every((row) => row.status === "pending" && row.mixer_resource_id === ids.mixer), true);
  assert.equal(plant.data.formula.id, ids.formulaV2);
  assert.equal(plant.data.mixer.batch_capacity_kg, 3000);
  assert.equal(Number(plant.data.order.planned_quantity), 10000);
  assert.equal(plant.data.order.status, "planned");
  const required = Object.fromEntries(plant.data.materials.map((row) => [row.item_id, Number(row.required_quantity)]));
  assert.deepEqual(required, { [ids.corn]: 7200, [ids.soy]: 2750, [ids.premix]: 50 });

  const existing = await admin.request("/api/production/control");
  assert.equal(existing.data.orders.some((row) => row.id === ids.feedOrder), true);
  const control = await admin.request("/api/production/feed/control");
  const row = control.data.orders.find((entry) => entry.id === ids.feedOrder);
  assert.equal(row.batch_count, 4);
  assert.equal(row.pending_batches, 4);
  assert.equal(control.data.summary.pendingBatches >= 4, true);
});

test("respeta el tamaño de bachada capturado y el plan manual", async () => {
  const bySize = await admin.request("/api/production/feed/orders", {
    method: "POST", body: { formulaId: ids.formulaV2, tons: 5, warehouseId: ids.warehouse, mixerResourceId: ids.mixer, batchSizeKg: 2000 },
  });
  assert.equal(bySize.response.status, 201, bySize.data.error);
  const sizePlan = await admin.request(`/api/production/feed/orders/${bySize.data.id}`);
  assert.deepEqual(sizePlan.data.batches.map((row) => Number(row.planned_kg)), [2000, 2000, 1000]);

  const tooBig = await admin.request("/api/production/feed/orders", {
    method: "POST", body: { formulaId: ids.formulaV2, tons: 5, warehouseId: ids.warehouse, mixerResourceId: ids.mixer, batchSizeKg: 3500 },
  });
  assert.equal(tooBig.response.status, 400);
  assert.match(tooBig.data.error, /supera la capacidad/);

  const manual = await admin.request("/api/production/feed/orders", {
    method: "POST", body: { productId: ids.product, tons: 10, warehouseId: ids.warehouse, batchCount: 3 },
  });
  assert.equal(manual.response.status, 201, manual.data.error);
  const manualPlan = await admin.request(`/api/production/feed/orders/${manual.data.id}`);
  const sizes = manualPlan.data.batches.map((row) => Number(row.planned_kg));
  assert.deepEqual(sizes, [3333.333, 3333.333, 3333.334]);
  assert.equal(Math.round(sizes.reduce((sum, value) => sum + value, 0) * 1000) / 1000, 10000);
  assert.equal(manualPlan.data.mixer, null);
});

test("rechaza órdenes de planta inválidas sin dejar órdenes huérfanas", async () => {
  const before = (await admin.request("/api/production/control")).data.orders.length;
  const cases = [
    [{ productId: ids.product, tons: 10, warehouseId: ids.warehouse }, 400, /tamaño de bachada, una mezcladora con capacidad o el número/],
    [{ productId: ids.product, tons: 0, warehouseId: ids.warehouse, batchCount: 1 }, 400, /toneladas/],
    [{ productId: ids.product, tons: 1, warehouseId: 99999, batchCount: 1 }, 400, /almacén/],
    [{ productId: ids.product, tons: 1, warehouseId: ids.warehouse, batchCount: 0 }, 400, /número de bachadas/],
    [{ productId: ids.product, tons: 1, warehouseId: ids.warehouse, batchCount: 1.5 }, 400, /número de bachadas/],
    [{ productId: ids.product, tons: 1000, warehouseId: ids.warehouse, batchSizeKg: 1 }, 400, /Revisa el tamaño/],
    [{ productId: ids.product, tons: 1, warehouseId: ids.warehouse, mixerResourceId: ids.mixerDown }, 409, /mantenimiento/],
    [{ formulaId: ids.formulaV1, tons: 1, warehouseId: ids.warehouse, batchCount: 1 }, 409, /fórmula activa/],
    [{ productId: ids.pieceProduct, tons: 1, warehouseId: ids.warehouse, batchCount: 1 }, 409, /fórmula activa/],
  ];
  for (const [body, status, message] of cases) {
    const result = await admin.request("/api/production/feed/orders", { method: "POST", body });
    assert.equal(result.response.status, status, JSON.stringify(body));
    assert.match(result.data.error, message);
  }
  assert.equal((await admin.request("/api/production/control")).data.orders.length, before);
  assert.equal((await ids.reader.request("/api/production/feed/orders", { method: "POST", body: { productId: ids.product, tons: 1, warehouseId: ids.warehouse, batchCount: 1 } })).response.status, 403);
  assert.equal((await admin.request("/api/production/feed/orders/99999")).response.status, 404);
});

test("rehace el plan de bachadas mientras ninguna haya iniciado", async () => {
  const replanned = await admin.request(`/api/production/feed/orders/${ids.feedOrder}/batches`, { method: "POST", body: { batchCount: 5 } });
  assert.equal(replanned.response.status, 200, replanned.data.error);
  assert.equal(replanned.data.batchCount, 5);
  const plant = await admin.request(`/api/production/feed/orders/${ids.feedOrder}`);
  assert.deepEqual(plant.data.batches.map((row) => Number(row.planned_kg)), [2000, 2000, 2000, 2000, 2000]);
  assert.equal(plant.data.feedOrder.batchSizeKg, null);

  assert.equal((await ids.reader.request(`/api/production/feed/orders/${ids.feedOrder}/batches`, { method: "POST", body: { batchCount: 2 } })).response.status, 403);

  const cancelled = await admin.request("/api/production/feed/orders", { method: "POST", body: { productId: ids.product, tons: 1, warehouseId: ids.warehouse, batchCount: 1 } });
  assert.equal((await admin.request(`/api/production/orders/${cancelled.data.id}/action`, { method: "POST", body: { action: "cancel" } })).response.status, 200);
  const closed = await admin.request(`/api/production/feed/orders/${cancelled.data.id}/batches`, { method: "POST", body: { batchCount: 2 } });
  assert.equal(closed.response.status, 409);
  assert.match(closed.data.error, /ya no admite cambios/);
});

// ── Paso 3 · Pesaje por bachada ──────────────────────────────────────────────

test("inicia la bachada con kg teóricos y arranca la orden existente", async () => {
  ids.cornLot = (await admin.request("/api/inventory/lots", { method: "POST", body: { itemId: ids.corn, lotNumber: "MZ-2611", status: "active" } })).data.id;
  ids.premixLot = (await admin.request("/api/inventory/lots", { method: "POST", body: { itemId: ids.premix, lotNumber: "PX-01", status: "active" } })).data.id;
  await stockEntry(ids.corn, 2000, ids.cornLot, 6.5);
  await stockEntry(ids.soy, 600, null, 11);
  await stockEntry(ids.premix, 4, ids.premixLot, 80);

  const created = await admin.request("/api/production/feed/orders", { method: "POST", body: { productId: ids.product, tons: 2, warehouseId: ids.warehouse, batchCount: 2 } });
  assert.equal(created.response.status, 201, created.data.error);
  ids.weighOrder = created.data.id;
  const plant = await admin.request(`/api/production/feed/orders/${ids.weighOrder}`);
  [ids.batch1, ids.batch2] = plant.data.batches.map((row) => row.id);

  const notReleased = await admin.request(`/api/production/feed/batches/${ids.batch1}/start`, { method: "POST" });
  assert.equal(notReleased.response.status, 409);
  assert.match(notReleased.data.error, /libera la orden/);
  assert.equal((await admin.request(`/api/production/orders/${ids.weighOrder}/action`, { method: "POST", body: { action: "release" } })).response.status, 200);
  assert.equal((await ids.reader.request(`/api/production/feed/batches/${ids.batch1}/start`, { method: "POST" })).response.status, 403);
  assert.equal((await admin.request(`/api/production/feed/batches/${ids.batch1}/start`, { method: "POST", body: { mixerResourceId: ids.mixerDown } })).response.status, 409);

  const started = await admin.request(`/api/production/feed/batches/${ids.batch1}/start`, { method: "POST", body: { mixerResourceId: ids.mixer } });
  assert.equal(started.response.status, 200, started.data.error);
  assert.equal(started.data.lines, 3);
  const order = await admin.request(`/api/production/orders/${ids.weighOrder}`);
  assert.equal(order.data.order.status, "in_progress");

  const detail = await admin.request(`/api/production/feed/batches/${ids.batch1}`);
  assert.equal(detail.response.status, 200);
  assert.equal(detail.data.batch.status, "in_progress");
  assert.equal(detail.data.batch.mixer_resource_id, ids.mixer);
  assert.deepEqual(detail.data.weighings.map((row) => [row.item_id, Number(row.theoretical_kg), Number(row.tolerance_pct)]),
    [[ids.corn, 720, 2], [ids.soy, 275, 2], [ids.premix, 5, 0.5]]);
  assert.equal(detail.data.weighings[0].stock.some((row) => row.lot_id === ids.cornLot && Number(row.available_kg) === 2000), true);

  assert.equal((await admin.request(`/api/production/feed/batches/${ids.batch1}/start`, { method: "POST" })).response.status, 409);
  const second = await admin.request(`/api/production/feed/batches/${ids.batch2}/start`, { method: "POST" });
  assert.equal(second.response.status, 409);
  assert.match(second.data.error, /Termina la bachada 1/);
  const replan = await admin.request(`/api/production/feed/orders/${ids.weighOrder}/batches`, { method: "POST", body: { batchCount: 4 } });
  assert.equal(replan.response.status, 409);
  assert.match(replan.data.error, /bachadas iniciadas/);
});

test("registra pesajes con desviación y exige nota fuera de tolerancia", async () => {
  const url = `/api/production/feed/batches/${ids.batch1}/weighings`;
  const outOfRange = await admin.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.corn, actualKg: 735, lotId: ids.cornLot }] } });
  assert.equal(outOfRange.response.status, 400);
  assert.match(outOfRange.data.error, /fuera de tolerancia \(\+2\.083333% contra ±2%\)/);
  const wrongLot = await admin.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.soy, actualKg: 275, lotId: ids.cornLot }] } });
  assert.equal(wrongLot.response.status, 400);
  assert.match(wrongLot.data.error, /lote no pertenece/);
  const foreign = await admin.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.bag, actualKg: 1 }] } });
  assert.equal(foreign.response.status, 400);
  const negative = await admin.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.soy, actualKg: -1 }] } });
  assert.equal(negative.response.status, 400);
  assert.equal((await ids.reader.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.soy, actualKg: 275 }] } })).response.status, 403);

  const saved = await admin.request(url, {
    method: "PATCH",
    body: { weighings: [{ itemId: ids.corn, actualKg: 735, lotId: ids.cornLot, note: "Ajuste por humedad del grano" }, { itemId: ids.soy, actualKg: 276 }] },
  });
  assert.equal(saved.response.status, 200, saved.data.error);
  assert.equal(saved.data.actualKg, 1011);
  assert.equal(saved.data.outOfTolerance, 1);
  assert.equal(saved.data.weighedLines, 2);

  const missing = await admin.request(`/api/production/feed/batches/${ids.batch1}/close`, { method: "POST" });
  assert.equal(missing.response.status, 409);
  assert.match(missing.data.error, /Faltan por pesar: .+/);

  const premix = await admin.request(url, { method: "PATCH", body: { weighings: [{ itemId: ids.premix, actualKg: 5.02, lotId: ids.premixLot }] } });
  assert.equal(premix.response.status, 200, premix.data.error);
  const detail = await admin.request(`/api/production/feed/batches/${ids.batch1}`);
  const byItem = Object.fromEntries(detail.data.weighings.map((row) => [row.item_id, row]));
  assert.equal(byItem[ids.corn].out_of_tolerance, 1);
  assert.equal(byItem[ids.soy].out_of_tolerance, 0);
  assert.equal(byItem[ids.premix].deviation_pct, 0.4);
  assert.equal(byItem[ids.premix].out_of_tolerance, 0);
});

test("no descuenta nada si falta existencia o un lote se bloqueó", async () => {
  const close = () => admin.request(`/api/production/feed/batches/${ids.batch1}/close`, { method: "POST" });
  const short = await close();
  assert.equal(short.response.status, 409);
  assert.match(short.data.error, /No hay existencia suficiente: .+necesita 5\.02 kg, hay 4 kg en el lote.+No se descontó nada/);
  assert.equal(await balance(ids.corn, ids.cornLot), 2000);
  assert.equal(await balance(ids.soy, null), 600);

  await stockEntry(ids.premix, 10, ids.premixLot, 80);
  assert.equal((await admin.request(`/api/inventory/lots/${ids.premixLot}`, { method: "PATCH", body: { status: "blocked" } })).response.status, 200);
  const blocked = await close();
  assert.equal(blocked.response.status, 409);
  assert.match(blocked.data.error, /ya no está disponible.+No se descontó nada/);
  assert.equal(await balance(ids.corn, ids.cornLot), 2000);
  assert.equal((await admin.request(`/api/inventory/lots/${ids.premixLot}`, { method: "PATCH", body: { status: "active" } })).response.status, 200);
});

test("al cerrar la bachada consume cada ingrediente con su lote mediante la orden existente", async () => {
  const closed = await admin.request(`/api/production/feed/batches/${ids.batch1}/close`, { method: "POST" });
  assert.equal(closed.response.status, 200, closed.data.error);
  assert.equal(closed.data.status, "closed");
  assert.equal(closed.data.posted, 3);
  assert.equal(closed.data.actualKg, 1016.02);

  assert.equal(await balance(ids.corn, ids.cornLot), 1265);
  assert.equal(await balance(ids.soy, null), 324);
  assert.equal(await balance(ids.premix, ids.premixLot), 8.98);

  const detail = await admin.request(`/api/production/feed/batches/${ids.batch1}`);
  assert.equal(detail.data.weighings.every((row) => row.inventory_movement_id && /^SAL-/.test(row.movement_folio)), true);
  const plant = await admin.request(`/api/production/feed/orders/${ids.weighOrder}`);
  const consumed = Object.fromEntries(plant.data.materials.map((row) => [row.item_id, Number(row.consumed_quantity)]));
  assert.deepEqual(consumed, { [ids.corn]: 735, [ids.soy]: 276, [ids.premix]: 5.02 });
  assert.equal(plant.data.events.filter((row) => row.event_type === "material_consumption").length, 3);
  assert.equal(plant.data.batches.find((row) => row.id === ids.batch1).status, "closed");

  assert.equal((await admin.request(`/api/production/feed/batches/${ids.batch1}/close`, { method: "POST" })).response.status, 409);
  const edit = await admin.request(`/api/production/feed/batches/${ids.batch1}/weighings`, { method: "PATCH", body: { weighings: [{ itemId: ids.soy, actualKg: 1 }] } });
  assert.equal(edit.response.status, 409);
});

test("si el cierre se interrumpe, el reintento solo descuenta lo pendiente", async () => {
  assert.equal((await admin.request(`/api/production/feed/batches/${ids.batch2}/start`, { method: "POST" })).response.status, 200);
  const saved = await admin.request(`/api/production/feed/batches/${ids.batch2}/weighings`, {
    method: "PATCH",
    body: { weighings: [{ itemId: ids.corn, actualKg: 720, lotId: ids.cornLot }, { itemId: ids.soy, actualKg: 275 }, { itemId: ids.premix, actualKg: 5, lotId: ids.premixLot }] },
  });
  assert.equal(saved.response.status, 200, saved.data.error);

  // Simula un cierre que alcanzó a descontar el maíz y se interrumpió antes de seguir.
  const plant = await admin.request(`/api/production/feed/orders/${ids.weighOrder}`);
  const cornMaterial = plant.data.materials.find((row) => row.item_id === ids.corn);
  const partial = await admin.request(`/api/production/orders/${ids.weighOrder}/action`, {
    method: "POST", body: { action: "consume", materialId: cornMaterial.id, quantity: 720, warehouseId: ids.warehouse, lotId: ids.cornLot },
  });
  assert.equal(partial.response.status, 200, partial.data.error);
  app.db.prepare("UPDATE feed_batch_weighings SET inventory_movement_id = ? WHERE batch_id = ? AND item_id = ?").run(partial.data.movement.id, ids.batch2, ids.corn);
  app.db.prepare("UPDATE feed_batches SET status = 'posting' WHERE id = ?").run(ids.batch2);

  const retried = await admin.request(`/api/production/feed/batches/${ids.batch2}/close`, { method: "POST" });
  assert.equal(retried.response.status, 200, retried.data.error);
  assert.equal(retried.data.posted, 2);
  assert.equal(await balance(ids.corn, ids.cornLot), 545);
  assert.equal(await balance(ids.soy, null), 49);
  assert.equal(await balance(ids.premix, ids.premixLot), 3.98);
});

// ── Paso 4 · Lote terminado ──────────────────────────────────────────────────

test("registra un lote en bultos: avance, lote de inventario y entrada al almacén", async () => {
  ids.lotPrefix = `${mexicoCompactDate()}-ENG01-`;
  const plant = await admin.request(`/api/production/feed/orders/${ids.weighOrder}`);
  assert.equal(plant.data.suggestedLotNumber, `${ids.lotPrefix}01`);
  assert.deepEqual(plant.data.totals, { consumedKg: 2016.02, receivedKg: 0, shrinkKg: 2016.02 });

  assert.equal((await ids.reader.request(`/api/production/feed/orders/${ids.weighOrder}/lots`, { method: "POST", body: { packaging: "bulk", totalKg: 10 } })).response.status, 403);
  const created = await admin.request(`/api/production/feed/orders/${ids.weighOrder}/lots`, { method: "POST", body: { packaging: "bag", bagKg: 40, bagCount: 25 } });
  assert.equal(created.response.status, 201, created.data.error);
  assert.equal(created.data.folio, `${ids.lotPrefix}01`);
  assert.equal(created.data.totalKg, 1000);
  assert.equal(created.data.shrinkKg, 1016.02);
  assert.equal(created.data.status, "received");
  ids.lot1 = created.data.id;
  ids.lot1InventoryId = created.data.lotId;

  assert.equal(await balance(ids.product, ids.lot1InventoryId), 1000);
  const order = await admin.request(`/api/production/orders/${ids.weighOrder}`);
  assert.equal(Number(order.data.order.produced_quantity), 1000);
  assert.equal(order.data.events.filter((row) => row.event_type === "finished_receipt").length, 1);
  const lots = (await admin.request("/api/inventory/lots")).data;
  const inventoryLot = (lots.lots ?? lots.records ?? lots).find((row) => row.id === ids.lot1InventoryId);
  assert.equal(inventoryLot.lot_number, `${ids.lotPrefix}01`);
  assert.equal(inventoryLot.status, "active");
});

test("registra un lote a granel con folio consecutivo y calcula la merma", async () => {
  const created = await admin.request(`/api/production/feed/orders/${ids.weighOrder}/lots`, { method: "POST", body: { packaging: "bulk", totalKg: 980 } });
  assert.equal(created.response.status, 201, created.data.error);
  assert.equal(created.data.folio, `${ids.lotPrefix}02`);
  assert.equal(created.data.shrinkKg, 36.02);
  const detail = await admin.request(`/api/production/feed/lots/${created.data.id}`);
  assert.equal(detail.data.lot.packaging, "bulk");
  assert.equal(detail.data.lot.presentation, "pellet");
  assert.equal(detail.data.lot.bag_count, null);
  assert.match(detail.data.lot.movement_folio, /^ENT-/);
});

test("valida la captura del lote sin mover nada cuando falla", async () => {
  const url = `/api/production/feed/orders/${ids.weighOrder}/lots`;
  const cases = [
    [{ packaging: "caja", totalKg: 10 }, 400, /granel o bulto/],
    [{ packaging: "bag", bagKg: 40, bagCount: 1.5 }, 400, /número de bultos/],
    [{ packaging: "bag", bagKg: 0, bagCount: 2 }, 400, /peso por bulto/],
    [{ packaging: "bag", bagKg: 40, bagCount: 2, totalKg: 79 }, 400, /no coinciden con los bultos/],
    [{ packaging: "bulk" }, 400, /kg terminados/],
    [{ packaging: "bulk", totalKg: 10, presentation: "liquido" }, 400, /harina o pellet/],
    [{ packaging: "bulk", totalKg: 500 }, 409, /superan lo razonable/],
    [{ packaging: "bulk", totalKg: 10, lotNumber: `${ids.lotPrefix}01` }, 409, /Ese lote ya existe/],
  ];
  for (const [body, status, message] of cases) {
    const result = await admin.request(url, { method: "POST", body });
    assert.equal(result.response.status, status, JSON.stringify(body));
    assert.match(result.data.error, message);
  }
  const order = await admin.request(`/api/production/orders/${ids.weighOrder}`);
  assert.equal(Number(order.data.order.produced_quantity), 1980);
  assert.equal((await admin.request(`/api/production/feed/orders/${ids.weighOrder}`)).data.lots.length, 2);
  assert.equal((await admin.request("/api/production/feed/orders/99999/lots", { method: "POST", body: { packaging: "bulk", totalKg: 1 } })).response.status, 404);
});

test("un lote que no alcanzó a entrar al almacén se completa sin duplicar", async () => {
  // Simula un registro que guardó el avance y el lote, pero se interrumpió antes de la entrada al almacén.
  const lot = await admin.request("/api/inventory/lots", { method: "POST", body: { itemId: ids.product, lotNumber: `${ids.lotPrefix}03`, status: "active" } });
  assert.equal((await admin.request(`/api/production/orders/${ids.weighOrder}/action`, { method: "POST", body: { action: "report", producedQuantity: 30 } })).response.status, 200);
  const inserted = app.db.prepare(`INSERT INTO feed_lot_details (order_id, formula_id, lot_id, lot_number, presentation, packaging, total_kg, consumed_kg, shrink_kg, warehouse_id, progress_recorded)
    VALUES (?, ?, ?, ?, 'pellet', 'bulk', 30, 2016.02, 6.02, ?, 1)`).run(ids.weighOrder, ids.formulaV2, lot.data.id, `${ids.lotPrefix}03`, ids.warehouse);
  const pendingId = Number(inserted.lastInsertRowid);

  const blocked = await admin.request(`/api/production/feed/orders/${ids.weighOrder}/lots`, { method: "POST", body: { packaging: "bulk", totalKg: 5 } });
  assert.equal(blocked.response.status, 409);
  assert.match(blocked.data.error, /quedó pendiente de entrar al almacén/);

  assert.equal((await ids.reader.request(`/api/production/feed/lots/${pendingId}/complete`, { method: "POST" })).response.status, 403);
  const completed = await admin.request(`/api/production/feed/lots/${pendingId}/complete`, { method: "POST" });
  assert.equal(completed.response.status, 200, completed.data.error);
  assert.equal(completed.data.status, "received");
  assert.equal(await balance(ids.product, lot.data.id), 30);
  assert.equal((await admin.request(`/api/production/feed/lots/${pendingId}/complete`, { method: "POST" })).response.status, 409);
});

test("el tablero suma toneladas y alertas, y la orden se termina y cierra con las acciones existentes", async () => {
  const control = await admin.request("/api/production/feed/control");
  assert.equal(control.data.summary.tonsToday, 2.01);
  assert.equal(control.data.summary.tonsMonth >= 2.01, true);
  assert.equal(control.data.summary.toleranceAlerts >= 1, true);
  assert.equal(control.data.alerts.some((row) => row.order_id === ids.weighOrder && row.batch_number === 1), true);
  assert.equal(control.data.lots.length, 3);

  const plant = await admin.request(`/api/production/feed/orders/${ids.weighOrder}`);
  assert.deepEqual(plant.data.totals, { consumedKg: 2016.02, receivedKg: 2010, shrinkKg: 6.02 });
  assert.equal(plant.data.suggestedLotNumber, `${ids.lotPrefix}04`);

  assert.equal((await admin.request(`/api/production/orders/${ids.weighOrder}/action`, { method: "POST", body: { action: "complete" } })).response.status, 200);
  const late = await admin.request(`/api/production/feed/orders/${ids.weighOrder}/lots`, { method: "POST", body: { packaging: "bulk", totalKg: 1 } });
  assert.equal(late.response.status, 409);
  assert.match(late.data.error, /ya está terminada/);
  const closed = await admin.request(`/api/production/orders/${ids.weighOrder}/action`, { method: "POST", body: { action: "close" } });
  assert.equal(closed.response.status, 200, closed.data.error);
  assert.equal(closed.data.status, "closed");
});

test("el detalle del lote muestra los lotes de ingredientes consumidos", async () => {
  const lots = await admin.request("/api/production/feed/lots");
  assert.equal(lots.response.status, 200);
  assert.equal(lots.data.lots.length, 3);
  assert.equal((await ids.reader.request(`/api/production/feed/lots/${ids.lot1}`)).response.status, 200);
  const detail = await admin.request(`/api/production/feed/lots/${ids.lot1}`);
  assert.equal(detail.data.lot.bag_count, 25);
  assert.equal(Number(detail.data.lot.bag_kg), 40);
  assert.equal(detail.data.lot.order_status, "closed");
  const usage = Object.fromEntries(detail.data.ingredients.map((row) => [`${row.item_id}:${row.lot_number ?? "-"}`, Number(row.consumed_kg)]));
  assert.deepEqual(usage, { [`${ids.corn}:MZ-2611`]: 1455, [`${ids.soy}:-`]: 551, [`${ids.premix}:PX-01`]: 10.02 });
  assert.equal((await admin.request("/api/production/feed/lots/99999")).response.status, 404);
});

function mexicoCompactDate() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${parts.year.slice(2)}${parts.month}${parts.day}`;
}

async function stockEntry(itemId, quantity, lotId, unitCost) {
  const result = await admin.request("/api/inventory/entries", {
    method: "POST", body: { itemId, quantity, toWarehouseId: ids.warehouse, lotId, unitCost, reason: "Recepción de materia prima" },
  });
  assert.equal(result.response.status, 201, result.data.error);
}

async function balance(itemId, lotId) {
  const balances = (await admin.request("/api/inventory/balances")).data.balances;
  const row = balances.find((entry) => entry.item_id === itemId && entry.warehouse_id === ids.warehouse && (entry.lot_id ?? null) === lotId && entry.location_id == null);
  return Math.round(Number(row?.quantity ?? 0) * 1000) / 1000;
}

async function createItem(name, itemType, unitId, cost, extra = {}) {
  const result = await admin.request("/api/masters/items", {
    method: "POST",
    body: { name, item_type: itemType, description: "", unit_id: unitId, currency_id: ids.mxn, standard_cost: cost, list_price: 0, tax_rate: 0, min_stock: 0, max_stock: 0, inventory_tracked: true, purchase_enabled: true, sales_enabled: false, production_enabled: false, is_active: true, ...extra },
  });
  assert.equal(result.response.status, 201, result.data.error);
  return result.data.id;
}

async function createMachine(name, status) {
  const result = await admin.request("/api/masters/resources", {
    method: "POST",
    body: { name, resource_type: "machine", description: "", capacity_per_hour: 0, hourly_cost: 0, currency_id: ids.mxn, status },
  });
  assert.equal(result.response.status, 201, result.data.error);
  return result.data.id;
}

async function createWarehouse() {
  const company = await admin.request("/api/catalogs/companies", { method: "POST", body: { legal_name: "Forrajera de Prueba", trade_name: "Forrajera", tax_id: "FOR260101AA1", is_active: true } });
  const branch = await admin.request("/api/catalogs/branches", { method: "POST", body: { company_id: company.data.id, name: "Planta", address: "", timezone: "America/Mexico_City", is_active: true } });
  const warehouse = await admin.request("/api/catalogs/warehouses", { method: "POST", body: { branch_id: branch.data.id, name: "Materias primas", description: "", is_active: true } });
  assert.equal(warehouse.response.status, 201, warehouse.data.error);
  return warehouse.data.id;
}

async function signIn(username, password, newPassword) {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200);
  const session = { cookie: login.headers.get("set-cookie").split(";")[0], csrf: (await login.json()).csrfToken };
  session.request = async (path, options = {}) => {
    const headers = { Cookie: session.cookie, Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if ((options.method ?? "GET") !== "GET") headers["X-CSRF-Token"] = session.csrf;
    const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? "GET", headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    return { response, data: await response.json() };
  };
  const changed = await session.request("/api/auth/change-password", { method: "POST", body: { currentPassword: password, newPassword } });
  assert.equal(changed.response.status, 200, changed.data.error);
  return session;
}
