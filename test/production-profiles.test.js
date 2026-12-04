import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApplication } from "../src/app.js";

let app, server, baseUrl, dataDir;
let admin, reader;
const ids = {};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "abicorp-profiles-test-"));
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

  ids.product = await createItem("Engorda bovino pellet 40 kg", "finished", ids.kg, 0, { production_enabled: true });
  ids.otherProduct = await createItem("Iniciador cerdo harina", "finished", ids.kg, 0, { production_enabled: true });
  ids.corn = await createItem("Maíz amarillo", "raw_material", ids.kg, 6.5);
  ids.premix = await createItem("Premezcla vitamínica", "raw_material", ids.kg, 80);
  ids.bag = await createItem("Costal 40 kg", "consumable", ids.pza, 7);
  ids.tool = await createItem("Pala de grano", "tool", ids.kg, 300);

  const route = await admin.request("/api/production/routes", {
    method: "POST", body: { productId: ids.product, version: "1.0", status: "active", operations: [{ sequence: 10, name: "Mezclado", setupMinutes: 0, runMinutes: 0 }] },
  });
  assert.equal(route.response.status, 201, route.data.error);
  ids.route = route.data.id;
  ids.warehouse = await createWarehouse();

  const roles = await admin.request("/api/roles");
  const viewer = roles.data.roles.find((role) => role.code === "CONSULTA");
  const user = await admin.request("/api/users", {
    method: "POST", body: { username: "consulta.perfiles", fullName: "Consulta Perfiles", email: "consulta@perfiles.local", password: "Temporal2026!", roleIds: [viewer.id], areaIds: [] },
  });
  assert.equal(user.response.status, 201, user.data.error);
  reader = await signIn("consulta.perfiles", "Temporal2026!", "ConsultaSegura2026!");
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const profile = (itemId, body) => admin.request(`/api/production/feed/profiles/${itemId}`, { method: "PATCH", body });

test("lista los artículos de la planta y separa los que no tienen perfil", async () => {
  const list = await reader.request("/api/production/feed/profiles");
  assert.equal(list.response.status, 200);
  const skus = list.data.records.map((row) => row.item_id);
  for (const id of [ids.product, ids.corn, ids.premix, ids.bag]) assert.ok(skus.includes(id));
  assert.equal(skus.includes(ids.tool), false, "las herramientas no son artículos de planta");
  assert.equal(list.data.summary.withoutProfile, list.data.records.length);
  assert.equal((await reader.request(`/api/production/feed/profiles/${ids.corn}`, { method: "PATCH", body: { role: "ingredient" } })).response.status, 403);
});

test("valida el perfil según el papel del artículo", async () => {
  const cases = [
    [ids.corn, { role: "insumo" }, 400, /Elige el papel/],
    [ids.corn, { role: "finished" }, 400, /Disponible en producción/],
    [ids.bag, { role: "ingredient" }, 400, /kilogramos/],
    [ids.corn, { role: "ingredient", maxInclusionPct: 150 }, 400, /entre 0 y 100/],
    [ids.product, { role: "finished", packaging: "bag" }, 400, /kg por bulto/],
    [ids.product, { role: "finished", packaging: "bag", bagKg: 40, bagItemId: ids.bag }, 400, /no tiene perfil de empaque/],
    [ids.product, { role: "finished", presentation: "liquido" }, 400, /harina o pellet/],
    [99999, { role: "ingredient" }, 404, /no encontrado/],
  ];
  for (const [itemId, body, status, message] of cases) {
    const result = await profile(itemId, body);
    assert.equal(result.response.status, status, JSON.stringify(body));
    assert.match(result.data.error, message);
  }
});

