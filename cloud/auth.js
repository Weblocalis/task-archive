// Vérification cryptographique pure Web Crypto (Cloudflare Workers & Node.js, zéro import node:*)
// Gère l'authentification Google (Firebase Auth ID tokens), GitHub Actions OIDC et le cookie de session mobile.

import {
  DEFAULT_ALLOWED_OWNER_EMAIL,
  DEFAULT_GITHUB_REPOSITORY,
  FIREBASE_WEB_CONFIG
} from "./firebase-config.js";

export const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
export const GITHUB_JWKS_URL =
  "https://token.actions.githubusercontent.com/.well-known/jwks";
export const SESSION_COOKIE_NAME = "mr_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const jwksCache = new Map();
let inMemorySessionSecret = null;

export function seedJwksCache(url, jwks, ttlSeconds = 3600) {
  jwksCache.set(String(url), {
    jwks,
    expiresAt: Date.now() + Math.max(10, Number(ttlSeconds) || 3600) * 1000
  });
}

export function clearJwksCache() {
  jwksCache.clear();
}

export function constantTimeEqual(a, b) {
  const strA = String(a || "");
  const strB = String(b || "");
  const maxLen = Math.max(strA.length, strB.length);
  let diff = strA.length ^ strB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (strA.charCodeAt(i) || 0) ^ (strB.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(b64url) {
  const normalized = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad ? normalized + "=".repeat(4 - pad) : normalized;
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function decodeBase64UrlJson(b64url) {
  const bytes = base64UrlToBytes(b64url);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

async function fetchJwks(url) {
  const key = String(url);
  const cached = jwksCache.get(key);
  if (cached && cached.expiresAt > Date.now() && cached.jwks && Array.isArray(cached.jwks.keys)) {
    return cached.jwks;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(key, {
      signal: controller.signal,
      headers: { accept: "application/json" }
    });
    if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
    const jwks = await res.json();
    if (!jwks || !Array.isArray(jwks.keys)) throw new Error("JWKS invalide");
    const cc = String(res.headers.get("cache-control") || "");
    const maxAgeMatch = cc.match(/max-age=(\d+)/i);
    const ttl = maxAgeMatch ? Math.min(86400, Math.max(60, Number(maxAgeMatch[1]))) : 3600;
    jwksCache.set(key, { jwks, expiresAt: Date.now() + ttl * 1000 });
    return jwks;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyRs256Jwt(
  token,
  { jwksUrl, expectedIssuer, expectedAudience, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    return null;
  }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;

  // Validate standard claims before crypto work
  if (expectedIssuer && payload.iss !== expectedIssuer) return null;
  if (expectedAudience) {
    const allowedAuds = Array.isArray(expectedAudience) ? expectedAudience : [expectedAudience];
    const tokenAuds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const audOk = tokenAuds.some((a) => typeof a === "string" && allowedAuds.includes(a));
    if (!audOk) return null;
  }
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= nowSec - 60) return null;
  if (payload.nbf !== undefined && Number(payload.nbf) > nowSec + 60) return null;
  if (payload.iat !== undefined && Number(payload.iat) > nowSec + 300) return null;

  let jwks;
  try {
    jwks = await fetchJwks(jwksUrl);
  } catch {
    return null;
  }
  const jwk = (jwks.keys || []).find((k) => k && k.kid === header.kid && k.kty === "RSA");
  if (!jwk) return null;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const dataBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, dataBytes);
    return valid ? payload : null;
  } catch {
    return null;
  }
}

export async function verifyFirebaseGoogleToken(
  idToken,
  {
    projectId = FIREBASE_WEB_CONFIG.projectId,
    allowedEmail = DEFAULT_ALLOWED_OWNER_EMAIL,
    nowSec = Math.floor(Date.now() / 1000)
  } = {}
) {
  const pid = String(projectId || "").trim();
  const expectedEmail = String(allowedEmail || "").trim().toLowerCase();
  if (!pid || !expectedEmail) return { ok: false, status: 503, error: "Configuration Google Auth incomplète." };

  const payload = await verifyRs256Jwt(idToken, {
    jwksUrl: FIREBASE_JWKS_URL,
    expectedIssuer: `https://securetoken.google.com/${pid}`,
    expectedAudience: pid,
    nowSec
  });
  if (!payload || typeof payload.sub !== "string" || !payload.sub) {
    return { ok: false, status: 401, error: "Jeton Google invalide ou expiré." };
  }
  if (payload.auth_time !== undefined && Number(payload.auth_time) > nowSec + 300) {
    return { ok: false, status: 401, error: "Jeton Google invalide (auth_time)." };
  }
  const provider = payload.firebase && payload.firebase.sign_in_provider;
  if (provider && provider !== "google.com") {
    return { ok: false, status: 403, error: "Connexion autorisée uniquement avec un compte Google." };
  }
  const email = String(payload.email || "").trim().toLowerCase();
  if (!email || payload.email_verified !== true) {
    return { ok: false, status: 403, error: "Adresse e-mail Google non vérifiée." };
  }
  if (!constantTimeEqual(email, expectedEmail)) {
    return { ok: false, status: 403, error: "Accès refusé : compte Google non autorisé pour ce tableau personnel." };
  }
  return {
    ok: true,
    user: {
      uid: payload.sub,
      email,
      name: String(payload.name || "").slice(0, 120),
      picture: String(payload.picture || "").slice(0, 500)
    }
  };
}

export async function verifyGitHubOidcToken(
  oidcToken,
  {
    allowedRepository = DEFAULT_GITHUB_REPOSITORY,
    expectedAudiences = [],
    nowSec = Math.floor(Date.now() / 1000)
  } = {}
) {
  const repo = String(allowedRepository || "").trim().toLowerCase();
  if (!repo) return null;
  const audList = (Array.isArray(expectedAudiences) ? expectedAudiences : [expectedAudiences])
    .map((a) => String(a || "").trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (!audList.length) return null;

  const expandedAuds = [];
  for (const a of audList) {
    expandedAuds.push(a, `${a}/`);
  }

  const payload = await verifyRs256Jwt(oidcToken, {
    jwksUrl: GITHUB_JWKS_URL,
    expectedIssuer: "https://token.actions.githubusercontent.com",
    expectedAudience: expandedAuds,
    nowSec
  });
  if (!payload) return null;

  const tokenRepo = String(payload.repository || "").trim().toLowerCase();
  const tokenSub = String(payload.sub || "").trim().toLowerCase();
  if (!constantTimeEqual(tokenRepo, repo)) return null;
  if (!tokenSub.startsWith(`repo:${repo}:`)) return null;

  return {
    repository: payload.repository,
    actor: String(payload.actor || ""),
    workflow: String(payload.workflow || ""),
    ref: String(payload.ref || "")
  };
}

export async function getOrCreateSessionSigningSecret(env) {
  const envSecret = String((env && env.SESSION_SECRET) || "").trim();
  if (envSecret) return envSecret;
  if (inMemorySessionSecret) return inMemorySessionSecret;

  if (env && env.DB) {
    try {
      await env.DB.prepare(
        "CREATE TABLE IF NOT EXISTS app_auth_secrets (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL, created_at TEXT NOT NULL)"
      ).run();
      const existing = await env.DB.prepare("SELECT secret FROM app_auth_secrets WHERE id = 1").first();
      if (existing && existing.secret) {
        inMemorySessionSecret = String(existing.secret);
        return inMemorySessionSecret;
      }
      const rawBytes = new Uint8Array(32);
      crypto.getRandomValues(rawBytes);
      const generated = bytesToBase64Url(rawBytes);
      await env.DB.prepare(
        "INSERT OR IGNORE INTO app_auth_secrets (id, secret, created_at) VALUES (1, ?, ?)"
      ).bind(generated, new Date().toISOString()).run();
      const row = await env.DB.prepare("SELECT secret FROM app_auth_secrets WHERE id = 1").first();
      inMemorySessionSecret = row && row.secret ? String(row.secret) : generated;
      return inMemorySessionSecret;
    } catch {
      // Fallback to in-memory random secret if DB unavailable
    }
  }

  const fallbackBytes = new Uint8Array(32);
  crypto.getRandomValues(fallbackBytes);
  inMemorySessionSecret = bytesToBase64Url(fallbackBytes);
  return inMemorySessionSecret;
}

async function hmacSha256Base64Url(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode("mr-session-v2:" + secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function signUserSessionCookieValue(secret, user, expSec) {
  const payloadObj = {
    email: String(user.email || "").trim().toLowerCase(),
    name: String(user.name || "").slice(0, 120),
    picture: String(user.picture || "").slice(0, 500),
    exp: Number(expSec)
  };
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const body = `v2.${payloadB64}`;
  const sig = await hmacSha256Base64Url(secret, body);
  return `${body}.${sig}`;
}

export async function verifyUserSessionCookieValue(
  secret,
  cookieVal,
  allowedEmail = DEFAULT_ALLOWED_OWNER_EMAIL,
  nowSec = Math.floor(Date.now() / 1000)
) {
  const raw = String(cookieVal || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "v2") return null;
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = await hmacSha256Base64Url(secret, `v2.${payloadB64}`);
  if (!constantTimeEqual(sigB64, expectedSig)) return null;

  let payload;
  try {
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    return null;
  }
  const exp = Number(payload && payload.exp);
  if (!Number.isFinite(exp) || exp <= nowSec) return null;
  const email = String((payload && payload.email) || "").trim().toLowerCase();
  const expectedEmail = String(allowedEmail || "").trim().toLowerCase();
  if (!email || !expectedEmail || !constantTimeEqual(email, expectedEmail)) return null;

  return {
    email,
    name: String(payload.name || ""),
    picture: String(payload.picture || ""),
    exp
  };
}

export function parseCookieValue(request, name) {
  const raw = request.headers.get("cookie") || request.headers.get("Cookie") || "";
  if (!raw) return "";
  const parts = raw.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

export function isSafeCookieMutationRequest(request) {
  const method = String(request.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (request.headers.get("x-requested-with") === "MissionRadar") return true;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHost = String(request.headers.get("x-forwarded-host") || request.headers.get("host") || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    return Boolean(expectedHost && originHost === expectedHost);
  } catch {
    return false;
  }
}

export function buildSessionCookieHeader(value, maxAgeSeconds) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`;
}
