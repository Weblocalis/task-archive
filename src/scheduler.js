import { chromium } from "playwright";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  CONFIG_PATH,
  PROFILE_PATH,
  collectPortalMissions,
  getTimeInZone,
  loadCollectorConfig,
  saveConfig,
  tryEmailOnlyLogin
} from "./collector.js";
import { geocodePostcode } from "./scoring.js";

const args = new Set(process.argv.slice(2));
const MODE_LOGIN = args.has("--login");
const MODE_ONCE = args.has("--once");

function printSummary(result) {
  const when = new Date(result.collectedAt).toLocaleString("fr-FR");
  console.log(`\n[${when}] ${result.trigger}: ${result.missionCount} mission(s) trouvée(s), ${result.archivesCreated} archive(s) mission MHT.`);
  if (result.boardArchive) {
    console.log(`Archive tableau : ${result.boardArchive}`);
  }
  console.log(`Rapport JSON : ${result.reportPath}`);
  if (result.ingestStatus && !result.ingestStatus.skipped) {
    if (result.ingestStatus.error) {
      console.error(`Envoi cloud échoué : ${result.ingestStatus.error}`);
    } else {
      console.log(`Synchronisé vers l'API cloud (${result.ingestStatus.result?.accepted ?? result.missionCount} mission(s)).`);
    }
  }
  console.table(result.ranking.slice(0, 12).map((mission) => ({
    task: mission.taskId,
    date: mission.scheduledAt ? new Date(mission.scheduledAt).toLocaleString("fr-FR") : "—",
    cp: mission.postcode ?? "—",
    distanceKm: mission.distanceKm ?? "—",
    amountEUR: mission.amountEUR ?? "—",
    netEUR: mission.netEUR ?? "—",
    hourlyEUR: mission.effectiveHourlyEUR ?? "—",
    verdict: mission.rankLabel ?? "—"
  })));
}

async function interactiveLogin(initialConfig) {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("\nMission Radar — configuration / connexion au portail\n");
    const portalPrompt = `URL du tableau des missions [${initialConfig.portalUrl}] : `;
    const portalUrl = (await rl.question(portalPrompt)).trim() || initialConfig.portalUrl;
    const parsed = new URL(portalUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("URL du portail invalide (HTTP/HTTPS attendu).");
    }

    const emailPrompt = `E-mail de connexion (sans mot de passe)${initialConfig.portalEmail ? ` [${initialConfig.portalEmail}]` : ""} : `;
    const portalEmail = (await rl.question(emailPrompt)).trim() || initialConfig.portalEmail;

    const cpPrompt = `Code postal de départ [${initialConfig.homePostcode}] : `;
    const homePostcode = (await rl.question(cpPrompt)).trim() || initialConfig.homePostcode;
    if (!/^\d{5}$/.test(homePostcode)) {
      throw new Error("Un code postal français à 5 chiffres est attendu.");
    }

    let homeCoordinates = initialConfig.homeCoordinates;
    if (!homeCoordinates || homePostcode !== initialConfig.homePostcode) {
      homeCoordinates = await geocodePostcode(homePostcode);
    }

    const context = await chromium.launchPersistentContext(PROFILE_PATH, {
      headless: false,
      viewport: { width: 1440, height: 900 }
    });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(parsed.href, { waitUntil: "domcontentloaded", timeout: 60000 });
      if (portalEmail) {
        await tryEmailOnlyLogin(page, portalEmail, parsed.href).catch(() => {});
      }
      console.log("\nVérifiez que la liste des missions est bien affichée dans Chromium.");
      await rl.question("Appuyez sur Entrée pour enregistrer la session et la configuration... ");
    } finally {
      await context.close();
    }

    const updated = {
      ...initialConfig,
      portalUrl: parsed.href,
      portalEmail,
      homePostcode,
      homeCoordinates
    };
    await saveConfig(updated);
    console.log(`Configuration sauvegardée dans ${CONFIG_PATH}.\n`);
    return updated;
  } finally {
    rl.close();
  }
}

async function main() {
  let { config, hasFileConfig } = await loadCollectorConfig();

  if (MODE_LOGIN || (!hasFileConfig && !process.env.PORTAL_EMAIL && !MODE_ONCE && process.stdin.isTTY)) {
    config = await interactiveLogin(config);
  }

  if (config.homePostcode && !config.homeCoordinates) {
    try {
      config.homeCoordinates = await geocodePostcode(config.homePostcode);
      if (config.homeCoordinates && hasFileConfig) await saveConfig(config);
    } catch (error) {
      console.warn(`Géocodage différé pour ${config.homePostcode}: ${error.message}`);
    }
  }

  if (!config.portalUrl) {
    throw new Error("PORTAL_URL manquant. Lancez npm run schedule -- --login ou configurez task-archive.config.json.");
  }

  if (MODE_ONCE) {
    const trigger = process.env.COLLECT_TRIGGER || "manual-once";
    const result = await collectPortalMissions(config, { trigger });
    printSummary(result);
    if (config.ingestUrl) {
      if (result.ingestStatus?.error) {
        throw new Error(`Ingestion échouée : ${result.ingestStatus.error}`);
      }
      if (result.ingestStatus?.skipped && result.ingestStatus?.reason === "no-oidc-token") {
        throw new Error("Ingestion impossible : jeton OIDC GitHub absent alors que INGEST_URL est défini.");
      }
    }
    return;
  }

  const tz = config.timezone || "Europe/Paris";
  console.log("\nMission Radar — collecteur programmé");
  console.log(`Portail : ${config.portalUrl}`);
  console.log(`Horaires : ${config.schedule.join(", ")} (${tz})`);
  if (config.ingestUrl) {
    console.log(`Synchronisation cloud : ${config.ingestUrl}`);
  }
  console.log("Laissez ce processus actif pour les captures automatiques (.mht + rapport JSON). Ctrl+C pour arrêter.\n");

  try {
    const initial = await collectPortalMissions(config, { trigger: "démarrage" });
    printSummary(initial);
  } catch (error) {
    console.error(`Collecte de démarrage échouée : ${error.message}`);
  }

  const pendingRuns = [];
  const lastRunBySlot = new Map();
  let running = false;

  async function processQueue() {
    if (running) return;
    running = true;
    try {
      while (pendingRuns.length) {
        const slot = pendingRuns.shift();
        try {
          const result = await collectPortalMissions(config, { trigger: `planifié ${slot}` });
          printSummary(result);
        } catch (error) {
          console.error(`Collecte ${slot} échouée : ${error.message}`);
        }
      }
    } finally {
      running = false;
    }
  }

  function pollSchedule() {
    const { time, dateKey } = getTimeInZone(new Date(), tz);
    if (config.schedule.includes(time) && lastRunBySlot.get(time) !== dateKey) {
      lastRunBySlot.set(time, dateKey);
      pendingRuns.push(time);
      void processQueue();
    }
    setTimeout(pollSchedule, 15000);
  }

  pollSchedule();
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
