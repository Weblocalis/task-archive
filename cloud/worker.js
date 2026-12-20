const allowedFields = ["taskId","title","url","scheduledAt","durationHours","amountEUR","postcode","distanceKm","roundTripKm","estimatedTravelHours","estimatedTravelCostEUR","netEUR","effectiveHourlyEUR","score","rankLabel","rawText"];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
function localTime(date) { return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date); }
async function cloudCoordinates(postcode, cache) {
  if (!postcode || !/^\d{5}$/.test(String(postcode))) return null;
  if (!cache.has(postcode)) cache.set(postcode, (async () => {
    const response = await fetch("https://api-adresse.data.gouv.fr/search/?q=" + encodeURIComponent(postcode) + "&type=municipality&limit=1");
    if (!response.ok) return null;
    const data = await response.json();
    const coordinates = data.features && data.features[0] && data.features[0].geometry && data.features[0].geometry.coordinates;
    return coordinates ? { longitude: coordinates[0], latitude: coordinates[1] } : null;
  })());
  return cache.get(postcode);
}
function cloudDistanceKm(from, to) {
  if (!from || !to) return null;
  const rad = value => value * Math.PI / 180;
  const dLat = rad(to.latitude - from.latitude), dLon = rad(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.latitude)) * Math.cos(rad(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
async function cloudScore(mission, env, cache) {
  if (!env.HOME_POSTCODE || !mission.postcode) return mission;
  const base = await cloudCoordinates(env.HOME_POSTCODE, cache);
  const destination = await cloudCoordinates(String(mission.postcode), cache);
  const distanceKm = cloudDistanceKm(base, destination);
  const amount = Number(mission.amountEUR), duration = Number(mission.durationHours);
  if (distanceKm === null || !Number.isFinite(amount) || !Number.isFinite(duration) || duration <= 0) {
    return { ...mission, distanceKm, netEUR: null, effectiveHourlyEUR: null, score: null, rankLabel: "Données insuffisantes" };
  }
  const roundTripKm = distanceKm * 1.3 * 2;
  const travelHours = roundTripKm / 60;
  const travelCost = roundTripKm * 0.35;
  const netEUR = Math.round((amount - travelCost) * 100) / 100;
  const effectiveHourlyEUR = Math.round((netEUR / (duration + travelHours)) * 100) / 100;
  const rankLabel = distanceKm > 100 ? "Trop éloignée" : effectiveHourlyEUR < 20 ? "Peu rentable" : effectiveHourlyEUR >= 30 ? "Très rentable" : "À considérer";
  return { ...mission, distanceKm: Math.round(distanceKm * 10) / 10, roundTripKm: Math.round(roundTripKm * 10) / 10, estimatedTravelHours: Math.round(travelHours * 100) / 100, estimatedTravelCostEUR: Math.round(travelCost * 100) / 100, netEUR, effectiveHourlyEUR, score: Math.round(Math.max(0, effectiveHourlyEUR) * 2 - distanceKm * 0.15), rankLabel };
}
async function ingest(request, env) {
  if (!env.INGEST_TOKEN || request.headers.get("authorization") !== `Bearer ${env.INGEST_TOKEN}`) return json({ error: "Unauthorized" }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (!Array.isArray(body.missions) || body.missions.length > 200) return json({ error: "missions must be an array (max 200)" }, 400);
  const now = new Date().toISOString();
  const postcodeCache = new Map();
  const scoredMissions = await Promise.all(body.missions.map((m) => cloudScore(m, env, postcodeCache)));
  const statements = scoredMissions.map((m) => {
    if (!m || typeof m.taskId !== "string" || !m.taskId || m.taskId.length > 128) return null;
    const clean = Object.fromEntries(allowedFields.filter((k) => k in m).map((k) => [k, m[k]]));
    return env.DB.prepare("INSERT INTO missions (task_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at").bind(clean.taskId, JSON.stringify(clean), now);
  });
  if (statements.some((s) => !s)) return json({ error: "Every mission requires a valid taskId" }, 400);
  await env.DB.batch(statements);
  await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)").bind(String(body.trigger || "ingest").slice(0,80), body.missions.length, now).run();
  return json({ accepted: body.missions.length, collectedAt: now });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json({ status: "ok", service: "Mission Radar Cloud" });
    if (url.pathname === "/api/missions" && request.method === "GET") {
      const { results = [] } = await env.DB.prepare("SELECT payload, updated_at FROM missions ORDER BY updated_at DESC LIMIT 200").all();
      return json({ missions: results.map((r) => ({ ...JSON.parse(r.payload), updatedAt: r.updated_at })) });
    }
    if (url.pathname === "/api/runs" && request.method === "GET") {
      const { results = [] } = await env.DB.prepare("SELECT trigger, mission_count, created_at FROM collection_runs ORDER BY created_at DESC LIMIT 30").all();
      return json({ runs: results });
    }
    if (url.pathname === "/api/ingest" && request.method === "POST") return ingest(request, env);
    if (url.pathname === "/") return new Response(DASHBOARD, { headers: { "content-type": "text/html; charset=utf-8" } });
    return json({ error: "Not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    const time = localTime(new Date(event.scheduledTime));
    const slots = (env.COLLECTION_SLOTS || "08:00,09:00,10:00,14:00,16:00,18:00").split(",").map((s) => s.trim());
    if (!slots.includes(time)) return;
    if (!env.COLLECTOR_URL || !env.INGEST_TOKEN) {
      await env.DB.prepare("INSERT INTO collection_runs (trigger, mission_count, created_at) VALUES (?, ?, ?)").bind("scheduled:collector-not-configured", 0, new Date(event.scheduledTime).toISOString()).run();
      return;
    }
    ctx.waitUntil((async () => {
      const response = await fetch(env.COLLECTOR_URL, { method: "POST", headers: { authorization: `Bearer ${env.INGEST_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ trigger: `scheduled ${time}`, scheduledAt: new Date(event.scheduledTime).toISOString() }) });
      if (!response.ok) throw new Error(`Collector HTTP ${response.status}`);
      const payload = await response.text();
      const internal = new Request("https://mission-radar.internal/api/ingest", { method: "POST", headers: { authorization: `Bearer ${env.INGEST_TOKEN}`, "content-type": "application/json" }, body: payload });
      const result = await ingest(internal, env);
      if (!result.ok) throw new Error(`Ingest HTTP ${result.status}`);
    })());
  }
};
const DASHBOARD = "<!doctype html><html lang=\"fr\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Mission Radar</title><style>\n:root{color-scheme:dark;font:16px system-ui;background:#10141c;color:#edf2f7}body{margin:0;padding:24px;max-width:1100px;margin:auto}header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}h1{margin:0;font-size:1.6rem}.muted{color:#9ba8b8}.pill{border:1px solid #354153;border-radius:20px;padding:5px 10px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin:22px 0}.card{background:#1b2330;border:1px solid #2c3748;border-radius:12px;padding:16px}.metric{font-size:1.6rem;font-weight:700}input,select{background:#1b2330;color:inherit;border:1px solid #354153;border-radius:8px;padding:10px}table{width:100%;border-collapse:collapse;min-width:780px}th,td{text-align:left;padding:12px;border-bottom:1px solid #2c3748}th{color:#9ba8b8}main{overflow:auto}.status{color:#b6d7ff}a{color:#9ac8ff}button{background:#2b66c0;color:white;border:0;border-radius:8px;padding:9px 12px;cursor:pointer}@media(max-width:600px){body{padding:14px}}</style></head><body><header><div><h1>Mission Radar</h1><p class=\"muted\">Classement des missions — décision et acceptation manuelles.</p></div><button id=\"refresh\">Actualiser</button></header><section class=\"cards\"><div class=\"card\"><div class=\"muted\">Missions en base</div><div class=\"metric\" id=\"count\">—</div></div><div class=\"card\"><div class=\"muted\">Taux horaire estimé max</div><div class=\"metric\" id=\"best\">—</div></div><div class=\"card\"><div class=\"muted\">Dernière collecte</div><div id=\"last\" class=\"status\">—</div></div></section><p><input id=\"search\" placeholder=\"Filtrer code postal, mission…\" aria-label=\"Filtrer les missions\"> <select id=\"sort\" aria-label=\"Tri\"><option value=\"hourly\">Taux horaire décroissant</option><option value=\"date\">Date de mission</option><option value=\"distance\">Distance croissante</option></select></p><section class=\"card\" style=\"margin:16px 0\"><h2 style=\"margin-top:0;font-size:1.1rem\">Importer des missions</h2><p><label for=\"mhtFile\">Fichier TaskRabbit (.mht / .mhtml)</label></p><p><input id=\"mhtFile\" type=\"file\" accept=\".mht,.mhtml,message/rfc822\" style=\"width:min(100%,520px)\"></p><p class=\"muted\">Le fichier est analysé dans ton navigateur. Les missions extraites sont préparées dans le JSON ci-dessous ; clique ensuite sur Importer.</p><p class=\"muted\">Colle un JSON contenant une liste de missions. L'import nécessite le jeton INGEST_TOKEN configuré côté Worker. Le jeton est utilisé uniquement pour cette requête et n'est pas mémorisé.</p><label for=\"ingestToken\">Jeton d'ingestion</label><p><input id=\"ingestToken\" type=\"password\" autocomplete=\"off\" placeholder=\"INGEST_TOKEN\" style=\"width:min(100%,520px)\"></p><label for=\"missionJson\">Données JSON</label><p><textarea id=\"missionJson\" rows=\"8\" style=\"width:100%;box-sizing:border-box;font:13px monospace\" placeholder='{\"trigger\":\"manual\",\"missions\":[{\"taskId\":\"exemple-001\",\"title\":\"Montage de meubles\",\"url\":\"https://...\",\"scheduledAt\":\"2026-12-20T10:00:00.000Z\",\"durationHours\":2,\"amountEUR\":80,\"postcode\":\"45000\"}]}'></textarea></p><button id=\"importMissions\" type=\"button\">Importer</button> <span id=\"importStatus\" class=\"status\" role=\"status\" aria-live=\"polite\"></span></section><main><table><thead><tr><th>Mission</th><th>Date</th><th>CP</th><th>Distance</th><th>Prix</th><th>Net estimé</th><th>€/h estimé</th><th>Verdict</th><th>Portail</th></tr></thead><tbody id=\"rows\"><tr><td colspan=\"9\">Chargement…</td></tr></tbody></table></main><p class=\"muted\" id=\"notice\"></p><script>\nlet missions=[];const euro=n=>Number.isFinite(Number(n))?Number(n).toLocaleString(\"fr-FR\",{style:\"currency\",currency:\"EUR\"}):\"—\";const val=n=>Number.isFinite(Number(n))?Number(n):null;function render(){const q=document.querySelector(\"#search\").value.toLowerCase();const mode=document.querySelector(\"#sort\").value;let list=missions.filter(m=>(m.title+\" \"+m.postcode+\" \"+m.taskId).toLowerCase().includes(q));list.sort((a,b)=>mode===\"date\"?(Date.parse(a.scheduledAt||0)-Date.parse(b.scheduledAt||0)):mode===\"distance\"?(val(a.distanceKm)??1e9)-(val(b.distanceKm)??1e9):(val(b.effectiveHourlyEUR)??-1e9)-(val(a.effectiveHourlyEUR)??-1e9));document.querySelector(\"#rows\").innerHTML=list.map(m=>\\`<tr><td>\\${esc(m.title||\"Mission\")}</td><td>\\${m.scheduledAt?new Date(m.scheduledAt).toLocaleString(\"fr-FR\"):\"—\"}</td><td>\\${esc(m.postcode||\"—\")}</td><td>\\${val(m.distanceKm)===null?\"—\":m.distanceKm+\" km\"}</td><td>\\${euro(m.amountEUR)}</td><td>\\${euro(m.netEUR)}</td><td>\\${euro(m.effectiveHourlyEUR)}</td><td>\\${esc(m.rankLabel||\"À évaluer\")}</td><td>\\${m.url&&String(m.url).startsWith(\"https://\")?\\`<a href=\"\\${esc(m.url)}\" target=\"_blank\" rel=\"noopener noreferrer\">Voir</a>\\`:\"—\"}</td></tr>\\`).join(\"\")||'<tr><td colspan=\"9\">Aucune mission disponible.</td></tr>';document.querySelector(\"#count\").textContent=missions.length;const best=missions.reduce((n,m)=>Math.max(n,val(m.effectiveHourlyEUR)??-Infinity),-Infinity);document.querySelector(\"#best\").textContent=Number.isFinite(best)?euro(best):\"—\";document.querySelector(\"#notice\").textContent=\"Estimations indicatives. Les missions ne sont jamais acceptées automatiquement.\"}function esc(s){return String(s).replace(/[&<>\"]/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\"}[c]))}async function refresh(){try{const [m,r]=await Promise.all([fetch(\"/api/missions\"),fetch(\"/api/runs\")]);if(!m.ok||!r.ok)throw Error(\"API indisponible\");missions=(await m.json()).missions;const runs=(await r.json()).runs;document.querySelector(\"#last\").textContent=runs[0]?new Date(runs[0].created_at).toLocaleString(\"fr-FR\"):\"Aucune\";render()}catch(e){document.querySelector(\"#rows\").innerHTML='<tr><td colspan=\"9\">Erreur de chargement API.</td></tr>'}}function parseMhtMissions(raw){const match=raw.match(/boundary=\"?([^\"\\r\\n;]+)\"?/i);if(!match)throw Error(\"Boundary MIME introuvable.\");const parts=raw.split(\"--\"+match[1]);let html=\"\";for(const part of parts){const headEnd=part.search(/\\r?\\n\\r?\\n/);if(headEnd<0)continue;const headers=part.slice(0,headEnd);if(/content-type:\\s*text\\/html/i.test(headers)){html=part.slice(headEnd).replace(/[\\r\\n]+$/,\"\");break}}if(!html)throw Error(\"Partie HTML absente du MHT.\");const doc=new DOMParser().parseFromString(html,\"text/html\");const blocks=Array.from(doc.querySelectorAll('[id$=\"-geninfo\"]'));const month={Jan:\"01\",Feb:\"02\",Mar:\"03\",Apr:\"04\",May:\"05\",Jun:\"06\",Jul:\"07\",Aug:\"08\",Sep:\"09\",Oct:\"10\",Nov:\"11\",Dec:\"12\"};const out=[];for(const info of blocks){const card=info.parentElement&&info.parentElement.parentElement;if(!card)continue;const link=card.querySelector('a[href*=\"task_page\"][href*=\"taskid=\"]');if(!link)continue;const u=new URL(link.href);const taskId=u.searchParams.get(\"taskid\");if(!taskId)continue;const dateNode=card.querySelector('[id$=\"-datetime\"]');const dateText=dateNode?dateNode.innerText.trim():\"\";const dm=dateText.match(/(\\d{1,2})\\s+([A-Za-z]{3})\\s+(\\d{4})\\s+(\\d{2}):(\\d{2})/);let scheduledAt=null;if(dm&&month[dm[2]])scheduledAt=dm[3]+\"-\"+month[dm[2]]+\"-\"+dm[1].padStart(2,\"0\")+\"T\"+dm[4]+\":\"+dm[5]+\":00\";const spans=Array.from(info.querySelectorAll(\"span\"));const postal=spans.find(s=>s.classList.contains(\"ThemeGrid_MarginGutter\")&&/^\\d{5}$/.test(s.textContent.trim()));const durationSpan=spans.find(s=>s.classList.contains(\"ThemeGrid_MarginGutter\")&&/^\\d{1,2}:\\d{2}$/.test(s.textContent.trim()));const pay=card.querySelector(\"span.paym\");const chip=info.querySelector('[id$=\"-chip_assembly\"]');const globe=card.querySelector(\"i.fa-globe\");const region=globe&&globe.parentElement?globe.parentElement.querySelector(\"span\"):null;const dur=durationSpan?durationSpan.textContent.trim().split(\":\"):[];const durationHours=dur.length===2?(Number(dur[0])+Number(dur[1])/60):null;const amount=pay?Number(pay.textContent.replace(/[^\\d,.-]/g,\"\").replace(\",\", \".\")):null;out.push({taskId:taskId,title:chip?chip.textContent.trim():\"Task\",url:link.href,scheduledAt:scheduledAt,durationHours:durationHours,amountEUR:Number.isFinite(amount)?amount:null,postcode:postal?postal.textContent.trim():null,region:region?region.textContent.trim():null,rawText:card.innerText.trim()})}return out};document.querySelector(\"#mhtFile\").onchange=async function(){const file=this.files&&this.files[0];if(!file)return;const status=document.querySelector(\"#importStatus\");status.textContent=\"Analyse du MHT…\";try{const missions=parseMhtMissions(await file.text());if(!missions.length)throw Error(\"Aucune fiche mission détectée.\");document.querySelector(\"#missionJson\").value=JSON.stringify({trigger:\"mht-import\",missions:missions},null,2);status.textContent=missions.length+\" mission(s) extraite(s). Vérifie les données puis clique sur Importer.\"}catch(e){status.textContent=\"Extraction impossible : \"+e.message}};document.querySelector(\"#importMissions\").onclick=async function(){const token=document.querySelector(\"#ingestToken\").value.trim();const status=document.querySelector(\"#importStatus\");const text=document.querySelector(\"#missionJson\").value.trim();if(!token){status.textContent=\"Saisis le jeton d’ingestion.\";return}if(!text){status.textContent=\"Colle les données JSON à importer.\";return}let payload;try{payload=JSON.parse(text);if(Array.isArray(payload))payload={trigger:\"manual\",missions:payload};if(!payload||!Array.isArray(payload.missions))throw Error(\"Le JSON doit contenir un tableau missions.\")}catch(e){status.textContent=\"JSON invalide : \"+e.message;return}status.textContent=\"Import en cours…\";try{const response=await fetch(\"/api/ingest\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"authorization\":\"Bearer \"+token},body:JSON.stringify(payload)});const result=await response.json();if(!response.ok)throw Error(result.error||(\"HTTP \"+response.status));status.textContent=result.accepted+\" mission(s) importée(s).\";document.querySelector(\"#ingestToken\").value=\"\";await refresh()}catch(e){status.textContent=\"Échec : \"+e.message}};document.querySelector(\"#refresh\").onclick=refresh;document.querySelector(\"#search\").oninput=render;document.querySelector(\"#sort\").onchange=render;refresh();\n</script></body></html>";
