import { readTaskPayment } from "../src/task-payment.js";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { extractMissions } from "../src/mission-extractor.js";
import { haversineKm, scoreMission } from "../src/scoring.js";
import { inspectBoardState, tryEmailOnlyLogin } from "../src/collector.js";
import { computeMissionMetrics, validateSettings } from "../cloud/worker.js";
import { seedJwksCache, clearJwksCache, verifyGitHubOidcTokenDetailed, FIREBASE_JWKS_URL, GITHUB_JWKS_URL } from "../cloud/auth.js";
import { FIREBASE_WEB_CONFIG } from "../cloud/firebase-config.js";

test("extracts date, duration, amount and postcode from an individual portal card", () => {
  const missions = extractMissions([{
    url: "https://portal.example/TaskPortal/task_page?taskid=1308682",
    text: "20 Dec 2026 10:00 Montage de meubles IKEA Landes 40220 Duration 1:10 1x KALLAX étagère €72.73 Afficher les détails"
  }]);
  assert.equal(missions.length, 1);
  assert.equal(missions[0].taskId, "1308682");
  assert.equal(new Date(missions[0].scheduledAt).getHours(), 10);
  assert.equal(new Date(missions[0].scheduledAt).getDate(), 20);
  assert.equal(missions[0].durationHours, 1 + 10 / 60);
  assert.equal(missions[0].amountEUR, 72.73);
  assert.equal(missions[0].postcode, "40220");
});

test("deduplicates task identifiers", () => {
  const input = [
    { url: "https://portal.example/task?taskid=42", text: "Mission 10 Jan 2027 09:00 Duration 1:00 €40.00 45000" },
    { url: "https://portal.example/task?taskid=42", text: "Mission 10 Jan 2027 09:00 Duration 1:00 €40.00 45000" }
  ];
  assert.equal(extractMissions(input).length, 1);
});

test("computes approximate distance using haversine", () => {
  const distance = haversineKm({ latitude: 47.9029, longitude: 1.9093 }, { latitude: 47.9029, longitude: 1.9093 });
  assert.equal(distance, 0);
});

test("scores a mission using outbound travel cost and time only", () => {
  const result = scoreMission({ taskId: "1", amountEUR: 80, durationHours: 2, postcode: "45000" }, 10, {
    costPerKmEUR: 0.35,
    roadDistanceFactor: 1.3,
    averageSpeedKmh: 60,
    minimumHourlyEUR: 20,
    maximumDistanceKm: 100
  });
  assert.equal(result.roundTripKm, null);
  assert.equal(result.oneWayKm, 13);
  assert.equal(result.estimatedTravelCostEUR, 4.55);
  assert.equal(result.netEUR, 58.49);
  assert.equal(result.estimatedUrssafEUR, 16.96);
  assert.equal(result.rankLabel, "À considérer");
});

test("marks missing data instead of inventing a profitability value", () => {
  const result = scoreMission({ taskId: "1", amountEUR: null, durationHours: null }, null, {});
  assert.equal(result.score, null);
  assert.equal(result.rankLabel, "Données insuffisantes");
});

function makeLocator({ count = 0, visible = false, enabled = true, text = "", onClick = null, onFill = null, onPress = null } = {}) {
  const state = { value: "" };
  const loc = {
    filter: () => loc,
    first: () => loc,
    count: async () => count,
    isVisible: async () => visible,
    isEnabled: async () => enabled,
    textContent: async () => text,
    waitFor: async () => {
      if (!visible) throw new Error("not visible");
    },
    fill: async (val) => {
      state.value = val;
      if (onFill) onFill(val);
    },
    inputValue: async () => state.value,
    click: async () => {
      if (onClick) await onClick();
    },
    press: async (key) => {
      if (onPress) await onPress(key);
    }
  };
  return loc;
}

test("blocks email login on task detail pages and when a password input is visible", async () => {
  const taskPage = {
    url: () => "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/task_page?taskid=999",
    locator: () => makeLocator()
  };
  const taskRes = await tryEmailOnlyLogin(taskPage, "user@example.com");
  assert.equal(taskRes.attempted, false);
  assert.equal(taskRes.reason, "blocked-on-task-page");

  const pwPage = {
    url: () => "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome",
    locator: (sel) => makeLocator({ count: sel.includes('type="password"') ? 1 : 0, visible: sel.includes('type="password"') })
  };
  const pwRes = await tryEmailOnlyLogin(pwPage, "user@example.com");
  assert.equal(pwRes.attempted, false);
  assert.equal(pwRes.reason, "password-required");
});

test("inspectBoardState confirms an authenticated empty board via board_no_tasks", async () => {
  const emptyBoardPage = {
    url: () => "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board",
    locator: (sel) => {
      if (sel.includes("board_no_tasks")) return makeLocator({ count: 1, visible: true, text: "No tasks available right now" });
      if (sel.includes("filters_row")) return makeLocator({ count: 1, visible: true });
      return makeLocator({ count: 0, visible: false });
    }
  };
  const state = await inspectBoardState(emptyBoardPage);
  assert.equal(state.confirmed, true);
  assert.equal(state.hasNoTasks, true);
  assert.equal(state.status, "empty-board");
});

test("tryEmailOnlyLogin clicks the OutSystems arrow button instead of pressing Enter", async () => {
  let currentUrl = "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome";
  let arrowClicked = false;
  let enterPressed = false;
  let filledEmail = "";

  const mockPage = {
    url: () => currentUrl,
    on: () => {},
    off: () => {},
    locator: (sel) => {
      if (sel.includes('type="password"')) return makeLocator({ count: 0, visible: false });
      if (sel.includes("Input_email")) {
        return makeLocator({
          count: 1,
          visible: true,
          onFill: (v) => { filledEmail = v; },
          onPress: () => { enterPressed = true; }
        });
      }
      if (sel.includes("button.btn.btn-primary")) {
        return makeLocator({
          count: 1,
          visible: true,
          enabled: true,
          text: "→",
          onClick: () => {
            arrowClicked = true;
            currentUrl = "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board";
          }
        });
      }
      if (sel.includes("taskid=") && currentUrl.includes("/board")) {
        return makeLocator({ count: 2, visible: true });
      }
      return makeLocator({ count: 0, visible: false });
    }
  };

  const result = await tryEmailOnlyLogin(mockPage, "user@example.com");
  assert.equal(filledEmail, "user@example.com");
  assert.equal(arrowClicked, true);
  assert.equal(enterPressed, false);
  assert.equal(result.attempted, true);
  assert.equal(result.authenticated, true);
  assert.equal(result.submitMethod, "welcome-arrow-primary");
  assert.equal(result.reason, "ok");
});

const baseCloudSettings = {
  postcode: "45000",
  allowedDepartments: "",
  maxDistanceKm: 150,
  fuelPriceEUR: 1.8,
  consumptionLPer100Km: 8,
  urssafRatePercent: 21.2,
  extraCostPerKmEUR: 0.15,
  roundTripTollsEUR: 0,
  averageSpeedKmH: 60,
  roadDistanceFactor: 1.3,
  lowHourlyRateEUR: 20,
  highHourlyRateEUR: 30
};

test("computeMissionMetrics handles zero distance accurately including tolls", () => {
  const noTolls = computeMissionMetrics({ taskId: "z1", amountEUR: 80, durationHours: 2, postcode: "45000" }, 0, baseCloudSettings);
  assert.equal(noTolls.distanceKm, 0);
  assert.equal(noTolls.roundTripKm, null);
  assert.equal(noTolls.oneWayKm, 0);
  assert.equal(noTolls.estimatedTravelHours, 0);
  assert.equal(noTolls.estimatedFuelCostEUR, 0);
  assert.equal(noTolls.estimatedTravelCostEUR, 0);
  assert.equal(noTolls.estimatedUrssafEUR, 16.96);
  assert.equal(noTolls.netEUR, 63.04);
  assert.equal(noTolls.effectiveHourlyEUR, 31.52);
  assert.equal(noTolls.rankLabel, "Très rentable");

  const withTolls = computeMissionMetrics({ taskId: "z2", amountEUR: 80, durationHours: 2, postcode: "45000" }, 0, { ...baseCloudSettings, roundTripTollsEUR: 10 });
  assert.equal(withTolls.estimatedTollsEUR, 10);
  assert.equal(withTolls.netEUR, 53.04);
  assert.equal(withTolls.effectiveHourlyEUR, 26.52);
});

test("computeMissionMetrics rejects null, empty, zero, or negative amount/duration/distance", () => {
  for (const bad of [
    { taskId: "b1", amountEUR: null, durationHours: 2, postcode: "45000" },
    { taskId: "b2", amountEUR: "", durationHours: 2, postcode: "45000" },
    { taskId: "b3", amountEUR: 0, durationHours: 2, postcode: "45000" },
    { taskId: "b4", amountEUR: 60, durationHours: 0, postcode: "45000" },
    { taskId: "b5", amountEUR: 60, durationHours: null, postcode: "45000" }
  ]) {
    const res = computeMissionMetrics(bad, 10, baseCloudSettings);
    assert.equal(res.rankLabel, "Données insuffisantes", `Expected Données insuffisantes for ${bad.taskId}`);
    assert.equal(res.netEUR, null);
    assert.equal(res.effectiveHourlyEUR, null);
    assert.equal(res.estimatedTravelCostEUR, null);
    assert.equal(res.estimatedFuelCostEUR, null);
    assert.equal(res.score, null);
  }
  const missingDist = computeMissionMetrics({ taskId: "b6", amountEUR: 60, durationHours: 2, postcode: "45000" }, null, baseCloudSettings);
  assert.equal(missingDist.rankLabel, "Données insuffisantes");
  assert.equal(missingDist.distanceKm, null);
  assert.equal(missingDist.effectiveHourlyEUR, null);
});

test("computeMissionMetrics classifies À considérer, Peu rentable (negative), and preserves Hors rayon metrics", () => {
  const consider = computeMissionMetrics({ taskId: "c1", amountEUR: 75, durationHours: 2, postcode: "45100" }, 10, baseCloudSettings);
  assert.equal(consider.rankLabel, "À considérer");
  assert.ok(consider.effectiveHourlyEUR >= 20 && consider.effectiveHourlyEUR < 30);

  const negative = computeMissionMetrics({ taskId: "n1", amountEUR: 30, durationHours: 0.5, postcode: "28290" }, 90, baseCloudSettings);
  assert.equal(negative.rankLabel, "Peu rentable");
  assert.ok(negative.netEUR < 0 && negative.effectiveHourlyEUR < 0);

  // Far mission in La Rochelle (17000) from Orléans (45000) keeps ALL financial metrics!
  const far = computeMissionMetrics({ taskId: "f1", amountEUR: 220, durationHours: 3, postcode: "17000" }, 260, baseCloudSettings);
  assert.equal(far.rankLabel, "Hors rayon");
  assert.ok(far.distanceKm > 150);
  assert.ok(Number.isFinite(far.netEUR));
  assert.ok(Number.isFinite(far.effectiveHourlyEUR));
  assert.ok(Number.isFinite(far.estimatedFuelCostEUR));
});

test("scoreMission rejects null/empty/zero amountEUR", () => {
  assert.equal(scoreMission({ taskId: "s1", amountEUR: null, durationHours: 2 }, 10, {}).rankLabel, "Données insuffisantes");
  assert.equal(scoreMission({ taskId: "s2", amountEUR: "", durationHours: 2 }, 10, {}).rankLabel, "Données insuffisantes");
  assert.equal(scoreMission({ taskId: "s3", amountEUR: 0, durationHours: 2 }, 10, {}).rankLabel, "Données insuffisantes");
});

test("validateSettings accepts dashboard payload without minHourlyRateEUR", () => {
  const validated = validateSettings({
    postcode: "17000",
    allowedDepartments: "",
    maxDistanceKm: 120,
    fuelPriceEUR: 1.85,
    consumptionLPer100Km: 7.5,
    extraCostPerKmEUR: 0.15,
    roundTripTollsEUR: 0,
    averageSpeedKmH: 60,
    roadDistanceFactor: 1.3,
    lowHourlyRateEUR: 22,
    highHourlyRateEUR: 32
  });
  assert.equal(validated.postcode, "17000");
  assert.equal(validated.minHourlyRateEUR, 22);
});

// =========================================================================
// Itinéraire nomade intelligent — 14 required scenarios + auth & CRUD
// =========================================================================
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../cloud/worker.js";
import {
  evaluateTaskAmountEligibility,
  computeItinerary,
  evaluateCandidateInsertion,
  DEFAULT_ITINERARY_SETTINGS,
  normalizeFrenchAddressQuery,
  isUnambiguousGeocode,
  normalizeRouteGeometry,
  fetchOsrmRoute,
  getRouteLeg,
  ensureItinerarySchema
} from "../cloud/itinerary.js";
import {
  getAlertChannelStatus,
  isInQuietHours,
  formatTelegramAlertMessage,
  formatTelegramDailyDigestMessage,
  formatTelegramStaleCollectorMessage,
  dispatchAlertNotification,
  dispatchDailyDigest,
  dispatchStaleCollectorAlert,
  selectQualifyingMissionAlerts,
  evaluateCollectionStaleness
} from "../cloud/alerts.js";
import { DASHBOARD } from "../cloud/dashboard.js";

const DOMPIERRE = { address: "1 rue des Alouettes", postcode: "17139", city: "Dompierre-sur-Mer", latitude: 46.18681, longitude: -1.0588 };
const SAINT_PALAIS = { address: "7 avenue Edith Piaf", postcode: "17420", city: "Saint-Palais-sur-Mer", latitude: 45.65386, longitude: -1.0856 };
const ROCHEFORT = { address: "12 rue de la République", postcode: "17300", city: "Rochefort", latitude: 45.9367, longitude: -0.9616 };
const ORLEANS = { address: "1 place du Martroi", postcode: "45000", city: "Orléans", latitude: 47.9029, longitude: 1.9093 };
const DAX = { address: "5 place de la Fontaine Chaude", postcode: "40100", city: "Dax", latitude: 43.7102, longitude: -1.0537 };

// Deterministic mock router using simple straight-line × 1.3 at 60 km/h
function makeMockRouter(overrides = null) {
  return async (from, to) => {
    if (overrides) {
      const hit = overrides(from, to);
      if (hit) return hit;
    }
    const d = haversineKm(from, to);
    if (d < 0.05) return { distanceKm: 0, durationMinutes: 0, provider: "same-point", source: "same-point", estimated: false, warning: null };
    const distanceKm = Math.round(d * 1.3 * 10) / 10;
    const durationMinutes = Math.max(1, Math.round((distanceKm / 60) * 60));
    return { distanceKm, durationMinutes, provider: "osrm", source: "live", estimated: false, warning: null };
  };
}

const TEST_KID = "test-kid-1";
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_PUBLIC_JWK = { ...TEST_PUBLIC_KEY.export({ format: "jwk" }), kid: TEST_KID, alg: "RS256", use: "sig" };

function ensureTestJwksSeeded() {
  const jwks = { keys: [TEST_PUBLIC_JWK] };
  seedJwksCache(FIREBASE_JWKS_URL, jwks, 86400);
  seedJwksCache(GITHUB_JWKS_URL, jwks, 86400);
}
ensureTestJwksSeeded();

