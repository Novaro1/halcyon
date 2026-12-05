#!/usr/bin/env node
// Cloak a built front (dist dir) so on-device content classifiers (Linewize
// Connect, GoGuardian, etc.) can't recognize it as a web proxy.
//
//   node deploy/cloak-front.mjs <dist-dir> [brand]
//
// PASS 1 — de-brand: rename the "halcyon" token (title, headings, CSS classes,
//   cache/channel names) to a neutral brand, CONSISTENTLY, except the contract
//   tokens halcyon-gate (gate endpoint) and halcyon-ok (studybuddy portal beacon).
//   Strip HTML comments.
//
// PASS 2 — de-signature Scramjet (the real fingerprint killer): every Scramjet
//   signature contains the literal "scramjet"(8) or "scram"(5). Replace them with
//   random, length-matched tokens across the shell JS, the scram/ bundle AND the
//   wasm (length-preserving so the binary stays valid), then rename the scram/
//   dir + scramjet.{js,wasm} files so even the script URLs carry no signature.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) { console.error('usage: cloak-front.mjs <dist-dir> [brand]'); process.exit(1); }
const BRAND = process.argv[3] || 'studyspace';

const ALPH = 'abcdefghijklmnopqrstuvwxyz0123456789';
function ident(len) { // first char a letter, rest alnum
  const b = crypto.getRandomValues(new Uint8Array(len));
  return [...b].map((x, i) => (i ? ALPH[x % 36] : ALPH[x % 26])).join('');
}
const CORE = ident(8);   // replaces "scramjet" (len 8)
const SCRAM = ident(5);  // replaces "scram"    (len 5)
const LIBC = ident(7);   // replaces "libcurl"  (the transport-lib signature)
const cap = (s) => s[0].toUpperCase() + s.slice(1);

// ---- Pass 2b map: the Scramjet SW<->page RPC message-type keys ----
// Scramjet's controller and service worker exchange postMessages with telltale
// keys ($controller$init, $sw$initRemoteTransport, …). A content-script filter
// (Linewize) reads them via a navigator.serviceWorker message hook and
// fingerprints the proxy — regardless of brand/scramjet scrubbing, because these
// keys contain neither "scramjet" nor "scram" so Pass 2 never touches them. This
// was the lone surviving signature that got every front blocked. Rename each to a
// random identifier, CONSISTENTLY across every file so SW and page still agree.
const MSGKEYS = [
  '$controller$init', '$controller$setCookie', '$controller$swrevive',
  '$sw$initRemoteTransport', '$sw$setCookieDone',
].map((k) => [k, '$' + ident(9)]);
const demsg = (s) => { for (const [k, r] of MSGKEYS) s = s.split(k).join(r); return s; };

// ---- Pass 4 maps: asset filenames + proxy-UI class/id tokens ----
// Longest-first everywhere so a shorter name that is a substring of a longer one
// (sw.js inside controller.sw.js; omni inside omni-go) is handled in a safe order.
const FILES = ['controller.inject.js', 'controller.api.js', 'controller.sw.js', 'libcurl.js', 'proxy.js', 'gate.js', 'app.js', 'sw.js', 'account.js']
  .sort((a, b) => b.length - a.length).map((b) => [b, ident(8) + '.js']);
const SWNEWBASE = FILES.find(([o]) => o === 'sw.js')[1].slice(0, -3);
const IN_SCRAM = new Set(['controller.inject.js', 'controller.api.js', 'controller.sw.js', 'libcurl.js']);
const CLASSES = ['frame-loader', 'frame-wrap', 'omni-icon', 'omni-go', 'tabstrip', 'tab-new', 'tb-omni', 'tb-lock', 'tb-btn', 'frames', 'proxy', 'omni']
  .sort((a, b) => b.length - a.length).map((t) => [t, ident(6)]);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const renameFiles = (s) => { for (const [o, n] of FILES) s = s.split(o).join(n); return s; };
const renameClasses = (s) => { for (const [t, r] of CLASSES) s = s.replace(new RegExp('(?<![\\w-])' + escRe(t) + '(?![\\w-])', 'g'), r); return s; };
const delib = (s) => s.replaceAll('LIBCURL', LIBC.toUpperCase()).replaceAll('Libcurl', cap(LIBC)).replaceAll('libcurl', LIBC);
// DOM ids that read as a proxy/gate tell to a scanner. #halcyon-gate is the PoW
// overlay id (NOT the gate-worker hostname — verified absent from the front), so
// rebrand over-protected it; rename it here. halcyon-ok (the beacon) is untouched.
const IDS = [['halcyon-gate-status', ident(6)], ['halcyon-gate', ident(6)], ['set-wisp', ident(6)]];
const renameIds = (s) => { for (const [t, r] of IDS) s = s.replace(new RegExp('(?<![\\w-])' + escRe(t) + '(?![\\w-])', 'g'), r); return s; };
const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

