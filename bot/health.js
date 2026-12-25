// Halcyon health checks — the "is this mirror actually working?" logic, kept
// separate from Discord so it can be unit-tested without a bot token.
//
// The old check treated ANY HTTP response as "up", so a Caddy 502, a parked
// domain, or a school-filter block page all showed green. A *healthy* Halcyon
// mirror instead answers GET / with 200 and a Halcyon page — the PoW gate, the
// legacy passphrase login, or the app shell all carry `<title>Halcyon</title>`.
// That one response proves the whole chain (DNS → valid cert → Caddy → the
// Scramjet app) is alive. We look for that marker and classify everything else as
// "degraded" (server answered, but it isn't serving Halcyon) or "down"
// (couldn't reach it at all).

// A healthy front is identified by EITHER marker, present in the served source
// and absent from 502s / parked / filter-block pages:
//   - `halcyon-ok`  — the protected beacon string kept through every cloak pass;
//     present on ALL cloaked fronts incl. SVG-only entries (e.g. the jsDelivr
//     notes.svg mirror, which has no <title> at all).
//   - `<title>Halcyon</title>` — still in the served HTML source (the homoglyph
//     cloak rewrites the title at RUNTIME in the browser, so a server-side fetch
//     sees the original); covers an un-cloaked front like the raw backend.
// Match ANY one (`.some`), so every mirror type health-checks correctly.
const HALCYON_SIGNATURE = [/halcyon-ok/i, /<title>\s*Halcyon\s*<\/title>/i];

export const UP = "up";
export const DEGRADED = "degraded";
export const DOWN = "down";

export const STATE_EMOJI = { [UP]: "🟢", [DEGRADED]: "🟠", [DOWN]: "🔴" };

// Render one confirmed transition as an ops-channel line. Outages (down/
// degraded) get the optional role @mention; recoveries never ping.
export function formatAlert(t, { label, roleId = "" } = {}) {
  const emoji = STATE_EMOJI[t.to] || "⚪";
  const recovered = t.to === UP;
  const verb = recovered ? "recovered" : t.to === DOWN ? "went **DOWN**" : "is **degraded**";
  const mention = !recovered && roleId ? `<@&${roleId}> ` : "";
  const code = t.result?.status ? ` · HTTP ${t.result.status}` : "";
  const lat = Number.isFinite(t.result?.ms) ? ` · ${t.result.ms}ms` : "";
  return `${mention}${emoji} \`${label}\` ${verb}` + (recovered ? "" : ` — ${t.reason}`) + code + lat;
}

// Pure decision function — takes an already-collected sample and returns a
// verdict. Split out from the network so it's trivially testable.
//   sample: { error?: string, status?: number, body?: string }
export function decide(sample) {
  if (sample.error) {
    return { state: DOWN, reason: sample.error };
  }
  const { status, body = "" } = sample;
  if (status === 200 && HALCYON_SIGNATURE.some((rx) => rx.test(body))) {
    return { state: UP, reason: "ok" };
  }
  if (status >= 500) {
    return { state: DEGRADED, reason: "proxy or origin error" };
  }
  if (status === 200) {
    return { state: DEGRADED, reason: "not the Halcyon page (parked or blocked?)" };
  }
  return { state: DEGRADED, reason: "unexpected response" };
}

// Fetch GET <url>/ and classify it. Never throws — a failure is a verdict.
export async function probe(url, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      signal: ctrl.signal,
      // Ask like a browser: Halcyon sends HTML clients from / → /login (200,
      // passphrase page), which is the signature we match. Without this header
      // the gate just answers a bare 401 and we can't tell it's really Halcyon.
      headers: { "User-Agent": "HalcyonStatusBot/1.0 (+health-check)", Accept: "text/html" },
    });
    // The login page is tiny; cap the read so a misbehaving host can't stream MBs.
    const body = (await res.text()).slice(0, 65536);
    const verdict = decide({ status: res.status, body });
    return { url, ...verdict, status: res.status, ms: Date.now() - started };
  } catch (e) {
    const reason =
      e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : (e.message || "unreachable");
    return { url, ...decide({ error: reason }), status: null, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// Probe a mirror's GAMES CATALOG: GET <base>/games.json and classify it.
// A healthy front answers 200 with a non-empty JSON array (the ~1,200-game
// manifest app.js renders the Games tab from). The build-script regression that
// dropped games.json from the image showed up here as a 404 while the page
// itself stayed UP — exactly the case the page-health probe can't see. Mirrors
// that never shipped a catalog just read DOWN and, because StatusMonitor adopts
// a host's first-seen state silently, never alert; only a real UP→DOWN change
// (a front that WAS serving the catalog starts failing) pages. Never throws.
export async function probeCatalog(base, { timeoutMs = 10000, fetchImpl = fetch, minGames = 1 } = {}) {
  const started = Date.now();
  let url;
  try {
    url = new URL("games.json", base.endsWith("/") ? base : base + "/").toString();
  } catch {
    url = base.replace(/\/?$/, "/") + "games.json";
  }
  const done = (state, reason, status) => ({ url, catalog: true, state, reason, status, ms: Date.now() - started });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": "HalcyonStatusBot/1.0 (+games-check)", Accept: "application/json" },
    });
    if (res.status !== 200) {
      // A 5xx is the origin/proxy struggling (degraded); a 404/403/anything else
      // means the catalog isn't being served at all (down).
      return done(res.status >= 500 ? DEGRADED : DOWN, `games.json HTTP ${res.status}`, res.status);
    }
    // The catalog is ~100KB; cap the read so a misbehaving host can't stream MBs.
    const text = (await res.text()).slice(0, 4_000_000);
    let games;
    try {
      games = JSON.parse(text);
    } catch {
      // 200 but not JSON = the SW/gate/an error page answered instead of the file.
      return done(DOWN, "games.json isn't JSON (intercepted or error page?)", 200);
    }
    if (!Array.isArray(games)) return done(DOWN, "games.json isn't an array", 200);
    if (games.length < minGames) return done(DEGRADED, `games.json has only ${games.length} games`, 200);
    return done(UP, `ok (${games.length} games)`, 200);
  } catch (e) {
    const reason =
      e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : e.message || "unreachable";
    return done(DOWN, reason, null);
  } finally {
    clearTimeout(timer);
  }
}

