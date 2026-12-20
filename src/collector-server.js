import http from "node:http";
import { collectPortalMissions, loadCollectorConfig } from "./collector.js";

const PORT = Number(process.env.COLLECTOR_PORT) || 8787;
const HOST = process.env.COLLECTOR_HOST || "0.0.0.0";
const INGEST_TOKEN = String(process.env.INGEST_TOKEN || "").trim();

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health" && req.method === "GET") {
    return sendJson(res, 200, { status: "ok", service: "Mission Radar Collector" });
  }

  if ((url.pathname === "/" || url.pathname === "/collect") && req.method === "POST") {
    if (!INGEST_TOKEN) {
      return sendJson(res, 503, { error: "INGEST_TOKEN non configuré sur le collecteur" });
    }
    const auth = String(req.headers.authorization || "");
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token || token !== INGEST_TOKEN) {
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
  if (!INGEST_TOKEN) {
    console.warn("Attention: INGEST_TOKEN n'est pas défini — les requêtes POST /collect seront refusées.");
  }
});
