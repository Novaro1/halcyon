#!/usr/bin/env node
// Halcyon link-automation — SECURLY-SPECIFIC minter (VPS Caddy IP-cloak path).
//
// Unlike mint-front.mjs (deed.page static host), this stands up a new cloaked
// front on the VPS itself. The Securly cloak already lives in the :443 catch-all
// in deploy/Caddyfile — it serves Securly's crawler range (67.226.220.0/22) a
// plain educational page so the host classifies as "Education", and proxies for
// everyone else. So a new Securly front needs NO Caddy edit: just point a host at
// the VPS, allowlist it (deploy/add-domain.sh), and Caddy auto-issues TLS + cloaks
// + proxies it.
//
// WHY TWO PHASES: a brand-new domain is hit by the "Newly Observed Domain /
// Uncategorized" penalty across most filters for ~24-72h, and Securly in
// particular only flips to "Education" after the cloak feeds its classifier —
// which needs a real managed-device visit to self-heal (proven: broker pings
// alone don't trigger Securly's crawl). So a fresh front CANNOT be fleet-verified
// at mint time. Mint stands up a PENDING front (DNS + allowlist + TLS + proven to
// proxy + cloak confirmed); --recheck later promotes it to the gate once filters
// actually flip. This honors feedback_gate_check_before_add (tag only verified-now).
//
// usage:
//   node deploy/mint/mint-securly.mjs [--host <fqdn>] [--base studyloft.website] [--force]
//   node deploy/mint/mint-securly.mjs --recheck        # re-fleet pending fronts, print promote lines
//   node deploy/mint/mint-securly.mjs --list           # show the pending ledger
//
// The DNS A-record is added by the operator via the Namecheap connector (the
// script can't reach it) — the script tells you the exact record if it's missing,
// writes the host to the ledger, and resumes the same host on the next run.
//
// Guardrails: kill-switch (deploy/mint/.disabled), weekly cap (COVERAGE_MINT_CAP=2),
// edu-themed randomized label, ledger (.securly-pending.json), log (.mint-securly-log.json).
import { execSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const VPS_HOST = process.env.VPS_HOST || "ubuntu@40.160.144.225";
const VPS_IP = process.env.HALCYON_VPS_IP || "40.160.144.225";
const BASEDFLT = "studyloft.website";
const CAP = Number(process.env.COVERAGE_MINT_CAP || 2) || 2;
const LEDGER = join(HERE, ".securly-pending.json");
const LOG = join(HERE, ".mint-securly-log.json");
const RECHECK_AFTER_H = 48; // suggested wait before the first useful recheck

const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const FORCE = argv.includes("--force");
const MODE = argv.includes("--recheck") ? "recheck" : argv.includes("--list") ? "list" : "mint";
const BASE = (argOf("--base") || BASEDFLT).toLowerCase().replace(/^\.|\.$/g, "");
let HOSTARG = (argOf("--host") || "").toLowerCase().replace(/^\.|\.$/g, "");

const die = (m) => { console.error("✗ " + m); process.exit(1); };
const sh = (cmd, t = 60000) => execSync(cmd, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: t });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EDU_LABELS = ["chem-notes", "bio-review", "study-hub", "class-notes", "exam-prep", "lab-guide", "algebra-help", "physics-notes", "calc-review", "homework-hub"];
const readJSON = (p, d) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
const writeLedger = (l) => writeFileSync(LEDGER, JSON.stringify(l, null, 2));

// ---- filter label <-> fleet checker (priority first) ----
const FILTERS = [
  ["Securly","securly",true],["GoGuardian","goguardian",true],["Lightspeed","lightspeed",true],
  ["Linewize","linewize",true],["Cisco Umbrella","cisco",true],["Deledao","deledao",true],
  ["Senso Cloud","senso",true],["Blocksi Web","blocksi-web",true],["Blocksi AI","blocksi-ai",true],
  ["FortiGuard","fortiguard",true],["iBoss","iboss",false],["LanSchool","lanschool",false],
  ["Aristotle","aristotle",false],["CleanBrowsing","cleanbrowsing",false],
];
const ALL_CHECKERS = FILTERS.map((f) => f[1]);
const labelOfChecker = new Map(FILTERS.map((f) => [f[1], f[0]]));

