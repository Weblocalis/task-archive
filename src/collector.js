import { chromium } from "playwright";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { collectMissionCards, extractMissions } from "./mission-extractor.js";
import { geocodePostcode, rankMissions } from "./scoring.js";

export const CONFIG_PATH = path.resolve("task-archive.config.json");
export const PROFILE_PATH = path.resolve(".task-archive-profile");
export const ARCHIVES_PATH = path.resolve("archives");
export const REPORTS_PATH = path.resolve("reports");

export const DEFAULT_CONFIG = {
  portalUrl: "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board",
  portalWelcomeUrl: "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome",
  portalEmail: "",
  homePostcode: "45000",
  homeCoordinates: null,
  timezone: "Europe/Paris",
  schedule: ["08:00", "09:00", "10:00", "14:00", "16:00", "18:00"],
  saveBoardMht: true,
  saveTaskMht: true,
  headless: true,
  ingestUrl: "",
  scoring: {
    costPerKmEUR: 0.35,
    roadDistanceFactor: 1.3,
    averageSpeedKmh: 60,
    minimumHourlyEUR: 20,
    maximumDistanceKm: 100
  }
};

let collectionInProgress = false;

export function safeFilename(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || "task";
}

function parseBoolEnv(value, fallback) {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

export async function saveConfig(config) {
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
}

export async function loadCollectorConfig() {
  let fileConfig = null;
  try {
    fileConfig = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const slotsEnv = process.env.COLLECTION_SLOTS
    ? process.env.COLLECTION_SLOTS.split(",").map((s) => s.trim()).filter(Boolean)
    : null;

  const base = fileConfig || {};
  const merged = {
    ...DEFAULT_CONFIG,
    ...base,
    scoring: { ...DEFAULT_CONFIG.scoring, ...(base.scoring || {}) }
  };

  if (process.env.PORTAL_URL) merged.portalUrl = process.env.PORTAL_URL.trim();
  if (process.env.PORTAL_WELCOME_URL) merged.portalWelcomeUrl = process.env.PORTAL_WELCOME_URL.trim();
  if (process.env.PORTAL_EMAIL) merged.portalEmail = process.env.PORTAL_EMAIL.trim();
  if (process.env.HOME_POSTCODE) merged.homePostcode = process.env.HOME_POSTCODE.trim();
  if (process.env.TIMEZONE) merged.timezone = process.env.TIMEZONE.trim();
  if (slotsEnv && slotsEnv.length) merged.schedule = slotsEnv;
  if (process.env.INGEST_URL) merged.ingestUrl = process.env.INGEST_URL.trim();
  merged.saveBoardMht = parseBoolEnv(process.env.SAVE_BOARD_MHT, merged.saveBoardMht);
  merged.saveTaskMht = parseBoolEnv(process.env.SAVE_TASK_MHT, merged.saveTaskMht);
  merged.headless = parseBoolEnv(process.env.HEADLESS, merged.headless);

  return { config: merged, hasFileConfig: Boolean(fileConfig) };
}

export function getTimeInZone(date, timeZone = "Europe/Paris") {
  const time = new Intl.DateTimeFormat("fr-FR", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(date);
  const dateKey = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
  return { time, dateKey };
}

// Structured OutSystems card extraction running inside the browser page
function collectStructuredPortalMissions() {
  const blocks = Array.from(document.querySelectorAll('[id$="-geninfo"]'));
  if (!blocks.length) return [];
  const month = {
    Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
    Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12"
  };
  const seen = new Set();
  const out = [];

  for (const info of blocks) {
    const card = info.parentElement && info.parentElement.parentElement;
    if (!card) continue;
    const link = card.querySelector('a[href*="task_page"][href*="taskid="]') || card.querySelector('a[href*="taskid="]');
    if (!link) continue;
    let taskId = null;
    try {
      const u = new URL(link.href);
      taskId = u.searchParams.get("taskid");
    } catch {
      continue;
    }
    if (!taskId || seen.has(taskId)) continue;
    seen.add(taskId);

    const dateNode = card.querySelector('[id$="-datetime"]');
    const dateText = dateNode ? dateNode.innerText.trim() : "";
    const dm = dateText.match(/(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})/);
    let scheduledAt = null;
    if (dm && month[dm[2]]) {
      scheduledAt = `${dm[3]}-${month[dm[2]]}-${dm[1].padStart(2, "0")}T${dm[4]}:${dm[5]}:00`;
    }

    const spans = Array.from(info.querySelectorAll("span"));
    const postal = spans.find((s) => s.classList.contains("ThemeGrid_MarginGutter") && /^\d{5}$/.test(s.textContent.trim()));
    const durationSpan = spans.find((s) => s.classList.contains("ThemeGrid_MarginGutter") && /^\d{1,2}:\d{2}$/.test(s.textContent.trim()));
    const pay = card.querySelector("span.paym");
    const chip = info.querySelector('[id$="-chip_assembly"]');
    const globe = card.querySelector("i.fa-globe");
    const region = globe && globe.parentElement ? globe.parentElement.querySelector("span") : null;

    const dur = durationSpan ? durationSpan.textContent.trim().split(":") : [];
    const durationHours = dur.length === 2 ? Number(dur[0]) + Number(dur[1]) / 60 : null;
    const amount = pay ? Number(pay.textContent.replace(/[^\d,.-]/g, "").replace(",", ".")) : null;

    out.push({
      taskId,
      title: chip ? chip.textContent.trim() : "Mission de montage",
      url: link.href,
      scheduledAt,
      durationHours,
      amountEUR: Number.isFinite(amount) ? amount : null,
      postcode: postal ? postal.textContent.trim() : null,
      region: region ? region.textContent.trim() : null,
      rawText: card.innerText.trim()
    });
  }
  return out;
}

export async function waitForMissionBoard(page, timeoutMs = 15000) {
  try {
    await page.waitForSelector('a[href*="taskid="], [id$="-geninfo"]', { timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

export async function tryEmailOnlyLogin(page, email, targetBoardUrl) {
  if (!email) return { attempted: false, reason: "no-email-configured" };

  // Avoid submitting anything if a password field is present.
  const passwordCount = await page.locator('input[type="password"]:visible').count();
  if (passwordCount > 0) {
    return { attempted: false, reason: "password-required" };
  }

  const emailLocator = page.locator(
    'input[type="email"]:visible, input[name*="email" i]:visible, input[id*="email" i]:visible, input[placeholder*="email" i]:visible, input[placeholder*="mail" i]:visible'
  ).first();

  if ((await emailLocator.count()) === 0) {
    return { attempted: false, reason: "no-email-field" };
  }

  await emailLocator.fill(email);

  const submitBtn = page.locator(
    'button[type="submit"]:visible, input[type="submit"]:visible, button:visible'
  ).filter({ hasText: /contin|connex|login|sign\s*in|enter|valider|submit|suiv|next|ok|acc[eé]der/i }).first();

  if ((await submitBtn.count()) > 0) {
    await submitBtn.click();
  } else {
    const fallbackBtn = page.locator('button[type="submit"]:visible, input[type="submit"]:visible').first();
    if ((await fallbackBtn.count()) > 0) {
      await fallbackBtn.click();
    } else {
      await emailLocator.press("Enter");
    }
  }

  try {
    await page.waitForLoadState("networkidle", { timeout: 15000 });
  } catch {
    // Dynamic OutSystems portals may keep long-lived requests open.
  }
  await page.waitForTimeout(1500);

  if (targetBoardUrl && !page.url().includes("/board")) {
    const onBoard = await waitForMissionBoard(page, 6000);
    if (!onBoard) {
      await page.goto(targetBoardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
      await page.waitForTimeout(1200);
    }
  }

  return { attempted: true };
}

export async function captureMhtml(context, page, targetPath) {
  const session = await context.newCDPSession(page);
  let snapshot;
  try {
    snapshot = await session.send("Page.captureSnapshot", { format: "mhtml" });
  } finally {
    await session.detach();
  }
  await writeFile(targetPath, snapshot.data, "utf8");
  return targetPath;
}

export async function pushToIngestApi(ingestUrl, ingestToken, trigger, missions) {
  if (!ingestUrl) return { skipped: true, reason: "no-ingest-url" };
  if (!ingestToken) return { skipped: true, reason: "no-ingest-token" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(ingestUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${ingestToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ trigger, missions })
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Ingest HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    return { skipped: false, result: JSON.parse(text) };
  } finally {
    clearTimeout(timer);
  }
}

export async function collectPortalMissions(config, options = {}) {
  if (collectionInProgress) {
    const err = new Error("Une collecte est déjà en cours.");
    err.code = "COLLECTION_BUSY";
    throw err;
  }
  collectionInProgress = true;

  const trigger = options.trigger || "scheduled";
  const saveBoardMht = options.saveBoardMht ?? config.saveBoardMht ?? true;
  const saveTaskMht = options.saveTaskMht ?? config.saveTaskMht ?? false;
  const headless = options.headless ?? config.headless ?? true;
  const ingestToken = options.ingestToken ?? process.env.INGEST_TOKEN ?? "";
  const ingestUrl = options.ingestUrl ?? config.ingestUrl ?? "";
  const boardUrl = config.portalUrl;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  await mkdir(ARCHIVES_PATH, { recursive: true });
  await mkdir(REPORTS_PATH, { recursive: true });

  const context = await chromium.launchPersistentContext(PROFILE_PATH, {
    headless,
    viewport: { width: 1440, height: 900 }
  });

  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
    await page.waitForTimeout(1200);

    let boardReady = await waitForMissionBoard(page, 5000);

    if (!boardReady && config.portalEmail) {
      const loginResult = await tryEmailOnlyLogin(page, config.portalEmail, boardUrl);
      if (!loginResult.attempted && config.portalWelcomeUrl && page.url() !== config.portalWelcomeUrl) {
        await page.goto(config.portalWelcomeUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
        try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
        await tryEmailOnlyLogin(page, config.portalEmail, boardUrl);
      }
      boardReady = await waitForMissionBoard(page, 10000);
    }

    let boardArchive = null;
    if (saveBoardMht) {
      const boardFile = `board-${stamp}.mht`;
      await captureMhtml(context, page, path.join(ARCHIVES_PATH, boardFile));
      boardArchive = `archives/${boardFile}`;
    }

    // Prefer structured OutSystems extraction, falling back to generic card extraction
    let missions = await page.evaluate(collectStructuredPortalMissions);
    if (!missions.length) {
      const cards = await page.evaluate(collectMissionCards);
      missions = extractMissions(cards);
    }

    if (!missions.length) {
      throw new Error(
        boardReady
          ? "Aucune mission détectée sur la page du portail."
          : "Accès au tableau des missions non confirmé. Vérifie PORTAL_EMAIL ou ouvre une session avec npm run schedule -- --login."
      );
    }

    let taskArchivesCreated = 0;
    if (saveTaskMht) {
      for (const mission of missions) {
        if (!mission.url) continue;
        try {
          await page.goto(mission.url, { waitUntil: "domcontentloaded", timeout: 60000 });
          try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
          await page.waitForTimeout(800);
          const target = path.join(ARCHIVES_PATH, `task-${safeFilename(mission.taskId)}.mht`);
          await captureMhtml(context, page, target);
          taskArchivesCreated += 1;
        } catch (error) {
          console.error(`Mission ${mission.taskId}: capture MHT échouée — ${error.message}`);
        }
      }
    }

    let homeCoords = config.homeCoordinates;
    if (!homeCoords && config.homePostcode) {
      try {
        homeCoords = await geocodePostcode(config.homePostcode);
      } catch {
        homeCoords = null;
      }
    }

    const ranked = homeCoords
      ? await rankMissions(missions, { ...config.scoring, homeCoordinates: homeCoords })
      : missions;

    const collectedAt = new Date().toISOString();
    const report = {
      collectedAt,
      trigger,
      boardUrl,
      boardArchive,
      missionCount: missions.length,
      archivesCreated: taskArchivesCreated,
      ranking: ranked
    };

    const reportPath = path.join(REPORTS_PATH, `missions-${stamp}.json`);
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

    let ingestStatus = { skipped: true, reason: "not-configured" };
    if (options.pushToIngest !== false && ingestUrl) {
      try {
        ingestStatus = await pushToIngestApi(ingestUrl, ingestToken, trigger, missions);
      } catch (err) {
        ingestStatus = { skipped: false, error: err.message };
        console.error(`[Ingest] Échec d'envoi vers ${ingestUrl}: ${err.message}`);
      }
    }

    return {
      trigger,
      collectedAt,
      boardArchive,
      reportPath: `reports/missions-${stamp}.json`,
      archivesCreated: taskArchivesCreated,
      missionCount: missions.length,
      missions,
      ranking: ranked,
      ingestStatus
    };
  } finally {
    await context.close().catch(() => {});
    collectionInProgress = false;
  }
}
