// Halcyon game-source availability check.
//
// All of Halcyon's built-in games are fetched LIVE by the service worker from
// three THIRD-PARTY upstream repos (see public/sw.js): Seraph (via jsDelivr) and
// gn-math's html + covers (via raw.githubusercontent). We host none of it. If any
// of those goes away, gets renamed/DMCA'd, or force-pushes a breaking change, the
// Games tab breaks on EVERY mirror at once — silently, because the mirrors
// themselves stay green. This probes a representative, real catalog asset from
// each source so the independent uptime monitor can alert on it like any outage.
//
// Returns results in the same shape as bot/health.js probe() so they drop
// straight into StatusMonitor.update() / formatAlert():
//   { url, label, state, reason, status, ms }
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const UP = "up";
export const DEGRADED = "degraded";
export const DOWN = "down";

// MUST stay in sync with public/sw.js. Duplicated (not imported) because sw.js is
// a browser service-worker module, not something Node can import.
const SERAPH_SRC = "https://cdn.jsdelivr.net/gh/pug0806/seraph@main";
// Seraph's GitHub origin behind jsDelivr — used only to disambiguate a jsDelivr
// failure: if the CDN 403s/5xxs but the origin serves the file fine, the repo is
// alive and it's a CDN wobble, not a lost game source.
const SERAPH_ORIGIN = "https://raw.githubusercontent.com/pug0806/seraph/main";
const GNMATH_HTML = "https://raw.githubusercontent.com/gn-math/html/main";
const GNMATH_COVER = "https://raw.githubusercontent.com/gn-math/covers/main";

// Known-stable fallbacks (used only if public/games.json can't be read): 2048 is
// a long-lived Seraph HTML5 game; id 0 is the first gn-math entry + cover.
const FALLBACK = {
  seraph: `${SERAPH_SRC}/games/2048/index.html`,
  seraphOrigin: `${SERAPH_ORIGIN}/games/2048/index.html`,
  gnmathHtml: `${GNMATH_HTML}/0-fix2.html`,
  gnmathCover: `${GNMATH_COVER}/0.png`,
};

// Pick a real, in-catalog asset from each source so the probe tracks whatever the
// catalog actually ships today instead of a hardcoded guess that can go stale.
export function gameTargets() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const cat = JSON.parse(readFileSync(join(here, "..", "public", "games.json"), "utf8"));
    const ser = cat.find((x) => x.s === "seraph" && x.slug);
    const gnm = cat.find((x) => x.s === "gnmath" && x.file != null);
    const cov = cat.find((x) => x.s === "gnmath" && x.cover != null) || gnm;
    return {
      seraph: ser ? `${SERAPH_SRC}/games/${ser.slug}/index.html` : FALLBACK.seraph,
      seraphOrigin: ser ? `${SERAPH_ORIGIN}/games/${ser.slug}/index.html` : FALLBACK.seraphOrigin,
      gnmathHtml: gnm ? `${GNMATH_HTML}/${gnm.file}` : FALLBACK.gnmathHtml,
      gnmathCover: cov && cov.cover != null ? `${GNMATH_COVER}/${cov.cover}.png` : FALLBACK.gnmathCover,
    };
  } catch {
    return { ...FALLBACK };
  }
}

// Validate the bytes actually look like what the source is supposed to serve, so
// a 200 that's really an error/placeholder page (or an empty file) is caught.
function bodyLooksValid(buf, kind) {
  if (kind === "png") {
    // PNG magic: 89 50 4E 47 0D 0A 1A 0A
    return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  // html: non-trivial and contains at least one tag open
  return buf.length > 100 && buf.includes(0x3c /* '<' */);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One fetch of one URL → { state, reason, status }. Never throws.
async function attemptFetch(url, kind, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": "HalcyonGamesCheck/1.0 (+health-check)" },
    });
    if (res.status === 200) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (bodyLooksValid(buf, kind)) return { state: UP, reason: "ok", status: 200 };
      return {
        state: DEGRADED,
        reason: kind === "png" ? "200 but not a PNG (changed?)" : "200 but empty/non-HTML (changed?)",
        status: 200,
      };
    }
    if (res.status >= 500) return { state: DEGRADED, reason: `upstream ${res.status}`, status: res.status };
    // 404 / 403 / 451 etc — asset or repo gone, moved, taken down, or (for a CDN) a
    // transient edge refusal. The retry + origin cross-check below sort out which.
    return { state: DEGRADED, reason: `HTTP ${res.status}`, status: res.status };
  } catch (e) {
    const reason = e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : e.message || "unreachable";
    return { state: DOWN, reason, status: null };
  } finally {
    clearTimeout(timer);
  }
}

