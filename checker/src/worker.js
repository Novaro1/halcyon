// Halcyon Public Checker — public gateway Worker.
//
//   GET  /api/checkers    → proxied Fleet registry (public metadata; cached long)
//   GET  /api/check?url=  → validate → auth (optional key) → edge-cache →
//                           rate-limit → proxy to the Fleet with the public key.
//                           ?checker= is clamped to the public set (opt-in/detail/
//                           retired stripped). Default = the Fleet's full run.
//   GET  /api/health      → cheap Fleet-health probe for the status badge.
//   POST /admin/issue-key → mint/return a developer key (bot only, ADMIN_SECRET).
//   POST /admin/revoke-key→ revoke a developer key (bot only, ADMIN_SECRET).
//   everything else       → static assets ([assets]), i.e. the checker page + /api docs.
//
// Two-tier access on /api/check: keyless callers (the website + casual use) are
// rate-limited per IP; a free developer key (minted via the Discord /apikey → the
// admin endpoint here) lifts the caller to a higher per-key tier. The Fleet's base
// URL and key live only as secrets (HALCYON_FLEET_URL, HALCYON_FLEET_PUBLIC_KEY)
// and never reach the browser. The public API is CORS-open so it can be embedded.

// Public JSON API — CORS-open so anyone can embed it from their own site/tool.
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      // CORS preflight for the public API.
      if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
        return new Response(null, { status: 204, headers: { ...JSON_HEADERS, "access-control-max-age": "86400" } });
      }
      if (url.pathname === "/api/checkers") return registry(request, env, ctx);
      if (url.pathname === "/api/check") return check(request, env, ctx);
      if (url.pathname === "/api/health") return health(request, env, ctx);
      // Admin: developer-key issuance (called by the Discord bot, not the browser).
      if (url.pathname === "/admin/issue-key") return issueKey(request, env);
      if (url.pathname === "/admin/revoke-key") return revokeKey(request, env);
      // Anything else falls through to the static assets handler.
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    } catch (err) {
      return json({ error: "gateway error: " + err.message }, 500);
    }
  },
};

/* --------------------------------------------------------------- helpers --- */

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

// Client IP for per-IP rate-limiting. Normally cf-connecting-ip (Cloudflare's
// trusted edge header). BUT when this Worker is reached through our own VPS
// reverse proxy (check.halcyoncentral.com → Caddy → here), cf-connecting-ip is
// the VPS's IP for *every* visitor, which would collapse all traffic into one
// per-IP bucket. So: if the request carries our shared proxy secret, trust the
// real client IP the proxy forwarded. The secret gate means a direct caller at
// *.workers.dev can't spoof their IP (they don't have it).
function clientIp(request, env) {
  if (env && env.TRUSTED_PROXY_SECRET &&
      request.headers.get("x-halcyon-proxy-secret") === env.TRUSTED_PROXY_SECRET) {
    const fwd = request.headers.get("x-halcyon-client-ip");
    if (fwd) return fwd.split(",")[0].trim();
  }
  return request.headers.get("cf-connecting-ip") || "0.0.0.0";
}

// Reduce any input to a bare, safe hostname — or return null to reject.
function normalizeHost(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  if (s.length > 255) return null;
  // Allow users to paste a full URL; take just the host.
  if (s.includes("://")) {
    try { s = new URL(s).hostname; } catch { return null; }
  } else {
    s = s.split("/")[0].split("?")[0].split("#")[0];
  }
  s = s.replace(/^\.+|\.+$/g, "");
  if (!s || s.length > 253) return null;
  // Must look like a real domain: labels of [a-z0-9-], a dot, a TLD.
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s)) return null;
  // Block internal / loopback / private names outright.
  if (
    s === "localhost" || s.endsWith(".local") || s.endsWith(".internal") ||
    /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(s) ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(s)            // bare IP literal
  ) return null;
  return s;
}

// Clamp a requested ?checker= list to the public set.
function clampCheckers(param, env) {
  if (!param || param === "all") return ""; // "" → Fleet default run
  const blocked = new Set((env.BLOCKED_CHECKERS || "").split(",").map((x) => x.trim()).filter(Boolean));
  const allow = (env.PUBLIC_CHECKERS || "").split(",").map((x) => x.trim()).filter(Boolean);
  let names = param.split(",").map((x) => x.trim()).filter(Boolean).filter((n) => !blocked.has(n));
  if (allow.length) names = names.filter((n) => allow.includes(n));
  return names.join(",");
}

