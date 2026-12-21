import test from "node:test";
import assert from "node:assert/strict";
import { extractMissions } from "../src/mission-extractor.js";
import { haversineKm, scoreMission } from "../src/scoring.js";
import { inspectBoardState, tryEmailOnlyLogin } from "../src/collector.js";
import { computeMissionMetrics, validateSettings } from "../cloud/worker.js";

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

test("scores a mission after estimated round-trip cost and travel time", () => {
  const result = scoreMission({ taskId: "1", amountEUR: 80, durationHours: 2, postcode: "45000" }, 10, {
    costPerKmEUR: 0.35,
    roadDistanceFactor: 1.3,
    averageSpeedKmh: 60,
    minimumHourlyEUR: 20,
    maximumDistanceKm: 100
  });
  assert.equal(result.roundTripKm, 26);
  assert.equal(result.estimatedTravelCostEUR, 9.1);
  assert.equal(result.netEUR, 70.9);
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
  assert.equal(noTolls.roundTripKm, 0);
  assert.equal(noTolls.estimatedTravelHours, 0);
  assert.equal(noTolls.estimatedFuelCostEUR, 0);
  assert.equal(noTolls.estimatedTravelCostEUR, 0);
  assert.equal(noTolls.netEUR, 80);
  assert.equal(noTolls.effectiveHourlyEUR, 40);
  assert.equal(noTolls.rankLabel, "Très rentable");

  const withTolls = computeMissionMetrics({ taskId: "z2", amountEUR: 80, durationHours: 2, postcode: "45000" }, 0, { ...baseCloudSettings, roundTripTollsEUR: 10 });
  assert.equal(withTolls.netEUR, 70);
  assert.equal(withTolls.effectiveHourlyEUR, 35);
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

  const negative = computeMissionMetrics({ taskId: "n1", amountEUR: 45.48, durationHours: 0.6, postcode: "28290" }, 63.7, baseCloudSettings);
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
  computeItinerary,
  evaluateCandidateInsertion,
  DEFAULT_ITINERARY_SETTINGS
} from "../cloud/itinerary.js";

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

function makeInMemoryEnv(token = "test-secret-token") {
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
  return { DB: wrapper, INGEST_TOKEN: token, HOME_POSTCODE: "45000" };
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
  const env = makeInMemoryEnv("secret-123");
  const auth = { authorization: "Bearer secret-123", "content-type": "application/json" };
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
  const env = makeInMemoryEnv("super-token");
  const unauth = await worker.fetch(new Request("https://local/api/itinerary"), env);
  assert.equal(unauth.status, 401);

  const wrongTok = await worker.fetch(new Request("https://local/api/itinerary", {
    headers: { authorization: "Bearer wrong" }
  }), env);
  assert.equal(wrongTok.status, 401);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ routes: [{ distance: 80000, duration: 4800 }] }), { status: 200 });
  try {
    const auth = { authorization: "Bearer super-token", "content-type": "application/json" };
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



