# Halcyon Games — built-in games section (IN PROGRESS)

## Proven architecture (de-risked end-to-end 2026-11-18)
Games are a SECTION of the Halcyon front, served SAME-ORIGIN, pulled from Seraph's
public repo via jsDelivr — ZERO hosting on our side.
- A service worker mirrors ALL of Seraph under `<scope>g/`: a request to
  `<origin>/g/<path>` is served by `fetch("https://cdn.jsdelivr.net/gh/pug0806/seraph@main/<path>")`,
  re-typed by file extension (jsDelivr serves .html as text/plain).
- Seraph games use RELATIVE paths (`../../storage/emulatorjs/...`), so mirroring the
  whole repo makes shared engines (EmulatorJS, Ruffle, Unity) resolve correctly.
- WHY it beats extension blockers: the blocked host (jsDelivr) is never NAVIGATED to
  or IFRAMED — only `fetch()`ed as subresources, which extension blockers don't block.
  The game iframe only ever points at the Halcyon origin.
- VERIFIED: 2048 (self-contained HTML5) + Altered Beast (EmulatorJS console, shared
  /storage/ engine) both run, same-origin, on an HTTPS origin. `gamesw.js` is the
  proven SW. SW must be served HTTPS or localhost (HTTP/1.0 python server breaks it).

## Catalog
`games.json` = 494 games: {slug, title, thumb:"images/thumbnails/<slug>.jpg"}.
Thumbnails named by slug in Seraph images/thumbnails/ (served via the same /g/ mirror
at /g/images/thumbnails/<slug>.jpg). No clean title source in Seraph; titles are a
curated map + title-cased-slug fallback (thumbnails carry the real identity).

## REMAINING (the big production step)
1. Build the Games tab UI (grid of thumbnails + search/categories) into the front source.
2. Fold `gamesw.js`'s `/g/*` handler into the Halcyon front's EXISTING Scramjet SW
   (prepend it like the jsDelivr-mirror shell-handler; stopImmediatePropagation for /g/).
3. Game tile opens an iframe at `<base>/g/games/<slug>/index.html`.
4. Rebuild (build-front.sh + cloak-front.mjs) + redeploy ALL mirrors → every link gets games.

## Decisions
- v1 points directly at pug0806/seraph (zero host; fork later for resilience if needed).
- Mobile/iOS still unsupported (separate issue).
