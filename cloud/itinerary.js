// Pure ES module compatible with Cloudflare Workers and Node.js (zero node:* imports).
// Implements the "Itinéraire nomade intelligent" domain logic, routing abstraction, and geocoding.

export const ALLOWED_STATUSES = ["acceptée", "terminée", "annulée"];
export const MIN_TASK_AMOUNT_EUR = 30;

export const DEFAULT_ITINERARY_SETTINGS = {
  startAddress: "",
  startPostcode: "",
  startCity: "",
  startLatitude: null,
  startLongitude: null,
  safetyMarginMinutes: 20
};

const ROUTE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ESTIMATE_CACHE_TTL_MS = 30 * 1000;
const DEFAULT_ROUTE_TIMEOUT_MS = 8000;
const DEFAULT_ROUTING_URL = "https://router.project-osrm.org";
const DEFAULT_ROUTING_FALLBACK_URL = "https://routing.openstreetmap.de/routed-car";
const DEFAULT_ROUTING_USER_AGENT = "MissionRadar/1.0 (+https://task-archive.weblocalis.workers.dev)";
const GEOCODE_TIMEOUT_MS = 5000;

function toNum(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function evaluateTaskAmountEligibility(amountInput) {
  const amount = toNum(amountInput);
  if (amount === null || amount <= 0) {
    return {
      eligible: false,
      excludedBelowMinimum: false,
      amountEUR: null,
      reasonCode: "missing-amount",
      reason: "Rémunération absente ou nulle"
    };
  }
  if (amount < MIN_TASK_AMOUNT_EUR) {
    return {
      eligible: false,
      excludedBelowMinimum: true,
      amountEUR: amount,
      reasonCode: "below-minimum-amount",
      reason: `Montant brut inférieur au seuil minimum (${MIN_TASK_AMOUNT_EUR} €)`
    };
  }
  return {
    eligible: true,
    excludedBelowMinimum: false,
    amountEUR: amount,
    reasonCode: null,
    reason: null
  };
}

export function isValidCoords(lat, lon) {
  const la = toNum(lat);
  const lo = toNum(lon);
  if (la === null || lo === null) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (la === 0 && lo === 0) return false;
  return true;
}

export function haversineKm(from, to) {
  if (!from || !to) return null;
  if (!isValidCoords(from.latitude, from.longitude) || !isValidCoords(to.latitude, to.longitude)) return null;
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(to.latitude - from.latitude);
  const dLon = rad(to.longitude - from.longitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(from.latitude)) * Math.cos(rad(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Convert a Europe/Paris local date (YYYY-MM-DD) + time (HH:MM) to exact UTC epoch ms (DST-aware CET/CEST).
export function parisLocalToUtcMs(dateStr, timeStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) return null;
  if (!/^\d{2}:\d{2}$/.test(String(timeStr || ""))) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;

  const guessUtc = Date.UTC(y, m - 1, d, hh, mm, 0);
  const dtf = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(guessUtc)).map((p) => [p.type, p.value]));
  const renderedAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  const offsetMs = renderedAsUtc - guessUtc;
  let result = guessUtc - offsetMs;

  // Verify once more across DST transitions
  const p2 = Object.fromEntries(dtf.formatToParts(new Date(result)).map((p) => [p.type, p.value]));
  const rendered2 = Date.UTC(
    Number(p2.year),
    Number(p2.month) - 1,
    Number(p2.day),
    Number(p2.hour),
    Number(p2.minute),
    Number(p2.second)
  );
  if (rendered2 !== guessUtc) {
    result -= rendered2 - guessUtc;
  }
  return result;
}

export function utcMsToParisParts(utcMs) {
  if (!Number.isFinite(utcMs)) return null;
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`
  };
}

export function computeLegCostEUR(distanceKm, costSettings = {}) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return null;
  const fuelPrice = toNum(costSettings.fuelPriceEUR) ?? 1.8;
  const consumption = toNum(costSettings.consumptionLPer100Km) ?? 8;
  const extraPerKm = toNum(costSettings.extraCostPerKmEUR) ?? 0.15;
  const fuelCost = (distanceKm * consumption) / 100 * fuelPrice;
  const wearCost = distanceKm * extraPerKm;
  return Math.round((fuelCost + wearCost) * 100) / 100;
}

export function normalizeRouteGeometry(rawGeometry) {
  if (!rawGeometry || rawGeometry.type !== "LineString" || !Array.isArray(rawGeometry.coordinates)) {
    return null;
  }
  const coords = [];
  for (const pt of rawGeometry.coordinates) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lon = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) continue;
    // Round to 5 decimals (~1.1 m precision) to keep D1 cache compact while preserving real road shape
    const rLon = Math.round(lon * 1e5) / 1e5;
    const rLat = Math.round(lat * 1e5) / 1e5;
    const prev = coords[coords.length - 1];
    if (!prev || prev[0] !== rLon || prev[1] !== rLat) {
      coords.push([rLon, rLat]);
    }
  }
  return coords.length >= 2 ? { type: "LineString", coordinates: coords } : null;
}

function estimateRouteLeg(from, to, costSettings = {}, warning = null) {
  const straight = haversineKm(from, to);
  if (straight === null) return null;
  if (straight < 0.05) {
    return {
      distanceKm: 0,
      durationMinutes: 0,
      provider: "same-point",
      source: "same-point",
      cached: false,
      estimated: false,
      routingError: false,
      routingStatus: "ok",
      geometry: null,
      calculatedAt: null,
      warning: null
    };
  }
  const roadFactor = toNum(costSettings.roadDistanceFactor) ?? 1.3;
  const avgSpeed = Math.max(10, toNum(costSettings.averageSpeedKmH) ?? 60);
  const distanceKm = Math.round(straight * roadFactor * 10) / 10;
  const durationMinutes = Math.max(1, Math.round((distanceKm / avgSpeed) * 60));
  return {
    distanceKm,
    durationMinutes,
    provider: "estimate",
    source: "estimate",
    cached: false,
    estimated: true,
    routingError: true,
    routingStatus: "error",
    geometry: null,
    calculatedAt: new Date().toISOString(),
    warning: warning || "Itinéraire routier OSRM indisponible — durée estimée, tracé masqué."
  };
}

function makeRouteCacheKey(from, to, provider) {
  const r = (v) => Number(v).toFixed(4);
  return `${provider}:${r(from.latitude)},${r(from.longitude)}->${r(to.latitude)},${to.longitude.toFixed(4)}`;
}

function parseRoutingEndpoint(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "none" || trimmed === "off") return null;
  let parsedBase;
  try {
    parsedBase = new URL(trimmed);
  } catch {
    throw new Error("URL du service de routage invalide.");
  }
  if (!["https:", "http:"].includes(parsedBase.protocol)) {
    throw new Error("Protocole de routage non autorisé.");
  }
  return `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, "")}`;
}

async function fetchSingleOsrmEndpoint(baseUrl, from, to, env = {}) {
  const coords = `${from.longitude.toFixed(5)},${from.latitude.toFixed(5)};${to.longitude.toFixed(5)},${to.latitude.toFixed(5)}`;
  const url = `${baseUrl}/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=false`;

  const headers = {
    accept: "application/json",
    "user-agent": String(env.ROUTING_USER_AGENT || DEFAULT_ROUTING_USER_AGENT).trim()
  };
  if (env.ROUTING_API_KEY) {
    headers.authorization = `Bearer ${String(env.ROUTING_API_KEY).trim()}`;
  }

  const rawTimeout = toNum(env.ROUTING_TIMEOUT_MS);
  const timeoutMs = rawTimeout !== null ? Math.min(20000, Math.max(20, Math.round(rawTimeout))) : DEFAULT_ROUTE_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(url, { signal: controller.signal, headers });
    } catch (err) {
      if (err && err.name === "AbortError") {
        const timeoutErr = new Error(`Délai OSRM dépassé (${timeoutMs} ms)`);
        timeoutErr.retryable = true;
        throw timeoutErr;
      }
      const netErr = new Error((err && err.message) || "erreur réseau OSRM");
      netErr.retryable = true;
      throw netErr;
    }

    if (!res.ok) {
      const httpErr = new Error(`Routage HTTP ${res.status}`);
      httpErr.retryable = res.status === 403 || res.status === 408 || res.status === 429 || res.status >= 500;
      throw httpErr;
    }

    let data;
    try {
      data = await res.json();
    } catch {
      const jsonErr = new Error("Réponse JSON routage invalide");
      jsonErr.retryable = true;
      throw jsonErr;
    }

    if (data && data.code && data.code !== "Ok") {
      throw new Error(`Routage OSRM (${data.code}${data.message ? ": " + data.message : ""})`);
    }
    const route = data && Array.isArray(data.routes) ? data.routes[0] : null;
    if (!route || !Number.isFinite(route.distance) || route.distance < 0 || !Number.isFinite(route.duration) || route.duration < 0) {
      throw new Error("Réponse routage incomplète");
    }

    const geometry = normalizeRouteGeometry(route.geometry);
    const hasGeometry = geometry !== null;
    return {
      distanceKm: Math.round((route.distance / 1000) * 10) / 10,
      durationMinutes: route.distance < 50 ? 0 : Math.max(1, Math.round(route.duration / 60)),
      provider: "osrm",
      source: "live",
      cached: false,
      estimated: false,
      routingError: !hasGeometry,
      routingStatus: hasGeometry ? "ok" : "missing_geometry",
      geometry,
      calculatedAt: new Date().toISOString(),
      warning: hasGeometry ? null : "Métriques routières OSRM reçues sans géométrie GeoJSON valide — tracé masqué."
    };
  } finally {
    clearTimeout(timer);
  }
}

// Configurable routing provider abstraction (OSRM by default; server-side only, no exposed API keys).
export async function fetchOsrmRoute(from, to, env = {}) {
  const primaryBase = parseRoutingEndpoint(env.ROUTING_API_URL || DEFAULT_ROUTING_URL);
  if (!primaryBase) {
    throw new Error("URL du service de routage invalide.");
  }

  let fallbackBase = null;
  if (env.ROUTING_FALLBACK_URL !== undefined && env.ROUTING_FALLBACK_URL !== null && String(env.ROUTING_FALLBACK_URL).trim() !== "") {
    fallbackBase = parseRoutingEndpoint(env.ROUTING_FALLBACK_URL);
  } else if (!env.ROUTING_API_URL) {
    fallbackBase = parseRoutingEndpoint(DEFAULT_ROUTING_FALLBACK_URL);
  }

  let primaryError = null;
  let partialResult = null;
  try {
    const res1 = await fetchSingleOsrmEndpoint(primaryBase, from, to, env);
    if (res1.geometry) return res1;
    partialResult = res1;
  } catch (err) {
    primaryError = err;
    if (!err || !err.retryable) throw err;
  }

  // Controlled single second attempt:
  // - On primary transport/HTTP/JSON error: try fallbackBase (or retry primary once if fallback disabled).
  // - On 200 without geometry: only hit explicit fallback or retry primary (preserving attempt #1 metrics if retry fails).
  const retryBase = fallbackBase || primaryBase;
  if (partialResult) {
    if (!env.ROUTING_FALLBACK_URL && !env.ROUTING_API_URL) {
      // If using default public endpoints and primary returned 200 without geometry, retry on primary only
      // unless fallback was explicitly requested, avoiding unexpected cross-host calls on mocked OSRM tests.
      try {
        const res2 = await fetchSingleOsrmEndpoint(primaryBase, from, to, env);
        if (res2.geometry) return res2;
      } catch {
        // Keep partialResult metrics cleanly
      }
      return partialResult;
    }
    try {
      const res2 = await fetchSingleOsrmEndpoint(retryBase, from, to, env);
      if (res2.geometry) return res2;
      return res2;
    } catch {
      return partialResult;
    }
  }

  try {
    return await fetchSingleOsrmEndpoint(retryBase, from, to, env);
  } catch (err2) {
    throw err2 || primaryError;
  }
}

export async function getRouteLeg(from, to, { env = {}, costSettings = {}, memCache = null, forceRefresh = false } = {}) {
  if (!from || !to) return null;
  if (!isValidCoords(from.latitude, from.longitude) || !isValidCoords(to.latitude, to.longitude)) return null;

  const straight = haversineKm(from, to);
  if (straight !== null && straight < 0.05) {
    return {
      distanceKm: 0,
      durationMinutes: 0,
      provider: "same-point",
      source: "same-point",
      cached: false,
      estimated: false,
      routingError: false,
      routingStatus: "ok",
      geometry: null,
      calculatedAt: null,
      warning: null
    };
  }

  const key = makeRouteCacheKey(from, to, "osrm");
  if (!forceRefresh && memCache && memCache.has(key)) {
    return memCache.get(key);
  }

  // Check persistent D1 route_cache
  if (!forceRefresh && env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT provider, distance_km, duration_minutes, source, created_at, geometry_json, routing_status, error_message FROM route_cache WHERE cache_key = ?"
      )
        .bind(key)
        .first();
      if (row) {
        const ageMs = Date.now() - Date.parse(row.created_at || 0);
        const isEstimate = row.source === "estimate" || row.routing_status === "error";
        let geometry = null;
        if (row.geometry_json) {
          try {
            geometry = normalizeRouteGeometry(JSON.parse(row.geometry_json));
          } catch {
            geometry = null;
          }
        }
        const rowStatus = row.routing_status || (isEstimate ? "error" : geometry ? "ok" : "missing_geometry");
        const hasCompleteRoadRoute = !isEstimate && rowStatus === "ok" && geometry !== null;

        if (hasCompleteRoadRoute && Number.isFinite(ageMs) && ageMs < ROUTE_CACHE_TTL_MS) {
          const cached = {
            distanceKm: Number(row.distance_km),
            durationMinutes: Number(row.duration_minutes),
            provider: row.provider,
            source: "cache",
            cached: true,
            estimated: false,
            routingError: false,
            routingStatus: "ok",
            geometry,
            calculatedAt: row.created_at || null,
            warning: null
          };
          if (memCache) memCache.set(key, cached);
          return cached;
        }

        // Only reuse error fallback for a very short cooldown (30s) so an old OSRM outage never blocks future retries
        const rawEstimateCooldown = toNum(env.ESTIMATE_RETRY_COOLDOWN_MS);
        const estimateCooldownMs = rawEstimateCooldown !== null ? Math.max(0, rawEstimateCooldown) : ESTIMATE_CACHE_TTL_MS;
        if (isEstimate && Number.isFinite(ageMs) && ageMs < estimateCooldownMs) {
          const cachedErr = {
            distanceKm: Number(row.distance_km),
            durationMinutes: Number(row.duration_minutes),
            provider: row.provider || "estimate",
            source: "estimate",
            cached: true,
            estimated: true,
            routingError: true,
            routingStatus: "error",
            geometry: null,
            calculatedAt: row.created_at || null,
            warning: row.error_message || "Itinéraire routier OSRM indisponible — estimation récente, tracé masqué."
          };
          if (memCache) memCache.set(key, cachedErr);
          return cachedErr;
        }
        // Any cached entry lacking valid geometry (e.g. legacy or missing_geometry) is incomplete -> fall through & refresh OSRM
      }
    } catch {
      // Cache read failure must never break routing
    }
  }

  let leg;
  try {
    leg = await fetchOsrmRoute(from, to, env);
  } catch (err) {
    const reason = (err && err.message) || "erreur réseau";
    leg = estimateRouteLeg(
      from,
      to,
      costSettings,
      `Itinéraire routier OSRM indisponible (${reason}) — tracé masqué, estimation horaire conservée.`
    );
  }

  if (leg && memCache) memCache.set(key, leg);
  if (leg && env.DB) {
    try {
      const geometryJson = leg.geometry ? JSON.stringify(leg.geometry) : null;
      const routingStatus = leg.routingStatus || (leg.estimated ? "error" : leg.geometry ? "ok" : "missing_geometry");
      const errorMessage = leg.warning || null;
      await env.DB.prepare(
        "INSERT INTO route_cache (cache_key, provider, distance_km, duration_minutes, source, created_at, geometry_json, routing_status, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(cache_key) DO UPDATE SET provider=excluded.provider, distance_km=excluded.distance_km, duration_minutes=excluded.duration_minutes, source=excluded.source, created_at=excluded.created_at, geometry_json=excluded.geometry_json, routing_status=excluded.routing_status, error_message=excluded.error_message"
      )
        .bind(
          key,
          leg.provider,
          leg.distanceKm,
          leg.durationMinutes,
          leg.estimated ? "estimate" : "live",
          leg.calculatedAt || new Date().toISOString(),
          geometryJson,
          routingStatus,
          errorMessage
        )
        .run();
    } catch {
      // Ignore cache write errors
    }
  }
  return leg;
}

// Normalize pasted French addresses (abbreviations, curly apostrophes, commas, accents preserved).
export function normalizeFrenchAddressQuery(raw, explicitPostcode = "") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[’ʼ`]/g, "'")
    .replace(/,/g, " ")
    .replace(/\bav\.?(?=\s)/gi, "Avenue")
    .replace(/\b(?:bd|bld)\.?(?=\s)/gi, "Boulevard")
    .replace(/\brte\.?(?=\s)/gi, "Route")
    .replace(/\bpl\.?(?=\s)/gi, "Place")
    .replace(/\bimp\.?(?=\s)/gi, "Impasse")
    .replace(/\ball\.?(?=\s)/gi, "Allée")
    .replace(/\bch\.?(?=\s)/gi, "Chemin")
    .replace(/\bst\.?(?=\s)/gi, "Saint")
    .replace(/\bste\.?(?=\s)/gi, "Sainte")
    .replace(/\s+/g, " ")
    .trim();
  const explicitCp = String(explicitPostcode || "").trim();
  const cpMatch = cleaned.match(/\b(\d{5})\b/);
  const postcode = /^\d{5}$/.test(explicitCp) ? explicitCp : (cpMatch ? cpMatch[1] : "");
  return { query: cleaned, postcode };
}

