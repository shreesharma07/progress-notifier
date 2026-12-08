# Changelog

## 0.1.0 (2026-12-09)

First public release.

- One-way progress messages to Discord or Slack webhooks from Claude Code hooks (`SubagentStop`, `SubagentHandback`, `AskUserQuestion`, `Notification`, `Stop`, `TaskCompleted`, `TaskCreated`, `SessionEnd`), all `async`.
- Per-session arming: nothing is sent until the skill arms the session; the skill is picked only on an explicit ask, a given interval, or work expected to take more than 20 minutes.
- 13 message kinds with data contracts, including `phase-report`, `run-summary`, `tracker-update` and `plan-action`.
- Templates as JSON with private overrides and `extends`; `markdown`, `embed`, `slack` and custom JSON shapes, fitted to Discord's limits.
- Timed digests per session and webhook, on an interval or a cron expression (with the optional `cron` package).
- Strict argument validation that reports every problem at once.
- Security: redaction before and after splitting, mention neutralisation with `allowed_mentions` on every Discord payload, file confinement for `--file` and `--data @file`.