function toB64Url(input) {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function signTestRs256Jwt(payload, kid = TEST_KID) {
  ensureTestJwksSeeded();
  const headerB64 = toB64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payloadB64 = toB64Url(JSON.stringify(payload));
  const signer = createSign("RSA-SHA256");
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sigB64 = toB64Url(signer.sign(TEST_PRIVATE_KEY));
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function makeTestFirebaseJwt(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const projectId = FIREBASE_WEB_CONFIG.projectId;
  return signTestRs256Jwt({
    iss: `https://securetoken.google.com/${projectId}`,
    aud: projectId,
    sub: "uid-owner-1",
    email: "abdelhakmharzi@gmail.com",
    email_verified: true,
    name: "Abdelhak",
    auth_time: now - 30,
    iat: now - 30,
    exp: now + 3600,
    firebase: { sign_in_provider: "google.com" },
    ...overrides
  });
}

function makeTestGitHubOidcJwt(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const repository = overrides.repository || "Weblocalis/task-archive";
  return signTestRs256Jwt({
    iss: "https://token.actions.githubusercontent.com",
    aud: "https://local",
    sub: `repo:${repository}:ref:refs/heads/main`,
    repository,
    actor: "Weblocalis",
    workflow: "Mission Radar Collector",
    ref: "refs/heads/main",
    iat: now - 10,
    nbf: now - 10,
    exp: now + 600,
    ...overrides
  });
}

function makeUserHeaders(extra = {}, jwtOverrides = {}) {
  return {
    authorization: `Bearer ${makeTestFirebaseJwt(jwtOverrides)}`,
    ...extra
  };
}

function makeOidcHeaders(extra = {}, jwtOverrides = {}) {
  return {
    authorization: `Bearer ${makeTestGitHubOidcJwt(jwtOverrides)}`,
    ...extra
  };
}

function makeInMemoryEnv() {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(path.resolve("cloud/migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.resolve("cloud/migrations", file), "utf8"));
  }
  const wrapper = {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...p) { params = p; return stmt; },
        async run() { return { success: true, meta: db.prepare(sql).run(...params) }; },
        async first(col) {
          const row = db.prepare(sql).get(...params);
          if (!row) return null;
          return col ? (row[col] ?? null) : row;
        },
        async all() {
          const results = db.prepare(sql).all(...params);
          return { results: Array.isArray(results) ? results : [] };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) if (s) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql) { return db.exec(sql); }
  };
  return {
    DB: wrapper,
    ALLOWED_USER_EMAIL: "abdelhakmharzi@gmail.com",
    GITHUB_REPOSITORY: "Weblocalis/task-archive",
    FIREBASE_PROJECT_ID: FIREBASE_WEB_CONFIG.projectId,
    HOME_POSTCODE: "45000"
  };
}

test("itinerary #1: chains two successive missions across two cities (Dompierre → Saint-Palais)", async () => {
  const interventions = [
    { id: "m1", title: "Montage IKEA", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 120, amountEUR: 90, status: "acceptée" },
    { id: "m2", title: "Montage armoire", ...SAINT_PALAIS, date: "2026-12-31", startTime: "10:00", durationMinutes: 120, amountEUR: 110, status: "acceptée" }
  ];
  const res = await computeItinerary(interventions, DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  assert.equal(res.steps.length, 2);
  assert.equal(res.steps[0].origin, null);
  assert.equal(res.steps[1].origin.type, "mission");
  assert.equal(res.steps[1].origin.interventionId, "m1");
  assert.ok(res.steps[1].leg.distanceKm > 60 && res.steps[1].leg.distanceKm < 100);
  assert.equal(res.legs.length, 1);
});

test("nomadic itinerary: current parking point overrides stale completed history for first upcoming mission", async () => {
  const settings = {
    ...DEFAULT_ITINERARY_SETTINGS,
    startAddress: ROCHEFORT.address,
    startPostcode: ROCHEFORT.postcode,
    startCity: ROCHEFORT.city,
    startLatitude: ROCHEFORT.latitude,
    startLongitude: ROCHEFORT.longitude
  };
  const interventions = [
    { id: "done-old", title: "Mission terminée", ...DOMPIERRE, date: "2026-12-23", startTime: "09:00", durationMinutes: 120, amountEUR: 80, status: "terminée" },
    { id: "next-a", title: "Prochaine mission", ...SAINT_PALAIS, date: "2026-12-24", startTime: "09:00", durationMinutes: 120, amountEUR: 90, status: "acceptée" },
    { id: "next-b", title: "Mission suivante", ...DOMPIERRE, date: "2026-12-25", startTime: "10:00", durationMinutes: 120, amountEUR: 100, status: "acceptée" }
  ];
  const res = await computeItinerary(interventions, settings, baseCloudSettings, makeMockRouter());
  assert.equal(res.steps.find((step) => step.id === "next-a").origin.type, "manual");
  assert.equal(res.steps.find((step) => step.id === "next-a").origin.shortLabel, "Rochefort 17300");
  assert.equal(res.steps.find((step) => step.id === "next-b").origin.interventionId, "next-a");
});

test("candidate evaluation: current parking point takes priority over completed history", async () => {
  const settings = {
    ...DEFAULT_ITINERARY_SETTINGS,
    startAddress: ROCHEFORT.address,
    startPostcode: ROCHEFORT.postcode,
    startCity: ROCHEFORT.city,
    startLatitude: ROCHEFORT.latitude,
    startLongitude: ROCHEFORT.longitude
  };
  const itinerary = await computeItinerary([
    { id: "done-old-candidate", title: "Mission terminée", ...DOMPIERRE, date: "2026-12-23", startTime: "09:00", durationMinutes: 120, amountEUR: 80, status: "terminée" }
  ], settings, baseCloudSettings, makeMockRouter());

  const calls = [];
  const router = async (from, to) => {
    calls.push({ from, to });
    return makeMockRouter()(from, to);
  };
  const result = await evaluateCandidateInsertion({
    taskId: "candidate-current-anchor",
    title: "Mission candidate",
    ...SAINT_PALAIS,
    scheduledAt: "2026-12-24T11:00:00",
    durationHours: 1,
    amountEUR: 80
  }, itinerary, baseCloudSettings, router);

  assert.equal(result.compatible, true);
  assert.equal(calls[0].from.latitude, ROCHEFORT.latitude);
  assert.equal(calls[0].from.longitude, ROCHEFORT.longitude);
});

test("itinerary #2: chains three missions across multiple days without ever returning home", async () => {
  const settings = { ...DEFAULT_ITINERARY_SETTINGS, startAddress: ORLEANS.address, startPostcode: ORLEANS.postcode, startCity: ORLEANS.city, startLatitude: ORLEANS.latitude, startLongitude: ORLEANS.longitude };
  const interventions = [
    { id: "d1", title: "Étape 1", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 90, amountEUR: 80, status: "acceptée" },
    { id: "d2", title: "Étape 2", ...ROCHEFORT, date: "2026-12-31", startTime: "10:00", durationMinutes: 90, amountEUR: 85, status: "acceptée" },
    { id: "d3", title: "Étape 3", ...SAINT_PALAIS, date: "2027-01-01", startTime: "14:00", durationMinutes: 120, amountEUR: 100, status: "acceptée" }
  ];
  const res = await computeItinerary(interventions, settings, baseCloudSettings, makeMockRouter());
  assert.equal(res.steps[0].origin.type, "manual");
  assert.equal(res.steps[1].origin.interventionId, "d1");
  assert.equal(res.steps[2].origin.interventionId, "d2");
  assert.notEqual(res.steps[2].origin.type, "manual");
  assert.equal(res.legs.length, 3);
});

test("itinerary #3: flags missing GPS coordinates cleanly", async () => {
  const res = await computeItinerary(
    [{ id: "nc", title: "Sans GPS", address: "rue inconnue", postcode: "", city: "", latitude: null, longitude: null, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 50, status: "acceptée" }],
    DEFAULT_ITINERARY_SETTINGS,
    baseCloudSettings,
    makeMockRouter()
  );
  assert.ok(res.steps[0].alerts.some((a) => a.code === "missing-coords"));
  assert.equal(res.steps[0].leg, null);
  assert.equal(res.summary.missingDataCount, 1);
});

test("itinerary #4: flags missing duration cleanly", async () => {
  const res = await computeItinerary(
    [{ id: "nd", title: "Sans durée", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: null, amountEUR: 50, status: "acceptée" }],
    DEFAULT_ITINERARY_SETTINGS,
    baseCloudSettings,
    makeMockRouter()
  );
  assert.ok(res.steps[0].alerts.some((a) => a.code === "missing-duration"));
  assert.equal(res.steps[0].endTime, null);
  assert.equal(res.steps[0].netEUR, null);
  assert.equal(res.summary.missingDataCount, 1);
});

test("itinerary #5: detects overlapping times and incompatible travel", async () => {
  const overlapRes = await computeItinerary([
    { id: "o1", title: "Matin", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 180, amountEUR: 100, status: "acceptée" },
    { id: "o2", title: "Chevauchement", ...SAINT_PALAIS, date: "2026-12-30", startTime: "11:00", durationMinutes: 60, amountEUR: 60, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  assert.ok(overlapRes.steps[1].alerts.some((a) => a.code === "time-overlap"));
  assert.equal(overlapRes.steps[1].planningState, "conflict");
  assert.equal(overlapRes.summary.conflictCount, 1);

  const travelRes = await computeItinerary([
    { id: "t1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 60, status: "acceptée" },
    { id: "t2", title: "Saint-Palais trop tôt", ...SAINT_PALAIS, date: "2026-12-30", startTime: "10:30", durationMinutes: 60, amountEUR: 60, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  assert.ok(travelRes.steps[1].alerts.some((a) => a.code === "incompatible-travel"));
  assert.equal(travelRes.steps[1].planningState, "conflict");
});

test("candidate evaluation: route savings reduce marginal cost and added time", async () => {
  const interventions = [
    { id: "prev-saving", title: "Étape précédente", ...DOMPIERRE, date: "2026-12-24", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" },
    { id: "next-saving", title: "Étape suivante", ...ROCHEFORT, date: "2026-12-24", startTime: "13:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" }
  ];
  const itinerary = await computeItinerary(interventions, DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  const routeLegFn = async (from, to) => {
    const isPrev = from.latitude === DOMPIERRE.latitude && to.latitude === SAINT_PALAIS.latitude;
    const isOut = from.latitude === SAINT_PALAIS.latitude && to.latitude === ROCHEFORT.latitude;
    return {
      distanceKm: isPrev || isOut ? 10 : 30,
      durationMinutes: isPrev || isOut ? 20 : 60,
      provider: "osrm",
      source: "live",
      estimated: false,
      routingError: false,
      routingStatus: "ok",
      geometry: { type: "LineString", coordinates: [[from.longitude, from.latitude], [to.longitude, to.latitude]] }
    };
  };
  const result = await evaluateCandidateInsertion({
    taskId: "candidate-saving",
    title: "Mission sur le trajet",
    ...SAINT_PALAIS,
    scheduledAt: "2026-12-24T11:00:00",
    durationHours: 1,
    amountEUR: 80
  }, itinerary, baseCloudSettings, routeLegFn);

  assert.equal(result.deltaDistanceKm, -10);
  assert.equal(result.deltaTravelMinutes, -20);
  assert.equal(result.deltaTravelCostEUR, -2.94);
  assert.equal(result.marginalNetEUR, 65.98);
  assert.equal(result.marginalHourlyEUR, 98.97);
  assert.equal(result.compatible, true);
});

test("itinerary #6: evaluates candidate inserted between two accepted missions", async () => {
  const itinerary = await computeItinerary([
    { id: "a1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "08:00", durationMinutes: 60, amountEUR: 70, status: "acceptée" },
    { id: "a2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-30", startTime: "16:00", durationMinutes: 60, amountEUR: 90, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  const ev = await evaluateCandidateInsertion(
    { taskId: "cand-rf", title: "Mission Rochefort", ...ROCHEFORT, scheduledAt: "2026-12-30T11:30:00", durationHours: 1.5, amountEUR: 80 },
    itinerary,
    baseCloudSettings,
    makeMockRouter()
  );
  assert.equal(ev.prevStep.id, "a1");
  assert.equal(ev.nextStep.id, "a2");
  assert.ok(ev.legIn && ev.legOut);
  assert.ok(Number.isFinite(ev.deltaDistanceKm));
  assert.equal(ev.compatible, true);
  // Accepted itinerary untouched
  assert.equal(itinerary.steps.length, 2);
});

test("itinerary #7: flags candidate improving profitability by grouping", async () => {
  const itinerary = await computeItinerary([
    { id: "g1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "08:00", durationMinutes: 60, amountEUR: 70, status: "acceptée" },
    { id: "g2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-30", startTime: "16:00", durationMinutes: 60, amountEUR: 90, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  const ev = await evaluateCandidateInsertion(
    { taskId: "cand-grp", title: "Meuble Rochefort", ...ROCHEFORT, scheduledAt: "2026-12-30T11:30:00", durationHours: 2, amountEUR: 95, effectiveHourlyEUR: 10 },
    itinerary,
    baseCloudSettings,
    makeMockRouter()
  );
  assert.equal(ev.verdict, "Rentabilité améliorée par regroupement");
});

test("itinerary #8: flags candidate causing risk of delay", async () => {
  const itinerary = await computeItinerary([
    { id: "r1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 70, status: "acceptée" },
    { id: "r2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-30", startTime: "13:00", durationMinutes: 60, amountEUR: 90, status: "acceptée" }
  ], { ...DEFAULT_ITINERARY_SETTINGS, safetyMarginMinutes: 25 }, baseCloudSettings, makeMockRouter((from, to) => {
    // Make legIn = 20min and legOut = 50min so buffer is tight (< 25min margin) without conflict
    if (Math.abs(from.latitude - DOMPIERRE.latitude) < 0.01 && Math.abs(to.latitude - ROCHEFORT.latitude) < 0.01) {
      return { distanceKm: 30, durationMinutes: 20, provider: "osrm", source: "live", estimated: false, warning: null };
    }
    if (Math.abs(from.latitude - ROCHEFORT.latitude) < 0.01 && Math.abs(to.latitude - SAINT_PALAIS.latitude) < 0.01) {
      return { distanceKm: 45, durationMinutes: 50, provider: "osrm", source: "live", estimated: false, warning: null };
    }
    return { distanceKm: 75, durationMinutes: 70, provider: "osrm", source: "live", estimated: false, warning: null };
  }));
  const ev = await evaluateCandidateInsertion(
    { taskId: "cand-risk", title: "Juste à temps", ...ROCHEFORT, scheduledAt: "2026-12-30T10:30:00", durationHours: 1.5, amountEUR: 90 },
    itinerary,
    baseCloudSettings,
    makeMockRouter((from, to) => {
      if (Math.abs(from.latitude - DOMPIERRE.latitude) < 0.01 && Math.abs(to.latitude - ROCHEFORT.latitude) < 0.01) {
        return { distanceKm: 30, durationMinutes: 20, provider: "osrm", source: "live", estimated: false, warning: null };
      }
      if (Math.abs(from.latitude - ROCHEFORT.latitude) < 0.01 && Math.abs(to.latitude - SAINT_PALAIS.latitude) < 0.01) {
        return { distanceKm: 45, durationMinutes: 50, provider: "osrm", source: "live", estimated: false, warning: null };
      }
      return { distanceKm: 75, durationMinutes: 70, provider: "osrm", source: "live", estimated: false, warning: null };
    })
  );
  assert.equal(ev.verdict, "Risque de retard");
  assert.ok(ev.nextImpactAlert);
});

test("itinerary #9: ignores cancelled missions as origin, conflict, and totals", async () => {
  const res = await computeItinerary([
    { id: "c1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 70, status: "acceptée" },
    { id: "cx", title: "Annulée chevauchante", ...DAX, date: "2026-12-30", startTime: "09:30", durationMinutes: 120, amountEUR: 500, status: "annulée" },
    { id: "c2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-31", startTime: "10:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  assert.equal(res.steps.length, 2);
  assert.equal(res.cancelled.length, 1);
  assert.equal(res.steps[1].origin.interventionId, "c1");
  assert.equal(res.summary.conflictCount, 0);
  assert.equal(res.summary.totalGrossEUR, 150);
  assert.equal(res.summary.cancelledCount, 1);
});

test("itinerary #10 & #11: updating address or date/time via worker API recalculates legs & order", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("router.project-osrm.org")) {
      return new Response(JSON.stringify({ routes: [{ distance: 81400, duration: 4620 }] }), { status: 200 });
    }
    throw new Error("unexpected fetch " + url);
  };
  try {
    const r1 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Mission 1", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 90, amountEUR: 90, status: "acceptée" })
    }), env);
    assert.equal(r1.status, 201);
    const d1 = await r1.json();

    const r2 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Mission 2", ...SAINT_PALAIS, date: "2026-12-31", startTime: "10:00", durationMinutes: 90, amountEUR: 100, status: "acceptée" })
    }), env);
    assert.equal(r2.status, 201);
    const d2 = await r2.json();
    assert.equal(d2.itinerary.steps[1].origin.interventionId, d1.id);

    // #10: update address of Mission 1 -> Mission 2 origin remains d1 but label changes
    const updAddr = await worker.fetch(new Request(`https://local/api/itinerary/interventions/${d1.id}`, {
      method: "PUT", headers: auth,
      body: JSON.stringify({ ...ROCHEFORT })
    }), env);
    assert.equal(updAddr.status, 200);
    const da = await updAddr.json();
    assert.ok(da.itinerary.steps[1].origin.label.includes("Rochefort"));

    // #11: move Mission 2 BEFORE Mission 1 -> timeline reorders and legs swap
    const updTime = await worker.fetch(new Request(`https://local/api/itinerary/interventions/${d2.id}`, {
      method: "PUT", headers: auth,
      body: JSON.stringify({ date: "2026-12-29", startTime: "08:00" })
    }), env);
    assert.equal(updTime.status, 200);
    const dt = await updTime.json();
    assert.equal(dt.itinerary.steps[0].id, d2.id);
    assert.equal(dt.itinerary.steps[1].id, d1.id);
    assert.equal(dt.itinerary.steps[1].origin.interventionId, d2.id);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("itinerary #12: empty planning keeps manual fallback starting point cleanly", async () => {
  const settings = { ...DEFAULT_ITINERARY_SETTINGS, startAddress: ORLEANS.address, startPostcode: ORLEANS.postcode, startCity: ORLEANS.city, startLatitude: ORLEANS.latitude, startLongitude: ORLEANS.longitude };
  const res = await computeItinerary([], settings, baseCloudSettings, makeMockRouter());
  assert.equal(res.steps.length, 0);
  assert.equal(res.legs.length, 0);
  assert.equal(res.summary.activeCount, 0);
  assert.equal(res.summary.totalNetEUR, null);
  assert.equal(res.settings.startCity, "Orléans");
});

test("itinerary #13: preserves out-of-radius missions during candidate evaluation", async () => {
  const itinerary = await computeItinerary([
    { id: "lr1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());
  const ev = await evaluateCandidateInsertion(
    { taskId: "far-dax", title: "Montage Dax (hors rayon)", ...DAX, scheduledAt: "2026-12-31T10:00:00", durationHours: 3, amountEUR: 260, rankLabel: "Hors rayon" },
    itinerary,
    baseCloudSettings,
    makeMockRouter()
  );
  assert.equal(ev.rankLabel, "Hors rayon");
  assert.equal(ev.compatible, true);
  assert.notEqual(ev.verdict, "Données insuffisantes");
});

test("itinerary #14: enforces auth (401) and keeps steps, legs, and summary coherent", async () => {
  const env = makeInMemoryEnv();
  const unauth = await worker.fetch(new Request("https://local/api/itinerary"), env);
  assert.equal(unauth.status, 401);

  const wrongTok = await worker.fetch(new Request("https://local/api/itinerary", {
    headers: { authorization: "Bearer wrong" }
  }), env);
  assert.equal(wrongTok.status, 401);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ routes: [{ distance: 80000, duration: 4800 }] }), { status: 200 });
  try {
    const auth = makeUserHeaders({ "content-type": "application/json" });
    await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "A", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" })
    }), env);
    const created2 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "B", ...SAINT_PALAIS, date: "2026-12-31", startTime: "10:00", durationMinutes: 120, amountEUR: 120, status: "acceptée" })
    }), env)).json();

    const full = await (await worker.fetch(new Request("https://local/api/itinerary", { headers: auth }), env)).json();
    assert.equal(full.steps.length, 2);
    assert.equal(full.legs.length, 1);
    assert.equal(full.summary.activeCount, 2);
    assert.equal(full.summary.totalDistanceKm, full.legs[0].distanceKm);
    assert.equal(full.summary.totalTravelMinutes, full.legs[0].durationMinutes);
    assert.equal(full.summary.totalGrossEUR, 200);
    const sumNet = Math.round(full.steps.reduce((acc, s) => acc + (s.netEUR ?? 0), 0) * 100) / 100;
    assert.equal(full.summary.totalNetEUR, sumNet);

    const del = await worker.fetch(new Request(`https://local/api/itinerary/interventions/${created2.id}`, { method: "DELETE", headers: auth }), env);
    assert.equal(del.status, 200);
    const after = await del.json();
    assert.equal(after.itinerary.steps.length, 1);
    assert.equal(after.itinerary.legs.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("simplified address: normalizes abbreviations, curly apostrophes, accents, and extracts postcode", () => {
  const r1 = normalizeFrenchAddressQuery("7 Av. Edith Piaf, Saint-Palais-sur-Mer, 17420");
  assert.equal(r1.query, "7 Avenue Edith Piaf Saint-Palais-sur-Mer 17420");
  assert.equal(r1.postcode, "17420");

  const r2 = normalizeFrenchAddressQuery("12 Bd. Jean Jaurès, Orléans, 45000");
  assert.equal(r2.query, "12 Boulevard Jean Jaurès Orléans 45000");
  assert.equal(r2.postcode, "45000");

  const r3 = normalizeFrenchAddressQuery("1 Rue de l’Église, Paris, 75015");
  assert.equal(r3.query, "1 Rue de l'Église Paris 75015");
  assert.equal(r3.postcode, "75015");

  const r4 = normalizeFrenchAddressQuery("1 Rue de la Gare");
  assert.equal(r4.postcode, "");
});

test("simplified address: detects unambiguous vs ambiguous geocoding results", () => {
  assert.equal(isUnambiguousGeocode([{ score: 0.83 }]), true);
  assert.equal(isUnambiguousGeocode([{ score: 0.83 }, { score: 0.61 }]), true);
  assert.equal(isUnambiguousGeocode([{ score: 0.98 }, { score: 0.98 }]), false);
  assert.equal(isUnambiguousGeocode([{ score: 0.59 }]), false);
  assert.equal(isUnambiguousGeocode([]), false);
});

test("simplified form API: saves Valérie with pasted full address, handles accents, and refuses to mark ambiguous address as verified", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("router.project-osrm.org")) {
      return new Response(JSON.stringify({ routes: [{ distance: 81400, duration: 4620 }] }), { status: 200 });
    }
    if (s.includes("api-adresse.data.gouv.fr")) {
      if (s.includes("Alouettes") || s.toLowerCase().includes("alouettes")) {
        return new Response(JSON.stringify({
          features: [{ geometry: { coordinates: [-1.058804, 46.186806] }, properties: { label: "1 Rue des Alouettes 17139 Dompierre-sur-Mer", name: "1 Rue des Alouettes", postcode: "17139", city: "Dompierre-sur-Mer", score: 0.82, type: "housenumber" } }]
        }), { status: 200 });
      }
      if (s.includes("Edith") && s.includes("Avenue")) {
        return new Response(JSON.stringify({
          features: [{ geometry: { coordinates: [-1.085604, 45.653858] }, properties: { label: "7 Avenue Edith Piaf 17420 Saint-Palais-sur-Mer", name: "7 Avenue Edith Piaf", postcode: "17420", city: "Saint-Palais-sur-Mer", score: 0.83, type: "housenumber" } }]
        }), { status: 200 });
      }
      if (decodeURIComponent(s).includes("Église")) {
        return new Response(JSON.stringify({
          features: [
            { geometry: { coordinates: [2.288, 48.842] }, properties: { label: "1 Rue de l'Église 75015 Paris", name: "1 Rue de l'Église", postcode: "75015", city: "Paris", score: 0.83, type: "housenumber" } },
            { geometry: { coordinates: [2.289, 48.843] }, properties: { label: "1 Impasse de l'Église 75015 Paris", name: "1 Impasse de l'Église", postcode: "75015", city: "Paris", score: 0.61, type: "housenumber" } }
          ]
        }), { status: 200 });
      }
      if (s.includes("Gare")) {
        return new Response(JSON.stringify({
          features: [
            { geometry: { coordinates: [55.489, -20.893] }, properties: { label: "1 Rue de la Gare 97490 Saint-Denis", postcode: "97490", city: "Saint-Denis", score: 0.98 } },
            { geometry: { coordinates: [-0.46, 46.321] }, properties: { label: "1 Rue de la Gare 79000 Niort", postcode: "79000", city: "Niort", score: 0.98 } }
          ]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ features: [] }), { status: 200 });
    }
    throw new Error("unexpected fetch: " + s);
  };

  try {
    // 1. Add first mission with lowercase full address (no separate city/postcode)
    const r1 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Marc", address: "1 rue des alouettes, Dompierre sur mer, 17139", date: "2026-12-30", startTime: "10:00" })
    }), env);
    assert.equal(r1.status, 201);
    const d1 = await r1.json();
    assert.equal(d1.intervention.postcode, "17139");
    assert.equal(d1.intervention.city, "Dompierre-sur-Mer");
    assert.equal(d1.intervention.geocodeVerified, true);

    // 2. Add Valérie with abbreviated full address ("7 Av. Edith Piaf...")
    const r2 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Valérie", address: "7 Av. Edith Piaf, Saint-Palais-sur-Mer, 17420", date: "2026-12-31", startTime: "09:00" })
    }), env);
    assert.equal(r2.status, 201);
    const d2 = await r2.json();
    assert.equal(d2.intervention.title, "Valérie");
    assert.equal(d2.intervention.postcode, "17420");
    assert.equal(d2.intervention.city, "Saint-Palais-sur-Mer");
    assert.equal(d2.intervention.geocodeVerified, true);
    // Integrated into itinerary with previous mission as origin
    const step2 = d2.itinerary.steps[1];
    assert.equal(step2.title, "Valérie");
    assert.equal(step2.origin.interventionId, d1.id);
    assert.equal(step2.leg.distanceKm, 81.4);
    assert.equal(step2.leg.durationMinutes, 77);
    assert.ok(step2.recommendedDepartureTime);

    // 3. Accented address with curly apostrophe
    const r3 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Claire", address: "1 Rue de l’Église, Paris, 75015", date: "2027-01-02", startTime: "14:00" })
    }), env);
    assert.equal(r3.status, 201);
    const d3 = await r3.json();
    assert.equal(d3.intervention.city, "Paris");
    assert.equal(d3.intervention.geocodeVerified, true);

    // 4. Ambiguous address must NOT be marked verified or assigned random coords
    const r4 = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "Ambigu", address: "1 Rue de la Gare", date: "2027-01-03", startTime: "10:00" })
    }), env);
    assert.equal(r4.status, 201);
    const d4 = await r4.json();
    assert.equal(d4.intervention.geocodeVerified, false);
    assert.equal(d4.intervention.latitude, null);
    assert.equal(d4.intervention.longitude, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: normalizeRouteGeometry validates LineString, rounds to 5 decimals, and rejects invalid input", () => {
  assert.equal(normalizeRouteGeometry(null), null);
  assert.equal(normalizeRouteGeometry({ type: "Point", coordinates: [1, 2] }), null);
  assert.equal(normalizeRouteGeometry({ type: "LineString", coordinates: [[1, 2]] }), null);
  assert.equal(normalizeRouteGeometry({ type: "LineString", coordinates: [[999, 45], [1, 45]] }), null);
  const clean = normalizeRouteGeometry({
    type: "LineString",
    coordinates: [
      [-1.0588041, 46.1868061],
      [-1.0588042, 46.1868062], // duplicate after 5-decimal rounding
      [-1.0123456, 46.0123456],
      [-1.0856041, 45.6538581]
    ]
  });
  assert.equal(clean.type, "LineString");
  assert.equal(clean.coordinates.length, 3);
  assert.deepEqual(clean.coordinates[0], [-1.0588, 46.18681]);
  assert.deepEqual(clean.coordinates[1], [-1.01235, 46.01235]);
});

