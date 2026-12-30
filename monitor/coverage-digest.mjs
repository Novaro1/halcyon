// Halcyon weekly COVERAGE DIGEST — the "what links do we have / what's thin" report.
//
// Phase 1 of link automation: a deterministic, read-only health report of the gate's
// link fleet. It answers the questions you'd otherwise ask by hand every week:
//   • how many LIVE links beat each filter? which filters are thin or uncovered?
//   • are any links dead (so their tags don't really count)?
//   • has any tag gone stale (claimed, but the Filter Fleet now says BLOCKED)?
//   • is any Linewize-tagged front leaking a literal "/wisp/" (cloak regression)?
// …then it prints a digest and (optionally) posts it to a Discord webhook.
//
// It makes NO changes to the gate. It never creates or adds links. It only reports.
// (Creating/verifying/adding new fronts is Phase 2 — deliberately kept separate so
// this can run fully unattended with zero blast radius.)
//
// Runs ANYWHERE (no ~/filters dependency): fleet verdicts come from the hosted
// Filter Fleet Cloud Run API, gate links from the gate API. Designed to run weekly
// from a systemd timer on the always-on monitor box.
//
// Usage:
//   node monitor/coverage-digest.mjs                 # render + post (if webhook set)
//   node monitor/coverage-digest.mjs --no-post       # render to stdout only
//   node monitor/coverage-digest.mjs --no-fleet      # skip the drift (stale-tag) pass
//   node monitor/coverage-digest.mjs --min 3         # thin threshold (default 2)
//   node monitor/coverage-digest.mjs --json          # emit machine-readable JSON too
//
// Config (env, or monitor/monitor.env next to this file):
//   GATE_URL            gate base, e.g. https://halcyon-gate.clarity-hq.workers.dev
//   BOT_LINKS_SECRET    gate read key  (else falls back to `ssh $VPS_HOST` grep of bot/.env)
//   FLEET_URL           Filter Fleet base, e.g. https://filter-fleet-...run.app
//   FLEET_KEY           Filter Fleet x-api-key  (a dedicated key; else drift pass is skipped)
//   COVERAGE_WEBHOOK    Discord webhook to post the digest to (optional)
//   COVERAGE_MIN        thin threshold (default 2)   ·  VPS_HOST (default ubuntu@40.160.144.225)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { execSync } from "node:child_process";

const BRAND = 0x1fd1a3;
const COLOR = { red: 0xed4245, yellow: 0xfaa61a, green: BRAND };

// ---- filter label <-> fleet-checker normalization -------------------------
// Gate tags are human labels ("Blocksi Web"); the fleet uses checker ids
// ("blocksi-web"). norm() collapses both to a comparable key; LABEL gives the
// canonical display name; CHECKER maps a key to its fleet checker id (null = no
// checker, so it can be counted for coverage but not drift-verified).
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const FILTERS = [
  // key (norm)        label                checker id (null = no fleet checker)   priority?
  ["goguardian",       "GoGuardian",        "goguardian",       true],
  ["lightspeed",       "Lightspeed",        "lightspeed",       true],
  ["securly",          "Securly",           "securly",          true],
  ["linewize",         "Linewize",          "linewize",         true],
  ["ciscoumbrella",    "Cisco Umbrella",    "cisco",            true],
  ["cisco",            "Cisco Umbrella",    "cisco",            true],
  ["deledao",          "Deledao",           "deledao",          true],
  ["sensocloud",       "Senso Cloud",       "senso",            true],
  ["senso",            "Senso Cloud",       "senso",            true],
  ["blocksi",          "Blocksi",           "blocksi",          true],
  // per-layer detail tags: still mapped for any legacy/straggler tags, but NOT
  // coverage targets (gate uses the single "Blocksi" badge) → priority false so
  // they're never flagged thin/missing.
  ["blocksiweb",       "Blocksi Web",       "blocksi-web",      false],
  ["blocksiai",        "Blocksi AI",        "blocksi-ai",       false],
  ["fortiguard",       "FortiGuard",        "fortiguard",       true],
  ["iboss",            "iBoss",             "iboss",            false],
  ["lanschool",        "LanSchool",         "lanschool",        false],
  ["aristotle",        "Aristotle",         "aristotle",        false],
  ["aristotlek12",     "Aristotle",         "aristotle",        false],
  ["cleanbrowsing",    "CleanBrowsing",     "cleanbrowsing",    false],
  ["cloudflarefamily", "Cloudflare Family", "cloudflare-family",false],
  ["adguardfamily",    "AdGuard Family",    "adguard-family",   false],
  ["opendnsfamily",    "OpenDNS Family",    "opendns-family",   false],
  // display-only (no fleet checker): counted for coverage, never drift-verified
  ["goguardianai",     "GoGuardian AI",     null,              false],
  ["paloalto",         "Palo Alto",         null,              false],
  ["smoothwall",       "Smoothwall",        null,              false],
  ["sophos",           "Sophos",            null,              false],
  ["contentkeeper",    "ContentKeeper",     null,              false],
  ["forcepoint",       "Forcepoint",        null,              false],
  ["zscaler",          "Zscaler",           null,              false],
];
const LABEL = new Map(FILTERS.map(([k, l]) => [k, l]));
const CHECKER = new Map(FILTERS.map(([k, , c]) => [k, c]));
const PRIORITY = new Map(FILTERS.map(([k, l, , p]) => [k, { label: l, priority: p }]));
const checkerToKey = new Map(FILTERS.filter(([, , c]) => c).map(([k, , c]) => [c, k]));
const labelFor = (key) => LABEL.get(key) || key;

