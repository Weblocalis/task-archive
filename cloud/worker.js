import DASHBOARD from "./dashboard.js";

const allowedFields = ["taskId","title","url","scheduledAt","durationHours","amountEUR","postcode","distanceKm","roundTripKm","estimatedTravelHours","estimatedFuelCostEUR","estimatedTravelCostEUR","netEUR","effectiveHourlyEUR","score","rankLabel","rawText"];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
function localTime(date) { return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date); }
const GEO_TIMEOUT_MS = 4000;
const GEO_FAIL_TTL_MS = 60000;
const GEO_CONCURRENCY = 6;
const globalCoordsCache = new Map();
const globalGeoFailCache = new Map();

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function fetchCoordinatesOnce(code) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEO_TIMEOUT_MS);
  try {
    const response = await fetch("https://api-adresse.data.gouv.fr/search/?q=" + encodeURIComponent(code) + "&type=municipality&limit=1", {
      signal: controller.signal,
      headers: { accept: "application/json" }
    });
    if (!response.ok) return { ok: false, retryable: response.status >= 500 || response.status === 429, coords: null };
    const data = await response.json();
    const coordinates = data.features && data.features[0] && data.features[0].geometry && data.features[0].geometry.coordinates;
    return { ok: true, retryable: false, coords: coordinates ? { longitude: coordinates[0], latitude: coordinates[1] } : null };
  } catch (err) {
    return { ok: false, retryable: true, coords: null, error: err };
  } finally {
    clearTimeout(timer);
  }
}

async function cloudCoordinates(postcode, cache) {
  const code = String(postcode || "").trim();
  if (!code || !/^\d{5}$/.test(code)) return null;
  if (globalCoordsCache.has(code)) return globalCoordsCache.get(code);
  const failedAt = globalGeoFailCache.get(code);
  if (failedAt && Date.now() - failedAt < GEO_FAIL_TTL_MS) return null;
  if (cache && cache.has(code)) return cache.get(code);
  const promise = (async () => {
    let result = await fetchCoordinatesOnce(code);
    if (!result.ok && result.retryable) {
      await sleep(250);
      result = await fetchCoordinatesOnce(code);
    }
    if (result.ok) {
      globalGeoFailCache.delete(code);
      if (result.coords) globalCoordsCache.set(code, result.coords);
      return result.coords;
    }
    globalGeoFailCache.set(code, Date.now());
    const reason = result.error && (result.error.cause && result.error.cause.code || result.error.message || result.error.name);
    console.warn(`[Geocoding] Unavailable for ${code}${reason ? `: ${reason}` : ""}`);
    return null;
  })();
  if (cache) cache.set(code, promise);
  return promise;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i], i);
    }
  }
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

