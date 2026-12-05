"""Halcyon ops console — manage the mirror pool, health, and filter coverage from one place.
Flask on App Engine standard + Firestore. Password-gated. Talks to the gate KV, Filter Fleet,
and probes each mirror for the halcyon-ok beacon."""
import os, functools, concurrent.futures
from datetime import datetime, timezone
from urllib.parse import urlparse
from flask import Flask, request, session, redirect, url_for, render_template_string, abort, jsonify, flash
import requests
from google.cloud import firestore

app = Flask(__name__)
app.secret_key = os.environ.get("FLASK_SECRET", "halcyon-ops-dev")

GATE_LINKS_URL = os.environ["GATE_LINKS_URL"]            # full /bot/links?key=... endpoint
FF_BASE        = os.environ.get("FF_BASE", "https://filter-fleet-947011626629.us-central1.run.app")
FF_KEY         = os.environ["FF_KEY"]
OPS_PASSWORD   = os.environ["OPS_PASSWORD"]

db = firestore.Client()

# 7 held mirrors to seed the staging area on first run (the giveaway "first access" drop)
SEED_STAGED = [
    ("https://study.terminuscs.com",        ["GoGuardian","Linewize","FortiGuard","iBoss","Blocksi Web","Blocksi AI","Deledao","AristotleK12"], "FreeDNS · GoG=Sports"),
    ("https://notes.naturalstatehollow.com", ["GoGuardian","Linewize","FortiGuard","Blocksi Web","Blocksi AI","Deledao","Senso Cloud"], "FreeDNS · GoG=Educational"),
    ("https://portal.xcel.ch",               ["Linewize","FortiGuard","iBoss","Blocksi Web","Blocksi AI","Deledao"], "FreeDNS"),
    ("https://study.nis3.ro",                ["Linewize","FortiGuard","iBoss","Blocksi Web","Blocksi AI","Deledao"], "FreeDNS"),
    ("https://learn.origintea.ru",           ["Linewize","FortiGuard","Blocksi Web","Blocksi AI","Deledao"], "FreeDNS"),
    ("https://studyhall-dot-studybuddy-726c0.uc.r.appspot.com", ["Cisco Umbrella","Blocksi Web","Deledao","FortiGuard","iBoss","Linewize"], "App Engine · adds Cisco"),
    ("https://studynest-hub.uc.r.appspot.com", ["Cisco Umbrella","Blocksi Web","Deledao","FortiGuard","iBoss","Linewize"], "App Engine · adds Cisco"),
]

def host_of(url):
    try: return urlparse(url).hostname or url
    except Exception: return url

def docid(host):  # firestore-safe doc id
    return host.replace("/", "_").replace(".", "-")

# ---------- auth ----------
def logged_in(): return session.get("ok") is True
def require(f):
    @functools.wraps(f)
    def w(*a, **k):
        if not logged_in(): return redirect(url_for("login"))
        return f(*a, **k)
    return w

# ---------- gate KV ----------
def gate_list():
    try:
        return requests.get(GATE_LINKS_URL, timeout=20).json().get("mirrors", [])
    except Exception:
        return []
def gate_add(url, filters):
    return requests.post(GATE_LINKS_URL, json={"op": "add", "link": {"url": url, "host": host_of(url), "filters": filters}}, timeout=20).json()
def gate_remove(url):
    return requests.post(GATE_LINKS_URL, json={"op": "remove", "url": url}, timeout=20).json()

# ---------- health probe ----------
def probe(url):
    try:
        r = requests.get(url, headers={"User-Agent": "HalcyonOps/1.0 (+health)", "Accept": "text/html"}, timeout=12, allow_redirects=True)
        body = r.text[:65536].lower()
        ok = r.status_code == 200 and ("halcyon-ok" in body or "<title>halcyon</title>" in body)
        state = "up" if ok else ("degraded" if r.status_code and r.status_code < 500 else "down")
        return {"state": state, "status": r.status_code}
    except Exception as e:
        return {"state": "down", "status": None, "err": str(e)[:80]}

def save_health(host, h):
    db.collection("health").document(docid(host)).set({"host": host, **h, "ts": datetime.now(timezone.utc)})
def get_health(host):
    d = db.collection("health").document(docid(host)).get()
    return d.to_dict() if d.exists else None

