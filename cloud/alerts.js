// Pure ES module compatible with Cloudflare Workers and Node.js (zero node:* imports).
// Evaluates new collected missions against the nomadic itinerary and dispatches mobile alerts (Telegram / Webhook).

import {
  evaluateTaskAmountEligibility,
  evaluateCandidateInsertion,
  isValidCoords,
  parseCandidateSchedule
} from "./itinerary.js";

const ALERT_TIMEOUT_MS = 5000;
const MAX_ALERTS_PER_INGEST = 5;

function parseTimeToMinutes(hhmm) {
  const m = String(hhmm || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function getParisTimeMinutes(dateInput) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
  if (!Number.isFinite(dt.getTime())) return null;
  const formatted = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(dt);
  return parseTimeToMinutes(formatted);
}

export function isInQuietHours(dateInput, settings = {}) {
  if (!settings || !settings.alertQuietHoursEnabled) return false;
  const startMin = parseTimeToMinutes(settings.alertQuietStart || "22:00");
  const endMin = parseTimeToMinutes(settings.alertQuietEnd || "07:00");
  const nowMin = getParisTimeMinutes(dateInput);
  if (startMin === null || endMin === null || nowMin === null || startMin === endMin) return false;
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // Overnight quiet window (e.g. 22:00 -> 07:00)
  return nowMin >= startMin || nowMin < endMin;
}

function getParisDayAndMinutes(dateInput) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
  if (!Number.isFinite(dt.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(dt);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = Number(byType.year);
  const month = Number(byType.month);
  const day = Number(byType.day);
  const hour = Number(byType.hour);
  const minute = Number(byType.minute);
  if (![year, month, day, hour, minute].every(Number.isFinite)) return null;
  return {
    dayEpoch: Date.UTC(year, month - 1, day),
    minutes: hour * 60 + minute
  };
}

export function getCollectionWindowBounds(slotsString = "") {
  const parsed = String(slotsString || "")
    .split(",")
    .map((s) => parseTimeToMinutes(s.trim()))
    .filter((m) => m !== null)
    .sort((a, b) => a - b);
  if (!parsed.length) {
    return { startMin: 8 * 60, endMin: 18 * 60 + 30 };
  }
  return {
    startMin: parsed[0],
    endMin: Math.min(24 * 60, parsed[parsed.length - 1] + 30)
  };
}

export function evaluateCollectionStaleness({
  lastRunAt,
  nowDate = new Date(),
  slotsString = "",
  thresholdHours = 6
} = {}) {
  const now = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const threshold = Math.max(1, Number(thresholdHours) || 6);
  const { startMin, endMin } = getCollectionWindowBounds(slotsString);
  const nowInfo = getParisDayAndMinutes(now);
  const inActiveWindow = Boolean(
    nowInfo && nowInfo.minutes >= startMin && nowInfo.minutes < endMin
  );
  if (!lastRunAt || !nowInfo) {
    return {
      inActiveWindow,
      windowStartMin: startMin,
      windowEndMin: endMin,
      activeElapsedHours: null,
      wallAgeHours: null,
      isStale: false,
      shouldAlert: false
    };
  }
  const lastDt = new Date(lastRunAt);
  const lastInfo = getParisDayAndMinutes(lastDt);
  if (!lastInfo || !Number.isFinite(lastDt.getTime())) {
    return {
      inActiveWindow,
      windowStartMin: startMin,
      windowEndMin: endMin,
      activeElapsedHours: null,
      wallAgeHours: null,
      isStale: false,
      shouldAlert: false
    };
  }

  const wallAgeHours = Math.max(0, Math.round(((now.getTime() - lastDt.getTime()) / 3600000) * 10) / 10);
  if (now.getTime() <= lastDt.getTime()) {
    return {
      inActiveWindow,
      windowStartMin: startMin,
      windowEndMin: endMin,
      activeElapsedHours: 0,
      wallAgeHours: 0,
      isStale: false,
      shouldAlert: false
    };
  }

  const dayDiff = Math.round((nowInfo.dayEpoch - lastInfo.dayEpoch) / 86400000);
  let activeMinutes = 0;
  if (dayDiff <= 0) {
    activeMinutes = Math.max(0, Math.min(nowInfo.minutes, endMin) - Math.max(lastInfo.minutes, startMin));
  } else {
    const firstDayRem = Math.max(0, endMin - Math.max(lastInfo.minutes, startMin));
    const fullMiddleDays = Math.max(0, dayDiff - 1) * Math.max(0, endMin - startMin);
    const lastDayElapsed = Math.max(0, Math.min(nowInfo.minutes, endMin) - startMin);
    activeMinutes = firstDayRem + fullMiddleDays + lastDayElapsed;
  }

  const activeElapsedHours = Math.round((activeMinutes / 60) * 10) / 10;
  const isStale = activeMinutes >= threshold * 60;
  const shouldAlert = inActiveWindow && isStale;
  return {
    inActiveWindow,
    windowStartMin: startMin,
    windowEndMin: endMin,
    activeElapsedHours,
    wallAgeHours,
    isStale,
    shouldAlert
  };
}

export async function ensureAlertsSchema(env) {
  if (!env || !env.DB) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS mission_alerts (" +
      "task_id TEXT PRIMARY KEY, " +
      "title TEXT NOT NULL, " +
      "postcode TEXT, " +
      "verdict TEXT NOT NULL, " +
      "marginal_hourly_eur REAL, " +
      "net_eur REAL, " +
      "delta_distance_km REAL, " +
      "channel TEXT NOT NULL, " +
      "status TEXT NOT NULL, " +
      "error_message TEXT, " +
      "created_at TEXT NOT NULL)"
  ).run();
}

export function getAlertChannelStatus(env = {}) {
  const hasTelegram = Boolean(String(env.TELEGRAM_BOT_TOKEN || "").trim() && String(env.TELEGRAM_CHAT_ID || "").trim());
  const rawWebhook = String(env.ALERT_WEBHOOK_URL || "").trim();
  let hasWebhook = false;
  if (rawWebhook) {
    try {
      const u = new URL(rawWebhook);
      hasWebhook = u.protocol === "https:" || u.protocol === "http:";
    } catch {
      hasWebhook = false;
    }
  }
  return { telegram: hasTelegram, webhook: hasWebhook };
}

function escapeHtml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildNavUrls(item) {
  const lat = Number(item && item.latitude);
  const lon = Number(item && item.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0)) {
    return {
      mapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`,
      wazeUrl: `https://waze.com/ul?ll=${lat},${lon}&navigate=yes`
    };
  }
  const q = [item && item.address, item && item.postcode, item && item.city].filter(Boolean).join(" ").trim();
  if (!q) return { mapsUrl: "", wazeUrl: "" };
  const enc = encodeURIComponent(q);
  return {
    mapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${enc}`,
    wazeUrl: `https://waze.com/ul?q=${enc}&navigate=yes`
  };
}

function formatEuro(v) {
  if (!Number.isFinite(v)) return "—";
  return `${v.toFixed(2).replace(".", ",")} €`;
}

export function formatTelegramAlertMessage(alertItem) {
  const ev = alertItem.evaluation || {};
  const m = alertItem.mission || {};
  const icon = ev.verdict === "Rentabilité améliorée par regroupement"
    ? "⭐"
    : ev.verdict === "Risque de retard"
      ? "⚠️"
      : "🟢";
  const when = ev.date && ev.startTime
    ? `${ev.date.split("-").reverse().join("/")} à ${ev.startTime}`
    : (m.scheduledAt || "Horaire non précisé");
  const durLabel = ev.durationMinutes ? ` (${Math.round((ev.durationMinutes / 60) * 10) / 10} h)` : "";
  const detourStr = Number.isFinite(ev.deltaDistanceKm)
    ? `${ev.deltaDistanceKm >= 0 ? "+" : ""}${ev.deltaDistanceKm} km`
    : "—";
  const originHint = ev.prevStep && ev.prevStep.title ? ` depuis « ${ev.prevStep.title} »` : "";
  const { mapsUrl, wazeUrl } = buildNavUrls({
    latitude: ev.latitude ?? m.latitude,
    longitude: ev.longitude ?? m.longitude,
    postcode: m.postcode,
    city: m.city
  });

  const classicInfo = Number.isFinite(ev.classicEffectiveHourlyEUR)
    ? `📌 Classique (${ev.classicOriginPostcode ? `depuis ${escapeHtml(ev.classicOriginPostcode)}` : "base"}) : ${formatEuro(ev.classicEffectiveHourlyEUR)}/h${ev.classicRankLabel ? ` (${escapeHtml(ev.classicRankLabel)})` : ""}`
    : (ev.classicRankLabel ? `📌 Classique : ${escapeHtml(ev.classicRankLabel)}` : "");

  const lines = [
    `${icon} <b>${escapeHtml(ev.verdict || "Nouvelle mission")}</b>`,
    `<b>${escapeHtml(m.title || "Mission TaskRabbit")}</b>${m.postcode ? ` (${escapeHtml(m.postcode)})` : ""}`,
    `🗓 ${escapeHtml(when + durLabel)}`,
    `💶 Brut : <b>${formatEuro(ev.amountEUR)}</b> · Net marginal : <b>${formatEuro(ev.marginalNetEUR)}</b> · Taux marginal : <b>${formatEuro(ev.marginalHourlyEUR)}/h</b>`,
    ev.bonusEUR > 0 ? `Prime incluse : <b>${formatEuro(ev.bonusEUR)}</b> (versée séparément)` : "",
    `🛣 Détour : <b>${escapeHtml(detourStr)}</b>${escapeHtml(originHint)}${ev.routingEstimated ? " (estimation Haversine)" : ""}`,
    classicInfo,
    ev.reason ? `ℹ️ ${escapeHtml(ev.reason)}` : ""
  ].filter(Boolean);

  const links = [];
  if (m.url && /^https?:\/\//i.test(m.url)) links.push(`<a href="${escapeHtml(m.url)}">Ouvrir la mission</a>`);
  if (mapsUrl) links.push(`<a href="${escapeHtml(mapsUrl)}">Google Maps</a>`);
  if (wazeUrl) links.push(`<a href="${escapeHtml(wazeUrl)}">Waze</a>`);
  if (links.length) lines.push(links.join(" · "));

  return lines.join("\n");
}

export function formatTelegramDailyDigestMessage(digest = {}) {
  const dateLabel = String(digest.dateLabel || "Aujourd'hui").trim();
  const nextSteps = Array.isArray(digest.nextSteps) ? digest.nextSteps : [];
  const warnings = Array.isArray(digest.warnings) ? digest.warnings : [];
  const opportunities = Array.isArray(digest.topOpportunities) ? digest.topOpportunities : [];

  const lines = [`☀️ <b>Résumé Mission Radar — ${escapeHtml(dateLabel)}</b>`];

  if (nextSteps.length) {
    lines.push("", "<b>📅 Prochaines interventions</b>");
    for (const s of nextSteps.slice(0, 4)) {
      const place = [s.postcode, s.city].filter(Boolean).join(" ").trim();
      const dep = s.recommendedDepartureTime ? ` · départ ${s.recommendedDepartureTime}` : "";
      const when = s.date ? `${s.date.split("-").reverse().join("/")} ${s.startTime || ""}`.trim() : (s.startTime || "");
      lines.push(`• <b>${escapeHtml(s.title || "Intervention")}</b> — ${escapeHtml(when)}${place ? ` (${escapeHtml(place)})` : ""}${escapeHtml(dep)}`);
    }
    const first = nextSteps[0];
    const { mapsUrl, wazeUrl } = buildNavUrls(first);
    const navLinks = [];
    if (mapsUrl) navLinks.push(`<a href="${escapeHtml(mapsUrl)}">Google Maps</a>`);
    if (wazeUrl) navLinks.push(`<a href="${escapeHtml(wazeUrl)}">Waze</a>`);
    if (navLinks.length) lines.push(`🧭 1re étape : ${navLinks.join(" · ")}`);
  } else {
    lines.push("", "📅 Aucune intervention acceptée à venir.");
  }

  if (warnings.length) {
    lines.push("", `⚠️ <b>${warnings.length} alerte(s) planning</b>`);
    for (const w of warnings.slice(0, 4)) {
      lines.push(`• ${escapeHtml(w.title || "Étape")} : ${escapeHtml(w.message || "Conflit ou marge serrée")}`);
    }
  } else if (nextSteps.length) {
    lines.push("", "✅ Aucun conflit d'horaire ni trajet serré détecté.");
  }

  if (opportunities.length) {
    lines.push("", "<b>⭐ Meilleures opportunités (≥ 30 €)</b>");
    for (const m of opportunities.slice(0, 3)) {
      const rateStr = Number.isFinite(m.effectiveHourlyEUR) ? `${formatEuro(m.effectiveHourlyEUR)}/h` : "—";
      const amtStr = Number.isFinite(m.amountEUR) ? formatEuro(m.amountEUR) : "—";
      const star = m.trackingStatus === "a_suivre" ? "★ " : "";
      lines.push(`• ${star}<b>${escapeHtml(m.title || "Mission")}</b> (${escapeHtml(m.postcode || "CP ?")}) — ${escapeHtml(amtStr)} · ${escapeHtml(rateStr)}`);
    }
  } else {
    lines.push("", "ℹ️ Aucune opportunité admissible disponible pour le moment.");
  }

  return lines.join("\n");
}

export async function dispatchDailyDigest(digest, env = {}) {
  const channels = getAlertChannelStatus(env);
  if (!channels.telegram && !channels.webhook) {
    return { sent: false, channel: "none", results: [], errors: ["Aucun canal Telegram ou Webhook configuré."] };
  }

  const results = [];
  const usedChannels = [];
  const errors = [];
  const htmlMessage = formatTelegramDailyDigestMessage(digest);

  if (channels.telegram) {
    usedChannels.push("telegram");
    const token = String(env.TELEGRAM_BOT_TOKEN).trim();
    const chatId = String(env.TELEGRAM_CHAT_ID).trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlMessage,
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`Telegram HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`);
      }
      results.push({ channel: "telegram", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Telegram";
      errors.push(msg);
      results.push({ channel: "telegram", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  if (channels.webhook) {
    usedChannels.push("webhook");
    const webhookUrl = String(env.ALERT_WEBHOOK_URL).trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const headers = { "content-type": "application/json", accept: "application/json" };
      if (env.ALERT_WEBHOOK_SECRET) {
        headers["x-missionradar-secret"] = String(env.ALERT_WEBHOOK_SECRET).trim();
      }
      const nextCount = Array.isArray(digest.nextSteps) ? digest.nextSteps.length : 0;
      const warnCount = Array.isArray(digest.warnings) ? digest.warnings.length : 0;
      const oppCount = Array.isArray(digest.topOpportunities) ? digest.topOpportunities.length : 0;
      const plainSummary = `Résumé Mission Radar (${digest.dateLabel || "Aujourd'hui"}) : ${nextCount} intervention(s), ${warnCount} alerte(s), ${oppCount} opportunité(s).`;
      const res = await fetch(webhookUrl, {
        method: "POST",
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          event: "daily_digest",
          sentAt: new Date().toISOString(),
          message: plainSummary,
          text: plainSummary,
          digest: {
            dateLabel: digest.dateLabel || "Aujourd'hui",
            nextStepsCount: nextCount,
            warningsCount: warnCount,
            opportunitiesCount: oppCount
          }
        })
      });
      if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
      results.push({ channel: "webhook", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Webhook";
      errors.push(msg);
      results.push({ channel: "webhook", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    sent: results.some((r) => r.ok),
    channel: usedChannels.join("+") || "none",
    results,
    errors
  };
}

export function formatTelegramStaleCollectorMessage(info = {}) {
  const threshold = Number(info.thresholdHours) || 6;
  const activeVal = Number.isFinite(info.activeElapsedHours) ? info.activeElapsedHours : info.ageHours;
  const ageLabel = Number.isFinite(activeVal) ? `${activeVal} h` : "inconnue";
  const lastRunText = info.lastRunAt ? escapeHtml(String(info.lastRunAt)) : "aucune collecte enregistrée";
  const lines = [
    "⚠️ <b>Alerte collecte Mission Radar</b>",
    `Aucune nouvelle collecte réussie depuis <b>${escapeHtml(ageLabel)}</b> sur les créneaux actifs (seuil : ${escapeHtml(threshold)} h).`,
    `Dernière collecte : ${lastRunText}`
  ];
  if (info.lastTrigger) {
    lines.push(`Dernier déclencheur : ${escapeHtml(String(info.lastTrigger))}`);
  }
  lines.push("Vérifie le workflow GitHub Actions ou le collecteur configuré.");
  return lines.join("\n");
}

export async function dispatchStaleCollectorAlert(info = {}, env = {}) {
  const channels = getAlertChannelStatus(env);
  if (!channels.telegram && !channels.webhook) {
    return { sent: false, channel: "none", errors: ["Aucun canal Telegram ou Webhook configuré."] };
  }

  const results = [];
  const usedChannels = [];
  const errors = [];

  if (channels.telegram) {
    usedChannels.push("telegram");
    const token = String(env.TELEGRAM_BOT_TOKEN).trim();
    const chatId = String(env.TELEGRAM_CHAT_ID).trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: formatTelegramStaleCollectorMessage(info),
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`Telegram HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`);
      }
      results.push({ channel: "telegram", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Telegram";
      errors.push(msg);
      results.push({ channel: "telegram", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  if (channels.webhook) {
    usedChannels.push("webhook");
    const webhookUrl = String(env.ALERT_WEBHOOK_URL).trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const headers = { "content-type": "application/json", accept: "application/json" };
      if (env.ALERT_WEBHOOK_SECRET) {
        headers["x-missionradar-secret"] = String(env.ALERT_WEBHOOK_SECRET).trim();
      }
      const threshold = Number(info.thresholdHours) || 6;
      const ageLabel = Number.isFinite(info.ageHours) ? `${info.ageHours} h` : "inconnue";
      const plainSummary = `Alerte collecte Mission Radar : aucune collecte réussie depuis ${ageLabel} (seuil ${threshold} h).`;
      const res = await fetch(webhookUrl, {
        method: "POST",
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          event: "stale_collector",
          sentAt: new Date().toISOString(),
          message: plainSummary,
          text: plainSummary,
          thresholdHours: threshold,
          ageHours: info.ageHours ?? null,
          lastRunAt: info.lastRunAt || null
        })
      });
      if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
      results.push({ channel: "webhook", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Webhook";
      errors.push(msg);
      results.push({ channel: "webhook", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    sent: results.some((r) => r.ok),
    channel: usedChannels.join("+") || "none",
    results,
    errors
  };
}


export async function dispatchAlertNotification(alertItem, env = {}) {
  const channels = getAlertChannelStatus(env);
  if (!channels.telegram && !channels.webhook) {
    return { sent: false, channel: "none", errors: ["Aucun canal Telegram ou Webhook configuré."] };
  }

  const results = [];
  const usedChannels = [];
  const errors = [];

  if (channels.telegram) {
    usedChannels.push("telegram");
    const token = String(env.TELEGRAM_BOT_TOKEN).trim();
    const chatId = String(env.TELEGRAM_CHAT_ID).trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: formatTelegramAlertMessage(alertItem),
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`Telegram HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`);
      }
      results.push({ channel: "telegram", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Telegram";
      errors.push(msg);
      results.push({ channel: "telegram", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  if (channels.webhook) {
    usedChannels.push("webhook");
    const webhookUrl = String(env.ALERT_WEBHOOK_URL).trim();
    const ev = alertItem.evaluation || {};
    const m = alertItem.mission || {};
    const { mapsUrl, wazeUrl } = buildNavUrls({
      latitude: ev.latitude ?? m.latitude,
      longitude: ev.longitude ?? m.longitude,
      postcode: m.postcode,
      city: m.city
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ALERT_TIMEOUT_MS);
    try {
      const headers = { "content-type": "application/json", accept: "application/json" };
      if (env.ALERT_WEBHOOK_SECRET) {
        headers["x-missionradar-secret"] = String(env.ALERT_WEBHOOK_SECRET).trim();
      }
      const plainSummary =
        `${ev.verdict || "Nouvelle mission"} — ${m.title || "Mission"} (${m.postcode || "?"}) · ` +
        `Taux marginal ${formatEuro(ev.marginalHourlyEUR)}/h · Détour ${Number.isFinite(ev.deltaDistanceKm) ? `${ev.deltaDistanceKm} km` : "—"}`;
      const res = await fetch(webhookUrl, {
        method: "POST",
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          event: alertItem.isTest ? "mission_alert_test" : "mission_alert",
          sentAt: new Date().toISOString(),
          title: m.title || "Mission TaskRabbit",
          message: plainSummary,
          text: plainSummary,
          mission: {
            taskId: m.taskId || null,
            title: m.title || "",
            postcode: m.postcode || "",
            scheduledAt: m.scheduledAt || null,
            durationHours: m.durationHours ?? null,
            amountEUR: m.amountEUR ?? null,
            url: m.url || "",
            mapsUrl,
            wazeUrl
          },
          itineraryScore: {
            verdict: ev.verdict || "",
            compatible: Boolean(ev.compatible),
            marginalNetEUR: ev.marginalNetEUR ?? null,
            marginalHourlyEUR: ev.marginalHourlyEUR ?? null,
            deltaDistanceKm: ev.deltaDistanceKm ?? null,
            deltaTravelMinutes: ev.deltaTravelMinutes ?? null,
            prevStep: ev.prevStep || null,
            nextStep: ev.nextStep || null,
            reason: ev.reason || ""
          }
        })
      });
      if (!res.ok) {
        throw new Error(`Webhook HTTP ${res.status}`);
      }
      results.push({ channel: "webhook", ok: true });
    } catch (err) {
      const msg = (err && err.message) || "erreur Webhook";
      errors.push(msg);
      results.push({ channel: "webhook", ok: false, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    sent: results.some((r) => r.ok),
    channel: usedChannels.join("+") || "none",
    results,
    errors
  };
}

export async function selectQualifyingMissionAlerts(
  scoredMissions,
  itinerary,
  costSettings = {},
  { existingTaskIds = new Set(), alreadyNotifiedIds = new Set(), ignoredTaskIds = new Set(), resolveCoords = null, routeLegFn = null } = {}
) {
  const alertsEnabled = costSettings.alertsEnabled !== false;
  if (!alertsEnabled) return [];

  const minHourly = Number.isFinite(Number(costSettings.alertMinHourlyEUR))
    ? Number(costSettings.alertMinHourlyEUR)
    : Number(costSettings.lowHourlyRateEUR ?? 20);
  const includeRisk = Boolean(costSettings.alertIncludeRisk);

  const unseen = [];
  for (const m of scoredMissions || []) {
    if (!m || !m.taskId) continue;
    if (existingTaskIds.has(m.taskId) || alreadyNotifiedIds.has(m.taskId) || ignoredTaskIds.has(m.taskId)) continue;
    if (m.trackingStatus === "ignoree") continue;
    if (m.excluded || !evaluateTaskAmountEligibility(m.amountEUR).eligible) continue;
    if (m.rankLabel === "Département non autorisé") continue;
    unseen.push(m);
  }
  if (!unseen.length) return [];

  const qualifying = [];
  for (const m of unseen) {
    let enriched = m;
    if (!isValidCoords(m.latitude, m.longitude) && resolveCoords && /^\d{5}$/.test(String(m.postcode || "").trim())) {
      const coords = await resolveCoords(String(m.postcode).trim());
      if (coords && isValidCoords(coords.latitude, coords.longitude)) {
        enriched = { ...m, latitude: coords.latitude, longitude: coords.longitude };
      }
    }

    // If the candidate lacks explicit schedule or coordinates for itinerary insertion, skip unreliable alerts
    if (!parseCandidateSchedule(enriched.scheduledAt) || !isValidCoords(enriched.latitude, enriched.longitude)) {
      continue;
    }

    const ev = await evaluateCandidateInsertion(enriched, itinerary, costSettings, routeLegFn);
    if (!ev || !ev.compatible) continue;
    if (ev.verdict === "Données insuffisantes" || ev.verdict === "Incompatible avec le planning") continue;
    if (!includeRisk && ev.verdict === "Risque de retard") continue;
    if (!Number.isFinite(ev.marginalHourlyEUR) || ev.marginalHourlyEUR < minHourly) continue;

    qualifying.push({ mission: enriched, evaluation: ev });
  }

  const verdictPriority = {
    "Rentabilité améliorée par regroupement": 1,
    "Compatible avec l'itinéraire": 2,
    "Compatible sous réserve de déplacement": 3,
    "Risque de retard": 4
  };
  qualifying.sort((a, b) => {
    const pa = verdictPriority[a.evaluation.verdict] || 9;
    const pb = verdictPriority[b.evaluation.verdict] || 9;
    if (pa !== pb) return pa - pb;
    return (b.evaluation.marginalHourlyEUR ?? 0) - (a.evaluation.marginalHourlyEUR ?? 0);
  });

  return qualifying.slice(0, MAX_ALERTS_PER_INGEST);
}
