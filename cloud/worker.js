import { validBonus } from "../src/task-payment.js";
import DASHBOARD from "./dashboard.js";
import { handlePwaRequest } from "./pwa.js";
import {
  evaluateTaskAmountEligibility,
  DEFAULT_ITINERARY_SETTINGS,
  ensureItinerarySchema,
  validateItinerarySettings,
  validateInterventionInput,
  rowToIntervention,
  geocodeAddressCandidates,
  isUnambiguousGeocode,
  getRouteLeg,
  computeItinerary,
  evaluateCandidateInsertion
} from "./itinerary.js";
import {
  ensureAlertsSchema,
  getAlertChannelStatus,
  isInQuietHours,
  evaluateCollectionStaleness,
  selectQualifyingMissionAlerts,
  dispatchAlertNotification,
  dispatchDailyDigest,
  dispatchStaleCollectorAlert
} from "./alerts.js";
import {
  DEFAULT_ALLOWED_OWNER_EMAIL,
  DEFAULT_GITHUB_REPOSITORY,
  FIREBASE_WEB_CONFIG
} from "./firebase-config.js";
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  buildSessionCookieHeader,
  getOrCreateSessionSigningSecret,
  isSafeCookieMutationRequest,
  parseCookieValue,
  signUserSessionCookieValue,
  verifyFirebaseGoogleToken,
  verifyGitHubOidcTokenDetailed,
  verifyUserSessionCookieValue
} from "./auth.js";

const ALLOWED_TRACKING_STATUSES = ["nouvelle", "a_suivre", "en_attente", "ignoree"];
const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

async function ensureMissionTrackingSchema(env) {
  if (!env || !env.DB) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS mission_tracking (" +
      "task_id TEXT PRIMARY KEY, " +
      "status TEXT NOT NULL DEFAULT 'nouvelle', " +
      "note TEXT NOT NULL DEFAULT '', " +
      "updated_at TEXT NOT NULL)"
  ).run();
}

async function loadMissionTrackingMap(env) {
  await ensureMissionTrackingSchema(env);
  const { results = [] } = await env.DB.prepare(
    "SELECT task_id, status, note, updated_at FROM mission_tracking"
  ).all();
  const map = new Map();
  for (const r of results) {
    if (!r || !r.task_id) continue;
    map.set(r.task_id, {
      status: ALLOWED_TRACKING_STATUSES.includes(r.status) ? r.status : "nouvelle",
      note: String(r.note || ""),
      updatedAt: r.updated_at || null
    });
  }
  return map;
}

function localDateKey(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function localDateLabel(date) {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    weekday: "long",
    day: "numeric",
    month: "long"
  }).format(date);
}

const allowedFields = ["taskId","title","url","scheduledAt","durationHours","amountEUR","bonusEUR","postcode","classicOriginPostcode","distanceKm","roundTripKm","oneWayKm","estimatedTravelHours","estimatedFuelCostEUR","estimatedTollsEUR","estimatedTravelCostEUR","estimatedUrssafEUR","netEUR","effectiveHourlyEUR","score","rankLabel","excluded","missingFields","exclusionReason","rawText"];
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
const SETTINGS_DEFAULTS = {
  postcode: "",
  allowedDepartments: "",
  maxDistanceKm: 150,
  fuelPriceEUR: 1.8,
  consumptionLPer100Km: 8,
  urssafRatePercent: 21.2,
  extraCostPerKmEUR: 0.15,
  roundTripTollsEUR: 0,
  averageSpeedKmH: 60,
  roadDistanceFactor: 1.3,
  minHourlyRateEUR: 20,
  lowHourlyRateEUR: 20,
  highHourlyRateEUR: 30,
  alertsEnabled: true,
  alertMinHourlyEUR: 25,
  alertIncludeRisk: false,
  alertQuietHoursEnabled: false,
  alertQuietStart: "22:00",
  alertQuietEnd: "07:00",
  alertDailyDigestEnabled: false,
  alertDailyDigestTime: "07:30",
  monthlyGoalEUR: 2500,
  staleCollectorAlertEnabled: true,
  staleCollectorHours: 6
};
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
function parseOptionalBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  return Boolean(value);
}

export function validateSettings(input) {
  const numeric = ["maxDistanceKm","fuelPriceEUR","consumptionLPer100Km","urssafRatePercent","extraCostPerKmEUR","roundTripTollsEUR","averageSpeedKmH","roadDistanceFactor","minHourlyRateEUR","lowHourlyRateEUR","highHourlyRateEUR","alertMinHourlyEUR"];
  const settings = { ...SETTINGS_DEFAULTS, postcode: String(input.postcode || "").trim(), allowedDepartments: String(input.allowedDepartments || "").trim() };
  if (settings.postcode && !/^\d{5}$/.test(settings.postcode)) throw new Error("Le code postal doit contenir 5 chiffres.");
  settings.allowedDepartments = settings.allowedDepartments.split(/[;,\s]+/).filter(Boolean).map(v => v.padStart(2,"0")).join(",");
  if (settings.allowedDepartments && settings.allowedDepartments.split(",").some(v => !/^\d{2,3}$/.test(v))) throw new Error("Départements invalides.");
  for (const key of numeric) {
    let raw = input[key];
    if (key === "minHourlyRateEUR" && (raw === undefined || raw === null || raw === "")) {
      raw = input.lowHourlyRateEUR ?? SETTINGS_DEFAULTS.minHourlyRateEUR;
    } else if (raw === undefined || raw === null || raw === "") {
      raw = SETTINGS_DEFAULTS[key];
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 10000) throw new Error("Valeur invalide : " + key);
    settings[key] = value;
  }
  const rawGoal = input.monthlyGoalEUR === undefined || input.monthlyGoalEUR === null || input.monthlyGoalEUR === ""
    ? SETTINGS_DEFAULTS.monthlyGoalEUR
    : Number(input.monthlyGoalEUR);
  if (!Number.isFinite(rawGoal) || rawGoal < 0 || rawGoal > 100000) {
    throw new Error("Objectif mensuel invalide (0 à 100 000 €).");
  }
  settings.monthlyGoalEUR = Math.round(rawGoal * 100) / 100;
  settings.staleCollectorAlertEnabled = parseOptionalBool(input.staleCollectorAlertEnabled, SETTINGS_DEFAULTS.staleCollectorAlertEnabled);
  const rawStaleHours = input.staleCollectorHours === undefined || input.staleCollectorHours === null || input.staleCollectorHours === ""
    ? SETTINGS_DEFAULTS.staleCollectorHours
    : Number(input.staleCollectorHours);
  if (!Number.isFinite(rawStaleHours) || rawStaleHours < 1 || rawStaleHours > 72) {
    throw new Error("Seuil d'alerte collecte invalide (1 à 72 h).");
  }
  settings.staleCollectorHours = Math.round(rawStaleHours);
  settings.alertsEnabled = parseOptionalBool(input.alertsEnabled, SETTINGS_DEFAULTS.alertsEnabled);
  settings.alertIncludeRisk = parseOptionalBool(input.alertIncludeRisk, SETTINGS_DEFAULTS.alertIncludeRisk);
  settings.alertQuietHoursEnabled = parseOptionalBool(input.alertQuietHoursEnabled, SETTINGS_DEFAULTS.alertQuietHoursEnabled);
  settings.alertDailyDigestEnabled = parseOptionalBool(input.alertDailyDigestEnabled, SETTINGS_DEFAULTS.alertDailyDigestEnabled);

  const timeFields = ["alertQuietStart", "alertQuietEnd", "alertDailyDigestTime"];
  for (const key of timeFields) {
    const raw = input[key] !== undefined && input[key] !== null && String(input[key]).trim() !== ""
      ? String(input[key]).trim()
      : SETTINGS_DEFAULTS[key];
    if (!TIME_HHMM_RE.test(raw)) throw new Error("Format horaire invalide (HH:MM) : " + key);
    settings[key] = raw;
  }

  if (settings.urssafRatePercent > 100 || settings.averageSpeedKmH < 5 || settings.roadDistanceFactor < 1 || settings.roadDistanceFactor > 3 || settings.consumptionLPer100Km > 100 || settings.highHourlyRateEUR < settings.lowHourlyRateEUR) throw new Error("Vérifie vitesse, facteur routier, consommation et seuils horaires.");
  return settings;
}

