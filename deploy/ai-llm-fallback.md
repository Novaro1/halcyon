# Halcyon AI — cheap-API fallback engine (`llm`)

_Pre-built 2026-12-24, **inactive by default**. The fallback for if the Google-AI-Mode
quick-check CAPTCHA proves too frequent under real multi-user load (see
`ai-residential-egress-scope.md` + `project_halcyon_ai` in memory). Ranked above a
residential proxy because it beats it on both cost and reliability._

## What it is

A second AI engine for the AI tab that answers from a **server-side LLM proxy**
instead of scraping a hidden proxied Google AI Mode frame. No hidden frame → no
Google "unusual traffic" wall → **no quick-check/CAPTCHA ever**. Same chat UI, same
`Halcyon.ai` interface, so `app.js` is untouched.

- **Client** (`public/proxy.js`): `aiLlmApi` — same `warm/hasConversation/ask/stop/reset`
  surface as the scrape engine `aiApi`. Keeps the conversation in a client-side
  `convo[]`, POSTs it to same-origin `/ai-llm`, streams the OpenAI-style SSE back,
  renders Markdown → safe HTML (`aiMdToHtml`, escape-first whitelist: p/h4/ul/ol/li/
  strong/em/code/pre/a). Supports image attachments (data-URL, OpenAI vision format)
  and Stop (AbortController). `onChallenge` never fires.
- **Server** (`server.js`, `/ai-llm`): holds the provider key, prepends the Halcyon
  system prompt, forwards to any **OpenAI-compatible** `/chat/completions` with
  `stream:true`, and pipes the SSE straight back. Answers **503 until configured**,
  so merging/shipping this changes nothing live. Rate-limited like `/ai-metric`;
  body capped 512 KB; history capped to `HALCYON_AI_MAXTURNS` turns.
- **Relays** (`build-cf-front.sh`, `build-relay.sh`): forward `/ai-llm` to the backend
  (streamed), so static fronts (GCS/Firebase/jsDelivr) work once rebuilt.

## Engine selection

Default `scrape` (unchanged). The `llm` engine is chosen by, in order:
1. `localStorage["halcyon:aiengine"]` = `"llm"` or `"scrape"` (per-browser, for testing)
2. `window.HALCYON_AI_ENGINE` = `"llm"` (baked in the front shell; default `"scrape"`)

## Server env (backend / `deploy/.env`)

| Var | Default | Notes |
|---|---|---|
| `HALCYON_AI_KEY` | _(unset → 503)_ | provider API key. **Setting this is the on-switch.** |
| `HALCYON_AI_BASE` | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI-compatible base (no trailing `/chat/completions`) |
| `HALCYON_AI_MODEL` | `gemini-2.0-flash` | model id |
| `HALCYON_AI_SYSTEM` | Halcyon-AI identity prompt | override to retune tone/identity |
| `HALCYON_AI_MAXTURNS` | `24` | max history turns forwarded upstream |

Default target = Google's Gemini OpenAI-compat API (keeps the "powered by Gemini"
identity + answer quality). To use **Groq** instead:
`HALCYON_AI_BASE=https://api.groq.com/openai/v1`, `HALCYON_AI_MODEL=llama-3.3-70b-versatile`
(and adjust `HALCYON_AI_SYSTEM`'s "powered by Gemini" line + the client identity
answer in `app.js` if you want it consistent).

## To ACTIVATE (the January switch, if quick-checks prove too frequent)

1. **Backend:** add `HALCYON_AI_KEY=...` (+ any base/model overrides) to `deploy/.env`;
   `cd deploy && docker compose up -d --build halcyon`.
2. **Flip the engine** to `llm` in both front shells (`public/index.html` +
   `front/index.html`): `window.HALCYON_AI_ENGINE = "llm";`.
3. **Rebuild + redeploy every front** (same propagation as the AI-beta rollout): VPS
   (`build-vps-front.sh` via docker build), CF (`build-cf-front.sh … pages` →
   `wrangler pages deploy`), GCS/Firebase/study-cdn (`build-front.sh` → `cloak-front.mjs`
   → `patch-static.mjs <tunnel>` → host deploy).
4. **Rebuild the shared relay(s)** the static fronts tunnel through (e.g.
   `cdn.studybuddy.website`) so `/ai-llm` is forwarded — else static fronts 404 on it.
   (The VPS + same-origin CF relay already forward it from the updated build scripts.)

## Testing (no real key needed)

Point `HALCYON_AI_BASE` at a mock OpenAI SSE server and set `HALCYON_AI_KEY=test`:

```bash
HALCYON_AI_KEY=test HALCYON_AI_BASE=http://127.0.0.1:9099 HALCYON_AI_MODEL=mock \
  PORT=8090 HOST=127.0.0.1 node server.js
# browser: localStorage["halcyon:beta"]="1"; localStorage["halcyon:aiengine"]="llm"; reload
```

Validated 2026-12-24 against a mock upstream: SSE streams through, Markdown renders
(bold/inline-code/lists/fenced code), multi-turn history accumulates (2 → 4 messages
upstream), 503 without a key, 405 on GET.