test("gps map: fetchOsrmRoute sends User-Agent, requests full GeoJSON road geometry, and returns non-straight-line coordinates", async () => {
  const origFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders = {};
  const roadCoords = [
    [-1.0588, 46.18681],
    [-1.0311, 46.0902],
    [-0.9616, 45.9367],
    [-1.0225, 45.7812],
    [-1.0856, 45.65386]
  ];
  globalThis.fetch = async (url, init = {}) => {
    capturedUrl = String(url);
    capturedHeaders = init.headers || {};
    return new Response(JSON.stringify({
      code: "Ok",
      routes: [{ distance: 81420, duration: 4620, geometry: { type: "LineString", coordinates: roadCoords } }]
    }), { status: 200 });
  };
  try {
    const leg = await fetchOsrmRoute(DOMPIERRE, SAINT_PALAIS);
    assert.ok(capturedUrl.includes("overview=full"), "must request overview=full");
    assert.ok(capturedUrl.includes("geometries=geojson"), "must request geometries=geojson");
    assert.ok(capturedHeaders["user-agent"] && capturedHeaders["user-agent"].includes("MissionRadar"), "must send descriptive User-Agent");
    assert.equal(leg.distanceKm, 81.4);
    assert.equal(leg.durationMinutes, 77);
    assert.equal(leg.estimated, false);
    assert.equal(leg.routingError, false);
    assert.equal(leg.routingStatus, "ok");
    assert.equal(leg.warning, null);
    assert.equal(leg.geometry.type, "LineString");
    assert.equal(leg.geometry.coordinates.length, 5);
    assert.deepEqual(leg.geometry.coordinates[2], [-0.9616, 45.9367]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: getRouteLeg stores and retrieves geometry_json in D1, upgrades legacy rows, and retries missing_geometry", async () => {
  const env = makeInMemoryEnv();
  // Simulate pre-GPS route_cache without geometry_json / routing_status / error_message columns
  await env.DB.exec("DROP TABLE route_cache");
  await env.DB.exec(
    "CREATE TABLE route_cache (cache_key TEXT PRIMARY KEY, provider TEXT NOT NULL, distance_km REAL NOT NULL, duration_minutes REAL NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL)"
  );
  const legacyKey = `osrm:${DOMPIERRE.latitude.toFixed(4)},${DOMPIERRE.longitude.toFixed(4)}->${SAINT_PALAIS.latitude.toFixed(4)},${SAINT_PALAIS.longitude.toFixed(4)}`;
  await env.DB.prepare(
    "INSERT INTO route_cache (cache_key, provider, distance_km, duration_minutes, source, created_at) VALUES (?, 'osrm', 81.4, 77, 'live', ?)"
  ).bind(legacyKey, new Date().toISOString()).run();

  // Calling ensureItinerarySchema twice must be idempotent
  await ensureItinerarySchema(env);
  await ensureItinerarySchema(env);

  let osrmCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    osrmCalls += 1;
    return new Response(JSON.stringify({
      code: "Ok",
      routes: [{
        distance: 80423,
        duration: 4522,
        geometry: { type: "LineString", coordinates: [[-1.0588, 46.18681], [-0.9616, 45.9367], [-1.0856, 45.65386]] }
      }]
    }), { status: 200 });
  };
  try {
    // 1st call upgrades legacy row lacking geometry_json -> 1 OSRM call
    const first = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env });
    assert.equal(osrmCalls, 1);
    assert.equal(first.geometry.coordinates.length, 3);
    assert.equal(first.distanceKm, 80.4);
    assert.equal(first.routingStatus, "ok");

    // Verify D1 row actually persisted geometry_json and routing_status = 'ok'
    const stored = await env.DB.prepare("SELECT geometry_json, routing_status, distance_km FROM route_cache WHERE cache_key = ?").bind(legacyKey).first();
    assert.equal(stored.routing_status, "ok");
    assert.equal(Number(stored.distance_km), 80.4);
    assert.ok(stored.geometry_json && JSON.parse(stored.geometry_json).coordinates.length === 3);

    // 2nd call without memCache hits D1 route_cache with geometry -> 0 extra OSRM calls
    const second = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env });
    assert.equal(osrmCalls, 1);
    assert.equal(second.source, "cache");
    assert.equal(second.cached, true);
    assert.equal(second.geometry.coordinates.length, 3);

    // Cache with metrics but missing_geometry MUST NOT be treated as complete and triggers OSRM refresh
    await env.DB.prepare(
      "UPDATE route_cache SET geometry_json = NULL, routing_status = 'missing_geometry' WHERE cache_key = ?"
    ).bind(legacyKey).run();
    const third = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env });
    assert.equal(osrmCalls, 2);
    assert.equal(third.routingStatus, "ok");
    assert.equal(third.geometry.coordinates.length, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: OSRM primary failure falls back to secondary endpoint, and expired error cache recovers automatically", async () => {
  const env = { ...makeInMemoryEnv(), ROUTING_FALLBACK_URL: "https://fallback.example.test", ESTIMATE_RETRY_COOLDOWN_MS: 30000 };
  const origFetch = globalThis.fetch;
  let phase = "primary_down_fallback_ok";
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    const s = String(url);
    seenUrls.push(s);
    if (phase === "primary_down_fallback_ok") {
      if (s.includes("router.project-osrm.org")) return new Response("Rate Limited", { status: 429 });
      if (s.includes("fallback.example.test")) {
        return new Response(JSON.stringify({
          code: "Ok",
          routes: [{ distance: 80400, duration: 4500, geometry: { type: "LineString", coordinates: [[-1.0588, 46.18681], [-0.98, 45.9], [-1.0856, 45.65386]] } }]
        }), { status: 200 });
      }
    }
    if (phase === "all_down") {
      return new Response("Service Unavailable", { status: 503 });
    }
    return new Response(JSON.stringify({
      code: "Ok",
      routes: [{ distance: 80500, duration: 4510, geometry: { type: "LineString", coordinates: [[-1.0588, 46.18681], [-0.98, 45.9], [-1.0856, 45.65386]] } }]
    }), { status: 200 });
  };

  try {
    // 1. Primary 429 -> automatic controlled fallback succeeds
    const recovered = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env });
    assert.equal(recovered.routingError, false);
    assert.equal(recovered.routingStatus, "ok");
    assert.equal(recovered.geometry.coordinates.length, 3);
    assert.ok(seenUrls.some((u) => u.includes("fallback.example.test")));

    // 2. Both down with forceRefresh -> returns explicit error & stores estimate, NOT blocking once cooldown elapsed
    phase = "all_down";
    const failed = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env, costSettings: baseCloudSettings, forceRefresh: true });
    assert.equal(failed.estimated, true);
    assert.equal(failed.routingError, true);
    assert.equal(failed.routingStatus, "error");
    assert.equal(failed.geometry, null);
    assert.ok(failed.warning && failed.warning.includes("OSRM indisponible"));

    // Simulate expired error row (> 30s old) -> next load retries OSRM and succeeds cleanly
    const key = `osrm:${DOMPIERRE.latitude.toFixed(4)},${DOMPIERRE.longitude.toFixed(4)}->${SAINT_PALAIS.latitude.toFixed(4)},${SAINT_PALAIS.longitude.toFixed(4)}`;
    await env.DB.prepare("UPDATE route_cache SET created_at = ? WHERE cache_key = ?")
      .bind(new Date(Date.now() - 60000).toISOString(), key).run();
    phase = "all_ok";
    const healed = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env, costSettings: baseCloudSettings });
    assert.equal(healed.routingError, false);
    assert.equal(healed.routingStatus, "ok");
    assert.equal(healed.geometry.coordinates.length, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: handles invalid HTTP/JSON responses, AbortController timeout, and invalid GeoJSON geometry cleanly", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Invalid non-JSON response (e.g. HTML proxy error on 200/502)
    globalThis.fetch = async () => new Response("<html>Bad Gateway</html>", { status: 200 });
    const badJsonLeg = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, { env: { ROUTING_FALLBACK_URL: "none" }, costSettings: baseCloudSettings });
    assert.equal(badJsonLeg.routingError, true);
    assert.equal(badJsonLeg.geometry, null);
    assert.ok(badJsonLeg.warning.includes("JSON"));

    // 2. Timeout using AbortController
    globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
      if (init.signal) {
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }
    });
    const timedOutLeg = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, {
      env: { ROUTING_TIMEOUT_MS: 25, ROUTING_FALLBACK_URL: "none" },
      costSettings: baseCloudSettings
    });
    assert.equal(timedOutLeg.routingError, true);
    assert.equal(timedOutLeg.geometry, null);
    assert.ok(timedOutLeg.warning.includes("Délai OSRM"));

    // 3. Invalid GeoJSON geometry returned with valid distance/duration -> rejected, marked incomplete (missing_geometry)
    globalThis.fetch = async () => new Response(JSON.stringify({
      code: "Ok",
      routes: [{ distance: 80400, duration: 4500, geometry: { type: "Polygon", coordinates: [[[0, 0]]] } }]
    }), { status: 200 });
    const badGeomLeg = await getRouteLeg(DOMPIERRE, SAINT_PALAIS, {
      env: { ROUTING_FALLBACK_URL: "none" },
      costSettings: baseCloudSettings
    });
    assert.equal(badGeomLeg.distanceKm, 80.4);
    assert.equal(badGeomLeg.geometry, null);
    assert.equal(badGeomLeg.routingStatus, "missing_geometry");
    assert.equal(badGeomLeg.routingError, true);
    assert.ok(badGeomLeg.warning && badGeomLeg.warning.includes("géométrie GeoJSON"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: POST /api/itinerary/legs/:id/retry requires auth, retries only target leg, and keeps other legs cached", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  // Unauthenticated must be 401
  const unauth = await worker.fetch(new Request("https://local/api/itinerary/legs/any-id/retry", { method: "POST" }), env);
  assert.equal(unauth.status, 401);

  let mode = "leg2_fails";
  let osrmFetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    osrmFetchCount += 1;
    const s = String(url);
    if (mode === "leg2_fails" && s.includes(ROCHEFORT.latitude.toFixed(5))) {
      return new Response("Down", { status: 503 });
    }
    return new Response(JSON.stringify({
      code: "Ok",
      routes: [{
        distance: 42000,
        duration: 2400,
        geometry: { type: "LineString", coordinates: [[-1.0588, 46.18681], [-1.01, 46.05], [-0.9616, 45.9367]] }
      }]
    }), { status: 200 });
  };

  try {
    const c1 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "A", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, status: "acceptée" })
    }), env)).json();
    const c2 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "B", ...SAINT_PALAIS, date: "2026-12-31", startTime: "09:00", durationMinutes: 60, status: "acceptée" })
    }), env)).json();
    const c3 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ title: "C", ...ROCHEFORT, date: "2027-01-02", startTime: "09:00", durationMinutes: 60, status: "acceptée" })
    }), env)).json();

    assert.equal(c3.itinerary.legs[0].routingStatus, "ok"); // A -> B cached with geometry
    assert.equal(c3.itinerary.legs[1].routingError, true);  // B -> C failed
    assert.equal(c3.itinerary.legs[1].geometry, null);

    // Retry ONLY leg C (c3.id) now that OSRM is back
    mode = "all_ok";
    osrmFetchCount = 0;
    const retryRes = await worker.fetch(new Request(`https://local/api/itinerary/legs/${c3.id}/retry`, {
      method: "POST", headers: auth
    }), env);
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    // Only 1 leg (B -> C) should have queried OSRM; leg A -> B stayed in cache!
    assert.equal(osrmFetchCount, 1);
    assert.equal(retryJson.leg.routingStatus, "ok");
    assert.equal(retryJson.leg.routingError, false);
    assert.equal(retryJson.leg.geometry.coordinates.length, 3);
    assert.equal(retryJson.itinerary.legs[0].source, "cache");
    assert.equal(retryJson.itinerary.steps[0].id, c1.id);
    assert.equal(retryJson.itinerary.steps[1].id, c2.id);
    assert.equal(retryJson.itinerary.steps[2].id, c3.id);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("gps map: computeItinerary preserves chronological legs with geometry and never returns home", async () => {
  const mockGeom = { type: "LineString", coordinates: [[-1.0588, 46.18681], [-0.9616, 45.9367], [-1.0856, 45.65386]] };
  const router = makeMockRouter(() => ({
    distanceKm: 81.4,
    durationMinutes: 77,
    provider: "osrm",
    source: "live",
    estimated: false,
    routingError: false,
    routingStatus: "ok",
    geometry: mockGeom,
    warning: null
  }));
  const res = await computeItinerary([
    { id: "s2", title: "Valérie", ...SAINT_PALAIS, date: "2026-12-31", startTime: "09:00", durationMinutes: 90, status: "acceptée" },
    { id: "s1", title: "Marc", ...DOMPIERRE, date: "2026-12-30", startTime: "10:00", durationMinutes: 90, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, router);

  assert.equal(res.steps[0].id, "s1");
  assert.equal(res.steps[1].id, "s2");
  assert.equal(res.legs.length, 1);
  assert.equal(res.legs[0].fromInterventionId, "s1");
  assert.equal(res.legs[0].toInterventionId, "s2");
  assert.equal(res.legs[0].geometry.coordinates.length, 3);
  assert.equal(res.legs[0].distanceKm, 81.4);
  assert.equal(res.legs[0].durationMinutes, 77);
  assert.equal(res.legs[0].routingError, false);
});

test("gps map: dashboard ships valid JS, no straight-line fallback, retry button, mobile summary panel, and no token leak", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, "inline script must exist");
  // Must parse cleanly in JS engine
  assert.doesNotThrow(() => new Function(m[1]));
  // Must NOT draw straight line fallback using fromLatitude/toLatitude
  assert.ok(!m[1].includes("L.polyline([[leg.fromLatitude"), "must not draw straight line fallback");
  // Must contain real GeoJSON [lon,lat]->[lat,lon] conversion, GPS helpers, and per-leg retry
  assert.ok(m[1].includes("function geoJsonToLatLngs"));
  assert.ok(m[1].includes("function formatGpsKm"));
  assert.ok(m[1].includes("function formatGpsDuration"));
  assert.ok(m[1].includes("window.itinFocusMapStep"));
  assert.ok(m[1].includes("window.itinFocusMapLeg"));
  assert.ok(m[1].includes("window.itinRetryLeg"));
  assert.ok(m[1].includes("/api/itinerary/legs/"));
  assert.ok(m[1].includes("trajet(s) routier(s)"));
  // Must include chronological summary panel, zoom/fit & retry buttons, and honest disclaimer
  assert.ok(DASHBOARD.includes('id="itinMapSummaryList"'));
  assert.ok(DASHBOARD.includes('id="itinMapFitBtn"'));
  assert.ok(DASHBOARD.includes('id="itinMapRetryBtn"'));
  assert.ok(DASHBOARD.includes("Réessayer le tracé"));
  assert.ok(DASHBOARD.includes("Tout voir"));
  assert.ok(DASHBOARD.includes("overflow-wrap: anywhere"));
  assert.ok(DASHBOARD.includes("n’est pas un guidage vocal GPS en temps réel"));
  assert.ok(!DASHBOARD.includes("INGEST_TOKEN"), "dashboard must not mention INGEST_TOKEN");
  assert.ok(!m[1].includes("itineraryToken"), "dashboard must not use itineraryToken");
});

