// patch-static.mjs <out-dir> <tunnel>
// Rewires a cloaked STATIC Halcyon front (the output of build-front.sh +
// cloak-front.mjs) to tunnel through the shared RELAY instead of same-origin.
// A static host (GCS, Firebase, jsDelivr, Cloud Functions) can't relay a
// WebSocket itself, so the wisp tunnel must go to window.HALCYON_BACKEND (the
// relay) on the relay's random tunnel path — not location.host + /wisp/.
// Two transforms, matching what the deployed static mirrors already carry:
//   1) proxy.js wispUrl() fallback: location.host -> HALCYON_BACKEND host
//      (belt-and-suspenders; gate.js normally sets localStorage halcyon:wisp).
//   2) every "/wisp/" -> "/<tunnel>/"  (gate.js + proxy.js + anywhere).
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2];
const tunnel = (process.argv[3] || "").replace(/^\/|\/$/g, "");
if (!out || !tunnel) {
  console.error("usage: node patch-static.mjs <out-dir> <tunnel>");
  process.exit(1);
}

// The raw wispUrl() fallback (verbatim in public/proxy.js; untouched by the cloak).
const RAW_FALLBACK =
  '    const proto = location.protocol === "https:" ? "wss:" : "ws:";\n' +
  "    return `${proto}//${location.host}/wisp/`;";
// Relay-aware replacement (still written with /wisp/ — transform 2 converts it).
const NEW_FALLBACK =
  '    const __b = (window.HALCYON_BACKEND || "").replace(/\\/+$/, "");\n' +
  "    const __u = __b ? new URL(__b) : location;\n" +
  '    const proto = __u.protocol === "https:" ? "wss:" : "ws:";\n' +
  "    return `${proto}//${__u.host}/wisp/`;";

let patchedFallback = 0, swappedFiles = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    if (!/\.(js|html)$/.test(name)) continue;
    const before = readFileSync(p, "utf8");
    let s = before;
    if (s.includes(RAW_FALLBACK)) { s = s.split(RAW_FALLBACK).join(NEW_FALLBACK); patchedFallback++; }
    if (s.includes("/wisp/")) s = s.split("/wisp/").join("/" + tunnel + "/");
    if (s !== before) { writeFileSync(p, s); swappedFiles++; }
  }
}
walk(out);
console.log(`patch-static: tunnel=/${tunnel}/  fallback-rewrites=${patchedFallback}  files-changed=${swappedFiles}`);