function cloudDistanceKm(from, to) {
  if (!from || !to) return null;
  const rad = value => value * Math.PI / 180;
  const dLat = rad(to.latitude - from.latitude), dLon = rad(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.latitude)) * Math.cos(rad(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const SETTINGS_DEFAULTS = { postcode: "", allowedDepartments: "", maxDistanceKm: 150, fuelPriceEUR: 1.8, consumptionLPer100Km: 8, extraCostPerKmEUR: 0.15, roundTripTollsEUR: 0, averageSpeedKmH: 60, roadDistanceFactor: 1.3, minHourlyRateEUR: 20, lowHourlyRateEUR: 20, highHourlyRateEUR: 30 };
async function getSettings(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS mission_radar_settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
  const row = await env.DB.prepare("SELECT payload FROM mission_radar_settings WHERE id = 1").first();
  return { ...SETTINGS_DEFAULTS, postcode: String(env.HOME_POSTCODE || ""), ...(row ? JSON.parse(row.payload) : {}) };
}
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function validateSettings(input) {
  const numeric = ["maxDistanceKm","fuelPriceEUR","consumptionLPer100Km","extraCostPerKmEUR","roundTripTollsEUR","averageSpeedKmH","roadDistanceFactor","minHourlyRateEUR","lowHourlyRateEUR","highHourlyRateEUR"];
  const settings = { ...SETTINGS_DEFAULTS, postcode: String(input.postcode || "").trim(), allowedDepartments: String(input.allowedDepartments || "").trim() };
  if (settings.postcode && !/^\d{5}$/.test(settings.postcode)) throw new Error("Le code postal doit contenir 5 chiffres.");
  settings.allowedDepartments = settings.allowedDepartments.split(/[;,\s]+/).filter(Boolean).map(v => v.padStart(2,"0")).join(",");
  if (settings.allowedDepartments && settings.allowedDepartments.split(",").some(v => !/^\d{2,3}$/.test(v))) throw new Error("Départements invalides.");
  for (const key of numeric) {
    const raw = key === "minHourlyRateEUR" && (input[key] === undefined || input[key] === null || input[key] === "")
      ? (input.lowHourlyRateEUR ?? SETTINGS_DEFAULTS.minHourlyRateEUR)
      : input[key];
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 10000) throw new Error("Valeur invalide : " + key);
    settings[key] = value;
  }
  if (settings.averageSpeedKmH < 5 || settings.roadDistanceFactor < 1 || settings.roadDistanceFactor > 3 || settings.consumptionLPer100Km > 100 || settings.highHourlyRateEUR < settings.lowHourlyRateEUR) throw new Error("Vérifie vitesse, facteur routier, consommation et seuils horaires.");
  return settings;
}

export function computeMissionMetrics(mission, straightDistance, settings, destPostcode = "") {
  const resolvedSettings = { ...SETTINGS_DEFAULTS, ...(settings || {}) };
  const amount = toFiniteNumber(mission && mission.amountEUR);
  const duration = toFiniteNumber(mission && mission.durationHours);
  const distValid = straightDistance !== null && straightDistance !== undefined && Number.isFinite(straightDistance) && straightDistance >= 0;
  if (!distValid || amount === null || amount <= 0 || duration === null || duration <= 0) {
    return {
      ...mission,
      distanceKm: distValid ? Math.round(straightDistance * resolvedSettings.roadDistanceFactor * 10) / 10 : null,
      roundTripKm: null,
      estimatedTravelHours: null,
      estimatedFuelCostEUR: null,
      estimatedTravelCostEUR: null,
      netEUR: null,
      effectiveHourlyEUR: null,
      score: null,
      rankLabel: "Données insuffisantes"
    };
  }
  const distanceKm = straightDistance * resolvedSettings.roadDistanceFactor;
  const roundTripKm = distanceKm * 2;
  const travelHours = roundTripKm / resolvedSettings.averageSpeedKmH;
  const fuelCost = roundTripKm * resolvedSettings.consumptionLPer100Km / 100 * resolvedSettings.fuelPriceEUR;
  const travelCost = fuelCost + roundTripKm * resolvedSettings.extraCostPerKmEUR + resolvedSettings.roundTripTollsEUR;
  const netEUR = Math.round((amount - travelCost) * 100) / 100;
  const effectiveHourlyEUR = Math.round((netEUR / (duration + travelHours)) * 100) / 100;
  const cp = String(destPostcode || (mission && mission.postcode) || "").trim();
  const missionDepartment = cp.slice(0, 2);
  const allowed = String(resolvedSettings.allowedDepartments || "").split(",").filter(Boolean);
  const outsideDepartment = allowed.length > 0 && !allowed.includes(missionDepartment);
  const rankLabel = outsideDepartment
    ? "Département non autorisé"
    : distanceKm > resolvedSettings.maxDistanceKm
      ? "Hors rayon"
      : effectiveHourlyEUR < resolvedSettings.lowHourlyRateEUR
        ? "Peu rentable"
        : effectiveHourlyEUR >= resolvedSettings.highHourlyRateEUR
          ? "Très rentable"
          : "À considérer";
  return {
    ...mission,
    distanceKm: Math.round(distanceKm * 10) / 10,
    roundTripKm: Math.round(roundTripKm * 10) / 10,
    estimatedTravelHours: Math.round(travelHours * 100) / 100,
    estimatedFuelCostEUR: Math.round(fuelCost * 100) / 100,
    estimatedTravelCostEUR: Math.round(travelCost * 100) / 100,
    netEUR,
    effectiveHourlyEUR,
    score: Math.round(Math.max(0, effectiveHourlyEUR) * 2 - distanceKm * 0.15),
    rankLabel
  };
}

async function cloudScore(mission, env, cache, settings) {
  const postcode = String(settings.postcode || env.HOME_POSTCODE || "").trim();
  const destPostcode = String(mission.postcode || "").trim();
  if (!postcode || !destPostcode) {
    return computeMissionMetrics(mission, null, settings, destPostcode);
  }
  let straightDistance = null;
  if (postcode === destPostcode) {
    straightDistance = 0;
  } else {
    const [base, destination] = await Promise.all([
      cloudCoordinates(postcode, cache),
      cloudCoordinates(destPostcode, cache)
    ]);
    straightDistance = cloudDistanceKm(base, destination);
    if (straightDistance === null && toFiniteNumber(mission.distanceKm) !== null) {
      return mission;
    }
  }
  return computeMissionMetrics(mission, straightDistance, settings, destPostcode);
}
async function ingest(request, env) {
  const auth = request.headers.get("authorization") || request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  const expected = String(env.INGEST_TOKEN || "").trim();
  if (!expected || !token || token !== expected) return json({ error: "Unauthorized" }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (body.snapshot !== true) return json({ error: "A full snapshot is required" }, 400);
  if (!Array.isArray(body.missions) || body.missions.length > 200) return json({ error: "missions must be an array (max 200)" }, 400);
  if (body.missions.some((m) => !m || typeof m.taskId !== "string" || !m.taskId || m.taskId.length > 128)) return json({ error: "Every mission requires a valid taskId" }, 400);
  const now = new Date().toISOString();
  const postcodeCache = new Map();
  const settings = await getSettings(env);
  const scoredMissions = await mapWithConcurrency(body.missions, GEO_CONCURRENCY, (m) => cloudScore(m, env, postcodeCache, settings));
  const statements = scoredMissions.map((m) => {
    if (!m || typeof m.taskId !== "string" || !m.taskId || m.taskId.length > 128) return null;
    const clean = Object.fromEntries(allowedFields.filter((k) => k in m).map((k) => [k, m[k]]));
    return env.DB.prepare("INSERT INTO missions (task_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at").bind(clean.taskId, JSON.stringify(clean), now);
  });
  if (statements.some((s) => !s)) return json({ error: "Every mission requires a valid taskId" }, 400);
  // Replace the database contents with this authenticated full snapshot atomically.
  const deleteSnapshot = env.DB.prepare("DELETE FROM missions");
  await env.DB.batch([deleteSnapshot, ...statements]);
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)").bind(String(body.trigger || "ingest").slice(0,80), body.missions.length, now).run();
  return json({ accepted: body.missions.length, collectedAt: now });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/settings" && request.method === "GET") return json({ settings: await getSettings(env) });
    if (url.pathname === "/api/settings" && request.method === "POST") {
      let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      let settings; try { settings = validateSettings(input); } catch (error) { return json({ error: error.message }, 400); }
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS mission_radar_settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
      const now = new Date().toISOString();
      await env.DB.prepare("INSERT INTO mission_radar_settings (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at").bind(JSON.stringify(settings), now).run();
      return json({ settings, updatedAt: now });
    }
    if (url.pathname === "/api/recalculate" && request.method === "POST") {
      const settings = await getSettings(env), cache = new Map();
      const { results = [] } = await env.DB.prepare("SELECT task_id, payload FROM missions LIMIT 200").all();
      const statements = await mapWithConcurrency(results, GEO_CONCURRENCY, async row => {
        const mission = await cloudScore(JSON.parse(row.payload), env, cache, settings);
        const clean = Object.fromEntries(allowedFields.filter(k => k in mission).map(k => [k, mission[k]]));
        return env.DB.prepare("UPDATE missions SET payload = ?, updated_at = ? WHERE task_id = ?").bind(JSON.stringify(clean), new Date().toISOString(), row.task_id);
      });
      if (statements.length) await env.DB.batch(statements);
      return json({ recalculated: statements.length });
    }
    if (url.pathname === "/api/health") return json({ status: "ok", service: "Mission Radar Cloud" });
    if (url.pathname === "/api/missions" && request.method === "GET") {
      const { results = [] } = await env.DB.prepare("SELECT payload, updated_at FROM missions ORDER BY updated_at DESC LIMIT 200").all();
      return json({ missions: results.map((r) => ({ ...JSON.parse(r.payload), updatedAt: r.updated_at })) });
    }
    if (url.pathname === "/api/runs" && request.method === "GET") {
      const { results = [] } = await env.DB.prepare("SELECT trigger, mission_count, created_at FROM collection_runs ORDER BY created_at DESC LIMIT 30").all();
      return json({ runs: results });
    }
    if (url.pathname === "/api/ingest" && request.method === "POST") return ingest(request, env);
    if (url.pathname === "/") return new Response(DASHBOARD, { headers: { "content-type": "text/html; charset=utf-8" } });
    return json({ error: "Not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    const time = localTime(new Date(event.scheduledTime));
    const slots = (env.COLLECTION_SLOTS || "08:00,08:15,08:30,08:45,09:00,09:15,09:30,09:45,10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,12:00,13:00,14:00,15:00,16:00,17:00,18:00").split(",").map((s) => s.trim());
    if (!slots.includes(time)) return;
    if (!env.COLLECTOR_URL || !env.INGEST_TOKEN) {
      await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)").bind("scheduled:collector-not-configured", 0, new Date(event.scheduledTime).toISOString()).run();
      return;
    }
    ctx.waitUntil((async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch(env.COLLECTOR_URL, {
          method: "POST",
          signal: controller.signal,
          headers: { authorization: `Bearer ${env.INGEST_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ trigger: `scheduled ${time}`, scheduledAt: new Date(event.scheduledTime).toISOString() })
        });
        if (!response.ok) throw new Error(`Collector HTTP ${response.status}`);
        const payload = await response.text();
        const internal = new Request("https://mission-radar.internal/api/ingest", { method: "POST", headers: { authorization: `Bearer ${env.INGEST_TOKEN}`, "content-type": "application/json" }, body: payload });
        const result = await ingest(internal, env);
        if (!result.ok) throw new Error(`Ingest HTTP ${result.status}`);
      } catch (err) {
        const reason = err && (err.cause && err.cause.code || err.message || err.name);
        console.warn(`[Scheduled] Collection ${time} failed: ${reason}`);
      } finally {
        clearTimeout(timer);
      }
    })());
  }
};