test("alerts: selectQualifyingMissionAlerts filters by nomadic itinerary score + alertMinHourlyEUR and skips seen/excluded", async () => {
  const itinerary = await computeItinerary([
    { id: "a1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 75, status: "acceptée" },
    { id: "a2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-30", startTime: "16:00", durationMinutes: 60, amountEUR: 90, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());

  const scoredMissions = [
    // 1. Existing mission -> skipped
    { taskId: "seen-1", title: "Déjà connue", ...ROCHEFORT, scheduledAt: "2026-12-30T12:00:00", durationHours: 2, amountEUR: 120 },
    // 2. Already notified -> skipped
    { taskId: "notif-1", title: "Déjà notifiée", ...ROCHEFORT, scheduledAt: "2026-12-30T12:00:00", durationHours: 2, amountEUR: 120 },
    // 3. Too low marginal hourly rate (< 25 €/h) -> skipped
    { taskId: "low-1", title: "Faible taux", ...ROCHEFORT, scheduledAt: "2026-12-30T12:00:00", durationHours: 3, amountEUR: 45 },
    // 4. Overlapping schedule -> incompatible -> skipped
    { taskId: "bad-time", title: "Chevauchement", ...ROCHEFORT, scheduledAt: "2026-12-30T09:15:00", durationHours: 1, amountEUR: 100 },
    // 5. Unauthorized department -> skipped
    { taskId: "bad-dept", title: "Hors dépt", ...ROCHEFORT, scheduledAt: "2026-12-30T12:00:00", durationHours: 2, amountEUR: 120, rankLabel: "Département non autorisé" },
    // 6. Qualifying high-value detour -> kept!
    { taskId: "good-1", title: "Montage PAX Rochefort", ...ROCHEFORT, scheduledAt: "2026-12-30T12:00:00", durationHours: 2, amountEUR: 110, url: "https://portal.example/task?taskid=good-1" }
  ];

  const selected = await selectQualifyingMissionAlerts(scoredMissions, itinerary, {
    ...baseCloudSettings,
    alertsEnabled: true,
    alertMinHourlyEUR: 25,
    alertIncludeRisk: false
  }, {
    existingTaskIds: new Set(["seen-1"]),
    alreadyNotifiedIds: new Set(["notif-1"]),
    routeLegFn: makeMockRouter()
  });

  assert.equal(selected.length, 1);
  assert.equal(selected[0].mission.taskId, "good-1");
  assert.ok(selected[0].evaluation.marginalHourlyEUR >= 25);

  const disabled = await selectQualifyingMissionAlerts(scoredMissions, itinerary, {
    ...baseCloudSettings,
    alertsEnabled: false,
    alertMinHourlyEUR: 25
  }, { routeLegFn: makeMockRouter() });
  assert.equal(disabled.length, 0);
});

test("alerts: dispatchAlertNotification formats Telegram HTML and sends Webhook with secret and Google Maps/Waze links", async () => {
  const status = getAlertChannelStatus({
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_CHAT_ID: "999",
    ALERT_WEBHOOK_URL: "https://hook.example.test/notify"
  });
  assert.deepEqual(status, { telegram: true, webhook: true });

  const alertItem = {
    mission: {
      taskId: "t-42",
      title: "Montage & fixation <PAX>",
      postcode: "17300",
      city: "Rochefort",
      latitude: ROCHEFORT.latitude,
      longitude: ROCHEFORT.longitude,
      scheduledAt: "2026-12-30T12:00:00",
      durationHours: 2,
      amountEUR: 110,
      url: "https://portal.example/task?taskid=42"
    },
    evaluation: {
      verdict: "Rentabilité améliorée par regroupement",
      compatible: true,
      date: "2026-12-30",
      startTime: "12:00",
      durationMinutes: 120,
      amountEUR: 110,
      marginalNetEUR: 92.5,
      marginalHourlyEUR: 38.4,
      deltaDistanceKm: 12.4,
      prevStep: { title: "Dompierre" },
      reason: "Regroupement cohérent sur l'axe.",
      latitude: ROCHEFORT.latitude,
      longitude: ROCHEFORT.longitude
    }
  };

  const tgText = formatTelegramAlertMessage(alertItem);
  assert.ok(tgText.includes("&lt;PAX&gt;"), "escapes HTML in title");
  assert.ok(tgText.includes("https://www.google.com/maps/dir/?api=1&amp;destination="));
  assert.ok(tgText.includes("https://waze.com/ul?ll="));

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {}, body: JSON.parse(init.body) });
    if (String(url).includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  };

  try {
    const res = await dispatchAlertNotification(alertItem, {
      TELEGRAM_BOT_TOKEN: "tg-token",
      TELEGRAM_CHAT_ID: "chat-1",
      ALERT_WEBHOOK_URL: "https://hook.example.test/radar",
      ALERT_WEBHOOK_SECRET: "wh-secret"
    });
    assert.equal(res.sent, true);
    assert.equal(res.channel, "telegram+webhook");
    assert.equal(calls.length, 2);

    const tgCall = calls.find((c) => c.url.includes("api.telegram.org/bottg-token/sendMessage"));
    assert.ok(tgCall);
    assert.equal(tgCall.body.chat_id, "chat-1");
    assert.equal(tgCall.body.parse_mode, "HTML");

    const whCall = calls.find((c) => c.url.includes("hook.example.test/radar"));
    assert.ok(whCall);
    assert.equal(whCall.headers["x-missionradar-secret"], "wh-secret");
    assert.ok(whCall.body.mission.mapsUrl.includes("google.com/maps/dir/"));
    assert.ok(whCall.body.mission.wazeUrl.includes("waze.com/ul?ll="));
    assert.equal(whCall.body.itineraryScore.marginalHourlyEUR, 38.4);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("alerts worker: /api/settings hides secrets, /api/alerts/* require auth, and /api/ingest alerts only once per new mission", async () => {
  const env = {
    ...makeInMemoryEnv(),
    TELEGRAM_BOT_TOKEN: "super-secret-tg-bot",
    TELEGRAM_CHAT_ID: "555111",
    ALERT_WEBHOOK_URL: ""
  };
  const auth = makeUserHeaders({ "content-type": "application/json" });

  // 1. /api/settings requires Google auth and reports channel booleans without exposing secret values
  assert.equal((await worker.fetch(new Request("https://local/api/settings"), env)).status, 401);
  const sRes = await worker.fetch(new Request("https://local/api/settings", { headers: auth }), env);
  assert.equal(sRes.status, 200);
  const sText = await sRes.text();
  assert.ok(!sText.includes("super-secret-tg-bot"));
  assert.ok(!sText.includes("555111"));
  const sJson = JSON.parse(sText);
  assert.deepEqual(sJson.channelsConfigured, { telegram: true, webhook: false });
  assert.equal(sJson.settings.alertsEnabled, true);
  assert.equal(sJson.settings.alertMinHourlyEUR, 25);

  // 2. /api/alerts/test and /api/alerts/history enforce Bearer auth
  assert.equal((await worker.fetch(new Request("https://local/api/alerts/test", { method: "POST" }), env)).status, 401);
  assert.equal((await worker.fetch(new Request("https://local/api/alerts/history"), env)).status, 401);

  let telegramSentCount = 0;
  let telegramFailMode = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("api-adresse.data.gouv.fr")) {
      if (s.includes("17139")) {
        return new Response(JSON.stringify({ features: [{ geometry: { coordinates: [DOMPIERRE.longitude, DOMPIERRE.latitude] }, properties: { score: 0.9 } }] }), { status: 200 });
      }
      if (s.includes("17300")) {
        return new Response(JSON.stringify({ features: [{ geometry: { coordinates: [ROCHEFORT.longitude, ROCHEFORT.latitude] }, properties: { score: 0.9 } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ features: [{ geometry: { coordinates: [ORLEANS.longitude, ORLEANS.latitude] }, properties: { score: 0.9 } }] }), { status: 200 });
    }
    if (s.includes("router.project-osrm.org")) {
      return new Response(JSON.stringify({
        code: "Ok",
        routes: [{ distance: 35000, duration: 2100, geometry: { type: "LineString", coordinates: [[DOMPIERRE.longitude, DOMPIERRE.latitude], [ROCHEFORT.longitude, ROCHEFORT.latitude]] } }]
      }), { status: 200 });
    }
    if (s.includes("api.telegram.org")) {
      if (telegramFailMode) return new Response("Telegram Down", { status: 500 });
      telegramSentCount += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error("unexpected fetch " + s);
  };

  try {
    // Seed an accepted intervention at Dompierre
    await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Client A", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" })
    }), env);

    // 3. Test endpoint sends alert
    const testRes = await worker.fetch(new Request("https://local/api/alerts/test", { method: "POST", headers: auth }), env);
    assert.equal(testRes.status, 200);
    assert.equal(telegramSentCount, 1);

    // 4. First ingest with 1 qualifying new mission triggers 1 alert
    const mPayload = {
      trigger: "scheduled 09:00",
      snapshot: true,
      missions: [
        { taskId: "m-new-good", title: "Montage cuisine Rochefort", postcode: "17300", scheduledAt: "2026-12-30T13:00:00", durationHours: 2, amountEUR: 130, url: "https://portal.example/task?taskid=m-new-good" }
      ]
    };
    const ing1 = await worker.fetch(new Request("https://local/api/ingest", { method: "POST", headers: auth, body: JSON.stringify(mPayload) }), env);
    assert.equal(ing1.status, 200);
    const j1 = await ing1.json();
    assert.equal(j1.alerts.sent, 1);
    assert.equal(telegramSentCount, 2);

    // 5. Re-ingesting the same mission MUST NOT send duplicate alerts
    const ing2 = await worker.fetch(new Request("https://local/api/ingest", { method: "POST", headers: auth, body: JSON.stringify(mPayload) }), env);
    assert.equal(ing2.status, 200);
    const j2 = await ing2.json();
    assert.equal(j2.alerts.sent, 0);
    assert.equal(telegramSentCount, 2);

    // 6. History shows the logged alert
    const hRes = await worker.fetch(new Request("https://local/api/alerts/history", { headers: auth }), env);
    assert.equal(hRes.status, 200);
    const hJson = await hRes.json();
    assert.equal(hJson.alerts.length, 1);
    assert.equal(hJson.alerts[0].task_id, "m-new-good");
    assert.equal(hJson.alerts[0].status, "sent");

    // 7. Telegram error during ingest MUST NOT fail the ingest endpoint
    telegramFailMode = true;
    const ing3 = await worker.fetch(new Request("https://local/api/ingest", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        trigger: "manual",
        snapshot: true,
        missions: [
          ...mPayload.missions,
          { taskId: "m-new-2", title: "Autre montage Rochefort", postcode: "17300", scheduledAt: "2026-12-30T16:30:00", durationHours: 2, amountEUR: 120 }
        ]
      })
    }), env);
    assert.equal(ing3.status, 200);
    const j3 = await ing3.json();
    assert.equal(j3.accepted, 2);
    assert.equal(j3.alerts.sent, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("navigation & alerts dashboard: includes Google Maps + Waze buttons, alert controls, valid JS, and zero window.open", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(!/\bwindow\.open\s*\(/.test(DASHBOARD), "must never call window.open");
  assert.ok(m[1].includes("function buildStepNavUrls"));
  assert.ok(m[1].includes("function renderStepNavButtonsHtml"));
  assert.ok(m[1].includes("https://www.google.com/maps/dir/?api=1&destination="));
  assert.ok(m[1].includes("https://waze.com/ul?ll="));
  assert.ok(DASHBOARD.includes('id="cfg-alertsEnabled"'));
  assert.ok(DASHBOARD.includes('id="cfg-alertMinHourlyEUR"'));
  assert.ok(DASHBOARD.includes('id="cfg-alertIncludeRisk"'));
  assert.ok(DASHBOARD.includes('id="testAlertBtn"'));
  assert.ok(DASHBOARD.includes('id="loadAlertsHistoryBtn"'));
});

test("audit: distinguishes classic Orléans profitability from nomadic marginal profitability without double-counting", async () => {
  // Classic mode from Orléans (45000): Rochefort is ~275 km straight line -> Hors rayon, low/negative net/h
  const classic = computeMissionMetrics(
    { taskId: "rf-audit", title: "Montage cuisine Rochefort", postcode: "17300", amountEUR: 95, durationHours: 2 },
    275,
    baseCloudSettings,
    "17300"
  );
  assert.equal(classic.classicOriginPostcode, "45000");
  assert.equal(classic.rankLabel, "Hors rayon");
  assert.ok(Number.isFinite(classic.effectiveHourlyEUR));
  assert.equal(classic.roundTripKm, null);
  assert.ok(classic.oneWayKm > 0);

  // Nomadic itinerary anchored at Dompierre-sur-Mer (17139) -> Saint-Palais (17420)
  const itinerary = await computeItinerary([
    { id: "d1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "08:00", durationMinutes: 60, amountEUR: 75, status: "acceptée" },
    { id: "d2", title: "Saint-Palais", ...SAINT_PALAIS, date: "2026-12-30", startTime: "16:00", durationMinutes: 60, amountEUR: 90, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter(() => ({
    distanceKm: 80.4, durationMinutes: 75, provider: "osrm", source: "live", estimated: false, warning: null
  })));

  // Evaluate Rochefort inserted between Dompierre and Saint-Palais (detour +9.6 km, +10 min)
  const ev = await evaluateCandidateInsertion(
    { ...classic, ...ROCHEFORT, scheduledAt: "2026-12-30T11:30:00" },
    itinerary,
    baseCloudSettings,
    makeMockRouter((from, to) => {
      if (Math.abs(from.latitude - DOMPIERRE.latitude) < 0.01 && Math.abs(to.latitude - ROCHEFORT.latitude) < 0.01) {
        return { distanceKm: 42.0, durationMinutes: 40, provider: "osrm", source: "live", estimated: false, warning: null };
      }
      if (Math.abs(from.latitude - ROCHEFORT.latitude) < 0.01 && Math.abs(to.latitude - SAINT_PALAIS.latitude) < 0.01) {
        return { distanceKm: 48.0, durationMinutes: 45, provider: "osrm", source: "live", estimated: false, warning: null };
      }
      return { distanceKm: 80.4, durationMinutes: 75, provider: "osrm", source: "live", estimated: false, warning: null };
    })
  );

  // Delta = 42 + 48 - 80.4 = 9.6 km; deltaMinutes = 40 + 45 - 75 = 10 min
  assert.equal(ev.deltaDistanceKm, 9.6);
  assert.equal(ev.deltaTravelMinutes, 10);
  // Cost for 9.6 km at (8*1.8/100 + 0.15 = 0.294 EUR/km) = 2.82 EUR -> marginal net = 92.18 EUR
  assert.equal(ev.deltaTravelCostEUR, 2.82);
  assert.equal(ev.marginalNetEUR, 72.04);
  // Added time = 2h + 10/60h = 2.1667h -> 72.04 / 2.1667 = 33.25 EUR/h
  assert.equal(ev.marginalHourlyEUR, 33.25);
  assert.equal(ev.verdict, "Rentabilité améliorée par regroupement");
  assert.equal(ev.routingSource, "osrm");
  assert.equal(ev.routingEstimated, false);
  // Classic snapshot preserved side by side without mixing
  assert.equal(ev.classicOriginPostcode, "45000");
  assert.equal(ev.classicRankLabel, "Hors rayon");
  assert.equal(ev.classicEffectiveHourlyEUR, classic.effectiveHourlyEUR);
});

test("audit: free window separates total gap (17h50), travel (1h15), net available (16h35), margin (20min), and window before departure (16h15 for 15:10 -> 07:25)", async () => {
  const res = await computeItinerary([
    { id: "p1", title: "Marc", ...DOMPIERRE, date: "2026-12-30", startTime: "11:00", durationMinutes: 250, amountEUR: 150, status: "acceptée" }, // ends 15:10
    { id: "p2", title: "Valérie", ...SAINT_PALAIS, date: "2026-12-31", startTime: "09:00", durationMinutes: 120, amountEUR: 110, status: "acceptée" } // 09:00 - 11:00
  ], { ...DEFAULT_ITINERARY_SETTINGS, safetyMarginMinutes: 20 }, baseCloudSettings, makeMockRouter(() => ({
    distanceKm: 80.4,
    durationMinutes: 75, // 1 h 15
    provider: "osrm",
    source: "live",
    cached: false,
    estimated: false,
    calculatedAt: "2026-12-29T10:00:00.000Z",
    geometry: { type: "LineString", coordinates: [[DOMPIERRE.longitude, DOMPIERRE.latitude], [SAINT_PALAIS.longitude, SAINT_PALAIS.latitude]] },
    warning: null
  })));

  assert.equal(res.steps[0].endTime, "15:10");
  assert.equal(res.steps[1].recommendedDepartureDate, "2026-12-31");
  assert.equal(res.steps[1].recommendedDepartureTime, "07:25");
  assert.equal(res.steps[1].freeTimeMinutes, 1070); // 17 h 50
  assert.equal(res.steps[1].bufferAfterTravelMinutes, 995); // 16 h 35
  assert.equal(res.steps[1].marginAfterSafetyMinutes, 975); // 16 h 15

  assert.equal(res.freeWindows.length, 1);
  const w = res.freeWindows[0];
  assert.equal(w.fromTime, "15:10");
  assert.equal(w.toTime, "07:25");
  assert.equal(w.totalGapMinutes, 1070); // 17 h 50
  assert.equal(w.travelMinutes, 75); // 1 h 15
  assert.equal(w.netAvailableMinutes, 995); // 16 h 35
  assert.equal(w.safetyMarginMinutes, 20);
  assert.equal(w.windowBeforeDepartureMinutes, 975); // 16 h 15 matching 15:10 -> 07:25
  assert.equal(res.legs[0].calculatedAt, "2026-12-29T10:00:00.000Z");
});

test("audit: explicit exclusionReason & missingFields on insufficient-data missions in scoring, worker D1, and itinerary", async () => {
  const noPay = scoreMission({ taskId: "x1", amountEUR: null, durationHours: 2, postcode: "45000" }, 10, {});
  assert.equal(noPay.rankLabel, "Données insuffisantes");
  assert.deepEqual(noPay.missingFields, ["rémunération"]);
  assert.ok(noPay.exclusionReason.includes("Rémunération"));

  const noCoord = computeMissionMetrics({ taskId: "x2", amountEUR: 80, durationHours: 2, postcode: "45000" }, null, baseCloudSettings, "45000");
  assert.equal(noCoord.rankLabel, "Données insuffisantes");
  assert.deepEqual(noCoord.missingFields, ["géocodage"]);
  assert.ok(noCoord.exclusionReason.includes("géocodé"));

  const noCp = computeMissionMetrics({ taskId: "x3", amountEUR: 80, durationHours: 2, postcode: "" }, null, baseCloudSettings, "");
  assert.equal(noCp.rankLabel, "Données insuffisantes");
  assert.deepEqual(noCp.missingFields, ["code postal"]);

  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  const ing = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      snapshot: true,
      missions: [
        { taskId: "ok-1", title: "Montage OK", postcode: "45000", durationHours: 2, amountEUR: 90, scheduledAt: "2026-12-30T10:00:00" },
        { taskId: "miss-pay", title: "Sans prix", postcode: "45000", durationHours: 2, amountEUR: null, scheduledAt: "2026-12-30T12:00:00" }
      ]
    })
  }), env);
  assert.equal(ing.status, 200);
  const { missions } = await (await worker.fetch(new Request("https://local/api/missions", { headers: auth }), env)).json();
  const savedMissing = missions.find((m) => m.taskId === "miss-pay");
  assert.equal(savedMissing.rankLabel, "Données insuffisantes");
  assert.ok(savedMissing.exclusionReason.includes("Rémunération"));
});

