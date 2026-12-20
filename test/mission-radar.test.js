import test from "node:test";
import assert from "node:assert/strict";
import { extractMissions } from "../src/mission-extractor.js";
import { haversineKm, scoreMission } from "../src/scoring.js";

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