export function computeMissionMetrics(mission, straightDistance, settings, destPostcode = "") {
  const resolvedSettings = { ...SETTINGS_DEFAULTS, ...(settings || {}) };
  const originCp = String(resolvedSettings.postcode || "").trim();
  const cp = String(destPostcode || (mission && mission.postcode) || "").trim();
  const amountCheck = evaluateTaskAmountEligibility(mission && mission.amountEUR);
  const amount = amountCheck.amountEUR;
  const duration = toFiniteNumber(mission && mission.durationHours);
  const distValid = straightDistance !== null && straightDistance !== undefined && Number.isFinite(straightDistance) && straightDistance >= 0;
  if (!distValid || !amountCheck.eligible || duration === null || duration <= 0) {
    const missingFields = [];
    const reasons = [];
    if (!amountCheck.eligible) {
      missingFields.push("rémunération");
      reasons.push(amountCheck.reason);
    }
    if (duration === null || duration <= 0) {
      missingFields.push("durée");
      reasons.push("Durée absente ou nulle");
    }
    if (!distValid) {
      if (!cp) {
        missingFields.push("code postal");
        reasons.push("Code postal absent");
      } else if (!/^\d{5}$/.test(cp)) {
        missingFields.push("code postal invalide");
        reasons.push("Code postal invalide");
      } else if (!originCp) {
        missingFields.push("code postal de départ");
        reasons.push("Code postal de départ non configuré");
      } else {
        missingFields.push("géocodage");
        reasons.push("Code postal non géocodé (distance non calculable)");
      }
    }
    return {
      ...mission,
      classicOriginPostcode: originCp || null,
      distanceKm: distValid ? Math.round(straightDistance * resolvedSettings.roadDistanceFactor * 10) / 10 : null,
      roundTripKm: null,
      estimatedTravelHours: null,
      estimatedFuelCostEUR: null,
      estimatedTravelCostEUR: null,
      netEUR: null,
      effectiveHourlyEUR: null,
      score: null,
      rankLabel: "Données insuffisantes",
      excluded: false,
      missingFields,
      exclusionReason: reasons.join(" · ")
    };
  }
  const distanceKm = straightDistance * resolvedSettings.roadDistanceFactor;
  const oneWayKm = distanceKm;
  const travelHours = oneWayKm / resolvedSettings.averageSpeedKmH;
  const fuelCost = oneWayKm * resolvedSettings.consumptionLPer100Km / 100 * resolvedSettings.fuelPriceEUR;
  // Classic profitability estimates the journey to the mission only. The next leg belongs
  // to the nomadic itinerary, so no return home is assumed for an isolated mission.
  const tollsEUR = Number(resolvedSettings.roundTripTollsEUR || 0);
  const travelCost = fuelCost + oneWayKm * resolvedSettings.extraCostPerKmEUR + tollsEUR;
  const urssafEUR = Math.round(amount * resolvedSettings.urssafRatePercent / 100 * 100) / 100;
  const netEUR = Math.round((amount - travelCost - urssafEUR) * 100) / 100;
  const effectiveHourlyEUR = Math.round((netEUR / (duration + travelHours)) * 100) / 100;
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
    classicOriginPostcode: originCp || null,
    distanceKm: Math.round(distanceKm * 10) / 10,
    roundTripKm: null,
    oneWayKm: Math.round(oneWayKm * 10) / 10,
    estimatedTravelHours: Math.round(travelHours * 100) / 100,
    estimatedFuelCostEUR: Math.round(fuelCost * 100) / 100,
    estimatedTollsEUR: Math.round(tollsEUR * 100) / 100,
    estimatedUrssafEUR: urssafEUR,
    estimatedTravelCostEUR: Math.round(travelCost * 100) / 100,
    netEUR,
    effectiveHourlyEUR,
    score: Math.round(Math.max(0, effectiveHourlyEUR) * 2 - distanceKm * 0.15),
    rankLabel,
    excluded: false,
    missingFields: [],
    exclusionReason: null
  };
}

async function cloudScore(mission, env, cache, settings) {
  const postcode = String(settings.postcode || env.HOME_POSTCODE || "").trim();
  const destPostcode = String(mission.postcode || "").trim();
  if (!postcode || !destPostcode) {
    return computeMissionMetrics(mission, null, { ...settings, postcode }, destPostcode);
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
  }
  return computeMissionMetrics(mission, straightDistance, { ...settings, postcode }, destPostcode);
}
async function ingestMissionsPayload(body, env) {
  if (!body || body.snapshot !== true) return { ok: false, status: 400, data: { error: "A full snapshot is required" } };
  if (!Array.isArray(body.missions) || body.missions.length > 200) return { ok: false, status: 400, data: { error: "missions must be an array (max 200)" } };
  if (body.missions.some((m) => !m || typeof m.taskId !== "string" || !m.taskId || m.taskId.length > 128)) return { ok: false, status: 400, data: { error: "Every mission requires a valid taskId" } };
  const now = new Date().toISOString();
  const postcodeCache = new Map();
  const settings = await getSettings(env);
  const { results: existingRows = [] } = await env.DB.prepare("SELECT task_id FROM missions").all();
  const existingTaskIds = new Set(existingRows.map((r) => r.task_id).filter(Boolean));

  for (const mission of body.missions) {
    if (!validBonus(mission)) mission.bonusEUR = null;
  }
  const scoredMissions = await mapWithConcurrency(body.missions, GEO_CONCURRENCY, (m) => cloudScore(m, env, postcodeCache, settings));
  const statements = scoredMissions.map((m) => {
    if (!m || typeof m.taskId !== "string" || !m.taskId || m.taskId.length > 128) return null;
    const clean = Object.fromEntries(allowedFields.filter((k) => k in m).map((k) => [k, m[k]]));
    return env.DB.prepare("INSERT INTO missions (task_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at").bind(clean.taskId, JSON.stringify(clean), now);
  });
  if (statements.some((s) => !s)) return { ok: false, status: 400, data: { error: "Every mission requires a valid taskId" } };
  // Replace the database contents with this authenticated full snapshot atomically.
  const deleteSnapshot = env.DB.prepare("DELETE FROM missions");
  await env.DB.batch([deleteSnapshot, ...statements]);
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)").bind(String(body.trigger || "ingest").slice(0,80), body.missions.length, now).run();

  const alertsSummary = { evaluated: 0, sent: 0, skippedReason: null };
  try {
    const channels = getAlertChannelStatus(env);
    if (settings.alertsEnabled === false) {
      alertsSummary.skippedReason = "disabled";
    } else if (isInQuietHours(now, settings)) {
      alertsSummary.skippedReason = "quiet-hours";
    } else if (!channels.telegram && !channels.webhook) {
      alertsSummary.skippedReason = "no-channel";
    } else {
      await ensureAlertsSchema(env);
      const { results: sentRows = [] } = await env.DB.prepare(
        "SELECT task_id FROM mission_alerts WHERE status = 'sent'"
      ).all();
      const alreadyNotifiedIds = new Set(sentRows.map((r) => r.task_id).filter(Boolean));
      const trackingMap = await loadMissionTrackingMap(env);
      const ignoredTaskIds = new Set();
      for (const [tid, tr] of trackingMap.entries()) {
        if (tr.status === "ignoree") ignoredTaskIds.add(tid);
      }
      const itinerary = await buildItineraryPayload(env);
      const memCache = new Map();
      const routeLegFn = (from, to) => getRouteLeg(from, to, { env, costSettings: settings, memCache });
      const candidates = await selectQualifyingMissionAlerts(scoredMissions, itinerary, settings, {
        existingTaskIds,
        alreadyNotifiedIds,
        ignoredTaskIds,
        resolveCoords: (cp) => cloudCoordinates(cp, postcodeCache),
        routeLegFn
      });
      alertsSummary.evaluated = candidates.length;
      for (const item of candidates) {
        const dispatchRes = await dispatchAlertNotification(item, env);
        const status = dispatchRes.sent ? "sent" : "failed";
        const errMsg = dispatchRes.errors && dispatchRes.errors.length
          ? dispatchRes.errors.join(" | ").slice(0, 240)
          : null;
        await env.DB.prepare(
          "INSERT INTO mission_alerts (task_id, title, postcode, verdict, marginal_hourly_eur, net_eur, delta_distance_km, channel, status, error_message, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET title=excluded.title, postcode=excluded.postcode, verdict=excluded.verdict, " +
          "marginal_hourly_eur=excluded.marginal_hourly_eur, net_eur=excluded.net_eur, delta_distance_km=excluded.delta_distance_km, " +
          "channel=excluded.channel, status=excluded.status, error_message=excluded.error_message, created_at=excluded.created_at"
        ).bind(
          item.mission.taskId,
          String(item.mission.title || "Mission").slice(0, 160),
          String(item.mission.postcode || "").slice(0, 10),
          String(item.evaluation.verdict || ""),
          item.evaluation.marginalHourlyEUR ?? null,
          item.evaluation.marginalNetEUR ?? null,
          item.evaluation.deltaDistanceKm ?? null,
          dispatchRes.channel || "none",
          status,
          errMsg,
          now
        ).run();
        if (dispatchRes.sent) alertsSummary.sent += 1;
      }
    }
  } catch (alertErr) {
    console.warn("[Alerts] Failed during ingest:", (alertErr && alertErr.message) || alertErr);
  }

  return { ok: true, status: 200, data: { accepted: body.missions.length, collectedAt: now, alerts: alertsSummary } };
}

function resolveAllowedOwnerEmail(env) {
  return String((env && env.ALLOWED_USER_EMAIL) || DEFAULT_ALLOWED_OWNER_EMAIL).trim().toLowerCase();
}

function resolveFirebaseProjectId(env) {
  return String((env && env.FIREBASE_PROJECT_ID) || FIREBASE_WEB_CONFIG.projectId).trim();
}

function resolveAllowedGitHubRepo(env) {
  return String((env && env.GITHUB_REPOSITORY) || DEFAULT_GITHUB_REPOSITORY).trim();
}

async function checkUserAuth(request, env) {
  const allowedEmail = resolveAllowedOwnerEmail(env);
  const projectId = resolveFirebaseProjectId(env);

  const authHeader = request.headers.get("authorization") || request.headers.get("Authorization") || "";
  const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (bearer) {
    const res = await verifyFirebaseGoogleToken(bearer, { projectId, allowedEmail });
    if (res.ok) {
      return { method: "google-bearer", user: res.user };
    }
  }

  const cookieVal = parseCookieValue(request, SESSION_COOKIE_NAME);
  if (cookieVal) {
    const secret = await getOrCreateSessionSigningSecret(env);
    const cookieUser = await verifyUserSessionCookieValue(secret, cookieVal, allowedEmail);
    if (cookieUser && isSafeCookieMutationRequest(request)) {
      return { method: "cookie", user: cookieUser };
    }
  }

  return null;
}

