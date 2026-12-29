import http from "node:http";
import { collectPortalMissions, loadCollectorConfig } from "./collector.js";
import { verifyFirebaseGoogleToken, verifyGitHubOidcToken } from "../cloud/auth.js";
import {
  DEFAULT_ALLOWED_OWNER_EMAIL,
  DEFAULT_GITHUB_REPOSITORY,
  FIREBASE_WEB_CONFIG
} from "../cloud/firebase-config.js";

const PORT = Number(process.env.COLLECTOR_PORT) || 8787;
const HOST = process.env.COLLECTOR_HOST || "0.0.0.0";
const ALLOWED_EMAIL = String(process.env.ALLOWED_USER_EMAIL || DEFAULT_ALLOWED_OWNER_EMAIL).trim().toLowerCase();
const ALLOWED_REPO = String(process.env.GITHUB_REPOSITORY || DEFAULT_GITHUB_REPOSITORY).trim();
const FIREBASE_PROJECT_ID = String(process.env.FIREBASE_PROJECT_ID || FIREBASE_WEB_CONFIG.projectId).trim();

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error("Payload too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function isAuthorizedCollectorRequest(req) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return false;
  const googleAuth = await verifyFirebaseGoogleToken(bearer, {
    projectId: FIREBASE_PROJECT_ID,
    allowedEmail: ALLOWED_EMAIL
  });
  if (googleAuth.ok) return true;
  const expectedAudiences = [
    String(process.env.OIDC_AUDIENCE || "").trim(),
    `https://${req.headers.host || "localhost"}`,
    "https://task-archive.weblocalis.workers.dev"
  ].filter(Boolean);
  const oidc = await verifyGitHubOidcToken(bearer, {
    allowedRepository: ALLOWED_REPO,
    expectedAudiences
  });
  return Boolean(oidc);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health" && req.method === "GET") {
    return sendJson(res, 200, { status: "ok", service: "Mission Radar Collector" });
  }

  if ((url.pathname === "/" || url.pathname === "/collect") && req.method === "POST") {
    if (!(await isAuthorizedCollectorRequest(req))) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON" });
    }

    try {
      const { config } = await loadCollectorConfig();
      const saveTaskMht = typeof body.saveTaskMht === "boolean"
        ? body.saveTaskMht
        : (process.env.SAVE_TASK_MHT === "true");
      const result = await collectPortalMissions(config, {
        trigger: String(body.trigger || "collector-http").slice(0, 80),
        saveBoardMht: true,
        saveTaskMht,
        pushToIngest: false
      });

      // Payload format matches cloud/worker.js /api/ingest directly
      return sendJson(res, 200, {
        trigger: result.trigger,
        collectedAt: result.collectedAt,
        boardArchive: result.boardArchive,
        archivesCreated: result.archivesCreated,
        missions: result.missions
      });
    } catch (error) {
      const status = error.code === "COLLECTION_BUSY" ? 409 : 500;
      return sendJson(res, status, { error: error.message || "Collecte échouée" });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`Mission Radar Collector listening on http://${HOST}:${PORT}`);
});
