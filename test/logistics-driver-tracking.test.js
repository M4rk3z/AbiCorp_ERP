import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../src/app.js";

test("choferes externos, API de app móvil y aislamiento respecto a usuarios del ERP", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "abicorp-driver-tracking-"));
  const app = createApplication({ dataDir, initialAdminUser: "admin", initialAdminPassword: "Cambiar123!" });
  const server = createServer(app.handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const adminLogin = await erpLogin("admin", "Cambiar123!");
  assert.equal(adminLogin.response.status, 200);
  const adminSession = { cookie: adminLogin.cookie, csrf: adminLogin.data.csrfToken };
  await erpRequest("/api/auth/change-password", {
    method: "POST",
    session: adminSession,
    body: { currentPassword: "Cambiar123!", newPassword: "NuevaSegura2026!" },
  });

  // Usuario CONSULTA para validar permisos de administración de choferes
  const roles = await erpRequest("/api/roles", { session: adminSession });
  const consultaRole = roles.data.roles.find((role) => role.code === "CONSULTA");
  await erpRequest("/api/users", {
    method: "POST",
    session: adminSession,
    body: {
      username: "visor.log",
      fullName: "Visor Logística",
      email: "visor.log@abicorp.local",
      password: "Temporal2026!",
      roleIds: [consultaRole.id],
      areaIds: [],
    },
  });
  const viewerLogin = await erpLogin("visor.log", "Temporal2026!");
  const viewerSession = { cookie: viewerLogin.cookie, csrf: viewerLogin.data.csrfToken };
  await erpRequest("/api/auth/change-password", {
    method: "POST",
    session: viewerSession,
    body: { currentPassword: "Temporal2026!", newPassword: "ViewerSegura2026!" },
  });

  // 1. Crear choferes externos (permiso logistics.manage)
  const forbiddenCreateDriver = await erpRequest("/api/logistics/drivers", {
    method: "POST",
    session: viewerSession,
    body: { code: "CHOFER-999", fullName: "No Autorizado", pin: "1234" },
  });
  assert.equal(forbiddenCreateDriver.response.status, 403);

  const invalidPinDriver = await erpRequest("/api/logistics/drivers", {
    method: "POST",
    session: adminSession,
    body: { code: "CHOFER-001", fullName: "Chofer Uno", pin: "123" },
  });
  assert.equal(invalidPinDriver.response.status, 400);

  const driver1 = await erpRequest("/api/logistics/drivers", {
    method: "POST",
    session: adminSession,
    body: { code: "CHOFER-001", fullName: "Carlos Chofer", phone: "8111111111", pin: "4321" },
  });
  assert.equal(driver1.response.status, 201);
  assert.equal(driver1.data.code, "CHOFER-001");
  assert.equal("pin_hash" in driver1.data, false);

  const driver2 = await erpRequest("/api/logistics/drivers", {
    method: "POST",
    session: adminSession,
    body: { code: "CHOFER-002", fullName: "María Chofer", pin: "9876" },
  });
  assert.equal(driver2.response.status, 201);

  const driversList = await erpRequest("/api/logistics/drivers", { session: viewerSession });
  assert.equal(driversList.response.status, 200);
  assert.equal(driversList.data.drivers.length, 2);
  assert.equal(driversList.data.drivers.every((d) => !("pin_hash" in d)), true);

  // 2. Verificar que ningún chofer aparece en la tabla users ni puede entrar al ERP
  const erpUsers = await erpRequest("/api/users", { session: adminSession });
  assert.equal(erpUsers.data.users.some((u) => u.username.toUpperCase().includes("CHOFER")), false);

  const blockedErpLogin = await erpLogin("CHOFER-001", "4321");
  assert.equal(blockedErpLogin.response.status, 401);

  // 3. Login de chofer con PIN correcto e incorrecto
  const wrongPinLogin = await driverRequest("/api/logistics/driver-login", {
    method: "POST",
    body: { code: "CHOFER-001", pin: "0000" },
  });
  assert.equal(wrongPinLogin.response.status, 401);
  assert.equal("pin_hash" in wrongPinLogin.data, false);

  const unknownCodeLogin = await driverRequest("/api/logistics/driver-login", {
    method: "POST",
    body: { code: "NO-EXISTE", pin: "4321" },
  });
  assert.equal(unknownCodeLogin.response.status, 401);
  assert.equal(wrongPinLogin.data.error, unknownCodeLogin.data.error);

  const login1 = await driverRequest("/api/logistics/driver-login", {
    method: "POST",
    body: { code: "CHOFER-001", pin: "4321" },
  });
  assert.equal(login1.response.status, 200);
  assert.ok(login1.data.token);
  assert.equal(login1.data.driverCode, "CHOFER-001");
  assert.equal(login1.data.fullName, "Carlos Chofer");
  assert.ok(login1.data.expiresAt);

  const login2 = await driverRequest("/api/logistics/driver-login", {
    method: "POST",
    body: { code: "CHOFER-002", pin: "9876" },
  });
  assert.equal(login2.response.status, 200);

  // Aislamiento de sesiones: token de chofer no entra al ERP, cookie ERP no entra a endpoints de chofer
  const erpWithDriverToken = await fetch(`${baseUrl}/api/logistics/control`, {
    headers: { Authorization: `Bearer ${login1.data.token}` },
  });
  assert.equal(erpWithDriverToken.status, 401);

  const driverWithErpCookie = await fetch(`${baseUrl}/api/logistics/driver/shipments`, {
    headers: { Cookie: adminSession.cookie },
  });
  assert.equal(driverWithErpCookie.status, 401);

  // 4. Preparar almacén, artículo, clientes, 2 pedidos, 2 rutas (una con driver_code y estimated_minutes) y 2 embarques
  const company = await erpRequest("/api/catalogs/companies", {
    method: "POST",
    session: adminSession,
    body: { legal_name: "Abicorp Flota SA", trade_name: "Abicorp", tax_id: "ABF260101AA1", is_active: true },
  });
  const branch = await erpRequest("/api/catalogs/branches", {
    method: "POST",
    session: adminSession,
    body: { company_id: company.data.id, name: "Mty", address: "NL", timezone: "America/Monterrey", is_active: true },
  });
  const warehouse = await erpRequest("/api/catalogs/warehouses", {
    method: "POST",
    session: adminSession,
    body: { branch_id: branch.data.id, name: "Almacén Central", is_active: true },
  });
  const units = await erpRequest("/api/catalogs/units", { session: adminSession });
  const currencies = await erpRequest("/api/catalogs/currencies", { session: adminSession });
  const piece = units.data.records.find((u) => u.code === "PZA");
  const mxn = currencies.data.records.find((c) => c.code === "MXN");

  const item = await erpRequest("/api/masters/items", {
    method: "POST",
    session: adminSession,
    body: {
      name: "Tarima Estándar",
      item_type: "consumable",
      unit_id: piece.id,
      currency_id: mxn.id,
      standard_cost: 100,
      list_price: 200,
      tax_rate: 16,
      min_stock: 1,
      max_stock: 200,
      inventory_tracked: true,
      sales_enabled: true,
      is_active: true,
    },
  });
  const location = await erpRequest("/api/inventory/locations", {
    method: "POST",
    session: adminSession,
    body: { warehouseId: warehouse.data.id, name: "Andén 1", zone: "A", aisle: "1", rack: "1", level: "1", bin: "1", isActive: true },
  });
  await erpRequest("/api/inventory/entries", {
    method: "POST",
    session: adminSession,
    body: { itemId: item.data.id, quantity: 50, toWarehouseId: warehouse.data.id, toLocationId: location.data.id, unitCost: 100, reason: "Inicial" },
  });
  const customer = await erpRequest("/api/masters/customers", {
    method: "POST",
    session: adminSession,
    body: { legal_name: "Cliente Norte SA", trade_name: "Cliente Norte", tax_id: "CNO260101AA1", address: "Apodaca, NL", currency_id: mxn.id, payment_terms_days: 30, is_active: true },
  });

  const carrier = await erpRequest("/api/logistics/carriers", {
    method: "POST",
    session: adminSession,
    body: { name: "Flota Interna", serviceType: "own_fleet" },
  });

  const route1 = await erpRequest("/api/logistics/routes", {
    method: "POST",
    session: adminSession,
    body: {
      name: "Ruta Industrial Norte",
      carrierId: carrier.data.id,
      routeDate: "2026-07-30",
      driverCode: "CHOFER-001",
      driverName: "Carlos Chofer",
      vehiclePlate: "NL-450-AB",
      origin: "Monterrey Centro",
      destination: "Parque Apodaca",
      estimatedMinutes: 45,
    },
  });
  assert.equal(route1.response.status, 201);

  const route2 = await erpRequest("/api/logistics/routes", {
    method: "POST",
    session: adminSession,
    body: {
      name: "Ruta Sur",
      carrierId: carrier.data.id,
      routeDate: "2026-07-30",
      driverCode: "CHOFER-002",
      vehiclePlate: "NL-999-ZZ",
      origin: "Monterrey",
      destination: "Santiago",
    },
  });
  assert.equal(route2.response.status, 201);

  const shipment1Id = await createAndDispatchShipment({
    customerId: customer.data.id,
    currencyId: mxn.id,
    itemId: item.data.id,
    warehouseId: warehouse.data.id,
    locationId: location.data.id,
    routeId: route1.data.id,
    quantity: 4,
    dispatch: false,
  });
  const shipment2Id = await createAndDispatchShipment({
    customerId: customer.data.id,
    currencyId: mxn.id,
    itemId: item.data.id,
    warehouseId: warehouse.data.id,
    locationId: location.data.id,
    routeId: route2.data.id,
    quantity: 2,
    dispatch: true,
  });

  // Antes de despachar shipment1, CHOFER-001 no tiene embarques in_transit y no puede enviar puntos
  const emptyList1 = await driverRequest("/api/logistics/driver/shipments", { token: login1.data.token });
  assert.equal(emptyList1.response.status, 200);
  assert.equal(emptyList1.data.shipments.length, 0);

  const postBeforeDispatch = await driverRequest("/api/logistics/driver/tracking-points", {
    method: "POST",
    token: login1.data.token,
    body: {
      shipmentId: shipment1Id,
      points: [{ latitude: 25.6866, longitude: -100.3161, speed_kmh: 40, recorded_at: "2026-07-30T10:00:00.000Z" }],
    },
  });
  assert.equal(postBeforeDispatch.response.status, 409);

  // Despachar shipment1
  assert.equal((await erpRequest(`/api/logistics/shipments/${shipment1Id}/action`, { method: "POST", session: adminSession, body: { action: "dispatch" } })).data.status, "in_transit");

  // 5. Cada chofer ve SOLO sus embarques in_transit
  const list1 = await driverRequest("/api/logistics/driver/shipments", { token: login1.data.token });
  assert.equal(list1.response.status, 200);
  assert.equal(list1.data.shipments.length, 1);
  assert.equal(list1.data.shipments[0].id, shipment1Id);
  assert.equal(list1.data.shipments[0].estimated_minutes, 45);
  assert.equal(list1.data.shipments[0].origin, "Monterrey Centro");
  assert.equal(list1.data.shipments[0].destination, "Parque Apodaca");
  assert.equal(list1.data.shipments[0].vehicle_plate, "NL-450-AB");
  assert.equal(list1.data.shipments[0].lines.length, 1);
  assert.equal(list1.data.shipments[0].lines[0].quantity, 4);

  const list2 = await driverRequest("/api/logistics/driver/shipments", { token: login2.data.token });
  assert.equal(list2.data.shipments.length, 1);
  assert.equal(list2.data.shipments[0].id, shipment2Id);
  assert.equal(list2.data.shipments[0].estimated_minutes, null);

  // 6. Un chofer NO puede ver ni mandar puntos a un embarque de otro chofer (403)
  const forbiddenDetail = await driverRequest(`/api/logistics/driver/shipments/${shipment2Id}`, { token: login1.data.token });
  assert.equal(forbiddenDetail.response.status, 403);

  const forbiddenPoints = await driverRequest("/api/logistics/driver/tracking-points", {
    method: "POST",
    token: login1.data.token,
    body: {
      shipmentId: shipment2Id,
      points: [{ latitude: 25.6866, longitude: -100.3161, speed_kmh: 35, recorded_at: "2026-07-30T10:00:00.000Z" }],
    },
  });
  assert.equal(forbiddenPoints.response.status, 403);

  // Límite de 100 puntos por request
  const tooMany = Array.from({ length: 101 }, (_, idx) => ({
    latitude: 25.6866,
    longitude: -100.3161,
    speed_kmh: 40,
    recorded_at: new Date(Date.parse("2026-07-30T09:00:00.000Z") + idx * 10_000).toISOString(),
  }));
  const overLimit = await driverRequest("/api/logistics/driver/tracking-points", {
    method: "POST",
    token: login1.data.token,
    body: { shipmentId: shipment1Id, points: tooMany },
  });
  assert.equal(overLimit.response.status, 400);

  // 7. Enviar puntos válidos desde la app -> se guardan con driver_code y source: "driver_app"
  const sent = await driverRequest("/api/logistics/driver/tracking-points", {
    method: "POST",
    token: login1.data.token,
    body: {
      shipmentId: shipment1Id,
      points: [
        { latitude: 25.6866, longitude: -100.3161, speed_kmh: 50, recorded_at: "2026-07-30T10:00:00.000Z" },
        { latitude: 25.7300, longitude: -100.2700, speed_kmh: 64, recorded_at: "2026-07-30T10:10:00.000Z" },
      ],
    },
  });
  assert.equal(sent.response.status, 201);
  assert.equal(sent.data.inserted, 2);

  const driverDetail = await driverRequest(`/api/logistics/driver/shipments/${shipment1Id}`, { token: login1.data.token });
  assert.equal(driverDetail.response.status, 200);
  assert.equal(driverDetail.data.trackingSummary.pointCount, 2);
  assert.equal(driverDetail.data.trackingSummary.maxSpeedKmh, 64);

  // El ERP ve los puntos en los endpoints de Fase 1 y el visor en /api/logistics/control
  const erpControl = await erpRequest("/api/logistics/control", { session: adminSession });
  const controlShipment1 = erpControl.data.shipments.find((s) => s.id === shipment1Id);
  assert.equal(controlShipment1.route_driver_code, "CHOFER-001");
  assert.equal(controlShipment1.driver_display_name, "Carlos Chofer");
  assert.equal(controlShipment1.route_vehicle_plate, "NL-450-AB");

  const storedPoints = await erpRequest(`/api/logistics/shipments/${shipment1Id}/tracking-points`, { session: viewerSession });
  assert.equal(storedPoints.response.status, 200);
  assert.equal(storedPoints.data.points.length, 2);
  assert.equal(storedPoints.data.points.every((p) => p.source === "driver_app"), true);

  // Verificar directamente en DB que driver_code fue persistido en logistics_tracking_points
  const { openDatabase } = await import("../src/db/index.js");
  const checkDb = openDatabase({ dataDir, seedAdmin: false });
  try {
    const rows = checkDb.db.prepare("SELECT driver_code, source FROM logistics_tracking_points WHERE shipment_id = ?").all(shipment1Id);
    assert.equal(rows.length, 2);
    assert.equal(rows.every((r) => r.driver_code === "CHOFER-001" && r.source === "driver_app"), true);
    assert.equal(checkDb.db.prepare("SELECT COUNT(*) AS c FROM users WHERE username = 'CHOFER-001'").get().c, 0);
  } finally {
    checkDb.db.close();
  }

  // 8. Desactivar chofer revoca sus tokens y bloquea nuevo login
  const deactivated = await erpRequest("/api/logistics/drivers/CHOFER-001/deactivate", {
    method: "POST",
    session: adminSession,
    body: {},
  });
  assert.equal(deactivated.response.status, 200);
  assert.equal(deactivated.data.isActive, 0);

  const afterDeactivate = await driverRequest("/api/logistics/driver/shipments", { token: login1.data.token });
  assert.equal(afterDeactivate.response.status, 401);

  const loginAfterDeactivate = await driverRequest("/api/logistics/driver-login", {
    method: "POST",
    body: { code: "CHOFER-001", pin: "4321" },
  });
  assert.equal(loginAfterDeactivate.response.status, 401);

  // 9. Confirmar entrega de shipment1 sigue funcionando intacto
  const confirmed = await erpRequest(`/api/logistics/shipments/${shipment1Id}/action`, {
    method: "POST",
    session: adminSession,
    body: { action: "confirm", receiverName: "Recepción Norte" },
  });
  assert.equal(confirmed.response.status, 200);
  assert.equal(confirmed.data.status, "delivered");
  assert.match(confirmed.data.deliveryFolio, /^ENV-\d{6}$/);

  async function createAndDispatchShipment({ customerId, currencyId, itemId, warehouseId, locationId, routeId, quantity, dispatch }) {
    const ord = await erpRequest("/api/sales/documents/order", {
      method: "POST",
      session: adminSession,
      body: {
        customerId,
        currencyId,
        exchangeRate: 1,
        issueDate: "2026-07-25",
        expectedDate: "2026-07-30",
        lines: [{ itemId, quantity, unitPrice: 200, discountRate: 0, taxRate: 16 }],
      },
    });
    await erpRequest(`/api/sales/documents/${ord.data.id}/action`, { method: "POST", session: adminSession, body: { action: "confirm" } });
    const shp = await erpRequest("/api/logistics/shipments", {
      method: "POST",
      session: adminSession,
      body: { orderId: ord.data.id, warehouseId, scheduledDate: "2026-07-30", shippingAddress: "Parque Apodaca" },
    });
    const sid = shp.data.id;
    await erpRequest(`/api/logistics/shipments/${sid}/action`, { method: "POST", session: adminSession, body: { action: "start_picking" } });
    const det = await erpRequest(`/api/logistics/shipments/${sid}`, { session: adminSession });
    await erpRequest(`/api/logistics/shipments/${sid}/action`, {
      method: "POST",
      session: adminSession,
      body: { action: "pick", lineId: det.data.lines[0].id, quantity, locationId },
    });
    await erpRequest(`/api/logistics/shipments/${sid}/action`, { method: "POST", session: adminSession, body: { action: "complete_picking" } });
    await erpRequest(`/api/logistics/shipments/${sid}/action`, { method: "POST", session: adminSession, body: { action: "pack", packageCount: 1, totalWeight: 10 } });
    await erpRequest(`/api/logistics/shipments/${sid}/action`, { method: "POST", session: adminSession, body: { action: "assign_route", routeId } });
    if (dispatch) {
      await erpRequest(`/api/logistics/shipments/${sid}/action`, { method: "POST", session: adminSession, body: { action: "dispatch" } });
    }
    return sid;
  }

  async function erpLogin(username, password) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const setCookie = response.headers.get("set-cookie");
    return { response, cookie: setCookie ? setCookie.split(";")[0] : "", data: await response.json() };
  }

  async function erpRequest(path, options = {}) {
    const { session, method = "GET", body } = options;
    const headers = { Accept: "application/json" };
    if (session?.cookie) headers.Cookie = session.cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && session?.csrf) headers["X-CSRF-Token"] = session.csrf;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, data: await response.json() };
  }

  async function driverRequest(path, options = {}) {
    const { token, method = "GET", body } = options;
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, data: await response.json() };
  }
});

test("visor de rastreo en vivo en public/app.js respeta el patrón del módulo", () => {
  const appSource = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appSource, /logistics_tracking:/);
  assert.match(appSource, /function logisticsTrackingPage/);
  assert.match(appSource, /https:\/\/www\.openstreetmap\.org\/\?mlat=/);
  assert.match(appSource, /Sin señal/);
  assert.match(appSource, /30_000/);
  assert.doesNotMatch(appSource, /leaflet|L\.map|google\.maps|navigator\.geolocation/i);
});