# ---------- filter fleet ----------
def ff_coverage(host):
    try:
        r = requests.get(f"{FF_BASE}/api/check", params={"url": host, "checker": "all"},
                         headers={"x-api-key": FF_KEY}, timeout=100)
        d = r.json(); res = d.get("results", [])
        allow = sorted([x["checker"] for x in res if x.get("ok") and not x.get("blocked")])
        block = sorted([x["checker"] for x in res if x.get("ok") and x.get("blocked")])
        return {"allow": allow, "block": block, "ts": datetime.now(timezone.utc)}
    except Exception as e:
        return {"error": str(e)[:100]}
def save_cov(host, c):
    db.collection("coverage").document(docid(host)).set({"host": host, **c})
def get_cov(host):
    d = db.collection("coverage").document(docid(host)).get()
    return d.to_dict() if d.exists else None

# ---------- staged ----------
def seed_if_empty():
    col = db.collection("staged")
    if next(col.limit(1).stream(), None) is None:
        for url, tags, note in SEED_STAGED:
            col.document(docid(host_of(url))).set({"url": url, "host": host_of(url), "filters": tags, "note": note})

# ---------- cron: refresh health of everything ----------
@app.route("/cron/refresh")
def cron_refresh():
    if request.headers.get("X-Appengine-Cron") != "true" and not logged_in():
        abort(403)
    hosts = [(m.get("host"), m.get("url")) for m in gate_list()]
    for d in db.collection("staged").stream():
        s = d.to_dict(); hosts.append((s["host"], s["url"]))
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        results = list(ex.map(lambda hu: (hu[0], probe(hu[1])), hosts))
    for host, h in results:
        if host: save_health(host, h)
    return jsonify({"refreshed": len(results)})

# ---------- on-demand filter test ----------
@app.route("/test", methods=["POST"])
@require
def test():
    host = request.form["host"]
    save_cov(host, ff_coverage(host))
    return redirect(request.referrer or url_for("home"))

# ---------- gate actions ----------
@app.route("/gate/add", methods=["POST"])
@require
def gate_add_route():
    url = request.form["url"].strip()
    tags = [t.strip() for t in request.form.get("tags", "").split(",") if t.strip()]
    gate_add(url, tags); save_health(host_of(url), probe(url))
    flash(f"Added {host_of(url)} to the gate"); return redirect(url_for("home"))
@app.route("/gate/remove", methods=["POST"])
@require
def gate_remove_route():
    gate_remove(request.form["url"])
    flash(f"Removed {host_of(request.form['url'])} from the gate"); return redirect(url_for("home"))

# ---------- staged actions ----------
@app.route("/staged/add", methods=["POST"])
@require
def staged_add():
    url = request.form["url"].strip()
    tags = [t.strip() for t in request.form.get("tags", "").split(",") if t.strip()]
    db.collection("staged").document(docid(host_of(url))).set({"url": url, "host": host_of(url), "filters": tags, "note": request.form.get("note", "")})
    flash(f"Staged {host_of(url)}"); return redirect(url_for("home"))
@app.route("/staged/push", methods=["POST"])
@require
def staged_push():
    url = request.form["url"]; d = db.collection("staged").document(docid(host_of(url))).get()
    if d.exists:
        s = d.to_dict(); gate_add(s["url"], s.get("filters", [])); save_health(s["host"], probe(s["url"]))
        flash(f"Pushed {s['host']} LIVE to the gate")
    return redirect(url_for("home"))
@app.route("/staged/delete", methods=["POST"])
@require
def staged_delete():
    db.collection("staged").document(docid(host_of(request.form["url"]))).delete()
    return redirect(url_for("home"))

# ---------- auth routes ----------
@app.route("/login", methods=["GET", "POST"])
def login():
    err = ""
    if request.method == "POST":
        if request.form.get("pw") == OPS_PASSWORD:
            session["ok"] = True; return redirect(url_for("home"))
        err = "Wrong password"
    return render_template_string(LOGIN_HTML, err=err)
@app.route("/logout")
def logout(): session.clear(); return redirect(url_for("login"))

