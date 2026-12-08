# progress-notifier

[![Built with Claude Code](https://img.shields.io/badge/Built%20with-Claude%20Code-D97757?logo=anthropic&logoColor=white)](https://claude.com/claude-code)
[![Tests](https://img.shields.io/badge/tests-node%20--test-339933?logo=nodedotjs&logoColor=white)](#tests)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A [Claude Code](https://claude.com/claude-code) skill that posts one-way progress updates from a Claude Code session to your own Discord or Slack channel, so you can follow a long or overnight run from your phone.

It sends a message when an agent finishes, when Claude asks you a question (with the options), when Claude needs you, when a tracker item or planned step changes, at the end of each phase and of the run, and as a timed digest of everything else. Messages are one-way: nothing reads replies.

- **Quiet by default.** Nothing is sent until a session is armed, and the skill is only picked when you ask for updates, give an interval, or start work expected to take more than 20 minutes.
- **Never blocks the session.** Hooks run in the background, always exit 0, and log to a local file.
- **Safe to leave running.** Secrets are redacted three times before anything leaves, mentions never ping unless you configure them, and the CLI refuses to read secret-looking files.
- **No dependencies.** Plain Node.js (CommonJS, no build step). Cron schedules use the [`cron`](https://www.npmjs.com/package/cron) package when the project has it; intervals always work.

## Contents

1. [Requirements](#requirements)
2. [Install](#install)
3. [Configure](#configure)
4. [How it decides what to send](#how-it-decides-what-to-send)
5. [Commands](#commands)
6. [Message kinds](#message-kinds)
7. [Templates and shapes](#templates-and-shapes)
8. [Security](#security)
9. [Validation errors](#validation-errors)
10. [Troubleshooting and FAQ](#troubleshooting-and-faq)
11. [Tests](#tests)
12. [Built with Claude Code](#built-with-claude-code)

## Requirements

- Node.js 20 or later (uses the built-in `fetch` and `node:test`).
- Claude Code with hooks support (`SubagentStop`, `TaskCompleted`, `async` command hooks).
- A Discord webhook (Channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL) or a Slack incoming webhook.
- Optional: the `cron` package in your project (`npm i -D cron`) for cron-style digest schedules.

## Install

The skill must sit at `.claude/skills/progress-notifier/` in your project.

**As a git submodule** (recommended; updates with `git submodule update --remote`):

```bash
git submodule add -b main https://github.com/shreesharma07/progress-notifier.git .claude/skills/progress-notifier
# optional: keep its changes out of the parent's git status
git config -f .gitmodules submodule..claude/skills/progress-notifier.ignore all
```

**As a plain copy:**

```bash
git clone --depth 1 https://github.com/shreesharma07/progress-notifier.git .claude/skills/progress-notifier
rm -rf .claude/skills/progress-notifier/.git
```

Then:

1. **Add the hooks** from [`examples/settings.hooks.json`](examples/settings.hooks.json) to your project's `.claude/settings.json` (merge the `hooks` key). Every hook is `async`, so it never delays the session, and every one exits at once unless the session is armed.
2. **Ignore the private files** in your `.gitignore`:

   ```gitignore
   .claude/settings.local.json
   .claude/.progress-notifier/
   ```

   If your project tracks `.claude/settings.local.json` today, untrack it first (`git rm --cached .claude/settings.local.json`) and commit the ignore rule before you put a webhook URL in it.
3. **Optional:** add a package script alias, for example `"progress-notifier": "node .claude/skills/progress-notifier/bin/progress-notifier.js"`.
4. **Optional:** pre-approve the commands with the per-subcommand rules in [`examples/settings.local.example.json`](examples/settings.local.example.json), so an unattended run is not stopped by permission prompts. There is deliberately no single rule for the whole CLI.

## Configure

Your webhooks live in `.claude/settings.local.json` (gitignored), in a `progressNotifier` block. Copy the block from [`examples/settings.local.example.json`](examples/settings.local.example.json):

```json
{
  "progressNotifier": {
    "enabled": true,
    "developer": "your name",
    "timezone": "UTC",
    "defaultWebhook": "my-channel",
    "webhooks": {
      "my-channel": {
        "label": "My Channel",
        "provider": "discord",
        "url": "https://discord.com/api/webhooks/<id>/<token>",
        "shape": "markdown",
        "detail": "summary",
        "mentions": []
      }
    },
    "digest": { "every": "15m", "cron": null, "skipWhenEmpty": true }
  }
}
```

Check it, then send one test message:

```bash
node .claude/skills/progress-notifier/bin/progress-notifier.js config   # URLs masked; must end with "no problems found"
node .claude/skills/progress-notifier/bin/progress-notifier.js test
```

| Key | Values | Meaning |
|---|---|---|
| `enabled` | `true`, `false` | `false` switches everything off permanently |
| `developer` | string | shown in every message footer |
| `timezone` | IANA zone, e.g. `UTC`, `Europe/Berlin`, `Asia/Kolkata` | message timestamps |
| `defaultWebhook` | a webhook name | target when a route names none |
| `webhooks.<name>` | kebab-case name | one entry per channel |
| `webhooks.<name>.provider` | `discord`, `slack` | `slack` needs a `hooks.slack.com` URL |
| `webhooks.<name>.shape` | `markdown`, `embed`, `slack`, `custom:<shape>` | payload shape |
| `webhooks.<name>.detail` | `summary`, `details` | text length per message |
| `webhooks.<name>.mentions` | `["<@id>", "<@&roleId>"]` | added to question and needs-you messages only |
| `webhooks.<name>.username`, `avatarUrl`, `threadId`, `threadName` | strings | Discord extras |
| `routes.<kind>` | `{ "delivery": "now" \| "digest" \| "off", "webhook": "name" \| ["a", "b"], "template": "name" }` | per-kind routing |
| `digest` | `{ "every": "15m", "cron": "0 9,13,18 * * *", "skipWhenEmpty": true }` | digest schedule |
| `redact.patterns` | regex strings | extra redaction patterns |
| `render` | `summaryChars` 50 to 4000 (600), `summaryBullets` 1 to 50 (8), `markdownChunk` 100 to 1900 (1900), `interChunkMs` 0 to 10000 (600), `retries` 0 to 5 (2) | message sizing and sending; out-of-range values are reported and replaced by the default in brackets |

**Precedence**, lowest first: the skill's `config/defaults.json`, then your project's committed `.claude/progress-notifier.json` (team defaults such as the timezone and extra redaction patterns; it may not hold webhooks), then the `progressNotifier` block of `.claude/settings.local.json`, then this session's overrides, then CLI flags.

**Fallback.** If your Claude Code version rejects a custom key in `settings.local.json`, put the same values in that file's documented `env` block instead: webhooks as `PROGRESS_NOTIFIER_WEBHOOK__<NAME>` (for example `PROGRESS_NOTIFIER_WEBHOOK__MY_CHANNEL`) and the rest as one `PROGRESS_NOTIFIER_CONFIG` JSON string. The script reads both shapes from the file. `env` entries are exported to every command Claude runs, which is why this is the fallback and not the default.

**Worktrees.** When a worktree has no `settings.local.json`, the config and runtime state come from the main checkout (`git rev-parse --git-common-dir`), so a digest survives removing the worktree.

## How it decides what to send

**When the skill is picked.** Only when you explicitly ask for progress updates or periodic running, give an interval or schedule ("every 15 minutes", "at 9, 13 and 18"), or start a task expected to take more than 20 minutes. Never for short tasks.

**Arming.** Invoking the skill arms the current session (default 12 hours, `--for` to change). Hooks send nothing for a session that is not armed, so having the hooks installed costs nothing. `off`, the end of the session, or the arming time running out disarms it. Each session has its own arming, overrides and queue, keyed by `CLAUDE_CODE_SESSION_ID` (or the hook's `session_id`).

**Events and default delivery:**

| Kind | Source | Default |
|---|---|---|
| `agent-complete` | `SubagentStop` and the `SubagentHandback` tool (one message per agent) | now for `general-purpose`, `fork`, `claude`, `Plan`; digest for `Explore`, `web-fetch`, `claude-code-guide`, `statusline-setup` |
| `question` | `PreToolUse` on `AskUserQuestion` | now |
| `needs-you` | `Notification`: `permission_prompt`, `idle_prompt`, `agent_needs_input` | now |
| `turn-complete` | `Stop` | digest |
| `task-done` | `TaskCompleted` | digest |
| `task-created` | `TaskCreated` | off |
| `tracker-update`, `plan-action`, `phase-report`, `run-summary`, `custom` | sent by Claude with `send` | now |
| `digest` | the worker, on `digest.every` or `digest.cron` | |
| `test` | `test` and arming | now |

**Digest.** Events routed to the digest are queued per session. A small detached worker posts one digest per session and webhook on each tick: the held events in full, then the already-sent ones as single lines under "Already sent". With `skipWhenEmpty` a quiet tick posts nothing. The worker exits after the session ends or after three empty ticks.

## Commands

```
node .claude/skills/progress-notifier/bin/progress-notifier.js <command> [flags]
```

Exit codes: 0 success, 1 a send or config failure, 2 bad arguments (every problem is listed, then the usage). `help [command]` prints usage.

| Command | What it does |
|---|---|
| `arm [-p 15m\|cron:"<expr>"] [--on kinds] [-d summary\|details] [-t shape] [-w webhook] [--for 12h] [--no-test] [--dry-run]` | arm this session and send a confirmation |
| `off` | disarm this session; queued digest events go out once |
| `send <kind> (--data <json>\|--data @file.json\|--file msg.md) [-w] [-t] [-d] [--now\|--digest] [--dry-run]` | send one message of a kind |
| `test [-w webhook] [-t shape] [--dry-run]` | post the test message |
| `schedule (--every 15m \| --cron "<expr>" \| off \| status)` | change or show this session's digest schedule |
| `flush [--dry-run]` | post this session's digest now |
| `config` | the resolved configuration, URLs masked, and every problem found |
| `templates` | templates and shapes with their source, and every invalid one |
| `status` | arming, queue size, worker and webhooks for this session |
| `hook` | reads a hook payload on stdin; used by `settings.json` only |

**Flags of `arm`:**

| Flag | Values | Default |
|---|---|---|
| `-p`, `--period` | `<n>s`, `<n>m`, `<n>h` from 1m to 24h, or `cron:"<expr>"` | `15m` |
| `--on` | comma list of kinds or short names: agent, question, needs, turn, task, created, tracker, plan, phase, summary, custom | every kind |
| `-d`, `--detail` | `summary`, `details` | the webhook's `detail` |
| `-t`, `--template`, `--style` | `markdown`, `embed`, `slack`, `custom:<shape>` | the webhook's `shape` |
| `-w`, `--webhook` | a configured webhook name | `defaultWebhook` |
| `--for` | `<n>s`, `<n>m`, `<n>h` from 1m to 48h | `12h` |

In a Claude Code session you can also say it in words or use the short form, which the skill maps to `arm`:

```
/progress-notifier -p 15m --on agent,question -d summary -t slack -w my-channel
```

**Scenarios:**

```bash
# an overnight run: hourly digest, a report per phase, a summary at the end
node .claude/skills/progress-notifier/bin/progress-notifier.js arm -p 1h --for 14h
node .claude/skills/progress-notifier/bin/progress-notifier.js send phase-report --data @.claude/.progress-notifier/messages/phase.json
node .claude/skills/progress-notifier/bin/progress-notifier.js send run-summary --data @.claude/.progress-notifier/messages/summary.json
node .claude/skills/progress-notifier/bin/progress-notifier.js flush
node .claude/skills/progress-notifier/bin/progress-notifier.js off

# a 3-hour build with a digest on the hour and half hour (needs the cron package)
node .claude/skills/progress-notifier/bin/progress-notifier.js arm -p cron:"0,30 * * * *" --for 3h

# questions and needs-you prompts only
node .claude/skills/progress-notifier/bin/progress-notifier.js arm --on question,needs
```

Two webhooks routed by kind, in your `progressNotifier` block:

```json
"webhooks": { "my-channel": { "...": "..." }, "reviews": { "...": "...", "shape": "embed", "detail": "details" } },
"routes": { "phase-report": { "webhook": "reviews" }, "run-summary": { "webhook": ["my-channel", "reviews"] } }
```

**Switching off:** `off` for this session, `PROGRESS_NOTIFIER=off` in the environment for every hook and command at once, `"enabled": false` for good.

**Environment variables:**

| Variable | Meaning |
|---|---|
| `PROGRESS_NOTIFIER=off` | stop every hook and command |
| `PROGRESS_NOTIFIER_SCRATCH_DIR` | the one folder accepted for message files besides `messages/` and `docs/` (replaces the default scratchpad rule). It must be an absolute path to an existing folder named `scratchpad`, and not a drive root, your home folder or the project, or a folder above them; otherwise every `--file` and `--data @file` is refused |
| `PROGRESS_NOTIFIER_GIT` | absolute path of git, instead of searching `PATH` |
| `PROGRESS_NOTIFIER_PROJECT_DIR`, `PROGRESS_NOTIFIER_STATE_DIR` | override the project and runtime-state folders |
| `PROGRESS_NOTIFIER_CONFIG`, `PROGRESS_NOTIFIER_WEBHOOK__<NAME>` | the `env` fallback, read from `settings.local.json` (see [Configure](#configure)) |

## Message kinds

Every kind has a data contract; `send` validates `--data` against it and lists every problem before posting anything. The examples show the `markdown` shape. Markdown messages end with a footer `-# <developer> · <repo> · <branch>`.

### phase-report

Sent at the end of each phase. Accepts `--file`. The emoji follows `status`: done ✅, staged 🟢, partial 🟡, blocked 🔴, paused 🌅.

| Field | Type | Required |
|---|---|---|
| `title` | string | yes |
| `status` | `done`, `staged`, `partial`, `blocked`, `paused` | no |
| `sections[]` | `{ label, bullets[] }`, a bullet is a string or `{ text, sub[] }` | no |
| `findings[]`, `gates[]`, `open[]`, `next[]` | string | no |
| `filesChanged` | object (`{ "api": "3" }`) or string | no |

```text
## ✅ Phase 2 complete: digest worker
`2026-12-08 16:00 UTC`

**Gates:** 54 specs pass

**Next:** Phase 3: docs

-# dev · my-app · feature/login
```

### run-summary

Sent at the end of a run, or when it pauses for review. Accepts `--file`. One bold headline, then plain paragraphs and no footer.

| Field | Type | Required |
|---|---|---|
| `status` | `ALL DONE`, `PAUSED`, `BLOCKED`, `PARTIAL` | yes |
| `summary` | string | yes |
| `blocks[]` | `{ lead?, lines[] }` | no |
| `committed` | `{ pushed, note?, lines[] }` | no |
| `upcoming` | `{ lead, lines[] }` | no |
| `reminders[]` | string | no |

```text
**ALL DONE: release verified, follow-up fixed, everything committed and pushed (2026-11-16 04:56 IST)**

After your deploy of PR #41 and #42 (both servers):
Health check ok, queue drained, every worker READY.

Committed and pushed (no PR, as you asked):
feature/refunds at 5048dcec: follow-up dcc6059e, docs bump.

For Saturday 2026-11-21: two-instance locking; a full refund and a partial refund live.
Reminder: rotate the staging API key (ticket OPS-36) by Monday 2026-11-23.
```

The complete sample is [`test/fixtures/run-summary.golden.txt`](test/fixtures/run-summary.golden.txt), rendered from [`run-summary.data.json`](test/fixtures/run-summary.data.json).

### tracker-update

Sent when a tracker item changes state.

| Field | Type | Required |
|---|---|---|
| `title` | string | yes |
| `tracker` | string (path) | no |
| `item` | string | no |
| `from`, `to` | string | no |
| `evidence[]` | string, or `{ text, sub[] }` | no |
| `commits[]`, `next[]` | string | no |

```bash
node .claude/skills/progress-notifier/bin/progress-notifier.js send tracker-update --data '{"tracker":"docs/TRACKER.md","item":"R-3","title":"Search index rebuild","from":"OPEN","to":"DONE","evidence":["index READY",{"text":"parity 10 of 10","sub":["no regressions"]}],"commits":["5048dcec"],"next":["R-4 alias swap"]}'
```

```text
## 📋 R-3 Search index rebuild
`2026-12-08 16:00 UTC`

**State:** OPEN → DONE

**Tracker:** `docs/TRACKER.md`

**Evidence**
• index READY
• parity 10 of 10
  ◦ no regressions

**Commits:** `5048dcec`

**Next:** R-4 alias swap

-# dev · my-app · feature/login
```

### plan-action

Sent before a step that changes something outside the repository (push, PR, database, ticket tracker).

| Field | Type | Required |
|---|---|---|
| `title` | string | yes |
| `action`, `why`, `revert` | string | no |
| `steps[]` | string, or `{ text, sub[] }` | no |
| `touches[]` | string | no |

```text
## 🗺️ Planned: Push feature/login
`2026-12-08 16:00 UTC`

git push origin feature/login

**Why:** a PR was requested

**Touches:** GitHub remote

**Revert:** delete the remote branch

-# dev · my-app · feature/login
```

### agent-complete, question, needs-you, turn-complete, task-done, task-created

Sent by the hooks. They can also be sent by hand for testing (`send question --data ... --dry-run`); `help send` and `templates` list each kind's fields.

- `agent-complete` (🤖): the agent type and its report, summarised to the first paragraph with `detail: summary`.
- `question` (❓): each question with its options and their descriptions; configured `mentions` are added.
- `needs-you` (🙋): permission prompts, idle prompts and agents waiting for input; configured `mentions` are added.
- `turn-complete` (💬), `task-done` (✅), `task-created`: short lines, usually in the digest.

### custom, digest, test

- `custom`: `{ "markdown": "...", "title": "..." }`, or a markdown file with `--file`; `{{TS}}` becomes the timestamp.
- `digest` (🕒): built by the worker; post it with `flush`.
- `test` (🧪): confirms the webhook, the config source and the developer.

## Templates and shapes

**Templates** decide what a message says. One JSON file per kind ships in [`templates/`](templates/). Your own go in `.claude/.progress-notifier/templates/` and override a shipped one with the same `name`.

| Key | Rule |
|---|---|
| `name` | kebab-case |
| `kind` | one of the 13 kinds |
| `title` | non-empty, may use `{{field}}` |
| `emoji` | string, or a map from status to emoji |
| `color` | `#RRGGBB` |
| `layout` | `standard` or `headline` |
| `sections[]` | `{ field, as, label?, required? }`; `as` is `text`, `paragraph`, `lines`, `bullets`, `code`, `kv` or `link`; `field` is a path such as `questions[].options[].label` |
| `extends` | a shipped template of the same kind; only the keys you give are replaced |

```json
{ "name": "agent-complete", "kind": "agent-complete", "extends": "agent-complete", "title": "Done: {{agentType}}", "color": "#2ECC71" }
```

A route can pick a template by name: `"routes": { "phase-report": { "template": "my-phase" } }`. An invalid private template is reported by `templates`, and the shipped one is used instead.

**Shapes** decide what JSON is posted. `markdown` is plain Discord content, chunked at 1,900 characters. `embed` is a Discord embed with one field per section. `slack` is a Slack attachment (posted to Discord's Slack-compatible endpoint for a Discord webhook). A **custom shape** is a JSON file with placeholders in `.claude/.progress-notifier/shapes/<name>.json` (or [`shapes/`](shapes/) here), selected with `"shape": "custom:<name>"`. The shipped example is [`shapes/compact.json`](shapes/compact.json).

| Placeholder | Value |
|---|---|
| `{{markdown}}` | the rendered markdown; one payload per chunk |
| `{{title}}`, `{{emoji}}` | from the template |
| `{{color}}` | an integer when it is the whole string value |
| `{{fields}}` | an embed field array when it is the whole string value |
| `{{timestamp}}`, `{{iso}}` | display time and ISO time |
| `{{developer}}`, `{{repo}}`, `{{branch}}`, `{{kind}}` | context |

Every Discord payload is checked against Discord's limits (content 2,000; embed title 256, description 4,096, 25 fields, field name 256, field value 1,024, 6,000 in total) and fitted before sending.

## Security

- **Webhook URLs** live only in the gitignored `settings.local.json`. `config`, `status`, logs and dry runs mask them. The committed project file refuses webhooks.
- **Redaction** runs on the raw data, again on the whole message before it is summarised or split (so a secret cannot straddle a chunk boundary), and once more on every payload. It covers webhook URLs, JWTs, Bearer tokens, `x-*-signature`/`token`/`secret`/`auth` headers, `*_SECRET=`/`*_TOKEN=`/`*_PASSWORD=`/`*_KEY=` assignments, AWS keys, private keys (terminated or not), dotenvx values, and your own `redact.patterns`. Keep secrets out of messages anyway.
- **Mentions** never ping from message text: `@everyone`, `@here`, `<@id>`, `<@&id>`, `<#id>` and Slack's `<!channel>` forms are neutralised, and every Discord payload carries `allowed_mentions` limited to the webhook's configured `mentions`.
- **File confinement.** `--file` and `--data @file` read only from `.claude/.progress-notifier/messages/`, a Claude Code scratchpad folder (a folder named `scratchpad` under `<OS temp>/claude/`, or exactly the folder in `PROGRESS_NOTIFIER_SCRATCH_DIR`, which must itself be a folder named `scratchpad` that is not a drive root, the home folder, the project or above them) and the project's `docs/`, after resolving links. Other files in the temp dir are refused. `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `*credentials*`, `*secret*`, `settings*.json`, dot folders and files over 50 KB are always refused. Hooks never read files named in their payload.
- **Permissions.** The example allows each subcommand separately; there is no blanket rule for the CLI.
- **git lookup.** git is resolved once to an absolute path from `PATH`, skipping `.` and relative entries, so a `git.exe` planted in a repository the hook runs in is never executed (Windows searches the working directory first for a bare `git`). `core.fsmonitor` is switched off for every call. `PROGRESS_NOTIFIER_GIT` sets an absolute path explicitly.
- **Bounded settings.** `render.*` values outside their ranges are reported by `config` and replaced by the defaults, so a bad chunk size cannot stall a hook.

## Validation errors

| Error | Fix |
|---|---|
| `unknown command "x"; commands: ...` | use one of the listed commands |
| `--period "30s": the minimum is 1m` / `the maximum is 24h` | a period from 1m to 24h, or `cron:"<expr>"` |
| `--for "3d": use <number><s\|m\|h>, e.g. 3h` | at most 48h |
| `--cron: invalid cron expression "x"` | a five-field cron expression |
| `the cron package is not installed` | `npm i -D cron` in your project, or use an interval |
| `--style "fancy": use one of markdown, embed, slack or custom:<shape>` | a valid shape, or add the shape file |
| `--webhook "nope": no valid webhook by that name; defined: ...` | a configured name; `config` lists them |
| `--on "bogus": not a kind; valid kinds: ...` | kinds or short names |
| `give exactly one of --data or --file` | one input |
| `--file is accepted for custom, phase-report, run-summary only` | use `--data` |
| `data.title: required`, `data.status: must be one of ...` | match the kind's contract |
| `--file rejected: files must be inside ...` | write the file into `.claude/.progress-notifier/messages/` |
| `in the temp dir only files inside a Claude scratchpad folder ... are accepted` | write it into your scratchpad or `messages/` |
| `PROGRESS_NOTIFIER_SCRATCH_DIR is not accepted: ...` | point it at a folder named `scratchpad`, or unset it |
| `render.markdownChunk must be an integer from 100 to 1900; using 1900` | fix the value in your block |
| `webhook "x": url ... must use https` / `must be on discord.com or discordapp.com` | copy the URL again |
| `.claude/progress-notifier.json is committed, so it may not define webhooks` | move the webhook to `settings.local.json` |
| `no progressNotifier block found` | see [Configure](#configure) |

## Troubleshooting and FAQ

- **Nothing arrives.** Run `status`: is the session armed, is a webhook set? Then read `.claude/.progress-notifier/progress-notifier.log` (redacted, rotated at 1 MB). A 404 means the webhook was deleted; a 429 is retried using Discord's `retry_after`.
- **A digest never comes.** `status` shows the worker. A stale worker record is replaced on the next queued event; `flush` posts the digest at once.
- **Does installing the hooks send anything?** No. Nothing is sent until a session is armed, and not without a webhook.
- **Two sessions at once?** Each has its own arming, overrides and queue; one worker serves them all and posts one digest per session.
- **Slack?** A webhook with `"provider": "slack"` and a `hooks.slack.com` URL uses the `slack` shape.
- **A submodule clone has an empty folder.** Run `git submodule update --init --recursive`. Until then the hooks find no script and do nothing.

## Tests

```bash
node --test test/*.test.js        # from this folder
npm test                          # the same, through package.json
```

78 specs cover the argument parser and validation, config precedence and the `env` fallback, routing and arming, digest queueing, the renderers and shapes against Discord's limits, the `run-summary` golden sample, redaction across chunk and field boundaries and before the digest line is cut, mention neutralisation, file confinement (scratchpad-only temp files), bounded render settings and the `PATH`-only git lookup. They use a fake transport and never touch the network. Without the `cron` package the cron specs check the "not installed" path instead.

## Built with Claude Code

This skill was designed and built with [Claude Code](https://claude.com/claude-code): the design was written and reviewed in a Claude Code session, a build agent implemented it against that design with tests, and automated security reviews of each commit drove the redaction, mention and file-confinement hardening. [`CLAUDE.md`](CLAUDE.md) holds the instructions Claude Code follows when working on this repository.

## License

[MIT](LICENSE)