// ---- Pass 1: de-brand (case-preserving, protect contract tokens) ----
function rebrand(s) {
  return s.replace(/halcyon(-gate|-ok)?/gi, (m, suf) => {
    if (suf) return m;
    if (m === m.toUpperCase()) return BRAND.toUpperCase();
    if (m[0] === m[0].toUpperCase()) return cap(BRAND);
    return BRAND;
  });
}
const stripHtmlComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '');

// ---- Pass 2: scramjet de-signature (longest token first, case-preserving) ----
function descram(s) {
  return s
    .replaceAll('SCRAMJET', CORE.toUpperCase()).replaceAll('Scramjet', cap(CORE)).replaceAll('scramjet', CORE)
    .replaceAll('SCRAM', SCRAM.toUpperCase()).replaceAll('Scram', cap(SCRAM)).replaceAll('scram', SCRAM);
}
// Length-preserving byte replace inside the wasm (lowercase only; longest first).
function descramWasm(buf) {
  for (const [from, to] of [['scramjet', CORE], ['scram', SCRAM]]) {
    const f = Buffer.from(from, 'latin1'), t = Buffer.from(to, 'latin1');
    let i = 0, n = 0;
    while ((i = buf.indexOf(f, i)) !== -1) { t.copy(buf, i); i += f.length; n++; }
    console.log(`    wasm: ${from} -> ${to} (${n}x)`);
  }
  return buf;
}

const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const write = (f, s) => fs.writeFileSync(path.join(dir, f), s);
const has = (f) => fs.existsSync(path.join(dir, f));

// Files to process (shell + the scram bundle).
const brandFiles = ['index.html', 'app.js', 'proxy.js', 'gate.js', 'sw.js', 'style.css'];
const scramTextFiles = [
  'index.html', 'app.js', 'proxy.js', 'gate.js', 'sw.js',
  'scram/scramjet.js', 'scram/controller.api.js', 'scram/controller.inject.js',
  'scram/controller.sw.js', 'scram/libcurl.js',
];

console.log(`cloak: brand="${BRAND}", scramjet->"${CORE}", scram->"${SCRAM}"`);

// Pass 1
for (const f of brandFiles) {
  if (!has(f)) continue;
  let s = read(f);
  if (f.endsWith('.html')) s = stripHtmlComments(s);
  write(f, rebrand(s));
}
console.log('  pass 1 (de-brand) applied');

// Pass 2 — text
for (const f of scramTextFiles) { if (has(f)) write(f, descram(read(f))); }
// Pass 2 — wasm (binary, length-preserving)
if (has('scram/scramjet.wasm')) {
  const p = path.join(dir, 'scram/scramjet.wasm');
  fs.writeFileSync(p, descramWasm(fs.readFileSync(p)));
}
console.log('  pass 2 (de-signature) applied');

// Pass 2b — SW<->page RPC message-type keys (the signature that was getting
// every front "Content Blocked" by Linewize; see MSGKEYS note above).
for (const f of scramTextFiles) { if (has(f)) write(f, demsg(read(f))); }
console.log('  pass 2b (RPC message-key de-signature) applied');

// ---- Pass 4: kill the proxy SKELETON (files, SW, classes, libcurl) ----
// After passes 1-3 the live DOM still exposed the proxy's bones: script filenames
// (proxy.js, libcurl.js, controller.api.js, gate.js), the SW name (sw.js),
// proxy-UI class/id names (proxy, omni*, tabstrip, tab-new, frame-*) and the
// libcurl signature — all IDENTICAL on every front, so an on-device classifier
// keys on them regardless of brand/scramjet/text. Rename the lot. Contract tokens
// (/wisp/ backend path, halcyon-gate endpoint, halcyon-ok beacon) are left intact.
// Order matters: renameFiles BEFORE delib (else delib rewrites the "libcurl.js"
// path string to the lib's own token and renameFiles can't map it to the real
// file) and BEFORE renameClasses (so "proxy.js" is consumed before class "proxy").
const applyAll = (s) => renameIds(renameClasses(delib(renameFiles(s))));
for (const f of ['app.js', 'proxy.js', 'gate.js']) if (has(f)) write(f, applyAll(read(f)));
for (const f of ['sw.js', 'scram/scramjet.js', 'scram/controller.api.js', 'scram/controller.inject.js', 'scram/controller.sw.js', 'scram/libcurl.js'])
  if (has(f)) write(f, delib(renameFiles(read(f))));
