#!/usr/bin/env node
// Halcyon link-automation PHASE 2 — on-demand mint + verify of a NEW cloaked front.
//
// Pipeline: build a relay-backed cloaked front → publish it to deed.page (free,
// no-account, API, beats Securly+Lightspeed+Linewize+… and is Linewize-proof via
// the relay) → VERIFY it two ways (Filter Fleet verdicts + a real headless-browser
// proxy test) → on success HOLD for your 1-tap approval (print the exact /addlink
// line); on failure DELETE the deed site. It NEVER writes to the gate itself.
//
// usage:
//   node deploy/mint/mint-front.mjs                 # auto-pick thinnest deed-beatable filter
//   node deploy/mint/mint-front.mjs --filter Securly
//   node deploy/mint/mint-front.mjs --force         # ignore the weekly cap
//   node deploy/mint/mint-front.mjs --keep          # keep the deed site even if verify fails
//
// Guardrails: kill-switch (deploy/mint/.disabled), weekly cap (COVERAGE_MINT_CAP=2),
// randomized slug, full log (deploy/mint/.mint-log.json), deed site deleted on fail.
//
// Config (env, with sane defaults):
//   HALCYON_RELAY  (default https://halcyon-relay-gcs.clarity-hq.workers.dev)
//   HALCYON_TUNNEL (default uyzzlaqs)
//   FLEET_URL / FLEET_KEY  (else ~/filters/.api-key-monitor or ~/filters/.api-key)
//   GATE_URL / BOT_LINKS_SECRET (else ssh $VPS_HOST) — READ ONLY, to find the thin filter
import { execSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", ".."); // repo root
const RELAY = (process.env.HALCYON_RELAY || "https://halcyon-relay-gcs.clarity-hq.workers.dev").replace(/\/+$/, "");
const TUNNEL = (process.env.HALCYON_TUNNEL || "uyzzlaqs").replace(/^\/|\/$/g, "");
const CAP = Number(process.env.COVERAGE_MINT_CAP || 2) || 2;
const LOG = join(HERE, ".mint-log.json");
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const FORCE = argv.includes("--force");
const KEEP = argv.includes("--keep");
let TARGET = argOf("--filter") || "";

const die = (m) => { console.error("✗ " + m); process.exit(1); };
const sh = (cmd) => execSync(cmd, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

// ---- filter label <-> fleet checker (priority = vendor-global, authoritative) ----
const FILTERS = [ // [label, checker, priority]
  ["GoGuardian","goguardian",true],["Lightspeed","lightspeed",true],["Securly","securly",true],
  ["Linewize","linewize",true],["Cisco Umbrella","cisco",true],["Deledao","deledao",true],
  ["Senso Cloud","senso",true],["Blocksi Web","blocksi-web",true],["Blocksi AI","blocksi-ai",true],
  ["FortiGuard","fortiguard",true],["iBoss","iboss",false],["LanSchool","lanschool",false],
  ["Aristotle","aristotle",false],["CleanBrowsing","cleanbrowsing",false],
];
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const ALL_CHECKERS = FILTERS.map((f) => f[1]);
const labelOfChecker = new Map(FILTERS.map((f) => [f[1], f[0]]));
const checkerOfNorm = new Map(FILTERS.map((f) => [norm(f[0]), f[1]]));
const PRIORITY_LABELS = FILTERS.filter((f) => f[2]).map((f) => f[0]);

// ---- guardrails --------------------------------------------------------------
if (existsSync(join(HERE, ".disabled"))) die("kill-switch present (deploy/mint/.disabled) — minting disabled.");
let logArr = [];
try { logArr = JSON.parse(readFileSync(LOG, "utf8")); } catch {}
const weekAgo = Date.now() - 7 * 864e5;
const recent = logArr.filter((e) => e.ts > weekAgo && (e.result === "held" || e.result === "added"));
if (recent.length >= CAP && !FORCE) die(`weekly cap reached (${recent.length}/${CAP} mints in the last 7d). Use --force to override.`);

// ---- creds -------------------------------------------------------------------
const DEED_TOKEN = (() => { try { return readFileSync(join(homedir(), ".config/deed-page/token"), "utf8").trim(); } catch { die("no deed.page token at ~/.config/deed-page/token"); } })();
const FLEET_URL = (process.env.FLEET_URL || "https://filter-fleet-947011626629.us-central1.run.app").replace(/\/+$/, "");
let FLEET_KEY = process.env.FLEET_KEY || "";
// prefer the owner key for this on-demand tool so it never competes with the weekly digest's monitor-key budget
if (!FLEET_KEY) for (const f of [".api-key", ".api-key-monitor"]) { try { FLEET_KEY = readFileSync(join(homedir(), "filters", f), "utf8").trim(); if (FLEET_KEY) break; } catch {} }
if (!FLEET_KEY) die("no FLEET_KEY (env or ~/filters/.api-key-monitor|.api-key)");

async function fleet(host, checkers) {
  const r = await fetch(`${FLEET_URL}/api/check?url=${encodeURIComponent(host)}&checker=${encodeURIComponent(checkers.join(","))}`, { headers: { "x-api-key": FLEET_KEY }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`fleet HTTP ${r.status}`);
  const d = await r.json();
  const beaten = new Set();
  for (const res of d.results || []) if (res.blocked === false) beaten.add(res.checker);
  return beaten;
}

// ---- gate read (to auto-pick the thinnest filter) ----------------------------
function gateSecret() {
  let s = process.env.BOT_LINKS_SECRET || "";
  if (!s && process.env.LINKS_URL) { const m = process.env.LINKS_URL.match(/key=([^&"' ]+)/); if (m) s = decodeURIComponent(m[1]); }
  if (!s) { try { const line = execSync(`ssh -o ConnectTimeout=15 ${process.env.VPS_HOST || "ubuntu@40.160.144.225"} "grep -E '^LINKS_URL=' ~/halcyon/bot/.env"`, { encoding: "utf8" }).trim(); s = (line.split("key=")[1] || "").split(/[&"' ]/)[0]; } catch {} }
  return s;
}
async function thinnestBeatable(deedBeats) {
  const GATE = (process.env.GATE_URL || "https://halcyon-gate.clarity-hq.workers.dev").replace(/\/+$/, "");
  const secret = gateSecret();
  if (!secret) return null;
  const mirrors = (await (await fetch(`${GATE}/bot/links?key=${encodeURIComponent(secret)}`)).json()).mirrors || [];
  const count = new Map(PRIORITY_LABELS.map((l) => [l, 0]));
  for (const m of mirrors) for (const f of m.filters || []) { const chk = checkerOfNorm.get(norm(f)); const lbl = chk && labelOfChecker.get(chk); if (lbl && count.has(lbl)) count.set(lbl, count.get(lbl) + 1); }
  // thinnest priority filter that THIS deed host actually beats
  const beatableLabels = PRIORITY_LABELS.filter((l) => { const chk = FILTERS.find((f) => f[0] === l)[1]; return deedBeats.has(chk); });
  beatableLabels.sort((a, b) => count.get(a) - count.get(b));
  return beatableLabels[0] ? { label: beatableLabels[0], count: count.get(beatableLabels[0]) } : null;
}

// ---- slug + workdir ----------------------------------------------------------
const slug = "studyroom-" + Math.random().toString(16).slice(2, 8);
const host = `${slug}.deed.page`;
const frontUrl = `https://${host}/`;
const WORK = join(HERE, ".work", slug);
mkdirSync(WORK, { recursive: true });

function logResult(result, extra) {
  logArr.push({ ts: Date.now(), at: new Date().toISOString(), slug, host, result, target: TARGET, ...extra });
  writeFileSync(LOG, JSON.stringify(logArr, null, 2));
}
async function deedDelete() {
  try { execFileSync("curl", ["-s", "-o", "/dev/null", "-X", "DELETE", "-H", `Authorization: Bearer ${DEED_TOKEN}`, `https://deed.page/v1/sites/${slug}`]); console.error(`  (deleted deed site ${host})`); } catch {}
}

// ============================ run =============================================
console.error(`\n=== Halcyon mint-front → ${host} ===`);

// 1) build the cloaked relay-backed front
console.error("1/5 build + cloak + relay-patch …");
try {
  sh(`bash ${JSON.stringify(join(ROOT, "deploy/build-front.sh"))} ${JSON.stringify(RELAY)} ${JSON.stringify(WORK)} ""`);
  sh(`node ${JSON.stringify(join(ROOT, "deploy/cloak-front.mjs"))} ${JSON.stringify(WORK)} halcyon`);
  sh(`node ${JSON.stringify(join(ROOT, "deploy/patch-static.mjs"))} ${JSON.stringify(WORK)} ${JSON.stringify(TUNNEL)}`);
} catch (e) { logResult("failed", { stage: "build", reason: (e.stderr || e.message || "").slice(0, 300) }); die("build failed: " + (e.stderr || e.message)); }

// 2) publish to deed.page
console.error("2/5 publish to deed.page …");
const TAR = join(WORK, "..", slug + ".tar.gz");
sh(`tar czf ${JSON.stringify(TAR)} -C ${JSON.stringify(WORK)} .`);
let pubCode;
try { pubCode = execFileSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-T", TAR, "-H", `Authorization: Bearer ${DEED_TOKEN}`, `https://deed.page/v1/sites?slug=${slug}`], { encoding: "utf8" }).trim(); } catch (e) { pubCode = "000"; }
try { rmSync(TAR); } catch {}
if (!/^2\d\d$/.test(pubCode)) { logResult("failed", { stage: "publish", reason: `deed HTTP ${pubCode}` }); die(`deed publish failed (HTTP ${pubCode})`); }
console.error(`  published → ${frontUrl}`);
await new Promise((r) => setTimeout(r, 4000)); // let the edge settle

// pick target now if auto (needs deed's live beatable set)
console.error("3/5 Filter Fleet verdicts …");
let beaten;
try { beaten = await fleet(host, ALL_CHECKERS); } catch (e) { if (!KEEP) await deedDelete(); logResult("failed", { stage: "fleet", reason: e.message }); die("fleet check failed: " + e.message); }
const beatenLabels = [...beaten].map((c) => labelOfChecker.get(c)).filter(Boolean);
console.error("  beats: " + (beatenLabels.join(", ") || "(nothing!)"));

if (!TARGET) {
  const pick = await thinnestBeatable(beaten);
  if (!pick) { if (!KEEP) await deedDelete(); logResult("failed", { stage: "target", reason: "could not auto-pick (no gate read or deed beats no priority filter)" }); die("couldn't auto-pick a target filter — pass --filter <name>"); }
  TARGET = pick.label;
  console.error(`  auto-target = ${TARGET} (currently ${pick.count} live link${pick.count === 1 ? "" : "s"})`);
}
const targetChecker = checkerOfNorm.get(norm(TARGET));
if (!targetChecker) { if (!KEEP) await deedDelete(); logResult("failed", { stage: "target", reason: `unknown/uncheckable filter "${TARGET}"` }); die(`"${TARGET}" has no fleet checker — pick a checkable filter`); }
if (!beaten.has(targetChecker)) { if (!KEEP) await deedDelete(); logResult("failed", { stage: "target", reason: `deed.page does not beat ${TARGET} right now` }); die(`deed.page does NOT beat ${TARGET} right now (fleet) — this host can't fill that gap; try another filter/host`); }
console.error(`  ✓ fleet confirms it beats ${TARGET}`);

// 4) real-browser proxy test
console.error("4/5 real-browser proxy test (headless Chromium) …");
let proxyOk = false, proxyReason = "";
try { execFileSync("node", [join(HERE, "verify-proxy.mjs"), frontUrl], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }); proxyOk = true; }
catch (e) { proxyOk = false; proxyReason = "verify-proxy exit " + (e.status ?? "?"); }
if (!proxyOk) { if (!KEEP) await deedDelete(); logResult("failed", { stage: "proxy", reason: proxyReason }); die("real-browser proxy test FAILED — front does not actually proxy. " + proxyReason); }
console.error("  ✓ proxies in a real browser");

// 5) success → HOLD for approval (no gate write)
const verifiedFilters = beatenLabels; // everything the fleet says it beats, verified now
const addLine = `/addlink url:${frontUrl} host:${host} filters:${verifiedFilters.join(", ")}`;
logResult("held", { verifiedFilters });
console.error("5/5 ✓ VERIFIED — held for your approval (NOT added to the gate).");
console.log(JSON.stringify({
  status: "held_for_approval",
  front: frontUrl,
  host,
  target: TARGET,
  verifiedFilters,
  proxied: true,
  approve_in_discord: addLine,
}, null, 2));
console.error(`\nTo publish it, run this staff command in Discord:\n  ${addLine}\nOr tell me "add it" and I'll POST it to the gate.\n`);
