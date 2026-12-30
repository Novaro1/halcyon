// Halcyon KV label-drift check (LOCAL — needs ~/filters, not the GCE).
// Reads the gate KV via the gate API (NOT wrangler, so it works regardless of
// wrangler's login state), re-runs the Filter Fleet on each mirror's host, and reports
// where the KV's claimed `filters` disagree with today's verdicts:
//   OVER-PROMISE  claimed a filter the fleet now says BLOCKS the host (fix: remove)
//   could-add     fleet says unblocked but not claimed (optional: add)
// Labels outside the fleet's checker set (Sophos, Palo Alto, …) are left unverified.
import { execSync } from "node:child_process";
const F = "/Users/everest/filters/";
const checkers = [
  ["GoGuardian","goguardian.js",m=>m.goguardian,30000],["Lightspeed","lightspeed.js",m=>m.lightspeed,20000],
  ["Securly","securly.js",m=>m.securly,20000],["Linewize","linewize.js",m=>m.linewize,20000],
  ["Cisco Umbrella","cisco.js",m=>m.cisco,20000],["iBoss","iboss.js",m=>m.iboss,20000],
  ["Blocksi","blocksi.js",m=>m.blocksiAI,20000],["Blocksi Web","blocksi.js",m=>m.blocksiStandard,20000],["Blocksi AI","blocksi.js",m=>m.blocksiAiOnly,20000],
  ["Senso Cloud","senso.js",m=>m.sensocloud,20000],["Deledao","deledao.js",m=>m.deledao,20000],
  ["FortiGuard","fortiguard.js",m=>m.fortiguard,20000],["LanSchool","lanschool.js",m=>m.lanschool,20000],
  ["Aristotle","aristotle.js",m=>m.aristotlek12,20000],
];
const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g,"");
const alias = { aristotlek12:"aristotle" };            // KV label norm -> checker norm
const canon = new Map(checkers.map(c => [norm(c[0]), c[0]]));
const wt=(p,ms)=>Promise.race([p,new Promise((_,r)=>setTimeout(()=>r(new Error("to")),ms))]);
// CommonJS checkers → use require via createRequire
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
async function run(host){
  const unblocked = new Set();
  await Promise.all(checkers.map(async ([name,path,get,ms])=>{
    try{
      const fn = get(require(F+path));
      const r = await wt(fn(host), ms);
      let b; if(Array.isArray(r)) b=r[1]; else if(r&&typeof r==="object"&&"blocked"in r) b=r.blocked;
      if(b===false) unblocked.add(norm(name));
    }catch(e){}
  }));
  return unblocked;
}
// Read the distributed set from the gate API. Secret from env, else pulled from the
// VPS bot/.env (the readable copy of the write-only BOT_LINKS_SECRET).
async function getMirrors(){
  const GATE = (process.env.GATE_URL || "https://halcyon-gate.clarity-hq.workers.dev").replace(/\/+$/,"");
  let secret = process.env.BOT_LINKS_SECRET || "";
  if(!secret){
    const VPS = process.env.VPS_HOST || "ubuntu@40.160.144.225";
    try{
      const line = execSync(`ssh -o ConnectTimeout=15 ${VPS} "grep -E '^LINKS_URL=' ~/halcyon/bot/.env"`,{encoding:"utf8"}).trim();
      const val = line.replace(/^[^=]*=/,"").replace(/^["']|["']$/g,"");
      secret = (val.split("key=")[1]||"").split(/[&"' ]/)[0];
    }catch(e){}
  }
  if(!secret) throw new Error("no BOT_LINKS_SECRET — set it in env, or ensure `ssh $VPS_HOST` works");
  const r = await fetch(`${GATE}/bot/links?key=${encodeURIComponent(secret)}`);
  if(!r.ok) throw new Error(`gate /bot/links -> ${r.status}`);
  return (await r.json()).mirrors || [];
}
const kv = await getMirrors();
for(const m of kv){
  const host = new URL(m.url).hostname;
  const ub = await run(host);
  const claimed = m.filters || [];
  const over=[], unverified=[];
  for(const f of claimed){
    let k = norm(f); if(alias[k]) k=alias[k];
    if(!canon.has(k)){ unverified.push(f); continue; }
    if(!ub.has(k)) over.push(f);
  }
  const add=[]; for(const [k,label] of canon){ if(ub.has(k) && !claimed.some(f=>{let n=norm(f); if(alias[n])n=alias[n]; return n===k;})) add.push(label); }
  console.log(`\n${host}`);
  if(over.length) console.log(`  ⚠ OVER-PROMISE (claimed, fleet now BLOCKS): ${over.join(", ")}`);
  if(add.length)  console.log(`  + could-add (fleet unblocked, not claimed): ${add.join(", ")}`);
  if(!over.length && !add.length) console.log(`  ✓ labels match fleet`);
  if(unverified.length) console.log(`  · unverified (no checker): ${unverified.join(", ")}`);
}
