import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "./cloud/worker.js";

// Initialize SQLite database
const dbDir = path.resolve(".data");
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}
const dbPath = path.join(dbDir, "mission-radar.sqlite");
const sqliteDb = new DatabaseSync(dbPath);

// Execute all SQL migrations in deterministic order
try {
  const migrationsDir = path.resolve("cloud/migrations");
  if (fs.existsSync(migrationsDir)) {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const migration = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      sqliteDb.exec(migration);
    }
  }
  sqliteDb.exec(
    "CREATE TABLE IF NOT EXISTS mission_radar_settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL)"
  );
} catch (err) {
  console.error("[Database] Initialization warning:", err.message);
}

class D1Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new D1Statement(this.db, this.sql, params);
  }

  async run() {
    const stmt = this.db.prepare(this.sql);
    const result = stmt.run(...this.params);
    return { success: true, meta: result };
  }

  async first(column) {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params);
    if (!row) return null;
    if (column && typeof column === "string") {
      return row[column] ?? null;
    }
    return row;
  }

  async all() {
    const stmt = this.db.prepare(this.sql);
    const results = stmt.all(...this.params);
    return { results: Array.isArray(results) ? results : [] };
  }
}

class D1Database {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    return new D1Statement(this.db, sql);
  }

  async batch(statements) {
    this.db.exec("BEGIN TRANSACTION");
    try {
      const results = [];
      for (const stmt of statements) {
        if (stmt) {
          results.push(await stmt.run());
        }
      }
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql) {
    return this.db.exec(sql);
  }
}

const env = {
  DB: new D1Database(sqliteDb),
  ALLOWED_USER_EMAIL: process.env.ALLOWED_USER_EMAIL || "abdelhakmharzi@gmail.com",
  GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY || "Weblocalis/task-archive",
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || "",
  HOME_POSTCODE: process.env.HOME_POSTCODE || "17000",
  COLLECTION_SLOTS: process.env.COLLECTION_SLOTS || "08:00,08:15,08:30,08:45,09:00,09:15,09:30,09:45,10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,12:00,13:00,14:00,15:00,16:00,17:00,18:00",
  COLLECTOR_URL: process.env.COLLECTOR_URL || ""
};

const REMOTE_WORKER_URL = process.env.REMOTE_WORKER_URL || "https://task-archive.weblocalis.workers.dev";