// ---------------------------------------------------------------------------
function loadLocalEnv() {
  try {
    const envPath = join(dirname(fileURLToPath(import.meta.url)), "monitor.env");
    for (const raw of readFileSync(envPath, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch { /* rely on the real environment */ }
}

function gateSecret() {
  let secret = process.env.BOT_LINKS_SECRET || "";
  if (!secret && process.env.LINKS_URL) {
    const m = process.env.LINKS_URL.match(/key=([^&"' ]+)/);
    if (m) secret = decodeURIComponent(m[1]);
  }
  if (!secret) {
    const VPS = process.env.VPS_HOST || "ubuntu@40.160.144.225";
    try {
      const line = execSync(`ssh -o ConnectTimeout=15 ${VPS} "grep -E '^LINKS_URL=' ~/halcyon/bot/.env"`, { encoding: "utf8" }).trim();
      const val = line.replace(/^[^=]*=/, "").replace(/^["']|["']$/g, "");
      secret = (val.split("key=")[1] || "").split(/[&"' ]/)[0];
    } catch { /* no ssh */ }
  }
  return secret;
}

async function getLinks() {
  const GATE = (process.env.GATE_URL || "https://halcyon-gate.clarity-hq.workers.dev").replace(/\/+$/, "");
  const secret = gateSecret();
  if (!secret) throw new Error("no gate secret — set BOT_LINKS_SECRET (or LINKS_URL), or ensure `ssh $VPS_HOST` works");
  const r = await fetch(`${GATE}/bot/links?key=${encodeURIComponent(secret)}`);
  if (!r.ok) throw new Error(`gate /bot/links -> ${r.status}`);
  return (await r.json()).mirrors || [];
}

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };

// Reachable = any HTTP response (incl. the 401 PoW gate). Dead = network error/timeout.
async function probe(url) {
  const ctl = AbortSignal.timeout(12000);
  try {
    const r = await fetch(url, { redirect: "manual", signal: ctl, headers: { "user-agent": "halcyon-coverage/1" } });
    const body = r.status === 401 ? "" : await r.text().catch(() => "");
    return { up: true, status: r.status, gated: r.status === 401, body };
  } catch (e) {
    return { up: false, status: 0, gated: false, body: "", reason: e.name === "TimeoutError" ? "timeout" : (e.message || "unreachable") };
  }
}

// Ask the Filter Fleet whether `host` is blocked by each of `checkers` (fleet ids).
async function fleetCheck(base, key, host, checkers) {
  const url = `${base.replace(/\/+$/, "")}/api/check?url=${encodeURIComponent(host)}&checker=${encodeURIComponent(checkers.join(","))}`;
  const r = await fetch(url, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(90000) });
  if (!r.ok) throw new Error(`fleet ${r.status}`);
  const d = await r.json();
  const blocked = new Map(); // checker id -> true/false (undefined = couldn't check)
  for (const res of d.results || []) if (typeof res.blocked === "boolean") blocked.set(res.checker, res.blocked);
  return { blocked, hourRemaining: d?.quota?.hourRemaining };
}

function bar(n) { return n <= 0 ? "🔴" : n < MIN ? "🟡" : "🟢"; }

// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const MIN = Number(process.env.COVERAGE_MIN || (argv.includes("--min") ? argv[argv.indexOf("--min") + 1] : 2)) || 2;
const DO_POST = !has("--no-post");
const DO_FLEET = !has("--no-fleet");
const DO_JSON = has("--json");

loadLocalEnv();

const links = await getLinks();

// liveness (parallel)
const probes = await Promise.all(links.map(async (m) => ({ m, p: await probe(m.url) })));
const live = probes.filter((x) => x.p.up);
const dead = probes.filter((x) => !x.p.up);

// coverage from LIVE links' tags
const coverage = new Map(); // key -> count
for (const { m } of live) {
  for (const f of m.filters || []) {
    const k = norm(f);
    coverage.set(k, (coverage.get(k) || 0) + 1);
  }
}
// ensure every known priority filter appears (even at 0)
for (const [k, { priority }] of PRIORITY) if (priority && !coverage.has(k)) coverage.set(k, 0);

// collapse alias keys (cisco/ciscoumbrella, senso/sensocloud, aristotle/aristotlek12) onto their label
const byLabel = new Map(); // label -> { count, priority, key }
for (const [k, n] of coverage) {
  const label = labelFor(k);
  const prev = byLabel.get(label) || { count: 0, priority: PRIORITY.get(k)?.priority || false, key: k };
  prev.count += n;
  prev.priority = prev.priority || (PRIORITY.get(k)?.priority || false);
  byLabel.set(label, prev);
}
const covRows = [...byLabel.entries()]
  .map(([label, v]) => ({ label, ...v }))
  .sort((a, b) => a.count - b.count || a.label.localeCompare(b.label));

const thin = covRows.filter((r) => r.priority && r.count < MIN); // priority filters under threshold

// ---- cloak (leaks) over ALL live links — cheap, no fleet ----
const leaks = []; // { host }
for (const { m, p } of live) {
  // a Linewize-tagged front must serve ZERO literal "/wisp/" (gated 401 = proof-by-construction)
  if ((m.filters || []).some((f) => norm(f) === "linewize") && !p.gated && p.body.includes("/wisp/")) leaks.push({ host: hostOf(m.url) });
}

// ---- drift (stale tags): quota-paced, priority filters only, week-rotated ----
// A full exhaustive drift pass costs far more than the Fleet's per-key hourly
// quota (KEY_HOURLY=60, all-or-nothing preflight per request). So each week we
// verify one rotating SLICE of links, and only PRIORITY/vendor-global filters
// (Tier-3 iboss/lanschool/aristotle "drift" by nature — not authoritative, and
// noisy to re-check). Full coverage comes around every ~K weeks. For an instant
// full sweep, run monitor/drift-check.mjs (local checkers, no API quota).
const drift = []; // { host, filter }
const FLEET_URL = process.env.FLEET_URL || "https://filter-fleet-947011626629.us-central1.run.app";
let FLEET_KEY = process.env.FLEET_KEY || "";
if (!FLEET_KEY && DO_FLEET) { try { FLEET_KEY = readFileSync("/Users/everest/filters/.api-key", "utf8").trim(); } catch {} }
const DRIFT_BUDGET = Number(process.env.COVERAGE_DRIFT_BUDGET || 45) || 45;
const driftInfo = { ran: false, checked: 0, total: 0, slice: 0, slices: 1, skipped: false };

if (DO_FLEET && FLEET_KEY) {
  // candidates: live links claiming ≥1 priority filter that has a fleet checker
  const cands = [];
  for (const { m } of live) {
    const host = hostOf(m.url); if (!host) continue;
    const checks = [...new Set((m.filters || [])
      .map((f) => norm(f))
      .filter((k) => PRIORITY.get(k)?.priority && CHECKER.get(k))
      .map((k) => CHECKER.get(k)))];
    if (checks.length) cands.push({ host, filters: m.filters || [], checks });
  }
  cands.sort((a, b) => a.host.localeCompare(b.host));
  driftInfo.total = cands.length;
  // pack candidates into budget-sized slices; pick this week's by rotation
  const slices = [[]];
  let used = 0;
  for (const c of cands) {
    if (used + c.checks.length > DRIFT_BUDGET && slices[slices.length - 1].length) { slices.push([]); used = 0; }
    slices[slices.length - 1].push(c); used += c.checks.length;
  }
  driftInfo.slices = slices.length;
  driftInfo.slice = Math.floor(Date.now() / (7 * 864e5)) % slices.length;
  let hourLeft = Infinity;
  for (const c of slices[driftInfo.slice]) {
    if (hourLeft < c.checks.length) { driftInfo.skipped = true; break; } // not enough quota left this window
    try {
      const { blocked, hourRemaining } = await fleetCheck(FLEET_URL, FLEET_KEY, c.host, c.checks);
      driftInfo.ran = true; driftInfo.checked++;
      if (typeof hourRemaining === "number") hourLeft = hourRemaining;
      for (const f of c.filters) {
        const chk = CHECKER.get(norm(f));
        if (chk && c.checks.includes(chk) && blocked.get(chk) === true) drift.push({ host: c.host, filter: labelFor(norm(f)) });
      }
    } catch { /* fleet hiccup / quota on this host — skip */ }
  }
}

// ---- severity ----
const zeroPriority = covRows.filter((r) => r.priority && r.count === 0);
let sev = "green";
if (dead.length || leaks.length || drift.length || zeroPriority.length) sev = "red";
else if (thin.length) sev = "yellow";

// ---- render text ----
const today = new Date().toISOString().slice(0, 10);
const L = [];
L.push(`HALCYON — WEEKLY COVERAGE DIGEST · ${today}`);
L.push(`links: ${links.length} total · ${live.length} live · ${dead.length} dead`);
if (dead.length) L.push(`  dead: ${dead.map((x) => `${hostOf(x.m.url)} (${x.p.reason})`).join(", ")}`);
L.push("");
L.push("COVERAGE (live links per filter):");
for (const r of covRows) L.push(`  ${bar(r.count)} ${r.label.padEnd(18, ".")} ${String(r.count).padStart(3)}${r.priority ? "" : "   (non-priority)"}`);
L.push("");
if (thin.length || zeroPriority.length) {
  L.push(`THIN / MISSING (priority filters under ${MIN}):`);
  for (const r of thin) L.push(`  ${r.count === 0 ? "🔴" : "🟡"} ${r.label}: ${r.count} live link${r.count === 1 ? "" : "s"}`);
} else L.push(`THIN / MISSING: none — every priority filter has ≥${MIN} live links ✓`);
L.push("");
const driftScope = `priority filters, slice ${driftInfo.slice + 1}/${driftInfo.slices}, ${driftInfo.checked}/${driftInfo.total} links`;
if (!DO_FLEET) L.push("DRIFT: skipped (--no-fleet)");
else if (!FLEET_KEY) L.push("DRIFT: skipped (no FLEET_KEY set)");
else if (drift.length) { L.push(`DRIFT (${driftScope}) — claimed, but the fleet now BLOCKS (retag):`); for (const d of drift) L.push(`  ⚠ ${d.host}: drop ${d.filter}`); }
else L.push(`DRIFT: none in this week's slice (${driftScope}) ✓  — rotates full coverage ~${driftInfo.slices} wk; full sweep on demand: drift-check.mjs`);
L.push("");
L.push(leaks.length ? `CLOAK: ⚠ ${leaks.length} /wisp/ LEAK(S): ${leaks.map((x) => x.host).join(", ")}` : "CLOAK: 0 /wisp/ leaks on Linewize fronts ✓");
L.push("");
L.push("SUGGESTED ACTIONS:");
const actions = [];
if (zeroPriority.length) actions.push(`stand up a front beating: ${zeroPriority.map((r) => r.label).join(", ")} (0 links)`);
if (thin.filter((r) => r.count > 0).length) actions.push(`add coverage for: ${thin.filter((r) => r.count > 0).map((r) => r.label).join(", ")}`);
if (drift.length) actions.push(`retag stale: ${[...new Set(drift.map((d) => `${d.host}(−${d.filter})`))].join(", ")}`);
if (leaks.length) actions.push(`fix cloak leak: ${leaks.map((x) => x.host).join(", ")}`);
if (dead.length) actions.push(`replace/remove dead: ${dead.map((x) => hostOf(x.m.url)).join(", ")}`);
if (!actions.length) actions.push("nothing — fleet is healthy and well-covered 🎉");
for (const a of actions) L.push(`  • ${a}`);
const text = L.join("\n");
console.log(text);

// ---- Discord embed ----
function buildEmbed() {
  const f = [];
  const covTop = covRows.map((r) => `${bar(r.count)} \`${String(r.count).padStart(2)}\` ${r.label}`).join("\n");
  f.push({ name: `Coverage — ${live.length}/${links.length} live links`, value: covTop.slice(0, 1024) });
  const thinV = thin.length || zeroPriority.length
    ? thin.map((r) => `${r.count === 0 ? "🔴" : "🟡"} **${r.label}** — ${r.count} link${r.count === 1 ? "" : "s"}`).join("\n")
    : `✓ every priority filter has ≥${MIN} live links`;
  f.push({ name: "Thin / missing", value: thinV.slice(0, 1024) });
  const driftV = !DO_FLEET || !FLEET_KEY
    ? "_(drift pass skipped)_"
    : (drift.length
        ? drift.map((d) => `⚠ \`${d.host}\` — drop ${d.filter}`).join("\n")
        : `✓ no stale tags _(slice ${driftInfo.slice + 1}/${driftInfo.slices}, ${driftInfo.checked}/${driftInfo.total} links)_`);
  const cloakV = leaks.length ? `⚠ leaks: ${leaks.map((x) => x.host).join(", ")}` : "✓ no /wisp/ leaks";
  f.push({ name: "Drift & cloak", value: `**Drift:** ${driftV}\n\n**Cloak:** ${cloakV}`.slice(0, 1024) });
  f.push({ name: "Suggested actions", value: actions.map((a) => `• ${a}`).join("\n").slice(0, 1024) });
  return {
    title: `Weekly coverage digest · ${today}`,
    color: COLOR[sev],
    description: dead.length ? `⚠️ ${dead.length} dead link(s): ${dead.map((x) => hostOf(x.m.url)).join(", ")}` : `All ${links.length} links reachable.`,
    fields: f,
    footer: { text: "Halcyon link automation · Phase 1 (report-only)" },
    timestamp: new Date().toISOString(),
  };
}

if (DO_JSON) {
  console.log("\n" + JSON.stringify({ today, severity: sev, total: links.length, live: live.length, dead: dead.map((x) => hostOf(x.m.url)), coverage: covRows, thin, zeroPriority, drift, leaks, actions }, null, 2));
}

const WEBHOOK = process.env.COVERAGE_WEBHOOK || "";
if (DO_POST && WEBHOOK) {
  const r = await fetch(WEBHOOK, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "Halcyon Coverage", embeds: [buildEmbed()], allowed_mentions: { parse: [] } }),
  });
  console.error(r.ok ? "\n[posted to COVERAGE_WEBHOOK]" : `\n[webhook POST failed: ${r.status}]`);
} else if (DO_POST && !WEBHOOK) {
  console.error("\n[no COVERAGE_WEBHOOK set — printed only. Set it in monitor.env to auto-post.]");
}
