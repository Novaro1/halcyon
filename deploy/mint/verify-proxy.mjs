// Halcyon real-browser proxy verifier.
// Loads a Halcyon FRONT in headless Chromium, waits for the PoW gate to pass and
// the Scramjet service worker to take control, drives the omnibox to proxy a known
// test site, and asserts the proxied content actually renders. This is the
// functional check neither the Filter Fleet (filter verdicts) nor cloak-check
// (/wisp/ leaks) can do — it proves the front genuinely proxies, in a real browser
// that can register a service worker (the built-in pane can't).
//
// usage: node verify-proxy.mjs <front-url> [test-url] [marker]
// exit:  0 = proxied OK · 1 = did not proxy · 2 = bad args
// prints a one-line JSON result on stdout; progress on stderr.
import { chromium } from "playwright";

const FRONT = process.argv[2];
const TEST_URL = process.argv[3] || "https://example.com/";
const MARKER = process.argv[4] || "Example Domain";
if (!FRONT) { console.error("usage: node verify-proxy.mjs <front-url> [test-url] [marker]"); process.exit(2); }

const log = (...a) => console.error("[verify]", ...a);
const result = { ok: false, front: FRONT, test: TEST_URL, marker: MARKER, swActive: false, gatePassed: false, reason: "" };

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
try {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") log("page-console-error:", m.text().slice(0, 160)); });

  log("loading front", FRONT);
  await page.goto(FRONT, { waitUntil: "domcontentloaded", timeout: 45000 });

  // 1) gate passes + SW takes control
  try {
    await page.waitForFunction(() => {
      const gate = document.querySelector("#halcyon-gate");
      const cs = gate && getComputedStyle(gate);
      const gateGone = !gate || gate.hidden || (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0"));
      const sw = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
      return gateGone && sw;
    }, { timeout: 90000 });
    result.gatePassed = true; result.swActive = true;
    log("gate passed + SW controller active");
  } catch { result.reason = "gate/SW not ready within 90s (gate never cleared or SW never registered)"; throw new Error(result.reason); }

  // 2) drive the omnibox to proxy the test site
  await page.waitForSelector("#search-input", { state: "visible", timeout: 15000 });
  await page.fill("#search-input", TEST_URL);
  await page.press("#search-input", "Enter");
  log("submitted test URL via omnibox");

  // 3) poll every frame (proxied content is served same-origin by the SW) for the marker
  const deadline = Date.now() + 75000;
  while (Date.now() < deadline && !result.ok) {
    for (const fr of page.frames()) {
      try {
        const txt = await fr.evaluate(() => (document.body ? document.body.innerText : "") + " " + document.title);
        if (txt && txt.includes(MARKER)) { result.ok = true; break; }
      } catch { /* frame navigating / detached — retry next loop */ }
    }
    if (!result.ok) await page.waitForTimeout(1500);
  }
  if (!result.ok && !result.reason) result.reason = `marker "${MARKER}" not found in any frame within 75s of submitting ${TEST_URL}`;
} catch (e) {
  if (!result.reason) result.reason = e.message || String(e);
} finally {
  await browser.close();
}

console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
