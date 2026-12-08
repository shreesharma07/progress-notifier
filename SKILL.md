---
name: progress-notifier
description: Invoke ONLY when the user explicitly asks for Discord or Slack progress updates or periodic running ("notify me every 15 minutes", "post updates to my channel", "/progress-notifier"), gives an interval or schedule for updates, or starts a task expected to take more than 20 minutes (an overnight run, a multi-phase build, a long audit). Never for short tasks, single questions, or because the hooks exist. Developer tooling that posts one-way progress messages (agent finished, question asked, tracker and plan updates, phase reports, run summaries, timed digests) to the developer's own webhook; it is developer tooling, not the application's own notification features.
---

# progress-notifier

Posts one-way progress updates from a Claude Code session to the current developer's own Discord (or Slack) channel.

- Full reference (install, config, every command, kind, template and shape): `README.md` in this folder
- If the project documents this skill further (its `CLAUDE.md` names where), that documentation wins for project-specific settings.

## When to invoke

Only in these three cases:

1. The user explicitly asks for progress updates, Discord or Slack messages, or periodic running.
2. The user gives an interval or schedule ("every 15 minutes", "at 9, 13 and 18").
3. A task is expected to run for more than 20 minutes.

Do not invoke it for short tasks or single questions. Configured hooks send nothing until a session is armed, so the hooks alone never justify invoking the skill.

## The CLI

```
node .claude/skills/progress-notifier/bin/progress-notifier.js <command> [flags]
```

The project may define a package script alias for it (for example `pnpm -s progress-notifier <command>`); both forms behave the same.

Run `progress-notifier help` or `progress-notifier help <command>` for usage. Commands: `arm`, `off`, `send`, `test`, `schedule`, `flush`, `config`, `templates`, `status`, `help` (and `hook`, used only by `.claude/settings.json`).

## Step 1: arm the session

The short form `/progress-notifier -p 15m --on agent,question -d summary -t slack -w my-channel` maps to:

```
node .claude/skills/progress-notifier/bin/progress-notifier.js arm -p 15m --on agent,question -d summary -t slack -w my-channel
```

| Flag | Values | Meaning |
|---|---|---|
| `-p`, `--period` | `<n>s\|m\|h` from 1m to 24h, or `cron:"<expr>"` | digest schedule |
| `--on` | comma list of kinds or short names (agent, question, needs, turn, task, created, tracker, plan, phase, summary, custom) | kinds enabled for this session; the rest are off |
| `-d`, `--detail` | `summary` or `details` | how much text each message carries |
| `-t`, `--template`, `--style` | `markdown`, `embed`, `slack`, `custom:<shape>` | response shape |
| `-w`, `--webhook` | a configured webhook name | target channel |
| `--for` | `<n>s\|m\|h`, 1m to 48h (default 12h) | how long the session stays armed |
| `--no-test` | | skip the confirmation message |

Translate natural language into these flags: "every 15 minutes" is `-p 15m`; "at 9, 1 and 6" is `-p cron:"0 9,13,18 * * *"`. Arming sends one test message that confirms the settings. If the user names no flags, arm with the defaults.

If `progress-notifier config` reports no webhook, stop and tell the user to copy `.claude/settings.local.example.json` to `.claude/settings.local.json` and add their webhook. Never ask for or print a webhook URL.

## Step 2: while the work runs

Hooks send agent completions, questions, needs-you prompts, finished turns and finished tasks by themselves. Send these yourself with `send`:

| When | Kind | Example |
|---|---|---|
| A tracker item changes state | `tracker-update` | `send tracker-update --data '{"tracker":"docs/.../TRACKER.md","item":"R-3","title":"Search index rebuild","from":"OPEN","to":"DONE","evidence":["index READY on dev"]}'` |
| Before a step that changes something outside the repo (push, PR, database, ticket tracker) | `plan-action` | `send plan-action --data '{"title":"Push feature/login","action":"git push origin feature/login","touches":["GitHub remote"],"revert":"none needed"}'` |
| The end of each phase | `phase-report` | `send phase-report --data @phase.json` (status done, staged, partial, blocked or paused) |
| The end of the run, or a pause for review | `run-summary` | `send run-summary --data @summary.json` (status ALL DONE, PAUSED, BLOCKED or PARTIAL) |

Long JSON goes in a file passed as `--data @file.json`. `--file msg.md` sends a ready-written markdown file for `custom`, `phase-report` and `run-summary`. Every `--data` is validated against the kind's contract before anything is sent; the usage guide has the field tables.

**Write message files only into `.claude/.progress-notifier/messages/` or your scratchpad.** The CLI accepts `--file` and `--data @file` only from those two places and the project's `docs/` tree, after resolving links. It always refuses `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `*credentials*`, `*secret*`, `settings*.json`, any name starting with `.` inside those folders, and files over 50 KB. Never try to send any other file.

## Step 3: finish

Send a `run-summary`, then `progress-notifier flush` to post the remaining digest, then `progress-notifier off`. A session end also flushes and disarms.

## Rules

- Never put secrets in a message. Data is redacted before it is summarised or split, and every payload again before it leaves, but do not rely on that.
- Mentions in message text never ping: `@everyone`, `@here`, `<@id>`, `<@&id>`, `<#id>` and Slack's `<!channel>` forms are neutralised. Only the webhook's configured `mentions` ping, on question and needs-you messages.
- Never print, log or commit a webhook URL. `config` and `status` mask them.
- Use `--dry-run` on `send`, `test`, `flush` and `arm` to see the final payload without posting.
- A non-zero exit is a real failure: 2 means bad arguments (the message lists every problem), 1 means the send or the config failed. Hooks always exit 0 and log to `.claude/.progress-notifier/progress-notifier.log`.
