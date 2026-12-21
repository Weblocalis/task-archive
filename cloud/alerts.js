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
  { existingTaskIds = new Set(), alreadyNotifiedIds = new Set(), resolveCoords = null, routeLegFn = null } = {}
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
    if (existingTaskIds.has(m.taskId) || alreadyNotifiedIds.has(m.taskId)) continue;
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