// Determine whether the top geocoding candidate is sufficiently confident and unambiguous.
export function isUnambiguousGeocode(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return false;
  const top = candidates[0];
  const topScore = Number(top && top.score) || 0;
  if (topScore < 0.75) return false;
  if (candidates.length === 1) return true;
  const secondScore = Number(candidates[1] && candidates[1].score) || 0;
  return topScore - secondScore >= 0.15;
}

// Address geocoding returning ranked candidates for manual validation when ambiguous.
export async function geocodeAddressCandidates(query, postcode = "", limit = 5) {
  const normalized = normalizeFrenchAddressQuery(query, postcode);
  const q = normalized.query;
  if (q.length < 3) return [];
  const cp = normalized.postcode;
  const safeLimit = Math.min(Math.max(1, Number(limit) || 5), 5);

  const runSearch = async (withPostcode) => {
    const params = new URLSearchParams({ q, limit: String(safeLimit) });
    if (withPostcode && /^\d{5}$/.test(cp)) params.set("postcode", cp);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEOCODE_TIMEOUT_MS);
    try {
      const res = await fetch(`https://api-adresse.data.gouv.fr/search/?${params.toString()}`, {
        signal: controller.signal,
        headers: { accept: "application/json" }
      });
      if (!res.ok) throw new Error(`Géocodage HTTP ${res.status}`);
      const data = await res.json();
      return Array.isArray(data.features) ? data.features : [];
    } finally {
      clearTimeout(timer);
    }
  };

  let features = await runSearch(true);
  if (!features.length && cp) {
    features = await runSearch(false);
  }

  return features
    .map((f) => {
      const coords = f && f.geometry && f.geometry.coordinates;
      const p = (f && f.properties) || {};
      if (!Array.isArray(coords) || coords.length < 2) return null;
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!isValidCoords(lat, lon)) return null;
      return {
        label: String(p.label || ""),
        address: String(p.name || p.label || ""),
        postcode: String(p.postcode || ""),
        city: String(p.city || ""),
        latitude: Math.round(lat * 1e6) / 1e6,
        longitude: Math.round(lon * 1e6) / 1e6,
        score: Math.round((Number(p.score) || 0) * 100) / 100,
        type: String(p.type || "")
      };
    })
    .filter(Boolean);
}