# ---------- dashboard ----------
@app.route("/")
@require
def home():
    seed_if_empty()
    pool = gate_list()
    for m in pool:
        m["health"] = get_health(m.get("host")) or {}
        m["cov"] = get_cov(m.get("host")) or {}
    staged = []
    for d in db.collection("staged").stream():
        s = d.to_dict(); s["health"] = get_health(s["host"]) or {}; s["cov"] = get_cov(s["host"]) or {}
        staged.append(s)
    staged.sort(key=lambda s: s["host"])
    gate_hosts = {m.get("host") for m in pool}
    # A held mirror "graduates" the moment it's live in the gate — whether it was
    # pushed from here or dropped straight into the KV (e.g. the giveaway drop
    # script). Hide live hosts from the held list so Staged only ever shows what's
    # genuinely still held back; otherwise dropped links linger here forever,
    # since neither /staged/push nor a raw gate drop removes the Firestore doc.
    staged = [s for s in staged if s["host"] not in gate_hosts]
    return render_template_string(DASH_HTML, pool=pool, staged=staged, gate_hosts=gate_hosts)

# ---------- templates ----------
BASE_CSS = """
:root{--bg:#0c1214;--surface:#141d20;--fg:#e7eef0;--muted:#8ea0a5;--border:#233034;--accent:#2bc2cc;--accent-soft:#102c30;--up:#49c483;--down:#e8736f;--deg:#d99a3c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
a{color:var(--accent);text-decoration:none}
.wrap{max-width:1040px;margin:0 auto;padding:1.4rem 1rem 4rem}
header{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:1.2rem}
h1{font-size:1.4rem;margin:0;letter-spacing:-.01em}h2{font-size:1.05rem;margin:1.6rem 0 .6rem;display:flex;gap:.5rem;align-items:center}
.muted{color:var(--muted)}.pill{font-size:.72rem;padding:.12em .5em;border-radius:999px;border:1px solid var(--border);color:var(--muted);white-space:nowrap}
button,input{font:inherit}
.btn{background:var(--accent);color:#04181a;border:0;border-radius:7px;padding:.35em .7em;font-weight:600;cursor:pointer;font-size:.82rem}
.btn.ghost{background:transparent;color:var(--muted);border:1px solid var(--border);font-weight:500}
.btn.danger{background:transparent;color:var(--down);border:1px solid var(--down)}
input[type=text],input[type=password]{background:var(--bg);border:1px solid var(--border);color:var(--fg);border-radius:7px;padding:.45em .6em;width:100%}
table{width:100%;border-collapse:collapse;font-size:.88rem}
th{text-align:left;color:var(--muted);font-weight:600;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;padding:.4rem .5rem;border-bottom:1px solid var(--border)}
td{padding:.55rem .5rem;border-bottom:1px solid var(--border);vertical-align:top}
.host{font-family:ui-monospace,Menlo,monospace;font-size:.82rem;word-break:break-all}
.dot{display:inline-block;width:.6em;height:.6em;border-radius:50%;margin-right:.35em}
.up{background:var(--up)}.down{background:var(--down)}.deg{background:var(--deg)}.unk{background:var(--border)}
.tags{display:flex;flex-wrap:wrap;gap:.25rem;margin-top:.2rem}.tag{font-size:.68rem;background:var(--accent-soft);color:var(--accent);padding:.08em .4em;border-radius:5px}
.cov{font-size:.74rem;color:var(--muted);margin-top:.15rem}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:1rem;margin-top:.6rem}
.flash{background:var(--accent-soft);color:var(--accent);border:1px solid var(--accent);border-radius:8px;padding:.5rem .8rem;margin-bottom:1rem;font-size:.9rem}
form.inline{display:inline}
.addrow{display:grid;grid-template-columns:1fr 1.4fr auto;gap:.5rem;align-items:center}
@media(max-width:620px){.addrow{grid-template-columns:1fr}td .host{font-size:.76rem}}
"""
LOGIN_HTML = """<!doctype html><title>Halcyon Ops · Login</title><meta name=viewport content="width=device-width,initial-scale=1"><style>""" + BASE_CSS + """</style>
<div class=wrap style=max-width:360px><h1>Halcyon Ops</h1><p class=muted>Private console. Enter the password.</p>
{% if err %}<div class=flash style="color:var(--down);border-color:var(--down);background:transparent">{{err}}</div>{% endif %}
<form method=post><input type=password name=pw placeholder=Password autofocus><br><br><button class=btn type=submit>Sign in</button></form></div>"""

