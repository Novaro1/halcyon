# Halcyon ops console

Password-gated dashboard to run the mirror pool: live gate KV (view/add/remove),
per-mirror health, on-demand Filter Fleet coverage, and staged "held" links you
can push live one click at a time. Flask on App Engine standard + Firestore native
+ App Engine cron (health refresh every 15 min).

## Deploy
1. `cp app.yaml.example app.yaml` and fill the four env vars (app.yaml is gitignored — it holds the gate secret).
   - `GATE_LINKS_URL`: the gate `/bot/links?key=<BOT_LINKS_SECRET>` endpoint (same value as the bot's `LINKS_URL`).
   - `FF_KEY`: `cat ~/filters/.api-key`
   - `OPS_PASSWORD`: your login password.  `FLASK_SECRET`: `openssl rand -hex 24`
2. Needs a project with App Engine + Firestore **native** (create App Engine BEFORE Firestore, or reuse one that has both — currently studybuddy-726c0).
   `gcloud app deploy app.yaml cron.yaml --project <PROJECT>`

## Live
Service `ops` in **studybuddy-726c0** → https://ops-dot-studybuddy-726c0.uc.r.appspot.com

## Firestore collections
`health` (per-host beacon probe), `coverage` (per-host Filter Fleet result), `staged` (held links, seeded with the giveaway drop).
