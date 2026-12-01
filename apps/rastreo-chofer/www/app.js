const STORAGE_KEYS = {
  erpUrl: "abicorp_driver_erp_url",
  session: "abicorp_driver_session",
  queue: "abicorp_driver_queue",
  activeTracking: "abicorp_driver_active_tracking",
};

const BATCH_FLUSH_MS = 30_000;
const BATCH_FLUSH_COUNT = 5;
const MAX_BATCH_SIZE = 100;
const MAX_SPEED_KMH = 200;

const appEl = document.getElementById("app");

const state = {
  screen: "login",
  erpUrl: localStorage.getItem(STORAGE_KEYS.erpUrl) || "",
  session: loadJson(STORAGE_KEYS.session, null),
  shipments: [],
  activeShipment: null,
  trackingStatus: "En pausa",
  lastSentPoint: null,
  currentSpeedKmh: 0,
  totalKm: 0,
  lastCapturedPoint: null,
  queue: loadJson(STORAGE_KEYS.queue, []),
  watcherId: null,
  webWatchId: null,
  flushTimer: null,
  flushing: false,
  loading: false,
  error: "",
  permissionWarning: "",
  showSettings: false,
};

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  if (value == null) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
}

function getCapacitorPlugins() {
  const cap = window.Capacitor;
  if (!cap) return { geolocation: null, backgroundGeolocation: null };
  const geolocation = cap.Plugins?.Geolocation || null;
  let backgroundGeolocation = cap.Plugins?.BackgroundGeolocation || null;
  if (!backgroundGeolocation && typeof cap.registerPlugin === "function") {
    backgroundGeolocation = cap.registerPlugin("BackgroundGeolocation");
  }
  return { geolocation, backgroundGeolocation };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function normalizeErpUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Ingresa la URL del ERP (ej. https://tu-erp.onrender.com).");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("La URL del ERP no es válida.");
  }
  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new Error("La URL del ERP debe iniciar con https://");
  }
  if (["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error("No uses localhost ni 127.0.0.1; el celular no puede alcanzarlos.");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function formatDateTime(iso) {
  if (!iso) return "Sin registro";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("es-MX", { hour12: false });
}

function formatEstimatedMinutes(minutes) {
  if (minutes == null) return "Sin tiempo estimado";
  const total = Number(minutes);
  if (!Number.isFinite(total) || total <= 0) return "Sin tiempo estimado";
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function driverApi(path, options = {}) {
  if (!state.erpUrl) {
    throw new Error("Configura primero la URL del ERP.");
  }
  const headers = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.auth !== false && state.session?.token) {
    headers.Authorization = `Bearer ${state.session.token}`;
  }
  const response = await fetch(`${state.erpUrl}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    const err = new Error(data.error || `Error ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function clearSession() {
  state.session = null;
  state.shipments = [];
  saveJson(STORAGE_KEYS.session, null);
}

async function handleLogin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  state.error = "";
  state.loading = true;
  render();
  try {
    const erpUrl = normalizeErpUrl(form.erpUrl.value);
    const code = String(form.code.value || "").trim().toUpperCase();
    const pin = String(form.pin.value || "").trim();
    if (!code || !pin) throw new Error("Ingresa tu código de chofer y PIN.");
    state.erpUrl = erpUrl;
    localStorage.setItem(STORAGE_KEYS.erpUrl, erpUrl);

    const result = await driverApi("/api/logistics/driver-login", {
      method: "POST",
      auth: false,
      body: { code, pin },
    });
    // Nunca se guarda el PIN, solo el token de sesión del chofer.
    state.session = {
      token: result.token,
      driverCode: result.driverCode,
      fullName: result.fullName,
      expiresAt: result.expiresAt,
    };
    saveJson(STORAGE_KEYS.session, state.session);
    state.showSettings = false;
    await loadShipments();
  } catch (error) {
    state.error = error.message || "No se pudo iniciar sesión.";
  } finally {
    state.loading = false;
    render();
  }
}

async function loadShipments() {
  state.error = "";
  state.loading = true;
  render();
  try {
    const result = await driverApi("/api/logistics/driver/shipments");
    state.shipments = Array.isArray(result.shipments) ? result.shipments : [];
    state.screen = state.shipments.length ? "routes" : "empty";
  } catch (error) {
    if (error.status === 401) {
      await stopTrackingInternal("Tu sesión expiró. Vuelve a entrar.", true);
      clearSession();
      state.screen = "login";
    }
    state.error = error.message || "Error al consultar rutas.";
  } finally {
    state.loading = false;
    render();
  }
}

async function requestLocationPermissionsOrdered() {
  state.permissionWarning = "";
  const { geolocation } = getCapacitorPlugins();
  if (geolocation) {
    const current = await geolocation.checkPermissions();
    if (current.location !== "granted") {
      const asked = await geolocation.requestPermissions({ permissions: ["location"] });
      if (asked.location !== "granted") {
        throw new Error(
          "Sin permiso de ubicación precisa la app no puede rastrear. Actívalo en Ajustes > Ubicación."
        );
      }
    }
    return;
  }
  if (!navigator.geolocation) {
    throw new Error("Este dispositivo no tiene geolocalización disponible.");
  }
}

async function startTrackingForShipment(shipmentId) {
  const shipment = state.shipments.find((row) => row.id === shipmentId);
  if (!shipment) return;
  state.error = "";
  state.permissionWarning = "";
  state.loading = true;
  render();

  try {
    await requestLocationPermissionsOrdered();

    let summaryData = null;
    try {
      const detail = await driverApi(`/api/logistics/driver/shipments/${shipment.id}`);
      summaryData = detail.trackingSummary || null;
    } catch (error) {
      if (error.status === 401) throw error;
    }

    state.activeShipment = shipment;
    state.totalKm = Number(summaryData?.totalKm || 0);
    state.lastSentPoint = summaryData?.lastPosition
      ? {
          latitude: summaryData.lastPosition.latitude,
          longitude: summaryData.lastPosition.longitude,
          recordedAt: summaryData.lastPosition.recordedAt,
        }
      : null;
    state.lastCapturedPoint = state.lastSentPoint
      ? { latitude: state.lastSentPoint.latitude, longitude: state.lastSentPoint.longitude }
      : null;
    state.currentSpeedKmh = Number(summaryData?.lastPosition?.speedKmh || 0);
    state.trackingStatus = "Rastreando";
    state.screen = "tracking";
    saveJson(STORAGE_KEYS.activeTracking, { shipmentId: shipment.id });

    await startGpsWatcher(shipment);
    startFlushTimer();
    void flushQueue();
  } catch (error) {
    if (error.status === 401) {
      clearSession();
      state.screen = "login";
    }
    state.permissionWarning = error.message || "No se pudo iniciar el rastreo.";
  } finally {
    state.loading = false;
    render();
  }
}

async function startGpsWatcher(shipment) {
  const { backgroundGeolocation } = getCapacitorPlugins();
  if (backgroundGeolocation) {
    state.watcherId = await backgroundGeolocation.addWatcher(
      {
        backgroundTitle: `Rastreando ruta ${shipment.folio}`,
        backgroundMessage: "Servicio activo en primer plano para logística de Abicorp.",
        requestPermissions: true,
        stale: false,
        distanceFilter: 0,
      },
      (location, error) => {
        if (error) {
          if (error.code === "NOT_AUTHORIZED") {
            state.trackingStatus = "En pausa";
            state.permissionWarning =
              "Falta el permiso de ubicación en segundo plano / todo el tiempo. Abre Ajustes para permitirlo.";
            render();
            return;
          }
          state.trackingStatus = "Sin señal";
          render();
          return;
        }
        if (location) {
          onLocationSample({
            latitude: location.latitude,
            longitude: location.longitude,
            speedMs: location.speed,
            timestampMs: location.time || Date.now(),
          });
        }
      }
    );
    return;
  }

  // Fallback para pruebas en navegador web moderno (HTTPS/localhost).
  state.webWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      onLocationSample({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        speedMs: pos.coords.speed,
        timestampMs: pos.timestamp || Date.now(),
      });
    },
    () => {
      state.trackingStatus = "Sin señal";
      render();
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
}

function onLocationSample({ latitude, longitude, speedMs, timestampMs }) {
  if (!state.activeShipment) return;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

  let speedKmh = null;
  if (speedMs != null && Number.isFinite(Number(speedMs)) && Number(speedMs) >= 0) {
    speedKmh = Math.min(MAX_SPEED_KMH, Math.round(Number(speedMs) * 3.6 * 100) / 100);
  }

  if (state.lastCapturedPoint) {
    state.totalKm += haversineKm(
      state.lastCapturedPoint.latitude,
      state.lastCapturedPoint.longitude,
      lat,
      lon
    );
  }
  state.lastCapturedPoint = { latitude: lat, longitude: lon };
  if (speedKmh != null) state.currentSpeedKmh = speedKmh;

  const point = {
    shipmentId: state.activeShipment.id,
    latitude: lat,
    longitude: lon,
    speed_kmh: speedKmh,
    recorded_at: new Date(Math.min(Date.now(), Number(timestampMs) || Date.now())).toISOString(),
  };

  state.queue.push(point);
  saveJson(STORAGE_KEYS.queue, state.queue);
  if (navigator.onLine !== false) state.trackingStatus = "Rastreando";
  render();

  if (state.queue.length >= BATCH_FLUSH_COUNT) {
    void flushQueue();
  }
}

function startFlushTimer() {
  stopFlushTimer();
  state.flushTimer = setInterval(() => {
    void flushQueue();
  }, BATCH_FLUSH_MS);
}

function stopFlushTimer() {
  if (state.flushTimer) {
    clearInterval(state.flushTimer);
    state.flushTimer = null;
  }
}

async function flushQueue() {
  if (state.flushing || !state.queue.length || !state.session?.token) return;
  if (navigator.onLine === false) {
    state.trackingStatus = "Sin señal";
    render();
    return;
  }

  state.flushing = true;
  try {
    while (state.queue.length) {
      const targetShipmentId = state.queue[0].shipmentId;
      const chunk = [];
      for (const item of state.queue) {
        if (item.shipmentId !== targetShipmentId || chunk.length >= MAX_BATCH_SIZE) break;
        chunk.push({
          latitude: item.latitude,
          longitude: item.longitude,
          speed_kmh: item.speed_kmh,
          recorded_at: item.recorded_at,
        });
      }

      await driverApi("/api/logistics/driver/tracking-points", {
        method: "POST",
        body: { shipmentId: targetShipmentId, points: chunk },
      });

      const lastSent = chunk[chunk.length - 1];
      state.lastSentPoint = {
        latitude: lastSent.latitude,
        longitude: lastSent.longitude,
        recordedAt: lastSent.recorded_at,
      };
      state.queue.splice(0, chunk.length);
      saveJson(STORAGE_KEYS.queue, state.queue);
      state.trackingStatus = "Rastreando";
      render();
    }
  } catch (error) {
    if (error.status === 401) {
      await stopTrackingInternal("Sesión expirada. Vuelve a entrar.", true);
      clearSession();
      state.screen = "login";
      render();
      return;
    }
    if (error.status === 403 || error.status === 404 || error.status === 409) {
      const failedShipmentId = state.queue[0]?.shipmentId;
      state.queue = state.queue.filter((item) => item.shipmentId !== failedShipmentId);
      saveJson(STORAGE_KEYS.queue, state.queue);
      await stopTrackingInternal(
        "El embarque ya no está en tránsito o dejó de estar asignado. Rastreo detenido.",
        false
      );
      await loadShipments();
      return;
    }
    state.trackingStatus = "Sin señal";
    render();
  } finally {
    state.flushing = false;
  }
}

async function stopTrackingInternal(noticeMessage = "", keepScreen = false) {
  stopFlushTimer();
  const { backgroundGeolocation } = getCapacitorPlugins();
  if (state.watcherId && backgroundGeolocation) {
    try {
      await backgroundGeolocation.removeWatcher({ id: state.watcherId });
    } catch {}
    state.watcherId = null;
  }
  if (state.webWatchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.webWatchId);
    state.webWatchId = null;
  }
  state.activeShipment = null;
  state.trackingStatus = "En pausa";
  saveJson(STORAGE_KEYS.activeTracking, null);
  if (noticeMessage) state.error = noticeMessage;
  if (!keepScreen) state.screen = state.shipments.length ? "routes" : "empty";
  render();
}

function openSystemLocationSettings() {
  const { backgroundGeolocation } = getCapacitorPlugins();
  if (backgroundGeolocation?.openSettings) {
    backgroundGeolocation.openSettings();
  }
}

function renderTopbar(showLogout = true) {
  const driverLabel = state.session ? `${state.session.fullName} · ${state.session.driverCode}` : "Chofer externo";
  return `
    <header class="topbar">
      <div class="brand">
        <small>ABICORP LOGÍSTICA</small>
        <strong>${escapeHtml(driverLabel)}</strong>
      </div>
      ${showLogout && state.session ? '<button id="btn-logout" class="btn btn-link" type="button">Salir</button>' : ""}
    </header>
  `;
}

function renderLoginScreen() {
  const showUrlField = state.showSettings || !state.erpUrl;
  return `
    ${renderTopbar(false)}
    <section class="card">
      <h1>Entrar</h1>
      <p class="notice muted">Usa tu código de chofer y PIN asignados para ver tu ruta y enviar ubicación.</p>
      ${state.error ? `<div class="notice error">${escapeHtml(state.error)}</div>` : ""}
      <form id="driver-login-form" class="card" style="padding:0;border:0">
        <label class="field">
          Código de chofer
          <input name="code" autocomplete="username" placeholder="CHOFER-001" required />
        </label>
        <label class="field">
          PIN
          <input name="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="••••" required />
        </label>
        ${
          showUrlField
            ? `<label class="field">
                URL del ERP (HTTPS)
                <input name="erpUrl" type="url" value="${escapeHtml(state.erpUrl)}" placeholder="https://abicorp-erp.onrender.com" required />
                <small>La configura el administrador la primera vez y queda guardada en el celular.</small>
              </label>`
            : `<input type="hidden" name="erpUrl" value="${escapeHtml(state.erpUrl)}" />
               <div class="meta-row">
                 <span>Servidor ERP configurado</span>
                 <strong>${escapeHtml(state.erpUrl)}</strong>
               </div>
               <button id="btn-toggle-url" class="btn btn-secondary" type="button">Cambiar URL del ERP</button>`
        }
        <button class="btn btn-primary" type="submit" ${state.loading ? "disabled" : ""}>
          ${state.loading ? "Entrando..." : "Entrar"}
        </button>
      </form>
    </section>
  `;
}

function renderRoutesScreen() {
  return `
    ${renderTopbar(true)}
    <section class="card">
      <div class="topbar">
        <h1>Mi ruta</h1>
        <button id="btn-refresh-routes" class="btn btn-link" type="button">Actualizar</button>
      </div>
      ${state.error ? `<div class="notice error">${escapeHtml(state.error)}</div>` : ""}
      ${
        state.permissionWarning
          ? `<div class="notice error">
               ${escapeHtml(state.permissionWarning)}
               <div style="margin-top:8px">
                 <button id="btn-open-settings" class="btn btn-secondary" type="button">Abrir ajustes</button>
               </div>
             </div>`
          : ""
      }
      <p class="notice muted">Toca tu embarque en tránsito para iniciar el rastreo GPS en primer plano.</p>
    </section>
    ${state.shipments
      .map(
        (s) => `
      <article class="card">
        <div class="topbar">
          <strong>${escapeHtml(s.folio)}</strong>
          <span class="badge ok">En tránsito</span>
        </div>
        <div class="meta-row">
          <span>Ruta</span>
          <strong>${escapeHtml(s.origin || "Origen pendiente")} → ${escapeHtml(s.destination || "Destino pendiente")}</strong>
          <small>${escapeHtml([s.route_folio, s.route_name].filter(Boolean).join(" · "))}</small>
        </div>
        <div class="meta-row">
          <span>Tiempo estimado</span>
          <strong>${escapeHtml(formatEstimatedMinutes(s.estimated_minutes))}</strong>
        </div>
        <div class="meta-row">
          <span>Destino y receptor</span>
          <strong>${escapeHtml(s.shipping_address || "Sin dirección")}</strong>
          <small>Recibe: ${escapeHtml(s.receiver_name || s.customer_name || "Pendiente")}</small>
        </div>
        <div class="meta-row">
          <span>Fecha programada</span>
          <strong>${escapeHtml(s.scheduled_date || s.route_date || "Sin fecha")}</strong>
        </div>
        <div class="meta-row">
          <span>Qué va a descargar (${Number(s.package_count || 0)} bultos · ${Number(s.total_weight || 0)} kg)</span>
          <ul class="lines-list">
            ${(s.lines || [])
              .map(
                (line) =>
                  `<li>${escapeHtml(line.itemName)} — <strong>${Number(line.quantity)} ${escapeHtml(line.unitSymbol || "")}</strong></li>`
              )
              .join("")}
          </ul>
        </div>
        <button class="btn btn-primary" type="button" data-start-shipment="${s.id}" ${state.loading ? "disabled" : ""}>
          Iniciar rastreo
        </button>
      </article>
    `
      )
      .join("")}
  `;
}

function renderTrackingScreen() {
  const s = state.activeShipment;
  const badgeClass =
    state.trackingStatus === "Rastreando" ? "ok" : state.trackingStatus === "Sin señal" ? "warn" : "danger";
  return `
    ${renderTopbar(false)}
    <section class="card">
      <div class="topbar">
        <h1>Rastreando ${escapeHtml(s?.folio || "")}</h1>
        <span class="badge ${badgeClass}">${escapeHtml(state.trackingStatus)}</span>
      </div>
      ${state.error ? `<div class="notice error">${escapeHtml(state.error)}</div>` : ""}
      ${
        state.permissionWarning
          ? `<div class="notice error">
               ${escapeHtml(state.permissionWarning)}
               <div style="margin-top:8px">
                 <button id="btn-open-settings" class="btn btn-secondary" type="button">Abrir ajustes</button>
               </div>
             </div>`
          : ""
      }
      <div class="metrics-grid">
        <div class="metric-box">
          <span>Velocidad actual</span>
          <strong>${Number(state.currentSpeedKmh || 0).toFixed(1)} km/h</strong>
        </div>
        <div class="metric-box">
          <span>Km recorridos</span>
          <strong>${Number(state.totalKm || 0).toFixed(2)} km</strong>
        </div>
        <div class="metric-box">
          <span>Puntos en cola</span>
          <strong>${state.queue.length}</strong>
          <small>${state.queue.length ? "Pendientes de envío" : "Todo enviado"}</small>
        </div>
        <div class="metric-box">
          <span>Última enviada</span>
          <strong style="font-size:14px">${
            state.lastSentPoint
              ? `${state.lastSentPoint.latitude.toFixed(4)}, ${state.lastSentPoint.longitude.toFixed(4)}`
              : "Pendiente"
          }</strong>
          <small>${escapeHtml(formatDateTime(state.lastSentPoint?.recordedAt))}</small>
        </div>
      </div>
      <p class="notice info">
        Notificación activa: "Rastreando ruta ${escapeHtml(s?.folio || "")}". Si cierras la app por completo o quitas los permisos de ubicación, el rastreo se pausa. La entrega se confirma desde el ERP.
      </p>
      <button id="btn-stop-tracking" class="btn btn-danger" type="button">Detener rastreo</button>
    </section>
  `;
}

function renderEmptyScreen() {
  return `
    ${renderTopbar(true)}
    <section class="card">
      <h1>Sin ruta</h1>
      ${state.error ? `<div class="notice error">${escapeHtml(state.error)}</div>` : ""}
      <p class="notice muted">No tienes ruta en tránsito</p>
      <button id="btn-refresh-empty" class="btn btn-primary" type="button" ${state.loading ? "disabled" : ""}>
        ${state.loading ? "Actualizando..." : "Actualizar"}
      </button>
    </section>
  `;
}

function render() {
  if (!state.session) state.screen = "login";
  if (state.screen === "login") appEl.innerHTML = renderLoginScreen();
  else if (state.screen === "tracking" && state.activeShipment) appEl.innerHTML = renderTrackingScreen();
  else if (state.screen === "empty") appEl.innerHTML = renderEmptyScreen();
  else appEl.innerHTML = renderRoutesScreen();

  document.getElementById("driver-login-form")?.addEventListener("submit", handleLogin);
  document.getElementById("btn-toggle-url")?.addEventListener("click", () => {
    state.showSettings = true;
    render();
  });
  document.getElementById("btn-logout")?.addEventListener("click", async () => {
    await stopTrackingInternal("", true);
    clearSession();
    state.screen = "login";
    render();
  });
  document.getElementById("btn-refresh-routes")?.addEventListener("click", loadShipments);
  document.getElementById("btn-refresh-empty")?.addEventListener("click", loadShipments);
  document.getElementById("btn-stop-tracking")?.addEventListener("click", () => {
    void flushQueue().finally(() => stopTrackingInternal("", false));
  });
  document.getElementById("btn-open-settings")?.addEventListener("click", openSystemLocationSettings);
  document.querySelectorAll("[data-start-shipment]").forEach((btn) => {
    btn.addEventListener("click", () => startTrackingForShipment(Number(btn.dataset.startShipment)));
  });
}

window.addEventListener("online", () => {
  if (state.activeShipment) {
    state.trackingStatus = "Rastreando";
    render();
  }
  void flushQueue();
});

window.addEventListener("offline", () => {
  if (state.activeShipment) {
    state.trackingStatus = "Sin señal";
    render();
  }
});

(async function bootstrap() {
  if (!state.session?.token || new Date(state.session.expiresAt).getTime() <= Date.now()) {
    clearSession();
    state.screen = "login";
    render();
    return;
  }
  await loadShipments();
  if (state.queue.length) void flushQueue();
})();