async function syncWithRemoteWorker(authHeader = "") {
  try {
    const remoteHeaders = authHeader ? { authorization: authHeader } : {};
    const res = await fetch(`${REMOTE_WORKER_URL}/api/missions`, { headers: remoteHeaders });
    if (!res.ok) return { success: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    if (Array.isArray(data.missions) && data.missions.length > 0) {
      const insertStmt = sqliteDb.prepare("INSERT INTO missions (task_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at");
      for (const m of data.missions) {
        insertStmt.run(m.taskId, JSON.stringify(m), m.updatedAt || new Date().toISOString());
      }
    }
    const runsRes = await fetch(`${REMOTE_WORKER_URL}/api/runs`, { headers: remoteHeaders });
    if (runsRes.ok) {
      const runsData = await runsRes.json();
      if (Array.isArray(runsData.runs) && runsData.runs.length > 0) {
        sqliteDb.exec("DELETE FROM collection_runs");
        const runStmt = sqliteDb.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)");
        for (const r of runsData.runs) {
          runStmt.run(r.trigger, r.mission_count, r.created_at);
        }
      }
    }
    const setRes = await fetch(`${REMOTE_WORKER_URL}/api/settings`, { headers: remoteHeaders });
    if (setRes.ok) {
      const setData = await setRes.json();
      if (setData.settings) {
        sqliteDb.exec("CREATE TABLE IF NOT EXISTS mission_radar_settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL)");
        const setStmt = sqliteDb.prepare("INSERT OR REPLACE INTO mission_radar_settings (id, payload, updated_at) VALUES (1, ?, ?)");
        setStmt.run(JSON.stringify(setData.settings), new Date().toISOString());
      }
    }

    // Sync validated itinerary interventions using the signed-in Google Bearer token
    let itinCount = 0;
    if (authHeader) {
      const itinRes = await fetch(`${REMOTE_WORKER_URL}/api/itinerary`, {
        headers: remoteHeaders
      });
      if (itinRes.ok) {
        const itinData = await itinRes.json();
        if (Array.isArray(itinData.steps) && itinData.steps.length > 0) {
          sqliteDb.exec("DELETE FROM planned_interventions");
          const stmt = sqliteDb.prepare(`
            INSERT INTO planned_interventions (
              id, task_ref, title, address, postcode, city, latitude, longitude, geocode_verified,
              intervention_date, start_time, duration_minutes, amount_eur, notes, status,
              origin_address, origin_postcode, origin_city, origin_latitude, origin_longitude, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const s of itinData.steps) {
            stmt.run(
              s.id,
              s.taskRef || null,
              s.title || "Sans titre",
              s.address || null,
              s.postcode || null,
              s.city || null,
              s.latitude ?? null,
              s.longitude ?? null,
              s.geocodeVerified ? 1 : 0,
              s.date,
              s.startTime,
              s.durationMinutes || 60,
              s.amountEUR || 0,
              s.notes || null,
              s.status || "acceptée",
              s.originAddress || null,
              s.originPostcode || null,
              s.originCity || null,
              s.originLatitude ?? null,
              s.originLongitude ?? null,
              s.createdAt || new Date().toISOString(),
              s.updatedAt || new Date().toISOString()
            );
          }
          itinCount = itinData.steps.length;
        }
        if (itinData.settings) {
          sqliteDb.prepare(`
            INSERT OR REPLACE INTO itinerary_settings (id, start_address, start_postcode, start_city, start_latitude, start_longitude, safety_margin_minutes, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            itinData.settings.startAddress || null,
            itinData.settings.startPostcode || null,
            itinData.settings.startCity || null,
            itinData.settings.startLatitude ?? null,
            itinData.settings.startLongitude ?? null,
            itinData.settings.safetyMarginMinutes || 20,
            new Date().toISOString()
          );
        }
      }
    }

    return { success: true, count: data.missions?.length || 0, itineraryCount: itinCount, source: "remote" };
  } catch (err) {
    console.warn("[Remote Sync] Failed:", err.message);
    return { success: false, error: err.message };
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || "localhost:3000";
    const url = new URL(req.url || "/", `http://${host}`);

    if (url.pathname === "/api/sync-remote" && (req.method === "POST" || req.method === "GET")) {
      const authHeaders = new Headers();
      if (req.headers.cookie) authHeaders.set("cookie", String(req.headers.cookie));
      if (req.headers.authorization) authHeaders.set("authorization", String(req.headers.authorization));
      const sessionRes = await worker.fetch(new Request(`http://${host}/api/session`, { headers: authHeaders }), env);
      const sessionData = await sessionRes.json().catch(() => ({}));
      if (!sessionData || !sessionData.unlocked) {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const result = await syncWithRemoteWorker(String(req.headers.authorization || ""));
      res.statusCode = result.success ? 200 : 502;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(result));
      return;
    }

    let bodyBuffer = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      if (chunks.length > 0) {
        bodyBuffer = Buffer.concat(chunks);
      }
    }

    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      if (val !== undefined) {
        if (Array.isArray(val)) {
          for (const v of val) headers.append(key, v);
        } else {
          headers.set(key, val);
        }
      }
    }

    const webRequest = new Request(url.href, {
      method: req.method,
      headers,
      body: bodyBuffer && bodyBuffer.length > 0 ? bodyBuffer : null,
      duplex: "half"
    });

    const webResponse = await worker.fetch(webRequest, env);

    res.statusCode = webResponse.status;
    for (const [key, value] of webResponse.headers.entries()) {
      res.setHeader(key, value);
    }

    const responseBuffer = await webResponse.arrayBuffer();
    res.end(Buffer.from(responseBuffer));
  } catch (error) {
    console.error("[Server Error]", error);
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: error.message || "Internal Server Error" }));
  }
});

// Setup scheduled trigger runner (every minute checks slot)
let lastRunSlot = null;
setInterval(async () => {
  try {
    const now = new Date();
    const timeStr = new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Paris",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).format(now);
    const dateStr = now.toISOString().slice(0, 10);
    const slotKey = `${dateStr}_${timeStr}`;

    const slots = (env.COLLECTION_SLOTS || "").split(",").map((s) => s.trim());
    if (env.COLLECTOR_URL && slots.includes(timeStr) && lastRunSlot !== slotKey) {
      lastRunSlot = slotKey;
      if (typeof worker.scheduled === "function") {
        const dummyCtx = { waitUntil: (p) => p.catch((e) => console.error("[Cron]", e)) };
        await worker.scheduled({ scheduledTime: now.getTime() }, env, dummyCtx);
      }
    }
  } catch (err) {
    console.error("[Scheduler Error]", err);
  }
}, 30000);

const PORT = 3000;
const HOST = "0.0.0.0";

server.listen(PORT, HOST, () => {
  console.log(`Mission Radar server running at http://${HOST}:${PORT}`);
});
