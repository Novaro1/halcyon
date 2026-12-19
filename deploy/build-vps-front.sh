#!/usr/bin/env bash
# Build the CLOAKED front the VPS serves (same-origin: this box is also the
# backend). Assembles the public/ shell + the Scramjet runtime, runs the cloak
# (de-brand to $BRAND, de-signature scramjet/scram, Pass 2b SW message keys,
# DOM masking, skeleton rename), and moves the wisp tunnel off "/wisp/" to a
# random path (which server.js reads from front-dist/.wisppath). Output: front-dist/.
#
#   deploy/build-vps-front.sh [brand]   (default: halcyon)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BRAND="${1:-halcyon}"
OUT="$ROOT/front-dist"

rm -rf "$OUT"
mkdir -p "$OUT/scram"

# 1) same-origin shell (public/ is already location.host / relative — no backend sub)
cp "$ROOT"/public/index.html "$ROOT"/public/app.js "$ROOT"/public/proxy.js \
   "$ROOT"/public/account.js \
   "$ROOT"/public/style.css "$ROOT"/public/sw.js "$ROOT"/public/icon.svg \
   "$ROOT"/public/games.json "$OUT/"
cp -r "$ROOT"/public/assets "$OUT/assets"

# 2) Scramjet runtime, resolved from node_modules (same files runtimeFiles serves raw)
ROOT="$ROOT" OUT="$OUT" node -e '
const req=require("module").createRequire(process.env.ROOT+"/server.js");
const {dirname,join}=require("path");const fs=require("fs");
const sj=req("@mercuryworkshop/scramjet/path").scramjetPath;
const ctrl=dirname(req.resolve("@mercuryworkshop/scramjet-controller"));
const lib=dirname(req.resolve("@mercuryworkshop/libcurl-transport"));
const out=process.env.OUT+"/scram/";
const map={"scramjet.js":join(sj,"scramjet.js"),"scramjet.wasm":join(sj,"scramjet.wasm"),"controller.api.js":join(ctrl,"controller.api.js"),"controller.inject.js":join(ctrl,"controller.inject.js"),"controller.sw.js":join(ctrl,"controller.sw.js"),"libcurl.js":join(lib,"index.js")};
for(const[k,v]of Object.entries(map))fs.copyFileSync(v,out+k);
'

# 3) cloak (incl. Pass 2b message-key scrub). brand "halcyon" keeps the name.
node "$ROOT/deploy/cloak-front.mjs" "$OUT" "$BRAND"

# 4) move the tunnel off "/wisp/" (Linewize kills WS whose path contains "wisp")
#    to a fresh random path; server.js reads it from .wisppath for the upgrade route.
TUNNEL="$(node -e "process.stdout.write([...Array(8)].map(()=>'abcdefghijklmnopqrstuvwxyz'[Math.random()*26|0]).join(''))")"
for f in "$OUT"/*.js "$OUT"/*/*.js "$OUT"/index.html; do
  [ -f "$f" ] || continue
  perl -0pi -e "s#/wisp/#/$TUNNEL/#g" "$f"
done
printf '%s' "$TUNNEL" > "$OUT/.wisppath"

echo "Built cloaked VPS front (brand=$BRAND, tunnel=/$TUNNEL/) -> $OUT"
