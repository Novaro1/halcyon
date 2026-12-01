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
const GNMATH_HTML = "https://raw.githubusercontent.com/gn-math/html/main";
const GNMATH_COVER = "https://raw.githubusercontent.com/gn-math/covers/main";

// Known-stable fallbacks (used only if public/games.json can't be read): 2048 is
// a long-lived Seraph HTML5 game; id 0 is the first gn-math entry + cover.
const FALLBACK = {
  seraph: `${SERAPH_SRC}/games/2048/index.html`,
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

async function probeAsset({ url, label, kind }, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": "HalcyonGamesCheck/1.0 (+health-check)" },
    });
    const ms = Date.now() - started;
    let state, reason;
    if (res.status === 200) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (bodyLooksValid(buf, kind)) {
        state = UP;
        reason = "ok";
      } else {
        state = DEGRADED;
        reason = kind === "png" ? "200 but not a PNG (changed?)" : "200 but empty/non-HTML (changed?)";
      }
    } else if (res.status >= 500) {
      state = DEGRADED;
      reason = `upstream ${res.status}`;
    } else {
      // 404 / 403 / 451 etc — the asset or the whole repo is gone, moved, or taken
      // down. Flag it loudly; one probe can't tell "file moved" from "repo deleted",
      // but either way the Games tab is at risk.
      state = DEGRADED;
      reason = `HTTP ${res.status} — upstream moved or removed`;
    }
    return { url, label, state, reason, status: res.status, ms };
  } catch (e) {
    const reason =
      e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : e.message || "unreachable";
    return { url, label, state: DOWN, reason, status: null, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// Probe all three game upstreams. Never throws — each failure is a verdict.
export async function probeGameSources(opts = {}) {
  const t = gameTargets();
  const specs = [
    { url: t.seraph, label: "games: Seraph (jsDelivr)", kind: "html" },
    { url: t.gnmathHtml, label: "games: gn-math html", kind: "html" },
    { url: t.gnmathCover, label: "games: gn-math covers", kind: "png" },
  ];
  return Promise.all(specs.map((s) => probeAsset(s, opts)));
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