// Validation helpers for D1 mutations
export function validateItinerarySettings(input) {
  if (!input || typeof input !== "object") throw new Error("Paramètres invalides.");
  const startAddress = String(input.startAddress || "").trim().slice(0, 240);
  const startPostcode = String(input.startPostcode || "").trim();
  if (startPostcode && !/^\d{5}$/.test(startPostcode)) {
    throw new Error("Le code postal de départ doit contenir 5 chiffres.");
  }
  const startCity = String(input.startCity || "").trim().slice(0, 120);
  const rawLat = toNum(input.startLatitude);
  const rawLon = toNum(input.startLongitude);
  let startLatitude = null;
  let startLongitude = null;
  if (rawLat !== null || rawLon !== null) {
    if (!isValidCoords(rawLat, rawLon)) throw new Error("Coordonnées GPS de départ invalides.");
    startLatitude = Math.round(rawLat * 1e6) / 1e6;
    startLongitude = Math.round(rawLon * 1e6) / 1e6;
  }
  const margin = toNum(input.safetyMarginMinutes);
  const safetyMarginMinutes = margin === null ? 20 : Math.round(margin);
  if (safetyMarginMinutes < 0 || safetyMarginMinutes > 240) {
    throw new Error("La marge de sécurité doit être comprise entre 0 et 240 minutes.");
  }
  return { startAddress, startPostcode, startCity, startLatitude, startLongitude, safetyMarginMinutes };
}

