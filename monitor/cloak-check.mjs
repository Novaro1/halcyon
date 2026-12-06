// Halcyon Linewize-proofing check (architecture integrity, complements drift-check.mjs).
//
// drift-check verifies the KV's `filters` tags against Filter Fleet verdicts (does the
// DOMAIN get blocked). This checks the OTHER axis a Linewize tag depends on but the
// fleet can't see: the on-device trigger. Linewize kills any WebSocket whose path
// contains "wisp", so a Linewize-tagged front MUST serve ZERO literal "/wisp/" (the
// tunnel path has to be randomized — same-origin cloaked front, or a relay). A static
// front that still talks to the backend on /wisp/ would pass drift-check yet fail on a
// real managed device. This fetches each Linewize-tagged link's shell + its local JS
// and asserts "/wisp/" appears nowhere.
//
// Per-link verdict:
//   ✓ clean        200 and no "/wisp/" anywhere  -> Linewize-proof on the wire
//   ❌ LEAKS        "/wisp/" found                -> NOT Linewize-proof (real problem)
//   · gated        401/403 (HALCYON_PASSWORD gate: the VPS origin + its FreeDNS subs)
//                  -> proof-by-construction (cloaked VPS front randomizes the tunnel),
//                     just not remotely verifiable past the gate
//   ⚠ unreachable  any other non-200
//
// Exits non-zero iff a real LEAK is found, so it can gate an alert/CI step.
//
//   GATE_URL / BOT_LINKS_SECRET (or ssh VPS_HOST for ~/halcyon/bot/.env) — same as drift-check.
//   node monitor/cloak-check.mjs
import { execSync } from "node:child_process";

async function getMirrors() {
  const GATE = (process.env.GATE_URL || "https://halcyon-gate.clarity-hq.workers.dev").replace(/\/+$/, "");
  let secret = process.env.BOT_LINKS_SECRET || "";
  if (!secret) {
    const VPS = process.env.VPS_HOST || "ubuntu@40.160.144.225";
    try {
      const line = execSync(`ssh -o ConnectTimeout=15 ${VPS} "grep -E '^LINKS_URL=' ~/halcyon/bot/.env"`, { encoding: "utf8" }).trim();
      const val = line.replace(/^[^=]*=/, "").replace(/^["']|["']$/g, "");
      secret = (val.split("key=")[1] || "").split(/[&"' ]/)[0];
    } catch (e) {}
  }
  if (!secret) throw new Error("no BOT_LINKS_SECRET — set it in env, or ensure `ssh $VPS_HOST` works");
  const r = await fetch(`${GATE}/bot/links?key=${encodeURIComponent(secret)}`);
  if (!r.ok) throw new Error(`gate /bot/links -> ${r.status}`);
  return (await r.json()).mirrors || [];
}

const TIMEOUT = 12000;
async function getText(url) {
  const ctl = AbortSignal.timeout(TIMEOUT);
  const r = await fetch(url, { signal: ctl, redirect: "follow" });
  return { status: r.status, body: r.ok ? await r.text() : "" };
}

// index URL -> base for resolving local .js siblings
function baseOf(url) {
  return url.endsWith("/index.html") ? url.slice(0, -"index.html".length) : url.replace(/\/[^/]*$/, "/");
}

async function leaksWisp(url) {
  const idx = await getText(url);
  if (idx.status === 401 || idx.status === 403) return { verdict: "gated", status: idx.status };
  if (idx.status !== 200) return { verdict: "unreachable", status: idx.status };
  if (idx.body.includes("/wisp/")) return { verdict: "leak", status: 200 };
  const base = baseOf(url);
  // local top-level .js the shell references (skip scram runtime + absolute URLs)
  const js = [...new Set([...idx.body.matchAll(/[A-Za-z0-9_.-]+\.js/g)].map((m) => m[0]))]
    .filter((n) => !/^https?:/.test(n) && !n.startsWith("scram"))
    .slice(0, 10);
  for (const name of js) {
    try {
      const f = await getText(base + name.replace(/^.*\//, ""));
      if (f.status === 200 && f.body.includes("/wisp/")) return { verdict: "leak", status: 200, file: name };
    } catch (e) {}
  }
  return { verdict: "clean", status: 200 };
}

const kv = await getMirrors();
const linewize = kv.filter((m) => (m.filters || []).some((f) => String(f).toLowerCase() === "linewize"));
console.log(`Linewize-proofing check — ${linewize.length} Linewize-tagged link(s) of ${kv.length} total\n`);

let leaks = 0, gated = 0, unreachable = 0, clean = 0;
for (const m of linewize) {
  const host = (() => { try { return new URL(m.url).hostname; } catch { return m.url; } })();
  let r;
  try { r = await leaksWisp(m.url); } catch (e) { r = { verdict: "unreachable", status: e.name === "TimeoutError" ? "timeout" : e.message }; }
  if (r.verdict === "leak") { leaks++; console.log(`  ❌ LEAKS /wisp/        ${host}${r.file ? `  (${r.file})` : ""}`); }
  else if (r.verdict === "gated") { gated++; console.log(`  · gated (${r.status}, proof-by-construction)  ${host}`); }
  else if (r.verdict === "unreachable") { unreachable++; console.log(`  ⚠ unreachable (${r.status})  ${host}`); }
  else { clean++; console.log(`  ✓ clean                ${host}`); }
}

console.log(`\nclean=${clean}  gated=${gated}  unreachable=${unreachable}  LEAKS=${leaks}`);
if (leaks) { console.error(`\n${leaks} link(s) tagged Linewize but LEAK /wisp/ — not Linewize-proof. Rebuild them relay-backed/cloaked (deploy/OPS.md).`); process.exit(1); }