test("audit: Telegram alert threshold (25 €/h) evaluates Hors rayon missions in nomadic mode independently of classic 20/30 thresholds", async () => {
  const itinerary = await computeItinerary([
    { id: "d1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());

  // Mission at Rochefort marked "Hors rayon" from Orléans (classic 12 €/h), yet 35 €/h marginally from Dompierre
  const horsRayonCand = {
    taskId: "hr-good",
    title: "PAX Rochefort",
    ...ROCHEFORT,
    postcode: "17300",
    classicOriginPostcode: "45000",
    rankLabel: "Hors rayon",
    effectiveHourlyEUR: 12,
    netEUR: 35,
    scheduledAt: "2026-12-30T13:00:00",
    durationHours: 2,
    amountEUR: 110
  };

  const alerts25 = await selectQualifyingMissionAlerts([horsRayonCand], itinerary, {
    ...baseCloudSettings,
    alertsEnabled: true,
    lowHourlyRateEUR: 20,
    highHourlyRateEUR: 30,
    alertMinHourlyEUR: 25
  }, { routeLegFn: makeMockRouter() });
  assert.equal(alerts25.length, 1);
  assert.ok(alerts25[0].evaluation.marginalHourlyEUR >= 25);
  assert.equal(alerts25[0].evaluation.classicEffectiveHourlyEUR, 12);

  const tgMsg = formatTelegramAlertMessage({ mission: horsRayonCand, evaluation: alerts25[0].evaluation });
  assert.ok(tgMsg.includes("Taux marginal"));
  assert.ok(tgMsg.includes("Classique (depuis 45000)"));

  // Raising alertMinHourlyEUR to 45 €/h excludes it without altering classic 20/30 thresholds
  const alerts45 = await selectQualifyingMissionAlerts([horsRayonCand], itinerary, {
    ...baseCloudSettings,
    alertsEnabled: true,
    lowHourlyRateEUR: 20,
    highHourlyRateEUR: 30,
    alertMinHourlyEUR: 45
  }, { routeLegFn: makeMockRouter() });
  assert.equal(alerts45.length, 0);
});

test("audit: dashboard ships valid JS, distinct classic/nomadic labels, coherent free window text, and all 3 threshold controls", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(DASHBOARD.includes("Seuil classique « Peu rentable / À considérer » (€/h)"));
  assert.ok(DASHBOARD.includes("Seuil classique « Très rentable » (€/h)"));
  assert.ok(DASHBOARD.includes("Seuil alerte mobile — taux marginal nomade min. (€/h)"));
  assert.ok(m[1].includes("Créneau libre avant départ conseillé"));
  assert.ok(m[1].includes("Temps dispo total"));
  assert.ok(m[1].includes("Temps dispo net"));
  assert.ok(m[1].includes("m.exclusionReason"));
  assert.ok(m[1].includes("ev.classicEffectiveHourlyEUR"));
});

test("any positive amount is eligible, missing and non-positive payments remain invalid", () => {
  for (const n of [0.01, 1, 25, 29.99, 30, 35]) assert.equal(evaluateTaskAmountEligibility(n).eligible, true);
  for (const n of [null, undefined, "", 0, -1]) assert.equal(evaluateTaskAmountEligibility(n).eligible, false);
});

test("local and cloud scores include small payments", () => {
  const m29 = scoreMission({ taskId: "s29", amountEUR: 29, durationHours: 1, postcode: "45000" }, 5, {});
  assert.equal(m29.excluded, false);
  assert.ok(Number.isFinite(m29.netEUR) && Number.isFinite(m29.effectiveHourlyEUR));
  assert.equal(m29.amountEUR, 29);
  assert.equal(m29.durationHours, 1);

  const m2999 = computeMissionMetrics({ taskId: "w2999", amountEUR: 29.99, durationHours: 1, postcode: "45000" }, 2, baseCloudSettings, "45000");
  assert.equal(m2999.excluded, false);
  assert.ok(Number.isFinite(m2999.netEUR) && Number.isFinite(m2999.effectiveHourlyEUR));
  assert.equal(m2999.amountEUR, 29.99);

  const m30 = computeMissionMetrics({ taskId: "w30", amountEUR: 30, durationHours: 1, postcode: "45000" }, 0, baseCloudSettings, "45000");
  assert.equal(m30.excluded, false);
  assert.equal(m30.netEUR, 23.64);
  assert.equal(m30.effectiveHourlyEUR, 23.64);
  assert.equal(m30.rankLabel, "À considérer");

  const m35 = scoreMission({ taskId: "s35", amountEUR: 35, durationHours: 1, postcode: "45000" }, 0, {});
  assert.equal(m35.excluded, false);
  assert.equal(m35.netEUR, 27.58);
  assert.equal(m35.effectiveHourlyEUR, 27.58);
});

test("small tasks enter itinerary simulations and qualify for hourly alerts", async () => {
  const itinerary = await computeItinerary([
    { id: "acc-1", title: "Dompierre", ...DOMPIERRE, date: "2026-12-30", startTime: "09:00", durationMinutes: 60, amountEUR: 80, status: "acceptée" }
  ], DEFAULT_ITINERARY_SETTINGS, baseCloudSettings, makeMockRouter());

  let routeCalls = 0;
  const spyRouter = async (from, to) => {
    routeCalls += 1;
    return makeMockRouter()(from, to);
  };

  // Route the candidate even when its total is below the former minimum.
  const direct2999 = await evaluateCandidateInsertion({
    taskId: "cand-2999",
    title: "Petite tâche",
    ...DOMPIERRE,
    scheduledAt: "2026-12-30T11:30:00",
    durationHours: 1,
    amountEUR: 29.99
  }, itinerary, baseCloudSettings, spyRouter);
  assert.ok(routeCalls > 0);
  assert.equal(direct2999.compatible, true);
  assert.ok(Number.isFinite(direct2999.marginalHourlyEUR));

  const alerts = await selectQualifyingMissionAlerts([
    { taskId: "a-29", title: "T29", ...DOMPIERRE, postcode: "17139", scheduledAt: "2026-12-30T11:30:00", durationHours: 0.5, amountEUR: 29 },
    { taskId: "a-2999", title: "T29.99", ...DOMPIERRE, postcode: "17139", scheduledAt: "2026-12-30T12:30:00", durationHours: 0.5, amountEUR: 29.99 },
    { taskId: "a-30", title: "T30", ...DOMPIERRE, postcode: "17139", scheduledAt: "2026-12-30T14:00:00", durationHours: 1, amountEUR: 30 },
    { taskId: "a-50", title: "T50", ...DOMPIERRE, postcode: "17139", scheduledAt: "2026-12-30T16:00:00", durationHours: 1, amountEUR: 50 }
  ], itinerary, { ...baseCloudSettings, alertsEnabled: true, alertMinHourlyEUR: 10 }, { routeLegFn: makeMockRouter() });

  assert.deepEqual(alerts.map((a) => a.mission.taskId).sort(), ["a-29", "a-2999", "a-30", "a-50"]);
});

test("ingestion and simulation include small payments without changing accepted tasks", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  // Pre-existing accepted intervention at 25 EUR must remain completely untouched
  const acceptedRes = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Petite intervention acceptée",
      ...DOMPIERRE,
      date: "2026-12-30",
      startTime: "09:00",
      durationMinutes: 60,
      amountEUR: 25,
      status: "acceptée"
    })
  }), env);
  assert.equal(acceptedRes.status, 201);

  const ingRes = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      snapshot: true,
      missions: [
        { taskId: "m-29", title: "Tâche 29€", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 1, amountEUR: 29, scheduledAt: "2026-12-30T11:30:00" },
        { taskId: "m-2999", title: "Tâche 29.99€", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 1, amountEUR: 29.99, scheduledAt: "2026-12-30T13:00:00" },
        { taskId: "m-30", title: "Tâche 30€", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 1, amountEUR: 30, scheduledAt: "2026-12-30T14:30:00" },
        { taskId: "m-35", title: "Tâche 35€", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 1, amountEUR: 35, scheduledAt: "2026-12-30T16:30:00" }
      ]
    })
  }), env);
  assert.equal(ingRes.status, 200);

  // All payments are stored without amount exclusions.
  const { missions } = await (await worker.fetch(new Request("https://local/api/missions", { headers: auth }), env)).json();
  assert.equal(missions.length, 4);
  const stored29 = missions.find((m) => m.taskId === "m-29");
  const stored2999 = missions.find((m) => m.taskId === "m-2999");
  const stored30 = missions.find((m) => m.taskId === "m-30");
  assert.equal(stored29.excluded, false);
  assert.equal(stored29.amountEUR, 29);
  assert.equal(stored2999.excluded, false);
  assert.equal(stored2999.amountEUR, 29.99);
  assert.equal(stored30.excluded, false);

  // Every collected task is evaluated.
  const evalHttp = await worker.fetch(new Request("https://local/api/itinerary/evaluate", {
    method: "POST",
    headers: auth,
    body: "{}"
  }), env);
  assert.equal(evalHttp.status, 200);
  const evalRes = await evalHttp.json();
  assert.deepEqual(evalRes.evaluations.map((e) => e.taskId).sort(), ["m-29", "m-2999", "m-30", "m-35"]);

  // Accepted 25 EUR mission remains completely intact in itinerary
  const itinHttp = await worker.fetch(new Request("https://local/api/itinerary", { headers: auth }), env);
  assert.equal(itinHttp.status, 200);
  const itinData = await itinHttp.json();
  assert.equal(itinData.steps.length, 1);
  assert.equal(itinData.steps[0].amountEUR, 25);
  assert.equal(itinData.steps[0].durationMinutes, 60);
  assert.equal(itinData.summary.totalGrossEUR, 25);
});

