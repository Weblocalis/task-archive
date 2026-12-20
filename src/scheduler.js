import { chromium } from "playwright";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { collectMissionCards, extractMissions } from "./mission-extractor.js";
import { geocodePostcode, rankMissions } from "./scoring.js";

const CONFIG_PATH = path.resolve("task-archive.config.json");
const PROFILE_PATH = path.resolve(".task-archive-profile");
const ARCHIVES_PATH = path.resolve("archives");
const REPORTS_PATH = path.resolve("reports");

const DEFAULT_CONFIG = {
  portalUrl: "",
  homePostcode: "",
  homeCoordinates: null,
  schedule: ["08:00", "09:00", "10:00", "14:00", "16:00", "18:00"],
  scoring: {
    costPerKmEUR: 0.35,
    roadDistanceFactor: 1.3,
    averageSpeedKmh: 60,
    minimumHourlyEUR: 20,
    maximumDistanceKm: 100
  }
};

const rl = readline.createInterface({ input, output });

function safeFilename(value) {
  return String(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "task";
}

async function saveConfig(config) {
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
}

async function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(await readFile(CONFIG_PATH, "utf8")) };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function setup() {
  console.log("\nMission Radar — configuration initiale\n");
  const portalUrl = (await rl.question("URL de la liste des missions : ")).trim();
  let parsed;
  try {
    parsed = new URL(portalUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
  } catch {
    throw new Error("URL du portail invalide (HTTP/HTTPS attendu).");
  }
  const homePostcode = (await rl.question("Code postal de départ (pour estimer la distance) : ")).trim();
  if (!/^\d{5}$/.test(homePostcode)) throw new Error("Un code postal français à 5 chiffres est attendu.");

  const homeCoordinates = await geocodePostcode(homePostcode);
  if (!homeCoordinates) throw new Error("Impossible de géolocaliser ce code postal via la base d'adresses française.");

  const context = await chromium.launchPersistentContext(PROFILE_PATH, { headless: false, viewport: { width: 1440, height: 900 } });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(parsed.href, { waitUntil: "domcontentloaded", timeout: 60000 });
    console.log("\nConnectez-vous au portail dans Chromium, puis affichez la liste des missions.");
    await rl.question("Appuyez sur Entrée une fois la liste visible et la session ouverte...");
  } finally {
    await context.close();
  }

  const config = { ...DEFAULT_CONFIG, portalUrl: parsed.href, homePostcode, homeCoordinates };
  await saveConfig(config);
  console.log(`Configuration sauvegardée dans ${CONFIG_PATH}.\n`);
  return config;
}

async function runCollection(config, label = "manuel") {
  await mkdir(ARCHIVES_PATH, { recursive: true });
  await mkdir(REPORTS_PATH, { recursive: true });
  const context = await chromium.launchPersistentContext(PROFILE_PATH, { headless: true, viewport: { width: 1440, height: 900 } });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(config.portalUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
    await page.waitForTimeout(1500);

    const cards = await page.evaluate(collectMissionCards);
    const missions = extractMissions(cards);
    if (!missions.length) {
      throw new Error("Aucune mission détectée. Vérifiez la session du portail et l'URL de la liste.");
    }

    let success = 0;
    for (const mission of missions) {
      try {
        await page.goto(mission.url, { waitUntil: "domcontentloaded", timeout: 60000 });
        try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
        await page.waitForTimeout(1000);
        const session = await context.newCDPSession(page);
        let snapshot;
        try { snapshot = await session.send("Page.captureSnapshot", { format: "mhtml" }); }
        finally { await session.detach(); }
        const target = path.join(ARCHIVES_PATH, `task-${safeFilename(mission.taskId)}.mht`);
        await writeFile(target, snapshot.data, "utf8");
        success += 1;
      } catch (error) {
        console.error(`Mission ${mission.taskId}: capture échouée — ${error.message}`);
      }
    }

    const ranked = await rankMissions(missions, { ...config.scoring, homeCoordinates: config.homeCoordinates });
    const report = {
      collectedAt: new Date().toISOString(),
      trigger: label,
      missionCount: missions.length,
      archivesCreated: success,
      ranking: ranked
    };
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeFile(path.join(REPORTS_PATH, `missions-${stamp}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`\n[${new Date().toLocaleString("fr-FR")}] ${label}: ${success}/${missions.length} MHT sauvegardés.`);
    console.table(ranked.slice(0, 12).map((mission) => ({
      task: mission.taskId,
      date: mission.scheduledAt ? new Date(mission.scheduledAt).toLocaleString("fr-FR") : "—",
      cp: mission.postcode ?? "—",
      distanceKm: mission.distanceKm ?? "—",
      amountEUR: mission.amountEUR ?? "—",
      netEUR: mission.netEUR ?? "—",
      hourlyEUR: mission.effectiveHourlyEUR ?? "—",
      verdict: mission.rankLabel
    })));
  } finally {
    await context.close();
  }
}

async function main() {
  let config = await loadConfig();
  if (!config) config = await setup();
  if (config.homePostcode && !config.homeCoordinates) {
    config.homeCoordinates = await geocodePostcode(config.homePostcode);
    if (config.homeCoordinates) await saveConfig(config);
  }
  if (!config.portalUrl || !config.homePostcode || !config.homeCoordinates) {
    throw new Error("Configuration incomplète. Relancez npm run schedule et vérifiez le code postal.");
  }

  console.log("\nMission Radar — collecteur programmé");
  console.log(`Horaires : ${config.schedule.join(", ")} (heure locale de cet appareil)`);
  console.log("Laissez ce processus actif et l'appareil allumé pour les captures automatiques.");
  console.log("Ctrl+C pour arrêter. Les rapports locaux sont écrits dans reports/.\n");

  await runCollection(config, "démarrage");
  const pendingRuns = [];
  const lastRunBySlot = new Map();
  let running = false;

  async function processQueue() {
    if (running) return;
    running = true;
    try {
      while (pendingRuns.length) {
        const slot = pendingRuns.shift();
        try { await runCollection(config, `planifié ${slot}`); }
        catch (error) { console.error(`Collecte ${slot} échouée: ${error.message}`); }
      }
    } finally {
      running = false;
    }
  }

  function pollSchedule() {
    const now = new Date();
    const current = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    if (config.schedule.includes(current) && lastRunBySlot.get(current) !== dateKey) {
      lastRunBySlot.set(current, dateKey);
      pendingRuns.push(current);
      void processQueue();
    }
    setTimeout(pollSchedule, 15000);
  }

  pollSchedule();
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
  rl.close();
});