export function validateInterventionInput(input) {
  if (!input || typeof input !== "object") throw new Error("Données d'intervention invalides.");
  const title = String(input.title || "").trim().slice(0, 160);
  if (!title) throw new Error("Le titre de l'intervention est obligatoire.");

  const taskRef = String(input.taskRef || "").trim().slice(0, 100);
  const address = String(input.address || "").trim().slice(0, 240);
  const postcode = String(input.postcode || "").trim();
  if (postcode && !/^\d{5}$/.test(postcode)) {
    throw new Error("Le code postal doit contenir 5 chiffres.");
  }
  const city = String(input.city || "").trim().slice(0, 120);

  const interventionDate = String(input.date || input.interventionDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(interventionDate)) {
    throw new Error("La date doit être au format AAAA-MM-JJ.");
  }
  const startTime = String(input.startTime || "").trim();
  if (!/^\d{2}:\d{2}$/.test(startTime) || parisLocalToUtcMs(interventionDate, startTime) === null) {
    throw new Error("L'heure de début doit être au format HH:MM valide.");
  }

  let durationMinutes = toNum(input.durationMinutes);
  if (durationMinutes === null && input.durationHours !== undefined && input.durationHours !== null && input.durationHours !== "") {
    const hrs = toNum(input.durationHours);
    if (hrs !== null) durationMinutes = Math.round(hrs * 60);
  }
  if (durationMinutes !== null) {
    durationMinutes = Math.round(durationMinutes);
    if (durationMinutes < 10 || durationMinutes > 1440) {
      throw new Error("La durée doit être comprise entre 10 min et 24 h.");
    }
  }

  const amountEUR = toNum(input.amountEUR);
  if (amountEUR !== null && (amountEUR < 0 || amountEUR > 50000)) {
    throw new Error("Le montant brut est invalide.");
  }

  const rawLat = toNum(input.latitude);
  const rawLon = toNum(input.longitude);
  let latitude = null;
  let longitude = null;
  if (rawLat !== null || rawLon !== null) {
    if (!isValidCoords(rawLat, rawLon)) throw new Error("Coordonnées GPS invalides.");
    latitude = Math.round(rawLat * 1e6) / 1e6;
    longitude = Math.round(rawLon * 1e6) / 1e6;
  }

  const geocodeVerified = input.geocodeVerified ? 1 : 0;
  const notes = String(input.notes || "").trim().slice(0, 600);
  const status = String(input.status || "acceptée").trim();
  if (!ALLOWED_STATUSES.includes(status)) {
    throw new Error("Statut invalide (acceptée, terminée, annulée).");
  }

  // Optional explicit per-leg origin override
  const originAddress = String(input.originAddress || "").trim().slice(0, 240);
  const originPostcode = String(input.originPostcode || "").trim();
  if (originPostcode && !/^\d{5}$/.test(originPostcode)) {
    throw new Error("Le code postal d'origine doit contenir 5 chiffres.");
  }
  const originCity = String(input.originCity || "").trim().slice(0, 120);
  const oLat = toNum(input.originLatitude);
  const oLon = toNum(input.originLongitude);
  let originLatitude = null;
  let originLongitude = null;
  if (oLat !== null || oLon !== null) {
    if (!isValidCoords(oLat, oLon)) throw new Error("Coordonnées GPS d'origine invalides.");
    originLatitude = Math.round(oLat * 1e6) / 1e6;
    originLongitude = Math.round(oLon * 1e6) / 1e6;
  }

  return {
    taskRef,
    title,
    address,
    postcode,
    city,
    latitude,
    longitude,
    geocodeVerified,
    date: interventionDate,
    startTime,
    durationMinutes,
    amountEUR,
    notes,
    status,
    originAddress,
    originPostcode,
    originCity,
    originLatitude,
    originLongitude
  };
}