test("dashboard has no obsolete payment exclusions", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(!DASHBOARD.includes("chipExclues"));
  assert.ok(m[1].includes("isExcludedMission"));
  assert.ok(!m[1].includes("excludedBelowMinCount"));
});

test("mobile-ui: optimizes touch targets, 16px mobile inputs, 2x2 itinerary metrics, scoped KPIs, and reduced motion", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));

  // Mobile layout classes & touch/zoom safeguards
  assert.ok(DASHBOARD.includes("touch-action: manipulation"));
  assert.ok(DASHBOARD.includes("font-size: 16px;"));
  assert.ok(DASHBOARD.includes(".itin-step-metrics"));
  assert.ok(DASHBOARD.includes(".itin-view-switch"));
  assert.ok(DASHBOARD.includes(".card-actions-btns"));
  assert.ok(DASHBOARD.includes(".itin-eval-head"));
  assert.ok(DASHBOARD.includes("prefers-reduced-motion: reduce"));

  // No thick left accent bar on itinerary cards
  const stepCardCss = DASHBOARD.slice(
    DASHBOARD.indexOf(".itin-step-card {"),
    DASHBOARD.indexOf(".itin-step-head {")
  );
  assert.ok(!stepCardCss.includes("border-left"), "itin-step-card must not use thick border-left bars");

  // Mobile tabs order and uncluttered views
  const tabMissionsIdx = DASHBOARD.indexOf('id="tabMissions"');
  const tabItineraryIdx = DASHBOARD.indexOf('id="tabItinerary"');
  assert.ok(tabMissionsIdx > 0 && tabItineraryIdx > tabMissionsIdx);
});

test("field-tracking: saves status/note per taskId, merges into GET /api/missions, validates status, and skips ignored missions in alerts", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      snapshot: true,
      missions: [
        { taskId: "t-track-1", title: "Montage bureau", postcode: "17139", durationHours: 2, amountEUR: 90, scheduledAt: "2026-12-30T14:00:00" },
        { taskId: "t-track-2", title: "Étagères", postcode: "17139", durationHours: 1, amountEUR: 60, scheduledAt: "2026-12-30T17:00:00" }
      ]
    })
  }), env);

  // Invalid tracking status rejected cleanly
  const badRes = await worker.fetch(new Request("https://local/api/missions/t-track-1/tracking", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ status: "invalide" })
  }), env);
  assert.equal(badRes.status, 400);

  // Save a_suivre + note on t-track-1 and ignoree on t-track-2
  const ok1 = await worker.fetch(new Request("https://local/api/missions/t-track-1/tracking", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ status: "a_suivre", note: "Prévoir perceuse" })
  }), env);
  assert.equal(ok1.status, 200);
  const ok2 = await worker.fetch(new Request("https://local/api/missions/t-track-2/tracking", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ status: "ignoree" })
  }), env);
  assert.equal(ok2.status, 200);

  const { missions } = await (await worker.fetch(new Request("https://local/api/missions", { headers: auth }), env)).json();
  const m1 = missions.find((m) => m.taskId === "t-track-1");
  const m2 = missions.find((m) => m.taskId === "t-track-2");
  assert.equal(m1.trackingStatus, "a_suivre");
  assert.equal(m1.trackingNote, "Prévoir perceuse");
  assert.equal(m2.trackingStatus, "ignoree");

  // selectQualifyingMissionAlerts skips ignored mission completely
  const selected = await selectQualifyingMissionAlerts(
    [
      { taskId: "t-track-2", title: "Ignorée", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 2, amountEUR: 120, scheduledAt: "2026-12-30T15:00:00", trackingStatus: "ignoree" },
      { taskId: "t-track-3", title: "Admissible", postcode: "17139", latitude: DOMPIERRE.latitude, longitude: DOMPIERRE.longitude, durationHours: 2, amountEUR: 120, scheduledAt: "2026-12-30T15:00:00", trackingStatus: "a_suivre" }
    ],
    { settings: { safetyMarginMinutes: 20 }, steps: [] },
    { alertMinHourlyEUR: 20 },
    { ignoredTaskIds: new Set(["t-track-2"]) }
  );
  assert.deepEqual(selected.map((x) => x.mission.taskId), ["t-track-3"]);
});

test("alerts-quiet-hours: handles overnight & daytime windows and validates HH:MM settings", () => {
  const s = validateSettings({
    postcode: "45000",
    alertQuietHoursEnabled: true,
    alertQuietStart: "22:00",
    alertQuietEnd: "07:00",
    alertDailyDigestEnabled: true,
    alertDailyDigestTime: "07:30"
  });
  assert.equal(s.alertQuietHoursEnabled, true);
  assert.equal(s.alertQuietStart, "22:00");
  assert.equal(s.alertQuietEnd, "07:00");
  assert.equal(s.alertDailyDigestEnabled, true);
  assert.equal(s.alertDailyDigestTime, "07:30");

  // Reject invalid HH:MM
  assert.throws(() => validateSettings({ postcode: "45000", alertQuietStart: "25:99" }));

  // 2026-12-28T22:30Z -> 23:30 Paris (quiet)
  assert.equal(isInQuietHours("2026-12-28T22:30:00Z", s), true);
  // 2026-12-28T05:30Z -> 06:30 Paris (quiet)
  assert.equal(isInQuietHours("2026-12-28T05:30:00Z", s), true);
  // 2026-12-28T11:00Z -> 12:00 Paris (active)
  assert.equal(isInQuietHours("2026-12-28T11:00:00Z", s), false);

  // Daytime quiet window 12:00 -> 14:00
  const midday = { alertQuietHoursEnabled: true, alertQuietStart: "12:00", alertQuietEnd: "14:00" };
  assert.equal(isInQuietHours("2026-12-28T12:00:00Z", midday), true); // 13:00 Paris
  assert.equal(isInQuietHours("2026-12-28T14:00:00Z", midday), false); // 15:00 Paris
});

test("alerts-digest: formats morning summary, enforces auth on POST /api/alerts/digest, and dispatches via Telegram", async () => {
  const html = formatTelegramDailyDigestMessage({
    dateLabel: "mardi 29 décembre",
    nextSteps: [{ title: "Valérie", date: "2026-12-29", startTime: "09:00", postcode: "17420", city: "Saint-Palais", recommendedDepartureTime: "07:45", latitude: 45.65, longitude: -1.08 }],
    warnings: [{ title: "Yves", message: "Marge serrée (10 min < 20 min)" }],
    topOpportunities: [{ title: "PAX 3 portes", postcode: "17000", amountEUR: 110, effectiveHourlyEUR: 38.5, trackingStatus: "a_suivre" }]
  });
  assert.ok(html.includes("mardi 29 décembre"));
  assert.ok(html.includes("Valérie"));
  assert.ok(html.includes("07:45"));
  assert.ok(html.includes("Marge serrée"));
  assert.ok(html.includes("PAX 3 portes"));
  assert.ok(html.includes("Google Maps"));
  assert.ok(html.includes("Waze"));

  const env = makeInMemoryEnv();
  env.TELEGRAM_BOT_TOKEN = "fake-bot";
  env.TELEGRAM_CHAT_ID = "12345";

  // 401 without auth
  const unauth = await worker.fetch(new Request("https://local/api/alerts/digest", { method: "POST" }), env);
  assert.equal(unauth.status, 401);

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.telegram.org")) {
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const res = await worker.fetch(new Request("https://local/api/alerts/digest", {
      method: "POST",
      headers: makeUserHeaders()
    }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.channel, "telegram");
    assert.ok(capturedBody && capturedBody.text.includes("Résumé Mission Radar"));
  } finally {
    globalThis.fetch = origFetch;
  }

  // Direct dispatchDailyDigest returns clean error when no channel configured
  const noChan = await dispatchDailyDigest({ dateLabel: "Test" }, {});
  assert.equal(noChan.sent, false);
  assert.equal(noChan.channel, "none");
});

test("field-ui: dashboard ships field home, conflict banners, impact modal, tracking chips, and quiet/digest controls with valid JS", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));

  for (const id of [
    "fieldHome",
    "fieldNextCard",
    "fieldOppsCard",
    "fieldConflictsBanner",
    "itinConflictsBanner",
    "impactModal",
    "chipASuivre",
    "chipEnAttente",
    "chipIgnorees",
    "cfg-alertQuietHoursEnabled",
    "cfg-alertQuietStart",
    "cfg-alertQuietEnd",
    "cfg-alertDailyDigestEnabled",
    "cfg-alertDailyDigestTime",
    "sendDigestBtn"
  ]) {
    assert.ok(DASHBOARD.includes(`id="${id}"`), `missing element #${id}`);
  }
});

test("pwa: manifest, service worker, SVG and valid PNG icons are served from worker", async () => {
  const env = makeInMemoryEnv();

  const manRes = await worker.fetch(new Request("https://local/manifest.webmanifest"), env);
  assert.equal(manRes.status, 200);
  assert.ok(manRes.headers.get("content-type").includes("manifest+json"));
  const man = await manRes.json();
  assert.equal(man.id, "/");
  assert.equal(man.display, "standalone");
  assert.ok(man.short_name.length <= 12);
  assert.ok(man.icons.some((i) => i.sizes === "192x192" && i.purpose === "any"));
  assert.ok(man.icons.some((i) => i.sizes === "512x512" && i.purpose === "any"));
  assert.ok(man.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"));

  const swRes = await worker.fetch(new Request("https://local/sw.js"), env);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  const swText = await swRes.text();
  assert.ok(swText.includes("/api/missions"));
  assert.ok(!swText.includes("/api/session"));

  for (const iconPath of ["/apple-touch-icon.png", "/pwa-192x192.png", "/pwa-512x512.png", "/pwa-maskable-512x512.png"]) {
    const res = await worker.fetch(new Request("https://local" + iconPath), env);
    assert.equal(res.status, 200, iconPath);
    assert.equal(res.headers.get("content-type"), "image/png");
    const buf = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual(Array.from(buf.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], `PNG magic invalid for ${iconPath}`);
  }
});

test("google-auth-and-oidc: enforces single-owner Google login, locks all personal routes, validates GitHub OIDC, and enforces CSRF", async () => {
  const env = makeInMemoryEnv();

  // Public Firebase web config served cleanly
  const fbRes = await worker.fetch(new Request("https://local/firebase-applet-config.json"), env);
  assert.equal(fbRes.status, 200);
  const fbJson = await fbRes.json();
  assert.equal(fbJson.projectId, "valid-vortex-5c62s");

  // Initially locked & all personal endpoints return 401 without auth
  const initStatus = await (await worker.fetch(new Request("https://local/api/session"), env)).json();
  assert.equal(initStatus.unlocked, false);
  for (const pathUrl of ["/api/missions", "/api/runs", "/api/settings", "/api/monthly-summary", "/api/automation/status", "/api/itinerary", "/api/alerts/history"]) {
    const r = await worker.fetch(new Request("https://local" + pathUrl), env);
    assert.equal(r.status, 401, `${pathUrl} must require Google auth`);
  }

  // Invalid Google JWT rejected (401)
  const badLogin = await worker.fetch(new Request("https://local/api/session/google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: "not-a-jwt" })
  }), env);
  assert.equal(badLogin.status, 401);

  // Different Google account rejected (403)
  const otherAccountToken = makeTestFirebaseJwt({ email: "autre.utilisateur@gmail.com" });
  const forbiddenLogin = await worker.fetch(new Request("https://local/api/session/google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: otherAccountToken })
  }), env);
  assert.equal(forbiddenLogin.status, 403);

  // Unverified Google email rejected (403)
  const unverifiedLogin = await worker.fetch(new Request("https://local/api/session/google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: makeTestFirebaseJwt({ email_verified: false }) })
  }), env);
  assert.equal(unverifiedLogin.status, 403);

  // Owner Google account succeeds (200) and sets HttpOnly Secure SameSite=None Partitioned cookie
  const ownerIdToken = makeTestFirebaseJwt();
  const goodLogin = await worker.fetch(new Request("https://local/api/session/google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: ownerIdToken })
  }), env);
  assert.equal(goodLogin.status, 200);
  const goodData = await goodLogin.json();
  assert.equal(goodData.unlocked, true);
  assert.equal(goodData.user.email, "abdelhakmharzi@gmail.com");

  const setCookie = goodLogin.headers.get("set-cookie") || "";
  assert.ok(setCookie.includes("mr_session="));
  assert.ok(setCookie.includes("HttpOnly"));
  assert.ok(setCookie.includes("Secure"));
  assert.ok(setCookie.includes("SameSite=None"));
  assert.ok(setCookie.includes("Partitioned"));
  const cookieHeader = setCookie.split(";")[0];

  // Cookie unlocks /api/session, /api/missions, /api/settings, /api/itinerary
  const unlockedStatus = await (await worker.fetch(new Request("https://local/api/session", { headers: { cookie: cookieHeader } }), env)).json();
  assert.equal(unlockedStatus.unlocked, true);
  assert.equal(unlockedStatus.method, "cookie");
  assert.equal(unlockedStatus.user.email, "abdelhakmharzi@gmail.com");
  assert.equal((await worker.fetch(new Request("https://local/api/missions", { headers: { cookie: cookieHeader } }), env)).status, 200);
  assert.equal((await worker.fetch(new Request("https://local/api/itinerary", { headers: { cookie: cookieHeader } }), env)).status, 200);

  // Cookie mutation without X-Requested-With / matching Origin is blocked
  const csrfBlocked = await worker.fetch(new Request("https://local/api/itinerary/recalculate", {
    method: "POST",
    headers: { cookie: cookieHeader, origin: "https://evil.example" }
  }), env);
  assert.equal(csrfBlocked.status, 401);

  // Cookie mutation WITH X-Requested-With: MissionRadar is allowed
  const csrfOk = await worker.fetch(new Request("https://local/api/itinerary/recalculate", {
    method: "POST",
    headers: { cookie: cookieHeader, "x-requested-with": "MissionRadar" }
  }), env);
  assert.equal(csrfOk.status, 200);

  // /api/ingest rejects unauthenticated / wrong-repo OIDC, accepts valid Weblocalis/task-archive OIDC
  assert.equal((await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ snapshot: true, missions: [] })
  }), env)).status, 401);

  const wrongRepoOidc = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: makeOidcHeaders({ "content-type": "application/json" }, { repository: "evil/fork" }),
    body: JSON.stringify({ snapshot: true, missions: [] })
  }), env);
  assert.equal(wrongRepoOidc.status, 401);

  const validOidcIngest = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: makeOidcHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ trigger: "github-actions-cron", snapshot: true, missions: [] })
  }), env);
  assert.equal(validOidcIngest.status, 200);

  // Cookie + X-Requested-With also lets the signed-in owner import MHT/JSON from the dashboard
  const ownerCookieIngest = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: { cookie: cookieHeader, "x-requested-with": "MissionRadar", "content-type": "application/json" },
    body: JSON.stringify({ trigger: "mht-import", snapshot: true, missions: [] })
  }), env);
  assert.equal(ownerCookieIngest.status, 200);

  // Logout clears cookie
  const logoutRes = await worker.fetch(new Request("https://local/api/session/logout", { method: "POST" }), env);
  assert.equal(logoutRes.status, 200);
  assert.ok((logoutRes.headers.get("set-cookie") || "").includes("Max-Age=0"));
});

