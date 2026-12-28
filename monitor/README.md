# Halcyon uptime monitor

An **independent** health monitor meant to run on a box **separate from the proxy**
(e.g. a free Google Compute Engine `e2-micro`). Because it lives off the OVH box, it
survives a full backend outage and can still fire the alert — unlike the bot's own
poller, which dies with the box it watches.

It runs the same deep health check as the bot (`../bot/health.js`) against the
**backend** (`api.studybuddy.website`, the tunnel chokepoint) + the **live mirrors**,
and posts to a Discord **webhook** on confirmed state changes. No bot token — just a
webhook URL, so there's nothing sensitive beyond post-access to one channel.

It **also watches the three third-party game upstreams** the service worker fetches
every built-in game from (`games-check.mjs`): Seraph (via jsDelivr) and gn-math's
`html` + `covers` (via raw.githubusercontent). We host none of it, so if one is
deleted / renamed / DMCA'd / breaks, the Games tab dies on **every** mirror at once —
while the mirrors themselves stay green. This probes a real, in-catalog asset from
each source (targets derived from `public/games.json`, so they track the live
catalog) and alerts like any other outage. These alerts never `@`-mention the status
role — an upstream-CDN wobble is an ops concern, not a member-facing outage. On by
default; set `MONITOR_GAMES=0` to turn it off.

**Noise control (CDNs flap).** jsDelivr/raw.githubusercontent throw the odd transient
403/5xx that clears in seconds. Three layers keep that from paging you: the probe
**retries in-call** (2 retries, 2s apart) so a single blip never counts; a failure
must then stay confirmed for **`MONITOR_GAMES_CONFIRM`** polls (default 4, ~20m) — a
higher bar than mirrors — before it alerts; and on a jsDelivr failure the probe
**cross-checks the GitHub origin**, so any alert that does fire says whether the repo
is actually gone (origin also down) or it's just a CDN wobble (origin fine).

For a quick one-shot manual check:

```bash
node monitor/games-check.mjs      # 🟢/🟠/🔴 per source, non-zero exit if any is not UP
```

## Incident notes (explain an alert)

When the monitor fires a 🔴 outage alert it **pings the status-alert role** — so
members get pulled in with no "why". Two matching tools post a short human
explanation into the SAME `#status-alerts` channel, in a consistent format
(title · impact · stage · timestamp), **without re-pinging** unless you ask:

```bash
# webhook script — runs ANYWHERE (incl. your laptop), survives a full backend outage
node monitor/incident.mjs "Brief backend blip during a planned upgrade"
node monitor/incident.mjs -s monitoring -d "Cause found, watching recovery" "Login gate flaky"
node monitor/incident.mjs -s resolved --ping "Major outage — all links back"   # re-pings the role
```

`--status` is `investigating | identified | monitoring | resolved` (default
`resolved`); `--detail` adds a longer line; `--ping` re-mentions the role (off by
default — the alert already pinged). It reads `HALCYON_ALERT_WEBHOOK` (and
`STATUS_ALERT_ROLE_ID` for `--ping`) from the env or from `monitor/monitor.env`.

The bot has the convenient in-Discord equivalent, **`/incident`** (staff-only),
which posts the same embed as a reply to the latest alert. Use the **script**
mid-outage, though: the bot runs on the proxy box, so it can't post while that
box is the thing that's down.

## KV integrity checks (one-shot)

Two complementary checks on the gate KV's link labels — both read the KV via the gate
API (secret from `BOT_LINKS_SECRET`, else pulled over `ssh $VPS_HOST` from
`~/halcyon/bot/.env`):

```bash
node monitor/drift-check.mjs      # tag accuracy: claimed `filters` vs live Filter Fleet verdicts
node monitor/cloak-check.mjs      # Linewize-proofing: every Linewize-tagged link serves ZERO literal /wisp/
```

- **drift-check** catches a tag the domain no longer beats (OVER-PROMISE) or could add.
- **cloak-check** catches the other axis Filter Fleet can't see — the on-device `/wisp/`
  WebSocket-path trigger. A Linewize tag requires a randomized tunnel (relay or cloaked
  same-origin front); cloak-check exits non-zero on any real `/wisp/` leak. Password-gated
  fronts (the VPS origin + its FreeDNS subs) report `gated` — proof-by-construction, not a
  failure. See [`deploy/OPS.md`](../deploy/OPS.md) for how to rebuild a leaking front.

## Deploy on a GCE e2-micro (free tier)

Create the VM (free-tier: `e2-micro`, `pd-standard` ≤30GB, in `us-west1`/`us-central1`/`us-east1`):

```bash
gcloud compute instances create halcyon-monitor \
  --project=studybuddy-726c0 --zone=us-central1-a \
  --machine-type=e2-micro --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-standard
```

On the VM:

```bash
sudo apt-get update && sudo apt-get install -y nodejs git
git clone https://github.com/Novaro1/halcyon.git ~/halcyon

# config (chmod 600 — holds the webhook URL)
cat > ~/halcyon/monitor/monitor.env <<'EOF'
HALCYON_ALERT_WEBHOOK=<#status-alerts webhook URL>
HALCYON_BACKEND=https://api.studybuddy.website
LINKS_URL=https://novaro1.github.io/halcyon/links.json
MONITOR_INTERVAL_MIN=5
MONITOR_CONFIRM=2
STATUS_ALERT_ROLE_ID=1551783975226441779
MONITOR_GAMES=1
MONITOR_GAMES_CONFIRM=4
EOF
chmod 600 ~/halcyon/monitor/monitor.env

# systemd service (%i = your linux user)
sudo cp ~/halcyon/monitor/halcyon-monitor.service /etc/systemd/system/halcyon-monitor@$USER.service
sudo systemctl enable --now halcyon-monitor@$USER
journalctl -u halcyon-monitor@$USER -f    # watch it
```

Update later with `git -C ~/halcyon pull && sudo systemctl restart halcyon-monitor@$USER`.

## Avoid double-alerts

When this monitor owns `#status-alerts`, turn the **bot's** alerting off so you don't
get duplicate posts: unset `STATUS_ALERT_CHANNEL_ID` in `bot/.env` on the proxy box
and rebuild the bot. The bot keeps updating the `#status` board (a nicety that's fine
to lose if OVH is down); this monitor owns the outage alerts (the part that must
survive an outage).

## Cost

`e2-micro` + `pd-standard` ≤30GB in a free-tier region = free. Egress is a few pings
plus the odd alert — far under the 1 GB/month free egress. Effectively $0.