export function rowToIntervention(row) {
  if (!row) return null;
  return {
    id: row.id,
    taskRef: row.task_ref || "",
    title: row.title,
    address: row.address || "",
    postcode: row.postcode || "",
    city: row.city || "",
    latitude: row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null,
    longitude: row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null,
    geocodeVerified: Boolean(row.geocode_verified),
    date: row.intervention_date,
    startTime: row.start_time,
    durationMinutes: row.duration_minutes !== null && row.duration_minutes !== undefined ? Number(row.duration_minutes) : null,
    amountEUR: row.amount_eur !== null && row.amount_eur !== undefined ? Number(row.amount_eur) : null,
    notes: row.notes || "",
    status: row.status || "acceptée",
    originAddress: row.origin_address || "",
    originPostcode: row.origin_postcode || "",
    originCity: row.origin_city || "",
    originLatitude: row.origin_latitude !== null && row.origin_latitude !== undefined ? Number(row.origin_latitude) : null,
    originLongitude: row.origin_longitude !== null && row.origin_longitude !== undefined ? Number(row.origin_longitude) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function ensureItinerarySchema(env) {
  if (!env.DB) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS planned_interventions (" +
      "id TEXT PRIMARY KEY, task_ref TEXT, title TEXT NOT NULL, address TEXT, postcode TEXT, city TEXT, " +
      "latitude REAL, longitude REAL, geocode_verified INTEGER NOT NULL DEFAULT 0, " +
      "intervention_date TEXT NOT NULL, start_time TEXT NOT NULL, duration_minutes INTEGER, " +
      "amount_eur REAL, notes TEXT, status TEXT NOT NULL DEFAULT 'acceptée', " +
      "origin_address TEXT, origin_postcode TEXT, origin_city TEXT, origin_latitude REAL, origin_longitude REAL, " +
      "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS itinerary_settings (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1), start_address TEXT, start_postcode TEXT, start_city TEXT, " +
      "start_latitude REAL, start_longitude REAL, safety_margin_minutes INTEGER NOT NULL DEFAULT 20, updated_at TEXT NOT NULL)"
  ).run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS route_cache (" +
      "cache_key TEXT PRIMARY KEY, provider TEXT NOT NULL, distance_km REAL NOT NULL, duration_minutes REAL NOT NULL, " +
      "source TEXT NOT NULL, created_at TEXT NOT NULL, geometry_json TEXT, routing_status TEXT NOT NULL DEFAULT 'ok', error_message TEXT)"
  ).run();
  // Idempotent upgrade for existing SQLite / Cloudflare D1 databases created before geometry_json / routing_status / error_message
  const colsToEnsure = [
    ["geometry_json", "TEXT"],
    ["routing_status", "TEXT NOT NULL DEFAULT 'ok'"],
    ["error_message", "TEXT"]
  ];
  let existingCols = null;
  try {
    const info = await env.DB.prepare("PRAGMA table_info(route_cache)").all();
    const cols = Array.isArray(info && info.results) ? info.results : [];
    if (cols.length > 0) {
      existingCols = new Set(cols.map((c) => c && c.name).filter(Boolean));
    }
  } catch {
    existingCols = null;
  }
  for (const [colName, colDef] of colsToEnsure) {
    if (existingCols && existingCols.has(colName)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE route_cache ADD COLUMN ${colName} ${colDef}`).run();
    } catch {
      // Ignore if column already exists (e.g., if PRAGMA was restricted or column existed)
    }
  }
}

export function formatLocationLabel(item) {
  if (!item) return "";
  const parts = [];
  if (item.city) parts.push(item.city);
  else if (item.address) parts.push(item.address);
  if (item.postcode && !parts.join(" ").includes(item.postcode)) parts.push(item.postcode);
  return parts.join(" ") || "Adresse non renseignée";
}

function makeOriginFromIntervention(item) {
  if (!item) return null;
  if (!isValidCoords(item.latitude, item.longitude)) return null;
  return {
    type: "mission",
    interventionId: item.id,
    label: `${item.title} (${formatLocationLabel(item)})`,
    shortLabel: formatLocationLabel(item),
    latitude: item.latitude,
    longitude: item.longitude
  };
}

function makeManualOrigin(itSettings) {
  if (!itSettings || !isValidCoords(itSettings.startLatitude, itSettings.startLongitude)) return null;
  const label = formatLocationLabel({
    address: itSettings.startAddress,
    postcode: itSettings.startPostcode,
    city: itSettings.startCity
  }) || "Point de départ manuel";
  return {
    type: "manual",
    interventionId: null,
    label: `Départ manuel (${label})`,
    shortLabel: label,
    latitude: itSettings.startLatitude,
    longitude: itSettings.startLongitude
  };
}

function makeOverrideOrigin(item) {
  if (!item || !isValidCoords(item.originLatitude, item.originLongitude)) return null;
  const label = formatLocationLabel({
    address: item.originAddress,
    postcode: item.originPostcode,
    city: item.originCity
  }) || "Origine personnalisée";
  return {
    type: "override",
    interventionId: null,
    label: `Origine personnalisée (${label})`,
    shortLabel: label,
    latitude: item.originLatitude,
    longitude: item.originLongitude
  };
}

function sortChronologically(items) {
  return [...items].sort((a, b) => {
    const am = parisLocalToUtcMs(a.date, a.startTime) ?? Number.MAX_SAFE_INTEGER;
    const bm = parisLocalToUtcMs(b.date, b.startTime) ?? Number.MAX_SAFE_INTEGER;
    if (am !== bm) return am - bm;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

// Pure nomadic itinerary calculator.
// FUNDAMENTAL RULE: Each accepted leg starts from the previous planned mission address (never assumes return home).
export async function computeItinerary(interventions, itinerarySettings = DEFAULT_ITINERARY_SETTINGS, costSettings = {}, routeLegFn) {
  const settings = { ...DEFAULT_ITINERARY_SETTINGS, ...(itinerarySettings || {}) };
  const marginMin = toNum(settings.safetyMarginMinutes) ?? 20;
  const lowRate = toNum(costSettings.lowHourlyRateEUR) ?? 20;
  const highRate = toNum(costSettings.highHourlyRateEUR) ?? 30;
  const resolveLeg = routeLegFn || ((from, to) => Promise.resolve(estimateRouteLeg(from, to, costSettings)));

  const sortedAll = sortChronologically(interventions || []);
  const active = sortedAll.filter((i) => i.status === "acceptée");
  const completed = sortedAll.filter((i) => i.status === "terminée");
  const cancelled = sortedAll.filter((i) => i.status === "annulée");

  // Track the full timeline of non-cancelled interventions so a completed mission stays the valid origin of the next accepted one.
  const timeline = sortChronologically([...completed, ...active]);
  const manualOrigin = makeManualOrigin(settings);

  const steps = [];
  const freeWindows = [];
  const legs = [];
  let prevEndUtcMs = null;
  let prevActiveOrCompleted = null;
  let firstAcceptedSeen = false;

  let totalDistanceKm = 0;
  let totalTravelMinutes = 0;
  let totalWorkMinutes = 0;
  let totalGrossEUR = 0;
  let totalTravelCostEUR = 0;
  let totalNetEUR = 0;
  let hasAnyNet = false;
  let conflictCount = 0;
  let riskCount = 0;
  let missingDataCount = 0;

  for (const item of timeline) {
    const startUtcMs = parisLocalToUtcMs(item.date, item.startTime);
    const hasDuration = Number.isFinite(item.durationMinutes) && item.durationMinutes > 0;
    const endUtcMs = startUtcMs !== null && hasDuration ? startUtcMs + item.durationMinutes * 60000 : null;
    const endParis = endUtcMs !== null ? utcMsToParisParts(endUtcMs) : null;
    const hasCoords = isValidCoords(item.latitude, item.longitude);

    if (item.status === "terminée") {
      steps.push({
        ...item,
        startUtcMs,
        endUtcMs,
        endDate: endParis ? endParis.date : null,
        endTime: endParis ? endParis.time : null,
        origin: null,
        leg: null,
        recommendedDepartureTime: null,
        recommendedDepartureDate: null,
        earliestArrivalTime: null,
        earliestArrivalDate: null,
        freeTimeMinutes: null,
        bufferAfterTravelMinutes: null,
        travelCostEUR: null,
        netEUR: null,
        effectiveHourlyEUR: null,
        profitabilityLabel: null,
        alerts: hasCoords ? [] : [{ code: "missing-coords", level: "warn", message: "Coordonnées GPS manquantes." }],
        planningState: "completed"
      });
      prevActiveOrCompleted = item;
      prevEndUtcMs = endUtcMs;
      continue;
    }

    // Active (acceptée) intervention
    const alerts = [];
    if (!hasCoords) alerts.push({ code: "missing-coords", level: "warn", message: "Adresse non géolocalisée : trajet impossible à calculer." });
    if (!hasDuration) alerts.push({ code: "missing-duration", level: "warn", message: "Durée non renseignée : fin de mission et marge inconnues." });
    if (!hasCoords || !hasDuration) missingDataCount += 1;

    // For the first upcoming accepted mission, an explicitly configured current parking point takes priority over stale completed history.
    // Following accepted missions remain chained from the preceding mission; per-leg overrides always win.
    const previousMissionOrigin = makeOriginFromIntervention(prevActiveOrCompleted);
    const origin = makeOverrideOrigin(item) || (!firstAcceptedSeen && manualOrigin ? manualOrigin : previousMissionOrigin || manualOrigin);

    let leg = null;
    let travelCostEUR = null;
    let recommendedDepartureUtcMs = null;
    let earliestArrivalUtcMs = null;
    let freeTimeMinutes = null;
    let bufferAfterTravelMinutes = null;

    if (prevEndUtcMs !== null && startUtcMs !== null) {
      freeTimeMinutes = Math.round((startUtcMs - prevEndUtcMs) / 60000);
      if (freeTimeMinutes < 0) {
        alerts.push({
          code: "time-overlap",
          level: "error",
          message: `Chevauchement horaire de ${Math.abs(freeTimeMinutes)} min avec la mission précédente.`
        });
      }
    }

    if (origin && hasCoords) {
      const resolved = await resolveLeg(origin, { latitude: item.latitude, longitude: item.longitude }, { interventionId: item.id });
      if (resolved) {
        leg = resolved;
        travelCostEUR = computeLegCostEUR(leg.distanceKm, costSettings);
        totalDistanceKm += leg.distanceKm;
        totalTravelMinutes += leg.durationMinutes;
        if (travelCostEUR !== null) totalTravelCostEUR += travelCostEUR;

        if (leg.estimated || (leg.provider !== "same-point" && !leg.geometry)) {
          alerts.push({
            code: "route-estimated",
            level: "info",
            message: leg.warning || "Tracé routier OSRM indisponible (estimation conservée)."
          });
        }

        if (startUtcMs !== null) {
          recommendedDepartureUtcMs = startUtcMs - (leg.durationMinutes + marginMin) * 60000;
        }
        if (prevEndUtcMs !== null) {
          earliestArrivalUtcMs = prevEndUtcMs + leg.durationMinutes * 60000;
          if (startUtcMs !== null) {
            bufferAfterTravelMinutes = Math.round((startUtcMs - earliestArrivalUtcMs) / 60000);
            if (bufferAfterTravelMinutes < 0) {
              alerts.push({
                code: "incompatible-travel",
                level: "error",
                message: `Trajet impossible dans les temps (retard estimé de ${Math.abs(bufferAfterTravelMinutes)} min).`
              });
            } else if (bufferAfterTravelMinutes < marginMin) {
              alerts.push({
                code: "tight-margin",
                level: "warn",
                message: `Risque de retard : marge de ${bufferAfterTravelMinutes} min (< ${marginMin} min souhaitées).`
              });
            }
          }
        }

        if (prevActiveOrCompleted && prevEndUtcMs !== null && startUtcMs !== null && bufferAfterTravelMinutes !== null && bufferAfterTravelMinutes >= 60) {
          const fromParts = utcMsToParisParts(prevEndUtcMs);
          const depUtcMs = recommendedDepartureUtcMs ?? startUtcMs;
          const toParts = utcMsToParisParts(depUtcMs);
          const windowBeforeDepartureMinutes = Math.max(0, Math.round((depUtcMs - prevEndUtcMs) / 60000));
          freeWindows.push({
            afterInterventionId: prevActiveOrCompleted.id,
            beforeInterventionId: item.id,
            fromDate: fromParts.date,
            fromTime: fromParts.time,
            toDate: toParts.date,
            toTime: toParts.time,
            totalGapMinutes: freeTimeMinutes,
            travelMinutes: leg.durationMinutes,
            netAvailableMinutes: bufferAfterTravelMinutes,
            safetyMarginMinutes: marginMin,
            windowBeforeDepartureMinutes,
            durationMinutes: bufferAfterTravelMinutes,
            originLabel: origin.shortLabel,
            originLatitude: origin.latitude,
            originLongitude: origin.longitude
          });
        }

        const isRoadMissing = leg.provider !== "same-point" && !leg.geometry;
        legs.push({
          fromLabel: origin.shortLabel,
          toLabel: formatLocationLabel(item),
          fromInterventionId: origin.interventionId || null,
          toInterventionId: item.id,
          fromLatitude: origin.latitude,
          fromLongitude: origin.longitude,
          toLatitude: item.latitude,
          toLongitude: item.longitude,
          distanceKm: leg.distanceKm,
          durationMinutes: leg.durationMinutes,
          estimated: Boolean(leg.estimated),
          routingError: Boolean(leg.routingError || leg.estimated || isRoadMissing),
          routingStatus: leg.routingStatus || (leg.estimated ? "error" : leg.geometry ? "ok" : leg.provider === "same-point" ? "ok" : "missing_geometry"),
          cached: Boolean(leg.cached || leg.source === "cache"),
          source: leg.source || null,
          calculatedAt: leg.calculatedAt || null,
          warning: leg.warning || null,
          provider: leg.provider,
          geometry: leg.geometry || null,
          interventionId: item.id,
          state: alerts.some((a) => a.level === "error") ? "conflict" : alerts.some((a) => a.code === "tight-margin") ? "risk" : "ok"
        });
      }
    } else if (prevActiveOrCompleted && hasCoords && !origin) {
      alerts.push({ code: "origin-missing-coords", level: "warn", message: "La mission précédente n'a pas de coordonnées GPS." });
    }

    const hasError = alerts.some((a) => a.level === "error");
    const hasRisk = alerts.some((a) => a.code === "tight-margin");
    if (hasError) conflictCount += 1;
    else if (hasRisk) riskCount += 1;

    if (hasDuration) totalWorkMinutes += item.durationMinutes;
    const amt = toNum(item.amountEUR);
    if (amt !== null && amt > 0) totalGrossEUR += amt;

    let netEUR = null;
    let effectiveHourlyEUR = null;
    let profitabilityLabel = "Données insuffisantes";
    let stepExclusionReason = null;
    if (amt !== null && amt > 0 && hasDuration && (travelCostEUR !== null || !origin)) {
      const cost = travelCostEUR ?? 0;
      const travelHrs = leg ? leg.durationMinutes / 60 : 0;
      const urssafRate = Math.max(0, Math.min(100, toNum(costSettings && costSettings.urssafRatePercent) ?? 21.2));
      const urssafEUR = Math.round(amt * urssafRate) / 100;
      netEUR = Math.round((amt - cost - urssafEUR) * 100) / 100;
      effectiveHourlyEUR = Math.round((netEUR / (item.durationMinutes / 60 + travelHrs)) * 100) / 100;
      totalNetEUR += netEUR;
      hasAnyNet = true;
      profitabilityLabel =
        effectiveHourlyEUR < lowRate ? "Peu rentable" : effectiveHourlyEUR >= highRate ? "Très rentable" : "À considérer";
    } else {
      const missingParts = [];
      if (amt === null || amt <= 0) missingParts.push("montant absent");
      if (!hasDuration) missingParts.push("durée absente");
      if (origin && travelCostEUR === null) missingParts.push("trajet non calculable (GPS manquant)");
      stepExclusionReason = missingParts.length ? missingParts.join(" · ") : null;
    }

    const recDep = recommendedDepartureUtcMs !== null ? utcMsToParisParts(recommendedDepartureUtcMs) : null;
    const earArr = earliestArrivalUtcMs !== null ? utcMsToParisParts(earliestArrivalUtcMs) : null;

    steps.push({
      ...item,
      startUtcMs,
      endUtcMs,
      endDate: endParis ? endParis.date : null,
      endTime: endParis ? endParis.time : null,
      origin,
      leg,
      recommendedDepartureDate: recDep ? recDep.date : null,
      recommendedDepartureTime: recDep ? recDep.time : null,
      earliestArrivalDate: earArr ? earArr.date : null,
      earliestArrivalTime: earArr ? earArr.time : null,
      freeTimeMinutes,
      bufferAfterTravelMinutes,
      safetyMarginMinutes: marginMin,
      marginAfterSafetyMinutes: bufferAfterTravelMinutes !== null ? bufferAfterTravelMinutes - marginMin : null,
      travelCostEUR,
      estimatedUrssafEUR: amt !== null && amt > 0 ? Math.round(amt * Math.max(0, Math.min(100, toNum(costSettings && costSettings.urssafRatePercent) ?? 21.2))) / 100 : null,
      netEUR,
      effectiveHourlyEUR,
      profitabilityLabel,
      exclusionReason: stepExclusionReason,
      alerts,
      planningState: hasError ? "conflict" : hasRisk ? "risk" : "ok"
    });

    firstAcceptedSeen = true;
    prevActiveOrCompleted = item;
    prevEndUtcMs = endUtcMs;
  }

  return {
    settings,
    steps,
    cancelled,
    legs,
    freeWindows,
    summary: {
      activeCount: active.length,
      completedCount: completed.length,
      cancelledCount: cancelled.length,
      totalDistanceKm: Math.round(totalDistanceKm * 10) / 10,
      totalTravelMinutes: Math.round(totalTravelMinutes),
      totalWorkMinutes: Math.round(totalWorkMinutes),
      totalGrossEUR: Math.round(totalGrossEUR * 100) / 100,
      totalTravelCostEUR: Math.round(totalTravelCostEUR * 100) / 100,
      totalNetEUR: hasAnyNet ? Math.round(totalNetEUR * 100) / 100 : null,
      conflictCount,
      riskCount,
      missingDataCount
    }
  };
}

// Parse a collected mission's scheduledAt ISO / local string into Europe/Paris { date, time }.
export function parseCandidateSchedule(scheduledAt) {
  if (!scheduledAt) return null;
  const raw = String(scheduledAt).trim();
  const localMatch = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?$/);
  if (localMatch) {
    const utcMs = parisLocalToUtcMs(localMatch[1], localMatch[2]);
    return utcMs !== null ? { date: localMatch[1], time: localMatch[2], utcMs } : null;
  }
  const dt = new Date(raw);
  if (!Number.isFinite(dt.getTime())) return null;
  const parts = utcMsToParisParts(dt.getTime());
  return parts ? { date: parts.date, time: parts.time, utcMs: dt.getTime() } : null;
}

// Simulates inserting a candidate mission into the nomadic itinerary WITHOUT mutating any accepted mission.
export async function evaluateCandidateInsertion(candidate, itineraryResult, costSettings = {}, routeLegFn) {
  const resolveLeg = routeLegFn || ((from, to) => Promise.resolve(estimateRouteLeg(from, to, costSettings)));
  const marginMin = toNum(itineraryResult && itineraryResult.settings && itineraryResult.settings.safetyMarginMinutes) ?? 20;
  const lowRate = toNum(costSettings.lowHourlyRateEUR) ?? 20;

  const sched = parseCandidateSchedule(candidate.scheduledAt || (candidate.date && candidate.startTime ? `${candidate.date}T${candidate.startTime}` : null));
  const durationHours = toNum(candidate.durationHours) ?? (toNum(candidate.durationMinutes) !== null ? toNum(candidate.durationMinutes) / 60 : null);
  const amountCheck = evaluateTaskAmountEligibility(candidate.amountEUR);
  const amountEUR = amountCheck.amountEUR;
  const candLat = toNum(candidate.latitude);
  const candLon = toNum(candidate.longitude);
  const hasCoords = isValidCoords(candLat, candLon);

  if (amountCheck.excludedBelowMinimum) {
    const excludedLabel = `Exclue (< ${MIN_TASK_AMOUNT_EUR} €)`;
    return {
      taskId: candidate.taskId || null,
      bonusEUR: candidate.bonusEUR ?? null,
      title: candidate.title || "Mission",
      url: candidate.url || "",
      postcode: candidate.postcode || "",
      address: candidate.address || "",
      city: candidate.city || "",
      rankLabel: candidate.rankLabel || excludedLabel,
      excluded: true,
      classicOriginPostcode: candidate.classicOriginPostcode || costSettings.postcode || null,
      classicDistanceKm: null,
      classicTravelCostEUR: null,
      classicNetEUR: null,
      classicEffectiveHourlyEUR: null,
      classicRankLabel: candidate.rankLabel || excludedLabel,
      latitude: hasCoords ? candLat : null,
      longitude: hasCoords ? candLon : null,
      date: sched ? sched.date : null,
      startTime: sched ? sched.time : null,
      durationMinutes: durationHours !== null && durationHours > 0 ? Math.round(durationHours * 60) : null,
      amountEUR,
      verdict: excludedLabel,
      reason: `${amountCheck.reason}.`,
      compatible: false,
      legIn: null,
      legOut: null,
      routingEstimated: false,
      routingSource: "none",
      deltaDistanceKm: null,
      deltaTravelMinutes: null,
      deltaTravelCostEUR: null,
      marginalNetEUR: null,
      marginalHourlyEUR: null,
      safetyMarginMinutes: marginMin,
      prevStep: null,
      nextStep: null,
      nextImpactAlert: null
    };
  }

  if (!sched || durationHours === null || durationHours <= 0 || !amountCheck.eligible || !hasCoords) {
    const missing = [];
    if (!sched) missing.push("date/heure");
    if (durationHours === null || durationHours <= 0) missing.push("durée");
    if (!amountCheck.eligible) missing.push("montant");
    if (!hasCoords) missing.push("coordonnées GPS");
    return {
      taskId: candidate.taskId || null,
      bonusEUR: candidate.bonusEUR ?? null,
      title: candidate.title || "Mission",
      url: candidate.url || "",
      postcode: candidate.postcode || "",
      address: candidate.address || "",
      city: candidate.city || "",
      rankLabel: candidate.rankLabel || "",
      classicOriginPostcode: candidate.classicOriginPostcode || costSettings.postcode || null,
      classicDistanceKm: toNum(candidate.distanceKm),
      classicTravelCostEUR: toNum(candidate.estimatedTravelCostEUR),
      classicNetEUR: toNum(candidate.netEUR),
      classicEffectiveHourlyEUR: toNum(candidate.effectiveHourlyEUR),
      classicRankLabel: candidate.rankLabel || "",
      latitude: hasCoords ? candLat : null,
      longitude: hasCoords ? candLon : null,
      date: sched ? sched.date : null,
      startTime: sched ? sched.time : null,
      durationMinutes: durationHours !== null && durationHours > 0 ? Math.round(durationHours * 60) : null,
      amountEUR: amountEUR !== null && amountEUR > 0 ? amountEUR : null,
      verdict: "Données insuffisantes",
      reason: `Données manquantes : ${missing.join(", ")}.`,
      compatible: false,
      legIn: null,
      legOut: null,
      routingEstimated: false,
      routingSource: "none",
      deltaDistanceKm: null,
      deltaTravelMinutes: null,
      deltaTravelCostEUR: null,
      marginalNetEUR: null,
      marginalHourlyEUR: null,
      safetyMarginMinutes: marginMin,
      prevStep: null,
      nextStep: null,
      nextImpactAlert: null
    };
  }

  const candStartMs = sched.utcMs;
  const candDurationMin = Math.round(durationHours * 60);
  const candEndMs = candStartMs + candDurationMin * 60000;
  const candPoint = { latitude: candLat, longitude: candLon };

  const steps = (itineraryResult && Array.isArray(itineraryResult.steps) ? itineraryResult.steps : [])
    .filter((s) => s.status !== "annulée" && Number.isFinite(s.startUtcMs));

  let prevStep = null;
  let nextStep = null;
  for (const s of steps) {
    if (s.startUtcMs <= candStartMs) prevStep = s;
    else if (!nextStep) nextStep = s;
  }

  const manualOrigin = makeManualOrigin(itineraryResult && itineraryResult.settings);
  // A completed historical mission is not the current parking anchor: when no upcoming accepted step precedes the candidate, use the manually updated current parking point first.
  const prevOrigin = prevStep && prevStep.status === "acceptée"
    ? makeOriginFromIntervention(prevStep)
    : manualOrigin || (prevStep ? makeOriginFromIntervention(prevStep) : null);
  const nextDest = nextStep && nextStep.status === "acceptée" && isValidCoords(nextStep.latitude, nextStep.longitude)
    ? { latitude: nextStep.latitude, longitude: nextStep.longitude, label: formatLocationLabel(nextStep) }
    : null;

  const legIn = prevOrigin ? await resolveLeg(prevOrigin, candPoint) : null;
  const legOut = nextDest ? await resolveLeg(candPoint, nextDest) : null;
  const directLeg = prevOrigin && nextDest ? await resolveLeg(prevOrigin, nextDest) : null;

  if ((prevOrigin && !legIn) || (nextDest && !legOut) || (prevOrigin && nextDest && !directLeg)) {
    return {
      taskId: candidate.taskId || null,
      bonusEUR: candidate.bonusEUR ?? null,
      title: candidate.title || "Mission",
      url: candidate.url || "",
      postcode: candidate.postcode || "",
      address: candidate.address || "",
      city: candidate.city || "",
      rankLabel: candidate.rankLabel || "",
      classicOriginPostcode: candidate.classicOriginPostcode || costSettings.postcode || null,
      classicDistanceKm: toNum(candidate.distanceKm),
      classicTravelCostEUR: toNum(candidate.estimatedTravelCostEUR),
      classicNetEUR: toNum(candidate.netEUR),
      classicEffectiveHourlyEUR: toNum(candidate.effectiveHourlyEUR),
      classicRankLabel: candidate.rankLabel || "",
      latitude: candLat,
      longitude: candLon,
      date: sched.date,
      startTime: sched.time,
      durationMinutes: candDurationMin,
      amountEUR,
      verdict: "Données insuffisantes",
      reason: "Trajet intermédiaire non calculable (données de routage indisponibles).",
      compatible: false,
      legIn,
      legOut,
      routingEstimated: false,
      routingSource: "none",
      deltaDistanceKm: null,
      deltaTravelMinutes: null,
      deltaTravelCostEUR: null,
      marginalNetEUR: null,
      marginalHourlyEUR: null,
      safetyMarginMinutes: marginMin,
      prevStep: prevStep ? { id: prevStep.id, title: prevStep.title, date: prevStep.date, startTime: prevStep.startTime } : null,
      nextStep: nextStep ? { id: nextStep.id, title: nextStep.title, date: nextStep.date, startTime: nextStep.startTime } : null,
      nextImpactAlert: null
    };
  }

  const inDist = legIn ? legIn.distanceKm : 0;
  const inMin = legIn ? legIn.durationMinutes : 0;
  const outDist = legOut ? legOut.distanceKm : 0;
  const outMin = legOut ? legOut.durationMinutes : 0;
  const directDist = directLeg ? directLeg.distanceKm : 0;
  const directMin = directLeg ? directLeg.durationMinutes : 0;

  const deltaDistanceKm = Math.round((inDist + outDist - directDist) * 10) / 10;
  const deltaTravelMinutes = Math.round(inMin + outMin - directMin);
  // Keep the signed route delta: a shorter route than the baseline is a real travel-cost/time saving.
  const absoluteDeltaCostEUR = computeLegCostEUR(Math.abs(deltaDistanceKm), costSettings) ?? 0;
  const deltaTravelCostEUR = deltaDistanceKm < 0 ? -absoluteDeltaCostEUR : absoluteDeltaCostEUR;

  const urssafRate = Math.max(0, Math.min(100, toNum(costSettings && costSettings.urssafRatePercent) ?? 21.2));
  const marginalUrssafEUR = Math.round(amountEUR * urssafRate) / 100;
  const marginalNetEUR = Math.round((amountEUR - deltaTravelCostEUR - marginalUrssafEUR) * 100) / 100;
  // Signed added route time matters: the candidate may shorten the itinerary.
  const effectiveAddedHours = Math.max(0.1, durationHours + deltaTravelMinutes / 60);
  const marginalHourlyEUR = Math.round((marginalNetEUR / effectiveAddedHours) * 100) / 100;

  const activeLegs = [legIn, legOut, directLeg].filter(Boolean);
  const routingEstimated = activeLegs.some((l) => Boolean(l.estimated));
  const routingSource = routingEstimated
    ? "estimate"
    : activeLegs.some((l) => l.provider === "osrm")
      ? "osrm"
      : activeLegs.some((l) => l.provider === "same-point")
        ? "same-point"
        : "none";

  // Temporal & travel feasibility checks against previous and next missions
  let incompatibleReason = null;
  let riskReason = null;
  let nextImpactAlert = null;

  if (prevStep && Number.isFinite(prevStep.endUtcMs)) {
    const gapBefore = Math.round((candStartMs - prevStep.endUtcMs) / 60000);
    if (gapBefore < 0) {
      incompatibleReason = `Chevauchement avec « ${prevStep.title} » (${Math.abs(gapBefore)} min).`;
    } else if (legIn) {
      const buf = gapBefore - legIn.durationMinutes;
      if (buf < 0) {
        incompatibleReason = `Impossible d'arriver depuis « ${prevStep.title} » (${Math.abs(buf)} min de retard estimé).`;
      } else if (buf < marginMin) {
        riskReason = `Marge serrée après « ${prevStep.title} » (${buf} min < ${marginMin} min).`;
      }
    }
  }

  if (nextStep && nextStep.status === "acceptée" && Number.isFinite(nextStep.startUtcMs)) {
    const gapAfter = Math.round((nextStep.startUtcMs - candEndMs) / 60000);
    if (gapAfter < 0) {
      incompatibleReason = incompatibleReason || `Chevauchement avec « ${nextStep.title} » (${Math.abs(gapAfter)} min).`;
      nextImpactAlert = `Conflit direct avec « ${nextStep.title} ».`;
    } else if (legOut) {
      const buf = gapAfter - legOut.durationMinutes;
      if (buf < 0) {
        incompatibleReason = incompatibleReason || `Retard estimé de ${Math.abs(buf)} min pour rejoindre « ${nextStep.title} ».`;
        nextImpactAlert = `Rend « ${nextStep.title} » inatteignable à l'heure.`;
      } else if (buf < marginMin) {
        riskReason = riskReason || `Marge serrée avant « ${nextStep.title} » (${buf} min < ${marginMin} min).`;
        nextImpactAlert = `Réduit la marge avant « ${nextStep.title} » à ${buf} min.`;
      }
    }
  }

  const standaloneHourly = toNum(candidate.effectiveHourlyEUR);
  const improvedByGrouping =
    !incompatibleReason &&
    !riskReason &&
    prevOrigin !== null &&
    (
      (standaloneHourly !== null && marginalHourlyEUR >= lowRate && marginalHourlyEUR > standaloneHourly + 3) ||
      (directLeg !== null && deltaDistanceKm <= 25 && marginalHourlyEUR >= lowRate) ||
      (prevStep !== null && inDist <= 30 && marginalHourlyEUR >= lowRate)
    );

  let verdict;
  let reason;
  if (incompatibleReason) {
    verdict = "Incompatible avec le planning";
    reason = incompatibleReason;
  } else if (riskReason) {
    verdict = "Risque de retard";
    reason = riskReason;
  } else if (improvedByGrouping) {
    verdict = "Rentabilité améliorée par regroupement";
    reason = nextStep
      ? `Détour limité (${deltaDistanceKm >= 0 ? "+" : ""}${deltaDistanceKm} km) entre deux étapes acceptées.`
      : `Départ direct depuis « ${prevStep ? prevStep.title : prevOrigin.shortLabel} » (${inDist} km).`;
  } else if (marginalHourlyEUR >= lowRate) {
    verdict = "Compatible avec l'itinéraire";
    reason = `Taux marginal ${marginalHourlyEUR.toFixed(2)} €/h avec marge respectée.`;
  } else {
    verdict = "Compatible sous réserve de déplacement";
    reason = `Horairement faisable mais taux marginal bas (${marginalHourlyEUR.toFixed(2)} €/h).`;
  }

  return {
    taskId: candidate.taskId || null,
    bonusEUR: candidate.bonusEUR ?? null,
    title: candidate.title || "Mission",
    url: candidate.url || "",
    postcode: candidate.postcode || "",
    address: candidate.address || "",
    city: candidate.city || "",
    rankLabel: candidate.rankLabel || "",
    classicOriginPostcode: candidate.classicOriginPostcode || costSettings.postcode || null,
    classicDistanceKm: toNum(candidate.distanceKm),
    classicTravelCostEUR: toNum(candidate.estimatedTravelCostEUR),
    classicNetEUR: toNum(candidate.netEUR),
    classicEffectiveHourlyEUR: toNum(candidate.effectiveHourlyEUR),
    classicRankLabel: candidate.rankLabel || "",
    latitude: candLat,
    longitude: candLon,
    date: sched.date,
    startTime: sched.time,
    durationMinutes: candDurationMin,
    amountEUR,
    verdict,
    reason,
    compatible: !incompatibleReason,
    legIn,
    legOut,
    routingEstimated,
    routingSource,
    deltaDistanceKm,
    deltaTravelMinutes,
    deltaTravelCostEUR,
    marginalNetEUR,
    marginalHourlyEUR,
    safetyMarginMinutes: marginMin,
    prevStep: prevStep ? { id: prevStep.id, title: prevStep.title, date: prevStep.date, startTime: prevStep.startTime } : null,
    nextStep: nextStep ? { id: nextStep.id, title: nextStep.title, date: nextStep.date, startTime: nextStep.startTime } : null,
    nextImpactAlert
  };
}
