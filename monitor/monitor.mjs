// Halcyon independent uptime monitor.
//
// Runs OFF the proxy box (e.g. a free GCE e2-micro) so it survives a backend
// outage and can still alert — unlike the bot's own poller, which dies with the
// box it watches. It runs the SAME deep health check as the bot (../bot/health.js)
// against the backend + the live mirrors, and posts to a Discord WEBHOOK on
// confirmed state changes (no bot token needed — just the webhook URL).
//
// Egress is tiny (a few pings + the occasional alert), so it stays inside the GCE
// free tier. Config via env:
//   HALCYON_ALERT_WEBHOOK  (required) Discord webhook URL for #status-alerts
//   HALCYON_BACKEND        the backend origin to always check, e.g.
//                          https://api.studybuddy.website  (the tunnel chokepoint)
//   LINKS_URL              where to read the current mirrors (same as the bot);
//                          default is the public hub links.json
//   MONITOR_INTERVAL_MIN   minutes between sweeps (default 5)
//   MONITOR_CONFIRM        polls a new state must hold before alerting (default 2)
//   STATUS_ALERT_ROLE_ID   optional role to @mention on an outage (never on recovery)
import { probe, StatusMonitor, formatAlert, UP } from "../bot/health.js";
import { probeGameSources, probeCatalogs } from "./games-check.mjs";

const WEBHOOK = process.env.HALCYON_ALERT_WEBHOOK || "";
const BACKEND = (process.env.HALCYON_BACKEND || "").replace(/\/+$/, "");
const LINKS_URL = process.env.LINKS_URL || "https://novaro1.github.io/halcyon/links.json";
// Prefer the gate KV — the REAL distributed set the bot /addlink writes and the
// member portal reads — over the static hub links.json teaser (which lags the KV).
// Set GATE_URL + BOT_LINKS_SECRET to monitor exactly what users actually get.
const GATE_URL = (process.env.GATE_URL || "").replace(/\/+$/, "");
const BOT_LINKS_SECRET = process.env.BOT_LINKS_SECRET || "";
const LINKS_SOURCE =
  GATE_URL && BOT_LINKS_SECRET
    ? `${GATE_URL}/bot/links?key=${encodeURIComponent(BOT_LINKS_SECRET)}`
    : LINKS_URL;
const INTERVAL_MS = Math.max(1, Number(process.env.MONITOR_INTERVAL_MIN || 5)) * 60_000;
const CONFIRM = Math.max(1, Number(process.env.MONITOR_CONFIRM || 2));
const ROLE_ID = process.env.STATUS_ALERT_ROLE_ID || "";
// Also watch the 3 third-party game upstreams (Seraph jsDelivr + gn-math
// html/covers) the service worker fetches every game from. On by default; set
// MONITOR_GAMES=0 to skip. These alerts never @mention the status role — an
// upstream-CDN blip is an ops concern, not a member-facing outage.
const GAMES_ON = !/^(0|false|no|off)$/i.test(process.env.MONITOR_GAMES || "");

if (!WEBHOOK) {
  console.error("Missing HALCYON_ALERT_WEBHOOK — set it to the #status-alerts Discord webhook URL.");
  process.exit(1);
}

const monitor = new StatusMonitor({ confirmThreshold: CONFIRM });
// Game upstreams are third-party CDNs (jsDelivr, raw.githubusercontent) that
// throw the odd transient 403/5xx. The probe already retries in-call; on top of
// that, require a *longer* sustained failure before paging, so a short CDN wobble
// never alerts. Default 4 polls (~20m at a 5m interval).
const GAMES_CONFIRM = Math.max(1, Number(process.env.MONITOR_GAMES_CONFIRM || 4));
const gamesMonitor = new StatusMonitor({ confirmThreshold: GAMES_CONFIRM });
// Per-front catalog check (does each mirror actually serve games.json?). This is
// a real member-facing outage when it fails, not an upstream wobble, so it uses
// the same (shorter) confirm threshold as the mirror checks.
const catalogMonitor = new StatusMonitor({ confirmThreshold: CONFIRM });
const BACKEND_URL = BACKEND ? BACKEND + "/" : "";
const hostLabel = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return u;
  }
};

async function fetchMirrors() {
  try {
    const r = await fetch(LINKS_SOURCE, { cache: "no-store" });
    if (!r.ok) return [];
    const d = await r.json();
    return Array.isArray(d.mirrors) ? d.mirrors.map((m) => m.url).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function postAlert(line) {
  try {
    const r = await fetch(WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: line, allowed_mentions: { parse: ["roles"] } }),
    });
    if (!r.ok) console.error("[monitor] webhook returned", r.status);
  } catch (e) {
    console.error("[monitor] webhook post failed:", e.message);
  }
}

async function cycle() {
  const targets = [];
  if (BACKEND_URL) targets.push(BACKEND_URL);
  for (const u of await fetchMirrors()) if (u !== BACKEND_URL) targets.push(u);
  if (!targets.length) {
    console.error("[monitor] nothing to check (no backend + no mirrors)");
    return;
  }
  // Public mirror fronts only (never the backend) for the per-front catalog check,
  // so an alert line can't leak the unadvertised backend hostname.
  const frontTargets = targets.filter((u) => u !== BACKEND_URL);
  // Mirror/backend probes + (optionally) the shared game upstreams + the per-front
  // games.json catalog check, in parallel.
  const [results, gameResults, catalogResults] = await Promise.all([
    Promise.all(targets.map((u) => probe(u))),
    GAMES_ON ? probeGameSources() : Promise.resolve([]),
    GAMES_ON ? probeCatalogs(frontTargets) : Promise.resolve([]),
  ]);
  const transitions = [
    ...monitor.update(results),
    ...gamesMonitor.update(gameResults),
    ...catalogMonitor.update(catalogResults),
  ];
  for (const t of transitions) {
    // NB: never put the backend's hostname in the alert — #status-alerts is member-
    // visible and api.studybuddy.website is the unadvertised tunnel chokepoint.
    // Game-source results carry their own friendly `label`; those never ping the
    // role (upstream-CDN wobble isn't a member-facing outage).
    const isGame = Boolean(t.result?.label);
    const label = isGame ? t.result.label : t.key === BACKEND_URL ? "backend" : hostLabel(t.key);
    const line = formatAlert(t, { label, roleId: isGame ? "" : ROLE_ID });
    console.log("[monitor] ALERT:", line);
    await postAlert(line);
  }
  const up = results.filter((r) => r.state === UP).length;
  const gUp = gameResults.filter((r) => r.state === UP).length;
  const cUp = catalogResults.filter((r) => r.state === UP).length;
  console.log(
    `${new Date().toISOString()} checked ${results.length}, ${up} up` +
      (GAMES_ON ? ` · game-sources ${gUp}/${gameResults.length} up · catalogs ${cUp}/${catalogResults.length} up` : "")
  );
}

console.log(
  `Halcyon monitor up — every ${INTERVAL_MS / 60000}m, confirm=${CONFIRM}` +
    `, source=${GATE_URL && BOT_LINKS_SECRET ? "gate KV" : "links.json"}` +
    (BACKEND ? `, backend ${BACKEND}` : "") +
    (GAMES_ON ? `, game-sources on (confirm=${GAMES_CONFIRM})` : "") +
    (ROLE_ID ? ", role-ping on" : "")
);
cycle();
setInterval(() => cycle().catch((e) => console.error("[monitor] cycle error:", e.message)), INTERVAL_MS);