async function isAuthorized(request, env) {
  return Boolean(await checkUserAuth(request, env));
}

async function ingest(request, env) {
  const userAuth = await checkUserAuth(request, env);
  if (!userAuth) {
    const authHeader = request.headers.get("authorization") || request.headers.get("Authorization") || "";
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!bearer) return json({ error: "Unauthorized" }, 401);
    const url = new URL(request.url);
    const expectedAudiences = [
      String((env && env.OIDC_AUDIENCE) || "").trim(),
      url.origin,
      "https://task-archive.weblocalis.workers.dev"
    ].filter(Boolean);
    const oidc = await verifyGitHubOidcTokenDetailed(bearer, {
      allowedRepository: resolveAllowedGitHubRepo(env),
      expectedAudiences
    });
    if (!oidc.ok) return json({ error: "Unauthorized", reason: `oidc:${oidc.reason}` }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const result = await ingestMissionsPayload(body, env);
  return json(result.data, result.status);
}

function parseHHMMToMinutes(value) {
  const m = String(value || "").trim().match(TIME_HHMM_RE);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

async function buildMonthlySummaryData(env, nowDate = new Date()) {
  const settings = await getSettings(env);
  await ensureItinerarySchema(env);
  const monthKey = localDateKey(nowDate).slice(0, 7);
  const monthLabel = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    month: "long",
    year: "numeric"
  }).format(nowDate);
  const interventions = await listInterventions(env);
  const acceptedInMonth = interventions.filter(
    (s) => s.status === "acceptée" && String(s.date || "").slice(0, 7) === monthKey
  );
  let grossEUR = 0;
  let bonusEUR = 0;
  let bonusCount = 0;
  let durationMinutes = 0;
  let travelCostEUR = 0;
  let travelLegsUsed = 0;
  const monthRows = [];

  // Read cached road distances from D1 without triggering external OSRM calls
  let cachedLegs = [];
  try {
    const { results = [] } = await env.DB.prepare(
      "SELECT from_key, to_key, distance_km, status FROM route_legs WHERE status = 'ok'"
    ).all();
    cachedLegs = results;
  } catch {
    cachedLegs = [];
  }
  const fuelPerKm = ((Number(settings.consumptionLPer100Km) || 0) / 100) * (Number(settings.fuelPriceEUR) || 0);
  const costPerKm = fuelPerKm + (Number(settings.extraCostPerKmEUR) || 0);
  const legByPair = new Map();
  for (const row of cachedLegs) {
    if (row && row.from_key && row.to_key && Number.isFinite(Number(row.distance_km))) {
      legByPair.set(`${row.from_key}=>${row.to_key}`, Number(row.distance_km));
    }
  }
  const makeCoordKey = (lat, lon) =>
    Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))
      ? `${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`
      : null;

  const urssafRate = Number(settings.urssafRatePercent) || 0;
  const itinSettings = await getItinerarySettings(env);
  let prevKey = makeCoordKey(itinSettings.startLatitude, itinSettings.startLongitude);
  // Walk all accepted interventions chronologically up to end of current month so prevKey is accurate
  const sortedAll = interventions
    .filter((s) => s.status === "acceptée" && String(s.date || "").slice(0, 7) <= monthKey)
    .sort((a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));
  for (const step of sortedAll) {
    const stepKey = makeCoordKey(step.latitude, step.longitude);
    const inMonth = String(step.date || "").slice(0, 7) === monthKey;
    if (inMonth) {
      const stepGross = Number(step.amountEUR) || 0;
      const rawBonus = step.bonusEUR !== null && step.bonusEUR !== undefined ? Number(step.bonusEUR) : 0;
      const stepBonus = Number.isFinite(rawBonus) && rawBonus > 0 ? Math.min(stepGross, rawBonus) : 0;
      const stepClient = Math.max(0, stepGross - stepBonus);
      grossEUR += stepGross;
      bonusEUR += stepBonus;
      if (stepBonus > 0) bonusCount += 1;
      durationMinutes += Number(step.durationMinutes) || 0;
      let stepTravelCost = 0;
      const originKey = makeCoordKey(step.originLatitude, step.originLongitude) || prevKey;
      if (originKey && stepKey) {
        const dist = legByPair.get(`${originKey}=>${stepKey}`);
        if (Number.isFinite(dist)) {
          stepTravelCost = dist * costPerKm;
          travelCostEUR += stepTravelCost;
          travelLegsUsed += 1;
        }
      }
      const stepUrssaf = stepGross * (urssafRate / 100);
      monthRows.push({
        date: step.date || "",
        startTime: step.startTime || "",
        title: step.title || "",
        taskRef: step.taskRef || "",
        status: step.status || "acceptée",
        postcode: step.postcode || "",
        city: step.city || "",
        durationMinutes: Number(step.durationMinutes) || 0,
        amountEUR: Math.round(stepGross * 100) / 100,
        clientGrossEUR: Math.round(stepClient * 100) / 100,
        bonusEUR: Math.round(stepBonus * 100) / 100,
        urssafEUR: Math.round(stepUrssaf * 100) / 100,
        travelCostEUR: Math.round(stepTravelCost * 100) / 100,
        netEUR: Math.round((stepGross - stepUrssaf - stepTravelCost) * 100) / 100
      });
    }
    if (stepKey) prevKey = stepKey;
  }

  const yearKey = monthKey.slice(0, 4);
  let yearGrossEUR = 0;
  let yearBonusEUR = 0;
  for (const step of interventions) {
    if (step.status === "acceptée" && String(step.date || "").slice(0, 4) === yearKey) {
      const g = Number(step.amountEUR) || 0;
      const rb = step.bonusEUR !== null && step.bonusEUR !== undefined ? Number(step.bonusEUR) : 0;
      const b = Number.isFinite(rb) && rb > 0 ? Math.min(g, rb) : 0;
      yearGrossEUR += g;
      yearBonusEUR += b;
    }
  }

  const clientGrossEUR = Math.max(0, grossEUR - bonusEUR);
  const urssafEUR = grossEUR * (urssafRate / 100);
  const urssafClientEUR = clientGrossEUR * (urssafRate / 100);
  const urssafBonusEUR = bonusEUR * (urssafRate / 100);
  const afterUrssafEUR = grossEUR - urssafEUR;
  const yearUrssafProvisionEUR = yearGrossEUR * (urssafRate / 100);
  const netEUR = grossEUR - urssafEUR - travelCostEUR;
  const goalEUR = Number(settings.monthlyGoalEUR) || 0;
  const progressPercent = goalEUR > 0 ? Math.min(999, Math.round((Math.max(0, netEUR) / goalEUR) * 1000) / 10) : 0;
  const remainingEUR = Math.max(0, goalEUR - netEUR);
  const totalHours = Math.round((durationMinutes / 60) * 10) / 10;

  return {
    summary: {
      monthKey,
      monthLabel,
      yearKey,
      interventionCount: acceptedInMonth.length,
      totalHours,
      grossEUR: Math.round(grossEUR * 100) / 100,
      clientGrossEUR: Math.round(clientGrossEUR * 100) / 100,
      bonusEUR: Math.round(bonusEUR * 100) / 100,
      bonusCount,
      travelCostEUR: Math.round(travelCostEUR * 100) / 100,
      travelLegsUsed,
      travelLegsExpected: acceptedInMonth.length,
      urssafRatePercent: urssafRate,
      urssafEUR: Math.round(urssafEUR * 100) / 100,
      urssafClientEUR: Math.round(urssafClientEUR * 100) / 100,
      urssafBonusEUR: Math.round(urssafBonusEUR * 100) / 100,
      urssafProvisionEUR: Math.round(urssafEUR * 100) / 100,
      afterUrssafEUR: Math.round(afterUrssafEUR * 100) / 100,
      yearGrossEUR: Math.round(yearGrossEUR * 100) / 100,
      yearBonusEUR: Math.round(yearBonusEUR * 100) / 100,
      yearUrssafProvisionEUR: Math.round(yearUrssafProvisionEUR * 100) / 100,
      netEUR: Math.round(netEUR * 100) / 100,
      goalEUR: Math.round(goalEUR * 100) / 100,
      progressPercent,
      remainingEUR: Math.round(remainingEUR * 100) / 100
    },
    rows: monthRows
  };
}

async function buildMonthlySummaryPayload(env, nowDate = new Date()) {
  const { summary } = await buildMonthlySummaryData(env, nowDate);
  return summary;
}

