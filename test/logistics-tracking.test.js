import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../src/app.js";
import * as logistics from "../src/core/logistics.js";

test("rastreo GPS de embarques en tránsito, métricas y flujo completo de entrega", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "abicorp-logistics-tracking-"));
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

  const adminLogin = await loginAs("admin", "Cambiar123!");
  assert.equal(adminLogin.response.status, 200);
  const adminSession = { cookie: adminLogin.cookie, csrf: adminLogin.data.csrfToken };
  const changePwd = await request("/api/auth/change-password", {
    method: "POST",
    session: adminSession,
    body: { currentPassword: "Cambiar123!", newPassword: "NuevaSegura2026!" },
  });
  assert.equal(changePwd.response.status, 200);

  // Crear usuario de solo lectura (CONSULTA) para validar permisos de rastreo
  const roles = await request("/api/roles", { session: adminSession });
  const consultaRole = roles.data.roles.find((role) => role.code === "CONSULTA");
  assert.ok(consultaRole);
  const viewerUser = await request("/api/users", {
    method: "POST",
    session: adminSession,
    body: {
      username: "consulta.logistica",
      fullName: "Consulta Logística",
      email: "consulta.logistica@abicorp.local",
      password: "Temporal2026!",
      roleIds: [consultaRole.id],
      areaIds: [],
    },
  });
  assert.equal(viewerUser.response.status, 201);
  const viewerLogin = await loginAs("consulta.logistica", "Temporal2026!");
  assert.equal(viewerLogin.response.status, 200);
  const viewerSession = { cookie: viewerLogin.cookie, csrf: viewerLogin.data.csrfToken };
  await request("/api/auth/change-password", {
    method: "POST",
    session: viewerSession,
    body: { currentPassword: "Temporal2026!", newPassword: "ViewerSegura2026!" },
  });

  // Preparar catálogos, inventario y pedido confirmado
  const company = await request("/api/catalogs/companies", {
    method: "POST",
    session: adminSession,
    body: { legal_name: "Abicorp Logística SA", trade_name: "Abicorp", tax_id: "ABL260101AA1", is_active: true },
  });
  assert.equal(company.response.status, 201);

  const branch = await request("/api/catalogs/branches", {
    method: "POST",
    session: adminSession,
    body: { company_id: company.data.id, name: "Monterrey", address: "Nuevo León", timezone: "America/Monterrey", is_active: true },
  });
  assert.equal(branch.response.status, 201);

  const warehouse = await request("/api/catalogs/warehouses", {
    method: "POST",
    session: adminSession,
    body: { branch_id: branch.data.id, name: "Almacén Embarques", description: "Almacén de pruebas", is_active: true },
  });
  assert.equal(warehouse.response.status, 201);

  const units = await request("/api/catalogs/units", { session: adminSession });
  const currencies = await request("/api/catalogs/currencies", { session: adminSession });
  const piece = units.data.records.find((u) => u.code === "PZA");
  const mxn = currencies.data.records.find((c) => c.code === "MXN");

  const item = await request("/api/masters/items", {
    method: "POST",
    session: adminSession,
    body: {
      name: "Producto Rastreo",
      item_type: "consumable",
      unit_id: piece.id,
      currency_id: mxn.id,
      standard_cost: 50,
      list_price: 100,
      tax_rate: 16,
      min_stock: 1,
      max_stock: 100,
      inventory_tracked: true,
      sales_enabled: true,
      is_active: true,
    },
  });
  assert.equal(item.response.status, 201);

  const location = await request("/api/inventory/locations", {
    method: "POST",
    session: adminSession,
    body: { warehouseId: warehouse.data.id, name: "Rack A1", zone: "A", aisle: "01", rack: "R1", level: "1", bin: "A", isActive: true },
  });
  assert.equal(location.response.status, 201);

  const entry = await request("/api/inventory/entries", {
    method: "POST",
    session: adminSession,
    body: { itemId: item.data.id, quantity: 20, toWarehouseId: warehouse.data.id, toLocationId: location.data.id, unitCost: 50, reason: "Inventario inicial" },
  });
  assert.equal(entry.response.status, 201);

  const customer = await request("/api/masters/customers", {
    method: "POST",
    session: adminSession,
    body: { legal_name: "Cliente Destino SA", trade_name: "Cliente Destino", tax_id: "CDS260101AA1", address: "Apodaca, NL", currency_id: mxn.id, payment_terms_days: 30, is_active: true },
  });
  assert.equal(customer.response.status, 201);

  const order = await request("/api/sales/documents/order", {
    method: "POST",
    session: adminSession,
    body: {
      customerId: customer.data.id,
      currencyId: mxn.id,
      exchangeRate: 1,
      issueDate: "2026-07-25",
      expectedDate: "2026-07-30",
      lines: [{ itemId: item.data.id, quantity: 3, unitPrice: 100, discountRate: 0, taxRate: 16 }],
    },
  });
  assert.equal(order.response.status, 201);
  const confirmOrder = await request(`/api/sales/documents/${order.data.id}/action`, { method: "POST", session: adminSession, body: { action: "confirm" } });
  assert.equal(confirmOrder.response.status, 200, JSON.stringify(confirmOrder.data));
  assert.equal(confirmOrder.data.status, "confirmed");

  const carrier = await request("/api/logistics/carriers", {
    method: "POST",
    session: adminSession,
    body: { name: "Flota Propia", serviceType: "own_fleet", vehicleType: "Camión 3.5t" },
  });
  assert.equal(carrier.response.status, 201);

  const route = await request("/api/logistics/routes", {
    method: "POST",
    session: adminSession,
    body: { name: "Ruta Monterrey-Apodaca", carrierId: carrier.data.id, routeDate: "2026-07-30", driverName: "Chofer Uno", vehiclePlate: "XYZ-987", origin: "Monterrey", destination: "Apodaca" },
  });
  assert.equal(route.response.status, 201);

  const shipment = await request("/api/logistics/shipments", {
    method: "POST",
    session: adminSession,
    body: { orderId: order.data.id, warehouseId: warehouse.data.id, scheduledDate: "2026-07-30", shippingAddress: "Parque Industrial Apodaca" },
  });
  assert.equal(shipment.response.status, 201);
  const shipmentId = shipment.data.id;

  // 1. Rechaza puntos cuando el embarque NO está in_transit (estado preparing)
  const rejectedPreparing = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: { latitude: 25.6866, longitude: -100.3161, speed_kmh: 40, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
  });
  assert.equal(rejectedPreparing.response.status, 409);

  // Avanzar flujo hasta despacho (in_transit)
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, { method: "POST", session: adminSession, body: { action: "start_picking" } })).data.status, "picking");
  const detail = await request(`/api/logistics/shipments/${shipmentId}`, { session: adminSession });
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, {
    method: "POST",
    session: adminSession,
    body: { action: "pick", lineId: detail.data.lines[0].id, quantity: 3, locationId: location.data.id },
  })).response.status, 200);
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, { method: "POST", session: adminSession, body: { action: "complete_picking" } })).data.status, "picked");
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, { method: "POST", session: adminSession, body: { action: "pack", packageCount: 1, totalWeight: 12, trackingNumber: "RASTREO-001" } })).data.status, "packed");
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, { method: "POST", session: adminSession, body: { action: "assign_route", routeId: route.data.id } })).data.status, "packed");

  // También rechaza en estado packed
  const rejectedPacked = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: { latitude: 25.6866, longitude: -100.3161, speed_kmh: 40, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
  });
  assert.equal(rejectedPacked.response.status, 409);

  // Despachar -> in_transit
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/action`, { method: "POST", session: adminSession, body: { action: "dispatch" } })).data.status, "in_transit");

  // 2. Permisos: usuario CONSULTA no puede enviar puntos (403), pero sí leer (200)
  const forbiddenPost = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: viewerSession,
    body: { latitude: 25.6866, longitude: -100.3161, speed_kmh: 40, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
  });
  assert.equal(forbiddenPost.response.status, 403);
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, { session: viewerSession })).response.status, 200);
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/tracking-summary`, { session: viewerSession })).response.status, 200);

  // 3. Validaciones de coordenadas, velocidad, fecha futura, origen y atomicidad en lote
  const invalidPayloads = [
    { longitude: -100.3161, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" }, // falta latitud
    { latitude: 25.6866, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" }, // falta longitud
    { latitude: 91, longitude: -100.3161, speed_kmh: 20, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: -91, longitude: -100.3161, speed_kmh: 20, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: 25.6866, longitude: 181, speed_kmh: 20, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: 25.6866, longitude: -181, speed_kmh: 20, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: 25.6866, longitude: -100.3161, speed_kmh: -5, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: 25.6866, longitude: -100.3161, speed_kmh: 240, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
    { latitude: 25.6866, longitude: -100.3161, speed_kmh: 30, recorded_at: new Date(Date.now() + 3600_000).toISOString(), source: "driver_app" },
    { latitude: 25.6866, longitude: -100.3161, speed_kmh: 30, recorded_at: "2026-07-30T10:00:00.000Z", source: "unknown_source" },
  ];
  for (const invalidPoint of invalidPayloads) {
    const resInvalid = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
      method: "POST",
      session: adminSession,
      body: invalidPoint,
    });
    assert.equal(resInvalid.response.status, 400);
  }

  // Si un punto del lote es inválido, no debe insertarse ninguno
  const invalidBatch = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: {
      points: [
        { latitude: 25.6866, longitude: -100.3161, speed_kmh: 45, recorded_at: "2026-07-30T10:00:00.000Z", source: "driver_app" },
        { latitude: 25.7000, longitude: -100.3000, speed_kmh: -1, recorded_at: "2026-07-30T10:02:00.000Z", source: "driver_app" },
      ],
    },
  });
  assert.equal(invalidBatch.response.status, 400);
  const pointsAfterInvalidBatch = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, { session: adminSession });
  assert.equal(pointsAfterInvalidBatch.data.points.length, 0);

  // 4. Acepta un punto válido para un embarque in_transit y lo guarda
  const firstPoint = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: {
      latitude: 25.6866,
      longitude: -100.3161,
      speed_kmh: 48,
      recorded_at: "2026-07-30T10:00:00.000Z",
      source: "driver_app",
    },
  });
  assert.equal(firstPoint.response.status, 201);
  assert.equal(firstPoint.data.inserted, 1);

  const listSingle = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, { session: adminSession });
  assert.equal(listSingle.response.status, 200);
  assert.equal(listSingle.data.points.length, 1);
  assert.equal(listSingle.data.points[0].latitude, 25.6866);
  assert.equal(listSingle.data.points[0].longitude, -100.3161);
  assert.equal(listSingle.data.points[0].route_id, route.data.id);
  assert.equal(listSingle.data.points[0].source, "driver_app");

  // 5. Envía lote de ruta con parada (>= 5 min a < 5 km/h) y punto sin velocidad explícita
  // 10:00 -> 10:10: avanza ~6.4 km (sin speed_kmh explícito en el punto de las 10:10 -> velocidad calculada ~38.6 km/h)
  // 10:10 -> 10:18: detenido (speed_kmh: 1 y luego 0, durante 8 minutos >= 5 min -> 1 parada)
  // 10:18 -> 10:28: avanza hasta Apodaca a 75 km/h (velocidad punta = 75)
  const batchPoints = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: {
      points: [
        { latitude: 25.7300, longitude: -100.2700, speed_kmh: null, recorded_at: "2026-07-30T10:10:00.000Z", source: "device" },
        { latitude: 25.7301, longitude: -100.2700, speed_kmh: 1, recorded_at: "2026-07-30T10:11:00.000Z", source: "device" },
        { latitude: 25.7301, longitude: -100.2700, speed_kmh: 0, recorded_at: "2026-07-30T10:18:00.000Z", source: "manual" },
        { latitude: 25.7811, longitude: -100.1886, speed_kmh: 75, recorded_at: "2026-07-30T10:28:00.000Z", source: "driver_app" },
      ],
    },
  });
  assert.equal(batchPoints.response.status, 201);
  assert.equal(batchPoints.data.inserted, 4);

  // Verificar ordenamiento y límite en GET tracking-points
  const limitedPoints = await request(`/api/logistics/shipments/${shipmentId}/tracking-points?limit=2`, { session: adminSession });
  assert.equal(limitedPoints.response.status, 200);
  assert.equal(limitedPoints.data.points.length, 2);
  assert.equal(limitedPoints.data.points[0].recorded_at, "2026-07-30T10:00:00.000Z");
  assert.equal(limitedPoints.data.points[1].recorded_at, "2026-07-30T10:10:00.000Z");

  // 6. Verificar resumen calculado: última posición, km, velocidad punta, promedio en movimiento y paradas
  const summary = await request(`/api/logistics/shipments/${shipmentId}/tracking-summary`, { session: adminSession });
  assert.equal(summary.response.status, 200);
  assert.equal(summary.data.pointCount, 5);
  assert.equal(summary.data.lastPosition.latitude, 25.7811);
  assert.equal(summary.data.lastPosition.longitude, -100.1886);
  assert.equal(summary.data.maxSpeedKmh, 75);
  assert.equal(summary.data.stopCount, 1);
  assert.equal(summary.data.stops.length, 1);
  assert.equal(summary.data.stops[0].durationMinutes, 8);
  assert.equal(summary.data.stoppedMinutes, 8);
  assert.equal(summary.data.totalMinutes, 28);
  assert.equal(summary.data.movingMinutes, 20);
  assert.equal(summary.data.thresholds.stopSpeedKmh, logistics.TRACKING_STOP_SPEED_KMH);
  assert.equal(summary.data.thresholds.stopMinMinutes, logistics.TRACKING_STOP_MIN_MINUTES);
  assert.ok(summary.data.totalKm > 15 && summary.data.totalKm < 18, `Distancia esperada ~16.5 km, recibida ${summary.data.totalKm}`);
  const expectedAvg = summary.data.totalKm / (20 / 60);
  assert.ok(Math.abs(summary.data.avgMovingSpeedKmh - expectedAvg) < 0.01);

  // Consultar límite inválido y embarque inexistente
  assert.equal((await request(`/api/logistics/shipments/${shipmentId}/tracking-points?limit=0`, { session: adminSession })).response.status, 400);
  assert.equal((await request(`/api/logistics/shipments/999999/tracking-summary`, { session: adminSession })).response.status, 404);

  // 7. El flujo de embarques no se rompe: confirmar entrega crea documento de entrega y mueve inventario
  const confirmed = await request(`/api/logistics/shipments/${shipmentId}/action`, {
    method: "POST",
    session: adminSession,
    body: { action: "confirm", receiverName: "Receptor Apodaca", notes: "Entrega sin novedades" },
  });
  assert.equal(confirmed.response.status, 200);
  assert.equal(confirmed.data.status, "delivered");
  assert.match(confirmed.data.deliveryFolio, /^ENV-\d{6}$/);

  const balances = await request("/api/inventory/balances", { session: adminSession });
  assert.equal(balances.data.balances.reduce((sum, row) => sum + row.quantity, 0), 17);

  // Después de entregado, ya no acepta nuevos puntos (409), pero conserva consulta del historial/resumen
  const rejectedDelivered = await request(`/api/logistics/shipments/${shipmentId}/tracking-points`, {
    method: "POST",
    session: adminSession,
    body: { latitude: 25.7811, longitude: -100.1886, speed_kmh: 0, recorded_at: "2026-07-30T10:35:00.000Z", source: "driver_app" },
  });
  assert.equal(rejectedDelivered.response.status, 409);
  const summaryAfterDelivery = await request(`/api/logistics/shipments/${shipmentId}/tracking-summary`, { session: adminSession });
  assert.equal(summaryAfterDelivery.response.status, 200);
  assert.equal(summaryAfterDelivery.data.status, "delivered");
  assert.equal(summaryAfterDelivery.data.pointCount, 5);

  async function loginAs(username, password) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const setCookie = response.headers.get("set-cookie");
    return {
      response,
      cookie: setCookie ? setCookie.split(";")[0] : "",
      data: await response.json(),
    };
  }

  async function request(path, options = {}) {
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
});