test("monthly-goal: validates monthlyGoalEUR and /api/monthly-summary returns aggregates without PII", async () => {
  const valid = validateSettings({ postcode: "45000", urssafRatePercent: 20, monthlyGoalEUR: 3000 });
  assert.equal(valid.monthlyGoalEUR, 3000);
  assert.throws(() => validateSettings({ postcode: "45000", monthlyGoalEUR: -10 }));

  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  await worker.fetch(new Request("https://local/api/settings", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ postcode: "45000", urssafRatePercent: 20, monthlyGoalEUR: 1000 })
  }), env);

  const monthKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" }).format(new Date());
  const dateInMonth = `${monthKey}-15`;
  await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Client Secret Privé",
      address: "12 Rue Secrète",
      postcode: "45000",
      city: "Orléans",
      date: dateInMonth,
      startTime: "10:00",
      durationMinutes: 120,
      amountEUR: 250,
      status: "acceptée"
    })
  }), env);

  const summaryRes = await worker.fetch(new Request("https://local/api/monthly-summary", { headers: auth }), env);
  assert.equal(summaryRes.status, 200);
  const rawText = await summaryRes.text();
  assert.ok(!rawText.includes("Client Secret Privé"), "must not leak intervention title");
  assert.ok(!rawText.includes("12 Rue Secrète"), "must not leak client address");
  const data = JSON.parse(rawText);
  assert.equal(data.interventionCount, 1);
  assert.equal(data.grossEUR, 250);
  assert.equal(data.urssafEUR, 50);
  assert.equal(data.netEUR, 200);
  assert.equal(data.goalEUR, 1000);
  assert.equal(data.progressPercent, 20);
  assert.equal(data.remainingEUR, 800);
});

test("automation-status: reports health, cron schedule, run counts, and supports 15-min digest window", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  env.TELEGRAM_BOT_TOKEN = "bot-tok";
  env.TELEGRAM_CHAT_ID = "123";

  const emptyStatus = await (await worker.fetch(new Request("https://local/api/automation/status", { headers: auth }), env)).json();
  assert.equal(emptyStatus.status, "pending");
  assert.equal(emptyStatus.cronConfigured, true);
  assert.equal(emptyStatus.cronSchedule, "*/15 * * * *");

  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)")
    .bind("github-actions", 12, new Date().toISOString()).run();
  const okStatus = await (await worker.fetch(new Request("https://local/api/automation/status", { headers: auth }), env)).json();
  assert.equal(okStatus.status, "ok");
  assert.equal(okStatus.totalRuns, 1);
  assert.equal(okStatus.lastRun.mission_count, 12);

  // Configure digest at 07:35; scheduled run at 07:45 Paris must catch it within the 15-min window
  await worker.fetch(new Request("https://local/api/settings", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ postcode: "45000", alertDailyDigestEnabled: true, alertDailyDigestTime: "07:35" })
  }), env);

  const origFetch = globalThis.fetch;
  let tgSent = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.telegram.org")) {
      tgSent += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  try {
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    // 2026-12-28 06:45 UTC = 07:45 Europe/Paris (CET = UTC+1)
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-28T06:45:00Z") }, env, ctx);
    await Promise.all(pending);
    assert.equal(tgSent, 1);

    // Same day repeat inside window does NOT send twice
    const pending2 = [];
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-28T06:46:00Z") }, env, { waitUntil: (p) => pending2.push(p) });
    await Promise.all(pending2);
    assert.equal(tgSent, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("pwa-and-goal-ui: dashboard includes PWA head tags, install button, offline banner, monthly goal card, automation panel, and valid JS", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));

  assert.ok(DASHBOARD.includes('rel="manifest" href="/manifest.webmanifest"'));
  assert.ok(DASHBOARD.includes('rel="apple-touch-icon" href="/apple-touch-icon.png"'));
  assert.ok(DASHBOARD.includes("serviceWorker.register('/sw.js')"));
  assert.ok(!DASHBOARD.includes("INGEST_TOKEN"));
  assert.ok(DASHBOARD.includes('id="authGateScreen"'));
  assert.ok(DASHBOARD.includes('id="googleSignInBtn"'));
  assert.ok(DASHBOARD.includes('id="googleLogoutBtn"'));
  assert.ok(DASHBOARD.includes('id="authUserBadge"'));
  assert.ok(DASHBOARD.includes('<script type="module">'));

  for (const id of [
    "pwaInstallBtn",
    "iosInstallModal",
    "offlineBanner",
    "monthlyGoalCard",
    "goalNetValue",
    "goalProgressFill",
    "cfg-monthlyGoalEUR",
    "automationCard",
    "automationHealthBadge"
  ]) {
    assert.ok(DASHBOARD.includes(`id="${id}"`), `missing element #${id}`);
  }
});

test("la-rochelle-17000: runtime defaults and UI placeholders are aligned on 17000 / La Rochelle with zero 45000 / Orléans leftovers", async () => {
  const fs = await import("node:fs");
  const files = ["src/collector.js", "server.js", "wrangler.jsonc", ".github/workflows/mission-radar-collector.yml", "docs/CLOUD.md", "docs/GITHUB_ACTIONS.md"];
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    assert.ok(!content.includes("45000"), `${file} should not contain 45000`);
    assert.ok(!/Orléans|Orleans/i.test(content), `${file} should not contain Orléans`);
  }
  assert.ok(!DASHBOARD.includes("45000"), "dashboard must not contain 45000");
  assert.ok(!/Orléans|Orleans/i.test(DASHBOARD), "dashboard must not contain Orléans");
  assert.ok(!DASHBOARD.includes("place du Martroi"), "dashboard must not contain place du Martroi");
  assert.ok(DASHBOARD.includes('placeholder="17000"'));
  assert.ok(DASHBOARD.includes('placeholder="La Rochelle"'));
});

test("urssaf-reserve: /api/monthly-summary computes monthly and annual URSSAF provision accurately", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  await worker.fetch(new Request("https://local/api/settings", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ postcode: "17000", urssafRatePercent: 21.2, monthlyGoalEUR: 2000 })
  }), env);

  const nowKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" }).format(new Date());
  const yearKey = nowKey.slice(0, 4);
  const otherMonth = nowKey.endsWith("-01") ? `${yearKey}-02` : `${yearKey}-01`;

  await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "Intervention mois", postcode: "17000", city: "La Rochelle", date: `${nowKey}-10`, startTime: "10:00", durationMinutes: 120, amountEUR: 500, status: "acceptée" })
  }), env);
  await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "Intervention année", postcode: "17000", city: "La Rochelle", date: `${otherMonth}-10`, startTime: "10:00", durationMinutes: 60, amountEUR: 300, status: "acceptée" })
  }), env);

  const data = await (await worker.fetch(new Request("https://local/api/monthly-summary", { headers: auth }), env)).json();
  assert.equal(data.grossEUR, 500);
  assert.equal(data.urssafProvisionEUR, 106);
  assert.equal(data.afterUrssafEUR, 394);
  assert.equal(data.yearKey, yearKey);
  assert.equal(data.yearGrossEUR, 800);
  assert.equal(data.yearUrssafProvisionEUR, 169.6);
  assert.ok(DASHBOARD.includes('id="goalUrssafReserve"'));
  assert.ok(DASHBOARD.includes('id="goalUrssafReserveVal"'));
});

test("stale-collector-alert: counts only active Paris collection hours (08:00-18:30), skips overnight false alerts, and respects cooldown", async () => {
  const s = validateSettings({ postcode: "17000", staleCollectorAlertEnabled: true, staleCollectorHours: 4 });
  assert.equal(s.staleCollectorAlertEnabled, true);
  assert.equal(s.staleCollectorHours, 4);
  assert.throws(() => validateSettings({ postcode: "17000", staleCollectorHours: 0 }));
  assert.throws(() => validateSettings({ postcode: "17000", staleCollectorHours: 99 }));

  const msg = formatTelegramStaleCollectorMessage({ thresholdHours: 6, activeElapsedHours: 8.5, ageHours: 8.5, lastRunAt: "2026-12-28T07:00:00Z", lastTrigger: "github-actions" });
  assert.ok(msg.includes("Alerte collecte Mission Radar"));
  assert.ok(msg.includes("8.5 h"));
  assert.ok(msg.includes("6 h"));
  assert.ok(msg.includes("créneaux actifs"));

  const noChan = await dispatchStaleCollectorAlert({ thresholdHours: 6, ageHours: 8 }, {});
  assert.equal(noChan.sent, false);

  // Exact production scenario: last run 2026-12-28T15:11:10.671Z (16:11 Paris), checked overnight at 03:18 Paris (+11.1h wall time)
  const nightEval = evaluateCollectionStaleness({
    lastRunAt: "2026-12-28T15:11:10.671Z",
    nowDate: new Date("2026-12-29T02:18:00Z"),
    thresholdHours: 6
  });
  assert.equal(nightEval.inActiveWindow, false);
  assert.equal(nightEval.wallAgeHours, 11.1);
  assert.equal(nightEval.activeElapsedHours, 2.3);
  assert.equal(nightEval.isStale, false);
  assert.equal(nightEval.shouldAlert, false);

  // Next morning at 08:30 Paris: 2.3h (previous afternoon 16:11->18:30) + 0.5h (08:00->08:30) = 2.8h active < 6h
  const morningEval = evaluateCollectionStaleness({
    lastRunAt: "2026-12-28T15:11:10.671Z",
    nowDate: new Date("2026-12-29T07:30:00Z"),
    thresholdHours: 6
  });
  assert.equal(morningEval.inActiveWindow, true);
  assert.equal(morningEval.activeElapsedHours, 2.8);
  assert.equal(morningEval.isStale, false);
  assert.equal(morningEval.shouldAlert, false);

  // Midday at 12:00 Paris without recovery: 2.3h + 4.0h = 6.3h active >= 6h -> alerts inside active window
  const middayEval = evaluateCollectionStaleness({
    lastRunAt: "2026-12-28T15:11:10.671Z",
    nowDate: new Date("2026-12-29T11:00:00Z"),
    thresholdHours: 6
  });
  assert.equal(middayEval.inActiveWindow, true);
  assert.equal(middayEval.activeElapsedHours, 6.3);
  assert.equal(middayEval.isStale, true);
  assert.equal(middayEval.shouldAlert, true);

  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });
  env.TELEGRAM_BOT_TOKEN = "bot-tok";
  env.TELEGRAM_CHAT_ID = "123";
  await worker.fetch(new Request("https://local/api/settings", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ postcode: "17000", staleCollectorAlertEnabled: true, staleCollectorHours: 4, alertQuietHoursEnabled: false })
  }), env);

  // Run at 16:11 Paris (2026-12-28T15:11:10.671Z) -> overnight check at 03:18 Paris (2026-12-29T02:18:00Z) MUST NOT send Telegram
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)")
    .bind("github-actions-cron", 3, "2026-12-28T15:11:10.671Z").run();

  const origFetch = globalThis.fetch;
  let tgSent = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.telegram.org")) {
      tgSent += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  try {
    const pNight = [];
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-29T02:18:00Z") }, env, { waitUntil: (p) => pNight.push(p) });
    await Promise.all(pNight);
    assert.equal(tgSent, 0);

    // Next day at 10:30 Paris (2026-12-29T09:30:00Z): 2.3h + 2.5h = 4.8h active >= 4h -> sends 1 alert
    const p1 = [];
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-29T09:30:00Z") }, env, { waitUntil: (p) => p1.push(p) });
    await Promise.all(p1);
    assert.equal(tgSent, 1);

    // Repeat 30 min later: cooldown blocks duplicate alert
    const p2 = [];
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-29T10:00:00Z") }, env, { waitUntil: (p) => p2.push(p) });
    await Promise.all(p2);
    assert.equal(tgSent, 1);

    // Automation status exposes stale & active window fields and new settings controls exist in dashboard
    assert.ok(DASHBOARD.includes('id="cfg-staleCollectorAlertEnabled"'));
    assert.ok(DASHBOARD.includes('id="cfg-staleCollectorHours"'));
    const autoData = await (await worker.fetch(new Request("https://local/api/automation/status", { headers: auth }), env)).json();
    assert.equal(autoData.staleCollectorAlertEnabled, true);
    assert.equal(autoData.staleCollectorHours, 4);
    assert.equal(typeof autoData.inActiveWindow, "boolean");
    assert.ok(autoData.status === "ok" || autoData.status === "warning");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("github-actions workflow: tolerates delayed afternoon slots without missing 17:00 or 18:00 and uses OIDC id-token without INGEST_TOKEN", () => {
  const wf = fs.readFileSync(path.resolve(".github/workflows/mission-radar-collector.yml"), "utf8");
  assert.ok(wf.includes("$((10#$PARIS_HOUR)) -ge 13"));
  assert.ok(wf.includes("HAS_SUBSLOTS"));
  assert.ok(wf.includes("id-token: write"));
  assert.ok(!wf.includes("INGEST_TOKEN"));
});

test("security-cleanup: INGEST_TOKEN is completely removed across runtime, UI, config, workflow, and docs", () => {
  const filesToCheck = [
    "cloud/auth.js",
    "cloud/dashboard.js",
    "cloud/firebase-config.js",
    "cloud/pwa.js",
    "cloud/worker.js",
    "src/collector.js",
    "src/collector-server.js",
    "src/scheduler.js",
    "server.js",
    "wrangler.jsonc",
    ".github/workflows/mission-radar-collector.yml",
    ".env.example",
    "docs/CLOUD.md",
    "docs/GITHUB_ACTIONS.md"
  ];
  for (const relPath of filesToCheck) {
    const content = fs.readFileSync(path.resolve(relPath), "utf8");
    assert.ok(!content.includes("INGEST_TOKEN"), `${relPath} must not contain INGEST_TOKEN`);
  }
  for (const cloudFile of fs.readdirSync(path.resolve("cloud")).filter((f) => f.endsWith(".js"))) {
    const content = fs.readFileSync(path.resolve("cloud", cloudFile), "utf8");
    assert.ok(!/(?:from|import)\s+['"]node:/.test(content), `cloud/${cloudFile} must not import node:*`);
  }
  for (const removedId of ["itinTokenInput", "alertTestToken", "ingestToken", "impactTokenInput"]) {
    assert.ok(!DASHBOARD.includes(`id="${removedId}"`), `dashboard must not include #${removedId}`);
  }
});

test("github-actions-control: /api/github/runs and /api/github/collect enforce auth, handle missing GITHUB_PAT, and proxy GitHub REST API", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  assert.equal((await worker.fetch(new Request("https://local/api/github/runs"), env)).status, 401);
  assert.equal((await worker.fetch(new Request("https://local/api/github/collect", { method: "POST" }), env)).status, 401);

  // Without GITHUB_PAT, /api/github/collect returns 400 with French guidance
  const missingPatRes = await worker.fetch(new Request("https://local/api/github/collect", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ saveTaskMht: true })
  }), env);
  assert.equal(missingPatRes.status, 400);
  const missingPatJson = await missingPatRes.json();
  assert.equal(missingPatJson.ok, false);
  assert.ok(missingPatJson.error.includes("GITHUB_PAT"));

  const origFetch = globalThis.fetch;
  const ghCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    ghCalls.push({ url: s, method: init.method || "GET", headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (s.includes("/actions/workflows/mission-radar-collector.yml/runs")) {
      return new Response(JSON.stringify({
        workflow_runs: [
          {
            id: 901,
            run_number: 42,
            name: "Mission Radar Collector",
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "success",
            head_branch: "main",
            html_url: "https://github.com/Weblocalis/task-archive/actions/runs/901",
            created_at: "2026-12-28T10:00:00Z",
            updated_at: "2026-12-28T10:01:30Z",
            actor: { login: "Weblocalis" }
          }
        ]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (s.includes("/actions/workflows/mission-radar-collector.yml/dispatches")) {
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected fetch " + s);
  };

  try {
    // 1. /api/github/runs works read-only even without GITHUB_PAT
    const runsNoPatRes = await worker.fetch(new Request("https://local/api/github/runs?per_page=5", { headers: auth }), env);
    assert.equal(runsNoPatRes.status, 200);
    const runsNoPatJson = await runsNoPatRes.json();
    assert.equal(runsNoPatJson.ok, true);
    assert.equal(runsNoPatJson.dispatchConfigured, false);
    assert.equal(runsNoPatJson.repository, "Weblocalis/task-archive");
    assert.equal(runsNoPatJson.runs.length, 1);
    assert.equal(runsNoPatJson.runs[0].runNumber, 42);
    assert.equal(runsNoPatJson.runs[0].conclusion, "success");

    // 2. With GITHUB_PAT, both runs and dispatch send Bearer token
    const envWithPat = { ...env, GITHUB_PAT: "ghp_test_pat_123" };
    const runsWithPatRes = await worker.fetch(new Request("https://local/api/github/runs", { headers: auth }), envWithPat);
    const runsWithPatJson = await runsWithPatRes.json();
    assert.equal(runsWithPatJson.dispatchConfigured, true);
    assert.equal(ghCalls[1].headers.authorization, "Bearer ghp_test_pat_123");

    const collectRes = await worker.fetch(new Request("https://local/api/github/collect", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ saveTaskMht: true })
    }), envWithPat);
    assert.equal(collectRes.status, 200);
    const collectJson = await collectRes.json();
    assert.equal(collectJson.ok, true);
    assert.equal(collectJson.triggered, true);
    assert.equal(collectJson.repository, "Weblocalis/task-archive");
    const dispatchCall = ghCalls.find((c) => c.url.includes("/dispatches"));
    assert.ok(dispatchCall);
    assert.equal(dispatchCall.method, "POST");
    assert.equal(dispatchCall.headers.authorization, "Bearer ghp_test_pat_123");
    assert.deepEqual(dispatchCall.body, { ref: "main", inputs: { save_task_mht: "true" } });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("field-complete-action: POST /api/itinerary/interventions/:id/complete marks step terminée and sets itinerary start point", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  assert.equal((await worker.fetch(new Request("https://local/api/itinerary/interventions/abc/complete", { method: "POST" }), env)).status, 401);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("router.project-osrm.org")) {
      return new Response(JSON.stringify({
        code: "Ok",
        routes: [{ distance: 42000, duration: 2400, geometry: { type: "LineString", coordinates: [[DOMPIERRE.longitude, DOMPIERRE.latitude], [ROCHEFORT.longitude, ROCHEFORT.latitude]] } }]
      }), { status: 200 });
    }
    throw new Error("unexpected fetch " + s);
  };

  try {
    // Configure initial safety margin = 25 min
    await worker.fetch(new Request("https://local/api/itinerary/settings", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        startAddress: "Port de La Rochelle",
        startPostcode: "17000",
        startCity: "La Rochelle",
        startLatitude: 46.1591,
        startLongitude: -1.1511,
        safetyMarginMinutes: 25
      })
    }), env);

    const step1 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "Client Dompierre",
        ...DOMPIERRE,
        date: "2026-12-30",
        startTime: "09:00",
        durationMinutes: 90,
        amountEUR: 85,
        status: "acceptée"
      })
    }), env)).json();

    const step2 = await (await worker.fetch(new Request("https://local/api/itinerary/interventions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "Client Rochefort",
        ...ROCHEFORT,
        date: "2026-12-30",
        startTime: "14:00",
        durationMinutes: 120,
        amountEUR: 110,
        status: "acceptée"
      })
    }), env)).json();

    const completeRes = await worker.fetch(new Request(`https://local/api/itinerary/interventions/${step1.id}/complete`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ useAsStartPoint: true })
    }), env);
    assert.equal(completeRes.status, 200);
    const completeJson = await completeRes.json();
    assert.equal(completeJson.ok, true);
    assert.equal(completeJson.completedId, step1.id);
    assert.equal(completeJson.startPointUpdated, true);
    assert.equal(completeJson.settings.startPostcode, DOMPIERRE.postcode);
    assert.equal(completeJson.settings.startCity, DOMPIERRE.city);
    assert.equal(completeJson.settings.startLatitude, DOMPIERRE.latitude);
    assert.equal(completeJson.settings.startLongitude, DOMPIERRE.longitude);
    assert.equal(completeJson.settings.safetyMarginMinutes, 25);

    const completedStep = completeJson.itinerary.steps.find((s) => s.id === step1.id);
    const nextStep = completeJson.itinerary.steps.find((s) => s.id === step2.id);
    assert.equal(completedStep.status, "terminée");
    assert.equal(nextStep.status, "acceptée");
    assert.equal(nextStep.origin.type, "manual");
    assert.equal(nextStep.origin.latitude, DOMPIERRE.latitude);
    assert.equal(nextStep.origin.longitude, DOMPIERRE.longitude);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("dashboard-github-and-complete-ui: includes GitHub collect controls, Terminer & partir d'ici button, valid JS, and single-month goal card", () => {
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));

  for (const id of ["triggerGithubCollectBtn", "refreshGithubRunsBtn", "githubRunsList", "githubRunsBadge", "githubCollectStatus"]) {
    assert.ok(DASHBOARD.includes(`id="${id}"`), `missing element #${id}`);
  }
  assert.ok(DASHBOARD.includes("Lancer une collecte maintenant"));
  assert.ok(DASHBOARD.includes("Terminer & partir d’ici"));
  assert.ok(m[1].includes("window.completeAndSetStart"));
  assert.ok(m[1].includes("/api/github/runs"));
  assert.ok(m[1].includes("/api/github/collect"));
  assert.ok(m[1].includes("/complete"));
  assert.ok(DASHBOARD.includes("Objectif mensuel net"));
});

