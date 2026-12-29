import { readTaskPayment, validBonus } from "./task-payment.js";
import { chromium } from "playwright";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { collectMissionCards, extractMissions } from "./mission-extractor.js";
import { geocodePostcode, rankMissions } from "./scoring.js";
import { evaluateTaskAmountEligibility } from "../cloud/itinerary.js";

export const CONFIG_PATH = path.resolve("task-archive.config.json");
export const PROFILE_PATH = path.resolve(".task-archive-profile");
export const ARCHIVES_PATH = path.resolve("archives");
export const REPORTS_PATH = path.resolve("reports");

export const DEFAULT_CONFIG = {
  portalUrl: "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board",
  portalWelcomeUrl: "https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome",
  portalEmail: "",
  homePostcode: "17000",
  homeCoordinates: null,
  timezone: "Europe/Paris",
  schedule: [
    "08:00", "08:15", "08:30", "08:45",
    "09:00", "09:15", "09:30", "09:45",
    "10:00", "10:15", "10:30", "10:45",
    "11:00", "11:15", "11:30", "11:45",
    "12:00",
    "13:00", "14:00", "15:00", "16:00", "17:00", "18:00"
  ],
  saveBoardMht: true,
  saveTaskMht: true,
  headless: true,
  ephemeralContext: false,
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

function isTaskDetailUrl(rawUrl) {
  const lower = String(rawUrl || "").toLowerCase();
  return lower.includes("task_page") || lower.includes("taskid=");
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
  merged.ephemeralContext = parseBoolEnv(process.env.EPHEMERAL_CONTEXT, merged.ephemeralContext);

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

const BOARD_MISSION_SELECTOR = 'a[href*="taskid="], [id$="-geninfo"], [id$="single_task_link"], [id$="batch_task_link"]';
const BOARD_EMPTY_SELECTOR = '[id$="board_no_tasks"]';
const BOARD_LOADING_SELECTOR = '[id$="board_loading"]';
const BOARD_CHROME_SELECTOR = '[id$="filters_row"], [id$="Dropdown1"]';
const WELCOME_EMAIL_SELECTOR = 'input[id$="Input_email"]:visible, input[type="email"]:visible, input[name*="email" i]:visible, input[id*="email" i]:visible, input[placeholder*="email" i]:visible, input[placeholder*="mail" i]:visible';
const WELCOME_ERROR_SELECTOR = '[id$="country"]:visible, .feedback-message-text:visible';

function isBoardUrl(rawUrl) {
  return /\/board(?:[/?#]|$)/i.test(String(rawUrl || ""));
}

function isWelcomeUrl(rawUrl) {
  return /\/welcome(?:[/?#]|$)/i.test(String(rawUrl || ""));
}

async function safeCount(locator) {
  try {
    return await locator.count();
  } catch {
    return 0;
  }
}

async function safeIsVisible(locator) {
  try {
    if ((await safeCount(locator)) === 0) return false;
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

async function safeText(locator, maxLen = 180) {
  try {
    if ((await safeCount(locator)) === 0) return "";
    const txt = await locator.first().textContent();
    return String(txt || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
  } catch {
    return "";
  }
}

export async function inspectBoardState(page) {
  const url = String(page.url() || "");
  const onBoardUrl = isBoardUrl(url);
  const onWelcomeUrl = isWelcomeUrl(url);

  const missionCount = await safeCount(page.locator(BOARD_MISSION_SELECTOR));
  const hasMissions = missionCount > 0;
  const hasNoTasks = await safeIsVisible(page.locator(BOARD_EMPTY_SELECTOR));
  const loading = await safeIsVisible(page.locator(BOARD_LOADING_SELECTOR));
  const hasBoardChrome = await safeIsVisible(page.locator(BOARD_CHROME_SELECTOR));
  const welcomeErrorText = onWelcomeUrl ? await safeText(page.locator(WELCOME_ERROR_SELECTOR)) : "";

  const confirmed = hasMissions || hasNoTasks || (onBoardUrl && hasBoardChrome && !loading);
  const status = hasMissions
    ? "missions"
    : hasNoTasks
      ? "empty-board"
      : (onBoardUrl && hasBoardChrome && !loading)
        ? "board-chrome"
        : loading
          ? "loading"
          : onWelcomeUrl
            ? "welcome"
            : "unknown";

  return {
    url,
    onBoardUrl,
    onWelcomeUrl,
    missionCount,
    hasMissions,
    hasNoTasks,
    loading,
    hasBoardChrome,
    welcomeErrorText,
    confirmed,
    status
  };
}

export async function waitForBoardReady(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let chromeSeenAt = 0;

  while (true) {
    const state = await inspectBoardState(page);
    if (state.hasMissions || state.hasNoTasks) {
      return state;
    }
    if (state.onBoardUrl && state.hasBoardChrome && !state.loading) {
      if (!chromeSeenAt) chromeSeenAt = Date.now();
      // Give cards or board_no_tasks a brief settle window after loading finishes
      if (Date.now() - chromeSeenAt >= 1200 || Date.now() >= deadline) {
        return state;
      }
    } else {
      chromeSeenAt = 0;
    }
    if (Date.now() >= deadline) {
      return state;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function waitForMissionBoard(page, timeoutMs = 15000) {
  const state = await waitForBoardReady(page, timeoutMs);
  return state.confirmed;
}

async function resolveLoginSubmitButton(page) {
  const candidates = [
    {
      name: "welcome-arrow-primary",
      locator: page.locator('button.btn.btn-primary:visible').filter({ hasText: /^\s*→\s*$/ }).first()
    },
    {
      name: "welcome-faq-container-button",
      locator: page.locator('[id$="faq"] button.btn-primary:visible, [id$="faq"] button:visible').first()
    },
    {
      name: "text-label-button",
      locator: page
        .locator('button:visible, [role="button"]:visible')
        .filter({ hasText: /→|➜|contin|connex|login|sign\s*in|enter|valider|submit|suiv|next|ok|acc[eé]der/i })
        .filter({ hasNotText: /task\s*portal/i })
        .first()
    },
    {
      name: "input-submit",
      locator: page.locator('input[type="submit"]:visible').first()
    },
    {
      name: "button-submit",
      locator: page.locator('button[type="submit"]:visible').first()
    }
  ];

  for (const candidate of candidates) {
    if ((await safeCount(candidate.locator)) > 0) {
      const label = await safeText(candidate.locator, 40);
      return { ...candidate, label };
    }
  }
  return null;
}

export async function tryEmailOnlyLogin(page, email, targetBoardUrl) {
  if (!email) return { attempted: false, authenticated: false, reason: "no-email-configured" };

  // Safety guard: never submit forms on a task detail page.
  if (isTaskDetailUrl(page.url())) {
    return { attempted: false, authenticated: false, reason: "blocked-on-task-page" };
  }

  // Avoid submitting anything if a password field is present.
  const passwordCount = await safeCount(page.locator('input[type="password"]:visible'));
  if (passwordCount > 0) {
    return { attempted: false, authenticated: false, reason: "password-required" };
  }

  // OutSystems welcome screen sets is_prod=true asynchronously after Config_is_production_flag.
  const emailLocator = page.locator(WELCOME_EMAIL_SELECTOR).first();
  try {
    await emailLocator.waitFor({ state: "visible", timeout: 12000 });
  } catch {
    const devBannerVisible = await safeIsVisible(page.locator('[id$="dev_signin"]:visible'));
    console.warn(`[Auth] Champ e-mail non visible sur ${page.url()} (bannière dev visible : ${devBannerVisible})`);
    return { attempted: false, authenticated: false, reason: "no-email-field", finalUrl: page.url() };
  }

  // Wait briefly if input is disabled during hydration.
  try {
    await emailLocator.waitFor({ state: "attached", timeout: 3000 });
  } catch {}

  await emailLocator.fill(email);
  // Ensure React/OutSystems bound the value without logging the email itself.
  const currentValueLength = typeof emailLocator.inputValue === "function"
    ? String(await emailLocator.inputValue()).trim().length
    : email.trim().length;
  if (currentValueLength === 0 && typeof emailLocator.type === "function") {
    await emailLocator.type(email, { delay: 10 });
  }

  const submitMatch = await resolveLoginSubmitButton(page);
  let submitMethod = "enter-fallback";
  let buttonLabel = "";
  let buttonEnabled = null;
  let verificationHttpStatus = null;

  // Listen (read-only) for the OutSystems verification action status without inspecting payload/email.
  const responseHandler = (response) => {
    const resUrl = response.url();
    if (/Welcome_User_Verification/i.test(resUrl)) {
      verificationHttpStatus = response.status();
    }
  };
  const canListenResponse = typeof page.on === "function" && typeof page.off === "function";
  if (canListenResponse) page.on("response", responseHandler);

  try {
    if (submitMatch) {
      submitMethod = submitMatch.name;
      buttonLabel = submitMatch.label;
      buttonEnabled = typeof submitMatch.locator.isEnabled === "function"
        ? await submitMatch.locator.isEnabled().catch(() => true)
        : true;

      if (!buttonEnabled && typeof submitMatch.locator.waitFor === "function") {
        // Wait briefly in case OutSystems enables the button after validation
        const waitEnd = Date.now() + 3000;
        while (Date.now() < waitEnd && !buttonEnabled) {
          await new Promise((r) => setTimeout(r, 200));
          buttonEnabled = await submitMatch.locator.isEnabled().catch(() => true);
        }
      }

      console.log(`[Auth] Soumission via bouton "${buttonLabel || submitMethod}" (sélecteur: ${submitMethod}, actif: ${buttonEnabled})`);
      if (!buttonEnabled) {
        return {
          attempted: false,
          authenticated: false,
          reason: "submit-button-disabled",
          submitMethod,
          buttonLabel,
          finalUrl: page.url()
        };
      }
      await submitMatch.locator.click();
    } else {
      console.warn("[Auth] Aucun bouton de connexion ciblé — repli sur touche Entrée.");
      await emailLocator.press("Enter");
    }

    // Poll for SPA navigation to /board, visible error message, or board elements.
    const pollDeadline = Date.now() + 18000;
    let portalError = "";
    let boardState = null;

    while (Date.now() < pollDeadline) {
      boardState = await inspectBoardState(page);
      if (boardState.onBoardUrl || boardState.hasMissions || boardState.hasNoTasks || boardState.loading) {
        break;
      }
      if (boardState.welcomeErrorText) {
        portalError = boardState.welcomeErrorText;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    if (verificationHttpStatus !== null) {
      console.log(`[Auth] Vérification portail HTTP ${verificationHttpStatus} (sans détail sensible).`);
    }

    if (portalError) {
      console.error(`[Auth] Message du portail après soumission : ${portalError}`);
      return {
        attempted: true,
        authenticated: false,
        reason: "portal-rejected-email",
        submitMethod,
        buttonLabel,
        verificationHttpStatus,
        portalError,
        finalUrl: page.url()
      };
    }

    // Wait for board hydration/data fetch only if navigation or board elements started.
    if (!boardState || boardState.onBoardUrl || boardState.loading || boardState.hasMissions || boardState.hasNoTasks) {
      boardState = await waitForBoardReady(page, 18000);
    }

    // Only navigate manually to /board if we aren't already there and OutSystems didn't show an error.
    if (!boardState.confirmed && targetBoardUrl && !isBoardUrl(page.url()) && !isWelcomeUrl(page.url())) {
      await page.goto(targetBoardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
      boardState = await waitForBoardReady(page, 15000);
    }

    if (!boardState.confirmed) {
      const diagError = boardState.welcomeErrorText ? ` | message portail: ${boardState.welcomeErrorText}` : "";
      console.warn(
        `[Auth] Diagnostic post-clic — url: ${boardState.url} | état: ${boardState.status} | loading: ${boardState.loading} | filters: ${boardState.hasBoardChrome} | noTasks: ${boardState.hasNoTasks} | missions: ${boardState.missionCount}${diagError}`
      );
    }

    const reason = boardState.confirmed
      ? (boardState.hasMissions ? "ok" : boardState.hasNoTasks ? "ok-empty-board" : "ok-board-chrome")
      : (boardState.onWelcomeUrl ? "stayed-on-welcome" : "board-not-visible-after-login");

    return {
      attempted: true,
      authenticated: boardState.confirmed,
      reason,
      submitMethod,
      buttonLabel,
      verificationHttpStatus,
      boardStatus: boardState.status,
      finalUrl: boardState.url
    };
  } finally {
    if (canListenResponse) page.off("response", responseHandler);
  }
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

export async function getGitHubOidcToken(audience) {
  const reqUrl = String(process.env.ACTIONS_ID_TOKEN_REQUEST_URL || "").trim();
  const reqToken = String(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || "").trim();
  if (!reqUrl || !reqToken) return "";

  const url = new URL(reqUrl);
  if (audience) url.searchParams.set("audience", audience);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url.href, {
      headers: {
        authorization: `Bearer ${reqToken}`,
        accept: "application/json"
      },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`OIDC HTTP ${response.status}`);
    }
    const data = await response.json();
    return String((data && data.value) || "").trim();
  } finally {
    clearTimeout(timer);
  }
}

export async function pushToIngestApi(ingestUrl, bearerToken, trigger, missions) {
  if (!ingestUrl) return { skipped: true, reason: "no-ingest-url" };
  if (!bearerToken) return { skipped: true, reason: "no-oidc-token" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(ingestUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ trigger, snapshot: true, missions })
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

async function openBrowserContext(headless, ephemeral) {
  if (ephemeral) {
    const browser = await chromium.launch({ headless });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    return {
      context,
      close: async () => {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
      }
    };
  }
  const context = await chromium.launchPersistentContext(PROFILE_PATH, {
    headless,
    viewport: { width: 1440, height: 900 }
  });
  return {
    context,
    close: async () => {
      await context.close().catch(() => {});
    }
  };
}

export async function collectPortalMissions(config, options = {}) {
  if (collectionInProgress) {
    const err = new Error("Une collecte est déjà en cours.");
    err.code = "COLLECTION_BUSY";
    throw err;
  }
  collectionInProgress = true;

  const trigger = options.trigger || process.env.COLLECT_TRIGGER || "scheduled";
  const saveBoardMht = options.saveBoardMht ?? config.saveBoardMht ?? true;
  const saveTaskMht = options.saveTaskMht ?? config.saveTaskMht ?? false;
  const headless = options.headless ?? config.headless ?? true;
  const ephemeral = options.ephemeralContext ?? config.ephemeralContext ?? false;
  const ingestUrl = options.ingestUrl ?? config.ingestUrl ?? "";
  const boardUrl = config.portalUrl;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  // Each run represents the live board: discard prior local snapshots before writing the new ones.
  await rm(ARCHIVES_PATH, { recursive: true, force: true });
  await rm(REPORTS_PATH, { recursive: true, force: true });
  await mkdir(ARCHIVES_PATH, { recursive: true });
  await mkdir(REPORTS_PATH, { recursive: true });

  console.log(`[Collecte] Démarrage (${trigger}) — contexte ${ephemeral ? "éphémère (CI)" : "persistant (local)"}`);
  const { context, close } = await openBrowserContext(headless, ephemeral);

  try {
    const page = context.pages()[0] ?? await context.newPage();

    console.log(`[Portail] Ouverture de ${boardUrl}`);
    let boardResponse = null;
    try {
      boardResponse = await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    } catch (error) {
      console.error(`[Portail] Portail inaccessible : ${error.message}`);
      throw error;
    }
    const statusCode = boardResponse ? boardResponse.status() : null;
    if (statusCode && statusCode >= 400) {
      console.error(`[Portail] Portail inaccessible (HTTP ${statusCode})`);
      throw new Error(`Portail inaccessible (HTTP ${statusCode})`);
    }
    console.log(`[Portail] Portail accessible (HTTP ${statusCode ?? "ok"})`);

    try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
    await page.waitForTimeout(1000);

    // Wait briefly to let board either load or redirect client-side to /welcome
    let boardState = await inspectBoardState(page);
    if (!boardState.confirmed && !boardState.onWelcomeUrl) {
      boardState = await waitForBoardReady(page, 8000);
    }

    let boardReady = boardState.confirmed;
    let authStatus = "not-required";

    if (boardReady) {
      console.log(`[Auth] Aucune connexion requise (tableau déjà accessible, état : ${boardState.status}).`);
    } else if (config.portalEmail) {
      console.log(`[Auth] Tableau non visible (URL : ${boardState.url}, état : ${boardState.status}) — tentative d'authentification par e-mail uniquement...`);
      let loginResult = await tryEmailOnlyLogin(page, config.portalEmail, boardUrl);
      if (!loginResult.attempted && config.portalWelcomeUrl && !isWelcomeUrl(page.url())) {
        console.log(`[Portail] Navigation vers la page d'accueil ${config.portalWelcomeUrl}`);
        await page.goto(config.portalWelcomeUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
        try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
        loginResult = await tryEmailOnlyLogin(page, config.portalEmail, boardUrl);
      }

      const skipExtraWait = ["portal-rejected-email", "submit-button-disabled", "stayed-on-welcome"].includes(loginResult.reason);
      boardState = skipExtraWait ? await inspectBoardState(page) : await waitForBoardReady(page, 8000);
      boardReady = Boolean(loginResult.authenticated) || boardState.confirmed;

      if (boardReady) {
        authStatus = boardState.hasMissions ? "authenticated" : "authenticated-empty";
        console.log(`[Auth] Authentification réussie (e-mail uniquement, état tableau : ${boardState.status}).`);
      } else {
        authStatus = `failed:${loginResult.reason || "unknown"}`;
        console.error(`[Auth] Authentification non confirmée (${loginResult.reason || "inconnu"}) — URL actuelle : ${page.url()}`);
      }
    } else {
      authStatus = "missing-email";
      console.warn("[Auth] Tableau non visible et PORTAL_EMAIL non renseigné.");
    }

    let boardArchive = null;
    if (saveBoardMht) {
      const boardFile = "board.mht";
      await captureMhtml(context, page, path.join(ARCHIVES_PATH, boardFile));
      boardArchive = `archives/${boardFile}`;
      console.log(`[Collecte] Archive tableau enregistrée : ${boardArchive}`);
    }

    // Prefer structured OutSystems extraction, falling back to generic card extraction
    let missions = await page.evaluate(collectStructuredPortalMissions);
    if (!missions.length) {
      const cards = await page.evaluate(collectMissionCards);
      missions = extractMissions(cards);
    }

    if (!missions.length && !boardReady) {
      const msg = "Accès au tableau des missions non confirmé. Vérifie PORTAL_EMAIL ou l'archive diagnostic MHT.";
      console.error(`[Collecte] Échec : ${msg}`);
      throw new Error(msg);
    }

    for (const mission of missions) {
      mission.bonusEUR = readTaskPayment(mission.rawText).bonusEUR;
      if (!validBonus(mission)) mission.bonusEUR = null;
    }
    let taskArchivesCreated = 0;
    let skippedBelowMinCount = 0;
    if (!missions.length && boardReady) {
      console.log("[Collecte] Tableau authentifié confirmé, mais aucune mission disponible actuellement (0 mission).");
    } else if (saveTaskMht) {
      for (const mission of missions) {
        if (evaluateTaskAmountEligibility(mission.amountEUR).excludedBelowMinimum) {
          skippedBelowMinCount += 1;
          continue;
        }
        if (!mission.url || !isTaskDetailUrl(mission.url)) continue;
        try {
          // Read-only navigation + MHTML snapshot (no click, no form submission)
          await page.goto(mission.url, { waitUntil: "domcontentloaded", timeout: 60000 });
          try { await page.waitForLoadState("networkidle", { timeout: 12000 }); } catch {}
          await page.waitForTimeout(800);
          const payment = readTaskPayment(await page.locator("body").innerText(), true);
          if (payment.taskId === mission.taskId && payment.amountEUR === mission.amountEUR && validBonus(payment)) {
            mission.bonusEUR = payment.bonusEUR;
          }
          const target = path.join(ARCHIVES_PATH, `task-${safeFilename(mission.taskId)}.mht`);
          await captureMhtml(context, page, target);
          taskArchivesCreated += 1;
        } catch (error) {
          console.error(`[Collecte] Mission ${mission.taskId}: capture MHT échouée — ${error.message}`);
        }
      }
    }

    console.log(`[Collecte] Collecte réussie : ${missions.length} mission(s) extraite(s), ${taskArchivesCreated} archive(s) mission MHT${skippedBelowMinCount ? `, ${skippedBelowMinCount} exclue(s) (< 30 €)` : ""}.`);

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
      authStatus,
      boardStatus: boardState.status,
      boardUrl,
      boardArchive,
      missionCount: missions.length,
      archivesCreated: taskArchivesCreated,
      ranking: ranked
    };

    const reportPath = path.join(REPORTS_PATH, "missions-latest.json");
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

    let ingestStatus = { skipped: true, reason: "not-configured" };
    if (options.pushToIngest !== false && ingestUrl) {
      let bearerToken = String(options.bearerToken || options.oidcToken || "").trim();
      if (!bearerToken) {
        try {
          const audience = new URL(ingestUrl).origin;
          bearerToken = await getGitHubOidcToken(audience);
        } catch (oidcErr) {
          console.error(`[Ingestion] Échec obtention OIDC GitHub : ${oidcErr.message}`);
        }
      }
      if (!bearerToken) {
        ingestStatus = { skipped: true, reason: "no-oidc-token" };
        console.error(`[Ingestion] Ignorée : jeton OIDC GitHub indisponible pour ${ingestUrl}`);
      } else {
        try {
          // Send an explicit full snapshot, including an authenticated empty board.
          ingestStatus = await pushToIngestApi(ingestUrl, bearerToken, trigger, missions);
          console.log(`[Ingestion] Snapshot synchronisé : ${ingestStatus.result?.accepted ?? missions.length} mission(s) disponibles.`);
        } catch (err) {
          ingestStatus = { skipped: false, error: err.message };
          console.error(`[Ingestion] Échec d'envoi vers ${ingestUrl} : ${err.message}`);
        }
      }
    } else {
      console.log("[Ingestion] Ignorée (INGEST_URL non configuré).");
    }

    return {
      trigger,
      collectedAt,
      authStatus,
      boardStatus: boardState.status,
      boardArchive,
      reportPath: `reports/missions-${stamp}.json`,
      archivesCreated: taskArchivesCreated,
      missionCount: missions.length,
      missions,
      ranking: ranked,
      ingestStatus
    };
  } finally {
    await close();
    collectionInProgress = false;
  }
}