function escapeCsvCell(value) {
  let str = String(value ?? "");
  // Prevent CSV formula injection when opened in Excel / Google Sheets
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[;"\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function formatCsvNumber(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return "0,00";
  return n.toFixed(2).replace(".", ",");
}

function buildMonthlyCsv({ summary, rows }) {
  const header = [
    "Date",
    "Heure",
    "Intervention",
    "Ref Task",
    "Statut",
    "Code postal",
    "Ville",
    "Duree (min)",
    "Montant brut total (EUR)",
    "Part client (EUR)",
    "Prime TaskRabbit incluse (EUR)",
    `URSSAF estimee ${summary.urssafRatePercent}% (EUR)`,
    "Frais route estimes (EUR)",
    "Net estime (EUR)"
  ].map(escapeCsvCell).join(";");

  const totalMinutes = rows.reduce((sum, r) => sum + (Number(r.durationMinutes) || 0), 0);
  const lines = [header];
  for (const r of rows) {
    lines.push([
      escapeCsvCell(r.date),
      escapeCsvCell(r.startTime),
      escapeCsvCell(r.title),
      escapeCsvCell(r.taskRef),
      escapeCsvCell(r.status),
      escapeCsvCell(r.postcode),
      escapeCsvCell(r.city),
      escapeCsvCell(r.durationMinutes),
      escapeCsvCell(formatCsvNumber(r.amountEUR)),
      escapeCsvCell(formatCsvNumber(r.clientGrossEUR)),
      escapeCsvCell(formatCsvNumber(r.bonusEUR)),
      escapeCsvCell(formatCsvNumber(r.urssafEUR)),
      escapeCsvCell(formatCsvNumber(r.travelCostEUR)),
      escapeCsvCell(formatCsvNumber(r.netEUR))
    ].join(";"));
  }
  lines.push([
    escapeCsvCell("TOTAL MOIS"),
    escapeCsvCell(summary.monthKey),
    escapeCsvCell(`${summary.interventionCount} intervention(s)`),
    "",
    "",
    "",
    "",
    escapeCsvCell(totalMinutes),
    escapeCsvCell(formatCsvNumber(summary.grossEUR)),
    escapeCsvCell(formatCsvNumber(summary.clientGrossEUR)),
    escapeCsvCell(formatCsvNumber(summary.bonusEUR)),
    escapeCsvCell(formatCsvNumber(summary.urssafEUR)),
    escapeCsvCell(formatCsvNumber(summary.travelCostEUR)),
    escapeCsvCell(formatCsvNumber(summary.netEUR))
  ].join(";"));

  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

function getGitHubApiToken(env) {
  return String((env && (env.GITHUB_PAT || env.GITHUB_TOKEN)) || "").trim();
}

function parseGitHubRepository(env) {
  const raw = String((env && env.GITHUB_REPOSITORY) || DEFAULT_GITHUB_REPOSITORY || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) return null;
  const [owner, repo] = raw.split("/");
  return { raw, owner, repo };
}

function getGitHubWorkflowFile(env) {
  return String((env && env.GITHUB_WORKFLOW_FILE) || "mission-radar-collector.yml").trim() || "mission-radar-collector.yml";
}

function getGitHubDefaultRef(env) {
  return String((env && env.GITHUB_REF) || "main").trim() || "main";
}

async function fetchGitHubWorkflowRuns(env, { perPage = 8 } = {}) {
  const repoInfo = parseGitHubRepository(env);
  const workflowFile = getGitHubWorkflowFile(env);
  const token = getGitHubApiToken(env);
  if (!repoInfo) {
    return {
      ok: false,
      status: 400,
      error: "Dépôt GitHub invalide (GITHUB_REPOSITORY).",
      repository: "",
      workflowFile,
      dispatchConfigured: Boolean(token),
      runs: []
    };
  }
  const limit = Math.min(20, Math.max(1, Number(perPage) || 8));
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(repoInfo.owner)}/${encodeURIComponent(repoInfo.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=${limit}`;
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "MissionRadar-Worker",
    "x-github-api-version": "2022-11-28"
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(apiUrl, { headers, signal: controller.signal });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const ghMsg = data && data.message ? String(data.message) : `HTTP ${resp.status}`;
      const hint = !token && (resp.status === 401 || resp.status === 403 || resp.status === 404)
        ? " Configure le secret GITHUB_PAT sur le Worker Cloudflare."
        : "";
      return {
        ok: false,
        status: resp.status >= 400 ? resp.status : 502,
        error: `GitHub API (${resp.status}) : ${ghMsg}.${hint}`,
        repository: repoInfo.raw,
        workflowFile,
        dispatchConfigured: Boolean(token),
        runs: []
      };
    }
    const rawRuns = Array.isArray(data && data.workflow_runs) ? data.workflow_runs : [];
    const runs = rawRuns.map((r) => ({
      id: r.id,
      runNumber: r.run_number ?? null,
      name: r.name || "Mission Radar Collector",
      event: r.event || "",
      status: r.status || "unknown",
      conclusion: r.conclusion || null,
      headBranch: r.head_branch || "",
      htmlUrl: r.html_url || "",
      createdAt: r.created_at || null,
      updatedAt: r.updated_at || null,
      actor: r.actor && r.actor.login ? r.actor.login : null
    }));
    return {
      ok: true,
      repository: repoInfo.raw,
      workflowFile,
      dispatchConfigured: Boolean(token),
      runs
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: "Impossible de joindre GitHub Actions : " + ((err && err.message) || "erreur réseau"),
      repository: repoInfo.raw,
      workflowFile,
      dispatchConfigured: Boolean(token),
      runs: []
    };
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchGitHubWorkflow(env, { saveTaskMht = true, ref = "" } = {}) {
  const repoInfo = parseGitHubRepository(env);
  const workflowFile = getGitHubWorkflowFile(env);
  const token = getGitHubApiToken(env);
  if (!repoInfo) {
    return { ok: false, status: 400, error: "Dépôt GitHub invalide (GITHUB_REPOSITORY)." };
  }
  if (!token) {
    return {
      ok: false,
      status: 400,
      error: "Secret GITHUB_PAT manquant côté Cloudflare Worker. Ajoute un Fine-grained PAT (Actions : Read and write sur " + repoInfo.raw + ") dans Cloudflare Worker → Settings → Variables and Secrets."
    };
  }
  const targetRef = ref || getGitHubDefaultRef(env);
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(repoInfo.owner)}/${encodeURIComponent(repoInfo.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(apiUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "MissionRadar-Worker",
        "x-github-api-version": "2022-11-28"
      },
      body: JSON.stringify({
        ref: targetRef,
        inputs: {
          save_task_mht: saveTaskMht === false ? "false" : "true"
        }
      })
    });
    if (resp.status === 204 || resp.ok) {
      return {
        ok: true,
        triggered: true,
        repository: repoInfo.raw,
        workflowFile,
        ref: targetRef,
        saveTaskMht: saveTaskMht !== false,
        triggeredAt: new Date().toISOString()
      };
    }
    const errBody = await resp.json().catch(() => ({}));
    const ghMsg = errBody && errBody.message ? String(errBody.message) : `HTTP ${resp.status}`;
    return {
      ok: false,
      status: resp.status >= 400 ? resp.status : 502,
      error: `Échec du déclenchement GitHub Actions (${resp.status}) : ${ghMsg}`
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: "Erreur réseau lors du déclenchement GitHub Actions : " + ((err && err.message) || "inconnue")
    };
  } finally {
    clearTimeout(timer);
  }
}

async function buildAutomationStatusPayload(env) {
  const settings = await getSettings(env);
  const channelsConfigured = getAlertChannelStatus(env);
  const repoInfo = parseGitHubRepository(env);
  const { results: recentRuns = [] } = await env.DB.prepare(
    "SELECT trigger, mission_count, created_at FROM collection_runs WHERE trigger != 'scheduled:collector-not-configured' ORDER BY created_at DESC LIMIT 15"
  ).all();
  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM collection_runs WHERE trigger != 'scheduled:collector-not-configured'"
  ).first();
  const totalRuns = Number(countRow && countRow.count ? countRow.count : recentRuns.length);
  const failedRunsCount = recentRuns.filter((r) => /not-configured|fail|error/i.test(String(r.trigger || ""))).length;
  const lastRun = recentRuns[0] || null;
  const lastValidRun = recentRuns.find((r) => !/not-configured|fail|error/i.test(String(r.trigger || ""))) || null;
  let lastDigest = null;
  let lastStaleAlert = null;
  try {
    await ensureAlertsSchema(env);
    const digestRow = await env.DB.prepare(
      "SELECT status, created_at FROM mission_alerts WHERE task_id LIKE 'digest-%' ORDER BY created_at DESC LIMIT 1"
    ).first();
    if (digestRow) {
      lastDigest = { status: digestRow.status || "unknown", createdAt: digestRow.created_at || null };
    }
    const staleRow = await env.DB.prepare(
      "SELECT status, created_at FROM mission_alerts WHERE task_id = 'stale-collector-latest' LIMIT 1"
    ).first();
    if (staleRow) {
      lastStaleAlert = { status: staleRow.status || "unknown", createdAt: staleRow.created_at || null };
    }
  } catch {
    lastDigest = null;
    lastStaleAlert = null;
  }
  const ageMinutes = lastRun && lastRun.created_at
    ? Math.max(0, Math.round((Date.now() - new Date(lastRun.created_at).getTime()) / 60000))
    : null;
  const staleHoursThreshold = Number(settings.staleCollectorHours) || 6;
  const staleness = evaluateCollectionStaleness({
    lastRunAt: lastValidRun && lastValidRun.created_at ? lastValidRun.created_at : null,
    nowDate: new Date(),
    slotsString: env.COLLECTION_SLOTS || "08:00,08:15,08:30,08:45,09:00,09:15,09:30,09:45,10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,12:00,13:00,14:00,15:00,16:00,17:00,18:00",
    thresholdHours: staleHoursThreshold
  });
  const validAgeHours = staleness.wallAgeHours;
  const activeElapsedHours = staleness.activeElapsedHours;
  const isStale = staleness.isStale;
  let status = "ok";
  let statusLabel = staleness.inActiveWindow ? "Collectes actives" : "Pause nocturne (08:00–18:30)";
  if (!lastRun) {
    status = "pending";
    statusLabel = "Aucune collecte enregistrée";
  } else if (/not-configured|fail|error/i.test(String(lastRun.trigger || ""))) {
    status = "warning";
    statusLabel = "Attention : dernière collecte en erreur";
  } else if (isStale) {
    status = "warning";
    statusLabel = `Collecte arrêtée (> ${staleHoursThreshold} h actives)`;
  }
  return {
    status,
    statusLabel,
    cronConfigured: true,
    cronSchedule: "*/15 * * * *",
    collectorConfigured: Boolean(env.COLLECTOR_URL),
    githubDispatchConfigured: Boolean(getGitHubApiToken(env)),
    githubRepository: repoInfo ? repoInfo.raw : DEFAULT_GITHUB_REPOSITORY,
    githubWorkflowFile: getGitHubWorkflowFile(env),
    channelsConfigured,
    digestEnabled: Boolean(settings.alertDailyDigestEnabled),
    digestTime: settings.alertDailyDigestTime || "07:30",
    staleCollectorAlertEnabled: settings.staleCollectorAlertEnabled !== false,
    staleCollectorHours: staleHoursThreshold,
    inActiveWindow: staleness.inActiveWindow,
    activeElapsedHours,
    isStale,
    validAgeHours,
    lastValidRun,
    lastStaleAlert,
    lastDigest,
    lastRun,
    ageMinutes,
    totalRuns,
    failedRunsCount,
    recentRuns
  };
}

function generateId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "intv-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

async function getItinerarySettings(env) {
  await ensureItinerarySchema(env);
  const row = await env.DB.prepare(
    "SELECT start_address, start_postcode, start_city, start_latitude, start_longitude, safety_margin_minutes FROM itinerary_settings WHERE id = 1"
  ).first();
  if (!row) return { ...DEFAULT_ITINERARY_SETTINGS };
  return {
    startAddress: row.start_address || "",
    startPostcode: row.start_postcode || "",
    startCity: row.start_city || "",
    startLatitude: row.start_latitude !== null && row.start_latitude !== undefined ? Number(row.start_latitude) : null,
    startLongitude: row.start_longitude !== null && row.start_longitude !== undefined ? Number(row.start_longitude) : null,
    safetyMarginMinutes: row.safety_margin_minutes !== null && row.safety_margin_minutes !== undefined ? Number(row.safety_margin_minutes) : 20
  };
}

async function listInterventions(env) {
  await ensureItinerarySchema(env);
  const { results = [] } = await env.DB.prepare(
    "SELECT * FROM planned_interventions ORDER BY intervention_date ASC, start_time ASC, id ASC LIMIT 500"
  ).all();
  return results.map(rowToIntervention).filter(Boolean);
}

async function buildItineraryPayload(env, { forceRefresh = false, retryInterventionId = null } = {}) {
  const [interventions, itinerarySettings, costSettings] = await Promise.all([
    listInterventions(env),
    getItinerarySettings(env),
    getSettings(env)
  ]);
  const memCache = new Map();
  const routeLegFn = (from, to, ctx = {}) =>
    getRouteLeg(from, to, {
      env,
      costSettings,
      memCache,
      forceRefresh: Boolean(forceRefresh || (retryInterventionId && ctx && ctx.interventionId === retryInterventionId))
    });
  return computeItinerary(interventions, itinerarySettings, costSettings, routeLegFn);
}

async function buildDailyDigestPayload(env, nowDate = new Date()) {
  const [itinerary, trackingMap] = await Promise.all([
    buildItineraryPayload(env),
    loadMissionTrackingMap(env)
  ]);
  const nowMs = nowDate.getTime();
  const nextSteps = (itinerary.steps || []).filter(
    (s) => s.status === "acceptée" && (!Number.isFinite(s.endUtcMs) || s.endUtcMs >= nowMs)
  );
  const warnings = [];
  for (const s of nextSteps) {
    for (const a of s.alerts || []) {
      if (a.level === "error" || a.code === "tight-margin") {
        warnings.push({ interventionId: s.id, title: s.title, level: a.level, code: a.code, message: a.message });
      }
    }
  }
  const { results: mRows = [] } = await env.DB.prepare(
    "SELECT payload FROM missions ORDER BY updated_at DESC LIMIT 200"
  ).all();
  const topOpportunities = mRows
    .map((r) => {
      const m = JSON.parse(r.payload);
      const tr = trackingMap.get(m.taskId);
      return { ...m, trackingStatus: tr ? tr.status : "nouvelle" };
    })
    .filter((m) => !m.excluded && m.trackingStatus !== "ignoree" && evaluateTaskAmountEligibility(m.amountEUR).eligible)
    .filter((m) => Number.isFinite(Number(m.effectiveHourlyEUR)))
    .sort((a, b) => {
      const starA = a.trackingStatus === "a_suivre" ? 1 : 0;
      const starB = b.trackingStatus === "a_suivre" ? 1 : 0;
      if (starB !== starA) return starB - starA;
      return Number(b.effectiveHourlyEUR) - Number(a.effectiveHourlyEUR);
    })
    .slice(0, 3);

  return {
    dateKey: localDateKey(nowDate),
    dateLabel: localDateLabel(nowDate),
    nextSteps,
    warnings,
    topOpportunities
  };
}

async function tryAutoGeocode(address, postcode, city) {
  const parts = [address, postcode, city].map((v) => String(v || "").trim()).filter(Boolean);
  if (!parts.length) return { best: null, candidates: [], unambiguous: false };
  try {
    const candidates = await geocodeAddressCandidates(parts.join(" "), postcode, 3);
    const unambiguous = isUnambiguousGeocode(candidates);
    return { best: candidates[0] || null, candidates, unambiguous };
  } catch {
    return { best: null, candidates: [], unambiguous: false };
  }
}

async function handleItineraryRequest(request, env, url) {
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Unauthorized" }, 401);
  }
  await ensureItinerarySchema(env);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/itinerary" && method === "GET") {
    return json(await buildItineraryPayload(env));
  }

  if (path === "/api/itinerary/settings" && method === "POST") {
    let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    let validated; try { validated = validateItinerarySettings(input); } catch (err) { return json({ error: err.message }, 400); }
    if (validated.startLatitude === null && validated.startLongitude === null && (validated.startAddress || validated.startPostcode || validated.startCity)) {
      const autoGeo = await tryAutoGeocode(validated.startAddress, validated.startPostcode, validated.startCity);
      if (autoGeo.best && autoGeo.unambiguous) {
        validated.startLatitude = autoGeo.best.latitude;
        validated.startLongitude = autoGeo.best.longitude;
        if (!validated.startCity && autoGeo.best.city) validated.startCity = autoGeo.best.city;
        if (!validated.startPostcode && autoGeo.best.postcode) validated.startPostcode = autoGeo.best.postcode;
      }
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO itinerary_settings (id, start_address, start_postcode, start_city, start_latitude, start_longitude, safety_margin_minutes, updated_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET start_address=excluded.start_address, start_postcode=excluded.start_postcode, start_city=excluded.start_city, " +
        "start_latitude=excluded.start_latitude, start_longitude=excluded.start_longitude, safety_margin_minutes=excluded.safety_margin_minutes, updated_at=excluded.updated_at"
    ).bind(
      validated.startAddress,
      validated.startPostcode,
      validated.startCity,
      validated.startLatitude,
      validated.startLongitude,
      validated.safetyMarginMinutes,
      now
    ).run();
    const itinerary = await buildItineraryPayload(env);
    return json({ settings: itinerary.settings, itinerary, updatedAt: now });
  }

  if (path === "/api/itinerary/geocode" && method === "POST") {
    let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const query = String(input.query || "").trim();
    const postcode = String(input.postcode || "").trim();
    if (query.length < 3) return json({ error: "Adresse trop courte (3 caractères minimum)." }, 400);
    try {
      const candidates = await geocodeAddressCandidates(query, postcode, 5);
      return json({ candidates });
    } catch (err) {
      return json({ error: "Service de géocodage indisponible : " + (err.message || "erreur réseau") }, 502);
    }
  }

  if (path === "/api/itinerary/interventions" && method === "POST") {
    let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    let v; try { v = validateInterventionInput(input); } catch (err) { return json({ error: err.message }, 400); }
    if (v.latitude === null && v.longitude === null && (v.address || v.postcode || v.city)) {
      const autoGeo = await tryAutoGeocode(v.address, v.postcode, v.city);
      if (autoGeo.best && autoGeo.unambiguous) {
        v.latitude = autoGeo.best.latitude;
        v.longitude = autoGeo.best.longitude;
        if (!v.city && autoGeo.best.city) v.city = autoGeo.best.city;
        if (!v.postcode && autoGeo.best.postcode) v.postcode = autoGeo.best.postcode;
        v.geocodeVerified = 1;
      } else {
        v.geocodeVerified = 0;
      }
    }
    if (v.originLatitude === null && v.originLongitude === null && (v.originAddress || v.originPostcode || v.originCity)) {
      const oAuto = await tryAutoGeocode(v.originAddress, v.originPostcode, v.originCity);
      if (oAuto.best && oAuto.unambiguous) {
        v.originLatitude = oAuto.best.latitude;
        v.originLongitude = oAuto.best.longitude;
        if (!v.originCity && oAuto.best.city) v.originCity = oAuto.best.city;
        if (!v.originPostcode && oAuto.best.postcode) v.originPostcode = oAuto.best.postcode;
      }
    }
    const id = generateId();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO planned_interventions (" +
        "id, task_ref, title, address, postcode, city, latitude, longitude, geocode_verified, " +
        "intervention_date, start_time, duration_minutes, amount_eur, bonus_eur, notes, status, " +
        "origin_address, origin_postcode, origin_city, origin_latitude, origin_longitude, created_at, updated_at" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      id, v.taskRef, v.title, v.address, v.postcode, v.city, v.latitude, v.longitude, v.geocodeVerified,
      v.date, v.startTime, v.durationMinutes, v.amountEUR, v.bonusEUR, v.notes, v.status,
      v.originAddress, v.originPostcode, v.originCity, v.originLatitude, v.originLongitude, now, now
    ).run();
    const saved = rowToIntervention(await env.DB.prepare("SELECT * FROM planned_interventions WHERE id = ?").bind(id).first());
    const itinerary = await buildItineraryPayload(env);
    return json({ id, intervention: saved, itinerary }, 201);
  }

  const itemMatch = path.match(/^\/api\/itinerary\/interventions\/([A-Za-z0-9_-]{1,80})$/);
  if (itemMatch && method === "PUT") {
    const id = itemMatch[1];
    const existingRow = await env.DB.prepare("SELECT * FROM planned_interventions WHERE id = ?").bind(id).first();
    if (!existingRow) return json({ error: "Intervention introuvable." }, 404);
    const existing = rowToIntervention(existingRow);

    let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const merged = { ...existing, ...input };
    const addressChanged =
      (input.address !== undefined && String(input.address || "").trim() !== existing.address) ||
      (input.postcode !== undefined && String(input.postcode || "").trim() !== existing.postcode) ||
      (input.city !== undefined && String(input.city || "").trim() !== existing.city);
    if (addressChanged && input.latitude === undefined && input.longitude === undefined) {
      merged.latitude = null;
      merged.longitude = null;
      merged.geocodeVerified = false;
    }

    const originChanged =
      (input.originAddress !== undefined && String(input.originAddress || "").trim() !== existing.originAddress) ||
      (input.originPostcode !== undefined && String(input.originPostcode || "").trim() !== existing.originPostcode) ||
      (input.originCity !== undefined && String(input.originCity || "").trim() !== existing.originCity);
    if (originChanged && input.originLatitude === undefined && input.originLongitude === undefined) {
      merged.originLatitude = null;
      merged.originLongitude = null;
    }

    let v; try { v = validateInterventionInput(merged); } catch (err) { return json({ error: err.message }, 400); }
    if (v.latitude === null && v.longitude === null && (v.address || v.postcode || v.city)) {
      const autoGeo = await tryAutoGeocode(v.address, v.postcode, v.city);
      if (autoGeo.best && autoGeo.unambiguous) {
        v.latitude = autoGeo.best.latitude;
        v.longitude = autoGeo.best.longitude;
        if (!v.city && autoGeo.best.city) v.city = autoGeo.best.city;
        if (!v.postcode && autoGeo.best.postcode) v.postcode = autoGeo.best.postcode;
        v.geocodeVerified = 1;
      } else {
        v.geocodeVerified = 0;
      }
    }
    if (v.originLatitude === null && v.originLongitude === null && (v.originAddress || v.originPostcode || v.originCity)) {
      const oAuto = await tryAutoGeocode(v.originAddress, v.originPostcode, v.originCity);
      if (oAuto.best && oAuto.unambiguous) {
        v.originLatitude = oAuto.best.latitude;
        v.originLongitude = oAuto.best.longitude;
        if (!v.originCity && oAuto.best.city) v.originCity = oAuto.best.city;
        if (!v.originPostcode && oAuto.best.postcode) v.originPostcode = oAuto.best.postcode;
      }
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE planned_interventions SET " +
        "task_ref = ?, title = ?, address = ?, postcode = ?, city = ?, latitude = ?, longitude = ?, geocode_verified = ?, " +
        "intervention_date = ?, start_time = ?, duration_minutes = ?, amount_eur = ?, bonus_eur = ?, notes = ?, status = ?, " +
        "origin_address = ?, origin_postcode = ?, origin_city = ?, origin_latitude = ?, origin_longitude = ?, updated_at = ? " +
      "WHERE id = ?"
    ).bind(
      v.taskRef, v.title, v.address, v.postcode, v.city, v.latitude, v.longitude, v.geocodeVerified,
      v.date, v.startTime, v.durationMinutes, v.amountEUR, v.bonusEUR, v.notes, v.status,
      v.originAddress, v.originPostcode, v.originCity, v.originLatitude, v.originLongitude, now, id
    ).run();
    const saved = rowToIntervention(await env.DB.prepare("SELECT * FROM planned_interventions WHERE id = ?").bind(id).first());
    const itinerary = await buildItineraryPayload(env);
    return json({ id, intervention: saved, itinerary });
  }

  if (itemMatch && method === "DELETE") {
    const id = itemMatch[1];
    const existingRow = await env.DB.prepare("SELECT id FROM planned_interventions WHERE id = ?").bind(id).first();
    if (!existingRow) return json({ error: "Intervention introuvable." }, 404);
    await env.DB.prepare("DELETE FROM planned_interventions WHERE id = ?").bind(id).run();
    const itinerary = await buildItineraryPayload(env);
    return json({ deleted: true, id, itinerary });
  }

  const legRetryMatch = path.match(/^\/api\/itinerary\/legs\/([A-Za-z0-9_-]{1,80})\/retry$/);
  if (legRetryMatch && method === "POST") {
    const interventionId = legRetryMatch[1];
    const existingRow = await env.DB.prepare("SELECT id FROM planned_interventions WHERE id = ?").bind(interventionId).first();
    if (!existingRow) return json({ error: "Intervention introuvable." }, 404);
    const itinerary = await buildItineraryPayload(env, { retryInterventionId: interventionId });
    const leg = (itinerary.legs || []).find((l) => l.toInterventionId === interventionId || l.interventionId === interventionId) || null;
    return json({ retriedInterventionId: interventionId, leg, itinerary });
  }

  const completeMatch = path.match(/^\/api\/itinerary\/interventions\/([A-Za-z0-9_-]{1,80})\/complete$/);
  if (completeMatch && method === "POST") {
    const id = completeMatch[1];
    const existingRow = await env.DB.prepare("SELECT * FROM planned_interventions WHERE id = ?").bind(id).first();
    if (!existingRow) return json({ error: "Intervention introuvable." }, 404);
    const existing = rowToIntervention(existingRow);

    let input = {};
    try {
      const rawBody = await request.text();
      if (rawBody.trim()) input = JSON.parse(rawBody);
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    const useAsStartPoint = input.useAsStartPoint !== false;
    const now = new Date().toISOString();

    await env.DB.prepare(
      "UPDATE planned_interventions SET status = 'terminée', updated_at = ? WHERE id = ?"
    ).bind(now, id).run();

    let startPointUpdated = false;
    let startLatitude = toFiniteNumber(existing.latitude);
    let startLongitude = toFiniteNumber(existing.longitude);
    const hasLocation = Boolean(
      existing.address ||
      existing.postcode ||
      existing.city ||
      (startLatitude !== null && startLongitude !== null)
    );
    if (useAsStartPoint && hasLocation) {
      const currentSettings = await getItinerarySettings(env);
      const startAddress = existing.address || "";
      let startPostcode = existing.postcode || "";
      let startCity = existing.city || "";
      if (startLatitude === null && startLongitude === null) {
        const autoGeo = await tryAutoGeocode(startAddress, startPostcode, startCity);
        if (autoGeo.best && autoGeo.unambiguous) {
          startLatitude = autoGeo.best.latitude;
          startLongitude = autoGeo.best.longitude;
          if (!startCity && autoGeo.best.city) startCity = autoGeo.best.city;
          if (!startPostcode && autoGeo.best.postcode) startPostcode = autoGeo.best.postcode;
        }
      }
      await env.DB.prepare(
        "INSERT INTO itinerary_settings (id, start_address, start_postcode, start_city, start_latitude, start_longitude, safety_margin_minutes, updated_at) " +
          "VALUES (1, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET start_address=excluded.start_address, start_postcode=excluded.start_postcode, start_city=excluded.start_city, " +
          "start_latitude=excluded.start_latitude, start_longitude=excluded.start_longitude, safety_margin_minutes=excluded.safety_margin_minutes, updated_at=excluded.updated_at"
      ).bind(
        startAddress,
        startPostcode,
        startCity,
        startLatitude,
        startLongitude,
        currentSettings.safetyMarginMinutes ?? 20,
        now
      ).run();
      startPointUpdated = true;
    }

    const itinerary = await buildItineraryPayload(env);
    return json({
      ok: true,
      completedId: id,
      startPointUpdated,
      settings: itinerary.settings,
      itinerary
    });
  }

  if (path === "/api/itinerary/recalculate" && method === "POST") {
    await env.DB.prepare("DELETE FROM route_cache").run();
    return json(await buildItineraryPayload(env, { forceRefresh: true }));
  }

  if (path === "/api/itinerary/evaluate" && method === "POST") {
    let input = {};
    try {
      const text = await request.text();
      if (text.trim()) input = JSON.parse(text);
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const [itinerary, costSettings] = await Promise.all([
      buildItineraryPayload(env),
      getSettings(env)
    ]);

    const memCache = new Map();
    const routeLegFn = (from, to) => getRouteLeg(from, to, { env, costSettings, memCache });

    let candidates;
    if (input && input.candidate && typeof input.candidate === "object") {
      candidates = [input.candidate];
    } else {
      const { results = [] } = await env.DB.prepare("SELECT payload FROM missions ORDER BY updated_at DESC LIMIT 200").all();
      candidates = results.map((r) => JSON.parse(r.payload));
    }

    // Resolve coordinates for candidates lacking explicit lat/lon via postcode cache (preserving all out-of-radius missions)
    const postcodeCache = new Map();
    const enriched = await mapWithConcurrency(candidates, GEO_CONCURRENCY, async (c) => {
      const lat = toFiniteNumber(c && c.latitude);
      const lon = toFiniteNumber(c && c.longitude);
      if (lat !== null && lon !== null) return c;
      const cp = String((c && c.postcode) || "").trim();
      if (/^\d{5}$/.test(cp)) {
        const coords = await cloudCoordinates(cp, postcodeCache);
        if (coords) {
          return { ...c, latitude: coords.latitude, longitude: coords.longitude };
        }
      }
      return c;
    });

    const evaluations = [];
    for (const c of enriched) {
      evaluations.push(await evaluateCandidateInsertion(c, itinerary, costSettings, routeLegFn));
    }

    const verdictRank = {
      "Rentabilité améliorée par regroupement": 1,
      "Compatible avec l'itinéraire": 2,
      "Compatible sous réserve de déplacement": 3,
      "Risque de retard": 4,
      "Incompatible avec le planning": 5,
      "Données insuffisantes": 6
    };
    evaluations.sort((a, b) => {
      const ra = verdictRank[a.verdict] || 9;
      const rb = verdictRank[b.verdict] || 9;
      if (ra !== rb) return ra - rb;
      return (toFiniteNumber(b.marginalHourlyEUR) ?? -1e9) - (toFiniteNumber(a.marginalHourlyEUR) ?? -1e9);
    });

    return json({
      evaluations,
      itinerarySummary: itinerary.summary,
      totalEvaluated: evaluations.length,
    });
  }

  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pwaResponse = handlePwaRequest(url.pathname);
    if (pwaResponse) return pwaResponse;
    if (url.pathname === "/firebase-applet-config.json" && request.method === "GET") {
      return json(FIREBASE_WEB_CONFIG);
    }
    if (url.pathname === "/api/session" && request.method === "GET") {
      const auth = await checkUserAuth(request, env);
      return json({
        unlocked: Boolean(auth),
        method: auth ? auth.method : null,
        user: auth ? auth.user : null,
        provider: "google"
      });
    }
    if (url.pathname === "/api/session/google" && request.method === "POST") {
      let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const idToken = String((input && input.idToken) || "").trim();
      if (!idToken) return json({ error: "Jeton Google manquant." }, 400);
      const verification = await verifyFirebaseGoogleToken(idToken, {
        projectId: resolveFirebaseProjectId(env),
        allowedEmail: resolveAllowedOwnerEmail(env)
      });
      if (!verification.ok) {
        return json({ error: verification.error || "Accès refusé." }, verification.status || 401);
      }
      const expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
      const secret = await getOrCreateSessionSigningSecret(env);
      const cookieVal = await signUserSessionCookieValue(secret, verification.user, expSec);
      return new Response(
        JSON.stringify({
          ok: true,
          unlocked: true,
          user: verification.user,
          expiresAt: new Date(expSec * 1000).toISOString()
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "set-cookie": buildSessionCookieHeader(cookieVal, SESSION_TTL_SECONDS)
          }
        }
      );
    }
    if (url.pathname === "/api/session/logout" && request.method === "POST") {
      return new Response(JSON.stringify({ ok: true, unlocked: false, user: null }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": buildSessionCookieHeader("", 0)
        }
      });
    }
    if (url.pathname === "/api/health") return json({ status: "ok", service: "Mission Radar Cloud", version: "2026-12-29.2" });
    if (url.pathname === "/api/ingest" && request.method === "POST") return ingest(request, env);
    if (url.pathname === "/") return new Response(DASHBOARD, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

    if (url.pathname === "/api/monthly-summary" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      return json(await buildMonthlySummaryPayload(env, new Date()));
    }
    if (url.pathname === "/api/monthly-summary/csv" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const data = await buildMonthlySummaryData(env, new Date());
      const csv = buildMonthlyCsv(data);
      const filename = `mission-radar-urssaf-${data.summary.monthKey}.csv`;
      return new Response(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store"
        }
      });
    }
    if (url.pathname === "/api/automation/status" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      return json(await buildAutomationStatusPayload(env));
    }
    if (url.pathname === "/api/github/runs" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const perPage = Number(url.searchParams.get("per_page") || 8);
      const result = await fetchGitHubWorkflowRuns(env, { perPage });
      return json(result, result.ok ? 200 : (result.status || 502));
    }
    if (url.pathname === "/api/github/collect" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      let input = {};
      try {
        const rawBody = await request.text();
        if (rawBody.trim()) input = JSON.parse(rawBody);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const saveTaskMht = input && input.saveTaskMht !== undefined ? parseOptionalBool(input.saveTaskMht, true) : true;
      const ref = input && typeof input.ref === "string" ? input.ref.trim() : "";
      const result = await dispatchGitHubWorkflow(env, { saveTaskMht, ref });
      return json(result, result.ok ? 200 : (result.status || 502));
    }
    if (url.pathname === "/api/itinerary" || url.pathname.startsWith("/api/itinerary/")) {
      return handleItineraryRequest(request, env, url);
    }
    if (url.pathname === "/api/settings" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      return json({ settings: await getSettings(env), channelsConfigured: getAlertChannelStatus(env) });
    }
    if (url.pathname === "/api/settings" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      let settings; try { settings = validateSettings(input); } catch (error) { return json({ error: error.message }, 400); }
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS mission_radar_settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
      const now = new Date().toISOString();
      await env.DB.prepare("INSERT INTO mission_radar_settings (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at").bind(JSON.stringify(settings), now).run();
      return json({ settings, channelsConfigured: getAlertChannelStatus(env), updatedAt: now });
    }
    if (url.pathname === "/api/alerts/test" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const channels = getAlertChannelStatus(env);
      if (!channels.telegram && !channels.webhook) {
        return json({ error: "Aucun canal configuré côté Worker (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID ou ALERT_WEBHOOK_URL)." }, 400);
      }
      const res = await dispatchAlertNotification({
        isTest: true,
        mission: {
          taskId: "test-alert",
          title: "Test Alerte Mission Radar",
          postcode: "17420",
          city: "Saint-Palais-sur-Mer",
          latitude: 45.65386,
          longitude: -1.0856,
          scheduledAt: new Date().toISOString(),
          durationHours: 2,
          amountEUR: 95,
          url: "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board"
        },
        evaluation: {
          verdict: "Compatible avec l'itinéraire",
          compatible: true,
          date: new Date().toISOString().slice(0, 10),
          startTime: "14:00",
          durationMinutes: 120,
          amountEUR: 95,
          marginalNetEUR: 82.4,
          marginalHourlyEUR: 34.8,
          deltaDistanceKm: 18.5,
          deltaTravelMinutes: 22,
          prevStep: { title: "Dompierre-sur-Mer" },
          reason: "Test de notification mobile envoyé depuis Mission Radar.",
          latitude: 45.65386,
          longitude: -1.0856
        }
      }, env);
      return json({ ok: res.sent, channel: res.channel, results: res.results, errors: res.errors }, res.sent ? 200 : 502);
    }
    if (url.pathname === "/api/alerts/digest" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const channels = getAlertChannelStatus(env);
      if (!channels.telegram && !channels.webhook) {
        return json({ error: "Aucun canal configuré côté Worker (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID ou ALERT_WEBHOOK_URL)." }, 400);
      }
      const now = new Date();
      const digest = await buildDailyDigestPayload(env, now);
      const res = await dispatchDailyDigest(digest, env);
      await ensureAlertsSchema(env);
      const digestId = `digest-${digest.dateKey}`;
      await env.DB.prepare(
        "INSERT INTO mission_alerts (task_id, title, postcode, verdict, marginal_hourly_eur, net_eur, delta_distance_km, channel, status, error_message, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(task_id) DO UPDATE SET channel=excluded.channel, status=excluded.status, error_message=excluded.error_message, created_at=excluded.created_at"
      ).bind(
        digestId,
        `Résumé quotidien (${digest.dateLabel})`,
        "",
        `${digest.nextSteps.length} étape(s) · ${digest.warnings.length} alerte(s)`,
        null,
        null,
        null,
        res.channel || "none",
        res.sent ? "sent" : "failed",
        res.errors && res.errors.length ? res.errors.join(" | ").slice(0, 240) : null,
        now.toISOString()
      ).run();
      return json({ ok: res.sent, channel: res.channel, digest: { dateLabel: digest.dateLabel, nextStepsCount: digest.nextSteps.length, warningsCount: digest.warnings.length, opportunitiesCount: digest.topOpportunities.length }, results: res.results, errors: res.errors }, res.sent ? 200 : 502);
    }
    if (url.pathname === "/api/alerts/history" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      await ensureAlertsSchema(env);
      const { results = [] } = await env.DB.prepare(
        "SELECT task_id, title, postcode, verdict, marginal_hourly_eur, net_eur, delta_distance_km, channel, status, error_message, created_at " +
        "FROM mission_alerts ORDER BY created_at DESC LIMIT 30"
      ).all();
      return json({ alerts: results, channelsConfigured: getAlertChannelStatus(env) });
    }
    if (url.pathname === "/api/missions/bonuses" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const body = await request.json().catch(() => null);
      const items = body?.missions;
      if (!Array.isArray(items) || !items.length || items.length > 200 ||
          items.some(m => !m || !/^[0-9]+$/.test(m.taskId) || !validBonus(m))) {
        return json({ error: "Fiche ou montant de prime invalide." }, 400);
      }
      // A single task page is never a full board snapshot. Ignore stale payments.
      const updates = items.map(m => env.DB.prepare(
        "UPDATE missions SET payload = json_set(payload, '$.bonusEUR', ?) WHERE task_id = ? AND json_extract(payload, '$.amountEUR') = ?"
      ).bind(m.bonusEUR, m.taskId, m.amountEUR));
      const results = await env.DB.batch(updates);
      return json({ accepted: results.reduce((sum, r) => sum + r.meta.changes, 0) });
    }
    if (url.pathname === "/api/recalculate" && request.method === "POST") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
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
    if (url.pathname === "/api/missions" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const [{ results = [] }, trackingMap] = await Promise.all([
        env.DB.prepare("SELECT payload, updated_at FROM missions ORDER BY updated_at DESC LIMIT 200").all(),
        loadMissionTrackingMap(env)
      ]);
      return json({
        missions: results.map((r) => {
          const parsed = JSON.parse(r.payload);
          const tr = trackingMap.get(parsed.taskId);
          return {
            ...parsed,
            updatedAt: r.updated_at,
            trackingStatus: tr ? tr.status : "nouvelle",
            trackingNote: tr ? tr.note : "",
            trackingUpdatedAt: tr ? tr.updatedAt : null
          };
        })
      });
    }
    const trackingMatch = url.pathname.match(/^\/api\/missions\/([A-Za-z0-9._-]{1,128})\/tracking$/);
    if (trackingMatch && (request.method === "PUT" || request.method === "POST")) {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const taskId = decodeURIComponent(trackingMatch[1]);
      let input; try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const rawStatus = input.status !== undefined ? String(input.status).trim() : null;
      await ensureMissionTrackingSchema(env);
      const existing = await env.DB.prepare("SELECT status, note FROM mission_tracking WHERE task_id = ?").bind(taskId).first();
      const status = rawStatus !== null ? rawStatus : (existing ? existing.status : "nouvelle");
      if (!ALLOWED_TRACKING_STATUSES.includes(status)) {
        return json({ error: "Statut invalide (nouvelle, a_suivre, en_attente, ignoree)." }, 400);
      }
      const note = input.note !== undefined
        ? String(input.note || "").trim().slice(0, 500)
        : (existing ? String(existing.note || "") : "");
      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO mission_tracking (task_id, status, note, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(task_id) DO UPDATE SET status=excluded.status, note=excluded.note, updated_at=excluded.updated_at"
      ).bind(taskId, status, note, now).run();
      return json({ taskId, trackingStatus: status, trackingNote: note, trackingUpdatedAt: now });
    }
    if (url.pathname === "/api/runs" && request.method === "GET") {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const { results = [] } = await env.DB.prepare("SELECT trigger, mission_count, created_at FROM collection_runs WHERE trigger != 'scheduled:collector-not-configured' ORDER BY created_at DESC LIMIT 30").all();
      return json({ runs: results });
    }
    if (url.pathname === "/api/sync-remote" && (request.method === "POST" || request.method === "GET")) {
      if (!(await isAuthorized(request, env))) return json({ error: "Unauthorized" }, 401);
      const countRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM missions").first();
      return json({ success: true, count: Number(countRow && countRow.count ? countRow.count : 0), source: "d1" });
    }
    return json({ error: "Not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    const nowDate = new Date(event.scheduledTime);
    const time = localTime(nowDate);

    // Optional daily morning digest (dispatched at most once per Paris calendar day)
    try {
      const settings = await getSettings(env);
      const channels = getAlertChannelStatus(env);
      const digestMin = parseHHMMToMinutes(settings.alertDailyDigestTime);
      const nowMin = parseHHMMToMinutes(time);
      const inDigestWindow = digestMin !== null && nowMin !== null && nowMin >= digestMin && nowMin < digestMin + 15;
      if (settings.alertDailyDigestEnabled && inDigestWindow && (channels.telegram || channels.webhook)) {
        const digestId = `digest-${localDateKey(nowDate)}`;
        await ensureAlertsSchema(env);
        const alreadySent = await env.DB.prepare("SELECT status FROM mission_alerts WHERE task_id = ?").bind(digestId).first();
        if (!alreadySent || alreadySent.status !== "sent") {
          ctx.waitUntil((async () => {
            try {
              const digest = await buildDailyDigestPayload(env, nowDate);
              const res = await dispatchDailyDigest(digest, env);
              await env.DB.prepare(
                "INSERT INTO mission_alerts (task_id, title, postcode, verdict, marginal_hourly_eur, net_eur, delta_distance_km, channel, status, error_message, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(task_id) DO UPDATE SET channel=excluded.channel, status=excluded.status, error_message=excluded.error_message, created_at=excluded.created_at"
              ).bind(
                digestId,
                `Résumé quotidien (${digest.dateLabel})`,
                "",
                `${digest.nextSteps.length} étape(s) · ${digest.warnings.length} alerte(s)`,
                null,
                null,
                null,
                res.channel || "none",
                res.sent ? "sent" : "failed",
                res.errors && res.errors.length ? res.errors.join(" | ").slice(0, 240) : null,
                nowDate.toISOString()
              ).run();
            } catch (digestErr) {
              console.warn("[Digest] Failed:", (digestErr && digestErr.message) || digestErr);
            }
          })());
        }
      }
    } catch (err) {
      console.warn("[Scheduled] Digest check failed:", (err && err.message) || err);
    }

    // Optional stale-collector alert (respects quiet hours & cooldown)
    try {
      const settings = await getSettings(env);
      const channels = getAlertChannelStatus(env);
      const staleEnabled = settings.staleCollectorAlertEnabled !== false;
      const thresholdHours = Math.max(1, Number(settings.staleCollectorHours) || 6);
      if (staleEnabled && (channels.telegram || channels.webhook) && !isInQuietHours(nowDate, settings)) {
        const { results: latestRows = [] } = await env.DB.prepare(
          "SELECT trigger, mission_count, created_at FROM collection_runs ORDER BY created_at DESC LIMIT 20"
        ).all();
        const lastValid = latestRows.find((r) => !/not-configured|fail|error/i.test(String(r.trigger || ""))) || null;
        if (lastValid && lastValid.created_at) {
          const staleness = evaluateCollectionStaleness({
            lastRunAt: lastValid.created_at,
            nowDate,
            slotsString: env.COLLECTION_SLOTS || "08:00,08:15,08:30,08:45,09:00,09:15,09:30,09:45,10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,12:00,13:00,14:00,15:00,16:00,17:00,18:00",
            thresholdHours
          });
          if (staleness.shouldAlert) {
            const thresholdMs = thresholdHours * 60 * 60 * 1000;
            await ensureAlertsSchema(env);
            const prevAlert = await env.DB.prepare(
              "SELECT created_at, status FROM mission_alerts WHERE task_id = 'stale-collector-latest' LIMIT 1"
            ).first();
            const prevMs = prevAlert && prevAlert.created_at ? new Date(prevAlert.created_at).getTime() : 0;
            const cooldownOk = !prevAlert || (nowDate.getTime() - prevMs >= thresholdMs);
            if (cooldownOk) {
              const ageHours = staleness.activeElapsedHours;
              ctx.waitUntil((async () => {
                try {
                  const res = await dispatchStaleCollectorAlert({
                    thresholdHours,
                    ageHours,
                    activeElapsedHours: ageHours,
                    lastRunAt: lastValid.created_at,
                    lastTrigger: lastValid.trigger || ""
                  }, env);
                  await env.DB.prepare(
                    "INSERT INTO mission_alerts (task_id, title, postcode, verdict, marginal_hourly_eur, net_eur, delta_distance_km, channel, status, error_message, created_at) " +
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                    "ON CONFLICT(task_id) DO UPDATE SET verdict=excluded.verdict, channel=excluded.channel, status=excluded.status, error_message=excluded.error_message, created_at=excluded.created_at"
                  ).bind(
                    "stale-collector-latest",
                    `Collecte arrêtée (> ${thresholdHours} h actives)`,
                    "",
                    `Aucune collecte depuis ${ageHours} h actives`,
                    null,
                    null,
                    null,
                    res.channel || "none",
                    res.sent ? "sent" : "failed",
                    res.errors && res.errors.length ? res.errors.join(" | ").slice(0, 240) : null,
                    nowDate.toISOString()
                  ).run();
                } catch (staleErr) {
                  console.warn("[StaleAlert] Failed:", (staleErr && staleErr.message) || staleErr);
                }
              })());
            }
          }
        }
      }
    } catch (err) {
      console.warn("[Scheduled] Stale check failed:", (err && err.message) || err);
    }

    const slots = (env.COLLECTION_SLOTS || "08:00,08:15,08:30,08:45,09:00,09:15,09:30,09:45,10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,12:00,13:00,14:00,15:00,16:00,17:00,18:00").split(",").map((s) => s.trim());
    if (!slots.includes(time)) return;
    if (!env.COLLECTOR_URL) {
      // GitHub Actions gère les collectes planifiées via OIDC : ne pas polluer collection_runs.
      return;
    }
    ctx.waitUntil((async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch(env.COLLECTOR_URL, {
          method: "POST",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ trigger: `scheduled ${time}`, scheduledAt: nowDate.toISOString() })
        });
        if (!response.ok) throw new Error(`Collector HTTP ${response.status}`);
        const payload = await response.json();
        const result = await ingestMissionsPayload(payload, env);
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