const FLEET_URL = (process.env.FLEET_URL || "https://filter-fleet-947011626629.us-central1.run.app").replace(/\/+$/, "");
let FLEET_KEY = process.env.FLEET_KEY || "";
if (!FLEET_KEY) for (const f of [".api-key", ".api-key-monitor"]) { try { FLEET_KEY = readFileSync(join(homedir(), "filters", f), "utf8").trim(); if (FLEET_KEY) break; } catch {} }

async function fleet(host, checkers) {
  const r = await fetch(`${FLEET_URL}/api/check?url=${encodeURIComponent(host)}&checker=${encodeURIComponent(checkers.join(","))}&fresh=1`, { headers: { "x-api-key": FLEET_KEY }, signal: AbortSignal.timeout(150000) });
  if (!r.ok) throw new Error(`fleet HTTP ${r.status}`);
  const d = await r.json();
  const beaten = [], blocked = [];
  for (const res of d.results || []) (res.blocked === false ? beaten : blocked).push(res.checker);
  return { beaten, blocked, hourRemaining: d.quota?.hourRemaining };
}
const digA = (h) => { try { return sh(`dig +short A ${h} @1.1.1.1`, 20000).trim().split("\n").filter((x) => /^[0-9.]+$/.test(x)); } catch { return []; } };

// ============================ LIST ============================
if (MODE === "list") {
  const led = readJSON(LEDGER, []);
  if (!led.length) { console.log("(no pending Securly fronts)"); process.exit(0); }
  for (const e of led) {
    const ageH = ((Date.now() - e.mintedAt) / 36e5).toFixed(1);
    console.log(`${e.status.padEnd(12)} ${e.host.padEnd(40)} age=${ageH}h  proxied=${e.proxied ? "Y" : "-"}  promoted=${e.promoted ? "Y" : "-"}${e.lastFleet ? "  beats:" + (e.lastFleet.beaten.map((c) => labelOfChecker.get(c)).join(",") || "none") : ""}`);
  }
  process.exit(0);
}

// ============================ RECHECK ============================
if (MODE === "recheck") {
  if (!FLEET_KEY) die("no FLEET_KEY (env or ~/filters/.api-key)");
  const led = readJSON(LEDGER, []);
  const live = led.filter((e) => e.status === "live" && !e.promoted);
  if (!live.length) { console.log("(no un-promoted live Securly fronts to recheck)"); process.exit(0); }
  console.error(`rechecking ${live.length} pending front(s) …`);
  const out = [];
  for (const e of live) {
    let f;
    try { f = await fleet(e.host, ALL_CHECKERS); } catch (err) { console.error(`  ${e.host}: fleet error ${err.message}`); continue; }
    e.lastFleet = { at: Date.now(), beaten: f.beaten, blocked: f.blocked };
    const beatenLabels = f.beaten.map((c) => labelOfChecker.get(c)).filter(Boolean);
    const beatsSecurly = f.beaten.includes("securly");
    const ageH = ((Date.now() - e.mintedAt) / 36e5).toFixed(0);
    console.error(`  ${e.host} (age ${ageH}h): securly=${beatsSecurly ? "✓ EDUCATION" : "✗ still uncategorized"} · beats ${beatenLabels.length}: ${beatenLabels.join(", ") || "(none)"}`);
    if (beatenLabels.length) {
      out.push({ host: e.host, url: e.url, securly: beatsSecurly, verifiedFilters: beatenLabels,
        addLine: `/addlink url:${e.url} host:${e.host} filters:${beatenLabels.join(", ")}` });
    }
    if (f.hourRemaining != null && f.hourRemaining < ALL_CHECKERS.length) { console.error(`  (fleet hourly quota low: ${f.hourRemaining} left — stopping)`); break; }
  }
  writeLedger(led);
  console.log(JSON.stringify({ status: "recheck", ready: out }, null, 2));
  if (out.length) {
    console.error(`\nFronts with verified coverage — approve each in Discord (or tell me "add <host>"):`);
    for (const o of out) console.error(`  ${o.securly ? "★securly " : ""}${o.addLine}`);
  } else {
    console.error("\nNothing has flipped to allowed yet. If a front is >72h old and still uncategorized, it likely needs a Securly-managed-device visit to self-heal.");
  }
  process.exit(0);
}

