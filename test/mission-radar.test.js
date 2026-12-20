import test from "node:test";
import assert from "node:assert/strict";
import { extractMissions } from "../src/mission-extractor.js";
import { haversineKm, scoreMission } from "../src/scoring.js";
import { inspectBoardState, tryEmailOnlyLogin } from "../src/collector.js";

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