test("resumen de rastreo calcula velocidad punta sin speed_kmh e ignora pausas menores al umbral", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "abicorp-logistics-summary-"));
  const { openDatabase } = await import("../src/db/index.js");
  const opened = openDatabase({ dataDir, seedAdmin: false });
  const { db } = opened;
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const userId = Number(db.prepare("INSERT INTO users (username, full_name, password_hash, must_change_password) VALUES ('log.op', 'Operador Logística', 'hash', 0)").run().lastInsertRowid);
  const currencyId = db.prepare("SELECT id FROM currencies WHERE is_base = 1").get().id;
  const companyId = Number(db.prepare("INSERT INTO companies (code, legal_name, trade_name) VALUES ('EMP-TEST', 'Empresa Test', 'Empresa Test')").run().lastInsertRowid);
  const branchId = Number(db.prepare("INSERT INTO branches (company_id, code, name) VALUES (?, 'SUC-TEST', 'Sucursal')").run(companyId).lastInsertRowid);
  const warehouseId = Number(db.prepare("INSERT INTO warehouses (branch_id, code, name) VALUES (?, 'ALM-TEST', 'Almacén')").run(branchId).lastInsertRowid);
  const customerId = Number(db.prepare("INSERT INTO customers (code, legal_name, currency_id) VALUES ('CLI-TEST', 'Cliente Test', ?)").run(currencyId).lastInsertRowid);
  const orderId = Number(db.prepare("INSERT INTO sales_documents (document_type, folio, customer_id, currency_id, issue_date, status, created_by) VALUES ('order', 'PED-TEST', ?, ?, '2026-07-30', 'confirmed', ?)").run(customerId, currencyId, userId).lastInsertRowid);
  const shipmentId = Number(db.prepare("INSERT INTO logistics_shipments (folio, order_id, warehouse_id, status) VALUES ('EMB-TEST', ?, ?, 'in_transit')").run(orderId, warehouseId).lastInsertRowid);

  // Sin puntos aún
  const empty = logistics.trackingSummary(db, shipmentId);
  assert.equal(empty.pointCount, 0);
  assert.equal(empty.lastPosition, null);
  assert.equal(empty.totalKm, 0);
  assert.equal(empty.maxSpeedKmh, 0);
  assert.equal(empty.avgMovingSpeedKmh, 0);
  assert.equal(empty.stopCount, 0);

  // Puntos sin speed_kmh:
  // 10:00 -> 10:05: 0.045 deg lat (~5.0 km en 5 min => ~60 km/h)
  // 10:05 -> 10:08: detenido 3 min (< 5 min -> NO cuenta como parada)
  // 10:08 -> 10:18: 0.045 deg lat (~5.0 km en 10 min => ~30 km/h)
  logistics.recordTrackingPoints(db, shipmentId, [
    { latitude: 25.6000, longitude: -100.3000, recorded_at: "2026-07-30T10:00:00.000Z", source: "device" },
    { latitude: 25.6450, longitude: -100.3000, recorded_at: "2026-07-30T10:05:00.000Z", source: "device" },
    { latitude: 25.6450, longitude: -100.3000, recorded_at: "2026-07-30T10:08:00.000Z", source: "device" },
    { latitude: 25.6900, longitude: -100.3000, recorded_at: "2026-07-30T10:18:00.000Z", source: "device" },
  ], userId);

  const summary = logistics.trackingSummary(db, shipmentId);
  assert.equal(summary.pointCount, 4);
  assert.equal(summary.stopCount, 0);
  assert.ok(summary.totalKm > 9.9 && summary.totalKm < 10.1);
  assert.ok(summary.maxSpeedKmh > 59 && summary.maxSpeedKmh < 61, `Velocidad punta esperada ~60, recibida ${summary.maxSpeedKmh}`);
  assert.equal(summary.stoppedMinutes, 0);
  assert.equal(summary.movingMinutes, 18);
});