// True if a checker name is allowed to be seen publicly: not in BLOCKED_CHECKERS,
// and (when PUBLIC_CHECKERS is set) in that allow-list. Used to filter the
// registry so opt-in/detail/retired checker names never leak to the page/API.
function isPublicChecker(name, env) {
  const blocked = new Set((env.BLOCKED_CHECKERS || "").split(",").map((x) => x.trim()).filter(Boolean));
  const allow = (env.PUBLIC_CHECKERS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (blocked.has(name)) return false;
  if (allow.length && !allow.includes(name)) return false;
  return true;
}

/* ------------------------------------------------------------ auth/keys --- */
// Optional developer API keys. The WEBSITE and casual callers use no key and get
// the tight per-IP tier. A developer who wants production limits grabs a free key
// from the Discord (`/apikey`), which the bot mints via /admin/issue-key below.
// A key lifts the caller to the per-key tier — attributable and revocable.
//
// Returns one of:
//   { mode: "ip" }               no key supplied → per-IP tier
//   { mode: "key", key }         valid key → per-key tier
//   { mode: "invalid" }          a key was supplied but is unknown/revoked → 401
function requestKey(request) {
  const h = request.headers.get("x-api-key");
  if (h) return h.trim();
  const q = new URL(request.url).searchParams.get("key");
  return q ? q.trim() : "";
}

async function resolveAuth(request, env) {
  const key = requestKey(request);
  if (!key) return { mode: "ip" };
  // Can't validate without KV — fall back to the (safe) per-IP tier rather than
  // granting elevated limits on an unverifiable key.
  if (!env.RL) return { mode: "ip" };
  let rec = null;
  try { rec = await env.RL.get("devkey:" + key, "json"); } catch { rec = null; }
  if (!rec || rec.revoked) return { mode: "invalid" };
  return { mode: "key", key };
}

/* ----------------------------------------------------------- rate limit --- */
// Two KV counters (minute + day), keyed by caller identity. Keyless callers are
// counted per IP; keyed callers per key, at higher limits. Fail-open on KV errors
// so a KV blip never takes the checker down — the Fleet's own global ceiling and
// per-backend throttle are the real backstops.
async function rateLimited(request, env, auth) {
  if (!env.RL) return false;
  const now = Date.now();
  const keyed = auth && auth.mode === "key";
  const perMin = parseInt((keyed ? env.KEY_PER_MIN : env.IP_PER_MIN) || (keyed ? "60" : "15"), 10);
  const perDay = parseInt((keyed ? env.KEY_PER_DAY : env.IP_PER_DAY) || (keyed ? "2000" : "150"), 10);
  const id = keyed ? `k:${auth.key}` : `i:${clientIp(request, env)}`;
  const minKey = `rl:m:${id}:${Math.floor(now / 60000)}`;
  const dayKey = `rl:d:${id}:${Math.floor(now / 86400000)}`;
  try {
    const [m, d] = await Promise.all([env.RL.get(minKey), env.RL.get(dayKey)]);
    const mN = (parseInt(m || "0", 10)) + 1;
    const dN = (parseInt(d || "0", 10)) + 1;
    if (mN > perMin || dN > perDay) return true;
    // Record (TTLs clean the keys up). Not awaited on the hot path.
    env.RL.put(minKey, String(mN), { expirationTtl: 120 });
    env.RL.put(dayKey, String(dN), { expirationTtl: 90000 });
    return false;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------- admin: dev keys --- */
// POST /admin/issue-key  { discordId, discordTag?, regenerate? }  → { key, existing }
// POST /admin/revoke-key { key } | { discordId }                  → { revoked }
// Both require the shared ADMIN_SECRET (the bot holds it). Not browser-facing.
function adminGuard(request, env) {
  if (!env.ADMIN_SECRET) return json({ error: "admin disabled (ADMIN_SECRET unset)" }, 503);
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  if ((request.headers.get("x-admin-secret") || "") !== env.ADMIN_SECRET) return json({ error: "forbidden" }, 403);
  return null; // ok
}

function newKey() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return "hc_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function issueKey(request, env) {
  const bad = adminGuard(request, env);
  if (bad) return bad;
  if (!env.RL) return json({ error: "key store unavailable" }, 503);
  const body = await request.json().catch(() => ({}));
  const discordId = String(body.discordId || "").slice(0, 32);
  const discordTag = String(body.discordTag || "").slice(0, 80);
  if (!discordId) return json({ error: "discordId required" }, 400);

  const owned = await env.RL.get("devkey_owner:" + discordId);
  if (owned && !body.regenerate) return json({ key: owned, existing: true });
  if (owned && body.regenerate) {
    // Tombstone the old key so it stops working immediately.
    const old = await env.RL.get("devkey:" + owned, "json");
    await env.RL.put("devkey:" + owned, JSON.stringify({ ...(old || {}), revoked: true, revokedAt: Date.now() }));
  }

  const key = newKey();
  await env.RL.put("devkey:" + key, JSON.stringify({ discordId, discordTag, createdAt: Date.now() }));
  await env.RL.put("devkey_owner:" + discordId, key);
  return json({ key, existing: false });
}

async function revokeKey(request, env) {
  const bad = adminGuard(request, env);
  if (bad) return bad;
  if (!env.RL) return json({ error: "key store unavailable" }, 503);
  const body = await request.json().catch(() => ({}));
  let key = String(body.key || "").trim();
  const discordId = String(body.discordId || "").trim();
  if (!key && discordId) key = (await env.RL.get("devkey_owner:" + discordId)) || "";
  if (!key) return json({ error: "key or discordId required" }, 400);
  const rec = await env.RL.get("devkey:" + key, "json");
  if (!rec) return json({ revoked: false, error: "unknown key" }, 404);
  await env.RL.put("devkey:" + key, JSON.stringify({ ...rec, revoked: true, revokedAt: Date.now() }));
  return json({ revoked: true });
}

/* -------------------------------------------------------------- routes ---- */

async function registry(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/checkers?v=2", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const r = await fleetFetch("/api/checkers", env);
  const data = safeParse(await r.text());
  // Filter out opt-in/detail/retired checkers so only the public set is ever
  // exposed — the Fleet registry lists all 21, the public page/API must see 16.
  if (data && Array.isArray(data.checkers)) {
    data.checkers = data.checkers.filter((c) => c && isPublicChecker(c.name, env));
  }
  if (data && Array.isArray(data.defaultSet)) {
    data.defaultSet = data.defaultSet.filter((n) => isPublicChecker(n, env));
  }
  const resp = json(data, r.ok ? 200 : 502, { "cache-control": "public, max-age=86400" });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// Lightweight service-health probe for the status badge. Cached ~30s so a burst
// of page loads doesn't hammer the Fleet. Never exposes the Fleet URL/key.
async function health(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/health", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  let ok = false;
  try {
    const r = await fleetFetch("/api/health", env);
    const body = safeParse(await r.text());
    ok = r.ok && body.ok === true;
  } catch { ok = false; }
  const resp = json({ ok }, 200, { "cache-control": "public, max-age=30" });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

async function check(request, env, ctx) {
  const url = new URL(request.url);
  const host = normalizeHost(url.searchParams.get("url"));
  if (!host) return json({ error: "Enter a valid website, e.g. youtube.com" }, 400);

  const checkers = clampCheckers(url.searchParams.get("checker"), env);
  const fresh = url.searchParams.get("fresh") === "1";

  // Validate the key first so a bad key always learns it's bad (even on a cache hit).
  const auth = await resolveAuth(request, env);
  if (auth.mode === "invalid") {
    return json({ error: "Invalid or revoked API key. Grab a free one with /apikey in the Halcyon Discord." }, 401);
  }

  // Edge cache keyed by host + checker-set (fresh bypasses the lookup). A cache hit
  // is free and doesn't count against anyone's limit.
  const ckey = new Request(`https://cache.halcyon/check?h=${encodeURIComponent(host)}&c=${encodeURIComponent(checkers)}`);
  const cache = caches.default;
  if (!fresh) {
    const hit = await cache.match(ckey);
    if (hit) return hit;
  }

  if (await rateLimited(request, env, auth)) {
    const who = auth.mode === "key" ? "for this key" : "from your network";
    return json({ error: `Too many checks ${who} — give it a minute and try again. A free key (/apikey in the Discord) raises the limit.` }, 429,
      { "retry-after": "60" });
  }

  // Build the Fleet request. The public key authenticates us; the browser never sees it.
  let path = `/api/check?url=${encodeURIComponent(host)}`;
  if (checkers) path += `&checker=${encodeURIComponent(checkers)}`;
  const r = await fleetFetch(path, env);
  const body = await r.text();

  if (!r.ok) {
    // Fleet quota / ceiling hit, or upstream error — don't cache failures.
    const detail = r.status === 429 ? "The checker is busy right now — try again shortly." : "Checker upstream error.";
    return json({ error: detail }, r.status === 429 ? 503 : 502);
  }

  const ttl = parseInt(env.CACHE_TTL_SEC || "3600", 10);
  const resp = json(safeParse(body), 200, { "cache-control": `public, max-age=${ttl}` });
  ctx.waitUntil(cache.put(ckey, resp.clone()));
  return resp;
}

/* --------------------------------------------------------------- fleet ---- */

function fleetFetch(path, env) {
  const base = (env.HALCYON_FLEET_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("HALCYON_FLEET_URL not set");
  return fetch(base + path, {
    headers: { "x-api-key": env.HALCYON_FLEET_PUBLIC_KEY || "", "accept": "application/json" },
    cf: { cacheTtl: 0 }, // we manage caching ourselves
  });
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return { error: "bad upstream payload" }; }
}
