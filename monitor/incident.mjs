// Halcyon incident note — post a short human explanation of an outage to the
// #status-alerts Discord webhook.
//
// Companion to the monitor's automatic 🔴/🟢 alerts: when the monitor pings the
// status-alert role, members get pulled in with no "why". This drops a brief,
// consistent explanation into the SAME channel for the people who care — without
// re-pinging the role (unless you ask it to).
//
// It posts via the WEBHOOK (not a bot token), so it works from ANYWHERE —
// including your laptop — and keeps working even when #1 and the bot are the
// things that are down. (The bot's /incident slash command is the convenient
// in-Discord equivalent, but it can't post during a full backend outage because
// it runs on the box that's down. This can.)
//
// Usage:
//   node monitor/incident.mjs "Brief backend blip during a planned upgrade"
//   node monitor/incident.mjs --status monitoring --detail "Cause found, watching" "Login gate flaky"
//   node monitor/incident.mjs --status resolved --ping "Major outage — all links back"
//
// Flags:
//   --status, -s   investigating | identified | monitoring | resolved   (default: resolved)
//   --detail, -d   optional longer explanation / impact
//   --ping         @mention the status-alert role (default: no — the alert already pinged)
//   --help, -h
//
// Config (env, or monitor/monitor.env next to this file):
//   HALCYON_ALERT_WEBHOOK   (required) the #status-alerts webhook URL
//   STATUS_ALERT_ROLE_ID    (needed only with --ping)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const STAGES = {
  investigating: { emoji: "🔴", color: 0xed4245, label: "Investigating" },
  identified:    { emoji: "🟠", color: 0xfaa61a, label: "Identified" },
  monitoring:    { emoji: "🟡", color: 0xfee75c, label: "Monitoring" },
  resolved:      { emoji: "🟢", color: 0x1fd1a3, label: "Resolved" }, // BRAND
};

function usage(code = 0) {
  console.log(
    `Post a brief incident note to #status-alerts.\n\n` +
      `  node monitor/incident.mjs [--status <stage>] [--detail "..."] [--ping] "summary"\n\n` +
      `  --status, -s   ${Object.keys(STAGES).join(" | ")}   (default: resolved)\n` +
      `  --detail,  -d  optional longer explanation / impact\n` +
      `  --ping         re-ping the status-alert role (default: no)\n` +
      `  --help,    -h  this help\n`
  );
  process.exit(code);
}

// Load monitor.env (sibling file) for any key not already in the environment, so
// this just-works on the monitor box without re-exporting the webhook by hand.
function loadLocalEnv() {
  try {
    const envPath = join(dirname(fileURLToPath(import.meta.url)), "monitor.env");
    for (const raw of readFileSync(envPath, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    /* no monitor.env — rely on the real environment */
  }
}

function parseArgs(argv) {
  const out = { status: "resolved", detail: "", ping: false, summary: "" };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--ping") out.ping = true;
    else if (a === "--status" || a === "-s") out.status = (argv[++i] || "").toLowerCase();
    else if (a === "--detail" || a === "-d") out.detail = argv[++i] || "";
    else rest.push(a);
  }
  out.summary = rest.join(" ").trim();
  return out;
}

async function main() {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));

  if (!args.summary) {
    console.error("✖ Missing summary (the one-line 'what happened').\n");
    usage(1);
  }
  if (!(args.status in STAGES)) {
    console.error(`✖ Unknown --status '${args.status}'. Use one of: ${Object.keys(STAGES).join(", ")}`);
    process.exit(1);
  }
  const webhook = process.env.HALCYON_ALERT_WEBHOOK || "";
  if (!webhook) {
    console.error("✖ HALCYON_ALERT_WEBHOOK is not set (env or monitor/monitor.env).");
    process.exit(1);
  }
  const roleId = process.env.STATUS_ALERT_ROLE_ID || "";
  if (args.ping && !roleId) {
    console.error("✖ --ping needs STATUS_ALERT_ROLE_ID set.");
    process.exit(1);
  }

  const stage = STAGES[args.status];
  const embed = {
    title: `${stage.emoji} Incident update — ${stage.label}`,
    description: args.detail ? `**${args.summary}**\n\n${args.detail}` : `**${args.summary}**`,
    color: stage.color,
    timestamp: new Date().toISOString(),
  };
  const body = {
    content: args.ping ? `<@&${roleId}>` : "",
    embeds: [embed],
    allowed_mentions: args.ping ? { parse: ["roles"] } : { parse: [] },
  };

  const r = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    console.error(`✖ Webhook returned HTTP ${r.status}: ${await r.text().catch(() => "")}`);
    process.exit(1);
  }
  console.log(`✓ Posted incident note (${stage.label})${args.ping ? " + role ping" : " — no ping"}.`);
}

main().catch((e) => {
  console.error("✖ Failed:", e.message);
  process.exit(1);
});