// Probe a BACKEND's end-to-end health endpoint: GET <healthUrl> (the server's
// /healthz), which does a real outbound canary fetch and answers 200 {ok:true}
// when the box can reach the open web, or 503 {ok:false,error} when it can't.
// This is the one check the per-front page-probe can't do: a CDN-hosted static
// front serves its shell (→ UP) even while the backend it tunnels through is
// dead. Since every front funnels to one backend, the bot gates the whole fleet
// on this. Same verdict shape as probe() so StatusMonitor can track it. Never
// throws — a failure is a DOWN verdict.
export async function probeBackend(healthUrl, { timeoutMs = 6000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(healthUrl, {
      redirect: "manual",
      signal: ctrl.signal,
      headers: { "User-Agent": "HalcyonStatusBot/1.0 (+backend-check)", Accept: "application/json" },
    });
    let json = null;
    try { json = JSON.parse((await res.text()).slice(0, 4096)); } catch { /* non-JSON */ }
    const ms = Date.now() - started;
    if (res.status === 200 && json && json.ok === true) {
      return { url: healthUrl, backend: true, state: UP, reason: "ok", status: 200, ms };
    }
    // 503 {ok:false} is the backend telling us egress is broken; anything else
    // non-200 is the backend itself struggling (Caddy up, app wedged, etc.).
    const reason = (json && json.error) || (res.status === 503 ? "backend can't reach the web" : `backend HTTP ${res.status}`);
    return { url: healthUrl, backend: true, state: DOWN, reason, status: res.status, ms };
  } catch (e) {
    const reason =
      e.name === "AbortError" ? `no response in ${timeoutMs / 1000}s (timeout)` : (e.message || "unreachable");
    return { url: healthUrl, backend: true, state: DOWN, reason, status: null, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// Tracks each host's state across polls and reports only *confirmed* changes, so
// a single blip (one timeout from a flaky free-DNS host or a transient filter
// hiccup) doesn't page staff. A new verdict must repeat `confirmThreshold` times
// in a row before it's committed and a transition is emitted.
export class StatusMonitor {
  constructor({ confirmThreshold = 2 } = {}) {
    this.confirmThreshold = Math.max(1, confirmThreshold);
    this.hosts = new Map(); // key -> { stable, candidate, count }
  }

  // Feed the latest round of results: [{ url, state, reason, ... }].
  // Returns the transitions that just became confirmed:
  //   [{ key, from, to, reason, result }]
  update(results) {
    const transitions = [];
    for (const result of results) {
      const key = result.url;
      const to = result.state;
      let rec = this.hosts.get(key);

      if (!rec) {
        // First time we've seen this host — adopt its state silently (no alert
        // on startup), so we only ever report genuine changes afterwards.
        this.hosts.set(key, { stable: to, candidate: null, count: 0, reason: result.reason });
        continue;
      }

      if (to === rec.stable) {
        rec.candidate = null;
        rec.count = 0;
        rec.reason = result.reason;
        continue;
      }

      if (to === rec.candidate) {
        rec.count += 1;
      } else {
        rec.candidate = to;
        rec.count = 1;
      }

      if (rec.count >= this.confirmThreshold) {
        transitions.push({ key, from: rec.stable, to, reason: result.reason, result });
        rec.stable = to;
        rec.candidate = null;
        rec.count = 0;
        rec.reason = result.reason;
      }
    }
    return transitions;
  }

  // Current committed state for a host (for rendering), or null if unknown.
  stateOf(key) {
    return this.hosts.get(key)?.stable ?? null;
  }
}