ROW = """
<td><span class=dot title="{{m.health.get('state','unknown')}}"
 class="{{ 'up' if m.health.get('state')=='up' else 'down' if m.health.get('state')=='down' else 'deg' if m.health.get('state')=='degraded' else 'unk' }}"></span>
 {{ m.health.get('status') or '—' }}</td>
<td><div class=host>{{m.host}}</div>
 <div class=tags>{% for t in m.get('filters',[]) %}<span class=tag>{{t}}</span>{% endfor %}</div>
 {% if m.cov.get('allow') %}<div class=cov>✅ {{ m.cov['allow']|join(', ') }}</div>{% elif m.cov.get('error') %}<div class=cov>⚠ {{m.cov['error']}}</div>{% endif %}
 {% if m.note %}<div class=cov>{{m.note}}</div>{% endif %}</td>
"""

DASH_HTML = """<!doctype html><title>Halcyon Ops</title><meta name=viewport content="width=device-width,initial-scale=1"><style>""" + BASE_CSS + """</style>
<div class=wrap>
<header><div><h1>Halcyon Ops</h1><span class=muted>mirror pool · health · filters</span></div>
 <div style=display:flex;gap:.5rem>
  <form class=inline action="/cron/refresh" method=get><button class="btn ghost" title="Probe all mirrors now">↻ Refresh health</button></form>
  <a class="btn ghost" href=/logout>Logout</a></div></header>
{% with ms = get_flashed_messages() %}{% for msg in ms %}<div class=flash>{{msg}}</div>{% endfor %}{% endwith %}

<h2>Live pool <span class=pill>{{pool|length}} in gate</span></h2>
<table><thead><tr><th>Health</th><th>Mirror</th><th style=text-align:right>Actions</th></tr></thead><tbody>
{% for m in pool %}<tr>""" + ROW + """
<td style=text-align:right;white-space:nowrap>
 <form class=inline action=/test method=post><input type=hidden name=host value="{{m.host}}"><button class="btn ghost" title="Run Filter Fleet">test</button></form>
 <form class=inline action=/gate/remove method=post onsubmit="return confirm('Remove {{m.host}} from the gate (un-distribute)?')"><input type=hidden name=url value="{{m.url}}"><button class="btn danger">remove</button></form>
</td></tr>{% endfor %}
{% if not pool %}<tr><td colspan=3 class=muted>Gate pool empty or unreachable.</td></tr>{% endif %}
</tbody></table>

<div class=card><form action=/gate/add method=post class=addrow>
 <input type=text name=url placeholder="https://host.example.com" required>
 <input type=text name=tags placeholder="Linewize, FortiGuard, iBoss (comma-sep)">
 <button class=btn type=submit>+ Add to gate (LIVE)</button></form></div>

<h2>Staged — held, not public <span class=pill>{{staged|length}}</span></h2>
<p class=muted style=font-size:.85rem>Deployed + verified but deliberately kept out of the gate. Push one live when you're ready — it drops out of this list automatically once it's in the gate.</p>
<table><thead><tr><th>Health</th><th>Mirror</th><th style=text-align:right>Actions</th></tr></thead><tbody>
{% for m in staged %}<tr>""" + ROW + """
<td style=text-align:right;white-space:nowrap>
 <form class=inline action=/test method=post><input type=hidden name=host value="{{m.host}}"><button class="btn ghost">test</button></form>
 {% if m.host in gate_hosts %}<span class=pill style=color:var(--up);border-color:var(--up)>live</span>
 {% else %}<form class=inline action=/staged/push method=post onsubmit="return confirm('Push {{m.host}} LIVE to the gate now?')"><input type=hidden name=url value="{{m.url}}"><button class=btn>push live</button></form>{% endif %}
 <form class=inline action=/staged/delete method=post onsubmit="return confirm('Remove {{m.host}} from staging?')"><input type=hidden name=url value="{{m.url}}"><button class="btn ghost">✕</button></form>
</td></tr>{% endfor %}
{% if not staged %}<tr><td colspan=3 class=muted>Nothing staged.</td></tr>{% endif %}
</tbody></table>

<div class=card><form action=/staged/add method=post class=addrow>
 <input type=text name=url placeholder="https://held-host.example.com" required>
 <input type=text name=tags placeholder="tags (comma-sep)">
 <button class=btn type=submit>+ Stage (held)</button></form></div>

<p class=muted style=margin-top:2rem;font-size:.8rem>Health auto-refreshes every 15 min (cron). Filter coverage updates when you hit <b>test</b> on a mirror (respects the Filter Fleet quota).</p>
</div>"""

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", 8080)), debug=True)