test("los perfiles filtran los desplegables de la planta", async () => {
  assert.equal((await profile(ids.bag, { role: "packaging" })).response.status, 201);
  const corn = await profile(ids.corn, { role: "ingredient", requiresLot: true, maxInclusionPct: 80 });
  assert.equal(corn.response.status, 201, corn.data.error);
  assert.equal((await profile(ids.premix, { role: "premix" })).response.status, 201);
  const finished = await profile(ids.product, { role: "finished", presentation: "pellet", packaging: "bag", bagKg: 40, bagItemId: ids.bag, species: "Bovino", stage: "Engorda" });
  assert.equal(finished.response.status, 201, finished.data.error);
  assert.equal((await profile(ids.otherProduct, { role: "finished", presentation: "meal", packaging: "bulk" })).response.status, 201);
  assert.equal((await profile(ids.corn, { role: "ingredient", requiresLot: true, maxInclusionPct: 80, notes: "Proveedor local" })).response.status, 200);

  const options = (await admin.request("/api/production/feed/options")).data;
  const product = options.products.find((row) => row.id === ids.product);
  assert.equal(product.presentation, "pellet");
  assert.equal(product.bag_item_id, ids.bag);
  assert.equal(options.ingredients.some((row) => row.id === ids.corn && row.requires_lot === 1 && Number(row.max_inclusion_pct) === 80), true);
  assert.equal(options.ingredients.some((row) => row.id === ids.premix && row.role === "premix"), true);
  for (const id of [ids.product, ids.otherProduct, ids.bag, ids.tool]) assert.equal(options.ingredients.some((row) => row.id === id), false, `ingrediente ${id}`);
  assert.equal(options.products.some((row) => row.id === ids.corn), false);

  const list = (await admin.request("/api/production/feed/profiles")).data;
  assert.equal(list.summary.finished, 2);
  assert.deepEqual(list.packagingItems.map((row) => row.id), [ids.bag]);
});

test("la fórmula respeta el papel y la inclusión máxima del perfil", async () => {
  const body = (lines) => ({ productId: ids.product, code: "ENG40", name: "Engorda 40", presentation: "pellet", routeId: ids.route, lines });
  const cases = [
    [[{ itemId: ids.corn, inclusionPct: 85 }, { itemId: ids.premix, inclusionPct: 15 }], /máximo 80%/],
    [[{ itemId: ids.otherProduct, inclusionPct: 100 }], /perfil de ingrediente/],
    [[{ itemId: ids.tool, inclusionPct: 100 }], /no es un material/],
  ];
  for (const [lines, message] of cases) {
    const result = await admin.request("/api/production/feed/formulas", { method: "POST", body: body(lines) });
    assert.equal(result.response.status, 400, JSON.stringify(lines));
    assert.match(result.data.error, message);
  }
  const asProduct = await admin.request("/api/production/feed/formulas", { method: "POST", body: { ...body([{ itemId: ids.premix, inclusionPct: 100 }]), productId: ids.corn } });
  assert.equal(asProduct.response.status, 400);

  const created = await admin.request("/api/production/feed/formulas", { method: "POST", body: body([{ itemId: ids.corn, inclusionPct: 80 }, { itemId: ids.premix, inclusionPct: 20 }]) });
  assert.equal(created.response.status, 201, created.data.error);
  ids.formula = created.data.id;

  const roleChange = await profile(ids.corn, { role: "packaging" });
  assert.equal(roleChange.response.status, 409);
  assert.match(roleChange.data.error, /ingrediente en las fórmulas ENG40/);
  const productChange = await profile(ids.product, { role: "ingredient" });
  assert.equal(productChange.response.status, 409);
  assert.match(productChange.data.error, /producto de las fórmulas ENG40/);
});