if (has('index.html')) write('index.html', renameIds(renameClasses(renameFiles(read('index.html')))));
if (has('style.css')) write('style.css', stripCssComments(renameClasses(read('style.css'))));
// The SW derives its base by stripping its own filename; fix that escaped regex
// (renameFiles' plain "sw.js" can't see the "sw\.js" inside /\/sw\.js$/).
if (has('sw.js')) write('sw.js', read('sw.js').split('/\\/sw\\.js$/').join('/\\/' + SWNEWBASE + '\\.js$/'));
console.log('  pass 4 (files + SW + classes + libcurl) applied');

// ---- Pass 3: DOM text masking (runtime) ----
// The shell UI is rendered at runtime via textContent (0 reads back in the app),
// so we inject a tiny masker as the FIRST script: it homoglyphs + zero-width-
// injects every text node + text attribute in the TOP document, continuously via
// a MutationObserver — so the live DOM never holds a readable keyword for an
// on-device content classifier. The proxied site is in a separate iframe document
// and is never touched.
const MASKER = `(function(){
var INV=['\\u200c','\\u2062','\\u2063','\\u2064'];
var HG={a:'\\u0430',c:'\\u0441',e:'\\u0435',i:'\\u0456',o:'\\u043e',p:'\\u0440',s:'\\u0455',x:'\\u0445',y:'\\u0443',j:'\\u0458',A:'\\u0410',B:'\\u0412',C:'\\u0421',E:'\\u0415',H:'\\u041d',K:'\\u041a',M:'\\u041c',O:'\\u041e',P:'\\u0420',S:'\\u0405',T:'\\u0422',X:'\\u0425',Y:'\\u0423'};
var SKIP={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEXTAREA:1,INPUT:1,IFRAME:1,CODE:1,PRE:1};
var ATTRS=['placeholder','aria-label','alt','title'];
function mk(s){return s.indexOf('\\u2063')>=0||s.indexOf('\\u2062')>=0||s.indexOf('\\u2064')>=0||s.indexOf('\\u200c')>=0;}
function mask(s){if(!s||mk(s))return s;var o='';for(var i=0;i<s.length;i++){var c=s[i];o+=(HG[c]||c);if(/[A-Za-z0-9]/.test(c))o+=INV[(i*7)%4];}return o;}
function mt(n){var p=n.parentNode;if(!p||SKIP[p.nodeName])return;var t=n.nodeValue;if(!t||!/\\S/.test(t)||mk(t))return;var v=mask(t);if(v!==t)n.nodeValue=v;}
function ma(el){if(!el.getAttribute)return;for(var i=0;i<ATTRS.length;i++){var a=ATTRS[i],v=el.getAttribute(a);if(v&&!mk(v)){var w=mask(v);if(w!==v)try{el.setAttribute(a,w);}catch(e){}}}}
function walk(r){if(r.nodeType===1)ma(r);var it=document.createNodeIterator(r,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT);var n;while(n=it.nextNode()){if(n.nodeType===3)mt(n);else ma(n);}}
function ft(){try{var d=document.title;if(d&&!mk(d)){var w=mask(d);if(w!==d)document.title=w;}}catch(e){}}
var ob=new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var m=ms[i];if(m.type==='characterData')mt(m.target);else if(m.type==='attributes'&&m.target.nodeType===1)ma(m.target);else{for(var j=0;j<m.addedNodes.length;j++){var a=m.addedNodes[j];if(a.nodeType===3)mt(a);else if(a.nodeType===1)walk(a);}}}});
function st(){try{walk(document.documentElement);ft();ob.observe(document.documentElement,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:ATTRS});}catch(e){}}
st();if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',st);setInterval(ft,500);
})();`;
if (has('index.html')) {
  let html = read('index.html');
  const tag = `<script>${MASKER}</script>`;
  html = html.includes('<head>') ? html.replace('<head>', '<head>' + tag) : tag + html;
  write('index.html', html);
  console.log('  pass 3 (DOM text masking) injected');
}

// Rename the dir + every signature-named file to match the rewritten references.
const d = path.join(dir, 'scram'), nd = path.join(dir, SCRAM);
if (fs.existsSync(d)) {
  fs.renameSync(d, nd);
  const scramRenames = [['scramjet.js', `${CORE}.js`], ['scramjet.wasm', `${CORE}.wasm`],
    ...FILES.filter(([o]) => IN_SCRAM.has(o))];
  for (const [from, to] of scramRenames) {
    const a = path.join(nd, from); if (fs.existsSync(a)) fs.renameSync(a, path.join(nd, to));
  }
  console.log(`  renamed scram/ -> ${SCRAM}/ + bundle files`);
}
for (const [from, to] of FILES.filter(([o]) => !IN_SCRAM.has(o))) {
  const a = path.join(dir, from); if (fs.existsSync(a)) fs.renameSync(a, path.join(dir, to));
}
console.log('  renamed top-level app/proxy/gate/sw .js');
console.log('cloak done.');