// Probe one source with retries so a single transient blip (very common on a CDN
// edge — e.g. jsDelivr 403s that clear seconds later) never counts as a failure.
// Only if EVERY attempt fails do we emit a bad verdict. For a jsDelivr source we
// then cross-check the GitHub origin so the alert can say whether the repo is
// actually gone (origin also down) or it's just a CDN wobble (origin fine).
async function probeAsset({ url, origin, label, kind }, { timeoutMs = 10000, retries = 2, retryDelayMs = 2000 } = {}) {
  const started = Date.now();
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(retryDelayMs);
    last = await attemptFetch(url, kind, timeoutMs);
    if (last.state === UP) return { url, label, state: UP, reason: "ok", status: 200, ms: Date.now() - started };
  }
  let reason = last.reason;
  if (origin) {
    const o = await attemptFetch(origin, kind, timeoutMs);
    reason =
      o.state === UP
        ? `${last.reason} — but repo OK on GitHub origin, so likely a CDN wobble, not a lost source`
        : `${last.reason} — origin ALSO failing (${o.reason}); repo may be gone`;
  } else {
    reason = `${last.reason} — upstream moved or removed`;
  }
  return { url, label, state: last.state, reason, status: last.status, ms: Date.now() - started };
}

// Probe all three game upstreams. Never throws — each failure is a verdict.
export async function probeGameSources(opts = {}) {
  const t = gameTargets();
  const specs = [
    { url: t.seraph, origin: t.seraphOrigin, label: "games: Seraph (jsDelivr)", kind: "html" },
    { url: t.gnmathHtml, label: "games: gn-math html", kind: "html" },
    { url: t.gnmathCover, label: "games: gn-math covers", kind: "png" },
  ];
  return Promise.all(specs.map((s) => probeAsset(s, opts)));
}

// Per-FRONT catalog check. The source probes above tell us the upstream game
// repos are alive — but that's useless if a mirror doesn't actually SERVE
// games.json (the catalog the Games grid is built from). A build/deploy that
// drops games.json makes the Games tab show nothing on that front while the
// mirror itself stays green and the upstreams stay green — exactly the outage
// that slips past every other check. This fetches <front>/games.json on each
// given front and verifies it's a non-empty JSON array. Results use the same
// shape as probe()/probeGameSources so they flow straight into StatusMonitor.
// NOTE: pass only PUBLIC mirror fronts — never the backend — so an alert line
// can't leak the unadvertised backend hostname.
export async function probeCatalogs(fronts, { timeoutMs = 10000 } = {}) {
  return Promise.all((fronts || []).map(async (base) => {
    const url = String(base).replace(/\/?$/, "/") + "games.json";
    let host; try { host = new URL(base).hostname; } catch { host = base; }
    const label = `games catalog: ${host}`;
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        cache: "no-store",
        redirect: "follow",
        signal: ctrl.signal,
        headers: { "User-Agent": "HalcyonGamesCheck/1.0 (+catalog)" },
      });
      if (res.status !== 200) {
        return {
          url, label,
          state: res.status >= 500 ? DEGRADED : DOWN,
          reason: `catalog HTTP ${res.status}` + (res.status === 404 ? " — games.json not deployed on this front" : ""),
          status: res.status, ms: Date.now() - started,
        };
      }
      const txt = await res.text();
      let arr;
      try { arr = JSON.parse(txt); } catch { return { url, label, state: DOWN, reason: "catalog is not valid JSON (served an error/HTML page?)", status: 200, ms: Date.now() - started }; }
      if (!Array.isArray(arr) || arr.length === 0) return { url, label, state: DOWN, reason: "catalog is empty or not an array", status: 200, ms: Date.now() - started };
      return { url, label, state: UP, reason: `ok (${arr.length} games)`, status: 200, ms: Date.now() - started };
    } catch (e) {
      const reason = e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : e.message || "unreachable";
      return { url, label, state: DOWN, reason, status: null, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  }));
}

// Ad-hoc CLI: `node monitor/games-check.mjs` prints a one-shot verdict for each
// source. Handy for a quick manual "are my game upstreams alive?" check.
if (import.meta.url === `file://${process.argv[1]}`) {
  const emoji = { [UP]: "🟢", [DEGRADED]: "🟠", [DOWN]: "🔴" };
  const rows = await probeGameSources();
  for (const r of rows) {
    console.log(`${emoji[r.state] || "⚪"} ${r.label.padEnd(26)} ${r.state.toUpperCase().padEnd(9)} ${r.reason}` +
      (r.status ? ` · HTTP ${r.status}` : "") + ` · ${r.ms}ms`);
    console.log(`   ${r.url}`);
  }
  const bad = rows.filter((r) => r.state !== UP).length;
  process.exit(bad ? 1 : 0);
}