test("exige lote al cerrar la bachada y descuenta los costales con el lote terminado", async () => {
  assert.equal((await admin.request(`/api/production/feed/formulas/${ids.formula}/activate`, { method: "POST" })).response.status, 200);
  const cornLot = (await admin.request("/api/inventory/lots", { method: "POST", body: { itemId: ids.corn, lotNumber: "MZ-01", status: "active" } })).data.id;
  await stockEntry(ids.corn, 1000, cornLot, 6.5);
  await stockEntry(ids.premix, 300, null, 80);
  await stockEntry(ids.bag, 5, null, 7);

  const order = await admin.request("/api/production/feed/orders", { method: "POST", body: { productId: ids.product, tons: 1, warehouseId: ids.warehouse, batchCount: 1 } });
  assert.equal(order.response.status, 201, order.data.error);
  const plant = (await admin.request(`/api/production/feed/orders/${order.data.id}`)).data;
  const batchId = plant.batches[0].id;
  assert.equal((await admin.request(`/api/production/orders/${order.data.id}/action`, { method: "POST", body: { action: "release" } })).response.status, 200);
  assert.equal((await admin.request(`/api/production/feed/batches/${batchId}/start`, { method: "POST" })).response.status, 200);

  const weigh = (weighings) => admin.request(`/api/production/feed/batches/${batchId}/weighings`, { method: "PATCH", body: { weighings } });
  assert.equal((await weigh([{ itemId: ids.corn, actualKg: 800 }, { itemId: ids.premix, actualKg: 200 }])).response.status, 200);
  const withoutLot = await admin.request(`/api/production/feed/batches/${batchId}/close`, { method: "POST" });
  assert.equal(withoutLot.response.status, 409);
  assert.match(withoutLot.data.error, /Elige el lote de: .*Su perfil exige trazabilidad/);
  assert.equal(await balance(ids.corn, cornLot), 1000, "no se descontó nada");

  assert.equal((await weigh([{ itemId: ids.corn, actualKg: 800, lotId: cornLot }])).response.status, 200);
  const closed = await admin.request(`/api/production/feed/batches/${batchId}/close`, { method: "POST" });
  assert.equal(closed.response.status, 200, closed.data.error);

  const lotsBefore = (await admin.request("/api/production/feed/lots")).data.lots.length;
  const short = await admin.request(`/api/production/feed/orders/${order.data.id}/lots`, { method: "POST", body: { bagCount: 25 } });
  assert.equal(short.response.status, 409);
  assert.match(short.data.error, /costales suficientes .*se necesitan 25 y hay 5/);
  assert.equal((await admin.request("/api/production/feed/lots")).data.lots.length, lotsBefore);
  assert.equal(await balance(ids.bag, null), 5);

  await stockEntry(ids.bag, 30, null, 7);
  // Sin empaque ni kg por bulto: se toman del perfil del producto (bulto de 40 kg).
  const lot = await admin.request(`/api/production/feed/orders/${order.data.id}/lots`, { method: "POST", body: { bagCount: 25 } });
  assert.equal(lot.response.status, 201, lot.data.error);
  assert.equal(lot.data.totalKg, 1000);
  assert.equal(await balance(ids.bag, null), 10);

  const detail = (await admin.request(`/api/production/feed/lots/${lot.data.id}`)).data;
  assert.equal(detail.lot.packaging, "bag");
  assert.equal(Number(detail.lot.bag_kg), 40);
  assert.equal(detail.packaging.length, 1);
  assert.equal(detail.packaging[0].item_id, ids.bag);
  assert.equal(Number(detail.packaging[0].quantity), 25);
  assert.match(detail.packaging[0].movement_folio, /\d{6}$/);
});

test("un lote a granel no descuenta costales", async () => {
  const before = await balance(ids.bag, null);
  const plantOrders = (await admin.request("/api/production/feed/control")).data.orders;
  const open = plantOrders.find((row) => row.status === "in_progress");
  const result = await admin.request(`/api/production/feed/orders/${open.order_id ?? open.id}/lots`, { method: "POST", body: { packaging: "bulk", totalKg: 1 } });
  assert.equal(result.response.status, 201, result.data.error);
  assert.equal(await balance(ids.bag, null), before);
  assert.equal((await admin.request(`/api/production/feed/lots/${result.data.id}`)).data.packaging.length, 0);
});

async function stockEntry(itemId, quantity, lotId, unitCost) {
  const result = await admin.request("/api/inventory/entries", {
    method: "POST", body: { itemId, quantity, toWarehouseId: ids.warehouse, lotId, unitCost, reason: "Recepción" },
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

async function createWarehouse() {
  const company = await admin.request("/api/catalogs/companies", { method: "POST", body: { legal_name: "Forrajera Perfiles", trade_name: "Perfiles", tax_id: "FPE260101AA1", is_active: true } });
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