test("oidc-hardening: strips x5c/x5t JWK fields, refreshes JWKS on unknown kid, normalizes repo URL, and exposes non-secret reason on 401", async () => {
  const env = makeInMemoryEnv();

  // 1. Returns explicit non-secret reason on 401 when repository mismatches
  const wrongRepoRes = await worker.fetch(new Request("https://local/api/ingest", {
    method: "POST",
    headers: makeOidcHeaders({ "content-type": "application/json" }, { repository: "autre/depot" }),
    body: JSON.stringify({ snapshot: true, missions: [] })
  }), env);
  assert.equal(wrongRepoRes.status, 401);
  const wrongRepoJson = await wrongRepoRes.json();
  assert.equal(wrongRepoJson.error, "Unauthorized");
  assert.equal(wrongRepoJson.reason, "oidc:repo-mismatch");

  // 2. Normalizes https://github.com/Weblocalis/task-archive when GITHUB_REPOSITORY was set as a URL
  const urlRepoToken = makeTestGitHubOidcJwt({ aud: "https://task-archive.weblocalis.workers.dev" });
  const normRes = await verifyGitHubOidcTokenDetailed(urlRepoToken, {
    allowedRepository: "https://github.com/Weblocalis/task-archive.git",
    expectedAudiences: ["https://task-archive.weblocalis.workers.dev"]
  });
  assert.equal(normRes.ok, true);

  // 3. Cache-miss kid triggers fresh JWKS fetch and strips x5c/x5t metadata cleanly
  const rotatedKid = "rotated-kid-x5c";
  const rotatedJwt = (() => {
    const now = Math.floor(Date.now() / 1000);
    const headerB64 = toB64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: rotatedKid }));
    const payloadB64 = toB64Url(JSON.stringify({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://task-archive.weblocalis.workers.dev",
      sub: "repo:Weblocalis/task-archive:ref:refs/heads/main",
      repository: "Weblocalis/task-archive",
      iat: now - 10,
      nbf: now - 10,
      exp: now + 600
    }));
    const signer = createSign("RSA-SHA256");
    signer.update(`${headerB64}.${payloadB64}`);
    signer.end();
    return `${headerB64}.${payloadB64}.${toB64Url(signer.sign(TEST_PRIVATE_KEY))}`;
  })();

  seedJwksCache(GITHUB_JWKS_URL, { keys: [TEST_PUBLIC_JWK] }, 3600);
  const origFetch = globalThis.fetch;
  let jwksFetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === GITHUB_JWKS_URL) {
      jwksFetches += 1;
      return new Response(JSON.stringify({
        keys: [{ ...TEST_PUBLIC_JWK, kid: rotatedKid, x5c: ["MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"], x5t: "abc123" }]
      }), { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });
    }
    throw new Error("unexpected fetch " + url);
  };
  try {
    const rotatedRes = await verifyGitHubOidcTokenDetailed(rotatedJwt, {
      allowedRepository: "Weblocalis/task-archive",
      expectedAudiences: ["https://task-archive.weblocalis.workers.dev"]
    });
    assert.equal(rotatedRes.ok, true);
    assert.equal(jwksFetches, 1);
  } finally {
    globalThis.fetch = origFetch;
    clearJwksCache();
    ensureTestJwksSeeded();
  }

  // 4. Accepts customized GitHub OIDC sub formats when payload.repository matches, rejects mismatched owner or empty sub
  const customSubToken = makeTestGitHubOidcJwt({
    aud: "https://task-archive.weblocalis.workers.dev",
    sub: "job_workflow_ref:Weblocalis/task-archive/.github/workflows/mission-radar-collector.yml@refs/heads/main",
    repository: "Weblocalis/task-archive",
    repository_owner: "Weblocalis"
  });
  const customSubRes = await verifyGitHubOidcTokenDetailed(customSubToken, {
    allowedRepository: "Weblocalis/task-archive",
    expectedAudiences: ["https://task-archive.weblocalis.workers.dev"]
  });
  assert.equal(customSubRes.ok, true);

  const badOwnerToken = makeTestGitHubOidcJwt({
    aud: "https://task-archive.weblocalis.workers.dev",
    sub: "repo:Weblocalis/task-archive:ref:refs/heads/main",
    repository: "Weblocalis/task-archive",
    repository_owner: "evil"
  });
  const badOwnerRes = await verifyGitHubOidcTokenDetailed(badOwnerToken, {
    allowedRepository: "Weblocalis/task-archive",
    expectedAudiences: ["https://task-archive.weblocalis.workers.dev"]
  });
  assert.equal(badOwnerRes.ok, false);
  assert.equal(badOwnerRes.reason, "owner-mismatch");
});





test("primes : le montant inclus est lu une seule fois, même dans une fiche MHT sans espaces entre les balises", () => {
  const page = "Portail des TasksTask n°1312939 à VendéeTypeIKEADurée0:38PaiementTarifs indicatifs.€46.70";
  const detail = readTaskPayment(page + " *\u00a0comprend une prime de 21.00€ Demander cette Task IMPORTANT La prime de €21", true);
  assert.deepEqual(detail, { taskId: "1312939", amountEUR: 46.7, bonusEUR: 21 });
  assert.equal(readTaskPayment("La prime de €21,50").bonusEUR, 21.5);
  assert.equal(readTaskPayment(page, true).bonusEUR, null);
  assert.equal(readTaskPayment(page + " Demander cette Task", true).bonusEUR, 0);
  assert.equal(readTaskPayment(page + " prime de montant inconnu Demander la Task", true).bonusEUR, null);
});

test("primes : une fiche met à jour uniquement la mission correspondante à paiement inchangé", async () => {
  const env = makeInMemoryEnv();
  const headers = makeUserHeaders({ "content-type": "application/json" });
  const api = (path, body) => worker.fetch(new Request("https://local/api/" + path,
    body ? { headers, method: "POST", body: JSON.stringify(body) } : { headers }), env);
  const mission = { taskId: "1312939", amountEUR: 46.7 };
  const other = { taskId: "1313523", amountEUR: 60, bonusEUR: 12 };
  assert.equal((await api("ingest", { snapshot: true, missions: [mission, other] })).status, 200);
  const patch = item => api("missions/bonuses", { missions: [item] });
  assert.equal((await patch({ ...mission, bonusEUR: 55 })).status, 400);
  assert.equal((await (await patch({ ...mission, amountEUR: 44, bonusEUR: 20 })).json()).accepted, 0);
  assert.equal((await (await patch({ ...mission, bonusEUR: 21 })).json()).accepted, 1);
  assert.equal((await api("recalculate", {})).status, 200);
  const { missions } = await (await api("missions")).json();
  assert.equal(missions.length, 2);
  assert.equal(missions.find(m => m.taskId === other.taskId).bonusEUR, 12);
  const current = missions.find(m => m.taskId === mission.taskId);
  assert.equal(current.bonusEUR, 21);
  assert.equal(current.amountEUR, 46.7);
  const { evaluations } = await (await api("itinerary/evaluate", {})).json();
  assert.equal(evaluations.find(m => m.taskId === mission.taskId).bonusEUR, 21);
});

test("urssaf-csv-and-bonus-split: distingue part client et primes TaskRabbit, protège et génère le CSV du mois en cours", async () => {
  assert.throws(() => validateInterventionInput({
    title: "Prime invalide",
    date: "2026-12-10",
    startTime: "10:00",
    amountEUR: 50,
    bonusEUR: 60
  }));
  assert.throws(() => validateInterventionInput({
    title: "Prime négative",
    date: "2026-12-10",
    startTime: "10:00",
    amountEUR: 50,
    bonusEUR: -5
  }));

  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  // Export CSV requires authentication
  const unauthCsv = await worker.fetch(new Request("https://local/api/monthly-summary/csv"), env);
  assert.equal(unauthCsv.status, 401);

  await worker.fetch(new Request("https://local/api/settings", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ postcode: "17000", urssafRatePercent: 20, monthlyGoalEUR: 1000 })
  }), env);

  const monthKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" }).format(new Date());
  const otherMonth = monthKey.endsWith("-01") ? `${monthKey.slice(0, 4)}-02` : `${monthKey.slice(0, 4)}-01`;

  // Intervention in current month with included TaskRabbit bonus + formula-like title
  const createRes = await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "=Montage IKEA",
      taskRef: "1312939",
      postcode: "17000",
      city: "La Rochelle",
      date: `${monthKey}-12`,
      startTime: "09:30",
      durationMinutes: 90,
      amountEUR: 100,
      bonusEUR: 25,
      status: "acceptée"
    })
  }), env);
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.intervention.bonusEUR, 25);

  // Second intervention without bonus in current month
  await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Fixation étagère",
      postcode: "17000",
      city: "La Rochelle",
      date: `${monthKey}-18`,
      startTime: "14:00",
      durationMinutes: 60,
      amountEUR: 50,
      status: "acceptée"
    })
  }), env);

  // Intervention in another month must not leak into current-month CSV or monthly split
  await worker.fetch(new Request("https://local/api/itinerary/interventions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "Hors mois courant",
      postcode: "17000",
      city: "La Rochelle",
      date: `${otherMonth}-05`,
      startTime: "10:00",
      durationMinutes: 60,
      amountEUR: 200,
      bonusEUR: 40,
      status: "acceptée"
    })
  }), env);

  const summary = await (await worker.fetch(new Request("https://local/api/monthly-summary", { headers: auth }), env)).json();
  assert.equal(summary.grossEUR, 150);
  assert.equal(summary.clientGrossEUR, 125);
  assert.equal(summary.bonusEUR, 25);
  assert.equal(summary.bonusCount, 1);
  assert.equal(summary.urssafEUR, 30);
  assert.equal(summary.urssafClientEUR, 25);
  assert.equal(summary.urssafBonusEUR, 5);
  assert.equal(summary.yearGrossEUR, 350);
  assert.equal(summary.yearBonusEUR, 65);
  assert.equal(summary.goalEUR, 1000);

  const csvRes = await worker.fetch(new Request("https://local/api/monthly-summary/csv", { headers: auth }), env);
  assert.equal(csvRes.status, 200);
  assert.ok((csvRes.headers.get("content-type") || "").includes("text/csv"));
  assert.ok((csvRes.headers.get("content-disposition") || "").includes(`mission-radar-urssaf-${monthKey}.csv`));
  const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xEF, 0xBB, 0xBF], "UTF-8 BOM must be present on wire");
  const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csvBytes);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes("'=Montage IKEA"), "formula injection must be neutralized");
  assert.ok(csv.includes("Fixation étagère"));
  assert.ok(!csv.includes("Hors mois courant"), "CSV must stay scoped to current month");
  assert.ok(csv.includes("TOTAL MOIS"));
  assert.ok(csv.includes("150,00;125,00;25,00;30,00"));

  // Update bonus via PUT and verify monthly summary reflects new split
  const updRes = await worker.fetch(new Request(`https://local/api/itinerary/interventions/${created.id}`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ bonusEUR: 10 })
  }), env);
  assert.equal(updRes.status, 200);
  const summaryAfter = await (await worker.fetch(new Request("https://local/api/monthly-summary", { headers: auth }), env)).json();
  assert.equal(summaryAfter.clientGrossEUR, 140);
  assert.equal(summaryAfter.bonusEUR, 10);

  // Dashboard UI hooks & valid JS
  const m = DASHBOARD.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
  for (const id of ["goalBonusBreakdown", "goalClientVal", "goalBonusVal", "exportMonthCsvBtn", "itinBonus"]) {
    assert.ok(DASHBOARD.includes(`id="${id}"`), `missing element #${id}`);
  }
  assert.ok(m[1].includes("/api/monthly-summary/csv"));
});

test("scheduled-no-noise-and-esc-zero: n'enregistre plus scheduled:collector-not-configured et préserve 0 dans esc()", async () => {
  const env = makeInMemoryEnv();
  const auth = makeUserHeaders({ "content-type": "application/json" });

  // Simulate scheduled cron at 16:00 Paris without COLLECTOR_URL (GitHub Actions handles collection via OIDC)
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  await worker.scheduled({ scheduledTime: new Date("2026-12-29T15:00:00.000Z").getTime() }, env, ctx);
  await Promise.all(pending);

  const { results: rawAfterCron = [] } = await env.DB.prepare("SELECT trigger FROM collection_runs").all();
  assert.equal(rawAfterCron.length, 0, "cron without COLLECTOR_URL must not insert fake error rows");

  // Seed a legacy not-configured row and a valid GitHub Actions run
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)")
    .bind("github-actions-cron", 8, new Date(Date.now() - 60000).toISOString()).run();
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)")
    .bind("scheduled:collector-not-configured", 0, new Date().toISOString()).run();

  const runsData = await (await worker.fetch(new Request("https://local/api/runs", { headers: auth }), env)).json();
  assert.equal(runsData.runs.length, 1);
  assert.equal(runsData.runs[0].trigger, "github-actions-cron");

  const statusData = await (await worker.fetch(new Request("https://local/api/automation/status", { headers: auth }), env)).json();
  assert.equal(statusData.status, "ok");
  assert.equal(statusData.totalRuns, 1);
  assert.equal(statusData.failedRunsCount, 0);
  assert.equal(statusData.lastRun.trigger, "github-actions-cron");

  // Ensure esc(0) renders "0" instead of ""
  assert.ok(DASHBOARD.includes("const esc = (s) => String(s ?? '')"));
});