// ============================ MINT ============================
if (existsSync(join(HERE, ".disabled"))) die("kill-switch present (deploy/mint/.disabled) — minting disabled.");

let logArr = readJSON(LOG, []);
const recent = logArr.filter((e) => e.ts > Date.now() - 7 * 864e5 && e.result === "live");
if (recent.length >= CAP && !FORCE) die(`weekly cap reached (${recent.length}/${CAP} Securly fronts in 7d). Use --force.`);

const led = readJSON(LEDGER, []);
// resume a dns-pending host, or honor --host, or generate a fresh edu-themed label
let host = HOSTARG;
if (!host) {
  const pend = [...led].reverse().find((e) => e.status !== "live" && !e.promoted); // resume any incomplete mint (dns-pending/error), newest first
  if (pend) { host = pend.host; console.error(`resuming ${host} (status: ${pend.status})`); }
  else {
    const label = EDU_LABELS[Math.floor(Math.random() * EDU_LABELS.length)] + "-" + Math.random().toString(16).slice(2, 5);
    host = `${label}.${BASE}`;
  }
}
const sub = host.endsWith("." + BASE) ? host.slice(0, -("." + BASE).length) : null;
const url = `https://${host}/`;
let entry = led.find((e) => e.host === host);
if (!entry) { entry = { host, url, mintedAt: Date.now(), status: "dns-pending", proxied: false, promoted: false }; led.push(entry); writeLedger(led); }

// 1) DNS — must resolve to the VPS. The script can't reach the Namecheap connector;
// if the record is missing, print it and stop (operator adds it, then re-runs).
console.error(`\n=== mint-securly → ${host} ===`);
console.error("1/5 DNS …");
const ips = digA(host);
if (!ips.includes(VPS_IP)) {
  console.log(JSON.stringify({ status: "dns_needed", host, base: BASE,
    record: sub ? { type: "A", name: sub, address: VPS_IP, ttl: 300 } : null,
    note: sub ? `Add this A record to ${BASE} via the Namecheap connector, then re-run (it resumes ${host}).`
              : `--host is not under --base ${BASE}; add an A record for ${host} → ${VPS_IP} yourself, then re-run.` }, null, 2));
  console.error(`\n→ DNS record needed: A  ${sub || host}  ${VPS_IP}  (ttl 300). Add it, then re-run.`);
  process.exit(3);
}
console.error(`  ✓ ${host} → ${VPS_IP}`);

// 2) allowlist via the canonical staff script (validates it points here, appends inode-safe)
console.error("2/5 allowlist (add-domain.sh) …");
let al;
try { al = sh(`ssh -o ConnectTimeout=20 ${VPS_HOST} "~/halcyon/deploy/add-domain.sh add ${host}"`, 60000); }
catch (e) { entry.status = "error"; writeLedger(led); logArr.push({ ts: Date.now(), host, result: "failed", stage: "allowlist", reason: (e.stderr || e.message || "").slice(0, 200) }); writeFileSync(LOG, JSON.stringify(logArr, null, 2)); die("allowlist failed: " + (e.stderr || e.message)); }
console.error("  " + al.trim().split("\n").filter((l) => l.includes("✓") || l.includes("already")).join(" | "));

// 2b) make sure halcyon's LIVE allowlist actually sees it. The domains.txt single-file
// bind mount can get stuck on a stale inode after a git-pull rewrites the file (the
// container keeps the old inode, never seeing appends) — Caddy then refuses the cert
// with a TLS "internal error". Re-bind by restarting halcyon, but only if needed.
console.error("2b/5 allowlist visibility (inode-trap guard) …");
const containerSees = () => { try { return sh(`ssh -o ConnectTimeout=20 ${VPS_HOST} "docker exec deploy-halcyon-1 sh -c 'grep -qxF ${host} /app/domains.txt && echo yes || echo no'"`, 30000).trim().endsWith("yes"); } catch { return false; } };
let sees = false;
for (let i = 0; i < 3 && !sees; i++) { sees = containerSees(); if (!sees) await sleep(5000); }
if (!sees) {
  console.error("  stale allowlist inode — restarting halcyon to re-bind (brief backend-#1 blip; failover covers it) …");
  try { sh(`ssh -o ConnectTimeout=20 ${VPS_HOST} "docker restart deploy-halcyon-1"`, 90000); } catch (e) { die("halcyon restart failed: " + (e.stderr || e.message)); }
  await sleep(9000);
  sees = containerSees();
}
if (!sees) die("halcyon still doesn't see the allowlisted host after a re-bind — investigate the domains.txt mount.");
console.error("  ✓ halcyon serves it from the live allowlist");

