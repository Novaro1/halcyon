// Halcyon proxy runtime — wires up Scramjet + the controller + a Wisp transport
// and exposes a tiny `window.Halcyon` API the UI drives.
(() => {
  // Base path the app is served under: "" at an origin root (the mirrors, appspot,
  // Pages), or "/<bucket>" when hosted on a sub-path (e.g. a GCS bucket object URL
  // like storage.googleapis.com/<bucket>/). Set via window.HALCYON_BASE in
  // index.html. Everything below — runtime paths, the service-worker scope, and the
  // Scramjet proxy prefix — derives from it, so the SAME build runs at root or on a
  // sub-path. (The SW learns the prefix from the client at init, so setting
  // config.prefix here is enough; see sw.js for the matching importScripts path.)
  const BASE = (self.HALCYON_BASE || "").replace(/\/+$/, "");
  const RUNTIME = {
    sw: BASE + "/sw.js",
    scramjet: BASE + "/scram/scramjet.js",
    controllerApi: BASE + "/scram/controller.api.js",
    controllerInject: BASE + "/scram/controller.inject.js",
    wasm: BASE + "/scram/scramjet.wasm",
    libcurl: BASE + "/scram/libcurl.js",
  };

  // Ad/tracker blocking happens in the service worker (see sw.js) — the only
  // place that can return a *real* network failure (Response.error), which is
  // what actually stops a request rather than faking a response that "succeeds".

  // ---- Discord: hide Nitro/boost/promo UI ("ads") in the proxied window -----
  // Discord serves no third-party display ads — its "ads" are cosmetic premium
  // upsells, hidden with CSS. We pull Disblock-Origin's stylesheet live from our
  // OWN origin (server.js fetches + caches it) and inject it into the framed
  // Discord document. Purely cosmetic, so unlike the YouTube effort it has no
  // dependence on the media transport. Toggle: localStorage halcyon:discordblock.
  const dcEnabled = () => localStorage.getItem("halcyon:discordblock") !== "0";
  const dcGuarded = new WeakSet();
  let dcCssPromise = null;
  const loadDiscordCss = () => {
    // Same-origin fetch (not a proxied path, so the SW passes it through).
    if (!dcCssPromise)
      dcCssPromise = fetch("/discord-adblock.css")
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
    return dcCssPromise;
  };
  function injectDiscordBlocker(win) {
    if (dcGuarded.has(win) || !dcEnabled()) return;
    dcGuarded.add(win);
    loadDiscordCss().then((css) => {
      if (!css) return;
      try {
        const style = win.document.createElement("style");
        style.id = "halcyon-discord-adblock";
        style.textContent = css;
        (win.document.head || win.document.documentElement).appendChild(style);
        console.log("[halcyon] Discord ad-block CSS injected");
      } catch {}
    });
  }

  // ---- Popup / popunder blocker --------------------------------------------
  // Blocks window.open() calls that aren't tied to a genuine, recent user
  // gesture — the mechanism behind pop-ups, pop-unders and tab-redirect ads
  // (the shared core of AdGuard PopupBlocker, schomery/popup-blocker, PopupOff,
  // etc.). Runs in EVERY proxied frame (incl. ad subframes). Legitimate popups
  // still work: a click/keypress within the last second is treated as consent,
  // so OAuth windows and "open in new tab" you actually clicked go through.
  // Toggle: localStorage halcyon:popupblock (default on).
  const popupsEnabled = () => localStorage.getItem("halcyon:popupblock") !== "0";
  const popupGuarded = new WeakSet();
  function installPopupBlocker(win) {
    if (popupGuarded.has(win)) return;
    popupGuarded.add(win);
    try {
      let lastGesture = 0;
      const mark = () => { lastGesture = Date.now(); };
      // capture:true so we still see the gesture if the page stops propagation.
      ["pointerdown", "mousedown", "keydown", "touchstart"].forEach((t) =>
        win.addEventListener(t, mark, { capture: true, passive: true })
      );
      const realOpen = win.open;
      if (typeof realOpen !== "function") return;
      // A harmless stand-in so blocked callers that chain .focus()/.close()/
      // .postMessage() don't throw and break the page's own logic.
      const stub = () => ({
        closed: true, focus() {}, blur() {}, close() {}, postMessage() {},
        moveTo() {}, resizeTo() {}, document: {}, location: {},
      });
      const wrapped = function open() {
        if (!popupsEnabled() || Date.now() - lastGesture < 1000)
          return realOpen.apply(win, arguments);
        console.log("[halcyon] blocked popup → " + (arguments[0] || "(blank)"));
        return stub();
      };
      try {
        Object.defineProperty(win, "open", {
          value: wrapped, writable: true, configurable: true,
        });
      } catch {
        win.open = wrapped;
      }
    } catch {}
  }

  // ---- "Behind the overlay": remove modal overlays on demand ---------------
  // User-triggered (a toolbar button), like the BehindTheOverlay extension —
  // rips out the dark backdrop + modal that traps you on a page and restores
  // scrolling. Manual on purpose: auto-removing would break legitimate dialogs.
  // Only removes elements that (a) are positioned, (b) cover most of the
  // viewport, and (c) carry an explicit z-index ≥ 1 — i.e. real stacking
  // overlays, not the page's own content root (which rarely sets a z-index).
  function killOverlays(win) {
    if (!win || !win.document) return 0;
    const doc = win.document;
    const W = win.innerWidth || doc.documentElement.clientWidth || 0;
    const H = win.innerHeight || doc.documentElement.clientHeight || 0;
    let removed = 0;
    const nodes = doc.body ? Array.from(doc.body.querySelectorAll("*")) : [];
    for (const el of nodes) {
      let cs;
      try { cs = win.getComputedStyle(el); } catch { continue; }
      if (!cs) continue;
      const pos = cs.position;
      if (pos !== "fixed" && pos !== "absolute" && pos !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")
        continue;
      const z = parseInt(cs.zIndex, 10);
      if (!(z >= 1)) continue; // needs an explicit stacking order (skips app roots)
      const r = el.getBoundingClientRect();
      const coversMost =
        r.width >= W * 0.85 && r.height >= H * 0.6 && r.width * r.height >= W * H * 0.55;
      if (coversMost) {
        el.remove();
        removed++;
      }
    }
    // Restore scrolling that a modal locked (overflow:hidden / position:fixed).
    [doc.documentElement, doc.body].forEach((n) => {
      if (!n) return;
      n.style.setProperty("overflow", "auto", "important");
      n.style.setProperty("position", "static", "important");
    });
    ["modal-open", "no-scroll", "noscroll", "overflow-hidden", "stop-scrolling"].forEach(
      (c) => {
        doc.documentElement.classList.remove(c);
        if (doc.body) doc.body.classList.remove(c);
      }
    );
    console.log(`[halcyon] removed ${removed} overlay(s), restored scroll`);
    return removed;
  }

  // ---- URL cleaner: strip tracking params (LegitimateURLShortener) ---------
  // Loads the parsed rule set from our own origin (server.js live-fetches +
  // caches DandelionSprout's list) and strips matching query params from URLs
  // you navigate to — so pasting/clicking a link full of utm_*, fbclid, gclid…
  // loads the clean version (and the toolbar shows it clean). Applied at
  // navigation time, not per-subresource, so it never touches Scramjet routing.
  // Toggle: localStorage halcyon:cleanurls (default on).
  const cleanEnabled = () => localStorage.getItem("halcyon:cleanurls") !== "0";
  let cleanRules = { plain: new Set(), regex: [] };
  (function loadCleanRules() {
    fetch("/removeparams.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        cleanRules = {
          plain: new Set(d.plain || []),
          regex: (d.regex || [])
            .map((x) => {
              try {
                return new RegExp(x.source, x.flags);
              } catch {
                return null;
              }
            })
            .filter(Boolean),
        };
      })
      .catch(() => {});
  })();
  function cleanUrl(raw) {
    if (!cleanEnabled()) return raw;
    let u;
    try {
      u = new URL(raw);
    } catch {
      return raw;
    }
    if (![...u.searchParams.keys()].length) return raw;
    let changed = false;
    for (const name of [...u.searchParams.keys()]) {
      if (cleanRules.plain.has(name) || cleanRules.regex.some((re) => re.test(name))) {
        u.searchParams.delete(name);
        changed = true;
      }
    }
    if (changed) console.log("[halcyon] stripped tracking params → " + u.href);
    return changed ? u.href : raw;
  }

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Failed to load " + src));
      document.head.appendChild(s);
    });

  async function registerSw() {
    if (!("serviceWorker" in navigator))
      throw new Error("Service workers are not supported in this browser.");
    const reg = await navigator.serviceWorker.register(RUNTIME.sw, {
      type: "classic",
      updateViaCache: "none",
      scope: BASE + "/",
    });
    await navigator.serviceWorker.ready;
    // Wait until the worker is actually *activated*…
    if (!reg.active) {
      const sw = reg.installing || reg.waiting;
      await new Promise((resolve) => {
        const check = () => {
          if (sw.state === "activated") {
            sw.removeEventListener("statechange", check);
            resolve();
          }
        };
        sw.addEventListener("statechange", check);
      });
    }
    // …and then until it actually CONTROLS this page. A freshly-installed SW
    // activates + calls clients.claim(), but `controller` stays null for a beat
    // until the claim propagates (and controllerchange fires). If we let a
    // navigation start in that window, its request escapes the SW and 404s at
    // the server (the "first visit needs a reload" race). Gating boot on this —
    // which the idle prewarm runs long before the first click — makes the first
    // navigation just work. Safety timeout so we never hang if claim never fires.
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const done = () => {
          navigator.serviceWorker.removeEventListener("controllerchange", done);
          resolve();
        };
        navigator.serviceWorker.addEventListener("controllerchange", done);
        setTimeout(done, 3000);
      });
    }
    return reg.active || navigator.serviceWorker.controller;
  }

  // If a NEW service worker takes control after one was already active — i.e. a
  // new build shipped while this tab was open — the page JS and the SW can be
  // from different builds (the bundle files are renamed every build), which
  // silently wedges the proxy. Reload once so page + SW come from one build.
  // Guarded on there already being a controller so the first-visit claim (the
  // null -> active transition handled in registerSw) never triggers a reload.
  if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloading) return;
      reloading = true;
      location.reload();
    });
  }

  function wispUrl() {
    const stored = localStorage.getItem("halcyon:wisp");
    if (stored) return stored;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/wisp/`;
  }

  let controllerPromise = null;

  // ---- Tabs -----------------------------------------------------------------
  // Each tab is its own Scramjet frame + <iframe>, all sharing the single
  // controller / transport / service worker. Tab state lives here; app.js
  // renders it and drives switch / close / new.
  let framesContainer = null; // where per-tab iframes mount (set by app.js)
  const tabs = new Map(); // id -> { id, frame, iframe, win, url, title, loading }
  let activeTabId = null;
  let tabSeq = 0;
  const tabListeners = new Set();

  const snapshot = () => ({
    activeId: activeTabId,
    tabs: [...tabs.values()].map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title,
      loading: t.loading,
      active: t.id === activeTabId,
    })),
  });
  const notifyTabs = () => {
    const s = snapshot();
    tabListeners.forEach((fn) => fn(s));
  };

  // Only the active tab's iframe is shown; the rest stay mounted (so their
  // pages keep their state) but display:none.
  function showActiveIframe() {
    for (const t of tabs.values())
      if (t.iframe) t.iframe.style.display = t.id === activeTabId ? "block" : "none";
  }

  // Prefer the proxied page's own <title> (same-origin, so readable); fall back
  // to the hostname.
  function setTabTitle(tab) {
    let t = "";
    try {
      t = (tab.win && tab.win.document && tab.win.document.title) || "";
    } catch {}
    if (!t) {
      try {
        t = new URL(tab.url).hostname.replace(/^www\./, "");
      } catch {
        t = tab.url || "New Tab";
      }
    }
    tab.title = t;
  }

  function createTab() {
    const id = ++tabSeq;
    const tab = { id, frame: null, iframe: null, win: null, url: "", title: "New Tab", loading: false };
    tabs.set(id, tab);
    activeTabId = id;
    showActiveIframe();
    notifyTabs();
    return tab;
  }

  async function boot() {
    if (controllerPromise) return controllerPromise;
    controllerPromise = (async () => {
      const sw = await registerSw();
      await loadScript(RUNTIME.scramjet);
      await loadScript(RUNTIME.controllerApi);
      await loadScript(RUNTIME.libcurl);

      const { Controller, ManagedPlugin, config } = window.$scramjetController;
      config.scramjetPath = RUNTIME.scramjet;
      config.injectPath = RUNTIME.controllerInject;
      config.wasmPath = RUNTIME.wasm;
      // Proxy path prefix, under BASE so the SW (scoped to BASE + "/") routes it.
      // At root this is "/~/sj/" — Scramjet's default — so behaviour is unchanged.
      config.prefix = BASE + "/~/sj/";

      const transport = new window.LibcurlTransport.LibcurlClient({
        wisp: wispUrl(),
      });

      // Restore Accept-Language on egress. A service-worker proxy never sees a
      // top-level navigation's Accept-Language — the browser adds it to the real
      // network request AFTER the SW, so Scramjet re-issues the request through
      // libcurl WITHOUT it. Targets then can't tell the user's language and fall
      // back to the egress IP's registered owner (OVH SAS = France) → pages load
      // in French. We re-add it here, at the transport: libcurl's own fetch isn't
      // bound by the fetch API's forbidden-header list (which silently drops an
      // Accept-Language set on a Request), so it actually goes out. Built from the
      // user's REAL navigator.languages (this runs in the top page), so a French
      // user still gets French — we only restore what the SW layer dropped, and
      // never override a request that already carries the header.
      const ACCEPT_LANG = (() => {
        try {
          const ls = (navigator.languages && navigator.languages.length)
            ? navigator.languages.slice(0, 6)
            : [navigator.language || "en-US"];
          return ls
            .map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`))
            .join(",");
        } catch { return "en-US,en;q=0.9"; }
      })();
      // Google/YouTube ignore Accept-Language and pick the UI language from the
      // egress IP's geo (OVH's IP block registers to France → their pages come up
      // in French even with Accept-Language: en). They DO honour the hl/gl query
      // params, so for a top-level navigation to one of those hosts we add
      // hl=<lang>&gl=<country> when absent. Scoped to document navigations only
      // (via Sec-Fetch-Dest) so their XHR/API endpoints are never touched.
      const PRIMARY_LANG = (ACCEPT_LANG.split(",")[0] || "en-US");
      const HL = PRIMARY_LANG.split("-")[0] || "en";                 // "en"
      const GL = (PRIMARY_LANG.split("-")[1] || "US").toUpperCase(); // "US"
      function geoLangUrl(remote, isDocNav) {
        try {
          if (!isDocNav) return remote;
          const h = remote.hostname;
          const isGoogle = /(^|\.)google\.[a-z.]+$/i.test(h) && !/^(apis|accounts|myaccount|console|admin|pay|ogs|play)\./i.test(h);
          const isYouTube = /(^|\.)youtube\.com$/i.test(h) || h === "youtu.be";
          if (!isGoogle && !isYouTube) return remote;
          // NEVER touch sign-in / OAuth / account flows — appending hl/gl to an
          // auth continuation URL (e.g. youtube.com/signin?action_handle_signin=…,
          // reached after accounts.google.com) breaks Google's redirect handshake
          // and the sign-in hangs on an endless load. Only plain browsing gets hl/gl.
          const pathq = (remote.pathname + remote.search).toLowerCase();
          if (/sign_?in|log_?in|logout|sign_?out|oauth|servicelogin|checkcookie|rotatecookies|\/accounts|continue=|action_handle_signin|response_type=|redirect_uri=|[?&]scope=|service=youtube|\/_\//.test(pathq)) return remote;
          const u = new URL(remote.href);
          let changed = false;
          if (!u.searchParams.has("hl")) { u.searchParams.set("hl", HL); changed = true; }
          if (!u.searchParams.has("gl")) { u.searchParams.set("gl", isYouTube ? GL : GL.toLowerCase()); changed = true; }
          return changed ? u : remote;
        } catch { return remote; }
      }
      const _transportRequest = transport.request.bind(transport);
      transport.request = function (remote, method, body, headers, signal) {
        try {
          let hasLang = false, isDocNav = false;
          for (const [k, v] of headers) {
            const lk = String(k).toLowerCase();
            if (lk === "accept-language") hasLang = true;
            else if (lk === "sec-fetch-dest" && String(v).toLowerCase() === "document") isDocNav = true;
          }
          if (!hasLang) {
            const entries = [...headers];
            entries.push(["accept-language", ACCEPT_LANG]);
            headers = entries;
          }
          remote = geoLangUrl(remote, isDocNav);
        } catch { /* leave request untouched on any surprise */ }
        return _transportRequest(remote, method, body, headers, signal);
      };

      // NOTE: do NOT disable Scramjet's `sourcemaps` flag to "save CPU" — it's
      // not debug-only. It backs the scramtag rewrite-map that makes
      // Function.prototype.toString() return a function's ORIGINAL source, which
      // sites that introspect their own JS depend on (e.g. YouTube's kevlar app,
      // which otherwise throws "Cannot read properties of undefined"). Left on.
      const controller = new Controller({ serviceworker: sw, transport });
      await controller.wait();

      // The SW resets its block flags on restart — push the stored preferences.
      navigator.serviceWorker.controller?.postMessage({
        halcyonAdblock: localStorage.getItem("halcyon:adblock") !== "0",
        halcyonAiblock: localStorage.getItem("halcyon:aiblock") !== "0",
      });

      // Per-tab watcher: reports the real (unproxied) URL as the tab navigates
      // and keeps the tab's window + title in sync. Bound to a tab id so each
      // frame updates its own tab.
      class UrlWatcher extends ManagedPlugin {
        constructor(tabId) {
          super("halcyon-url-watcher-" + tabId, []);
          this.tabId = tabId;
        }
        install(f) {
          this.tap(f.hooks.init.post, (ctx) => {
            // Popup blocking applies to every frame, incl. ad subframes.
            installPopupBlocker(ctx.window);
            if (!ctx.isTopLevel) return;
            const tab = tabs.get(this.tabId);
            if (!tab) return;
            tab.win = ctx.window; // target for on-demand overlay removal
            const setUrl = (url) => {
              tab.url = url;
              tab.loading = false;
              setTabTitle(tab);
              notifyTabs();
              // Pages that set <title> after load — re-read shortly after.
              setTimeout(() => {
                setTabTitle(tab);
                notifyTabs();
              }, 900);
            };
            setUrl(ctx.client.url.href);
            this.tap(ctx.client.hooks.lifecycle.navigate, (_c, props) => {
              setUrl(props.url);
            });
            ctx.window.addEventListener(
              "hashchange",
              () => setUrl(ctx.client.url.href),
              { capture: true }
            );
            // Use the *real* URL (ctx.client.url), not ctx.window.location —
            // cross-realm the latter reads the proxy host, not discord.com.
            const href = (ctx.client && ctx.client.url && ctx.client.url.href) || "";
            if (/^https?:\/\/([^/]+\.)?discord(app)?\.com\//.test(href)) {
              injectDiscordBlocker(ctx.window);
            }
          });
        }
      }

      return { controller, UrlWatcher };
    })();
    return controllerPromise;
  }

  function normalizeInput(input) {
    input = input.trim();
    if (!input) return null;
    // Looks like a URL (has a scheme, or a dotted host with no spaces)?
    const isUrl =
      /^https?:\/\//i.test(input) ||
      (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(input) && !input.includes(" "));
    if (isUrl) {
      const url = /^https?:\/\//i.test(input) ? input : "https://" + input;
      return cleanUrl(url);
    }
    const engine =
      localStorage.getItem("halcyon:engine") ||
      "https://www.google.com/search?q=%s";
    return engine.replace("%s", encodeURIComponent(input));
  }

  // =====================================================================
  // Halcyon AI — headless engine.
  //
  // The AI tab is a FULLY custom Halcyon chat UI (app.js). It has no Google
  // chrome at all. Behind it, this module runs Google's login-free AI Mode in
  // a HIDDEN, off-screen proxied frame, types the user's question into it,
  // watches the streamed answer, scrapes the prose, and hands clean semantic
  // HTML back to the UI. Because Scramjet serves the proxied page SAME-ORIGIN,
  // the hidden frame's document is fully scriptable from here.
  //
  //   turn 1  -> navigate the frame to  search?udm=50&q=<question>  (reliable start)
  //   turn 2+ -> type into AI Mode's follow-up composer + Enter     (keeps context)
  //
  // Everything AI-Mode-specific (selectors, the prose extractor, the
  // completion signal) lives here in one place, so a Google reskin is a
  // one-file fix. All selectors were validated against the
  // live proxied page. FRAGILE hooks if Google rebuilds AI Mode: the reply
  // heading text /AI Mode reply/, the "Stop" aria-label, and the follow-up
  // <textarea>. The prose walk itself is class-agnostic (block vs inline by
  // structure, headings by computed weight/size) so it survives class renames.
  const aiSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function aiWaitFor(fn, timeout, step) {
    const end = Date.now() + (timeout || 8000);
    for (;;) {
      try { const v = fn(); if (v) return v; } catch {}
      if (Date.now() >= end) return null;
      await aiSleep(step || 120);
    }
  }

  const aiEngine = {
    iframe: null, frame: null, win: null, client: null,
    turn: 0, _navResolve: null, _plugin: null, _abort: false,
  };

  async function aiEnsure() {
    if (aiEngine.frame) return;
    const { controller } = await boot();
    const { ManagedPlugin } = window.$scramjetController;
    // Minimal per-frame plugin: capture the top-level proxied window as each
    // navigation settles, and keep popups blocked (as every frame does).
    class AiEnginePlugin extends ManagedPlugin {
      constructor() { super("halcyon-ai-engine", []); }
      install(f) {
        this.tap(f.hooks.init.post, (ctx) => {
          installPopupBlocker(ctx.window);
          if (!ctx.isTopLevel) return;
          aiEngine.win = ctx.window;
          aiEngine.client = ctx.client;
          const r = aiEngine._navResolve; aiEngine._navResolve = null;
          if (r) r();
        });
      }
    }
    const iframe = document.createElement("iframe");
    iframe.title = "";
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    // Rendered (so layout + getComputedStyle + streaming work) but parked
    // off-screen and non-interactive — the user never sees or reaches it.
    iframe.style.cssText =
      "position:fixed;left:-10000px;top:0;width:1200px;height:900px;border:0;" +
      "opacity:.001;pointer-events:none;visibility:visible;";
    document.body.appendChild(iframe);
    aiEngine.iframe = iframe;
    aiEngine.frame = controller.createFrame(iframe, { plugins: [new AiEnginePlugin()] });
  }

  const AI_DROP = new Set(["SCRIPT","STYLE","SVG","IMG","BUTTON","INPUT","TEXTAREA",
    "IFRAME","NOSCRIPT","FORM","VIDEO","AUDIO","CANVAS","SELECT","PATH","LABEL"]);
  // Uppercased local name. MathML/SVG are foreign-namespaced, so their .tagName
  // is lowercase ("math","annotation") — compare on localName so tag checks hit.
  const aiTag = (el) => (el.localName || el.tagName || "").toUpperCase();
  // Captions / attributions AI Mode injects that are not part of the answer.
  const AI_DENY_RE = /^(audio made with google|image licensed by google|generated (with|by) google|made with google ai|ai (responses )?can make mistakes|ai responses may|double-check (responses|this info))/i;
  // Section headings that mark the END of the answer — everything after is ads
  // or Google's "more results" chrome, so collection stops here.
  const AI_STOP_RE = /^(sponsored|people also ask|related searches|more to explore|more results|you might also like)\b/i;
  // Short utility strings that sit between the answer and the action toolbar.
  const AI_DENY = new Set(["copy","share","copied","copied to clipboard","failed to copy",
    "failed to copy to clipboard. try again later.","good response","bad response","more",
    "show all","show less","0 files","regenerate","export","read aloud","listen","edit"]);
  // Normalize for comparing a block against the user's question (AI Mode echoes
  // the query just above its answer — we drop that echo).
  const aiNorm = (s) => (s || "").toLowerCase().replace(/\s+/g, " ").replace(/[?.!,;:]+$/, "").trim();
  const aiEsc = (s) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  // Skip anything that isn't visually rendered. This is the general fix for
  // Google's accessibility doubles: a visible glyph plus a screen-reader-only
  // reading of it (e.g. the MathML <annotation> "cap O sub 2" behind an "O₂",
  // or sr-only clipped spans). Scraping those concatenates both and produces
  // junk like "O2cap O sub 2" — so we read only what the eye sees.
  function aiHidden(el, win) {
    if (!el.getAttribute) return false;
    const t = aiTag(el);
    if (t === "ANNOTATION" || t === "ANNOTATION-XML") return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (!win) return false;
    try {
      const cs = win.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      if (cs.position === "absolute" || cs.position === "fixed") {
        const w = parseFloat(cs.width) || 0, h = parseFloat(cs.height) || 0;
        if ((cs.clip && cs.clip !== "auto") || (cs.clipPath && cs.clipPath !== "none") || (w <= 1 && h <= 1)) return true;
      }
    } catch {}
    return false;
  }
  // Render presentation MathML to compact inline HTML with real sub/sup. Google
  // often draws equations as an <img> with the MathML kept as a (display:none)
  // a11y source — so we render the MathML regardless of visibility, but always
  // drop its <annotation> (the speech/LaTeX encoding, "cap O sub 2").
  function aiMath(el) {
    if (el.nodeType === 3) return aiEsc(el.textContent);
    if (el.nodeType !== 1) return "";
    const T = aiTag(el);
    if (T === "ANNOTATION" || T === "ANNOTATION-XML") return "";
    const C = el.children;
    const join = () => [...el.childNodes].map(aiMath).join("");
    switch (T) {
      case "MSUB":    return aiMath(C[0]) + "<sub>" + (C[1] ? aiMath(C[1]) : "") + "</sub>";
      case "MSUP":    return aiMath(C[0]) + "<sup>" + (C[1] ? aiMath(C[1]) : "") + "</sup>";
      case "MSUBSUP": return aiMath(C[0]) + "<sub>" + (C[1] ? aiMath(C[1]) : "") + "</sub><sup>" + (C[2] ? aiMath(C[2]) : "") + "</sup>";
      case "MFRAC":   return (C[0] ? aiMath(C[0]) : "") + "⁄" + (C[1] ? aiMath(C[1]) : "");
      case "MSQRT":   return "√(" + join() + ")";
      case "MO": { const s = el.textContent.trim(); return /^[+=→−↔⇌≠<>≤≥×·]$/.test(s) ? (" " + aiEsc(s) + " ") : aiEsc(s); }
      default:        return join(); // math, semantics, mrow, mi, mn, mtext, mspace…
    }
  }
  function aiInline(el, win) {
    let out = "";
    // Append a piece, re-inserting the space that Google often renders only via
    // CSS between adjacent inline tokens (e.g. "The" + bold "Mona Lisa", or
    // "Artist:" + "Leonardo"). Only when the right side starts uppercase/digit,
    // so a mid-word styled split ("Leon"+"ardo", lowercase) is never broken.
    // `boundary` = the piece is a deliberately styled phrase (strong/em/mark/
    // code). Those always sit at a word boundary, so re-insert the CSS-rendered
    // space even when it starts lowercase or with punctuation like "#"/"(" —
    // fixing "a<strong>blue</strong>"→"a blue" and "is<strong>#1849D6". For
    // unstyled soup we keep the stricter uppercase/digit test so a mid-word
    // styled split ("Leon"+"ardo") is never broken.
    const append = (piece, boundary) => {
      if (!piece) return;
      const lv = out.replace(/<[^>]+>/g, "").slice(-1);
      const fv = (piece.replace(/<[^>]+>/g, "")[0]) || "";
      const rightOk = boundary ? /[A-Za-z0-9#$(“"'[]/.test(fv) : /[A-Z0-9]/.test(fv);
      if (lv && fv && !/\s/.test(lv) && !/\s/.test(fv) && /[A-Za-z0-9:,.)]/.test(lv) && rightOk) out += " ";
      out += piece;
    };
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { out += aiEsc(n.textContent); continue; }
      if (n.nodeType !== 1) continue;
      const t = aiTag(n);
      if (t === "MATH") { const m = aiMath(n).replace(/\s+/g, " ").trim(); if (m) append(m); continue; }
      if (AI_DROP.has(t) || aiHidden(n, win)) continue;
      if (t === "BR") { out += "<br>"; continue; }
      const inner = aiInline(n, win);                                     // keep boundary spaces
      const trimmed = inner.trim();
      if (!trimmed) continue;
      if (t === "A") append(inner);                                       // drop link, keep text
      else if (t === "STRONG" || t === "B") append("<strong>" + trimmed + "</strong>", true);
      else if (t === "EM" || t === "I") append("<em>" + trimmed + "</em>", true);
      else if (t === "MARK") append("<mark>" + trimmed + "</mark>", true);
      else if (t === "CODE") append("<code>" + trimmed + "</code>", true);
      else append(inner);                                                // unwrap soup div/span, keep spaces
    }
    return out
      .replace(/[⁠​‌‍﻿]/g, "")                   // zero-width joiners/spaces
      .replace(/\s*\[Highlight (?:start|end)\]\s*/g, " ")                 // strip a11y highlight cues
      // Some inline formulas (e.g. "CO₂") are rendered by Google as an <img>
      // with no text, which we drop — collapse the empty "()" it leaves behind
      // so "carbon dioxide (CO₂)" degrades cleanly to "carbon dioxide".
      .replace(/\(\s*\)/g, "").replace(/\[\s*\]/g, "")
      .replace(/\s+([.,;:!?])/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }
  // Rebuild a real comparison table (AI Mode returns genuine <table> grids for
  // "compare X and Y" style answers). Each cell goes through aiInline so bold/
  // links/math are handled; TH stays a header cell. Returns "" for anything
  // that isn't a true ≥2×2 grid (layout tables) so the caller falls back to the
  // generic walk instead of emitting a lone cell.
  function aiTable(table, win) {
    const rows = [...table.querySelectorAll("tr")].filter((r) => !aiHidden(r, win));
    let maxCols = 0;
    const rowHtml = rows.map((tr) => {
      const cells = [...tr.children].filter((c) => {
        const t = aiTag(c);
        return (t === "TD" || t === "TH") && !aiHidden(c, win);
      });
      if (!cells.length) return "";
      maxCols = Math.max(maxCols, cells.length);
      const cellsHtml = cells.map((c) => {
        const tag = aiTag(c) === "TH" ? "th" : "td";
        return "<" + tag + ">" + aiInline(c, win).trim() + "</" + tag + ">";
      }).join("");
      return "<tr>" + cellsHtml + "</tr>";
    }).filter(Boolean);
    if (rowHtml.length < 2 || maxCols < 2) return "";
    return "<table>" + rowHtml.join("") + "</table>";
  }
  // AI Mode renders code in a sans-serif div with CSS-only indentation (the
  // leading whitespace is NOT in the DOM — unrecoverable), so we can't detect it
  // by font/tag. Instead flag a multi-line block (<br>-separated) that *reads*
  // like code: a line that starts with a code keyword/symbol, plus several code
  // punctuation chars. Conservative on purpose (prose rarely starts a line with
  // "def "/"const " and carries 3+ of {};=()[]). Indentation will be flat.
  const AI_CODE_LINE_RE = /(^|\n)\s*(def |class |function |async |const |let |var |import |from |export |public |private |static |void |int |func |fn |#include|#define|package |using |return |print\(|println|printf|console\.|System\.|SELECT |INSERT |UPDATE |<\?php|#!\/|\$ |> |<[a-z]+[ >]|\}|\]\)|for \(|while \(|if \()/;
  function aiLooksLikeCode(html) {
    if (!/<br\s*\/?>/i.test(html)) return false;                 // multi-line only
    const code = html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
    if (!AI_CODE_LINE_RE.test(code)) return false;
    return ((code.match(/[{};=()\[\]]/g) || []).length) >= 3;
  }
  function aiAsCode(html) {
    const code = html.replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(?:strong|b|em|i|mark|code)>/gi, "").trim();
    return "<pre><code>" + code + "</code></pre>";
  }
  const aiHasOwnText = (el) => {
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) return true;
    return false;
  };
  const aiStrip = (h) => h.replace(/<[^>]+>/g, "").trim();
  function aiIsHeading(win, el, text) {
    if (!text || text.length > 80 || /[.!?,:]$/.test(text)) return false;
    try {
      const cs = win.getComputedStyle(el);
      return (parseInt(cs.fontWeight) || 400) >= 600 || (parseFloat(cs.fontSize) || 16) >= 18;
    } catch { return false; }
  }
  function aiIsChrome(el) {
    if (!el.getAttribute) return false;
    if (el.getAttribute("role") === "toolbar") return true;
    const al = (el.getAttribute("aria-label") || "").trim().toLowerCase();
    if (al && AI_DENY.has(al)) return true;
    if (el.hasAttribute("aria-live") && (el.textContent || "").trim()) return true;
    return false;
  }
  // AI Mode's citation/sources carousel is a <ul> whose items are each JUST a
  // link (the source title) — with no non-link prose. Content lists always have
  // at least one plain bullet (or substantial text beyond the inline citation),
  // so we skip a list only when (nearly) every item is link-only.
  // AI Mode tags every source card with an "About this result" provenance chip
  // (a button/[role=button] aria-label). Answer-content lists never carry one
  // (their chips read "… - Related results"), so it's the single most reliable
  // "this subtree is a citation/source" signal, robust to class renames.
  function aiHasProvChip(el) {
    if (!el || !el.querySelectorAll) return false;
    return [...el.querySelectorAll('button[aria-label],[role="button"][aria-label]')]
      .some((b) => /^\s*about this result/i.test(b.getAttribute("aria-label") || ""));
  }
  function aiIsSourceList(ul) {
    if (aiHasProvChip(ul)) return true;                                  // a single RICH source card (title+date+snippet) in a <ul>
    const lis = [...ul.querySelectorAll(":scope > li")];
    if (lis.length < 3) return false;
    let srcish = 0;
    for (const li of lis) {
      const as = [...li.querySelectorAll("a[href]")];
      if (!as.length) return false;                                      // a plain bullet → real content
      const full = (li.textContent || "").replace(/\s+/g, " ").trim();
      const linkText = as.map((a) => a.textContent || "").join(" ").replace(/\s+/g, " ").trim();
      if (full && full.length - linkText.length <= 4) srcish++;          // bullet is essentially just the link
    }
    return srcish >= lis.length - 1;
  }
  // AI Mode also drops source citations as loose blocks (not lists): a link
  // card like "U.S. EPA (.gov) Causes of Climate Change | US EPA Sept 3, 2024".
  // Signatures: a TLD shown in parens "(.gov)", a "Publisher | Title … <year>"
  // shape, or a block whose text is essentially just its link.
  function aiIsSourceCite(el) {
    if (!el.querySelector || !el.querySelector("a[href]")) return false;
    const full = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (!full) return false;
    if (/\(\.[a-z]{2,6}\)/i.test(full)) return true;                     // "(.gov)" / "(.com)" source card
    if (/\s\|\s/.test(full) && /\b(19|20)\d{2}\b/.test(full)) return true; // "Publisher | Title … 2024"
    const linkText = [...el.querySelectorAll("a")].map((a) => a.textContent || "").join(" ").replace(/\s+/g, " ").trim();
    if (linkText && full.length - linkText.length <= 4 && full.length > 12) return true; // block is just a link
    return false;
  }
  // A container that is AI Mode's citations/sources block: a dense CLUSTER of
  // clickable sources. The sources render as links OR as chip <button>s with a
  // publisher aria-label ("Reddit · r/learnprogramming - …", "TIOBE Index …"),
  // so count both. Prose is mostly text with the odd inline citation, so its
  // text-per-source is high and it won't match. Lets us drop the whole sources
  // tail in one shot regardless of the exact per-source markup.
  function aiIsSourceCluster(el) {
    if (!el.querySelectorAll) return false;
    if (aiHasProvChip(el)) return true;                                  // a standalone source card (not in a <ul>)
    const links = el.querySelectorAll("a[href]").length;
    const btns = [...el.querySelectorAll('button[aria-label],[role="button"][aria-label]')]
      .filter((b) => /·| - |https?:|\b[a-z0-9-]+\.(com|org|gov|net|edu|io|co|dev|news|me|ai|uk)\b/i.test(b.getAttribute("aria-label") || "")).length;
    const clickable = links + btns;
    if (clickable < 3) return false;
    const full = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (!full) return false;
    const linkText = [...el.querySelectorAll("a")].map((a) => a.textContent || "").join(" ").replace(/\s+/g, " ").trim();
    return linkText.length / full.length > 0.6 || full.length / clickable < 120;
  }
  // Turn one reply's DOM subtree into clean, on-brand semantic HTML. Walks in
  // document order; a block that directly owns text becomes <p> (or <h4> if it
  // renders bold/large); <ul>/<ol> are kept; and collection stops at the first
  // UI-chrome marker (toolbar / action label / live toast) once real prose has
  // been gathered — which drops Google's copy/share/feedback/sources footer.
  function aiExtract(root, win, question) {
    let done = false, chars = 0;
    const qn = aiNorm(question);
    const blocks = [];
    (function walk(node) {
      for (const c of node.children) {
        if (done) return;
        const t = aiTag(c);
        if (t === "MATH") { const m = aiMath(c).replace(/\s+/g, " ").trim(); if (m) { blocks.push("<p>" + m + "</p>"); chars += m.length; } continue; }
        if (AI_DROP.has(t) || aiHidden(c, win)) continue;
        if (t === "H3" && /AI Mode reply/i.test(c.textContent || "")) continue;
        if (aiIsChrome(c) && chars > 150) { done = true; return; }
        if (chars > 150 && AI_STOP_RE.test((c.textContent || "").trim())) { done = true; return; }
        if (chars > 150 && aiIsSourceCluster(c)) { done = true; return; }  // reached the citations/sources tail
        // Code block: AI Mode wraps code in a container around a real <pre> that
        // preserves newlines AND indentation. Emit it as one <pre><code> and do
        // NOT descend — descending shreds it into one <p> per line. Guarded so a
        // prose wrapper that merely contains a <pre> isn't swallowed: we act only
        // on a <pre> itself, a class that says "code", or a node that is almost
        // entirely its <pre> (ratio) — so surrounding paragraphs still render.
        const preEl = t === "PRE" ? c : (c.querySelector ? c.querySelector("pre") : null);
        if (preEl) {
          const cls = (c.getAttribute && c.getAttribute("class")) || "";
          const whole = (c.textContent || "").replace(/\s+/g, "").length || 1;
          const codeLen = (preEl.textContent || "").replace(/\s+/g, "").length;
          if (t === "PRE" || /code/i.test(cls) || codeLen >= whole * 0.6) {
            const code = (preEl.textContent || "").replace(/^\n+/, "").replace(/\s+$/, "").replace(/\n{3,}/g, "\n\n");
            if (code.trim()) { blocks.push("<pre><code>" + aiEsc(code) + "</code></pre>"); chars += code.length; }
            continue;
          }
        }
        if (t === "TABLE") {
          const tb = aiTable(c, win);
          if (tb) { blocks.push(tb); chars += (c.textContent || "").length; continue; }
          // not a real grid → fall through to the generic walk
        }
        if (t === "UL" || t === "OL") {
          if (aiIsSourceList(c)) continue;                               // drop the citation/sources carousel
          const items = [...c.querySelectorAll(":scope > li")].map((li) => aiInline(li, win).trim()).filter(Boolean);
          if (items.length) {
            blocks.push((t === "OL" ? "<ol>" : "<ul>") + items.map((i) => "<li>" + i + "</li>").join("") + (t === "OL" ? "</ol>" : "</ul>"));
            chars += items.join(" ").length;
          }
          continue;
        }
        if (aiHasOwnText(c)) {
          const html = aiInline(c, win).trim();
          const text = aiStrip(html);
          if (text && /[\p{L}\p{N}]/u.test(text) && !AI_DENY.has(text.toLowerCase()) && !AI_DENY_RE.test(text) && !/^\+\d+$/.test(text) && !(qn && aiNorm(text) === qn) && !aiIsSourceCite(c)) {
            blocks.push(
              aiLooksLikeCode(html) ? aiAsCode(html)
              : aiIsHeading(win, c, text) ? ("<h4>" + html + "</h4>")
              : ("<p>" + html + "</p>")
            );
            chars += text.length;
          }
          continue;
        }
        walk(c);
      }
    })(root);
    // A heading must INTRODUCE content. AI Mode often renders short bold lines
    // (follow-up options like "Casualty and lifeboat numbers", standalone bold
    // labels) that look like headings by weight but aren't — demote any <h4>
    // not immediately followed by a non-heading block back to a <p>, so it reads
    // as a bold line instead of a giant dangling section title.
    for (let i = 0; i < blocks.length; i++) {
      if (/^<h4>/.test(blocks[i])) {
        const next = blocks[i + 1];
        if (!next || /^<h4>/.test(next)) blocks[i] = "<p>" + blocks[i].slice(4, -5) + "</p>";
      }
    }
    // Collapse a double colon left when a bold label already ends in ":" and
    // Google adds its own ": " separator (e.g. "<strong>Reactants (Inputs):</strong>: 6…").
    return blocks.join("\n").trim().replace(/:(<\/(?:strong|b)>)\s*:/g, ":$1");
  }

  const aiReplyHeads = (doc) =>
    [...doc.querySelectorAll('h3,[role="heading"]')].filter((h) => /AI Mode reply/i.test(h.textContent || ""));
  const aiCountReplies = (doc) => aiReplyHeads(doc).length;
  // The container of the LATEST reply: climb from the last reply heading, but
  // never so high that the container swallows an earlier reply — that bounds it
  // to exactly the current turn's card (class-agnostic).
  function aiLatestReplyRoot(doc) {
    const heads = aiReplyHeads(doc);
    if (!heads.length) return null;
    const last = heads[heads.length - 1];
    let node = last, root = last;
    for (let i = 0; i < 9 && node.parentElement && node.parentElement !== doc.body; i++) {
      const p = node.parentElement;
      if (heads.filter((h) => p.contains(h)).length > 1) break;
      root = p; node = p;
    }
    return root;
  }
  // Generation in progress == a visible "Stop" control exists.
  function aiIsGenerating(doc) {
    const s = doc.querySelector('button[aria-label="Stop" i],[role="button"][aria-label="Stop" i]');
    return !!(s && s.offsetParent !== null);
  }
  // Type a follow-up into AI Mode's composer and submit (keeps conversation
  // context). Prefers the follow-up textarea; Enter submits, with a Send-button
  // fallback if the value is still sitting there a moment later.
  function aiSubmitFollowup(win, q) {
    const doc = win.document;
    const tas = [...doc.querySelectorAll("textarea")].filter((t) => t.offsetParent !== null);
    if (!tas.length) throw new Error("composer not found");
    const ta = tas.find((t) => /follow|ask|share some details/i.test(
      (t.getAttribute("aria-label") || t.placeholder || ""))) || tas[tas.length - 1];
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, q);
    ta.dispatchEvent(new win.Event("input", { bubbles: true }));
    ta.dispatchEvent(new win.Event("change", { bubbles: true }));
    const key = (type) => ta.dispatchEvent(new win.KeyboardEvent(type,
      { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    key("keydown"); key("keyup");
    setTimeout(() => {
      try {
        if ((ta.value || "").trim() !== q.trim()) return;                 // Enter already sent it
        const send = [...doc.querySelectorAll('button[aria-label],[role="button"][aria-label]')]
          .find((b) => /^send$/i.test(b.getAttribute("aria-label") || "") && b.offsetParent !== null);
        if (send) send.click();
      } catch {}
    }, 300);
  }

  // Attach image files to AI Mode's composer. Google injects the <input type=file>
  // only once the "Add files" menu is opened, so reveal it first, then set the
  // files through a DataTransfer built IN THE FRAME'S REALM (cross-realm File/
  // FileList assignment throws otherwise) and wait for the upload to register.
  function aiFileInput(doc) {
    const ins = [...doc.querySelectorAll('input[type="file"]')];
    return ins.find((i) => /image\//i.test(i.accept || "")) || ins[0] || null;
  }
  function aiHasRemove(doc) {
    return [...doc.querySelectorAll('button,[role="button"]')].some((b) =>
      /^remove /i.test(b.getAttribute("aria-label") || ""));
  }
  // Google's menu buttons ignore a bare .click() through the proxy — they open
  // only on a full pointer sequence. The "Add files" menu is what injects the
  // <input type=file> elements, so we must open it for real.
  function aiRealClick(el, win) {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      try { el.dispatchEvent(new (win.MouseEvent || MouseEvent)(type, { bubbles: true, cancelable: true, view: win })); } catch {}
    }
  }
  async function aiAttachFiles(win, files) {
    const doc = win.document;
    let input = aiFileInput(doc);
    if (!input) {
      const add = [...doc.querySelectorAll('button,[role="button"]')].find((b) =>
        b.offsetParent !== null && /add files|add image|upload|attach/i.test(b.getAttribute("aria-label") || ""));
      if (add) {
        aiRealClick(add, win);
        input = await aiWaitFor(() => aiFileInput(doc), 6000, 200);
      }
    }
    if (!input) throw new Error("upload control not found");
    const DT = win.DataTransfer || DataTransfer;
    const FileCtor = win.File || File;
    const U8 = win.Uint8Array || Uint8Array;
    const dt = new DT();
    for (const f of files) {
      const buf = await f.arrayBuffer();
      dt.items.add(new FileCtor([new U8(buf)], f.name || "image", { type: f.type || "image/png" }));
    }
    input.files = dt.files;
    input.dispatchEvent(new (win.Event || Event)("change", { bubbles: true }));
    // File accepted == a "Remove <name>" control appears.
    if (!await aiWaitFor(() => aiHasRemove(doc), 30000, 300)) throw new Error("upload not accepted");
    // Then let the bytes finish uploading (progress indicators clear); tolerant of
    // a lingering spinner — AI Mode still submits with the attachment either way.
    await aiWaitFor(() => doc.querySelectorAll('[role="progressbar"],progress').length === 0, 20000, 300);
  }

  // Google's "unusual traffic" bot-check — the /sorry/ reCAPTCHA interstitial AI
  // Mode serves when the shared exit IP looks suspicious. Detected so the UI can
  // surface it for the user to solve (which sets a GOOGLE_ABUSE_EXEMPTION cookie).
  function aiIsChallenge(doc) {
    if (!doc) return false;
    try {
      const href = (doc.defaultView && doc.defaultView.location && doc.defaultView.location.href) || "";
      if (/\/sorry\//i.test(href)) return true;
    } catch {}
    try {
      const t = (doc.body && doc.body.innerText) || "";
      if (/detected unusual traffic|unusual traffic from your (computer|network)/i.test(t)) return true;
    } catch {}
    return false;
  }

  // Watch the current turn's answer: emit partial HTML as it streams, resolve
  // with the final HTML when generation stops and the text settles.
  async function aiStream(expectIndex, cbs, question) {
    const doc = () => aiEngine.win && aiEngine.win.document;
    let deadline = Date.now() + 70000;
    // Wait for the reply, a bot-check interstitial, or Stop — whichever comes first.
    await aiWaitFor(() => aiEngine._abort ||
      (doc() && doc().body && (aiIsChallenge(doc()) || aiCountReplies(doc()) >= expectIndex)), 30000, 140);
    if (aiEngine._abort) { try { cbs.onDone && cbs.onDone(""); } catch {} return ""; }
    // "Unusual traffic" reCAPTCHA: hand the frame to the UI so the user can solve
    // it in place, then resume once the challenge clears (exemption cookie set).
    if (aiIsChallenge(doc())) {
      try { cbs.onChallenge && cbs.onChallenge(aiEngine.iframe); } catch {}
      const cleared = await aiWaitFor(() => aiEngine._abort || !aiIsChallenge(doc()), 180000, 400);
      try { cbs.onResolve && cbs.onResolve(); } catch {}
      if (aiEngine._abort) { try { cbs.onDone && cbs.onDone(""); } catch {} return ""; }
      if (!cleared) throw new Error("challenge-unsolved");
      // Solving redirects the frame back to the original query — wait for the answer.
      deadline = Date.now() + 70000;
      await aiWaitFor(() => aiEngine._abort ||
        (doc() && doc().body && aiCountReplies(doc()) >= expectIndex), 30000, 140);
      if (aiEngine._abort) { try { cbs.onDone && cbs.onDone(""); } catch {} return ""; }
    }
    let lastHTML = "", stableAt = Date.now(), emitted = false, aborted = false;
    while (Date.now() < deadline) {
      if (aiEngine._abort) { aborted = true; break; }                    // user pressed Stop
      const d = doc();
      const root = d ? aiLatestReplyRoot(d) : null;
      const html = root ? aiExtract(root, aiEngine.win, question) : "";
      if (html && html !== lastHTML) {
        lastHTML = html; stableAt = Date.now(); emitted = true;
        try { cbs.onUpdate && cbs.onUpdate(html); } catch {}
      }
      const gen = d ? aiIsGenerating(d) : false;
      const stable = Date.now() - stableAt;
      if (emitted && !gen && stable > 900) break;                        // finished + settled
      if (emitted && stable > 6000) break;                               // safety: stuck "Stop"
      await aiSleep(170);
    }
    // On abort, return whatever we have (possibly empty) — the caller decides how
    // to present a stopped turn; never surface it as an error.
    if (aborted || !emitted) { if (aborted) { try { cbs.onDone && cbs.onDone(lastHTML); } catch {} return lastHTML; } throw new Error("no answer"); }
    try { cbs.onDone && cbs.onDone(lastHTML); } catch {}
    return lastHTML;
  }

  let aiBusy = false;
  const aiApi = {
    /** Prewarm the hidden engine frame + SW ahead of the first question. */
    warm() { aiEnsure().catch(() => {}); },
    /** Whether a conversation is already underway (for the UI's new-chat state). */
    hasConversation() { return aiEngine.turn > 0; },
    /** Ask a question. cbs = { onUpdate(html), onDone(html), onError(err), files }.
     *  `files` (optional array of File) are attached as images to the turn. */
    async ask(question, cbs = {}) {
      question = String(question || "").trim();
      const files = cbs.files && cbs.files.length ? cbs.files : null;
      if (!question && !files) return;
      if (aiBusy) { cbs.onError && cbs.onError(new Error("busy")); return; }
      // Attachments need a query string for AI Mode — fall back to a sensible one.
      const effQ = question || (files.length > 1 ? "What are these images?" : "What is in this image?");
      aiBusy = true;
      aiEngine._abort = false;
      try {
        await aiEnsure();
        let expectIndex;
        if (aiEngine.turn === 0 || !aiEngine.win) {
          const nav = new Promise((res) => { aiEngine._navResolve = res; });
          if (files) {
            // With attachments the query can't ride on the URL — load the AI Mode
            // composer, attach the files, then type + submit like a follow-up.
            aiEngine.frame.go("https://www.google.com/search?udm=50&hl=en&gl=us");
            await Promise.race([nav, aiSleep(16000)]);
            await aiWaitFor(() => aiEngine.win && aiEngine.win.document && aiEngine.win.document.querySelector("textarea"), 12000, 150);
            await aiAttachFiles(aiEngine.win, files);
            aiSubmitFollowup(aiEngine.win, effQ);
          } else {
            // Fresh text conversation: navigate straight to the query.
            aiEngine.frame.go("https://www.google.com/search?udm=50&hl=en&gl=us&q=" + encodeURIComponent(effQ));
            await Promise.race([nav, aiSleep(16000)]);
            await aiWaitFor(() => aiEngine.win && aiEngine.win.document && aiEngine.win.document.body, 9000, 100);
          }
          expectIndex = 1;
        } else {
          // Follow-up: type into the composer so AI Mode keeps the thread context.
          const prev = aiCountReplies(aiEngine.win.document);
          if (files) await aiAttachFiles(aiEngine.win, files);
          aiSubmitFollowup(aiEngine.win, effQ);
          expectIndex = prev + 1;
        }
        const out = await aiStream(expectIndex, cbs, effQ);
        aiEngine.turn++;                 // count only a turn that actually produced an answer
        return out;
      } catch (e) {
        // Don't leave the engine half-open so the NEXT question fails too: if no
        // working conversation is established yet (first turn) or the frame is
        // gone, tear it down so the next ask starts completely fresh.
        if (aiEngine.turn === 0 || !aiEngine.win) { try { aiApi.reset(); } catch {} }
        cbs.onError && cbs.onError(e);
        throw e;
      } finally {
        aiBusy = false;
        aiEngine._abort = false;
      }
    },
    /** Cancel the in-flight question; the partial answer (if any) is kept. */
    stop() { aiEngine._abort = true; },
    /** Start a brand-new conversation (tears the hidden frame down). */
    reset() {
      try { aiEngine.frame && aiEngine.frame.destroy && aiEngine.frame.destroy(); } catch {}
      try { aiEngine.iframe && aiEngine.iframe.remove(); } catch {}
      aiEngine.iframe = aiEngine.frame = aiEngine.win = aiEngine.client = null;
      aiEngine.turn = 0; aiEngine._navResolve = null;
    },
  };

  // ===== Cheap-API fallback engine ("llm") — PRE-BUILT, inactive by default =====
  // Same interface as aiApi above, but answers come from the server-side LLM proxy
  // at same-origin /ai-llm (relayed to the backend on static fronts), which holds
  // the provider key. No hidden Google frame → no "unusual traffic" wall, so
  // onChallenge never fires. Selected only when the "llm" engine is active (see
  // AI_ENGINE below); otherwise the Google-AI-Mode scrape engine (aiApi) is used.
  // This is the fallback for if the quick-check CAPTCHA proves too frequent under
  // real multi-user load — see deploy/ai-residential-egress-scope.md.
  function aiEscHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  // Inline markdown on ALREADY-ESCAPED text → a safe tag whitelist.
  function aiMdInline(s) {
    s = s.replace(/`([^`]+)`/g, (_, c) => "<code>" + c + "</code>");
    s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+?)\*/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^_\w])_([^_\n]+?)_/g, "$1<em>$2</em>");
    // Links: http/https only (scheme forced), so no javascript:/data: injection.
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_, t, u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + "</a>");
    return s;
  }
  // Markdown → safe HTML. Escapes everything first, then builds a whitelist of
  // p / h4 / ul / ol / li / strong / em / code / pre / a. innerHTML-safe.
  function aiMdToHtml(md) {
    const out = [];
    const parts = String(md || "").split("```");
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {                     // inside a fenced code block
        let code = parts[i];
        const firstNL = code.indexOf("\n");
        if (firstNL >= 0 && /^[a-zA-Z0-9+#.\- ]*$/.test(code.slice(0, firstNL))) code = code.slice(firstNL + 1);
        out.push("<pre><code>" + aiEscHtml(code.replace(/\n$/, "")) + "</code></pre>");
        continue;
      }
      const lines = parts[i].split("\n");
      let list = null, para = [];
      const flushList = () => { if (list) { out.push("</" + list + ">"); list = null; } };
      const flushPara = () => { if (para.length) { out.push("<p>" + aiMdInline(aiEscHtml(para.join(" "))) + "</p>"); para = []; } };
      for (const raw of lines) {
        const line = raw.replace(/\s+$/, "");
        if (!line.trim()) { flushPara(); flushList(); continue; }
        let m;
        if ((m = line.match(/^#{1,6}\s+(.*)$/))) { flushPara(); flushList(); out.push("<h4>" + aiMdInline(aiEscHtml(m[1])) + "</h4>"); continue; }
        if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { flushPara(); if (list !== "ul") { flushList(); out.push("<ul>"); list = "ul"; } out.push("<li>" + aiMdInline(aiEscHtml(m[1])) + "</li>"); continue; }
        if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushPara(); if (list !== "ol") { flushList(); out.push("<ol>"); list = "ol"; } out.push("<li>" + aiMdInline(aiEscHtml(m[1])) + "</li>"); continue; }
        flushList(); para.push(line.trim());
      }
      flushPara(); flushList();
    }
    return out.join("");
  }
  function aiFileToDataURL(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(r.error || new Error("read failed"));
      r.readAsDataURL(file);
    });
  }
  const aiLlm = { convo: [], busy: false, ctrl: null };
  const aiLlmApi = {
    warm() {},                                      // nothing to prewarm
    hasConversation() { return aiLlm.convo.length > 0; },
    async ask(question, cbs = {}) {
      question = String(question || "").trim();
      const files = cbs.files && cbs.files.length ? cbs.files : null;
      if (!question && !files) return;
      if (aiLlm.busy) { cbs.onError && cbs.onError(new Error("busy")); return; }
      aiLlm.busy = true;
      const ctrl = new AbortController();
      aiLlm.ctrl = ctrl;
      let content;
      if (files) {
        content = [{ type: "text", text: question || (files.length > 1 ? "What are these images?" : "What is in this image?") }];
        for (const f of files) { try { content.push({ type: "image_url", image_url: { url: await aiFileToDataURL(f) } }); } catch {} }
      } else {
        content = question;
      }
      aiLlm.convo.push({ role: "user", content });
      let text = "";
      try {
        const resp = await fetch("/ai-llm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages: aiLlm.convo }),
          signal: ctrl.signal,
        });
        if (!resp.ok || !resp.body) throw new Error("ai-llm HTTP " + resp.status);
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            try {
              const j = JSON.parse(data);
              const d = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
              if (d) { text += d; cbs.onUpdate && cbs.onUpdate(aiMdToHtml(text)); }
            } catch {}
          }
        }
        if (text.trim()) {
          aiLlm.convo.push({ role: "assistant", content: text });
          const html = aiMdToHtml(text);
          cbs.onDone && cbs.onDone(html);
          return html;
        }
        aiLlm.convo.pop();                          // empty reply — don't desync the thread
        cbs.onDone && cbs.onDone("");
        return "";
      } catch (e) {
        if (e && e.name === "AbortError") {         // Stop pressed: keep any partial answer
          if (text.trim()) { aiLlm.convo.push({ role: "assistant", content: text }); const h = aiMdToHtml(text); cbs.onDone && cbs.onDone(h); return h; }
          aiLlm.convo.pop(); cbs.onDone && cbs.onDone(""); return "";
        }
        aiLlm.convo.pop();                          // failed turn — drop the dangling user msg
        cbs.onError && cbs.onError(e);
        throw e;
      } finally {
        aiLlm.busy = false;
        aiLlm.ctrl = null;
      }
    },
    stop() { try { aiLlm.ctrl && aiLlm.ctrl.abort(); } catch {} },
    reset() { try { aiLlm.ctrl && aiLlm.ctrl.abort(); } catch {} aiLlm.convo = []; aiLlm.ctrl = null; },
  };

  // Which AI engine is live. Default "scrape" (the Google-AI-Mode engine) so this
  // pre-build changes nothing. Flip to "llm" fleet-wide by setting
  // window.HALCYON_AI_ENGINE="llm" in the front shell + rebuilding (and setting
  // HALCYON_AI_KEY on the backend); or per-browser for testing via
  // localStorage["halcyon:aiengine"]="llm".
  const AI_ENGINE = (() => {
    try { const o = localStorage.getItem("halcyon:aiengine"); if (o === "llm" || o === "scrape") return o; } catch {}
    return (typeof window !== "undefined" && window.HALCYON_AI_ENGINE === "llm") ? "llm" : "scrape";
  })();
  const aiActive = AI_ENGINE === "llm" ? aiLlmApi : aiApi;

  const Halcyon = {
    /** Give the runtime the container element where tab <iframe>s are mounted. */
    initTabs(container) {
      framesContainer = container;
    },
    /** Open a NEW tab, optionally navigating it. Returns the new tab id. */
    async newTab(input) {
      const tab = createTab();
      if (input != null && String(input).trim()) await this.go(input, tab.id);
      return tab.id;
    },
    /** Navigate a tab (the active one by default) to `input` (URL or search). */
    async go(input, tabId) {
      const url = normalizeInput(input);
      if (!url) return null;
      const { controller, UrlWatcher } = await boot();
      let tab = tabId ? tabs.get(tabId) : tabs.get(activeTabId);
      if (!tab) tab = createTab();
      // Lazily create the frame + iframe on first navigation.
      if (!tab.frame) {
        tab.iframe = document.createElement("iframe");
        tab.iframe.className = "frame";
        tab.iframe.title = "Halcyon";
        framesContainer.appendChild(tab.iframe);
        tab.frame = controller.createFrame(tab.iframe, {
          plugins: [new UrlWatcher(tab.id)],
        });
        showActiveIframe();
      }
      tab.loading = true;
      tab.url = url;
      setTabTitle(tab);
      notifyTabs();
      tab.frame.go(url);
      return url;
    },
    /** Make `id` the active tab. */
    switchTab(id) {
      if (!tabs.has(id)) return;
      activeTabId = id;
      showActiveIframe();
      notifyTabs();
    },
    /** Close a tab and free its frame. */
    closeTab(id) {
      const tab = tabs.get(id);
      if (!tab) return;
      if (activeTabId === id) {
        const rest = [...tabs.keys()].filter((k) => k !== id);
        activeTabId = rest.length ? rest[rest.length - 1] : null;
      }
      // Hide the closing frame the way a tab-switch does (display:none, which
      // discards its layer cleanly) and reveal the new active frame BEFORE
      // removing the closing one from the DOM. Removing a still-visible iframe
      // synchronously leaves its stale compositor layer ghosting over the
      // newly-revealed tab for a frame — that's the "it keeps showing the page
      // I was on" glitch.
      if (tab.iframe) tab.iframe.style.display = "none";
      tabs.delete(id);
      showActiveIframe();
      notifyTabs();
      requestAnimationFrame(() => {
        try {
          tab.frame?.destroy?.();
        } catch {}
        tab.iframe?.remove();
      });
    },
    /** Subscribe to tab-state changes; fires immediately with current state. */
    onTabs(fn) {
      tabListeners.add(fn);
      fn(snapshot());
      return () => tabListeners.delete(fn);
    },
    /** Current tab-state snapshot. */
    tabsState: snapshot,
    back() {
      tabs.get(activeTabId)?.frame?.back();
    },
    forward() {
      tabs.get(activeTabId)?.frame?.forward();
    },
    reload() {
      const t = tabs.get(activeTabId);
      if (t?.frame) {
        t.loading = true;
        notifyTabs();
        t.frame.reload();
      }
    },
    /** Send the active tab back to the Halcyon home — a fresh "New Tab" state.
     *  Like a browser's home button: the current page is unloaded and the next
     *  search navigates this same tab (so the tab chip matches the home view
     *  instead of staying stuck on the old site). */
    goHome() {
      const tab = tabs.get(activeTabId);
      if (!tab) return;
      try {
        tab.frame?.destroy?.();
      } catch {}
      tab.iframe?.remove();
      tab.frame = tab.iframe = tab.win = null;
      tab.url = "";
      tab.title = "New Tab";
      tab.loading = false;
      notifyTabs();
    },
    /** Remove modal overlays + restore scroll in the active tab. Returns count. */
    removeOverlay() {
      try {
        return killOverlays(tabs.get(activeTabId)?.win);
      } catch {
        return 0;
      }
    },
    /** Strip tracking query params from a URL (LegitimateURLShortener rules). */
    cleanUrl,
    normalizeInput,
    /** Read ad-blocker stats from the service worker. */
    adblockState() {
      return new Promise((resolve) => {
        const sw = navigator.serviceWorker.controller;
        if (!sw) return resolve(null);
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        sw.postMessage({ halcyonQuery: "stats" }, [ch.port2]);
        setTimeout(() => resolve(null), 600);
      });
    },
    /** Turn ad blocking on/off (persisted locally, pushed to the SW). */
    setAdblock(on) {
      localStorage.setItem("halcyon:adblock", on ? "1" : "0");
      navigator.serviceWorker.controller?.postMessage({ halcyonAdblock: !!on });
      return this.adblockState();
    },
    /** Turn AI content-farm blocking on/off (persisted locally, pushed to SW). */
    setAiblock(on) {
      localStorage.setItem("halcyon:aiblock", on ? "1" : "0");
      navigator.serviceWorker.controller?.postMessage({ halcyonAiblock: !!on });
    },
    /** Warm up the SW + controller ahead of the first navigation. */
    preboot: boot,
    /** Halcyon AI — custom chat. Default engine scrapes a hidden proxied AI Mode
     *  frame; the "llm" engine (aiLlmApi) is the server-side cheap-API fallback. */
    ai: aiActive,
  };

  window.Halcyon = Halcyon;
})();