// 3) trigger + wait for on-demand TLS, expect the Halcyon gate (401/200), not a Caddy error
console.error("3/5 TLS issuance + gate …");
let gotGate = false;
for (let i = 0; i < 24; i++) {
  try {
    const code = sh(`curl -sk -o /dev/null -w "%{http_code}" --max-time 15 ${url}`, 20000).trim();
    if (code === "401" || code === "200") { gotGate = true; console.error(`  ✓ HTTP ${code} after ${i * 10}s`); break; }
    if (i % 3 === 0) console.error(`  … HTTP ${code} (waiting for cert, ${i * 10}s)`);
  } catch {}
  await new Promise((r) => setTimeout(r, 10000));
}
if (!gotGate) { entry.status = "error"; writeLedger(led); logArr.push({ ts: Date.now(), host, result: "failed", stage: "tls" }); writeFileSync(LOG, JSON.stringify(logArr, null, 2)); die("TLS/gate never came up within ~4min (check DNS + add-domain.sh + Caddy)."); }

// 4) confirm the cloak is sane: OUR IP (not in 67.226.220.0/22) must get the gate, NOT the edu page
console.error("4/5 cloak sanity (our IP must get the proxy gate, not the edu page) …");
let body = "";
try { body = sh(`curl -sk --max-time 20 ${url}`, 25000); } catch {}
if (/Study Hub|Stoichiometry|Cell Division/i.test(body)) { entry.status = "error"; writeLedger(led); logArr.push({ ts: Date.now(), host, result: "failed", stage: "cloak-misserve" }); die("cloak is mis-serving the edu page to a NORMAL client — would break real users. Aborting."); }
console.error("  ✓ normal client gets the Halcyon gate (cloak correctly scoped to Securly's range)");

// 5) prove it actually proxies in a real browser
console.error("5/5 real-browser proxy test …");
let proxied = false;
try { execFileSync("node", [join(HERE, "verify-proxy.mjs"), url], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }); proxied = true; }
catch (e) { proxied = false; }
if (!proxied) { entry.status = "error"; writeLedger(led); logArr.push({ ts: Date.now(), host, result: "failed", stage: "proxy" }); die("real-browser proxy test FAILED — front doesn't proxy. Left allowlisted; investigate or run --list then remove."); }
console.error("  ✓ proxies in a real browser");

// success → mark live/pending-categorization
entry.status = "live"; entry.proxied = true; entry.liveAt = Date.now(); entry.recheckAfter = Date.now() + RECHECK_AFTER_H * 36e5;
writeLedger(led);
logArr.push({ ts: Date.now(), host, result: "live" }); writeFileSync(LOG, JSON.stringify(logArr, null, 2));

console.log(JSON.stringify({
  status: "live_pending_categorization",
  front: url, host,
  proxied: true, cloak: "inherited from :443 catch-all (Securly 67.226.220.0/22 → edu page)",
  gate_added: false,
  securly: "pending self-heal — fresh host is Uncategorized; needs ONE Securly-managed-device visit to trigger the crawl (cloak feeds it the edu page → Education in ~5-15 min). NOD penalty on other filters lifts in ~24-72h.",
  next: `After a managed-device visit (or ~24-72h), run:  node deploy/mint/mint-securly.mjs --recheck`,
}, null, 2));
console.error(`\n✓ ${host} is LIVE, proxies, and is cloaked — but NOT in the gate yet (nothing fleet-verifiable on a fresh host).`);
console.error(`  Self-heal: open ${url} once from any Securly-managed device.`);
console.error(`  Then: node deploy/mint/mint-securly.mjs --recheck   → prints the /addlink line with whatever has flipped to allowed.`);
